from __future__ import annotations  # py3.9 兼容（92 部署机）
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
  192.168.17.124:8400）浏览器才会真的打到本机代理。
  安全由「完整 key 永不下发前端」保证，局域网内也拿不到凭据。
"""
import os
import re
import json
import time
import uuid
import shutil
import asyncio
import httpx
from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse, JSONResponse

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
# httpx 默认 trust_env=True 会读取这些变量，把发往内网 RAGFlow（127.0.0.1）的请求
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
        # P4 全局回答模型（2026-12-09 用户拍板）：cloud=公网 DeepSeek / local=内网 Ollama。
        # 评测类（出题/判分/复核/OCR/跑分）固定公网，不受此开关影响。
        "answer_model": "cloud",
    }
    if os.path.exists(CONFIG_PATH):
        try:
            saved = json.load(open(CONFIG_PATH, encoding="utf-8"))
            if saved.get("base_url"):
                cfg["base_url"] = saved["base_url"].rstrip("/")
            if saved.get("api_key"):
                cfg["api_key"] = saved["api_key"]
            if saved.get("answer_model") in ("cloud", "local"):
                cfg["answer_model"] = saved["answer_model"]
        except Exception:
            pass
    return cfg


# 回答模型 id 常量（与引擎注册名严格一致）
ANSWER_MODELS = {
    "cloud": "deepseek-ai/DeepSeek-V3.1@sf-baseline@SILICONFLOW",
    "local": "qwen3-8b-nothink@localollama@Ollama",
}
# 内网 Ollama 直连地址（2026-12-10 性能修复）：引擎 Ollama 通道默认 num_ctx=2048，
# 装不下跑分/问答 ~2000+ token 上下文 → 截断+分块 prefill，且与它请求参数不一致时
# 触发 llama-server 重启（实测 2.3s/次）。直连带 num_ctx4096+num_batch2048 实测 5.9s→1.9s。
OLLAMA_BASE = os.environ.get("OLLAMA_BASE", "http://127.0.0.1:11434")
OLLAMA_GEN_OPTIONS = {"num_ctx": 4096, "num_batch": 2048, "temperature": 0.1}
# 上下文自适应（2026-12-11 修"源文件有答案却答未找到"）：num_ctx 固定 4096 时，
# top_n=20 的长上下文（~2.9万字≈2万token）被 Ollama 静默截断到 4096，排在后面的
# 价格切片整段丢失 → 模型答"未找到"。按 prompt 估算 token 选最小够用的 ctx 档，
# 避免小问题也开大 ctx 拖慢 decode（8192 时 54→33 tok/s 实测）。
OLLAMA_CTX_LADDER = (4096, 8192, 16384, 32768)


def _pick_ctx(prompt: str) -> int:
    est = int(len(prompt) * 0.7) + 512  # 中文≈0.7 token/字 + 输出余量
    for c in OLLAMA_CTX_LADDER:
        if est <= c:
            return c
    return OLLAMA_CTX_LADDER[-1]


def answer_llm_id(eval_call: bool = False) -> str:
    """当前回答模型 id。评测类调用固定公网（用户拍板：开发者评测要更准）。"""
    if eval_call:
        return ANSWER_MODELS["cloud"]
    return ANSWER_MODELS.get(CFG.get("answer_model") or "cloud", ANSWER_MODELS["cloud"])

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

# ---- 百炼（DashScope 系）配置：出卷双盲复核 + 扫描件/图片 OCR ----
# Key 存 proxy/.env 的 DASHSCOPE_API_KEY（不进 config.json 回显、不进公开仓库）。
# ⚠️ 通道识别（2026-12-02 实测）：sk-sp- 开头是【订阅套餐】Key（Token Plan / Coding Plan），
# 与按量付费 sk- Key 的 Base URL 不互通，混用报 401。按前缀自动选通道：
#   sk-sp- → Token Plan：token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1
#            （实测本 Key 在该通道鉴权通过；Coding Plan 通道 401）
#   sk-    → 按量付费：dashscope.aliyuncs.com/compatible-mode/v1
# 模型也随通道不同：Token Plan 实测可用 qwen3.7-plus（文本+视觉，独立于出题的
# DeepSeek 家族，满足双盲复核"不同家族"要求）；按量付费通道用 qwen-plus / qwen-vl-ocr。
# 套餐限制：Token Plan 无专用 OCR 模型（qwen-vl-ocr 不在列表），扫描件/图片 GT
# 由 qwen3.7-plus 视觉通路逐页读字替代（实测整字读出无误）。
def _bailian_cfg() -> dict:
    key = os.environ.get("DASHSCOPE_API_KEY", "").strip()
    if key.startswith("sk-sp-"):
        return {"key": key,
                "base": "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
                "review_model": "qwen3.7-plus", "ocr_model": "qwen3.7-plus", "plan": "token-plan"}
    return {"key": key,
            "base": "https://dashscope.aliyuncs.com/compatible-mode/v1",
            "review_model": "qwen-plus", "ocr_model": "qwen-vl-ocr", "plan": "pay-as-you-go"}

BAILIAN = _bailian_cfg()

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

# ---- P2-8 多用户 + 知识库级权限（2026-12-03）----
# 用户体系自建在代理层（auth.py），不动 RAGFlow 租户。权限过滤在检索层：
# member 只见被授权的库与自己的会话；admin 全量。首启初始化 admin（见 auth.init_admin）。
import auth as AUTH
import userdata as UDATA
import acl as ACL
import semcache as SC  # 第三阶段 P1 语义缓存（GPTCache 思路自实现）
import llmlog as LLMLOG  # 第三阶段 P2 调用追踪/成本记账（Langfuse 思路轻量自实现）


# ---------- 文档级 ACL 管理接口（2026-12-07） ----------
async def _ds_all_doc_ids(ds_id: str) -> list:
    """拉库内全部文档 ID（分页翻完，缓存 60s 由 ACL 层 total 校验兜底）。"""
    out = []
    client = _client()
    try:
        page = 1
        while page <= 50:
            r = await client.get(f"/api/v1/datasets/{ds_id}/documents",
                                 params={"page": page, "page_size": 100},
                                 headers={"Authorization": f"Bearer {CFG['api_key']}"}, timeout=30.0)
            docs = ((r.json().get("data") or {}).get("docs")) or []
            out += [d["id"] for d in docs if d.get("id")]
            if len(docs) < 100:
                break
            page += 1
    finally:
        await client.aclose()
    return out


@app.get("/rag/groups")
async def groups_list(request: Request):
    if request.state.user["role"] not in ("admin", "developer"):
        return JSONResponse({"ok": False, "error": "仅管理员"}, status_code=403)
    return {"ok": True, "groups": ACL.list_groups()}


@app.post("/rag/groups")
async def groups_save(request: Request):
    u = request.state.user
    if u["role"] not in ("admin", "developer"):
        return JSONResponse({"ok": False, "error": "仅管理员"}, status_code=403)
    b = await request.json()
    gid = str(b.get("id") or "")
    if gid:
        g = ACL.update_group(gid, name=b.get("name"), members=b.get("members"))
        if not g:
            return JSONResponse({"ok": False, "error": "组不存在"}, status_code=404)
    else:
        if not str(b.get("name") or "").strip():
            return JSONResponse({"ok": False, "error": "组名必填"}, status_code=400)
        g = ACL.create_group(b["name"], b.get("members") or [])
    # 成员关系双向写回账号（2026-12-07 修：组列读 user.groups，只存 group.members 会显示—）
    if b.get("members") is not None:
        _sync_group_members(g["id"], set(b.get("members") or []))
    return {"ok": True, "group": g}


def _sync_group_members(gid: str, member_ids: set):
    """组.members 为真相源：把 gid 写进成员账号的 groups、从非成员账号移除。"""
    for u in AUTH._DB["users"]:
        gs = set(u.get("groups") or [])
        if u["id"] in member_ids:
            gs.add(gid)
        else:
            gs.discard(gid)
        u["groups"] = sorted(gs)
    AUTH._save()
    ACL.mark_dirty()


@app.post("/rag/groups-delete")
async def groups_delete(request: Request):
    u = request.state.user
    if u["role"] not in ("admin", "developer"):
        return JSONResponse({"ok": False, "error": "仅管理员"}, status_code=403)
    b = await request.json()
    gid = str(b.get("id") or "")
    ok = ACL.delete_group(gid)
    if ok:
        _sync_group_members(gid, set())  # 从所有账号移除该组
    return {"ok": ok}


@app.get("/rag/doc-acl")
async def doc_acl_get(request: Request, dataset_id: str = "", document_id: str = ""):
    u = request.state.user
    err = AUTH.guard_doc_query(u, dataset_id.strip())
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=403)
    if document_id:
        return {"ok": True, "acl": ACL.get_doc_acl(dataset_id, document_id)}
    # 整库 ACL 表（管理界面用）
    with ACL._LOCK:
        table = {k: dict(v) for k, v in (ACL._DB["doc_acl"].get(dataset_id) or {}).items()}
    return {"ok": True, "table": table, "restricted": bool(table)}


@app.post("/rag/doc-acl")
async def doc_acl_set(request: Request):
    u = request.state.user
    if u["role"] not in ("admin", "developer"):
        return JSONResponse({"ok": False, "error": "仅管理员可设文档权限"}, status_code=403)
    b = await request.json()
    ds, doc = str(b.get("dataset_id") or ""), str(b.get("document_id") or "")
    if not ds or not doc:
        return JSONResponse({"ok": False, "error": "缺 dataset_id/document_id"}, status_code=400)
    mode = "restricted" if b.get("mode") == "restricted" else "inherit"
    a = ACL.set_doc_acl(ds, doc, mode, b.get("users") or [], b.get("groups") or [])
    return {"ok": True, "acl": a}


@app.get("/rag/doc-paths")
async def doc_paths_get(request: Request, dataset_id: str = ""):
    u = request.state.user
    err = AUTH.guard_doc_query(u, dataset_id.strip())
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=403)
    return {"ok": True, "paths": ACL.get_doc_paths(dataset_id),
            "dir_acl": ACL.get_dir_acl_table(dataset_id) if u["role"] in ("admin", "developer") else {}}


@app.post("/rag/dir-acl")
async def dir_acl_set(request: Request):
    u = request.state.user
    if u["role"] not in ("admin", "developer"):
        return JSONResponse({"ok": False, "error": "仅管理员可设目录权限"}, status_code=403)
    b = await request.json()
    ds = str(b.get("dataset_id") or "")
    key = str(b.get("dir") or "").strip("/")
    if not ds or not key:
        return JSONResponse({"ok": False, "error": "缺 dataset_id/dir"}, status_code=400)
    mode = "restricted" if b.get("mode") == "restricted" else "inherit"
    a = ACL.set_dir_acl(ds, key, mode, b.get("users") or [], b.get("groups") or [])
    return {"ok": True, "acl": a}


@app.post("/rag/acl-sync")
async def acl_sync(request: Request):
    """同步权限按钮：强制重算该账号有权文档集并返回统计。"""
    u = request.state.user
    if u["role"] not in ("admin", "developer"):
        return JSONResponse({"ok": False, "error": "仅管理员"}, status_code=403)
    b = await request.json()
    target = str(b.get("uid") or u["id"])
    tu = next((x for x in AUTH._DB["users"] if x["id"] == target), None)
    if not tu:
        return JSONResponse({"ok": False, "error": "账号不存在"}, status_code=404)
    ds_ids = AUTH.allowed_datasets(tu)
    if ds_ids is None:
        ds_ids = set()
        client = _client()
        try:
            r = await client.get("/api/v1/datasets", params={"page": 1, "page_size": 100},
                                 headers={"Authorization": f"Bearer {CFG['api_key']}"}, timeout=30.0)
            data = r.json().get("data")
            lst = data if isinstance(data, list) else (data or {}).get("datasets") or []
            ds_ids = {d["id"] for d in lst if d.get("id")}
        finally:
            await client.aclose()
    docs_by_ds = {}
    for ds in ds_ids:
        docs_by_ds[ds] = await _ds_all_doc_ids(ds)
    stats = ACL.sync_user(target, list(ds_ids), docs_by_ds, AUTH._DB["users"])
    return {"ok": True, "uid": target, "stats": stats}


# ---------- 服务端用户数据（2026-12-07 迁服务端）：消息/考卷/跑分/反馈 ----------
@app.get("/rag/userdata")
async def userdata_get(request: Request, kind: str = ""):
    u = request.state.user
    try:
        if kind:
            return {"ok": True, "kind": kind, "value": UDATA.get(u["id"], kind)}
        return {"ok": True, "data": UDATA.get_all(u["id"])}
    except ValueError as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=400)


@app.post("/rag/userdata")
async def userdata_put(request: Request):
    u = request.state.user
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    kind = str(body.get("kind") or "")
    if kind not in UDATA._KINDS:
        return JSONResponse({"ok": False, "error": "kind 只能是 messages/testsets/evals/feedback"}, status_code=400)
    UDATA.put(u["id"], kind, body.get("value"))
    return {"ok": True}

_ADMIN_INIT_PW = AUTH.init_admin()
if _ADMIN_INIT_PW:
    print("[lingxi] 已初始化管理员 admin，初始密码见 proxy/ADMIN_PASSWORD.txt（登录后请改密并删除该文件）")

# 无需登录的路径（探活给登录页显示后端状态用；login 本身）
_AUTH_OPEN = {"/rag/health", "/rag/login"}

# 仅管理员可用的接口（用户拍板 2026-12-03：质量评测 + 检索调试台仅管理员可见可用）。
# 前端已藏菜单/拦路由，这里同款兜底——权限不靠前端藏。
# 出题/判分链路只有评测页在用；增强检索 /rag/retrieve 是问答页共用的，不锁（库权限仍生效）。
_ADMIN_PREFIXES = ("/rag/users",)
# 开发者专属（2026-12-04 用户拍板）：质量评测整链仅 developer（内置 admin 账号）。
# 检索调试台共用 /rag/retrieve（问答页也用）不锁接口，前端藏页面。
_DEV_PREFIXES = ("/rag/gen-testset", "/rag/llm-grade")

# viewer（只读）禁用的 /rag 写口（透传层已拦 /api/v1 写操作，这里兜底代理自有接口）。
# /rag/answer、/rag/retrieve、/rag/doc-text、/rag/doc-locate 属读操作，放行。
_VIEWER_DENY = {"/rag/config", "/rag/test"}


def _viewer_denied(u, p: str, method: str) -> bool:
    if u["role"] != "viewer" or method not in ("POST", "PUT", "DELETE", "PATCH"):
        return False
    return p in _VIEWER_DENY or p.startswith("/rag/gen-testset")


def _admin_only_path(p: str) -> bool:
    return any(p.startswith(x) for x in _ADMIN_PREFIXES)


def _dev_only_path(p: str) -> bool:
    return any(p.startswith(x) for x in _DEV_PREFIXES)


@app.middleware("http")
async def require_login(request: Request, call_next):
    p = request.url.path
    if request.method == "OPTIONS" or p in _AUTH_OPEN or not (
        p.startswith("/rag/") or p.startswith("/api/")
    ):
        return await call_next(request)
    tok = request.headers.get("x-auth-token", "")
    if not tok:
        h = request.headers.get("authorization", "")
        if h.lower().startswith("bearer "):
            tok = h[7:].strip()
    # 下载导航（iframe/新标签）带不了 header：仅 doc-zip-get 允许 query token（2026-12-07）
    if not tok and p.startswith("/rag/doc-zip-get"):
        tok = request.query_params.get("token", "")
    u = AUTH.user_from_token(tok)
    if not u:
        return JSONResponse({"code": 401, "error": "未登录或登录已过期"}, status_code=401)
    if _admin_only_path(p) and u["role"] not in ("admin", "developer"):
        return JSONResponse({"code": 403, "error": "该功能仅管理员可用"}, status_code=403)
    if _dev_only_path(p) and u["role"] != "developer":
        return JSONResponse({"code": 403, "error": "该功能仅开发者可用"}, status_code=403)
    if _viewer_denied(u, p, request.method):
        return JSONResponse({"code": 403, "error": "当前账号为只读，不能执行修改操作"}, status_code=403)
    request.state.user = u
    request.state.token = tok
    return await call_next(request)


@app.post("/rag/login")
async def rag_login(request: Request):
    """登录：{username, password} → {ok, token, user}。密码错误统一 401 不区分原因。"""
    try:
        body = await request.json()
    except Exception:
        body = {}
    r = AUTH.login(body.get("username"), body.get("password"))
    if not r:
        return JSONResponse({"ok": False, "error": "用户名或密码错误"}, status_code=401)
    tok, user = r
    return {"ok": True, "token": tok, "user": user}


@app.post("/rag/logout")
async def rag_logout(request: Request):
    AUTH.logout(getattr(request.state, "token", ""))
    return {"ok": True}


@app.get("/rag/me")
async def rag_me(request: Request):
    return {"ok": True, "user": AUTH.public_user(request.state.user)}


@app.post("/rag/change-password")
async def rag_change_password(request: Request):
    try:
        body = await request.json()
    except Exception:
        body = {}
    err = AUTH.change_password(request.state.user["id"],
                               body.get("old_password"), body.get("new_password"))
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    return {"ok": True, "relogin": True}  # 改密后所有 token 失效，前端应跳登录


def _need_admin(request: Request):
    if request.state.user["role"] not in ("admin", "developer"):
        return JSONResponse({"ok": False, "error": "需要管理员权限"}, status_code=403)
    return None


@app.get("/rag/users")
async def rag_users_list(request: Request):
    denied = _need_admin(request)
    if denied:
        return denied
    return {"ok": True, "users": AUTH.list_users()}


@app.post("/rag/users")
async def rag_users_create(request: Request):
    denied = _need_admin(request)
    if denied:
        return denied
    try:
        body = await request.json()
    except Exception:
        body = {}
    u, err = AUTH.create_user(body.get("username"), body.get("password"),
                              body.get("role") or "editor", body.get("datasets") or [],
                              download=body.get("download", True))
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    return {"ok": True, "user": u}


@app.post("/rag/users-update")
async def rag_users_update(request: Request):
    """改角色/授权库/下载权限/重置密码。body: {id, role?, datasets?, password?, download?}"""
    denied = _need_admin(request)
    if denied:
        return denied
    try:
        body = await request.json()
    except Exception:
        body = {}
    u, err = AUTH.update_user(str(body.get("id") or ""),
                              role=body.get("role"), datasets=body.get("datasets"),
                              password=body.get("password"), download=body.get("download"),
                              groups=body.get("groups"))
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    if body.get("datasets") is not None or body.get("groups") is not None or body.get("role") is not None:
        ACL.mark_dirty(uid=str(body.get("id") or ""))
    return {"ok": True, "user": u}


@app.post("/rag/users-delete")
async def rag_users_delete(request: Request):
    denied = _need_admin(request)
    if denied:
        return denied
    try:
        body = await request.json()
    except Exception:
        body = {}
    uid = str(body.get("id") or "")
    if uid == request.state.user["id"]:
        return JSONResponse({"ok": False, "error": "不能删除自己"}, status_code=400)
    err = AUTH.delete_user(uid)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    return {"ok": True}


@app.post("/rag/users-reveal-password")
async def rag_users_reveal(request: Request):
    """管理员查看某用户明文密码（眼睛按钮）。body: {id}"""
    denied = _need_admin(request)
    if denied:
        return denied
    try:
        body = await request.json()
    except Exception:
        body = {}
    pw, err = AUTH.reveal_password(str(body.get("id") or ""))
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    return {"ok": True, "password": pw}


@app.post("/rag/users-kick")
async def rag_users_kick(request: Request):
    """踢出某用户全部登录态。body: {id}"""
    denied = _need_admin(request)
    if denied:
        return denied
    try:
        body = await request.json()
    except Exception:
        body = {}
    n, err = AUTH.kick_user(str(body.get("id") or ""))
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    return {"ok": True, "kicked": n}

# ---- 问答全局串行排队（2026-12-04 用户拍板：所有库也排一队） ----
# 背景：回答模型以后要换本地单模型，并发会多份权重挤爆显存——所有问答链路
# （增强 /rag/answer + 原生会话 completions）统一进一把全局锁，严格 FIFO 串行。
# 排队中的请求每 0.5s 发一帧 queue 状态（前方人数），轮到后发 queue:0 再开始生成。
# 历史：最初按知识库粒度加锁（同库串行、异库并行），现升级为全局一把锁。
# 并发限流（2026-12-09 A+D 用户拍板）：全局串行改信号量4——最多4路问答真并行，
# 超出排队。显存实测余量4.3G（10并发峰值7.97G/12G），ollama NUM_PARALLEL=4 配套。
_CONC_LIMIT = int(os.environ.get("RAG_CONCURRENCY", "4"))
_GLOBAL_LOCK = asyncio.Semaphore(_CONC_LIMIT)
_QUEUE_WAITERS = 0  # 排队中（含正在拿锁）的总人数


async def _acquire_ds_locks(ds_ids: list[str]):
    """并发限流（信号量 _CONC_LIMIT）：yield (前方人数, 是否已拿到)。退出时自动释放。
    参数 ds_ids 保留签名兼容（不再按库区分）。FIFO 由 asyncio.Semaphore 唤醒顺序保证。
    缓存命中路径不调用本函数（D：秒回不占并发额度）。"""
    global _QUEUE_WAITERS
    _QUEUE_WAITERS += 1
    held = False
    try:
        while _GLOBAL_LOCK._value <= 0:  # 无空位：排队并播报前方人数
            yield max(0, _QUEUE_WAITERS - 1), False
            await asyncio.sleep(0.5)
        await _GLOBAL_LOCK.acquire()
        held = True
        yield 0, True
    finally:
        _QUEUE_WAITERS = max(0, _QUEUE_WAITERS - 1)
        if held:
            _GLOBAL_LOCK.release()


# 会话 → 知识库映射缓存（原生会话问答排队用：completions 请求体里没有库信息，
# 需要查会话绑定的 dataset_ids 才知道锁哪些库）。会话改绑库时由透传响应侧刷新。
_CHAT_DS_CACHE: dict[str, list[str]] = {}
# 会话配置缓存（P1 语义缓存 B 方案）：与绑库同一次 GET /chats 顺手存全量配置，
# 参数签名用它算，不多发请求。会话 PUT / 库 PUT 时由透传响应侧失效。
_CHAT_CFG_CACHE: dict = {}


async def _chat_ds_ids(chat_id: str) -> list[str]:
    if chat_id in _CHAT_DS_CACHE:
        return _CHAT_DS_CACHE[chat_id]
    ids: list[str] = []
    try:
        client = _client()
        try:
            r = await client.get("/api/v1/chats", params={"page": 1, "page_size": 100, "id": chat_id},
                                 headers={"Authorization": f"Bearer {CFG['api_key']}"}, timeout=15.0)
            if r.status_code == 200:
                for c in ((r.json().get("data") or {}).get("chats") or []):
                    if c.get("id") == chat_id:
                        kb = c.get("kb_ids") or c.get("dataset_ids") or []
                        ids = [str(x) for x in kb if str(x).strip()]
                        _CHAT_CFG_CACHE[chat_id] = c  # 同一次请求顺手存配置（P1 缓存参数签名用）
                        break
        finally:
            await client.aclose()
    except Exception:
        pass
    if ids:
        _CHAT_DS_CACHE[chat_id] = ids
    return ids


# ---- P1 语义缓存：指纹/参数签名/回放（两条问答链路共用） ----
_SEMCACHE_ON = os.environ.get("SEMCACHE_ENABLED", "1") != "0"


@app.get("/rag/semcache-stats")
async def semcache_stats(request: Request):
    """缓存命中率/条目数（developer 独占，验收与 P2 看板素材）。"""
    if request.state.user["role"] != "developer":
        return JSONResponse({"ok": False, "error": "仅开发者"}, status_code=403)
    return {"ok": True, "enabled": _SEMCACHE_ON, **SC.stats(),
            "acl_version": ACL.version(),
            "thresholds": {"cos": SC.COS_THRESHOLD, "rerank": SC.RERANK_THRESHOLD}}


@app.post("/rag/semcache-clear")
async def semcache_clear(request: Request):
    """清空缓存（developer 独占，运维/验收用）。"""
    if request.state.user["role"] != "developer":
        return JSONResponse({"ok": False, "error": "仅开发者"}, status_code=403)
    SC.clear()
    return {"ok": True}


# ---- P2 成本看板接口（2026-12-09 角色口径：developer+admin 可见）----
# developer 全量账（含评测）；admin 仅非评测账（他没有质量评测页，不该看到评测烧的钱）。
# 价格表：developer+admin 可读，仅 developer 可编辑（折扣是全局计费口径）。
@app.get("/rag/llm-stats")
async def llm_stats(request: Request, days: int = 30):
    role = request.state.user["role"]
    if role not in ("developer", "admin"):
        return JSONResponse({"ok": False, "error": "仅开发者/管理员"}, status_code=403)
    s = LLMLOG.stats(days=max(1, min(365, days)), include_eval=(role == "developer"))
    s["cache"] = SC.stats()  # 缓存命中率顺带接入看板（问答侧，与评测无关）
    s["scope"] = "all" if role == "developer" else "non_eval"
    s["can_edit_pricing"] = role == "developer"
    return {"ok": True, **s}


@app.get("/rag/pricing")
async def pricing_get(request: Request):
    if request.state.user["role"] not in ("developer", "admin"):
        return JSONResponse({"ok": False, "error": "仅开发者/管理员"}, status_code=403)
    return {"ok": True, "pricing": LLMLOG.get_pricing()}


@app.post("/rag/pricing")
async def pricing_set(request: Request):
    """可编辑价格表：models 单价/折扣、daily_alert_cny。折扣手动维护（百炼无查询接口）。
    仅 developer 可编辑（admin 只读）。"""
    if request.state.user["role"] != "developer":
        return JSONResponse({"ok": False, "error": "仅开发者可编辑价格表"}, status_code=403)
    try:
        patch = await request.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是合法 JSON"}, status_code=400)
    return {"ok": True, "pricing": LLMLOG.set_pricing(patch)}


@app.on_event("startup")
async def _semcache_warmup():
    if _SEMCACHE_ON:
        asyncio.create_task(SC.warmup())  # bge-m3 冷加载 ~4s，启动预热不占用户首问


_CHAT_LLM_SYNCED: dict = {}  # chat_id -> 已同步的 llm_id（P4：避免每问都 PUT）


async def _sync_chat_llm(chat_id: str, want_llm: str):
    """P4 全局回答模型同步：会话 llm_id 与目标不一致则 PUT 引擎更新。
    失败静默（不阻断问答）；成功后更新配置缓存，缓存参数签名随之变化。"""
    if not want_llm or _CHAT_LLM_SYNCED.get(chat_id) == want_llm:
        return
    try:
        cfg = _CHAT_CFG_CACHE.get(chat_id) or await _chat_full_cfg(chat_id)
        cur = str((cfg or {}).get("llm_id") or "")
        if cur == want_llm:
            _CHAT_LLM_SYNCED[chat_id] = want_llm
            return
        client = _client()
        try:
            r = await client.put(f"/api/v1/chats/{chat_id}", json={"llm_id": want_llm},
                                 headers={"Authorization": f"Bearer {CFG['api_key']}"}, timeout=15.0)
            if r.status_code == 200 and (r.json().get("code") == 0):
                _CHAT_LLM_SYNCED[chat_id] = want_llm
                if cfg is not None:
                    cfg["llm_id"] = want_llm
                    _CHAT_CFG_CACHE[chat_id] = cfg
        finally:
            await client.aclose()
    except Exception:
        pass


async def _chat_full_cfg(chat_id: str):
    """拉会话完整配置（llm/prompt/检索参数）并入 _CHAT_CFG_CACHE。失败返回 None。"""
    try:
        client = _client()
        try:
            r = await client.get("/api/v1/chats", params={"page": 1, "page_size": 100, "id": chat_id},
                                 headers={"Authorization": f"Bearer {CFG['api_key']}"}, timeout=15.0)
            if r.status_code == 200:
                for c in ((r.json().get("data") or {}).get("chats") or []):
                    if c.get("id") == chat_id and (c.get("llm_id") or c.get("prompt_config")):
                        _CHAT_CFG_CACHE[chat_id] = c
                        return c
        finally:
            await client.aclose()
    except Exception:
        pass
    return None


def _enh_params(body: dict) -> dict:
    """增强链路参数签名素材：影响答案生成的检索/生成参数（与 body 键一致）。"""
    return {
        "route": "enh",
        "rewrite": bool(body.get("rewrite")),
        "rewrite_n": int(body.get("rewrite_n") or 3),
        "window": max(0, min(3, int(body.get("window") or 0))),
        "top_n": max(1, min(30, int(body.get("top_n") or 8))),
        "similarity_threshold": float(body.get("similarity_threshold") or 0),
        "vector_similarity_weight": float(body.get("vector_similarity_weight") if body.get("vector_similarity_weight") is not None else 0.3),
        "rerank_id": str(body.get("rerank_id") or ""),
        "rerank": body.get("rerank") is not False,
    }


def _chat_params(cfg: dict) -> dict:
    """原生链路参数签名素材：引擎会话的 LLM/提示词/检索配置。"""
    return {
        "route": "native",
        "llm_id": str(cfg.get("llm_id") or ""),
        "llm_setting": cfg.get("llm_setting") or {},
        "prompt_config": cfg.get("prompt_config") or {},
        "similarity_threshold": float(cfg.get("similarity_threshold") or 0),
        "vector_similarity_weight": float(cfg.get("vector_similarity_weight") if cfg.get("vector_similarity_weight") is not None else 0.3),
        "top_n": int(cfg.get("top_n") or 0),
        "rerank_id": str(cfg.get("rerank_id") or ""),
        "top_k": int(cfg.get("top_k") or 0),
        "use_kg": bool(cfg.get("use_kg")),
    }


# 指代/承接标记（P1 缓存）：判定为追问的问题不查/不存缓存（答案依赖上文，回放会答非所问）。
# 口径（2026-12-08 二次修，用户实测"…他们的年休假是多少天"被误拦）：
# - 句首指代/承接词（那/这/它/他们/还有/接着…）→ 拦：真追问几乎都以此开头；
# - 句中"它/他们/她们"→ 不拦：多数指句内名词（"员工…他们"），问题自包含；
# - 明确指上文的词（上述/刚才/你说的/之前提到…）与句尾"…呢"→ 拦（位置不限）。
# 诚实边界：句中隐性追问（"把这个展开"）可能漏拦，靠 rerank 精判+带历史不查缓存兜底。
_ANAPHORA_RE = re.compile(
    r"^(那|这|它|他们|她们|还有|接着|继续|然后|另外|其次)|"
    r"上面|上述|前面|刚才|刚刚|之前提到|你说的|你提到|呢[？?]?$")


def _self_contained(q: str) -> bool:
    return not _ANAPHORA_RE.search(str(q or ""))


async def _semcache_key(u: dict, ds_ids: list, params: dict):
    """算 (指纹, 参数签名)。任一依赖失败返回 None → 走原链路。
    指纹 = 绑库 + 各库有权文档集（复用 ACL.allowed_docs）+ ACL 版本号。"""
    try:
        docs_by_ds = {}
        for ds in ds_ids:
            all_ids = await _ds_all_doc_ids(ds)
            docs_by_ds[ds] = ACL.allowed_docs(u["id"], ds, all_ids, AUTH._DB["users"])
        fp = SC.fingerprint(ds_ids, docs_by_ds, ACL.version())
        psig = SC.params_sig(params)
        return fp, psig
    except Exception:
        return None


def _sse_sc_enh(entry: dict):
    """增强链路缓存回放：与 /rag/answer 现有 SSE 帧格式一致（累计全文）。"""
    reference = entry.get("reference") or {"chunks": [], "doc_aggs": []}
    enh = dict(entry.get("enh") or {})
    enh["cache"] = {"hit": True, "cos": entry.get("cos"), "rerank": entry.get("rerank")}
    yield "data:" + json.dumps({"code": 0, "data": {"answer": "", "final": False, "queue": 0,
                                                    "reference": reference, "enh": enh}}, ensure_ascii=False) + "\n\n"
    yield "data:" + json.dumps({"code": 0, "data": {"answer": entry.get("answer") or "", "final": True,
                                                    "reference": reference}}, ensure_ascii=False) + "\n\n"
    yield "data:" + json.dumps({"code": 0, "data": True}, ensure_ascii=False) + "\n\n"


def _sse_sc_native(entry: dict):
    """原生链路缓存回放：RAGFlow code/data 帧（与原生上游实测格式一致，
    2026-12-08 修：此前发 OpenAI delta 格式，受限改道会话的前端解析不到致空答案）。"""
    reference = entry.get("reference") or {"chunks": [], "doc_aggs": []}
    if not isinstance(reference, dict):
        reference = {"chunks": reference or [], "doc_aggs": []}
    yield _sse_queue_frame(0)
    # cache: True 供前端区分「回放」与「真跑」（2026-12-11：回放仅几十毫秒，
    # 若按回答耗时展示会显示 0s 误导用户）
    yield "data:" + json.dumps({"code": 0, "data": {"answer": "", "final": False, "cache": True,
                                                    "reference": reference}}, ensure_ascii=False) + "\n\n"
    yield "data:" + json.dumps({"code": 0, "message": "success",
                                "data": {"answer": entry.get("answer") or "", "final": True, "cache": True}},
                               ensure_ascii=False) + "\n\n"
    yield "data:" + json.dumps({"code": 0, "message": "success", "data": True}, ensure_ascii=False) + "\n\n"


def _native_tee_factory(question: str, key, uid: str = "", prompt: str = "", eval_call: bool = False):
    """原生链路边透传边收集（tee）：流正常结束（[DONE] 或 final:true）才回填缓存+P2记账。
    key=None（未算出指纹/多轮）仍创建 tee 用于 P2 记账（只是不回填缓存）。"""
    state = {"buf": b"", "answer": "", "ref": None, "done": False, "err": False,
             "vec": None, "fp": key[0] if key else None, "psig": key[1] if key else None,
             "t0": time.time(), "uid": uid, "prompt": prompt, "eval": bool(eval_call)}

    async def tee(chunk: bytes):
        st = state
        st["buf"] += chunk
        while b"\n" in st["buf"]:
            ln, st["buf"] = st["buf"].split(b"\n", 1)
            ln = ln.strip()
            if not ln.startswith(b"data:"):
                continue
            payload = ln[5:].strip()
            if payload == b"[DONE]":
                st["done"] = True
                continue
            try:
                j = json.loads(payload)
            except Exception:
                continue
            # 两种上游格式都要认（实测受限改道/增强透传是 RAGFlow code/data 累计全文帧）：
            # 1) OpenAI choices.delta（原生直透传）
            # 2) {"code":0,"data":{"answer":累计全文,"final":bool,"reference":{...}}}
            d = ((j.get("choices") or [{}])[0].get("delta")) or {}
            if isinstance(d.get("content"), str):
                st["answer"] += d["content"]
            if isinstance(d.get("final_content"), str):
                st["answer"] = d["final_content"]
            if d.get("reference") is not None:
                st["ref"] = d["reference"]
            jd = j.get("data")
            if isinstance(jd, dict):
                if isinstance(jd.get("answer"), str) and jd["answer"]:
                    st["answer"] = jd["answer"]  # 累计全文覆盖
                if jd.get("reference") is not None:
                    st["ref"] = jd["reference"]
                if jd.get("final"):
                    st["done"] = True
            elif jd is True:
                st["done"] = True
            if j.get("code") not in (None, 0):
                st["err"] = True  # 错误帧不回填
        return chunk

    async def _do_store(fallback_ref=None):
        st = state
        # P2 记账：原生回答估算（引擎流式不带 usage），无论缓存开关都记
        try:
            LLMLOG.record_estimated("answer", answer_llm_id(),
                                    st["prompt"] or question, st["answer"],
                                    int((time.time() - st["t0"]) * 1000),
                                    uid=st["uid"], ok=st["done"] and not st["err"],
                                    eval_call=st["eval"])
        except Exception:
            pass
        if not st["fp"]:
            return  # 无缓存键（多轮/带历史追问）只记账不回填
        try:
            vec = await SC.embed(question)
            if vec is None:
                return
            ref = st["ref"] if st["ref"] is not None else fallback_ref
            reference = ref if isinstance(ref, dict) else {"chunks": ref or [], "doc_aggs": []}
            SC.store(question, vec, st["fp"], st["psig"], st["answer"], reference)
        except Exception:
            pass  # 回填失败静默

    async def finish(fallback_ref=None):
        st = state
        if not st["done"] or st["err"] or not st["answer"].strip():
            return
        # 2026-12-08 实测坑：BaseHTTPMiddleware 在响应体发完后立刻取消 call_next
        # 任务组——生成器收尾里再 await（embed HTTP 调用）必吃 CancelledError。
        # 回填必须丢进独立 asyncio task，与响应生命周期解耦。
        asyncio.create_task(_do_store(fallback_ref))

    return tee, finish


def _sse_queue_frame(ahead: int) -> bytes:
    """排队帧用 RAGFlow 原生 OpenAI 流格式（delta.queue），streamChat 才解析得到。"""
    return ("data:" + json.dumps({"choices": [{"delta": {"queue": ahead}}]}, ensure_ascii=False) + "\n\n").encode("utf-8")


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


# ---- 百炼 chat 调用（OpenAI 兼容协议）----
# 与 _client 相同 trust_env=False：外网请求也不走本机工具代理（间歇 502 的坑）。
async def _bailian_chat(messages: list, model: str | None = None,
                        max_tokens: int = 2048, temperature: float = 0.0,
                        timeout: float = 180.0, purpose: str = "bailian") -> str:
    """调百炼 chat completions，返回文本内容。失败抛 RuntimeError（带 HTTP 状态与响应片段）。
    enable_thinking=False：qwen3.7-plus 默认带思考（实测 2 字回复烧 19 个思考 token），
    复核/OCR 只要结论不要过程，关掉省额度；网关不认该参数时自动去掉重试一次。
    P2 记账：取 API 真实 usage（可对账），estimated=False。"""
    if not BAILIAN["key"]:
        raise RuntimeError("百炼 API Key 未配置（proxy/.env 的 DASHSCOPE_API_KEY）")
    body = {"model": model or BAILIAN["review_model"], "messages": messages,
            "max_tokens": max_tokens, "temperature": temperature,
            "enable_thinking": False}
    t0 = time.time()
    async with httpx.AsyncClient(base_url=BAILIAN["base"], trust_env=False,
                                 timeout=httpx.Timeout(timeout, connect=15.0)) as c:
        for attempt in (0, 1):
            r = await c.post("/chat/completions", json=body,
                             headers={"Authorization": f"Bearer {BAILIAN['key']}"})
            if r.status_code == 400 and attempt == 0 and "enable_thinking" in r.text:
                body.pop("enable_thinking", None)
                continue
            break
        ms = int((time.time() - t0) * 1000)
        if r.status_code != 200:
            LLMLOG.record(purpose, body["model"], 0, 0, ms, ok=False, estimated=False)
            raise RuntimeError(f"百炼 {body['model']} HTTP {r.status_code}: {r.text[:200]}")
        d = r.json()
        usage = d.get("usage") or {}
        tin = int(usage.get("prompt_tokens") or 0)
        tout = int(usage.get("completion_tokens") or 0)
        if not tin and not tout:  # 网关偶发不带 usage → 估算兜底并标记
            tin = LLMLOG.estimate_tokens(json.dumps(messages, ensure_ascii=False))
            tout = LLMLOG.estimate_tokens(((d.get("choices") or [{}])[0].get("message") or {}).get("content") or "")
            LLMLOG.record(purpose, body["model"], tin, tout, ms, ok=True, estimated=True)
        else:
            LLMLOG.record(purpose, body["model"], tin, tout, ms, ok=True, estimated=False)
        return ((d.get("choices") or [{}])[0].get("message") or {}).get("content") or ""


def _bailian_json(raw: str):
    """容错解析模型输出的 JSON（剥 markdown 代码块 / 前后杂文）。失败返回 None。"""
    s = str(raw or "").strip()
    if s.startswith("```"):
        s = s.split("```")[1] if "```" in s[3:] else s[3:]
        s = s.replace("json\n", "", 1).strip()
    for lo, hi in (("{", "}"), ("[", "]")):
        a, b = s.find(lo), s.rfind(hi)
        if a >= 0 and b > a:
            try:
                return json.loads(s[a:b + 1])
            except Exception:
                continue
    return None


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
        "answer_model": CFG.get("answer_model") or "cloud",
        "answer_models": ANSWER_MODELS,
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
    if "answer_model" in body:
        am = str(body["answer_model"] or "").strip()
        if am not in ("cloud", "local"):
            return JSONResponse({"ok": False, "error": "answer_model 只能是 cloud / local"}, status_code=400)
        CFG["answer_model"] = am

    try:
        _save_config(CFG)
    except Exception as ex:
        return JSONResponse({"ok": False, "error": f"写入配置文件失败: {ex}"}, status_code=500)
    return {"ok": True, "base_url": CFG["base_url"], "api_key_masked": _mask(CFG["api_key"]),
            "answer_model": CFG.get("answer_model") or "cloud"}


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


# ---- 三类题型的出题 prompt（P0-2 考卷升级） ----
# fact       事实类：答案能在原文一句话里直接找到（第一阶段已验收 >90%）
# paraphrase 同义改写类：问题刻意换说法/口语化/间接问法，考"换个问法还能不能检索到"
# reasoning  单文档推理类：答案要综合同一份文档的多处信息（汇总/对比/条件判断/计算）
_QTYPE_PROMPTS = {
    "fact": (
        "请严格依据文档原文出 {n} 道中文【事实类】问答题。\n"
        "要求：\n"
        "1. 答案必须能在原文中直接找到，不得编造、不得推理延伸；\n"
        "2. 优先出含具体数字、期限、金额、比例、条件的问题；\n"
        "3. 问法直接明了，用文档中的规范术语提问；\n"
    ),
    "paraphrase": (
        "请严格依据文档原文出 {n} 道中文【同义改写类】问答题。\n"
        "这类题专门考察检索系统对'换个问法'的鲁棒性，要求：\n"
        "1. 答案必须能在原文中直接找到（和事实题一样有标准答案），但【问题本身必须刻意换说法】：\n"
        "   - 把文档术语换成口语/俗称（如'违约金'问成'毁约要赔多少钱'）；\n"
        "   - 用场景化、间接的问法（如'试用期最长多久'问成'新员工最长能被考察几个月'）；\n"
        "   - 调整语序、用同义词替换，让问题与原文措辞重合度尽量低；\n"
        "2. 问题不得直接照抄原文句子，不得出现原文中的关键术语原词（答案里可以有）；\n"
        "3. 换说法后语义必须仍唯一指向原文那个答案，不得产生歧义；\n"
        "4. 每题额外输出 original_question 字段：改写前用文档规范术语的直白问法"
        "（如改写后是'毁约要赔多少钱'，改写前就是'违约金的比例是多少'），"
        "供人工对比查看改写了什么；question 字段仍是改写后的问法；\n"
    ),
    "reasoning": (
        "请严格依据文档原文出 {n} 道中文【单文档推理类】问答题。\n"
        "最重要的约束：每道题必须是【计算题、多条款汇总题或跨情形对比题】，"
        "答案是一个需要推导才能得到的新结论（如合计数值、条件组合、差异对比），"
        "绝不能是原文里现成写着的一句话。单纯问'某条规定是什么'一律不合格。\n"
        "这类题考察'把同一份文档里多处信息综合起来'的能力，要求：\n"
        "1. 每道题的答案必须综合【同一份文档】中至少两处不同位置的信息才能得出，"
        "例如：汇总多个条款、对比两种情形、按条件判断适用规则、简单计算（求和/差额/期限推算）；\n"
        "2. 【硬性检验】答案不得在原文任何单独一句话里完整出现——若一句话就能照抄出答案，"
        "那是事实题不是推理题，必须换题。evidence 必须包含至少两句来自不同条款/位置的原文；\n"
        "3. 答案必须能从给定原文严格推导出来，不得依赖原文之外的知识，不得编造；\n"
        "4. 不得跨文档出题（一道题只涉及一份文档）；\n"
        "5. evidence 字段把推导所依据的原文句子都摘出来（可多句，用'；'分隔，总长不超过200字）；\n"
        "6. 优先出'满足什么条件才能…''A和B有什么区别''总共/合计是多少'这类需要综合的问题；\n"
    ),
}
_QTYPE_COMMON = (
    "通用要求：\n"
    "a. 每题用 doc_index 字段标注答案出自哪份文档：填文档段落的编号数字（素材里【文档#N：文件名】的 N），"
    "不要自己写文件名——文件名由程序按编号回填，杜绝标错；\n"
    "b. evidence 字段【逐字照抄】原文中包含答案依据的【连续片段】（事实/改写类不超过80字）："
    "不得改写、不得增删任何字（包括'累计''应当'这类修饰词）、不得省略号截断后用改写衔接、"
    "不得跳过中间从句把两头拼起来（要引用就整段连续照抄，宁可多抄几个字）；"
    "答案在表格里时，照抄该表格【整行】原文（含行内全部数字与分隔符），不得只挑某一列、"
    "不得把表头的单位/百分号补进数字旁；"
    "引文会被程序逐字核对，对不上的题直接作废重出；\n"
    "c. expected_answer 写完整、自包含的标准答案（含数字与单位）；\n"
    "d. 只输出 JSON 数组，不要任何解释文字、不要 markdown 代码块。\n"
    "数组每项字段：id（如 Q-001）、question、expected_answer、doc_index、evidence。\n\n"
)

# evidence 归一化：去空白与常见标点（与前端体检 evNorm 同口径），只比文字本身
import re as _re
_EV_STRIP = _re.compile(r"[\s，。？！；：、（）()\[\]【】《》〈〉「」『』\"'“”‘’·…—\-,.?!;:]")
_EV_HTML = _re.compile(r"<[^>]+>")
# 连体字拆平（2026-12-03 依据待核误判根因①）：英文学术 PDF 排版把 fi/fl 印成单字符
# ﬁ/ﬂ，模型引文写正常字母，逐字比对必假错。NFKC 把 ﬁ→fi、全角→半角统一拆平。
import unicodedata as _unicodedata
def _ev_norm(s: str) -> str:
    # 先去 HTML 标签（与前端 evNorm 同口径）：laws/manual 模板把表格存成 <table> HTML
    s = _EV_HTML.sub(" ", str(s or ""))
    s = _unicodedata.normalize("NFKC", s)
    # 断行连字符还原（根因⑤）：双栏窄行排版把 objective 断成 "ob-\njective"，
    # 模型引文写完整词，比对前把「字母-换行字母」还原成整词（仅换行场景，不动真连字符）
    s = _re.sub(r"([A-Za-z])-\s*\n\s*([A-Za-z])", r"\1\2", s)
    # 脚注编号剔除（根因⑥配套）：素材提取已删上标脚注，但模型引文可能带 [5] 字样
    # （旧卷/模型自己补的），比对前把 [数字] 统一去掉，两边口径一致
    s = _re.sub(r"\[\d{1,3}\]", "", s)
    return _EV_STRIP.sub("", s).lower()

def _verify_item(it: dict, passages: list) -> dict:
    """出卷质检（源头保证考卷可信）：
    1. target_doc 由程序按 doc_index 回填，LLM 报的文件名仅作参考纠错；
    2. evidence 与出题素材逐字（归一化后）比对：
       - 完整命中 → evidence_verified=True
       - 部分命中 → 标记 False + 命中率，前端提示人工复核
       - 推理题 evidence 是多句拼接（'；'分隔），逐句校验，全部命中才算 True
    """
    idx = it.get("doc_index")
    doc = None
    if isinstance(idx, int) and 1 <= idx <= len(passages):
        doc = passages[idx - 1]["doc"]
    elif isinstance(idx, str) and idx.strip().isdigit():
        i = int(idx.strip())
        if 1 <= i <= len(passages):
            doc = passages[i - 1]["doc"]
    if not doc:
        # 编号缺失/越界：退回 LLM 自报文件名的精确匹配；再不行按 evidence 命中素材反查
        td = str(it.get("target_doc") or "").strip()
        names = [p["doc"] for p in passages]
        if td in names:
            doc = td
        else:
            evn = _ev_norm(it.get("evidence"))
            if evn:
                for p in passages:
                    if evn[:40] and evn[:40] in _ev_norm(p["text"]):
                        doc = p["doc"]; break
            if not doc:
                doc = names[0] if names else ""
    it["target_doc"] = doc
    # evidence 逐字校验：在该题目标文档的素材里找（推理题按'；'拆句逐句验）
    src = next((p["text"] for p in passages if p["doc"] == doc), "")
    src_n = _ev_norm(src)
    ev = str(it.get("evidence") or "")
    parts = [x for x in _re.split(r"[;；]", ev) if _ev_norm(x)] if it.get("type") == "reasoning" else [ev]
    hits = sum(1 for x in parts if _ev_norm(x) and _ev_norm(x) in src_n)
    it["evidence_verified"] = bool(parts) and hits == len(parts)
    it["evidence_hit_ratio"] = round(hits / len(parts), 2) if parts else 0
    # 推理题纯度硬校验（2026-12-03 用户抓出 R-006 伪推理后加）：
    # 出题模型会把一句长句拆成两半冒充"多处综合"。程序定位各段依据在原文的位置：
    #   ① 只有一段依据 → 不是推理；② 各段紧挨（间隔<30字，即同句/相邻分句）→ 伪推理；
    #   ③ 标准答案能在原文单句里完整找到 → 事实题冒充。命中任一 → reasoning_pseudo 标记，
    # 主循环据此剔除重出（不靠模型自觉，双盲复核只管答案一致性拦不住这类）。
    if it.get("type") == "reasoning":
        pseudo = None
        if len(parts) < 2:
            pseudo = "依据只有一段，不构成多处综合"
        else:
            spans = []
            for x in parts:
                xn = _ev_norm(x)
                pos = src_n.find(xn) if xn else -1
                if pos >= 0:
                    spans.append((pos, pos + len(xn)))
            if len(spans) == len(parts):
                spans.sort()
                gap = min(b[0] - a[1] for a, b in zip(spans, spans[1:]))
                if gap < 30:
                    pseudo = f"各段依据在原文中紧挨（间隔{gap}字），实为同一句/相邻分句"
        if not pseudo:
            ans_n = _ev_norm(it.get("expected_answer"))
            if ans_n and len(ans_n) >= 8:
                # 单句粒度找答案：按句号/分号/换行切原文，答案完整落在某一句内 → 伪推理
                for sent in _re.split(r"[。；;\n]", src):
                    if ans_n in _ev_norm(sent):
                        pseudo = "标准答案可在原文单句内完整找到，属事实题"
                        break
        if pseudo:
            it["reasoning_pseudo"] = pseudo
    return it


# ---- 扫描件/图片 GT：百炼视觉 OCR（2026-12-02）----
# 扫描版 PDF（无文字层）与图片文件，本地提取器读不出字。走百炼视觉模型逐页读字：
#   按量付费通道 → qwen-vl-ocr（专用 OCR，表格→HTML、公式→LaTeX）
#   Token Plan 套餐 → qwen3.7-plus 视觉通路（套餐无专用 OCR 模型，实测整字读出无误）
# ⚠️ OCR 与 pdfplumber 毛病相反：OCR 顺序对但可能"编字"（幻觉），故 OCR 文本只作
# GT 参考（出卷素材/体检裁判），前端体检对 ocr 来源的判定会注明"OCR 识别，非逐字铁证"。
_OCR_MAX_PAGES = 20   # 单次最多 OCR 页数（套餐按请求计额度，防大 PDF 烧穿）
_OCR_PROMPT = ("逐字读出这一页里的全部文字内容，保持原有阅读顺序；"
               "表格用文本行表示（每行单元格用空格分隔）；公式尽量写成 LaTeX。"
               "只输出读到的内容本身，不要任何解释、不要编造看不清的字（看不清用[?]标记）。")

async def _ocr_image_bytes(png: bytes, mime: str = "image/png") -> str:
    import base64
    content = [
        {"type": "image_url", "image_url": {"url": f"data:{mime};base64," + base64.b64encode(png).decode()}},
        {"type": "text", "text": _OCR_PROMPT},
    ]
    return await _bailian_chat([{"role": "user", "content": content}],
                               model=BAILIAN["ocr_model"], max_tokens=4096, timeout=240.0,
                               purpose="ocr")

async def _ocr_source_text(data: bytes, filename: str) -> str:
    """扫描件 PDF / 图片 → 逐页 OCR 文本。页数超上限时截断并在文末注明。"""
    ext = os.path.splitext(filename or "")[1].lower()
    if ext in (".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".tiff", ".tif"):
        mime = "image/jpeg" if ext in (".jpg", ".jpeg") else f"image/{ext.lstrip('.')}"
        return await _ocr_image_bytes(data, mime)
    # 扫描 PDF：pymupdf 渲染逐页 PNG（仅渲染用途，文字提取主路仍是 pdfplumber）
    import pymupdf
    doc = pymupdf.open(stream=data, filetype="pdf")
    try:
        n = min(len(doc), _OCR_MAX_PAGES)
        parts = []
        for i in range(n):
            pix = doc[i].get_pixmap(matrix=pymupdf.Matrix(2, 2))
            t = await _ocr_image_bytes(pix.tobytes("png"))
            if t.strip():
                parts.append(t.strip())
        text = "\n\n".join(parts)
        if len(doc) > n:
            text += f"\n\n[注：仅 OCR 前 {n} 页 / 共 {len(doc)} 页]"
        return text
    finally:
        doc.close()


# ---- 双盲复核（VietMed-MCQ 口径，arXiv 2601.03792）----
# 出题模型（RAGFlow 侧 DeepSeek）自己出的题自己说了算不算数：字符串校验只能证明
# "没抄错"，证明不了"题目可答且答案唯一正确"。故让【另一家族】的百炼模型
# 遮住标准答案、只给题目+原文重答一遍，两答案一致才收；不一致重出（有限次数）。
_BLIND_ROUNDS = 2          # 初始出题 + 最多 2 轮重出
_BLIND_CONCURRENCY = 4     # 并发复核数（套餐限流保护）

_BLIND_PROMPT = (
    "你是阅卷复核员。下面给你一道题和它的依据原文（原文是唯一信息来源）。\n"
    "请只依据原文回答这道题，答案要完整、自包含（含数字与单位）。\n"
    "若原文不足以回答，answer 填 \"无法回答\"。\n"
    "只输出 JSON 对象：{\"answer\": \"...\"}，不要解释。\n\n"
    "【题目】{q}\n\n【依据原文】\n{src}"
)

_JUDGE_PROMPT = (
    "判断两个答案对同一道题是否【实质一致】：核心事实、数字、单位、条件都相同即一致，"
    "措辞/详略/语序差异不影响；数字不同、条件不同、一方无法回答则不一致。\n"
    "只输出 JSON 对象：{\"same\": true 或 false}。\n\n"
    "【题目】{q}\n【答案A】{a}\n【答案B】{b}"
)

async def _blind_review_one(it: dict, passages: list, sem: asyncio.Semaphore) -> dict:
    """单题双盲复核：遮答案重答 → 一致性判定。就地写 review 字段。
    review: {status: 'pass'|'fail'|'error', blind_answer, reason?}"""
    src = next((p["text"] for p in passages if p["doc"] == it.get("target_doc")), "")
    if not src.strip():
        it["review"] = {"status": "error", "reason": "找不到该题目标文档的出题素材"}
        return it
    async with sem:
        try:
            raw = await _bailian_chat(
                [{"role": "user", "content": _BLIND_PROMPT.replace("{q}", it["question"]).replace("{src}", src[:12000])}],
                max_tokens=1024, purpose="review_blind")
            d = _bailian_json(raw)
            blind = str((d or {}).get("answer") or "").strip()
            if not blind:
                it["review"] = {"status": "error", "reason": "复核模型未返回合法答案"}
                return it
            raw2 = await _bailian_chat(
                [{"role": "user", "content": _JUDGE_PROMPT.replace("{q}", it["question"])
                    .replace("{a}", it["expected_answer"]).replace("{b}", blind)}],
                max_tokens=256, purpose="review_judge")
            d2 = _bailian_json(raw2)
            same = bool((d2 or {}).get("same"))
            it["review"] = {"status": "pass" if same else "fail", "blind_answer": blind[:300]}
            if not same:
                it["review"]["reason"] = "双盲重答与标准答案不一致"
        except Exception as ex:
            it["review"] = {"status": "error", "reason": str(ex)[:200]}
    return it


async def _blind_review(items: list, passages: list, job: dict) -> tuple[list, list]:
    """批量双盲复核。fail 的题剔除（由调用方决定是否重出）；error 的题保留但标记
    （百炼故障不该把整卷废掉——诚实降级，前端可见"未复核"）。返回 (kept, dropped)。"""
    if not BAILIAN["key"]:
        for it in items:
            it["review"] = {"status": "error", "reason": "百炼 Key 未配置，未复核"}
        return items, []
    sem = asyncio.Semaphore(_BLIND_CONCURRENCY)
    await asyncio.gather(*(_blind_review_one(it, passages, sem) for it in items))
    kept = [it for it in items if it.get("review", {}).get("status") != "fail"]
    dropped = [it for it in items if it.get("review", {}).get("status") == "fail"]
    return kept, dropped


async def _gen_one_type(c, headers, qtype: str, n: int, material: str, id_prefix: str, extra: str = ""):
    """单题型出题：调 chat 模型 → 容错解析 JSON 数组。返回 (items, error)。
    extra：附加约束（如按文档配额），拼在通用要求之后。"""
    prompt = _QTYPE_PROMPTS[qtype].format(n=n) + _QTYPE_COMMON + (extra or "") + f"文档原文：\n{material}"
    t0 = time.time()
    try:
        r = await c.post(
            "/api/v1/chat/completions",
            json={"model": "model", "llm_id": ANSWER_MODELS["cloud"],  # 出题固定公网（评测类）
                  "messages": [{"role": "user", "content": prompt}],
                  "stream": False, "temperature": 0.2},
            headers=headers, timeout=280.0,
        )
        ms = int((time.time() - t0) * 1000)
        if r.status_code != 200:
            LLMLOG.record_estimated("gen", "deepseek-ai/DeepSeek-V3.1", prompt, "", ms, ok=False)
            return [], f"{qtype} 出题模型返回 {r.status_code}: {r.text[:200]}"
        data = r.json()
        content = (data.get("data") or {}).get("answer") or ""
        if not content:
            content = ((data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
        LLMLOG.record_estimated("gen", "deepseek-ai/DeepSeek-V3.1", prompt, content, ms)
    except Exception as ex:
        LLMLOG.record_estimated("gen", "deepseek-ai/DeepSeek-V3.1", prompt, "", int((time.time() - t0) * 1000), ok=False)
        return [], f"{qtype} 出题失败: {ex}"

    raw = content.strip()
    if raw.startswith("```"):
        raw = raw.split("```")[1] if "```" in raw[3:] else raw[3:]
        raw = raw.replace("json\n", "", 1).strip()
    s, e = raw.find("["), raw.rfind("]")
    if s < 0 or e <= s:
        return [], f"{qtype} 模型未返回合法 JSON 数组"
    try:
        arr = json.loads(raw[s:e + 1])
    except Exception as ex:
        return [], f"{qtype} JSON 解析失败: {ex}"

    items = []
    for i, it in enumerate(arr[:n]):
        if not isinstance(it, dict):
            continue
        q = str(it.get("question") or "").strip()
        a = str(it.get("expected_answer") or "").strip()
        if not q or not a:
            continue
        item = {
            "id": f"{id_prefix}-{i + 1:03d}",
            "question": q,
            "expected_answer": a,
            "target_doc": str(it.get("target_doc") or "").strip(),
            "doc_index": it.get("doc_index"),
            "evidence": str(it.get("evidence") or "").strip(),
            "type": qtype,
        }
        # 改写题带"改写前"直白问法，前端对比展示（2026-12-03 用户要求）
        if qtype == "paraphrase":
            oq = str(it.get("original_question") or "").strip()
            if oq:
                item["original_question"] = oq
        items.append(item)
    if not items:
        return [], f"{qtype} 模型返回的题目均不合法"
    return items, None


# ---- 出题后台任务：进度落盘，刷新/切页不丢 ----
# 任务状态存 proxy/gen_jobs/<job_id>.json，每完成一个题型就写盘。
# 前端刷新后凭 localStorage 里的 job_id 轮询 /rag/gen-testset-status 恢复进度与结果。
GEN_JOBS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "gen_jobs")
os.makedirs(GEN_JOBS_DIR, exist_ok=True)
_GEN_JOBS = {}  # job_id -> dict（内存态；落盘副本用于跨刷新恢复）


def _job_path(job_id: str) -> str:
    return os.path.join(GEN_JOBS_DIR, f"{job_id}.json")


def _save_job(job: dict):
    try:
        with open(_job_path(job["id"]), "w", encoding="utf-8") as f:
            json.dump(job, f, ensure_ascii=False)
    except Exception:
        pass


def _load_job(job_id: str):
    if job_id in _GEN_JOBS:
        return _GEN_JOBS[job_id]
    p = _job_path(job_id)
    if os.path.exists(p):
        try:
            job = json.load(open(p, encoding="utf-8"))
            # 孤儿任务：磁盘 running 但本进程内存没有 → 代理在任务途中重启过，
            # 后台协程已死，永远不会再有进度。诚实标 error，别让前端无限轮询。
            if job.get("status") == "running":
                job["status"] = "error"
                job["error"] = "代理服务在出题途中重启，任务已中断（已上传文件保留，可重新发起出卷）"
                job["finishedAt"] = time.time()
                _GEN_JOBS[job_id] = job
                _save_job(job)
            return job
        except Exception:
            pass
    return None


async def _run_gen_job(job_id: str, body: dict):
    """后台执行出题：逐题型生成、逐题型落盘。异常也写盘，前端可查到失败原因。
    用户取消（status=cancelled）时不再覆盖状态，已生成题目直接丢弃。"""
    job = _GEN_JOBS[job_id]
    try:
        items, errors = await _gen_testset_core(body, job)
        if job.get("status") == "cancelled":
            return
        job["items"] = items
        job["errors"] = errors
        job["status"] = "done" if items else "error"
        if not items:
            job["error"] = "；".join(errors) or "模型返回的题目均不合法"
    except Exception as ex:
        if job.get("status") == "cancelled":
            return
        job["status"] = "error"
        job["error"] = str(ex)
    job["finishedAt"] = time.time()
    _save_job(job)


@app.post("/rag/gen-testset")
async def gen_testset(request: Request):
    """把测试文档转成封存考卷（后台任务模式）：立即返回 job_id，进度可轮询。

    body: {
      "dataset_id": "...",        必填，出题所依据的知识库
      "doc_names": ["a.pdf"],     可选，限定文档范围（不传则全库检索）
      "count": 20,                出题总数，默认 20，上限 60
      "qtypes": ["fact","paraphrase","reasoning"],  可选，题型及配额均分；
                                  不传则默认 ["fact"]（兼容旧行为）
      "seed_text": "..."          可选，用户直接粘贴的测试文档原文
    }
    返回 {"ok": true, "job_id": "..."}；用 GET /rag/gen-testset-status?job_id= 轮询。
    任务在服务端后台执行并逐题型落盘，前端刷新/切页不影响生成。
    """
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是合法 JSON"}, status_code=400)
    err = AUTH.guard_rag_body(request.state.user, body)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=403)
    ds_id = str(body.get("dataset_id") or "").strip()
    seed = str(body.get("seed_text") or "").strip()
    if not ds_id and not seed:
        return JSONResponse({"ok": False, "error": "缺少 dataset_id 或 seed_text"}, status_code=400)
    if not str(CFG["api_key"]).strip():
        return JSONResponse({"ok": False, "error": "API Key 未配置"}, status_code=400)

    job_id = f"gen_{uuid.uuid4().hex[:12]}"
    qtypes = [str(x) for x in (body.get("qtypes") or ["fact"]) if str(x) in _QTYPE_PROMPTS] or ["fact"]
    job = {
        "id": job_id, "status": "running", "createdAt": time.time(),
        "datasetId": ds_id, "category": str(body.get("category") or ""),
        "qtypes": qtypes, "doneTypes": [], "items": [], "errors": [],
        "error": None, "finishedAt": None,
        "owner": request.state.user["id"],  # P2-8：任务按创建者隔离
    }
    _GEN_JOBS[job_id] = job
    _save_job(job)
    asyncio.get_event_loop().create_task(_run_gen_job(job_id, body))
    return {"ok": True, "job_id": job_id}


# ---- 上传文档出卷（2026-12-03，用户拍板：出卷独立于跑分，传文档→出卷→导出）----
# 八格式基准（用户长期约定）：PDF / DOCX / XLSX / PPTX / Markdown / HTML / TXT / 图片。
# 文件存 gen_jobs/uploads/<job_id>/，后台任务直接读源文件提取（扫描件/图片走 OCR），
# 与"从库挑文档"共用同一套出题+双盲复核+重出流程。不建知识库、不碰 RAGFlow。
_GEN_UPLOAD_EXTS = {
    ".pdf", ".docx", ".xlsx", ".pptx", ".md", ".markdown",
    ".html", ".htm", ".txt",
    ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".tiff", ".tif",
}

@app.post("/rag/gen-testset-upload")
async def gen_testset_upload(request: Request):
    """multipart 上传文档出卷：files=八格式文件（1~10 个），count/qtypes/category 表单字段。
    立即返回 job_id，进度走 /rag/gen-testset-status（与库出卷同一套）。"""
    if not str(CFG["api_key"]).strip():
        return JSONResponse({"ok": False, "error": "API Key 未配置"}, status_code=400)
    try:
        form = await request.form()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求必须是 multipart 表单"}, status_code=400)
    files = [f for f in form.getlist("files") if getattr(f, "filename", None)]
    if not files:
        return JSONResponse({"ok": False, "error": "没有收到文件"}, status_code=400)
    if len(files) > 10:
        return JSONResponse({"ok": False, "error": "单次最多 10 个文档"}, status_code=400)
    bad = [f.filename for f in files
           if os.path.splitext(f.filename)[1].lower() not in _GEN_UPLOAD_EXTS]
    if bad:
        return JSONResponse({"ok": False, "error":
            "不支持的格式：" + "、".join(bad) + "（支持 PDF/DOCX/XLSX/PPTX/Markdown/HTML/TXT/图片）"},
            status_code=415)
    try:
        count = max(1, min(60, int(form.get("count") or 20)))
    except Exception:
        count = 20
    try:
        qtypes_in = json.loads(form.get("qtypes") or '["fact"]')
    except Exception:
        qtypes_in = ["fact"]
    qtypes = [str(x) for x in qtypes_in if str(x) in _QTYPE_PROMPTS] or ["fact"]

    job_id = f"gen_{uuid.uuid4().hex[:12]}"
    up_dir = os.path.join(GEN_JOBS_DIR, "uploads", job_id)
    os.makedirs(up_dir, exist_ok=True)
    saved = []
    for i, f in enumerate(files):
        data = await f.read()
        if len(data) > 30 * 1024 * 1024:
            return JSONResponse({"ok": False, "error": f"{f.filename} 超过 30MB 上限"}, status_code=413)
        # 文件名只留基名（防路径穿越），重名加序号
        name = os.path.basename(f.filename) or f"文档{i + 1}"
        p = os.path.join(up_dir, name)
        k = 1
        while os.path.exists(p):
            stem, ext = os.path.splitext(name)
            p = os.path.join(up_dir, f"{stem}_{k}{ext}"); k += 1
        with open(p, "wb") as fp:
            fp.write(data)
        saved.append(p)

    job = {
        "id": job_id, "status": "running", "createdAt": time.time(),
        "datasetId": "", "category": str(form.get("category") or "上传文档"),
        "qtypes": qtypes, "doneTypes": [], "items": [], "errors": [],
        "error": None, "finishedAt": None,
        "source": "upload", "uploadNames": [os.path.basename(p) for p in saved],
        "owner": request.state.user["id"],  # P2-8：任务按创建者隔离
    }
    _GEN_JOBS[job_id] = job
    _save_job(job)
    body = {"count": count, "qtypes": qtypes, "category": job["category"],
            "upload_files": saved}
    asyncio.get_event_loop().create_task(_run_gen_job(job_id, body))
    return {"ok": True, "job_id": job_id}


def _job_visible(u: dict, job: dict) -> bool:
    """P2-8：出题任务归属。无 owner 的历史任务仅 admin 可见。"""
    owner = job.get("owner")
    return u["role"] in ("admin", "developer") or (owner and owner == u["id"])


@app.post("/rag/gen-testset-cancel")
async def gen_testset_cancel(request: Request):
    """取消出题任务并清空记录：标记 cancelled、丢弃已生成题目、删除落盘文件。
    body: {"job_id": "..."}。在途的 LLM 调用无法中断，但其结果会被丢弃。"""
    try:
        body = await request.json()
    except Exception:
        body = {}
    job_id = str(body.get("job_id") or "").strip()
    job = _GEN_JOBS.get(job_id) or _load_job(job_id)
    if not job:
        return {"ok": True, "already": True}  # 任务本就不存在，视为已清
    if not _job_visible(request.state.user, job):
        return JSONResponse({"ok": False, "error": "无权操作该任务"}, status_code=403)
    job["status"] = "cancelled"
    job["items"] = []
    job["error"] = "已取消"
    job["finishedAt"] = time.time()
    _GEN_JOBS[job_id] = job
    try:
        p = _job_path(job_id)
        if os.path.exists(p):
            os.remove(p)
    except Exception:
        pass
    return {"ok": True}


@app.post("/rag/gen-testset-delete")
async def gen_testset_delete(request: Request):
    """删除服务端出题任务记录（含落盘文件与上传原件）。「领回考卷」提示的删除按钮用。
    body: {"job_id": "..."}。running 任务拒绝删除（先停止出题再删），防误删在跑任务。"""
    try:
        body = await request.json()
    except Exception:
        body = {}
    job_id = str(body.get("job_id") or "").strip()
    if not re.fullmatch(r"gen_[0-9a-f]{6,32}", job_id):
        return JSONResponse({"ok": False, "error": "job_id 不合法"}, status_code=400)
    job = _GEN_JOBS.get(job_id) or _load_job(job_id)
    if job and not _job_visible(request.state.user, job):
        return JSONResponse({"ok": False, "error": "无权操作该任务"}, status_code=403)
    if job and job.get("status") == "running" and job_id in _GEN_JOBS:
        return JSONResponse({"ok": False, "error": "任务正在出题中，请先停止出题再删除"}, status_code=409)
    _GEN_JOBS.pop(job_id, None)
    try:
        p = _job_path(job_id)
        if os.path.exists(p):
            os.remove(p)
    except Exception:
        pass
    # 上传原件一并清理（仅限本任务专属目录，job_id 已白名单校验，无穿越风险）
    updir = os.path.join(GEN_JOBS_DIR, "uploads", job_id)
    if os.path.isdir(updir):
        try:
            shutil.rmtree(updir)
        except Exception:
            pass
    return {"ok": True}


@app.get("/rag/gen-testset-latest")
async def gen_testset_latest(request: Request):
    """当前最新出题任务（优先返回运行中的）：前端刷新/换标签页后接管在跑任务。
    只扫本进程内存 + 磁盘最近 20 个 job 文件，按 createdAt 取最新。
    P2-8：只返回当前用户自己的任务（admin 全量）。"""
    u = request.state.user
    cands = [j for j in _GEN_JOBS.values() if _job_visible(u, j)]
    try:
        paths = sorted(
            (os.path.join(GEN_JOBS_DIR, f) for f in os.listdir(GEN_JOBS_DIR)
             if f.startswith("gen_") and f.endswith(".json")),
            key=os.path.getmtime, reverse=True)[:20]
        for p in paths:
            try:
                j = json.load(open(p, encoding="utf-8"))
                if j.get("id") not in _GEN_JOBS and _job_visible(u, j):
                    cands.append(j)
            except Exception:
                pass
    except Exception:
        pass
    if not cands:
        return {"ok": True, "status": "none"}
    running = [j for j in cands if j.get("status") == "running" and j.get("id") in _GEN_JOBS]
    pick = max(running or cands, key=lambda j: j.get("createdAt") or 0)
    return {
        "ok": True, "job_id": pick["id"], "status": pick["status"],
        "datasetId": pick.get("datasetId") or "", "category": pick.get("category") or "",
        "qtypes": pick.get("qtypes") or [], "doneTypes": pick.get("doneTypes") or [],
        "count": len(pick.get("items") or []),
    }


@app.get("/rag/gen-testset-status")
async def gen_testset_status(request: Request, job_id: str = ""):
    """查询出题任务进度/结果。running 时返回已完成题型与已生成题目（增量）。"""
    job = _load_job(str(job_id).strip())
    if not job:
        return JSONResponse({"ok": False, "error": "任务不存在或已过期"}, status_code=404)
    if not _job_visible(request.state.user, job):
        return JSONResponse({"ok": False, "error": "无权查看该任务"}, status_code=403)
    return {
        "ok": True, "job_id": job["id"], "status": job["status"],
        "qtypes": job.get("qtypes") or [], "doneTypes": job.get("doneTypes") or [],
        "items": job.get("items") or [], "count": len(job.get("items") or []),
        "errors": job.get("errors") or [], "error": job.get("error"),
        "category": job.get("category") or "",
        "reviewing": job.get("reviewing"),   # 正在双盲复核的题型（null=无）
        "blindReview": bool(BAILIAN["key"]), # 本卷是否带双盲复核
    }


async def _gen_testset_core(body: dict, job: dict):
    """出题核心逻辑（原同步接口主体）：取原文 → 分题型 LLM 出题 → 规范化。
    每完成一个题型即更新 job 并落盘，供前端增量展示。返回 (items, errors)。"""
    ds_id = str(body.get("dataset_id") or "").strip()
    seed = str(body.get("seed_text") or "").strip()
    upload_files = [str(x) for x in (body.get("upload_files") or []) if str(x).strip()]
    if not ds_id and not seed and not upload_files:
        return JSONResponse({"ok": False, "error": "缺少 dataset_id / seed_text / upload_files"}, status_code=400)
    try:
        count = max(1, min(60, int(body.get("count") or 20)))
    except Exception:
        count = 20
    doc_names = [str(x) for x in (body.get("doc_names") or []) if str(x).strip()]
    # 题型：默认只出事实题（兼容旧调用）；传入则按顺序均分配额
    qtypes = [str(x) for x in (body.get("qtypes") or ["fact"]) if str(x) in _QTYPE_PROMPTS]
    if not qtypes:
        qtypes = ["fact"]
    quota = {}
    base_n, extra = divmod(count, len(qtypes))
    for i, qt in enumerate(qtypes):
        quota[qt] = base_n + (1 if i < extra else 0)
    qtypes = [qt for qt in qtypes if quota[qt] > 0]

    base = str(CFG["base_url"]).rstrip("/")
    key = str(CFG["api_key"]).strip()
    if not key:
        raise RuntimeError("API Key 未配置")

    headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}

    # 1) 取原文：上传文件 > 用户粘贴文本 > 库内文档源文件（三条路都不喂切片）
    passages = []
    need_reason = "reasoning" in qtypes
    per_chars = 12000 if need_reason else 4000
    if upload_files:
        # 上传出卷：直接读落盘源文件，不建知识库、不碰 RAGFlow
        skipped = []
        for p in upload_files[:10]:
            name = os.path.basename(p)
            try:
                with open(p, "rb") as fp:
                    data = fp.read()
                out = _extract_text(data, name)
            except ValueError as ve:
                skipped.append(f"{name}（{ve}）"); continue
            except Exception as ex:
                skipped.append(f"{name}（源文件提取失败: {ex}）"); continue
            text = out.get("text") or ""
            if not text.strip() and (out.get("scanned") or out.get("image")):
                try:
                    text = await _ocr_source_text(data, name)
                except Exception as ex:
                    skipped.append(f"{name}（扫描件/图片 OCR 失败: {ex}）"); continue
            if text.strip():
                passages.append({"doc": name, "text": text[:per_chars]})
            else:
                skipped.append(f"{name}（源文件无文字内容）")
        if skipped:
            job["errors"] = list(job.get("errors") or []) + [
                "以下文档未参与出题：" + "；".join(skipped)]
            _save_job(job)
        if not passages:
            raise RuntimeError("上传的文档都没能读出文字内容")
    else:
      try:
        async with _client(base) as c:
            if seed:
                passages.append({"doc": "用户提供的测试文档", "text": seed[:12000]})
            else:
                listed = await c.get(
                    f"/api/v1/datasets/{ds_id}/documents",
                    params={"page": 1, "page_size": 100},
                    headers=headers, timeout=30.0,
                )
                docs = ((listed.json().get("data") or {}).get("docs") or []) if listed.status_code == 200 else []
                if doc_names:
                    docs = [d for d in docs if d.get("name") in doc_names]
                if not docs:
                    raise RuntimeError("该知识库没有可用文档")
                # 🔴 取样源独立于被测库切片（2026-12-02 改造，用户质疑"基于解析结果出卷
                # 测不出解析问题"后拍板）：素材改走【源文件提取】（与体检的源文件裁判
                # 同一套 _extract_text），绝不喂 RAGFlow 的切法——否则解析丢的内容
                # 根本进不了考卷，体检永远"全对"，等于自己给自己出题自己批。
                # 参照 ragas generate_with_langchain_docs（自己读原始文档）口径。
                # 源文件提取失败/扫描件无 OCR 时【显式报错跳过】，不悄悄退回切片。
                # 含推理题时每篇取更多字（12000），保证单文档内多处信息可被综合。
                skipped_docs = []
                # 2026-12-03：勾选了文档就全部出题（上限 30 防超时），不再截 10 篇；
                # 未勾选仍默认全库前 10 篇。用户库有 30 份文档，截 10 会漏掉后 20 份。
                take = docs[:30] if doc_names else docs[:10]
                if doc_names and len(docs) > 30:
                    job["errors"] = list(job.get("errors") or []) + [
                        f"勾选了 {len(docs)} 篇，单次出题上限 30 篇，超出部分未参与"]
                    _save_job(job)
                for d in take:
                    name = d.get("name") or "未命名文档"
                    try:
                        r = await c.get(f"/api/v1/datasets/{ds_id}/documents/{d['id']}",
                                        headers=headers, timeout=120.0, follow_redirects=True)
                        if r.status_code != 200:
                            skipped_docs.append(f"{name}（源文件下载 HTTP {r.status_code}）")
                            continue
                        out = _extract_text(r.content, name)
                    except ValueError as ve:
                        skipped_docs.append(f"{name}（{ve}）")
                        continue
                    except Exception as ex:
                        skipped_docs.append(f"{name}（源文件提取失败: {ex}）")
                        continue
                    text = out.get("text") or ""
                    if not text.strip() and (out.get("scanned") or out.get("image")):
                        # 扫描件/图片：走百炼视觉 OCR 拿 GT（Key 未配则跳过并说明）
                        try:
                            text = await _ocr_source_text(r.content, name)
                        except Exception as ex:
                            skipped_docs.append(f"{name}（扫描件/图片 OCR 失败: {ex}）")
                            continue
                    if text.strip():
                        passages.append({"doc": name, "text": text[:per_chars]})
                    else:
                        skipped_docs.append(f"{name}（源文件无文字内容）")
                if skipped_docs:
                    job["errors"] = list(job.get("errors") or []) + [
                        "以下文档未参与出题（取样源=源文件，不退回库切片）：" + "；".join(skipped_docs)]
                    _save_job(job)
      except Exception as ex:
        raise RuntimeError(f"读取文档失败: {ex}")

    if not passages:
        raise RuntimeError("未取到任何文档内容（可能尚未解析完成）")

    # 2) 分题型交给 chat 模型出题。素材带编号：LLM 只报 doc_index，文件名由程序回填。
    # 覆盖性（2026-12-03 用户拍板）：多文档时按文档均分名额、分批喂料——
    # 旧版整拼后一刀切前 24000 字，排前的大文档吃光额度，后面的文档进不了考卷。
    # 现在每批最多 3 个文档，每文档素材额度批内均分（大小文档同权），
    # 出题指令写明每文档保底题数；某文档出不够时缺额匀给其它文档并记录。
    prefix = {"fact": "F", "paraphrase": "P", "reasoning": "R"}
    multi_doc = len(passages) > 1

    def _doc_batches(qt: str, order=None):
        """把文档切批：每批≤3个，批内每文档字数均分（推理题批上限 60000，其余 24000）。
        order：文档下标的出题顺序（默认原序；缺额补题时按已收题数升序，弱文档优先）。"""
        cap = 60000 if qt == "reasoning" else 24000
        idxs = order if order is not None else list(range(len(passages)))
        size = 3 if multi_doc else len(idxs)
        out = []
        for s in range(0, len(idxs), size):
            grp_idx = idxs[s:s + size]
            grp = [passages[i] for i in grp_idx]
            per = max(1500, cap // len(grp))
            mat = "\n\n".join(f"【文档#{i + 1}：{p['doc']}】\n{p['text'][:per]}" for i, p in zip(grp_idx, grp))
            out.append((grp_idx, grp, mat))
        return out

    def _spread(n: int, k: int):
        """n 题尽量均分到 k 个文档：返回长度 k 的配额列表（前 n%k 个多 1）。"""
        b, e = divmod(max(0, n), k)
        return [b + (1 if i < e else 0) for i in range(k)]
    items, errors = [], []
    # 双盲复核可关（body.blind_review=false，兼容旧测试脚本）；默认开。
    do_blind = body.get("blind_review", True) is not False and bool(BAILIAN["key"])
    async with _client(base) as c:
        for qt in qtypes:
            if job.get("status") == "cancelled":
                break  # 用户已取消：不再出后续题型
            accepted = []
            seq = 0
            rounds = _BLIND_ROUNDS if do_blind else 1
            batches = _doc_batches(qt)
            # 每文档保底配额：总配额均分到所有文档（跨批累计）。
            # 配额 < 文档数时（如 7 题 10 文档）不能 spread 出 0——0 配额文档会被整批跳过。
            # 改为每文档先保 1（超出总配额的部分靠收题时总额控制），保证每份都进素材。
            if multi_doc:
                doc_quota = [max(1, q) for q in _spread(quota[qt], len(passages))]
            else:
                doc_quota = [quota[qt]]
            doc_taken = [0] * len(passages)

            async def _one_call(grp_idx, grp, mat, need_map, rnd):
                """对一批文档出 need_map 指定的题；质检+双盲后按文档配额收题。
                grp_idx：本批文档在 passages 里的真实下标（素材编号=下标+1）。"""
                nonlocal seq
                total_need = sum(need_map)
                if total_need <= 0:
                    return 0, 0
                extra = ""
                if multi_doc and len(grp) > 1:
                    lines = "、".join(f"文档#{idx + 1}（{p['doc']}）恰好 {need_map[i]} 题"
                                     for i, (idx, p) in enumerate(zip(grp_idx, grp)) if need_map[i] > 0)
                    extra = (f"e. 【覆盖硬约束】本批共 {len(grp)} 份文档，题目必须按此配额分布：{lines}。"
                             f"禁止把名额挪给别的文档——每份文档的题数必须达到指定值；"
                             f"英文文档同样必须出中文题（题干与答案用中文，术语可保留英文原词）。"
                             f"只有某份文档内容确实无法支撑任何问题时才允许少出。\n\n")
                got, err = await _gen_one_type(c, headers, qt, total_need, mat, prefix[qt], extra)
                if err:
                    errors.append(err)
                batch = []
                n_pseudo = 0
                n_evfail = 0
                for it in got:
                    it = _verify_item(it, passages)
                    if it.get("reasoning_pseudo"):
                        n_pseudo += 1   # 伪推理：进双盲前就拦下（省复核额度）
                        continue
                    # 依据逐字核不上 → 剔除重出（2026-12-03 用户拍板：不再挂黄牌放行）。
                    # 提取器已修连体字/双栏/表格三类假错，剩下的核不上就是模型转述/拼接
                    # 引文，重出比标记更可信。重出仍不过由轮次上限兜住，如实记缺额。
                    if not it.get("evidence_verified"):
                        n_evfail += 1
                        continue
                    td = it["target_doc"]
                    batch.append({
                        **it,
                        "target_doc": td,
                        "target_doc_ids": [td] if td else [],
                        "category": str(body.get("category") or ""),
                    })
                if n_pseudo:
                    errors.append(f"{qt} 第{rnd + 1}轮：{n_pseudo} 题伪推理被剔除（依据同段/紧挨或答案单句可抄）"
                                  + ("并重出" if rnd + 1 < rounds else ""))
                if n_evfail:
                    errors.append(f"{qt} 第{rnd + 1}轮：{n_evfail} 题引文未能逐字命中原文被剔除（模型转述/拼接引文）"
                                  + ("并重出" if rnd + 1 < rounds else ""))
                n_drop = 0
                if do_blind and batch:
                    job["reviewing"] = qt
                    _save_job(job)
                    kept, dropped = await _blind_review(batch, passages, job)
                    job["reviewing"] = None
                    n_drop = len(dropped)
                    if dropped:
                        errors.append(f"{qt} 第{rnd + 1}轮：{len(dropped)} 题双盲复核不一致，已剔除"
                                      + ("并重出" if rnd + 1 < rounds else ""))
                    batch = kept
                # 收题：先按各文档剩余配额收，超额的暂存（其它文档缺额时可补）。
                # 总额闸门：len(accepted) 达到题型配额即停（每文档保 1 时配额和可能超总额）
                overflow = []
                taken = 0
                for it in batch:
                    if len(accepted) >= quota[qt]:
                        break
                    idx = next((idx for idx, p in zip(grp_idx, grp) if p["doc"] == it["target_doc"]), None)
                    if idx is not None and doc_taken[idx] < doc_quota[idx]:
                        doc_taken[idx] += 1
                        seq += 1
                        it["id"] = f"{prefix[qt]}-{seq:03d}"
                        accepted.append(it)
                        taken += 1
                    else:
                        overflow.append(it)
                # 本批内互补：批总额未满时，超额题照收（记在其真实来源文档名下，
                # 该文档超出保底配额没关系——批内其它文档缺额由后续轮次/兜底补）
                for it in overflow:
                    if len(accepted) >= quota[qt]:
                        break
                    if sum(doc_taken[i] for i in grp_idx) >= sum(doc_quota[i] for i in grp_idx):
                        break
                    idx = next((idx for idx, p in zip(grp_idx, grp) if p["doc"] == it["target_doc"]), None)
                    if idx is None:
                        continue
                    doc_taken[idx] += 1
                    seq += 1
                    it["id"] = f"{prefix[qt]}-{seq:03d}"
                    accepted.append(it)
                    taken += 1
                return taken, n_drop

            for rnd in range(rounds):
                if job.get("status") == "cancelled":
                    break
                progress = 0
                for grp_idx, grp, mat in batches:
                    need_map = [max(0, doc_quota[i] - doc_taken[i]) for i in grp_idx]
                    if sum(need_map) <= 0:
                        continue
                    t, _ = await _one_call(grp_idx, grp, mat, need_map, rnd)
                    progress += t
                if progress == 0:
                    break   # 这轮一题都没收到（模型没产出/全被剔除），再重试大概率同样
            # 覆盖兜底①：零覆盖文档【单独成批】补题——混批时模型总偏向内容更实的文档，
            # 单独喂它没有别的可挑。每文档最多试 2 次，仍不出就如实记录。
            if multi_doc and not job.get("status") == "cancelled":
                for idx in range(len(passages)):
                    if doc_taken[idx] > 0 or job.get("status") == "cancelled":
                        continue
                    p = passages[idx]
                    per = 60000 if qt == "reasoning" else 24000
                    mat = f"【文档#{idx + 1}：{p['doc']}】\n{p['text'][:per]}"
                    want = max(1, doc_quota[idx])
                    old = doc_quota[idx]
                    doc_quota[idx] = doc_taken[idx] + want
                    for attempt in range(2):
                        t, _ = await _one_call([idx], [p], mat, [want], rounds - 1)
                        if t > 0:
                            break
                    doc_quota[idx] = old
            # 覆盖兜底②：总额仍缺时，按「已收题数升序」重排分批放开配额补题
            shortfall = quota[qt] - len(accepted)
            if shortfall > 0 and not job.get("status") == "cancelled":
                order = sorted(range(len(passages)), key=lambda i: doc_taken[i])
                for grp_idx, grp, mat in _doc_batches(qt, order):
                    if shortfall <= 0:
                        break
                    olds = [doc_quota[i] for i in grp_idx]
                    for i in grp_idx:
                        doc_quota[i] = doc_taken[i] + shortfall
                    t, _ = await _one_call(grp_idx, grp, mat,
                                           [max(0, doc_quota[i] - doc_taken[i]) for i in grp_idx], rounds - 1)
                    for i, o in zip(grp_idx, olds):
                        doc_quota[i] = o
                    shortfall = quota[qt] - len(accepted)
            # 截断保覆盖：兜底轮可能多收（配额临时抬高），直接切前 N 会把弱文档的题切掉。
            # 先每文档保 1 题，再按原序补足配额。
            if len(accepted) > quota[qt]:
                keep, seen = [], set()
                for it in accepted:
                    d = it.get("target_doc")
                    if d not in seen:
                        seen.add(d); keep.append(it)
                for it in accepted:
                    if len(keep) >= quota[qt]:
                        break
                    if it not in keep:
                        keep.append(it)
                accepted = keep[:quota[qt]]
            items.extend(accepted)
            # 覆盖统计按【最终收进考卷的题】算（doc_taken 含被截断的，不作数）
            if multi_doc:
                final_docs = {it.get("target_doc") for it in accepted}
                uncovered = [p["doc"] for p in passages if p["doc"] not in final_docs]
                if uncovered:
                    errors.append(f"{qt}：{len(uncovered)} 份文档未能出题（{'、'.join(uncovered[:3])}"
                                  + ("等" if len(uncovered) > 3 else "") + "），可能内容过短或不适合该题型")
            if len(accepted) < quota[qt]:
                errors.append(f"{qt}：质检+双盲后仅收 {len(accepted)}/{quota[qt]} 题（重出 {rounds} 轮仍未满额，宁缺毋滥）")
            n_rev_err = sum(1 for x in accepted if x.get("review", {}).get("status") == "error")
            if n_rev_err:
                errors.append(f"{qt}：{n_rev_err} 题未能完成双盲复核（百炼调用失败，已保留并标记，建议人工抽查）")
            # 每完成一个题型立即落盘：刷新后前端能拿到已生成的部分
            if job.get("status") == "cancelled":
                break
            job["doneTypes"] = list(job.get("doneTypes") or []) + [qt]
            job["items"] = items
            job["errors"] = errors
            _save_job(job)
    return items, errors


# ---- 源文件文本提取（P1-6 体检升级：解析层归因的"最终裁判"） ----
# 背景：切片是解析后的产物，对着切片比对只能证明"检索系统看不到"，
# 分不清「解析丢内容」还是「考卷抄错」。源文件文本才是裁判：
# 原话在源文件里但不在切片里 → 铁证解析丢内容；源文件里也没有 → 考卷依据抄错。
# 实现：GET /api/v1/datasets/{ds}/documents/{doc} 下载原始文件（实测 200），
# PyMuPDF 提取纯文本，按 (ds,doc) 缓存落盘，重入库不失效需手动清（文件内容不变）。
DOC_TEXT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "doc_texts")
os.makedirs(DOC_TEXT_DIR, exist_ok=True)

def _pdf_col_split(pg) -> float | None:
    """检测双栏排版的分栏 x 坐标（2026-12-03 依据待核误判根因②）。
    BERT 等双栏论文，pdfplumber 默认把左右栏同一水平行的字串成一行，句子被拦腰
    打断，模型引文永远对不上。判据=「行首 x 聚类」：聚行后统计长行（≥15字符，
    滤掉表格/标题）的行首 x0，左簇在页面左侧 35% 内、右簇在 40%~75% 且各 ≥8 行
    才算双栏（表格列起点也会聚簇，但行数阈值+区间约束可排除）。中缝空白带法
    会被跨栏公式/表格踩掉，弃用。单栏返回 None。"""
    chars = [c for c in pg.chars if str(c.get("text") or "").strip()
             and c.get("upright") is not False]
    if len(chars) < 200:
        return None
    from collections import Counter
    chars = sorted(chars, key=lambda c: (c["top"], c["x0"]))
    lines, cur = [], [chars[0]]
    for c in chars[1:]:
        if abs(c["top"] - cur[-1]["top"]) <= 2.5:
            cur.append(c)
        else:
            lines.append(cur); cur = [c]
    lines.append(cur)
    starts = Counter(int(min(c["x0"] for c in ln) / 4) for ln in lines if len(ln) >= 15)
    w = pg.width
    left = [(b, n) for b, n in starts.items() if b * 4 < w * 0.35]
    right = [(b, n) for b, n in starts.items() if w * 0.4 < b * 4 < w * 0.75]
    if not left or not right:
        return None
    lb = max(left, key=lambda x: x[1])
    rb = max(right, key=lambda x: x[1])
    if lb[1] < 8 or rb[1] < 8:
        return None
    return rb[0] * 4 - 4  # 右栏行首即右栏左边界，往左让 4pt 容差


def _pdf_page_text(pg) -> str:
    """单页提取：先滤掉非正立字符（arXiv 侧边竖排水印，upright=False，2026-12-03
    依据待核误判根因④：水印串进正文句子中间），再双栏分栏逐栏读、单栏整页读。"""
    if any(c.get("upright") is False for c in pg.chars):
        pg = pg.filter(lambda obj: not (obj.get("object_type") == "char" and obj.get("upright") is False))
    mid = _pdf_col_split(pg)
    if mid is None:
        return pg.extract_text() or ""
    left = pg.crop((0, 0, mid, pg.height)).extract_text() or ""
    right = pg.crop((mid, 0, pg.width, pg.height)).extract_text() or ""
    return left + "\n" + right


def _extract_pdf_text(data: bytes) -> str:
    """PDF 提取主路：pdfplumber（MIT，可随项目商用分发）。双栏自动分栏。"""
    import io as _io
    import pdfplumber
    with pdfplumber.open(_io.BytesIO(data)) as pdf:
        return "\n".join(_pdf_page_text(page) for page in pdf.pages)

def _pdf_pages_text(data: bytes) -> list:
    """逐页文本（丢失定位用）：返回每页字符串列表。pdfplumber 优先，异常页回退 PyMuPDF。"""
    import io as _io
    import pdfplumber
    pages = []
    with pdfplumber.open(_io.BytesIO(data)) as pdf:
        for page in pdf.pages:
            try:
                pages.append(page.extract_text() or "")
            except Exception:
                pages.append("")
    return pages

def _extract_xlsx_text(data: bytes) -> str:
    """openpyxl 直读（markitdown 的 xlsx 转换依赖 pandas，本机 DLL 被系统策略拦截，绕开）。
    逐 sheet 逐行拼接单元格文本，保留表格语义顺序。"""
    import io as _io
    import openpyxl
    wb = openpyxl.load_workbook(_io.BytesIO(data), read_only=True, data_only=True)
    parts = []
    try:
        for ws in wb.worksheets:
            parts.append(f"【表：{ws.title}】")
            for row in ws.iter_rows(values_only=True):
                cells = [str(c) for c in row if c is not None and str(c).strip()]
                if cells:
                    parts.append(" ".join(cells))
    finally:
        wb.close()
    return "\n".join(parts)

# 后缀 → markitdown 转换用的规范扩展名（md/markdown 同义）
_MD_EXT = {".pdf", ".docx", ".doc", ".pptx", ".ppt", ".html", ".htm", ".md", ".markdown", ".txt", ".csv", ".json", ".xml"}

def _extract_text(data: bytes, filename: str) -> dict:
    """按后缀分发提取（与知识库上传支持的格式一一对应）。
    返回 {text, scanned?, image?}；不支持的格式抛 ValueError。
    - PDF：PyMuPDF 直读文字层（"复印机"，全量不挑选）；为空 → 扫描版信号
    - XLSX：openpyxl 直读（绕 pandas DLL 拦截）
    - DOCX/PPTX/HTML/MD/TXT 等：markitdown（微软 MIT，199K★）统一转文本
    - 图片：无本地 OCR，明确返回 image 标记（前端提示走 OCR 解析器）
    """
    ext = os.path.splitext(filename or "")[1].lower()
    if ext in (".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".tiff", ".tif"):
        return {"text": "", "image": True}
    if ext == ".pdf" or (not ext and data.startswith(b"%PDF")):
        text = _extract_pdf_text(data)
        if not text.strip():
            return {"text": "", "scanned": True}
        return {"text": text}
    if ext in (".xlsx", ".xls"):
        return {"text": _extract_xlsx_text(data)}
    if ext in (".html", ".htm"):
        # HTML 优先 bs4 剥标签取正文（markitdown 对政府网等重导航页面会把正文丢了，
        # 实测 29_十四五规划.html：markitdown 只出 520 字导航，bs4 出 12905 字正文）。
        try:
            from bs4 import BeautifulSoup
            soup = BeautifulSoup(data.decode("utf-8", errors="replace"), "html.parser")
            for t in soup(["script", "style", "nav", "header", "footer", "noscript"]):
                t.decompose()
            # 上标脚注剔除（2026-12-03 依据待核误判根因⑥）：政府公报"人口[5]140828"
            # 的 [5] 是上标 span，拍平后混进数字（"人口5140828"），引文永远对不上。
            for t in soup.find_all("sup"):
                t.decompose()
            for t in soup.find_all("span"):
                if "vertical-align:super" in (t.get("style") or "").replace(" ", ""):
                    t.decompose()
            main = (soup.find(id="UCAP-CONTENT") or soup.find("article")
                    or soup.find("main") or soup.body or soup)
            # 表格转 Markdown（2026-12-03 依据待核误判根因③）：get_text 把表格拍平后
            # "万人/%"在表头、数字在表体，相距几百字，模型引用时把表头单位补进数字旁
            # （如"31031万人，22.0%"）是合理转述，却永远逐字对不上。转 Markdown 行
            # 让每行数字自带语义近邻，同时表格结构对出题模型也更可读。
            for tbl in main.find_all("table"):
                rows = []
                for tr in tbl.find_all("tr"):
                    cells = [c.get_text(" ", strip=True) for c in tr.find_all(["td", "th"])]
                    if cells:
                        rows.append("| " + " | ".join(cells) + " |")
                if rows:
                    tbl.replace_with("\n" + "\n".join(rows) + "\n")
            text = main.get_text("\n", strip=True)
            if len(text) >= 200:
                return {"text": text}
        except Exception:
            pass
        # bs4 没提出足够内容再退回 markitdown
    if ext in _MD_EXT:
        from markitdown import MarkItDown
        import io as _io
        r = MarkItDown().convert_stream(_io.BytesIO(data), file_extension=ext)
        return {"text": r.text_content or ""}
    raise ValueError(f"暂不支持「{ext or '未知'}」格式的源文件提取，请手动下载核对")

def _acl_doc_denied(u: dict, ds_id: str, doc_id: str) -> bool:
    """文档级 ACL 判定（2026-12-07，含目录继承链）：最近 restricted 且不命中 → True。"""
    return ACL.doc_denied(u["id"], ds_id, doc_id, AUTH._DB["users"])


@app.get("/rag/doc-zip-get")
async def doc_zip_get(request: Request, dataset_id: str = "", ids: str = "", paths: str = "", zip_name: str = "download.zip"):
    """GET 版打包下载（2026-12-07）：供 iframe 原生导航触发浏览器下载管理器。
    ids 逗号分隔；paths 为 JSON 数组与 ids 同序。权限校验同 POST 版。"""
    id_list = [x for x in ids.split(",") if x.strip()]
    try:
        path_list = json.loads(paths) if paths else []
    except Exception:
        path_list = []
    entries = [{"id": d, "path": path_list[i] if i < len(path_list) else d} for i, d in enumerate(id_list)]
    return await doc_zip_impl(request, {"dataset_id": dataset_id, "entries": entries, "zip_name": zip_name})


@app.post("/rag/doc-zip")
async def doc_zip(request: Request):
    return await doc_zip_impl(request, await request.json())


async def doc_zip_impl(request: Request, b: dict):
    """服务端打包下载（2026-12-07 修浏览器 blob 下载不落下载列表）：
    代理逐份取源文件→zipfile 打包→Content-Disposition attachment 流式回。
    原生 HTTP 下载必进浏览器下载列表且带正确文件名。
    权限：库白名单+下载权限+逐文档 ACL（与单文件下载同口径）。"""
    u = request.state.user
    ds_id = str(b.get("dataset_id") or "").strip()
    entries = b.get("entries") or []  # [{id, path}]
    zip_name = str(b.get("zip_name") or "download.zip")
    err = AUTH.guard_doc_query(u, ds_id)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=403)
    if not AUTH.can_download(u):
        return JSONResponse({"ok": False, "error": "当前账号无下载/预览权限，请联系管理员"}, status_code=403)
    if not ds_id or not entries:
        return JSONResponse({"ok": False, "error": "缺少 dataset_id / entries"}, status_code=400)
    import zipfile, io
    from urllib.parse import quote
    buf = io.BytesIO()
    used = set()
    ok_n = 0
    client = _client()
    try:
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as zf:
            for i, e in enumerate(entries):
                doc_id = str(e.get("id") or "").strip()
                if not doc_id or _acl_doc_denied(u, ds_id, doc_id):
                    continue
                try:
                    r = await client.get(f"/api/v1/datasets/{ds_id}/documents/{doc_id}",
                                         headers={"Authorization": f"Bearer {CFG['api_key']}"},
                                         timeout=180.0, follow_redirects=True)
                    if r.status_code != 200:
                        continue
                    rel = str(e.get("path") or e.get("name") or doc_id).lstrip("/")
                    if rel in used:
                        dot = rel.rfind(".")
                        rel = f"{rel[:dot]}({i}){rel[dot:]}" if dot > 0 else f"{rel}({i})"
                    used.add(rel)
                    zf.writestr(rel, r.content)
                    ok_n += 1
                except Exception:
                    continue
    finally:
        await client.aclose()
    if not ok_n:
        return JSONResponse({"ok": False, "error": "全部文件下载失败"}, status_code=502)
    safe = re.sub(r'[\\/:*?"<>|]', "_", zip_name)
    if not safe.endswith(".zip"):
        safe += ".zip"
    buf.seek(0)
    # 流式回（2026-12-07）：大 zip 整块读进内存会撑爆小内存机；分块 yield
    def _iter():
        while True:
            chunk = buf.read(1024 * 512)
            if not chunk:
                break
            yield chunk
    return StreamingResponse(_iter(), media_type="application/zip", headers={
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(safe)}",
        "X-Zip-Count": str(ok_n),
        "X-Zip-Total": str(len(entries)),
    })


@app.get("/rag/doc-raw")
async def doc_raw(request: Request, dataset_id: str = "", document_id: str = ""):
    """源文件原始流（引用溯源弹窗点文件名预览用，2026-12-04）。
    权限：库白名单 + 下载权限（预览=把源文件给到浏览器，与下载同口径）。
    HTML 源文件强制 text/plain 回显，防存储型 XSS。"""
    u = request.state.user
    ds_id, doc_id = dataset_id.strip(), document_id.strip()
    err = AUTH.guard_doc_query(u, ds_id)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=403)
    if not AUTH.can_download(u):
        return JSONResponse({"ok": False, "error": "当前账号无下载/预览权限，请联系管理员"}, status_code=403)
    if not ds_id or not doc_id:
        return JSONResponse({"ok": False, "error": "缺少 dataset_id / document_id"}, status_code=400)
    # 文档级 ACL（含目录继承链）：无权 → 403（2026-12-07）
    if _acl_doc_denied(u, ds_id, doc_id):
        return JSONResponse({"ok": False, "error": "无权访问该文档"}, status_code=403)
    client = _client()
    try:
        r = await client.get(f"/api/v1/datasets/{ds_id}/documents/{doc_id}",
                             headers={"Authorization": f"Bearer {CFG['api_key']}"},
                             timeout=120.0, follow_redirects=True)
        if r.status_code != 200:
            return JSONResponse({"ok": False, "error": f"源文件下载 HTTP {r.status_code}"}, status_code=502)
        ctype = (r.headers.get("content-type") or "application/octet-stream").split(";")[0].strip()
        # 引擎统一回 octet-stream，浏览器 iframe/img 不认；按文件名后缀补真实 MIME
        if ctype == "application/octet-stream":
            fname = ""
            cd0 = r.headers.get("content-disposition") or ""
            mfn = re.search(r"filename\*?=(?:UTF-8''|\")?([^\";]+)", cd0, re.I)
            if mfn:
                from urllib.parse import unquote
                fname = unquote(mfn.group(1))
            if not fname:
                try:
                    lst = await client.get(f"/api/v1/datasets/{ds_id}/documents",
                                           params={"page": 1, "page_size": 100, "id": doc_id},
                                           headers={"Authorization": f"Bearer {CFG['api_key']}"}, timeout=30.0)
                    for d in ((lst.json().get("data") or {}).get("docs") or []):
                        if d.get("id") == doc_id:
                            fname = d.get("name") or ""
                            break
                except Exception:
                    pass
            ext = (fname.rsplit(".", 1)[-1] or "").lower() if "." in fname else ""
            ctype = {"pdf": "application/pdf", "png": "image/png", "jpg": "image/jpeg",
                     "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp",
                     "bmp": "image/bmp", "txt": "text/plain", "md": "text/markdown",
                     "html": "text/plain", "htm": "text/plain"}.get(ext, ctype)
        if ctype in ("text/html", "application/xhtml+xml"):
            ctype = "text/plain"
        from urllib.parse import quote
        cd = r.headers.get("content-disposition") or ""
        try:
            cd.encode("latin-1")
        except UnicodeEncodeError:
            cd = quote(cd, safe=" =;,\"'/.-_%")
        headers = {"Content-Type": ctype, "Cache-Control": "private, max-age=300"}
        if cd:
            headers["Content-Disposition"] = cd
        return Response(content=r.content, headers=headers, media_type=ctype)
    finally:
        await client.aclose()


@app.get("/rag/doc-text")
async def doc_text(request: Request, dataset_id: str = "", document_id: str = "", filename: str = "", locate: str = ""):
    """下载源文件并提取纯文本（按后缀自动分发提取器）。
    返回 {ok, text, chars, scanned?, image?, cached, locate?}。
    filename 可选：不传则从下载响应头/文档列表推断后缀。
    locate 可选：要在源文件里定位的原文片段（体检发现解析丢内容时传入），
    PDF 返回 locate={page, context}——直接指出丢在第几页（pdfplumber 逐页比对）。"""
    err = AUTH.guard_doc_query(request.state.user, dataset_id.strip())
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=403)
    ds_id, doc_id = dataset_id.strip(), document_id.strip()
    if not ds_id or not doc_id:
        return JSONResponse({"ok": False, "error": "缺少 dataset_id / document_id"}, status_code=400)
    if _acl_doc_denied(request.state.user, ds_id, doc_id):
        return JSONResponse({"ok": False, "error": "无权访问该文档"}, status_code=403)
    # 缓存版本 v2：pdfplumber 主路（v1 是 PyMuPDF，字符覆盖略少，作废重提）
    cache_p = os.path.join(DOC_TEXT_DIR, f"{ds_id}_{doc_id}.v2.json")
    # 带 locate 时不走缓存短路（要现算页码），但仍复用缓存文本
    cached = None
    if os.path.exists(cache_p):
        try:
            cached = json.load(open(cache_p, encoding="utf-8"))
        except Exception:
            cached = None
    if cached is not None and not locate.strip():
        c_text, c_ocr, c_ocr_err = cached["text"], False, None
        # 扫描件/图片且本地无字：优先用 OCR 缓存（.ocr.json），来源标记 ocr=true
        if not str(c_text).strip() and (cached.get("scanned") or cached.get("image")):
            ocr_p = os.path.join(DOC_TEXT_DIR, f"{ds_id}_{doc_id}.ocr.json")
            if os.path.exists(ocr_p):
                try:
                    oc = json.load(open(ocr_p, encoding="utf-8"))
                    if str(oc.get("text") or "").strip():
                        c_text, c_ocr = oc["text"], True
                except Exception:
                    pass
            if not c_ocr and not BAILIAN["key"]:
                c_ocr_err = "百炼 Key 未配置，扫描件/图片无法 OCR"
        r = {"ok": True, "text": c_text, "chars": len(c_text),
             "scanned": cached.get("scanned", False), "image": cached.get("image", False),
             "ocr": c_ocr, "cached": True}
        if c_ocr_err:
            r["ocr_error"] = c_ocr_err
        return r
    if not CFG["api_key"]:
        return JSONResponse({"ok": False, "error": "API Key 未配置"}, status_code=500)
    headers = {"Authorization": f"Bearer {CFG['api_key']}"}
    try:
        async with _client() as c:
            r = await c.get(f"/api/v1/datasets/{ds_id}/documents/{doc_id}",
                            headers=headers, timeout=60.0, follow_redirects=True)
            if r.status_code != 200:
                return JSONResponse({"ok": False, "error": f"下载源文件失败 HTTP {r.status_code}"}, status_code=502)
            data = r.content
            fname = filename.strip()
            if not fname:
                # 从 Content-Disposition 推断文件名；再不行查文档列表
                cd = r.headers.get("content-disposition", "")
                m = _re.search(r"filename\*?=(?:UTF-8''|\")?([^\";]+)", cd)
                if m:
                    from urllib.parse import unquote
                    fname = unquote(m.group(1))
            if not fname or not os.path.splitext(fname)[1]:
                listed = await c.get(f"/api/v1/datasets/{ds_id}/documents",
                                     params={"page": 1, "page_size": 100}, headers=headers, timeout=30.0)
                docs = ((listed.json().get("data") or {}).get("docs") or []) if listed.status_code == 200 else []
                fname = next((d.get("name", "") for d in docs if d.get("id") == doc_id), "")
        try:
            out = _extract_text(data, fname)
        except ValueError as ve:
            return JSONResponse({"ok": False, "error": str(ve)}, status_code=415)
        text = out["text"]
        ocr_used, ocr_error = False, None
        # 扫描件/图片：本地读不出字 → 百炼视觉 OCR 拿 GT（2026-12-02）。
        # OCR 文本单独缓存（.ocr.json），不污染本地提取缓存——OCR 可能编字，
        # 来源必须可区分：ocr=true 时前端注明"OCR 识别参考，非逐字铁证"。
        if not text.strip() and (out.get("scanned") or out.get("image")) and BAILIAN["key"]:
            ocr_p = os.path.join(DOC_TEXT_DIR, f"{ds_id}_{doc_id}.ocr.json")
            oc = None
            if os.path.exists(ocr_p):
                try:
                    oc = json.load(open(ocr_p, encoding="utf-8"))
                except Exception:
                    oc = None
            if oc and str(oc.get("text") or "").strip():
                text, ocr_used = oc["text"], True
            else:
                try:
                    text = await _ocr_source_text(data, fname)
                    ocr_used = bool(text.strip())
                    if ocr_used:
                        try:
                            json.dump({"text": text, "model": BAILIAN["ocr_model"]},
                                      open(ocr_p, "w", encoding="utf-8"), ensure_ascii=False)
                        except Exception:
                            pass
                except Exception as ex:
                    ocr_error = str(ex)[:200]   # OCR 失败不阻断：仍返回 scanned/image 标记
        result = {"ok": True, "text": text, "chars": len(text),
                  "scanned": out.get("scanned", False), "image": out.get("image", False),
                  "ocr": ocr_used, "cached": False}
        if ocr_error:
            result["ocr_error"] = ocr_error
        if (text.strip() and not ocr_used) or out.get("scanned") or out.get("image"):
            try:
                json.dump({"text": out["text"], "scanned": out.get("scanned", False), "image": out.get("image", False)},
                          open(cache_p, "w", encoding="utf-8"), ensure_ascii=False)
            except Exception:
                pass
        # 丢失定位：PDF 逐页找 locate 片段（归一化包含匹配），指出丢在第几页
        # 判 PDF 用文件头（filename 可能为空——响应头无文件名且推断失败时）
        loc_q = _ev_norm(locate)[:200]
        if loc_q and data.startswith(b"%PDF"):
            try:
                for pi, pt in enumerate(_pdf_pages_text(data)):
                    pn = _ev_norm(pt)
                    at = pn.find(loc_q[:40])
                    if at >= 0:
                        result["locate"] = {"page": pi + 1, "context": pn[max(0, at - 20):at + 80]}
                        break
            except Exception:
                pass
        return result
    except Exception as ex:
        return JSONResponse({"ok": False, "error": f"提取失败: {ex}"}, status_code=500)


# ---- 出错位置小窗口定位（P1-6：一键查看解析丢了哪一块 + 人工溯源路径） ----
# 设计原则（用户 2026-12-01 定）：窗口要"一眼看出出错那一块长什么样"，且给可溯源路径。
# 各格式窗口大小按天然结构定：
#   PDF   → 命中页整页文字 + 命中句前后高亮标记 + 该页渲染 PNG（人工打开源文件第 N 页核对）
#   XLSX  → sheet 名 + 命中行 ±2 行（含表头行）+ Excel 单元格地址（如 持股表!A5:D5）
#   PPTX  → 幻灯片号 + 该张全部文字（一张天然就是一屏）
#   DOCX  → 命中段 ±2 段 + 所属标题链（Heading 1 > Heading 2）
#   HTML  → 命中块 ±1 块 + 标题链（h1>h2>h3）
#   MD    → 命中行段 ±2 段 + 标题链（# 层级）
#   TXT   → 命中行 ±2 行 + 行号
# 通用返回：{ok, kind, path:[面包屑], anchor:{...}, window:{...}, hint}
def _norm_find(hay_n: str, needle_n: str):
    """归一化包含匹配；needle 太长时退化为前40字。返回命中起点或 -1。"""
    if not needle_n:
        return -1
    at = hay_n.find(needle_n)
    if at >= 0:
        return at
    return hay_n.find(needle_n[:40]) if len(needle_n) > 40 else -1

def _locate_pdf(data: bytes, ev: str):
    evn = _ev_norm(ev)
    pages = _pdf_pages_text(data)
    for pi, pt in enumerate(pages):
        pn = _ev_norm(pt)
        at = _norm_find(pn, evn)
        if at < 0:
            continue
        # 页内定位命中句：在原始页文本里找带标点版本（找得到就精确截，找不到给整页）
        lines = pt.splitlines()
        hit_lines = [i for i, ln in enumerate(lines) if _norm_find(_ev_norm(ln), evn[:20]) >= 0]
        center = hit_lines[0] if hit_lines else len(lines) // 2
        lo, hi = max(0, center - 3), min(len(lines), center + 4)
        # 渲染该页 PNG（pymupdf 仅做渲染回退用途；PDF 文字主路仍是 pdfplumber）
        img_b64 = None
        try:
            import pymupdf, base64
            doc = pymupdf.open(stream=data, filetype="pdf")
            try:
                pix = doc[pi].get_pixmap(matrix=pymupdf.Matrix(1.6, 1.6))
                img_b64 = base64.b64encode(pix.tobytes("png")).decode()
            finally:
                doc.close()
        except Exception:
            pass
        return {"ok": True, "kind": "pdf",
                "path": [f"第 {pi + 1} 页 / 共 {len(pages)} 页"],
                "anchor": {"page": pi + 1},
                "window": {"lines": lines[lo:hi], "hitLine": center - lo, "totalLines": len(lines),
                           "image": img_b64},
                "hint": f"打开源 PDF 第 {pi + 1} 页，核对高亮句附近内容是否在切片里"}
    return {"ok": False, "error": "逐页未找到该原文（可能措辞差异过大）"}

def _locate_xlsx(data: bytes, ev: str):
    import io as _io
    import openpyxl
    from openpyxl.utils import get_column_letter
    evn = _ev_norm(ev)
    wb = openpyxl.load_workbook(_io.BytesIO(data), read_only=True, data_only=True)
    try:
        for ws in wb.worksheets:
            rows = list(ws.iter_rows(values_only=True))
            for ri, row in enumerate(rows):
                row_text = " ".join(str(c) for c in row if c is not None)
                if _norm_find(_ev_norm(row_text), evn) < 0:
                    continue
                lo, hi = max(0, ri - 2), min(len(rows), ri + 3)
                # 表头：首行不在窗口内时单独带上（人工看列名）
                header = [str(c) if c is not None else "" for c in rows[0]] if lo > 0 and ri != 0 else None
                win_rows = []
                for rj in range(lo, hi):
                    win_rows.append({"rowNum": rj + 1,
                                     "cells": [str(c) if c is not None else "" for c in rows[rj]]})
                ncols = max((len(r["cells"]) for r in win_rows), default=1)
                addr = f"{ws.title}!A{ri + 1}:{get_column_letter(max(ncols, 1))}{ri + 1}"
                return {"ok": True, "kind": "xlsx",
                        "path": [f"工作表「{ws.title}」", f"第 {ri + 1} 行"],
                        "anchor": {"sheet": ws.title, "row": ri + 1, "address": addr},
                        "window": {"rows": win_rows, "hitRow": ri - lo, "header": header},
                        "hint": f"用 Excel/WPS 打开源文件，地址栏输入 {addr} 跳转核对"}
        return {"ok": False, "error": "各工作表均未找到该原文"}
    finally:
        wb.close()

def _locate_pptx(data: bytes, ev: str):
    import io as _io
    from pptx import Presentation
    evn = _ev_norm(ev)
    prs = Presentation(_io.BytesIO(data))
    for si, slide in enumerate(prs.slides):
        texts = []
        for shape in slide.shapes:
            if shape.has_text_frame:
                texts += [p.text for p in shape.text_frame.paragraphs if p.text.strip()]
            if getattr(shape, "has_table", False) and shape.has_table:
                for row in shape.table.rows:
                    texts.append(" ".join(c.text for c in row.cells))
        joined = "\n".join(texts)
        if _norm_find(_ev_norm(joined), evn) < 0:
            continue
        hit_idx = next((i for i, t in enumerate(texts) if _norm_find(_ev_norm(t), evn[:20]) >= 0), 0)
        return {"ok": True, "kind": "pptx",
                "path": [f"第 {si + 1} 张幻灯片 / 共 {len(prs.slides._sldIdLst)} 张"],
                "anchor": {"slide": si + 1},
                "window": {"lines": texts, "hitLine": hit_idx},
                "hint": f"打开源 PPT 跳到第 {si + 1} 张，核对高亮文字是否在切片里"}
    return {"ok": False, "error": "各幻灯片均未找到该原文"}

def _locate_docx(data: bytes, ev: str):
    import io as _io
    import docx as _docx
    evn = _ev_norm(ev)
    d = _docx.Document(_io.BytesIO(data))
    paras = [p for p in d.paragraphs]
    # 标题链跟踪
    trail, trails = [], []
    for p in paras:
        st = (p.style.name or "") if p.style is not None else ""
        if st.startswith("Heading"):
            try:
                lv = int(st.split()[-1])
            except Exception:
                lv = 1
            trail = trail[:lv - 1] + [p.text.strip()]
        trails.append(list(trail))
    for pi, p in enumerate(paras):
        if _norm_find(_ev_norm(p.text), evn) < 0:
            continue
        lo, hi = max(0, pi - 2), min(len(paras), pi + 3)
        win = [{"paraNum": j + 1, "text": paras[j].text,
                "heading": (paras[j].style.name or "").startswith("Heading") if paras[j].style is not None else False}
               for j in range(lo, hi)]
        chain = trails[pi]
        return {"ok": True, "kind": "docx",
                "path": (chain or ["正文"]) + [f"第 {pi + 1} 段"],
                "anchor": {"para": pi + 1, "headings": chain},
                "window": {"paras": win, "hitPara": pi - lo},
                "hint": f"打开源 Word，导航窗格按标题「{' > '.join(chain) if chain else '正文'}」找到第 {pi + 1} 段核对"}
    return {"ok": False, "error": "各段落均未找到该原文"}

def _locate_html(data: bytes, ev: str):
    from bs4 import BeautifulSoup
    evn = _ev_norm(ev)
    soup = BeautifulSoup(data.decode("utf-8", errors="replace"), "html.parser")
    for bad in soup(["script", "style"]):
        bad.decompose()
    blocks, trail, trails = [], [], []
    for el in soup.find_all(["h1", "h2", "h3", "h4", "p", "li", "td", "th", "pre", "blockquote"]):
        t = el.get_text(" ", strip=True)
        if not t:
            continue
        if el.name in ("h1", "h2", "h3", "h4"):
            lv = int(el.name[1])
            trail = trail[:lv - 1] + [t]
        blocks.append((el.name, t))
        trails.append(list(trail))
    for bi, (tag, t) in enumerate(blocks):
        if _norm_find(_ev_norm(t), evn) < 0:
            continue
        lo, hi = max(0, bi - 1), min(len(blocks), bi + 2)
        win = [{"tag": blocks[j][0], "text": blocks[j][1]} for j in range(lo, hi)]
        chain = trails[bi]
        return {"ok": True, "kind": "html",
                "path": (chain or ["页面正文"]) + [f"第 {bi + 1} 个文本块"],
                "anchor": {"block": bi + 1, "headings": chain},
                "window": {"blocks": win, "hitBlock": bi - lo},
                "hint": f"浏览器打开源 HTML，Ctrl+F 搜标题「{chain[-1] if chain else t[:20]}」核对"}
    return {"ok": False, "error": "页面各文本块均未找到该原文"}

def _locate_md_txt(data: bytes, ev: str, is_md: bool):
    evn = _ev_norm(ev)
    text = data.decode("utf-8", errors="replace")
    # MD 按空行分段并跟踪 # 标题链；TXT 按行
    if is_md:
        paras = [p for p in _re.split(r"\n\s*\n", text) if p.strip()]
        trail, trails = [], []
        for p in paras:
            m = _re.match(r"^(#{1,6})\s+(.+)", p.strip())
            if m:
                lv = len(m.group(1))
                trail = trail[:lv - 1] + [m.group(2).strip()]
            trails.append(list(trail))
        for pi, p in enumerate(paras):
            if _norm_find(_ev_norm(p), evn) < 0:
                continue
            lo, hi = max(0, pi - 2), min(len(paras), pi + 3)
            win = [{"paraNum": pi_ + 1, "text": paras[pi_]} for pi_ in range(lo, hi)]
            chain = trails[pi]
            return {"ok": True, "kind": "md",
                    "path": (chain or ["正文"]) + [f"第 {pi + 1} 段"],
                    "anchor": {"para": pi + 1, "headings": chain},
                    "window": {"paras": win, "hitPara": pi - lo},
                    "hint": f"打开源 Markdown，按标题「{' > '.join(chain) if chain else '正文'}」找到该段核对"}
        return {"ok": False, "error": "各段落均未找到该原文"}
    lines = text.splitlines()
    for li, ln in enumerate(lines):
        if _norm_find(_ev_norm(ln), evn) < 0:
            continue
        lo, hi = max(0, li - 2), min(len(lines), li + 3)
        win = [{"lineNum": j + 1, "text": lines[j]} for j in range(lo, hi)]
        return {"ok": True, "kind": "txt",
                "path": [f"第 {li + 1} 行 / 共 {len(lines)} 行"],
                "anchor": {"line": li + 1},
                "window": {"lines": win, "hitLine": li - lo},
                "hint": f"编辑器打开源 TXT 跳到第 {li + 1} 行核对"}
    return {"ok": False, "error": "各行均未找到该原文"}

@app.get("/rag/doc-locate")
async def doc_locate(request: Request, dataset_id: str = "", document_id: str = "", filename: str = "", q: str = ""):
    """定位解析丢失的原文在源文件中的位置，返回小窗口 + 溯源路径。
    q=依据原文（evidence）。格式分发见上方各 _locate_*。"""
    err = AUTH.guard_doc_query(request.state.user, dataset_id.strip())
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=403)
    ds_id, doc_id, q = dataset_id.strip(), document_id.strip(), q.strip()
    if not ds_id or not doc_id or not q:
        return JSONResponse({"ok": False, "error": "缺少 dataset_id / document_id / q"}, status_code=400)
    if _acl_doc_denied(request.state.user, ds_id, doc_id):
        return JSONResponse({"ok": False, "error": "无权访问该文档"}, status_code=403)
    if not CFG["api_key"]:
        return JSONResponse({"ok": False, "error": "API Key 未配置"}, status_code=500)
    headers = {"Authorization": f"Bearer {CFG['api_key']}"}
    try:
        async with _client() as c:
            r = await c.get(f"/api/v1/datasets/{ds_id}/documents/{doc_id}",
                            headers=headers, timeout=60.0, follow_redirects=True)
            if r.status_code != 200:
                return JSONResponse({"ok": False, "error": f"下载源文件失败 HTTP {r.status_code}"}, status_code=502)
            data = r.content
            fname = filename.strip()
            if not fname or not os.path.splitext(fname)[1]:
                listed = await c.get(f"/api/v1/datasets/{ds_id}/documents",
                                     params={"page": 1, "page_size": 100}, headers=headers, timeout=30.0)
                docs = ((listed.json().get("data") or {}).get("docs") or []) if listed.status_code == 200 else []
                fname = next((d.get("name", "") for d in docs if d.get("id") == doc_id), "")
        ext = os.path.splitext(fname)[1].lower()
        if ext == ".pdf" or (not ext and data.startswith(b"%PDF")):
            out = _locate_pdf(data, q)
        elif ext in (".xlsx", ".xls"):
            out = _locate_xlsx(data, q)
        elif ext in (".pptx", ".ppt"):
            out = _locate_pptx(data, q)
        elif ext in (".docx", ".doc"):
            out = _locate_docx(data, q)
        elif ext in (".html", ".htm"):
            out = _locate_html(data, q)
        elif ext in (".md", ".markdown"):
            out = _locate_md_txt(data, q, True)
        elif ext in (".txt", ".csv"):
            out = _locate_md_txt(data, q, False)
        else:
            return JSONResponse({"ok": False, "error": f"「{ext or '未知'}」格式暂不支持定位"}, status_code=415)
        out["filename"] = fname
        return out
    except Exception as ex:
        return JSONResponse({"ok": False, "error": f"定位失败: {ex}"}, status_code=500)


@app.post("/rag/llm-grade")
async def llm_grade(request: Request):
    """LLM 语义判分（AI 复核）：把一批题的 期望答案+实际回答 交给 chat 模型终判。

    body: {"items": [{"id","question","expected","answer"}, ...]}  单批上限 10 题
    返回 {"ok": true, "results": [{"id","verdict":"correct|partial|wrong","reason"}]}
    判分 prompt 参考 RAGAS answer_correctness / DeepEval G-Eval 的思路：
    语义一致即对，措辞/单位换算不扣分，编造扣分。
    """
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是合法 JSON"}, status_code=400)
    items = body.get("items") or []
    if not isinstance(items, list) or not items:
        return JSONResponse({"ok": False, "error": "items 不能为空"}, status_code=400)
    items = items[:10]

    base = str(CFG["base_url"]).rstrip("/")
    key = str(CFG["api_key"]).strip()
    if not key:
        return JSONResponse({"ok": False, "error": "API Key 未配置"}, status_code=400)
    headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}

    qs = []
    for i, it in enumerate(items):
        q = str(it.get("question") or "").strip()
        exp = str(it.get("expected") or it.get("expected_answer") or "").strip()
        ans = str(it.get("answer") or "").strip()
        qs.append(f"【第{i + 1}题】\n问题：{q}\n标准答案：{exp}\n学生回答：{ans[:2000] or '（空）'}")
    prompt = (
        "你是知识库问答评测的阅卷老师。请逐题判断学生回答与标准答案是否语义一致。\n"
        "判卷规则：\n"
        "1. 只看语义，不看措辞：同义改写、语序不同、繁简体差异均不扣分；\n"
        "2. 数字等价算对：单位换算（如 1750亿 = 175 billion）、中文数字与阿拉伯数字互换、"
        "合理的四舍五入均视为一致；\n"
        "3. 学生回答比标准答案更详细，只要核心事实一致且没有错误内容，算对；\n"
        "4. 核心事实一致但遗漏了标准答案中的部分要点，判 partial；\n"
        "5. 核心事实错误、答非所问、回答为空、或明确说\u201c未找到\u201d而标准答案有内容，判 wrong；\n"
        "6. 学生回答中编造了标准答案没有且与之矛盾的内容，判 wrong。\n"
        "只输出 JSON 数组，不要解释、不要 markdown 代码块。\n"
        "每项字段：index（从1开始的题号）、verdict（correct/partial/wrong）、reason（40字内的中文理由）。\n\n"
        + "\n\n".join(qs)
    )
    t0 = time.time()
    try:
        async with _client(base) as c:
            r = await c.post(
                "/api/v1/chat/completions",
                json={"model": "model", "llm_id": ANSWER_MODELS["cloud"],  # 判分固定公网（评测类）
                      "messages": [{"role": "user", "content": prompt}],
                      "stream": False, "temperature": 0.0},
                headers=headers, timeout=180.0,
            )
        ms = int((time.time() - t0) * 1000)
        if r.status_code != 200:
            LLMLOG.record_estimated("grade", "deepseek-ai/DeepSeek-V3.1", prompt, "", ms,
                                    uid=request.state.user["id"], ok=False)
            return JSONResponse({"ok": False, "error": f"判分模型返回 {r.status_code}: {r.text[:200]}"}, status_code=502)
        data = r.json()
        content = (data.get("data") or {}).get("answer") or ""
        if not content:
            content = ((data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
        LLMLOG.record_estimated("grade", "deepseek-ai/DeepSeek-V3.1", prompt, content, ms,
                                uid=request.state.user["id"])
    except Exception as ex:
        LLMLOG.record_estimated("grade", "deepseek-ai/DeepSeek-V3.1", prompt, "", int((time.time() - t0) * 1000),
                                uid=request.state.user["id"], ok=False)
        return JSONResponse({"ok": False, "error": f"判分失败: {ex}"}, status_code=502)

    raw = content.strip()
    if raw.startswith("```"):
        raw = raw.split("```")[1] if "```" in raw[3:] else raw[3:]
        raw = raw.replace("json\n", "", 1).strip()
    s, e = raw.find("["), raw.rfind("]")
    if s < 0 or e <= s:
        return JSONResponse({"ok": False, "error": "模型未返回合法 JSON 数组", "raw": content[:300]}, status_code=502)
    try:
        arr = json.loads(raw[s:e + 1])
    except Exception as ex:
        return JSONResponse({"ok": False, "error": f"JSON 解析失败: {ex}"}, status_code=502)

    results = []
    for it in arr:
        if not isinstance(it, dict):
            continue
        try:
            idx = int(it.get("index")) - 1
        except Exception:
            continue
        if not (0 <= idx < len(items)):
            continue
        verdict = str(it.get("verdict") or "").strip().lower()
        if verdict not in ("correct", "partial", "wrong"):
            continue
        results.append({
            "id": str(items[idx].get("id") or f"Q-{idx + 1:03d}"),
            "verdict": verdict,
            "reason": str(it.get("reason") or "").strip()[:120],
        })
    if not results:
        return JSONResponse({"ok": False, "error": "模型返回的判分均不合法", "raw": content[:300]}, status_code=502)
    return {"ok": True, "results": results}


# ======================================================================
# 检索增强层（P1-4 查询改写 / P1-5 上下文扩展）
# 原则：不动 RAGFlow 引擎与已入库切片，只在代理侧做「检索前改写 + 检索后扩窗」。
# 两项都是可选开关，默认关闭，便于用同一张考卷做 A/B 对比。
# ======================================================================

# 本机 rerank 服务（92 上 ONNX+分桶版，兼容 Xinference /v1/rerank）。
# 多查询融合后需要给「合并候选集」统一打分，不能再走引擎的 rerank_id
# （那是每路各自重排，跨路分数不可比）。
RERANK_URL = os.environ.get("RERANK_URL", "http://127.0.0.1:8402/v1/rerank")
RERANK_MODEL = os.environ.get("RERANK_MODEL", "bge-reranker-v2-m3")
RERANK_MAX_DOCS = 64  # 实测引擎候选上限；直连服务同量级耗时约 6~15s

# 文档切片顺序缓存：doc_id -> [chunk_id...]（P1-5 取相邻切片用）
# 切片顺序在文档重新解析前不变，缓存 10 分钟足够，且避免每题都拉全量切片。
_DOC_ORDER_CACHE: dict[str, tuple[float, list]] = {}
_DOC_ORDER_TTL = 600.0
_DOC_CHUNK_CACHE: dict[str, tuple[float, dict]] = {}  # chunk_id -> (ts, {content,...})


def _rrf_fuse(rank_lists: list[list[dict]], k: int = 60) -> list[dict]:
    """Reciprocal Rank Fusion：多路检索结果融合。

    每路第 r 名（0 起）贡献 1/(k+r+1)，同一 chunk 多路命中则累加。
    用排名而非原始分数，规避「不同 query 的相似度不可比」问题。
    """
    acc: dict[str, dict] = {}
    for li, lst in enumerate(rank_lists):
        for rank, ch in enumerate(lst):
            cid = str(ch.get("id") or "")
            if not cid:
                continue
            slot = acc.setdefault(cid, {"chunk": ch, "rrf": 0.0, "from": [], "best_rank": 999})
            slot["rrf"] += 1.0 / (k + rank + 1)
            slot["from"].append(li)
            slot["best_rank"] = min(slot["best_rank"], rank)
            # 保留信息最全的那份（带 highlight 的优先）
            if ch.get("highlight") and not slot["chunk"].get("highlight"):
                slot["chunk"] = ch
    out = sorted(acc.values(), key=lambda x: (-x["rrf"], x["best_rank"]))
    return out


async def _rewrite_query(c, headers, question: str, n: int = 3) -> tuple[list[str], str | None]:
    """P1-4：把用户问题改写/扩展成多个检索版本（术语还原 + 换措辞 + 关键词式）。

    参考 RAG_Techniques 的 multi-query / query-expansion 思路（Apache-2.0，思路借鉴）。
    返回 (queries, error)；queries[0] 恒为原问题，保证不比基线更差。
    """
    prompt = (
        "你是检索查询改写器。用户问题可能与知识库文档的措辞不一致（口语化、用了俗称），"
        "导致检索不到。请把下面的问题改写成若干条【用于向量+关键词检索】的查询。\n"
        "要求：\n"
        f"1. 一共输出 {n} 条，每条一行，不要编号、不要解释、不要 markdown；\n"
        "2. 第 1 条：把口语/俗称还原成文档里可能使用的规范书面术语（术语还原）；\n"
        "3. 第 2 条：换一种问法表达同一意图（同义句式）；\n"
        "4. 第 3 条：只保留核心检索词，用空格分隔的关键词短语（不带疑问句）；\n"
        "5. 每条都必须保持原问题的语义，不得引入新问题、不得回答问题本身；\n"
        "6. 全部用简体中文（专有名词可保留原文）。\n\n"
        f"用户问题：{question}"
    )
    # 2026-12-11 稳改写：temperature 0.3→0.1（实测 0.3 时约 1/4 概率把 3 条合并成 1 行
    # → 融合 4 路变 2 路 → 边缘切片落榜拒答）；解析不足 n 条时自动补采一次兜底。
    async def _call(temp: float) -> str:
        if answer_llm_id() == ANSWER_MODELS["local"]:
            # 内网改写直连 Ollama（2026-12-10）：避免引擎 2048 通道与直连 4096 交替
            # 触发 llama-server 重启；改写 prompt 短，num_ctx 2048 足够。
            async with httpx.AsyncClient(base_url=OLLAMA_BASE, timeout=httpx.Timeout(90.0, connect=10.0),
                                         trust_env=False) as oc:
                rr = await oc.post("/api/chat", json={
                    "model": ANSWER_MODELS["local"].split("@")[0],
                    "messages": [{"role": "user", "content": prompt}],
                    "stream": False, "options": {"num_ctx": 2048, "num_batch": 2048, "temperature": temp},
                })
            if rr.status_code != 200:
                raise RuntimeError(f"改写模型返回 {rr.status_code}")
            return ((rr.json().get("message") or {}).get("content") or "")
        r = await c.post(
            "/api/v1/chat/completions",
            json={"model": "model", "llm_id": answer_llm_id(),  # 改写跟随全局回答模型
                  "messages": [{"role": "user", "content": prompt}],
                  "stream": False, "temperature": temp},
            headers=headers, timeout=90.0,
        )
        if r.status_code != 200:
            raise RuntimeError(f"改写模型返回 {r.status_code}")
        data = r.json()
        content = (data.get("data") or {}).get("answer") or ""
        if not content:
            content = ((data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
        return content

    def _parse(content: str) -> list[str]:
        seen, qs = {question.strip()}, [question.strip()]
        for ln in str(content).splitlines():
            q = ln.strip().lstrip("0123456789.、)）-• ").strip().strip('"“”')
            if not q or len(q) < 4 or len(q) > 200:
                continue
            if q in seen:
                continue
            seen.add(q)
            qs.append(q)
            if len(qs) >= n + 1:
                break
        return qs[: n + 1]

    t0 = time.time()
    try:
        content = await _call(0.1)
        LLMLOG.record_estimated("rewrite", answer_llm_id(), prompt, content, int((time.time() - t0) * 1000))
    except Exception as ex:
        LLMLOG.record_estimated("rewrite", answer_llm_id(), prompt, "", int((time.time() - t0) * 1000), ok=False)
        return [question], f"改写失败: {ex}"
    qs = _parse(content)
    if len(qs) < n + 1:
        # 补采一次（换温度 0.4 增加多样性），合并去重；仍不足则按现有路数走（不阻断）
        t1 = time.time()
        try:
            more = await _call(0.4)
            LLMLOG.record_estimated("rewrite", answer_llm_id(), prompt, more, int((time.time() - t1) * 1000))
            seen = set(qs)
            for q in _parse(more)[1:]:
                if q not in seen and len(qs) < n + 1:
                    seen.add(q); qs.append(q)
        except Exception:
            pass  # 补采失败静默：已有路数保底
    return qs, None


async def _one_retrieval(c, headers, question: str, ds_ids: list, body: dict, use_rerank: bool):
    """单路检索。rerank 由调用方决定（多查询融合时各路都不重排，融合后统一重排）。"""
    payload = {
        "question": question,
        "dataset_ids": ds_ids,
        "page": 1,
        "page_size": int(body.get("page_size") or 20),
        "similarity_threshold": float(body.get("similarity_threshold") or 0.1),
        "vector_similarity_weight": float(body.get("vector_similarity_weight") if body.get("vector_similarity_weight") is not None else 0.3),
        "top_k": int(body.get("top_k") or 1024),
        # 高亮默认关（2026-12-10 用户拍板）：ES 对 1024 候选回传全文+分词标记是大库检索慢的主因
        # （500库实测单路 12.8s→0.6s、4路并发 7.2s→0.4s，top8 完全一致零质量损）。
        # 对齐同事 0.25.1 版默认（highlight 缺省 False）；检索调试台显式传 true 保留标红。
        "highlight": bool(body.get("highlight", False)),
    }
    if body.get("document_ids"):
        payload["document_ids"] = body["document_ids"]
    if use_rerank and body.get("rerank_id"):
        payload["rerank_id"] = body["rerank_id"]
    r = await c.post("/api/v1/retrieval", json=payload, headers=headers, timeout=180.0)
    if r.status_code != 200:
        raise RuntimeError(f"检索返回 {r.status_code}: {r.text[:150]}")
    j = r.json()
    if j.get("code") not in (0, None):
        raise RuntimeError(str(j.get("message") or f"检索 code {j.get('code')}"))
    d = j.get("data") or {}
    return d.get("chunks") or [], d.get("total") or 0, d.get("doc_aggs") or []


async def _rerank_direct(query: str, chunks: list[dict], top_n: int) -> tuple[list[dict], str | None]:
    """直连本机 rerank 给融合候选统一打分。失败则退回 RRF 顺序（不阻断）。
    2026-12-09 用户拍板复原单批截断：分批全量实测 rerank +30~50s 而正确率收益甚微
    （top8 截断版已 93% 达标），耗时不可取。超 64 的 RRF 尾部候选不送精排。"""
    if not chunks:
        return [], None
    docs = [str(ch.get("content") or "")[:1500] for ch in chunks[:RERANK_MAX_DOCS]]
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(180.0, connect=10.0), trust_env=False) as rc:
            r = await rc.post(RERANK_URL, json={
                "model": RERANK_MODEL, "query": query, "documents": docs, "top_n": min(top_n, len(docs)),
            })
        if r.status_code != 200:
            return chunks[:top_n], f"rerank 返回 {r.status_code}"
        results = (r.json() or {}).get("results") or []
    except Exception as ex:
        return chunks[:top_n], f"rerank 不可达: {ex}"
    out = []
    for it in results:
        i = it.get("index")
        if not isinstance(i, int) or not (0 <= i < len(chunks)):
            continue
        ch = dict(chunks[i])
        ch["rerank_score"] = it.get("relevance_score")
        out.append(ch)
    return (out or chunks[:top_n]), None


async def _doc_chunk_order(c, headers, ds_id: str, doc_id: str) -> list[str]:
    """取文档内切片的顺序（chunk_id 列表）。分页拉全，带 10 分钟缓存。"""
    ck = f"{ds_id}:{doc_id}"
    hit = _DOC_ORDER_CACHE.get(ck)
    if hit and time.time() - hit[0] < _DOC_ORDER_TTL:
        return hit[1]
    ids, contents, page = [], {}, 1
    while page <= 20:  # 上限 2000 切片，防御性截断
        r = await c.get(f"/api/v1/datasets/{ds_id}/documents/{doc_id}/chunks",
                        params={"page": page, "page_size": 100}, headers=headers, timeout=60.0)
        if r.status_code != 200:
            break
        d = r.json().get("data") or {}
        arr = d.get("chunks") or []
        if not arr:
            break
        for x in arr:
            cid = str(x.get("id") or x.get("chunk_id") or "")
            if not cid:
                continue
            ids.append(cid)
            contents[cid] = str(x.get("content") or x.get("content_with_weight") or "")
        if len(ids) >= int(d.get("total") or 0):
            break
        page += 1
    _DOC_ORDER_CACHE[ck] = (time.time(), ids)
    now = time.time()
    for cid, txt in contents.items():
        _DOC_CHUNK_CACHE[cid] = (now, {"content": txt, "doc_id": doc_id, "ds_id": ds_id})
    return ids


async def _expand_windows(c, headers, chunks: list[dict], window: int, max_chars: int = 6000) -> tuple[list[dict], dict]:
    """P1-5：命中小切片 → 带出同文档相邻切片，合并成更大窗口再送生成。

    参考 llama_index SentenceWindowNodeParser / AutoMergingRetriever 思路（MIT）。
    - window=1 表示前后各取 1 个切片（共 3 个）
    - 同文档相邻/重叠的命中会合并成一个窗口，避免重复内容占额度
    - 总字数超 max_chars 时按排名截断，保证不撑爆上下文
    """
    stat = {"expanded": 0, "merged": 0, "docs_touched": 0, "chars_added": 0}
    if window <= 0 or not chunks:
        return chunks, stat
    # 按文档分组，取各文档的顺序表
    by_doc: dict[tuple[str, str], list[int]] = {}
    for i, ch in enumerate(chunks):
        key = (str(ch.get("dataset_id") or ""), str(ch.get("document_id") or ""))
        if not key[0] or not key[1]:
            continue
        by_doc.setdefault(key, []).append(i)
    out = [dict(ch) for ch in chunks]
    used_chars = sum(len(str(ch.get("content") or "")) for ch in chunks)
    for (ds_id, doc_id), idxs in by_doc.items():
        try:
            order = await _doc_chunk_order(c, headers, ds_id, doc_id)
        except Exception:
            continue
        if not order:
            continue
        stat["docs_touched"] += 1
        pos = {cid: k for k, cid in enumerate(order)}
        # 命中位置 → 区间 [p-window, p+window]，同文档内合并重叠区间
        spans = []
        for i in idxs:
            p = pos.get(str(chunks[i].get("id") or ""))
            if p is None:
                continue
            spans.append((max(0, p - window), min(len(order) - 1, p + window), i))
        if not spans:
            continue
        spans.sort()
        merged = []
        for s, e, i in spans:
            if merged and s <= merged[-1][1] + 1:
                merged[-1] = (merged[-1][0], max(merged[-1][1], e), merged[-1][2] + [i])
                stat["merged"] += 1
            else:
                merged.append((s, e, [i]))
        for s, e, group in merged:
            ids_in = order[s:e + 1]
            texts = []
            for cid in ids_in:
                cached = _DOC_CHUNK_CACHE.get(cid)
                txt = cached[1]["content"] if cached else ""
                if not txt:
                    # 缓存里没有（跨页/过期）：单独取一次
                    try:
                        rr = await c.get(f"/api/v1/datasets/{ds_id}/documents/{doc_id}/chunks",
                                         params={"page": 1, "page_size": 100, "id": cid},
                                         headers=headers, timeout=30.0)
                        arr = (rr.json().get("data") or {}).get("chunks") or []
                        txt = next((str(x.get("content") or "") for x in arr if str(x.get("id")) == cid), "")
                    except Exception:
                        txt = ""
                texts.append(txt)
            joined = "\n".join(t for t in texts if t).strip()
            if not joined:
                continue
            lead = group[0]  # 该窗口里排名最高的命中，作为代表
            base_len = len(str(out[lead].get("content") or ""))
            add = len(joined) - base_len
            if add > 0 and used_chars + add > max_chars:
                continue  # 额度不够就不扩这一窗，保持原切片
            if add > 0:
                used_chars += add
                stat["chars_added"] += add
            out[lead]["content_original"] = out[lead].get("content")
            out[lead]["content"] = joined
            out[lead]["window"] = {"from": s, "to": e, "size": len(ids_in), "merged_hits": len(group)}
            stat["expanded"] += 1
            # 被合并进窗口的其他命中：标记但不删除（调试台仍可看到原始命中位置）
            for i in group[1:]:
                out[i]["merged_into"] = str(out[lead].get("id") or "")
    return out, stat


@app.post("/rag/retrieve")
async def rag_retrieve(request: Request):
    """增强检索 HTTP 入口：解析 body 后转 _retrieve_impl（与 /rag/answer 共用核心）。"""
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是合法 JSON"}, status_code=400)
    err = AUTH.guard_rag_body(request.state.user, body)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=403)
    body["_acl_uid"] = request.state.user["id"]
    return await _retrieve_impl(body)


async def _retrieve_impl(body: dict):
    """增强检索核心：查询改写（多查询 RRF 融合）+ 上下文扩窗，两项独立开关。

    body: {
      question, dataset_ids, page_size, similarity_threshold, vector_similarity_weight,
      rewrite: false|true, rewrite_n: 3,      # P1-4
      window: 0|1|2,                          # P1-5 前后各取几个相邻切片
      rerank_id: "..."（给了就重排）, highlight: true,
      document_ids: [...]                     # 可选，限定文档
    }
    返回 dict 或 JSONResponse（错误）
    - chunks 与 /api/v1/retrieval 同结构，额外带 rrf/from_queries/rerank_score/window
    - stages 记录各阶段耗时，便于诊断「慢在哪一步」
    """
    question = str(body.get("question") or "").strip()
    ds_ids = [str(x) for x in (body.get("dataset_ids") or []) if str(x).strip()]
    if not question:
        return JSONResponse({"ok": False, "error": "question 不能为空"}, status_code=400)
    if not ds_ids:
        return JSONResponse({"ok": False, "error": "dataset_ids 不能为空"}, status_code=400)
    key = str(CFG["api_key"]).strip()
    if not key:
        return JSONResponse({"ok": False, "error": "API Key 未配置"}, status_code=400)
    headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}

    # ---- 文档级 ACL 过滤（2026-12-07）：受限库按有权文档集收敛检索范围 ----
    # 引擎不支持排除式参数（实测 exclude_document_ids 被忽略），故一律塞有权名单；
    # 名单过大时引擎 terms 有上限，超 2000 记 warning 但仍塞（正确性优先于性能）。
    acl_uid = body.get("_acl_uid")
    if acl_uid and ACL.any_restriction(ds_ids):
        allowed_all = []
        for ds in ds_ids:
            if not ACL.ds_has_restriction(ds):
                allowed_all += await _ds_all_doc_ids(ds)  # 无限制库全放行
            else:
                all_ids = await _ds_all_doc_ids(ds)
                allowed_all += ACL.allowed_docs(acl_uid, ds, all_ids, AUTH._DB["users"])
        body = {**body, "document_ids": allowed_all}
        if not allowed_all:
            return {"chunks": [], "total": 0, "doc_aggs": [], "stages": {}, "ms": 0,
                    "errors": [], "acl_empty": True}

    do_rewrite = bool(body.get("rewrite"))
    rewrite_n = max(1, min(4, int(body.get("rewrite_n") or 3)))
    window = max(0, min(3, int(body.get("window") or 0)))
    # rerank 语义与 /api/v1/retrieval 对齐：给了 rerank_id 就开（显式 rerank:false 可强制关）
    do_rerank = bool(body.get("rerank_id")) and body.get("rerank") is not False
    page_size = max(1, min(60, int(body.get("page_size") or 20)))
    # 多路融合时的候选池：每路多取一些，融合后才有足够素材可重排
    pool_size = max(page_size, min(60, int(body.get("pool_size") or max(30, page_size * 3))))
    t_all = time.time()
    stages = {}

    async with _client() as c:
        # ---- 1) 查询改写 ----
        queries = [question]
        rewrite_err = None
        if do_rewrite:
            t0 = time.time()
            queries, rewrite_err = await _rewrite_query(c, headers, question, rewrite_n)
            stages["rewrite_ms"] = round((time.time() - t0) * 1000)

        # ---- 2) 多路检索（并发）----
        t0 = time.time()
        # 多路时各路都不重排（跨 query 的 rerank 分不可比），融合后统一重排
        per_rerank = do_rerank and len(queries) == 1
        # 单路：直接用引擎 rerank（与基线完全一致的链路）；多路：各路取大池不重排，融合后统一重排
        path_body = {**body, "page_size": page_size if len(queries) == 1 else pool_size}
        try:
            results = await asyncio.gather(*[
                _one_retrieval(c, headers, q, ds_ids, path_body, per_rerank) for q in queries
            ], return_exceptions=True)
        except Exception as ex:
            return JSONResponse({"ok": False, "error": f"检索失败: {ex}"}, status_code=502)
        lists, errors = [], []
        for q, res in zip(queries, results):
            if isinstance(res, Exception):
                errors.append(f"{q[:20]}: {res}")
                lists.append([])
            else:
                lists.append(res[0])
        stages["retrieval_ms"] = round((time.time() - t0) * 1000)
        if not any(lists):
            return JSONResponse({"ok": False, "error": "；".join(errors) or "全部检索路均无结果"}, status_code=502)

        # ---- 3) 融合 ----
        if len(lists) == 1:
            fused = [{"chunk": ch, "rrf": 0.0, "from": [0], "best_rank": i} for i, ch in enumerate(lists[0])]
            total_hint = results[0][1] if not isinstance(results[0], Exception) else len(lists[0])
            doc_aggs = results[0][2] if not isinstance(results[0], Exception) else []
        else:
            fused = _rrf_fuse(lists)
            total_hint = len(fused)
            agg: dict[str, dict] = {}
            for res in results:
                if isinstance(res, Exception):
                    continue
                for a in res[2]:
                    k2 = str(a.get("doc_id") or a.get("doc_name") or "")
                    slot = agg.setdefault(k2, {**a, "count": 0})
                    slot["count"] = max(slot.get("count", 0), int(a.get("count") or 0))
            doc_aggs = sorted(agg.values(), key=lambda x: -x.get("count", 0))

        # ---- 4) 统一重排（多路融合后必做，否则跨路排名不可比）----
        rerank_err = None
        cand = [f["chunk"] for f in fused]
        if do_rerank and not per_rerank:
            t0 = time.time()
            cand, rerank_err = await _rerank_direct(question, cand, max(page_size, 20))
            stages["rerank_ms"] = round((time.time() - t0) * 1000)
        # 把融合信息挂回 chunk
        meta_by_id = {str(f["chunk"].get("id")): f for f in fused}
        chunks = []
        for ch in cand:
            m = meta_by_id.get(str(ch.get("id")))
            if m:
                ch = {**ch, "rrf": round(m["rrf"], 5), "from_queries": m["from"], "best_rank": m["best_rank"]}
            chunks.append(ch)

        # ---- 5) 上下文扩窗 ----
        expand_stat = {}
        if window > 0:
            t0 = time.time()
            chunks, expand_stat = await _expand_windows(c, headers, chunks[:page_size], window)
            stages["expand_ms"] = round((time.time() - t0) * 1000)
        else:
            chunks = chunks[:page_size]

    return {
        "ok": True,
        "chunks": chunks,
        "total": total_hint,
        "doc_aggs": doc_aggs,
        "queries": queries,
        "fusion": {"enabled": len(lists) > 1, "paths": len(lists), "candidates": len(fused),
                   "pool_size": pool_size if len(lists) > 1 else page_size},
        "reranked": do_rerank,
        "rerank_via": "engine" if per_rerank else ("direct" if do_rerank else "none"),
        "expand": {"window": window, **(expand_stat or {})},
        "errors": errors + ([rewrite_err] if rewrite_err else []) + ([rerank_err] if rerank_err else []),
        "stages": stages,
        "ms": round((time.time() - t_all) * 1000),
    }


async def _ollama_gen_stream(prompt: str, reference: dict):
    """内网回答模型直连 Ollama 流式生成（2026-12-10 性能修复）。

    引擎 Ollama 通道默认 num_ctx=2048：跑分/问答上下文 ~2000+ token 装不下 →
    截断+分块 prefill（实测同 prompt 5.9s vs 直连 4096 1.9s），且参数切换触发
    llama-server 重启 2.3s。直连带 num_ctx4096+num_batch2048 一次摊开。
    产出帧与引擎 code/data 累计全文格式一致，前端/跑分零改动。
    """
    acc = ""
    opts = {**OLLAMA_GEN_OPTIONS, "num_ctx": _pick_ctx(prompt)}
    async with httpx.AsyncClient(base_url=OLLAMA_BASE, timeout=httpx.Timeout(300.0, connect=10.0),
                                 trust_env=False) as oc:
        req = oc.build_request("POST", "/api/chat", json={
            "model": ANSWER_MODELS["local"].split("@")[0],
            "messages": [{"role": "user", "content": prompt}],
            "stream": True, "options": opts,
        })
        up = await oc.send(req, stream=True)
        try:
            async for ln in up.aiter_lines():
                if not ln.strip():
                    continue
                try:
                    j = json.loads(ln)
                except Exception:
                    continue
                msg = j.get("message") or {}
                piece = msg.get("content") or ""
                if piece:
                    acc += piece
                    yield "data:" + json.dumps({"code": 0, "data": {
                        "answer": acc, "final": False, "queue": 0}}, ensure_ascii=False)
                if j.get("done"):
                    yield "data:" + json.dumps({"code": 0, "data": {
                        "answer": acc, "final": True, "reference": reference}}, ensure_ascii=False)
                    yield "data:" + json.dumps({"code": 0, "data": True}, ensure_ascii=False)
        finally:
            await up.aclose()


_ENH_SYSTEM = (
    "你是一个专业的中文知识库问答助手。请严格依据下面的知识库内容回答问题，"
    # 2026-12-03 用户要求：不要"依据知识库原文：…解答：…"两段式，直接给答案（与前端 ZH_PROMPT_CONFIG 同口径）
    "直接给出解答，不要单独罗列或整段摘抄原文，不要出现\"依据知识库原文\"\"解答：\"这类标题；"
    "把依据自然融入答案表述（如\"根据《XX法》第X条规定，…\"），并在相应论述后保留 [ID:n] 引用角标。"
    # 2026-12-07 用户拍板：角标必须在句末标点后，禁止劈词/插句中（前端 normalizeCites 兜底）
    "[ID:n] 引用角标必须紧跟在完整句子结束的标点（。！？；）之后，禁止插在词语中间或句子中间；一句话引用多个切片时，把多个角标连续放在句末标点之后。"
    # 防编造硬约束（2026-12-03）：去掉"先抄原文"后补上，与前端 ZH_PROMPT_CONFIG 同口径
    "答案中的每个关键信息（数字、比例、期限、条件、结论）都必须能在所引 [ID:n] 切片原文中找到，不得凭常识或推测补充；切片里没有的信息宁可不说。"
    "无论知识库原文是什么语言，你的回答必须全部使用简体中文（文档名、法条编号、专有名词可保留原文）。"
    "当知识库内容与问题完全无关时，你的回答必须包含这句话：\"知识库中未找到相关内容\"，不得编造。"
    "若问题需要综合多处信息（计算、条件判断、对比），请把相关条款都找出来再推导，并说明推导依据。"
)


def _hist_block(history) -> str:
    """把前端带的最近≤6轮问答组块（2026-12-08 增强链路补上下文）。
    非法/空返回 ""。每条问≤500字、答≤800字，防 token 膨胀。"""
    if not isinstance(history, list) or not history:
        return ""
    lines = []
    for h in history[-6:]:
        if not isinstance(h, dict):
            continue
        q = str(h.get("q") or "").strip()[:500]
        a = str(h.get("a") or "").strip()[:800]
        if q and a:
            lines.append(f"问：{q}\n答：{a}")
    if not lines:
        return ""
    return ("以下是本会话的历史对话（仅供理解当前问题中的指代与上下文，"
            "答案仍必须依据知识库内容）：\n" + "\n\n".join(lines) + "\n历史对话结束。\n\n")


@app.post("/rag/answer")
async def rag_answer(request: Request):
    """增强问答：增强检索 → 组装上下文 → 流式生成（SSE，与 RAGFlow 会话格式一致）。

    用于跑分 A/B 与问答页开关。不改 RAGFlow 会话，也不动引擎参数。
    body: {question, dataset_ids, rewrite, window, page_size, similarity_threshold,
           vector_similarity_weight, rerank_id, top_n}
    SSE 帧：{"code":0,"data":{"answer":"增量或全量","final":bool,"reference":{...}}}
    首帧先发 reference（引用列表），便于前端渲染角标。
    """
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是合法 JSON"}, status_code=400)
    err = AUTH.guard_rag_body(request.state.user, body)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=403)
    question = str(body.get("question") or "").strip()
    ds_ids = [str(x) for x in (body.get("dataset_ids") or []) if str(x).strip()]
    if not question or not ds_ids:
        return JSONResponse({"ok": False, "error": "question / dataset_ids 不能为空"}, status_code=400)
    key = str(CFG["api_key"]).strip()
    if not key:
        return JSONResponse({"ok": False, "error": "API Key 未配置"}, status_code=400)

    top_n = max(1, min(30, int(body.get("top_n") or 8)))
    headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}

    # ---- 上下文历史（2026-12-08 用户拍板：增强=原生+扩窗+检索增强，其他不变）----
    # 原生链路历史由引擎会话托管；增强链路代理组提示词，历史由前端随请求带上（≤6轮）。
    # 检索仍只用本轮问句（与原生对齐）；跑分/评测不带 history → 行为与旧版完全一致。
    hist_block = _hist_block(body.get("history"))

    # ---- P1 语义缓存：拿锁前查缓存，命中秒回不排队；未命中走原链路并回填 ----
    # 缓存禁用口径（2026-12-08 二次修，用户实测同会话自包含问不命中）：
    # 只有"带历史 且 问题含指代词"才禁用——真追问答案依赖上下文，回放会答非所问；
    # 自包含问题带不带历史答案一致，照常查/存（与原生分支口径对齐）。
    sc_key = None
    sc_hit = None
    # 跑分缓存开关（2026-12-09 用户要求）：eval 且 use_cache=false → 不查但仍回填（真跑结果供后续命中）
    _skip_lookup = body.get("use_cache") is False  # 2026-12-11：use_cache=false 一律不查（含问答页）
    if _SEMCACHE_ON and not (hist_block and not _self_contained(question)):
        sc_key = await _semcache_key(request.state.user, ds_ids, _enh_params(body))
        if sc_key is not None and not _skip_lookup:
            sc_hit = await SC.lookup(question, sc_key[0], sc_key[1])
    if sc_hit is not None:
        def cached_gen():
            yield from _sse_sc_enh(sc_hit)
        return StreamingResponse(cached_gen(), media_type="text/event-stream")

    async def gen():
        # tee：边透传边收集答案全文+引用，流正常结束回填缓存（sc_key=None 时零开销）
        sc_acc = {"answer": "", "ref": None, "done": False}
        # 同库排队：先拿锁（排队期间每 0.5s 发 queue 帧告知前方人数），拿到才开始检索+生成。
        # 检索也放进锁内——串行覆盖「检索+生成」全程，而不是只串行生成。
        async for ahead, got in _acquire_ds_locks(ds_ids):
            if not got:
                yield "data:" + json.dumps({"code": 0, "data": {"queue": ahead}}, ensure_ascii=False) + "\n\n"
                continue
            retr = await _retrieve_impl({**body, "page_size": top_n, "_acl_uid": request.state.user["id"]})
            if isinstance(retr, JSONResponse):
                yield "data:" + json.dumps({"code": 500, "message": "检索失败"}, ensure_ascii=False) + "\n\n"
                return
            chunks = retr.get("chunks") or []
            # 被合并进别的窗口的切片不重复喂给模型
            feed = [c for c in chunks if not c.get("merged_into")][:top_n]
            know = "\n\n".join(
                f"[ID:{i}] （来源：{c.get('document_keyword') or '未知文档'}）\n{str(c.get('content') or '')[:2500]}"
                for i, c in enumerate(feed)
            )
            reference = {
                "chunks": [
                    {"id": c.get("id"), "content": str(c.get("content") or "")[:600],
                     "document_id": c.get("document_id"), "document_name": c.get("document_keyword"),
                     "dataset_id": c.get("dataset_id"), "similarity": c.get("similarity"),
                     "positions": c.get("positions")}
                    for c in feed
                ],
                "doc_aggs": retr.get("doc_aggs") or [],
            }
            meta = {"queries": retr.get("queries"), "fusion": retr.get("fusion"),
                    "expand": retr.get("expand"), "stages": retr.get("stages"), "retrieve_ms": retr.get("ms")}
            prompt = f"{_ENH_SYSTEM}\n{hist_block}以下是知识库内容：\n{know or '（无检索结果）'}\n以上是知识库内容。\n\n问题：{question}"
            # 首帧：引用 + 增强元信息（answer 为空，前端只取 reference）
            yield "data:" + json.dumps({"code": 0, "data": {"answer": "", "final": False, "queue": 0,
                                                            "reference": reference, "enh": meta}}, ensure_ascii=False) + "\n\n"
            if not feed:
                ans = "知识库中未找到相关内容"
                yield "data:" + json.dumps({"code": 0, "data": {"answer": ans, "final": True,
                                                                "reference": reference}}, ensure_ascii=False) + "\n\n"
                yield "data:" + json.dumps({"code": 0, "data": True}, ensure_ascii=False) + "\n\n"
                return
            gen_t0 = time.time()
            llm_id = answer_llm_id(bool(body.get("eval")))
            try:
                if llm_id == ANSWER_MODELS["local"]:
                    # 内网模型直连 Ollama（2026-12-10）：绕开引擎 2048 小案板，
                    # 帧格式转成与引擎一致的 code/data 累计全文，前端零改动。
                    async for ln in _ollama_gen_stream(prompt, reference):
                        if ln.startswith("data:"):
                            try:
                                j = json.loads(ln[5:].strip())
                                d = j.get("data")
                                if isinstance(d, dict):
                                    if isinstance(d.get("answer"), str) and d["answer"]:
                                        sc_acc["answer"] = d["answer"]
                                    if d.get("final"):
                                        sc_acc["done"] = True
                                elif d is True:
                                    sc_acc["done"] = True
                            except Exception:
                                pass
                        yield ln + "\n\n"
                else:
                    client = _client()
                    req = client.build_request("POST", "/api/v1/chat/completions", headers=headers,
                                               json={"model": "model", "llm_id": llm_id,
                                                     "stream": True, "temperature": 0.1,
                                                     "messages": [{"role": "user", "content": prompt}]})
                    up = await client.send(req, stream=True)
                    async for ln in up.aiter_lines():
                        if ln:
                            # tee：收集答案全文与最终引用（帧格式 code:0 data.answer 累计全文）
                            # P2 记账也复用这份收集（无论缓存开关都收）
                            if ln.startswith("data:"):
                                try:
                                    j = json.loads(ln[5:].strip())
                                    d = j.get("data")
                                    if isinstance(d, dict):
                                        if isinstance(d.get("answer"), str) and d["answer"]:
                                            sc_acc["answer"] = d["answer"]
                                        if d.get("reference") is not None:
                                            sc_acc["ref"] = d["reference"]
                                        if d.get("final"):
                                            sc_acc["done"] = True
                                    elif d is True:
                                        sc_acc["done"] = True
                                except Exception:
                                    pass
                            yield ln + "\n\n"
                    await up.aclose()
                    await client.aclose()
                LLMLOG.record_estimated("answer", answer_llm_id(), prompt, sc_acc["answer"],
                                        int((time.time() - gen_t0) * 1000), uid=request.state.user["id"],
                                        ok=sc_acc["done"], eval_call=bool(body.get("eval")))
            except Exception as ex:
                sc_acc["done"] = False  # 出错不回填
                LLMLOG.record_estimated("answer", answer_llm_id(), prompt, sc_acc["answer"],
                                        int((time.time() - gen_t0) * 1000), uid=request.state.user["id"], ok=False,
                                        eval_call=bool(body.get("eval")))
                yield "data:" + json.dumps({"code": 500, "message": f"生成失败: {ex}"}, ensure_ascii=False) + "\n\n"
            # 回填缓存（独立 task：BaseHTTPMiddleware 会在流结束后取消收尾协程，
            # 生成器里直接 await embed 必吃 CancelledError——2026-12-08 实测坑）
            if sc_key is not None and sc_acc["done"] and sc_acc["answer"].strip():
                async def _sc_store_enh():
                    try:
                        vec = await SC.embed(question)
                        if vec is not None:
                            SC.store(question, vec, sc_key[0], sc_key[1], sc_acc["answer"],
                                     sc_acc["ref"] or reference, meta)
                    except Exception:
                        pass
                asyncio.create_task(_sc_store_enh())

    return StreamingResponse(gen(), media_type="text/event-stream")


def _purge_ds_residue(ds_id: str) -> None:
    """删库后清代理侧残留（2026-12-07）：doc-text 缓存文件、该库出题 job、会话 ds 缓存。"""
    # doc-text 缓存（{ds}_{doc}.v2.json）
    try:
        for fn in os.listdir(DOC_TEXT_DIR):
            if fn.startswith(ds_id + "_"):
                os.remove(os.path.join(DOC_TEXT_DIR, fn))
    except Exception:
        pass
    # 出题 job（内存+落盘）：dataset_ids 含该库的 job 标记取消并删盘
    try:
        for jid in list(_GEN_JOBS.keys()):
            job = _GEN_JOBS.get(jid) or {}
            if str(job.get("dataset_id") or "") == ds_id or ds_id in (job.get("dataset_ids") or []):
                job["status"] = "cancelled"
                _save_job(job)
                _GEN_JOBS.pop(jid, None)
                try:
                    os.remove(_job_path(jid))
                except Exception:
                    pass
        for fn in os.listdir(GEN_JOBS_DIR):
            if not fn.endswith(".json"):
                continue
            try:
                j = json.load(open(os.path.join(GEN_JOBS_DIR, fn), encoding="utf-8"))
                if str(j.get("dataset_id") or "") == ds_id or ds_id in (j.get("dataset_ids") or []):
                    os.remove(os.path.join(GEN_JOBS_DIR, fn))
            except Exception:
                pass
    except Exception:
        pass
    # 会话 ds 缓存：剔除该库
    try:
        for cid in list(_CHAT_DS_CACHE.keys()):
            ids = [x for x in (_CHAT_DS_CACHE.get(cid) or []) if x != ds_id]
            if ids:
                _CHAT_DS_CACHE[cid] = ids
            else:
                _CHAT_DS_CACHE.pop(cid, None)
    except Exception:
        pass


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

    # P2-8：透传前权限守卫（库白名单 / 会话归属 / 检索层收敛）
    u = request.state.user
    body = await request.body()
    ok, new_body, err = AUTH.guard_api_path(u, request.method, path, body, request.url.query)
    if not ok:
        return JSONResponse({"code": 403, "message": err}, status_code=403)
    # 文档级 ACL 透传守卫（2026-12-07）：单文档路径（chunks/详情/下载）restricted 无权 → 403
    m_doc = re.match(r"^datasets/([0-9a-zA-Z_\-]{6,64})/documents/([0-9a-zA-Z_\-]{6,64})(/.*)?$", path.strip("/"))
    if m_doc and _acl_doc_denied(u, m_doc.group(1), m_doc.group(2)):
        return JSONResponse({"code": 403, "message": "无权访问该文档"}, status_code=403)
    if new_body is not None:
        body = new_body

    # 解析中也能删（2026-12-07 用户拍板）：引擎对 RUNNING 文档直接 DELETE 返回 deleted:0 静默跳过，
    # 必须先停解析等终态再删。代理在透传前自动做：停→轮询终态(≤90s)→放行删除。
    m_del_docs = re.match(r"^datasets/([0-9a-zA-Z_\-]{6,64})/documents$", path.strip("/"))
    if request.method == "DELETE" and m_del_docs:
        ds_id = m_del_docs.group(1)
        try:
            jb = json.loads(body) if body else {}
            del_ids = [str(x) for x in (jb.get("ids") or []) if str(x).strip()]
        except Exception:
            del_ids = []
        if del_ids:
            c0 = _client()
            try:
                running = []
                for pg in range(1, 21):
                    lr = await c0.get(f"/api/v1/datasets/{ds_id}/documents",
                                      params={"page": pg, "page_size": 100},
                                      headers={"Authorization": f"Bearer {CFG['api_key']}"}, timeout=30.0)
                    if lr.status_code != 200:
                        break
                    dd = (lr.json().get("data") or {}).get("docs") or []
                    for d in dd:
                        if d.get("id") in del_ids and str(d.get("ingestion_status") or "").upper() in ("RUNNING", "SCHEDULED"):
                            running.append(d["id"])
                    if len(dd) < 100:
                        break
                if running:
                    await c0.request("DELETE", f"/api/v1/datasets/{ds_id}/chunks",
                                     json={"document_ids": running, "delete": False},
                                     headers={"Authorization": f"Bearer {CFG['api_key']}"}, timeout=60.0)
                    # 轮询到终态（STOPPED/FAILED/COMPLETED/UNSTART），最多 90s
                    for _ in range(30):
                        await asyncio.sleep(3)
                        still = []
                        lr = await c0.get(f"/api/v1/datasets/{ds_id}/documents",
                                          params={"page": 1, "page_size": 100},
                                          headers={"Authorization": f"Bearer {CFG['api_key']}"}, timeout=30.0)
                        if lr.status_code == 200:
                            for d in ((lr.json().get("data") or {}).get("docs") or []):
                                if d.get("id") in running and str(d.get("ingestion_status") or "").upper() in ("RUNNING", "SCHEDULED", "STOPPING"):
                                    still.append(d["id"])
                        running = still
                        if not running:
                            break
            except Exception:
                pass
            finally:
                await c0.aclose()

    # 删库前先停掉该库所有进行中的解析并删除文档（2026-12-07 用户拍板：不留解析进程残留）
    # 引擎 DELETE datasets 只删库记录，解析任务/文档需显式清；顺序：停解析→删文档→删库
    if request.method == "DELETE" and path.strip("/") == "datasets":
        try:
            jb = json.loads(body) if body else {}
            del_ids = [str(x) for x in (jb.get("ids") or []) if str(x).strip()]
        except Exception:
            del_ids = []
        if del_ids:
            c0 = _client()
            try:
                for ds_id in del_ids:
                    doc_ids = []
                    for pg in range(1, 21):
                        lr = await c0.get(f"/api/v1/datasets/{ds_id}/documents",
                                          params={"page": pg, "page_size": 100},
                                          headers={"Authorization": f"Bearer {CFG['api_key']}"}, timeout=30.0)
                        if lr.status_code != 200:
                            break
                        dd = (lr.json().get("data") or {}).get("docs") or []
                        doc_ids += [d["id"] for d in dd if d.get("id")]
                        if len(dd) < 100:
                            break
                    if doc_ids:
                        # 停止解析（引擎 DELETE chunks = 取消解析任务，实测 code 0）
                        await c0.request("DELETE", f"/api/v1/datasets/{ds_id}/chunks",
                                         json={"document_ids": doc_ids},
                                         headers={"Authorization": f"Bearer {CFG['api_key']}"}, timeout=60.0)
                        # 删除文档（含切片/索引）
                        await c0.request("DELETE", f"/api/v1/datasets/{ds_id}/documents",
                                         json={"ids": doc_ids},
                                         headers={"Authorization": f"Bearer {CFG['api_key']}"}, timeout=120.0)
            except Exception:
                pass  # 清理失败不阻断删库主流程；引擎删库本身仍会兜底
            finally:
                await c0.aclose()

    fwd_headers = {
        k: v for k, v in request.headers.items()
        if k.lower() not in HOP_HEADERS and k.lower() != "authorization"
        and k.lower() != "x-auth-token"
    }
    fwd_headers["Authorization"] = f"Bearer {CFG['api_key']}"

    url = f"/api/v1/{path}"
    if request.url.query:
        url += f"?{request.url.query}"

    # 原生会话问答也走同库串行排队（2026-12-04 用户拍板：以后回答模型换本地，
    # 并发会多份权重挤爆显存——所有问答链路统一串行）。锁在拿上游连接之前。
    p0 = path.strip("/")
    m_chat = re.match(r"^openai/([0-9a-zA-Z_\-]{6,64})/chat/completions$", p0)
    if request.method == "POST" and m_chat:
        chat_id = m_chat.group(1)
        ds_ids = await _chat_ds_ids(chat_id)
        # ---- P4 全局回答模型同步（2026-12-09）：存量会话 llm_id 跟随全局开关 ----
        # 跑分（body.eval=true）固定公网；其余按 CFG.answer_model。不一致则 PATCH 引擎会话。
        try:
            _eval_req = bool((json.loads(body) if body else {}).get("eval"))
        except Exception:
            _eval_req = False
        await _sync_chat_llm(chat_id, answer_llm_id())  # 跑分回答也跟随全局开关（2026-12-09 用户拍板）
        # ---- P1 语义缓存（原生链路，B 方案：参数签名+ACL 指纹，跨会话/账号共享）----
        # 多轮追问不缓存：客户端带 >1 条消息，或引擎会话已有历史（历史托管在引擎，
        # 缓存条目无上下文，回放会答非所问）。查/回填失败一律静默走原链路。
        sc_key = None
        sc_hit = None
        sc_q = ""
        # 跑分缓存开关（2026-12-09）：eval 且 use_cache=false → 不查但仍回填
        try:
            _jb_nc = json.loads(body) if body else {}
            # use_cache=false 一律不查缓存（2026-12-11：此前仅 eval 生效，
            # 问答页带 use_cache=false 仍命中旧"未找到"缓存回放，修复后答案被旧缓存掩盖）
            _skip_lookup_n = _jb_nc.get("use_cache") is False
        except Exception:
            _skip_lookup_n = False
        if _SEMCACHE_ON and ds_ids:
            try:
                jb0 = json.loads(body) if body else {}
                msgs0 = jb0.get("messages") or []
                user_msgs = [m for m in msgs0 if m.get("role") == "user"]
                sc_q = str(user_msgs[-1].get("content") or "").strip() if user_msgs else ""
                multi_turn = len(msgs0) > 1
                if sc_q and not multi_turn:
                    # 追问判定（保守）：问题含指代/承接词（那/它/上述…）→ 一律跳过。
                    # 自包含问题不需要历史也成立：原生链路是否拼历史不影响答案口径
                    # （增强/受限改道链路本来就每问独立），可跨会话/账号共享缓存。
                    if not _self_contained(sc_q):
                        multi_turn = True
                    cfg0 = _CHAT_CFG_CACHE.get(chat_id)
                    if cfg0 is None:
                        # 新建会话响应只有 id/kb_ids，没有 llm/prompt 配置——补拉一次
                        # 完整配置（每会话仅一次），否则参数签名口径不齐永远不命中。
                        cfg0 = await _chat_full_cfg(chat_id)
                    if not cfg0:
                        multi_turn = True  # 拿不到会话配置宁可跳过
                    if not multi_turn:
                        sc_key = await _semcache_key(u, ds_ids, _chat_params(cfg0))
                        if sc_key is not None and not _skip_lookup_n:
                            sc_hit = await SC.lookup(sc_q, sc_key[0], sc_key[1])
            except Exception as ex:
                print(f"[semcache] native key/lookup error: {ex}", flush=True)
                sc_key = None
                sc_hit = None
        if sc_hit is not None:
            def cached_native():
                yield from _sse_sc_native(sc_hit)
            return StreamingResponse(cached_native(), media_type="text/event-stream")
        # 文档级 ACL 路由（2026-12-07）：绑库含文档级限制 → 改走代理基础链路
        # （引擎原生检索不认代理过滤；代理链路才能塞有权文档名单）。
        # 把请求体 messages 末条 user 内容取出，调 _retrieve_impl(ACL过滤)+生成，SSE 格式与原生一致。
        if ds_ids and ACL.any_restriction(ds_ids):
            hist_block2 = ""
            try:
                jb = json.loads(body) if body else {}
                msgs = jb.get("messages") or []
                q = next((m.get("content") for m in reversed(msgs) if m.get("role") == "user"), "")
                # 改道分支补上下文（2026-12-08）：引擎 openai 通道不落 session（实测
                # GET sessions 为空），历史由前端随 body.history 带上。
                # 缓存禁用口径同 /rag/answer：带历史 且 含指代词才禁；自包含问照常查/存。
                hist_block2 = _hist_block(jb.get("history"))
                if hist_block2 and not _self_contained(q):
                    sc_key = None
                    sc_hit = None
            except Exception:
                q = ""
            if q:
                uid = u["id"]
                sc_tee = _native_tee_factory(q, sc_key, uid=uid, prompt=q,
                                             eval_call=bool(jb.get("eval")))
                async def acl_streamer():
                    up = None
                    client = _client()
                    try:
                        async for ahead, got in _acquire_ds_locks(ds_ids):
                            if not got:
                                yield _sse_queue_frame(ahead)
                                continue
                            yield _sse_queue_frame(0)
                            retr = await _retrieve_impl({"question": q, "dataset_ids": ds_ids,
                                                         "page_size": 20, "_acl_uid": uid})
                            chunks = retr.get("chunks") or []
                            reference = {"chunks": chunks, "doc_aggs": retr.get("doc_aggs") or []}
                            yield "data:" + json.dumps({"code": 0, "data": {"answer": "", "final": False,
                                                                            "reference": reference}}, ensure_ascii=False) + "\n\n"
                            know = "\n\n".join(f"[ID:{i}] （来源：{c.get('document_keyword') or '未知文档'}）\n{str(c.get('content') or '')[:2500]}"
                                               for i, c in enumerate(chunks))
                            prompt = f"{_ENH_SYSTEM}\n{hist_block2}以下是知识库内容：\n{know or '（无检索结果）'}\n以上是知识库内容。\n\n问题：{q}"
                            req2 = client.build_request("POST", "/api/v1/chat/completions",
                                                        headers=fwd_headers,
                                                        content=json.dumps({"model": "model",
                                                                            "llm_id": answer_llm_id(),
                                                                            "stream": True,
                                                                            "messages": [{"role": "user", "content": prompt}]}).encode())
                            up = await client.send(req2, stream=True)
                            async for chunk in up.aiter_raw():
                                if sc_tee is not None:
                                    await sc_tee[0](chunk)
                                yield chunk
                        # 上游耗尽后回填（tee 兼容 code/data 与 OpenAI 两种帧；tee 里的
                        # reference 若为空则用本分支检索出的 reference 兜底）
                        if sc_tee is not None:
                            await sc_tee[1](fallback_ref=reference)
                    finally:
                        if up is not None:
                            await up.aclose()
                        await client.aclose()
                return StreamingResponse(acl_streamer(), media_type="text/event-stream")
        if ds_ids:
            try:
                _eval_flag = bool((json.loads(body) if body else {}).get("eval"))
            except Exception:
                _eval_flag = False
            sc_tee = _native_tee_factory(sc_q, sc_key, uid=u["id"], prompt=sc_q, eval_call=_eval_flag)
            # 内网模型原生长上下文改道（2026-12-11 修"源文件有答案却答未找到"）：
            # 引擎 Ollama 通道 num_ctx=2048，top_n=20 的 ~2万字上下文被静默截断，
            # 排在后面的价格/答案切片整段丢失。改道代理检索+直连 Ollama（ctx 自适应），
            # 与增强链路同口径；公网模型仍透传引擎。
            _native_local = (answer_llm_id(_eval_flag) == ANSWER_MODELS["local"])
            async def queued_streamer():
                client = _client()
                up = None
                try:
                    async for ahead, got in _acquire_ds_locks(ds_ids):
                        if not got:
                            yield _sse_queue_frame(ahead)
                            continue
                        yield _sse_queue_frame(0)
                        if _native_local:
                            _cfg = _CHAT_CFG_CACHE.get(chat_id) or await _chat_full_cfg(chat_id) or {}
                            _tn = max(1, min(30, int(_cfg.get("top_n") or 20)))
                            retr = await _retrieve_impl({"question": sc_q, "dataset_ids": ds_ids,
                                                         "page_size": _tn, "top_n": _tn,
                                                         "similarity_threshold": _cfg.get("similarity_threshold") or 0,
                                                         "vector_similarity_weight": 1 - float(_cfg.get("keywords_similarity_weight") or 0.7),
                                                         "rerank_id": _cfg.get("rerank_id") or None,
                                                         "_acl_uid": u["id"]})
                            chunks = retr.get("chunks") or []
                            feed = [c for c in chunks if not c.get("merged_into")][:_tn]
                            reference = {"chunks": [
                                {"id": c.get("id"), "content": str(c.get("content") or "")[:600],
                                 "document_id": c.get("document_id"), "document_name": c.get("document_keyword"),
                                 "dataset_id": c.get("dataset_id"), "similarity": c.get("similarity"),
                                 "positions": c.get("positions")} for c in feed],
                                "doc_aggs": retr.get("doc_aggs") or []}
                            yield "data:" + json.dumps({"code": 0, "data": {"answer": "", "final": False,
                                                                            "queue": 0, "reference": reference}}, ensure_ascii=False) + "\n\n"
                            if not feed:
                                _ans = "知识库中未找到相关内容"
                                yield "data:" + json.dumps({"code": 0, "data": {"answer": _ans, "final": True,
                                                                                "reference": reference}}, ensure_ascii=False) + "\n\n"
                                yield "data:" + json.dumps({"code": 0, "data": True}, ensure_ascii=False) + "\n\n"
                                break  # 出锁循环走统一收尾回填（return 会跳过回填）
                            know = "\n\n".join(f"[ID:{i}] （来源：{c.get('document_keyword') or '未知文档'}）\n{str(c.get('content') or '')[:2500]}"
                                               for i, c in enumerate(feed))
                            prompt = f"{_ENH_SYSTEM}\n以下是知识库内容：\n{know}\n以上是知识库内容。\n\n问题：{sc_q}"
                            async for ln in _ollama_gen_stream(prompt, reference):
                                if sc_tee is not None:
                                    await sc_tee[0](ln.encode() + b"\n\n")
                                yield ln + "\n\n"
                            break  # 出锁循环走统一收尾回填
                        req = client.build_request(request.method, url, headers=fwd_headers, content=body)
                        up = await client.send(req, stream=True)
                        async for chunk in up.aiter_raw():
                            if sc_tee is not None:
                                await sc_tee[0](chunk)
                            yield chunk
                    # 上游流自然耗尽后才回填（不能放 finally：客户端断开/GeneratorExit
                    # 时 finally 里 await 会被吞，回填永远不执行——2026-12-08 实测坑）
                    if sc_tee is not None:
                        await sc_tee[1]()
                finally:
                    if up is not None:
                        await up.aclose()
                    await client.aclose()
            return StreamingResponse(queued_streamer(), media_type="text/event-stream")

    client = _client()
    req = client.build_request(
        request.method, url, headers=fwd_headers, content=body
    )
    upstream = await client.send(req, stream=True)

    resp_headers = {
        k: v for k, v in upstream.headers.items()
        if k.lower() not in HOP_HEADERS
    }
    # 源文件下载的 Content-Disposition 带中文文件名，Starlette 响应头只认 latin-1，
    # 直接透传会 UnicodeEncodeError 500。非 ASCII 头值改 RFC 5987 percent-encode。
    for k, v in list(resp_headers.items()):
        try:
            v.encode("latin-1")
        except UnicodeEncodeError:
            from urllib.parse import quote
            resp_headers[k] = quote(v, safe=" =;,\"'/.-_%")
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

    # P2-8：响应侧——列表过滤（member 只见授权库/自己的会话）+ 新建归属绑定
    p = path.strip("/")
    if "application/json" in ctype and upstream.status_code == 200 and content:
        try:
            j = json.loads(content)
            data = j.get("data") if isinstance(j, dict) else None
            if request.method == "GET" and p == "datasets":
                AUTH.filter_datasets_payload(u, data)
                content = json.dumps(j, ensure_ascii=False).encode("utf-8")
            elif request.method == "GET" and re.match(r"^datasets/[0-9a-zA-Z_\-]{6,64}/documents$", p):
                # 文档级 ACL 纵深防御（2026-12-07）：列表只留有权文档
                ds_id = p.split("/")[1]
                if ACL.ds_has_restriction(ds_id) and isinstance(data, dict):
                    docs = data.get("docs") or []
                    all_ids = [d.get("id") for d in docs if d.get("id")]
                    allowed = set(ACL.allowed_docs(u["id"], ds_id, all_ids, AUTH._DB["users"]))
                    kept = [d for d in docs if d.get("id") in allowed]
                    if len(kept) != len(docs):
                        data["docs"] = kept
                        data["total"] = len(kept)
                        content = json.dumps(j, ensure_ascii=False).encode("utf-8")
            elif request.method == "POST" and re.match(r"^datasets/[0-9a-zA-Z_\-]{6,64}/documents$", p):
                # 文件夹上传：响应文档 id 与请求 multipart 的 paths 字段按序对应存映射
                ds_id = p.split("/")[1]
                ACL.mark_dirty(ds_id=ds_id)
                try:
                    ctype0 = request.headers.get("content-type", "")
                    if "multipart/form-data" in ctype0:
                        # 轻量 multipart 解析：只取 name="paths" 的文本段（py3.13 无 cgi）
                        m_b = re.search(r'boundary=(?:"([^"]+)"|([^;\s]+))', ctype0)
                        boundary = (m_b.group(1) or m_b.group(2)).encode() if m_b else b""
                        paths = []
                        if boundary:
                            for seg in body.split(b"--" + boundary):
                                if b'name="paths"' in seg and b"\r\n\r\n" in seg:
                                    val = seg.split(b"\r\n\r\n", 1)[1]
                                    val = val.rstrip(b"\r\n-")
                                    paths.append(val.decode("utf-8", "ignore"))
                        new_docs = data if isinstance(data, list) else (data or {}).get("docs") or []
                        if paths and new_docs:
                            mapping = {}
                            for i, d in enumerate(new_docs):
                                if i < len(paths) and d.get("id"):
                                    mapping[d["id"]] = paths[i]
                            if mapping:
                                ACL.set_doc_paths(ds_id, mapping)
                except Exception:
                    pass
            elif request.method == "DELETE" and re.match(r"^datasets/[0-9a-zA-Z_\-]{6,64}/documents", p):
                ACL.mark_dirty(ds_id=p.split("/")[1])
                if request.method == "DELETE":
                    try:
                        jb = json.loads(body) if body else {}
                        for did in (jb.get("ids") or []):
                            ACL.remove_doc(p.split("/")[1], str(did))
                    except Exception:
                        pass
            elif request.method == "GET" and p == "chats":
                AUTH.filter_chats_payload(u, data)
                content = json.dumps(j, ensure_ascii=False).encode("utf-8")
            elif request.method == "DELETE" and p == "datasets":
                # 删库后清理所有账号授权残留（2026-12-07 修：计数把已删库算上）
                try:
                    jb = json.loads(body) if body else {}
                    for did in (jb.get("ids") or []):
                        did = str(did)
                        AUTH.unbind_dataset_everywhere(did)
                        ACL.remove_ds(did)
                        _purge_ds_residue(did)
                except Exception:
                    pass
            elif request.method == "POST" and p == "datasets" and isinstance(data, dict) and data.get("id"):
                AUTH.bind_dataset(data["id"], u)
            elif request.method == "POST" and p == "chats" and isinstance(data, dict) and data.get("id"):
                AUTH.bind_chat(data["id"], u["id"])
                kb = data.get("kb_ids") or data.get("dataset_ids") or []
                if kb:
                    _CHAT_DS_CACHE[data["id"]] = [str(x) for x in kb]
            elif request.method == "PUT" and p.startswith("chats/"):
                cid = p.split("/", 1)[1].strip("/")
                _CHAT_CFG_CACHE.pop(cid, None)  # P1 缓存：会话参数变了，签名缓存失效重拉
                try:
                    jb = json.loads(body) if body else {}
                    kb = jb.get("kb_ids") or jb.get("dataset_ids")
                    if kb is not None:
                        _CHAT_DS_CACHE[cid] = [str(x) for x in kb]
                except Exception:
                    pass
            elif request.method in ("POST", "PUT", "DELETE") and (
                re.match(r"^datasets/[0-9a-zA-Z_\-]{6,64}/chunks", p)
                or re.match(r"^datasets/[0-9a-zA-Z_\-]{6,64}/documents/[0-9a-zA-Z_\-]{6,64}/chunks", p)
                or (request.method == "PUT" and re.match(r"^datasets/[0-9a-zA-Z_\-]{6,64}$", p))
            ):
                # P1 缓存失效：重解析/停解析/切片增删改/库设置（embedding/分块参数）变更
                # → bump ACL 版本号，相关旧缓存指纹不再匹配（宁可重算不冒答旧风险）。
                ACL.mark_dirty(ds_id=p.split("/")[1])
            resp_headers.pop("content-length", None)
        except Exception:
            pass  # 过滤失败宁可原样返回也不吞响应（守卫已在请求侧兜底）

    return Response(
        content=content,
        status_code=upstream.status_code,
        headers=resp_headers,
        media_type=ctype or None,
    )


# ---------- 前端静态托管（2026-12-07 迁服务端）：一个端口给同事用 ----------
# 构建产物 ../frontend/dist 存在时托管；SPA 路由回退 index.html。
# /api /rag 路由优先匹配（FastAPI 按注册顺序），静态挂载兜底不抢接口。
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

_DIST = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "frontend", "dist")
if os.path.isdir(_DIST):
    app.mount("/assets", StaticFiles(directory=os.path.join(_DIST, "assets")), name="assets")
    if os.path.isdir(os.path.join(_DIST, "testsets")):
        app.mount("/testsets", StaticFiles(directory=os.path.join(_DIST, "testsets")), name="testsets")

    @app.get("/{full_path:path}")
    async def spa_fallback(full_path: str):
        # 接口路径不走 SPA 回退（上面已注册的路由优先命中，这里只兜底页面路由）
        if full_path.startswith(("api/", "rag/")):
            return JSONResponse({"code": 404, "error": "Not Found"}, status_code=404)
        fp = os.path.join(_DIST, full_path)
        if full_path and os.path.isfile(fp):
            return FileResponse(fp)
        # index.html 禁缓存（2026-12-07 修：部署新版后浏览器仍跑旧 bundle 致 bug 复现）
        return FileResponse(os.path.join(_DIST, "index.html"),
                            headers={"Cache-Control": "no-cache, no-store, must-revalidate",
                                     "Pragma": "no-cache", "Expires": "0"})
