# -*- coding: utf-8 -*-
"""local-rerank v3：GPU fp16 主路 + CPU int8 退路（2026-12-09 性能优化）。

接口与 v2 完全一致（/v1/rerank /v1/models /health），代理零改动。
- 主路：torch fp16 CUDA（复用 /nas1/envs/ft 环境），64 条实测 ~0.85s；
- 退路：GPU 不可用/显存不足/推理异常 → 自动降级 CPU int8 ONNX（v2 同款分桶），慢但稳；
- 不截断 token（max_length=512 保留），不改变排序语义，准确率红线不碰。
启动：/nas1/envs/ft/bin/python rerank_server_v3_gpu.py（PORT=8402）
"""
import os
import threading
import time
import uuid
from typing import Any, List, Optional

import numpy as np
import uvicorn
from fastapi import FastAPI
from pydantic import BaseModel

MODEL_DIR = os.environ.get("RERANK_MODEL_DIR", "/nas1/local-rerank/model")
ONNX_INT8 = os.environ.get("RERANK_ONNX_INT8", "/nas1/local-rerank/onnx/model_int8.onnx")
MODEL_NAME = os.environ.get("RERANK_MODEL_NAME", "bge-reranker-v2-m3")
MAX_LEN = int(os.environ.get("RERANK_MAX_LEN", "512"))
THREADS = int(os.environ.get("RERANK_THREADS", "14"))
BUCKETS = (128, 256, 512)
GPU_BATCH = int(os.environ.get("RERANK_GPU_BATCH", "32"))

app = FastAPI(title="local-rerank", version="3.0.0")
_lock = threading.Lock()
_state = {"mode": None, "torch": None, "tok": None, "model": None,
          "sess": None, "otok": None, "inames": None, "gpu_err": None}


def _try_gpu():
    import torch
    from transformers import AutoTokenizer, AutoModelForSequenceClassification
    if not torch.cuda.is_available():
        raise RuntimeError("cuda not available")
    free, total = torch.cuda.mem_get_info()
    need = 2 * 1024 ** 3  # fp16 权重~1.1G + 激活余量
    if free < need:
        raise RuntimeError(f"vram free {free // 1048576}MB < {need // 1048576}MB")
    tok = AutoTokenizer.from_pretrained(MODEL_DIR)
    m = AutoModelForSequenceClassification.from_pretrained(
        MODEL_DIR, dtype=torch.float16).cuda().eval()
    with torch.no_grad():
        enc = tok(["warmup"], ["warmup"], padding="max_length",
                  truncation=True, max_length=MAX_LEN, return_tensors="pt").to("cuda")
        m(**enc)
    return torch, tok, m


def _try_cpu():
    import onnxruntime as ort
    from transformers import AutoTokenizer
    so = ort.SessionOptions()
    so.intra_op_num_threads = THREADS
    so.inter_op_num_threads = 1
    sess = ort.InferenceSession(ONNX_INT8, so, providers=["CPUExecutionProvider"])
    tok = AutoTokenizer.from_pretrained(MODEL_DIR)
    for b in BUCKETS:
        enc = tok(["warmup"], ["warmup"], padding="max_length",
                  truncation=True, max_length=b, return_tensors="np")
        sess.run(None, _cpu_feed(sess, enc))
    return sess, tok, [i.name for i in sess.get_inputs()]


def _cpu_feed(sess, enc):
    names = [i.name for i in sess.get_inputs()]
    feed = {}
    for k in names:
        if k in enc:
            feed[k] = enc[k].astype(np.int64)
        elif k == "token_type_ids":
            feed[k] = np.zeros_like(enc["input_ids"], dtype=np.int64)
    return feed


def get_engine():
    with _lock:
        if _state["mode"]:
            return
        t0 = time.time()
        try:
            torch, tok, m = _try_gpu()
            _state.update(mode="gpu-fp16", torch=torch, tok=tok, model=m)
            print("engine ready GPU fp16 in %.1fs" % (time.time() - t0), flush=True)
        except Exception as ex:
            _state["gpu_err"] = str(ex)
            print("GPU unavailable (%s), fallback CPU int8" % ex, flush=True)
            sess, tok, inames = _try_cpu()
            _state.update(mode="cpu-int8", sess=sess, otok=tok, inames=inames)
            print("engine ready CPU int8 in %.1fs" % (time.time() - t0), flush=True)


