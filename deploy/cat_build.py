"""5 品类知识库建库：本地 embedding + 本地 rerank + 云端生成。

配置与已验证基线一致：general parser / 128 切片 / 0 重叠 / top20 / 阈值0
文档来源：/nas1/ragflow-baseline/cat_pdfs/<品类名>/

在 92 后台运行：python3 cat_build.py
"""
import json, os, uuid, time, urllib.request, urllib.error

BASE = "http://127.0.0.1:18080"
ROOT = "/nas1/ragflow-baseline"
KEY = json.load(open(ROOT + "/state.json"))["api_key"]
SRC = ROOT + "/cat_pdfs"

LOCAL_EMB = "bge-m3:latest@localollama@Ollama"
LOCAL_RERANK = "bge-reranker-v2-m3@localrerank@Xinference"
CLOUD_LLM = "deepseek-ai/DeepSeek-V3.1@sf-baseline@SILICONFLOW"

# 品类 -> 库名（英文库名避免编码问题，UI 侧用中文映射）
CATS = {
    "产品技术": "cat-product-tech",
    "企业规章制度": "cat-company-rules",
    "客服FAQ问答库": "cat-service-faq",
    "法律法规": "cat-laws",
    "经营分析数据库": "cat-financial-report",
}
STATE_F = ROOT + "/cat_state.json"


def api(method, path, body=None, timeout=300):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", "Bearer " + KEY)
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            try:
                bo = json.loads(e.read().decode())
            except Exception:
                bo = {"code": e.code}
            if e.code in (429, 500, 502, 503) and attempt < 2:
                time.sleep(5 * (attempt + 1)); continue
            return e.code, bo
        except Exception as ex:
            if attempt < 2:
                time.sleep(5 * (attempt + 1)); continue
            return -1, {"message": str(ex)}


def upload(ds, fp):
    boundary = uuid.uuid4().hex
    fname = os.path.basename(fp)
    ext = fname.rsplit(".", 1)[-1].lower()
    ctype = "application/pdf" if ext == "pdf" else ("text/html" if ext in ("html", "htm") else "application/octet-stream")
    content = open(fp, "rb").read()
    parts = [("--" + boundary).encode(),
             ('Content-Disposition: form-data; name="file"; filename="' + fname + '"').encode("utf-8"),
             ("Content-Type: " + ctype).encode(), b"", content,
             ("--" + boundary + "--").encode()]
    data = b"\r\n".join(parts)
    req = urllib.request.Request(BASE + "/api/v1/datasets/" + ds + "/documents", data=data, method="POST")
    req.add_header("Content-Type", "multipart/form-data; boundary=" + boundary)
    req.add_header("Authorization", "Bearer " + KEY)
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode())
        except Exception:
            return e.code, {}


def list_docs(ds):
    docs = []
    for pg in (1, 2):
        st, bo = api("GET", "/api/v1/datasets/" + ds + "/documents?page=" + str(pg) + "&page_size=100")
        docs += (bo.get("data") or {}).get("docs") or []
    return docs


state = {}
if os.path.exists(STATE_F):
    raw = json.load(open(STATE_F, encoding="utf-8"))
    # 只保留结构完整的条目，丢弃历史失败残留
    state = {k: v for k, v in raw.items()
             if isinstance(v, dict) and v.get("dataset_id")}

# ---------- 建库 + 上传 ----------
st, bo = api("GET", "/api/v1/datasets?page=1&page_size=100")
existing_ds = {d["name"]: d["id"] for d in (bo.get("data") or [])}

for cat, dsname in CATS.items():
    ds = state.get(cat, {}).get("dataset_id") or existing_ds.get(dsname)
    if not ds:
        st, bo = api("POST", "/api/v1/datasets", {
            "name": dsname,
            "parse_type": 1,
            "parser_id": "general",
            "embedding_model": LOCAL_EMB,
            "language": "Chinese",
            "parser_config": {
                "GeneralChunker:SixApplesFall": {"chunk_token_size": 128, "overlapped_percent": 0}
            },
        })
        ds = (bo.get("data") or {}).get("id")
    if not ds:
        print("建库失败", cat, str(bo)[:250], flush=True); continue
    print("==", cat, "->", dsname, ds, flush=True)

    folder = os.path.join(SRC, cat)
    files = sorted(f for f in os.listdir(folder) if os.path.isfile(os.path.join(folder, f)))
    have = {d["name"] for d in list_docs(ds)}
    for f in files:
        if f in have:
            print("   已存在:", f, flush=True); continue
        st, bo = upload(ds, os.path.join(folder, f))
        print("   上传:", f, st, bo.get("code"), flush=True)

    docs = list_docs(ds)
    need = [d["id"] for d in docs if d.get("ingestion_status") != "COMPLETED"]
    if need:
        api("POST", "/api/v1/datasets/" + ds + "/chunks", {"document_ids": need}, timeout=300)
    print("   触发解析:", len(need), "/", len(docs), flush=True)

    state[cat] = {"dataset_id": ds, "dataset_name": dsname, "n_docs": len(docs)}
    json.dump(state, open(STATE_F, "w", encoding="utf-8"), ensure_ascii=False, indent=2)

# ---------- 等全部解析完成 ----------
t0 = time.time()
retried = set()
for i in range(720):  # 最多 3 小时
    all_done, summary = True, []
    for cat, info in state.items():
        ds = info["dataset_id"]
        docs = list_docs(ds)
        done = sum(1 for d in docs if d.get("ingestion_status") == "COMPLETED")
        failed = [d["id"] for d in docs if d.get("ingestion_status") in ("FAILED", "FAIL") and d["id"] not in retried]
        if failed:
            retried.update(failed)
            api("POST", "/api/v1/datasets/" + ds + "/chunks", {"document_ids": failed}, timeout=300)
            print("重试", cat, len(failed), flush=True)
        summary.append("%s %d/%d" % (cat, done, len(docs)))
        if done < len(docs) or len(docs) == 0:
            all_done = False
        info["n_done"] = done
        info["chunk_count"] = sum(d.get("chunk_count") or 0 for d in docs)
    if i % 4 == 0 or all_done:
        print("解析进度 [%.1f分] %s" % ((time.time() - t0) / 60, " | ".join(summary)), flush=True)
    if all_done:
        print("全部解析完成，耗时 %.1f 分" % ((time.time() - t0) / 60), flush=True)
        break
    time.sleep(15)

# ---------- 每品类建问答会话 ----------
st, bo = api("GET", "/api/v1/chats?page=1&page_size=100")
chats = {c["name"]: c["id"] for c in ((bo.get("data") or {}).get("chats") or [])}
for cat, info in state.items():
    cname = info["dataset_name"] + "-chat"
    cid = chats.get(cname)
    if not cid:
        st, bo = api("POST", "/api/v1/chats", {
            "name": cname, "dataset_ids": [info["dataset_id"]],
            "llm_id": CLOUD_LLM, "rerank_id": LOCAL_RERANK,
        })
        cid = (bo.get("data") or {}).get("id")
    if cid:
        api("PUT", "/api/v1/chats/" + cid, {"top_n": 20, "similarity_threshold": 0.0})
        info["chat_id"] = cid
        info["chat_name"] = cname
        print("会话", cat, cid, flush=True)

state["_config"] = {"embedding": LOCAL_EMB, "rerank": LOCAL_RERANK, "llm": CLOUD_LLM,
                    "chunk": 128, "overlap": 0, "top_n": 20, "threshold": 0}
json.dump(state, open(STATE_F, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
print("DONE", json.dumps(state, ensure_ascii=False)[:600], flush=True)