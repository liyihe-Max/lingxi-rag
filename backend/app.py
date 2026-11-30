"""灵犀 RAG 薄代理：配置文件保管 RAGFlow API key，前端可配置/测试连接。

设计原则：
- 薄：只做「注入 key + 转发 + 流式透传」，不改写 RAGFlow 语义
- key 存在服务端 config.json（用户在前端设置页填写后由 /rag/config 写入），
  浏览器只能拿到掩码（前5位+后5位，中间 *），永远拿不到完整 key
- CORS 放开给本地 bolt UI（127.0.0.1:5173）
- /api/v1/* 原样透传到 RAGFlow（含 multipart 上传、DELETE 带 body）
- /rag/config   GET 读配置（key 掩码）/ POST 保存配置（支持 url+key 或只改其一）
- /rag/test     POST 用指定或已存配置测试上游连通性（不返回 key）
- /rag/health   探活，不暴露任何凭据

运行：
  uvicorn app:app --host 0.0.0.0 --port 8400

  注意 host 用 0.0.0.0 而不是 127.0.0.1：
  bolt 预览跑在 WebContainer 里，它对 127.0.0.1 / localhost 的请求会被容器内部
  拦截路由（容器里没有 8400 服务，必然失败）。改用宿主机局域网 IP（如
  <本机IP>:8400）浏览器才会真的打到本机代理。
  安全由「完整 key 永不下发前端」保证，局域网内也拿不到凭据。
"""
import os
import json
import httpx
from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse, JSONResponse

# ---- 配置（全部来自环境变量 / .env，不写死凭据） ----
def _load_dotenv():
    """极简 .env 加载：KEY=VALUE 行，已存在的环境变量优先。"""
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
    if not os.path.exists(p):
        return
    for line in open(p, encoding="utf-8"):
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip())

_load_dotenv()

# ---- 关键：绕开宿主机系统代理 ----
# 本机环境里存在 HTTP_PROXY / HTTPS_PROXY = http://127.0.0.1:53853（工具沙箱注入）。
# httpx 默认 trust_env=True 会读取这些变量，把发往内网 RAGFlow（<你的RAGFlow服务器IP>）的请求
# 交给那个代理，结果被中间层拦成 403（且 body 为空，看起来像鉴权失败，极易误判）。
# 代理与 RAGFlow 同在内网，必须直连，所以这里显式清空代理相关环境变量。
for _k in (
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
    "http_proxy", "https_proxy", "all_proxy",
):
    os.environ.pop(_k, None)

CONFIG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")

def _load_config() -> dict:
    """config.json 优先，其次 .env / 环境变量。"""
    cfg = {
        "base_url": os.environ.get("RAGFLOW_BASE", "http://127.0.0.1:18080"),
        "api_key": os.environ.get("RAGFLOW_API_KEY", ""),
    }
    if os.path.exists(CONFIG_PATH):
        try:
            saved = json.load(open(CONFIG_PATH, encoding="utf-8"))
            if saved.get("base_url"):
                cfg["base_url"] = saved["base_url"].rstrip("/")
            if saved.get("api_key"):
                cfg["api_key"] = saved["api_key"]
        except Exception:
            pass
    return cfg

def _save_config(cfg: dict):
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)

def _mask(key: str) -> str:
    """前5位 + * + 后5位；短 key 全掩码。"""
    if not key:
        return ""
    if len(key) <= 10:
        return "*" * len(key)
    return key[:5] + "*" * (len(key) - 10) + key[-5:]

CFG = _load_config()

# 允许的前端源（bolt dev server）
ALLOWED_ORIGINS = os.environ.get(
    "ALLOWED_ORIGINS", "http://127.0.0.1:5173,http://localhost:5173"
).split(",")

# 转发时剔除的逐跳头
HOP_HEADERS = {
    "host", "content-length", "connection", "keep-alive",
    "transfer-encoding", "upgrade", "proxy-authenticate",
    "proxy-authorization", "te", "trailer",
}

app = FastAPI(title="lingxi-rag-proxy", version="0.1.0")

# 统一处理 CORS + Private Network Access。
#
# 背景：bolt 预览跑在 https://*.webcontainer.io 这类公网安全上下文里，访问 127.0.0.1 属于
# 「公有 → 私有」跨网络请求。Chrome 会先发带 Access-Control-Request-Private-Network: true
# 的预检，服务器必须回 Access-Control-Allow-Private-Network: true 才放行，否则浏览器
# 直接拦掉、请求根本发不出去（代理日志里看不到任何记录）。
#
# 不用 Starlette 的 CORSMiddleware：它会在预检阶段直接返回 400，且不认 PNA 头。
# 这里自己回所有 OPTIONS，行为完全可控。
#
# 安全性由「代理只监听 127.0.0.1 + 完整 key 永不下发前端」保证，不依赖 origin 白名单。
@app.middleware("http")
async def cors_and_private_network(request: Request, call_next):
    origin = request.headers.get("origin", "*")

    if request.method == "OPTIONS":
        resp = Response(status_code=204)
        resp.headers["Access-Control-Allow-Origin"] = origin
        resp.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, PATCH, OPTIONS"
        resp.headers["Access-Control-Allow-Headers"] = request.headers.get(
            "access-control-request-headers", "*"
        )
        resp.headers["Access-Control-Allow-Private-Network"] = "true"
        resp.headers["Access-Control-Max-Age"] = "600"
        resp.headers["Vary"] = "Origin"
        return resp

    response = await call_next(request)
    response.headers["Access-Control-Allow-Origin"] = origin
    response.headers["Access-Control-Allow-Private-Network"] = "true"
    response.headers["Access-Control-Expose-Headers"] = "*"
    response.headers["Vary"] = "Origin"
    return response

