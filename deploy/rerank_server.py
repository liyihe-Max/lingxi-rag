"""本地 rerank 服务：bge-reranker-v2-m3，兼容 Xinference /v1/rerank 协议。

用途：让 RAGFlow 用本地 rerank 替代云端 SiliconFlow rerank，实现零出网检索。
协议依据：ragflow/internal/entity/models/xinference.go:262 请求体
    {"model": ..., "query": ..., "documents": [...], "top_n": N}
返回：{"id":..., "results":[{"index":i, "relevance_score":s, "document":...}]}

运行：python3 rerank_server.py  (默认 0.0.0.0:8402)
"""
import os
import time
import uuid
import threading

import torch
from fastapi import FastAPI
from pydantic import BaseModel
from typing import List, Optional, Any
from sentence_transformers import CrossEncoder
import uvicorn

MODEL_PATH = os.environ.get(
    "RERANK_MODEL_PATH",
    "/root/.cache/huggingface/hub/models--BAAI--bge-reranker-v2-m3/snapshots/953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e",
)
MODEL_NAME = os.environ.get("RERANK_MODEL_NAME", "bge-reranker-v2-m3")
DEVICE = os.environ.get("RERANK_DEVICE", "cpu")
MAX_LEN = int(os.environ.get("RERANK_MAX_LEN", "512"))
BATCH = int(os.environ.get("RERANK_BATCH", "16"))

app = FastAPI(title="local-rerank", version="0.1.0")
_model = None
_lock = threading.Lock()


def get_model():
    global _model
    if _model is None:
        with _lock:
            if _model is None:
                t0 = time.time()
                print("loading model from", MODEL_PATH, "device=", DEVICE, flush=True)
                _model = CrossEncoder(
                    MODEL_PATH, max_length=MAX_LEN, device=DEVICE
                )
                print("model loaded in %.1fs" % (time.time() - t0), flush=True)
    return _model


class RerankRequest(BaseModel):
    model: Optional[str] = None
    query: str
    documents: List[Any]
    top_n: Optional[int] = None
    return_documents: Optional[bool] = False
    return_len: Optional[bool] = False


def _doc_text(d):
    """documents 可能是字符串数组，也可能是 {"text": ...} 对象数组。"""
    if isinstance(d, str):
        return d
    if isinstance(d, dict):
        for k in ("text", "content", "document"):
            v = d.get(k)
            if isinstance(v, str):
                return v
        return str(d)
    return str(d)


@app.get("/health")
def health():
    return {"ok": True, "model": MODEL_NAME, "device": DEVICE, "loaded": _model is not None}


@app.get("/v1/models")
def list_models():
    """Xinference 风格的模型列表，便于 RAGFlow 侧探测。"""
    return {
        "object": "list",
        "data": [
            {
                "id": MODEL_NAME,
                "object": "model",
                "model_type": "rerank",
                "model_name": MODEL_NAME,
            }
        ],
    }


@app.post("/v1/rerank")
def rerank(req: RerankRequest):
    t0 = time.time()
    docs = [_doc_text(d) for d in req.documents]
    if not docs:
        return {"id": uuid.uuid4().hex, "results": []}
    m = get_model()
    pairs = [[req.query, d] for d in docs]
    scores = m.predict(pairs, batch_size=BATCH, show_progress_bar=False)
    scored = sorted(
        (
            {
                "index": i,
                "relevance_score": float(s),
                "document": {"text": docs[i]} if req.return_documents else None,
            }
            for i, s in enumerate(scores)
        ),
        key=lambda x: x["relevance_score"],
        reverse=True,
    )
    if req.top_n and req.top_n > 0:
        scored = scored[: req.top_n]
    return {
        "id": uuid.uuid4().hex,
        "results": scored,
        "meta": {"elapsed_ms": int((time.time() - t0) * 1000), "n": len(docs)},
    }


if __name__ == "__main__":
    get_model()  # 启动即加载，避免首个请求超时
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8402")))