def _score_gpu(docs, query):
    torch, tok, m = _state["torch"], _state["tok"], _state["model"]
    scores = np.zeros(len(docs), dtype=np.float32)
    with torch.no_grad():
        for s in range(0, len(docs), GPU_BATCH):
            batch = docs[s:s + GPU_BATCH]
            enc = tok([query] * len(batch), batch, padding=True,
                      truncation=True, max_length=MAX_LEN, return_tensors="pt").to("cuda")
            out = m(**enc).logits.reshape(-1).float().cpu().numpy()
            scores[s:s + len(batch)] = out
    return scores


def _score_cpu(docs, query):
    sess, tok = _state["sess"], _state["otok"]
    scores = np.zeros(len(docs), dtype=np.float32)
    lens = [len(tok(x)["input_ids"]) for x in docs]
    buckets = {b: [] for b in BUCKETS}
    for i, L in enumerate(lens):
        b = 128 if L <= 110 else (256 if L <= 240 else 512)
        buckets[b].append(i)
    for b, idxs in buckets.items():
        if not idxs:
            continue
        enc = tok([query] * len(idxs), [docs[i] for i in idxs],
                  padding="max_length", truncation=True, max_length=b, return_tensors="np")
        out = sess.run(None, _cpu_feed(sess, enc))[0].flatten()
        scores[idxs] = out
    return scores, {b: len(v) for b, v in buckets.items() if v}


class RerankRequest(BaseModel):
    model: Optional[str] = None
    query: str
    documents: List[Any]
    top_n: Optional[int] = None
    return_documents: Optional[bool] = False
    return_len: Optional[bool] = False


def _doc_text(d):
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
    return {"ok": True, "model": MODEL_NAME, "device": _state["mode"],
            "loaded": bool(_state["mode"]), "gpu_err": _state["gpu_err"]}


@app.get("/v1/models")
def list_models():
    return {"object": "list", "data": [{
        "id": MODEL_NAME, "object": "model",
        "model_type": "rerank", "model_name": MODEL_NAME}]}


@app.post("/v1/rerank")
def rerank(req: RerankRequest):
    t0 = time.time()
    docs = [_doc_text(d) for d in req.documents]
    if not docs:
        return {"id": uuid.uuid4().hex, "results": []}
    get_engine()
    n = len(docs)
    buckets = {}
    try:
        if _state["mode"] == "gpu-fp16":
            scores = _score_gpu(docs, req.query)
        else:
            scores, buckets = _score_cpu(docs, req.query)
    except Exception as ex:
        # GPU 推理中途失败（显存被挤等）→ 降级 CPU 重试一次
        print("GPU infer failed (%s), fallback CPU int8" % ex, flush=True)
        with _lock:
            if _state["mode"] == "gpu-fp16":
                try:
                    sess, tok, inames = _try_cpu()
                    _state.update(mode="cpu-int8", sess=sess, otok=tok, inames=inames,
                                  gpu_err=str(ex), model=None)
                except Exception as ex2:
                    return {"id": uuid.uuid4().hex, "results": [],
                            "error": f"rerank 双路均失败: {ex2}"}
        scores, buckets = _score_cpu(docs, req.query)
    order = np.argsort(-scores)
    results = [
        {"index": int(i), "relevance_score": float(scores[i]),
         "document": {"text": docs[i]} if req.return_documents else None}
        for i in order
    ]
    if req.top_n and req.top_n > 0:
        results = results[: req.top_n]
    elapsed = time.time() - t0
    print("[OBS] %s n=%d mode=%s buckets=%s elapsed=%.2fs" % (
        time.strftime("%H:%M:%S"), n, _state["mode"], buckets, elapsed), flush=True)
    return {"id": uuid.uuid4().hex, "results": results,
            "meta": {"elapsed_ms": int(elapsed * 1000), "n": n, "device": _state["mode"]}}


if __name__ == "__main__":
    get_engine()
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8402")))