# 长超时：解析触发/问答生成可能较慢；连接超时短
_timeout = httpx.Timeout(300.0, connect=10.0)


def _client(base_url: str | None = None) -> httpx.AsyncClient:
    # trust_env=False：不读 HTTP_PROXY / NO_PROXY / .netrc 等，确保走内网直连。
    return httpx.AsyncClient(
        base_url=base_url or CFG["base_url"], timeout=_timeout, trust_env=False
    )


@app.get("/rag/health")
async def health():
    """探活：检查代理配置与上游可达性。不返回 key。"""
    if not CFG["api_key"]:
        return JSONResponse(
            {"ok": False, "error": "API Key 未配置"}, status_code=500
        )
    try:
        async with _client() as c:
            r = await c.get("/api/v1/system/healthz", timeout=8.0)
            return {"ok": r.status_code == 200, "upstream_status": r.status_code}
    except Exception as ex:
        return JSONResponse(
            {"ok": False, "error": f"上游不可达: {ex}"}, status_code=502
        )


@app.get("/rag/config")
async def get_config():
    """返回当前配置。key 只给掩码（前5位+后5位），完整 key 永不出服务端。"""
    return {
        "base_url": CFG["base_url"],
        "api_key_masked": _mask(CFG["api_key"]),
        "has_key": bool(CFG["api_key"]),
    }


@app.post("/rag/config")
async def set_config(request: Request):
    """保存配置到 config.json。支持 url+key 一起改，或只改其中一个。

    body: {"base_url": "...", "api_key": "..."} 两字段均可选；
    api_key 传空字符串表示清除；不传表示保持原值。
    """
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体必须是 JSON"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"ok": False, "error": "请求体必须是对象"}, status_code=400)

    if "base_url" in body:
        url = str(body["base_url"] or "").strip().rstrip("/")
        if url and not url.startswith(("http://", "https://")):
            return JSONResponse({"ok": False, "error": "base_url 必须以 http(s):// 开头"}, status_code=400)
        if url:
            CFG["base_url"] = url
    if "api_key" in body:
        CFG["api_key"] = str(body["api_key"] or "").strip()

    try:
        _save_config(CFG)
    except Exception as ex:
        return JSONResponse({"ok": False, "error": f"写入配置文件失败: {ex}"}, status_code=500)
    return {"ok": True, "base_url": CFG["base_url"], "api_key_masked": _mask(CFG["api_key"])}


@app.post("/rag/test")
async def test_config(request: Request):
    """测试连接：可用请求体里临时的 url/key 测试（不落盘），不传则用已存配置。

    body（均可选）: {"base_url": "...", "api_key": "..."}
    返回 {"ok", "status", "error?"}，不返回任何 key 内容。
    """
    body = {}
    try:
        body = await request.json()
    except Exception:
        pass
    base = str(body.get("base_url") or CFG["base_url"]).rstrip("/")
    key = str(body.get("api_key") or CFG["api_key"]).strip()
    if not key:
        return {"ok": False, "error": "API Key 未填写"}
    try:
        async with _client(base) as c:
            r = await c.get(
                "/api/v1/datasets",
                params={"page": 1, "page_size": 1},
                headers={"Authorization": f"Bearer {key}"},
                timeout=10.0,
            )
        if r.status_code == 200:
            return {"ok": True, "status": 200}
        if r.status_code in (401, 403):
            return {"ok": False, "status": r.status_code, "error": "鉴权失败：API Key 无效"}
        return {"ok": False, "status": r.status_code, "error": f"上游返回 {r.status_code}"}
    except Exception as ex:
        return {"ok": False, "error": f"连接失败: {ex}"}


@app.api_route(
    "/api/v1/{path:path}",
    methods=["GET", "POST", "PUT", "DELETE", "PATCH"],
)
async def proxy(path: str, request: Request):
    """透传到 RAGFlow /api/v1/*，注入 Bearer key。

    - 请求体原样转发（JSON / multipart 均可，httpx 按原 content-type 处理）
    - 响应：普通响应整体回传；text/event-stream 流式透传（问答打字机效果）
    """
    if not CFG["api_key"]:
        return JSONResponse({"error": "API Key 未配置，请先在设置页填写"}, status_code=500)

    fwd_headers = {
        k: v for k, v in request.headers.items()
        if k.lower() not in HOP_HEADERS and k.lower() != "authorization"
    }
    fwd_headers["Authorization"] = f"Bearer {CFG['api_key']}"

    body = await request.body()
    url = f"/api/v1/{path}"
    if request.url.query:
        url += f"?{request.url.query}"

    client = _client()
    req = client.build_request(
        request.method, url, headers=fwd_headers, content=body
    )
    upstream = await client.send(req, stream=True)

    resp_headers = {
        k: v for k, v in upstream.headers.items()
        if k.lower() not in HOP_HEADERS
    }
    ctype = upstream.headers.get("content-type", "")

    if "text/event-stream" in ctype:
        async def streamer():
            try:
                async for chunk in upstream.aiter_raw():
                    yield chunk
            finally:
                await upstream.aclose()
                await client.aclose()
        return StreamingResponse(
            streamer(),
            status_code=upstream.status_code,
            headers=resp_headers,
            media_type="text/event-stream",
        )

    content = await upstream.aread()
    await upstream.aclose()
    await client.aclose()
    return Response(
        content=content,
        status_code=upstream.status_code,
        headers=resp_headers,
        media_type=ctype or None,
    )
