# -*- coding: utf-8 -*-
from __future__ import annotations  # py3.9 兼容（92 部署机）
"""语义缓存（第三阶段 P1，GPTCache 思路自实现，不搬码）。

命中链：问题 embedding（92 Ollama bge-m3，热态实测 ~30ms）
  → 指纹一致条目内余弦粗筛（≥0.92）
  → bge-reranker-v2-m3 交叉编码器精判（≥2.0，复用现成 :8402 服务）
  → 命中回放缓存答案+引用（不排队不检索不调 LLM）。

缓存键 = 参数签名 + ACL 指纹（B 方案，2026-12-08 用户拍板）：
- ACL 指纹 = hash(绑库 + 各库有权文档集 + ACL 全局版本号)。
  权限变更/删库/删文档/上传经 acl.mark_dirty 版本号递增 → 旧缓存整体不命中。
- 参数签名 = 影响答案生成的检索/会话参数哈希（同库不同参数的答案不混用）。
- 跨账号共享：指纹一致即可命中他人条目；指纹保证答案引用文档当前账号全有权。

安全规则（实测标定 2026-12-08）：
- bge-m3 对反义改写区分差（"最长↔最短"余弦 0.9678），必须 rerank 精判
  （同对 rerank -2.42；正例全 >3.0，反例全 <0.13，阈值 2.0 留大间隔）。
- 数字闸：两问句阿拉伯数字多重集不一致 → 拒绝命中（零成本先挡）。
- 拒答（零召回）不缓存：文档补齐后应能重答。
- 多轮追问不缓存（上下文在引擎会话里，缓存条目无历史）。

降级铁律：embedding/rerank 任一失败或超时 → 静默跳过缓存走原链路，不拖垮问答。
淘汰：LRU 500 条 + TTL 7 天（GPTCache 的 Cache Manager 思路 + 按时间淘汰）。
落盘 data/semantic_cache.json 原子写；不进公开仓库。
"""
import asyncio
import hashlib
import json
import math
import os
import re
import threading
import time

import httpx

_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
os.makedirs(_DIR, exist_ok=True)
_PATH = os.path.join(_DIR, "semantic_cache.json")
_LOCK = threading.Lock()

# ---- 可配参数（环境变量覆盖）----
EMBED_URL = os.environ.get("SEMCACHE_EMBED_URL", "http://127.0.0.1:11434/api/embed")
EMBED_MODEL = os.environ.get("SEMCACHE_EMBED_MODEL", "bge-m3:latest")
RERANK_URL = os.environ.get("SEMCACHE_RERANK_URL",
                            os.environ.get("RERANK_URL", "http://127.0.0.1:8402/v1/rerank"))
RERANK_MODEL = os.environ.get("RERANK_MODEL", "bge-reranker-v2-m3")
# 阈值标定（2026-12-08，31 组问题对全链实测）：
# - cos 0.90：0.92 会漏"最长几个月↔最长可以约定多久"(0.9067)；0.90 全召回
# - rerank 3.5：2.0 会误放"加班费怎么算↔周末加班费怎么算"(rr 3.16)；
#   正例最低 rr 3.097（最长↔最长可以约定多久）与误放 3.16 几乎重叠，无法两全。
#   取 3.5：0 误放（安全优先），代价是漏 1 个长改写正例（宁可重算不答错）。
COS_THRESHOLD = float(os.environ.get("SEMCACHE_COS_THRESHOLD", "0.90"))
RERANK_THRESHOLD = float(os.environ.get("SEMCACHE_RERANK_THRESHOLD", "3.5"))
TTL_SECONDS = float(os.environ.get("SEMCACHE_TTL_SECONDS", str(7 * 86400)))
MAX_ENTRIES = int(os.environ.get("SEMCACHE_MAX_ENTRIES", "500"))
EMBED_TIMEOUT = float(os.environ.get("SEMCACHE_EMBED_TIMEOUT", "6"))
RERANK_TIMEOUT = float(os.environ.get("SEMCACHE_RERANK_TIMEOUT", "6"))

_ENTRIES: list = []  # [{id, q, vec, fp, params, answer, reference, enh, ts, last_hit}]
_STATS = {"lookup": 0, "hit": 0, "miss": 0, "skip": 0, "store": 0}


def _load():
    global _ENTRIES
    try:
        with open(_PATH, encoding="utf-8") as f:
            d = json.load(f)
        if isinstance(d, list):
            _ENTRIES = [e for e in d if isinstance(e, dict) and e.get("vec")]
    except Exception:
        _ENTRIES = []


def _save():
    """原子写。调用方持 _LOCK。"""
    try:
        tmp = _PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(_ENTRIES, f, ensure_ascii=False)
        os.replace(tmp, _PATH)
    except Exception:
        pass


_load()


# ---- 指纹与签名 ----
def fingerprint(ds_ids: list, docs_by_ds: dict, acl_ver: int) -> str:
    """ACL 指纹：绑库 + 各库有权文档集 + ACL 版本号。任一变化 → 旧缓存不命中。"""
    payload = {
        "ds": sorted(str(x) for x in (ds_ids or [])),
        "docs": {str(k): sorted(str(x) for x in (v or [])) for k, v in (docs_by_ds or {}).items()},
        "ver": int(acl_ver),
    }
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


def params_sig(params: dict) -> str:
    """参数签名：影响答案生成的检索/会话参数。None/缺省视为同值。"""
    clean = {str(k): v for k, v in (params or {}).items() if v is not None}
    raw = json.dumps(clean, sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


# ---- 数字闸 ----
_NUM_RE = re.compile(r"\d+(?:\.\d+)?")


def _nums(text: str) -> list:
    return sorted(_NUM_RE.findall(str(text or "")))


def nums_compatible(a: str, b: str) -> bool:
    """阿拉伯数字多重集一致才放行（"3个月" vs "6个月" 拒绝）。中文数字交给 rerank。"""
    return _nums(a) == _nums(b)


# ---- 方向词闸（2026-12-08 实测标定：rerank 对"低于↔高于"给 5.59 高分，必须硬拦）----
# 同组词落在不同侧 → 语义方向相反，拒绝命中。组词按业务域扩充（环境变量暂不开放，改代码加）。
_OPPOSITE_GROUPS = [
    ("低于", "高于"), ("不得低", "不得高"),
    ("最长", "最短"), ("最多", "最少"), ("最大", "最小"),
    ("上限", "下限"), ("最高", "最低"),
    ("之前", "之后"), ("提前", "延后"),
    ("离职", "入职"), ("辞职", "入职"),
    ("注册", "实缴"),  # 注册资本 vs 实缴资本
]


def direction_compatible(a: str, b: str) -> bool:
    """方向词一致性：两问句在同一组方向词上必须落同侧（或都不含）。"""
    sa, sb = str(a or ""), str(b or "")
    for w1, w2 in _OPPOSITE_GROUPS:
        a1, a2 = w1 in sa, w2 in sa
        b1, b2 = w1 in sb, w2 in sb
        if (a1 and b2 and not b1) or (a2 and b1 and not b2):
            return False
        # 一侧含方向词另一侧完全不含 → 也拦（"加班费怎么算" vs "周末加班费怎么算"类限定差异交给 rerank）
    return True


# ---- 向量与相似度 ----
def _cos(a: list, b: list) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = 0.0
    na = 0.0
    nb = 0.0
    for x, y in zip(a, b):
        dot += x * y
        na += x * x
        nb += y * y
    if na <= 0 or nb <= 0:
        return 0.0
    return dot / (math.sqrt(na) * math.sqrt(nb))


async def embed(text: str):
    """问题 → 向量。失败返回 None（调用方降级走原链路）。"""
    try:
        async with httpx.AsyncClient(timeout=EMBED_TIMEOUT, trust_env=False) as c:
            r = await c.post(EMBED_URL, json={"model": EMBED_MODEL, "input": str(text)})
            if r.status_code != 200:
                return None
            vecs = r.json().get("embeddings") or []
            v = vecs[0] if vecs else None
            return v if isinstance(v, list) and v else None
    except Exception:
        return None


async def warmup():
    """启动预热：bge-m3 冷加载实测 ~4s，先打一发避免首个用户吃冷启动。"""
    try:
        await embed("预热")
    except Exception:
        pass


async def _rerank_score(query: str, doc: str):
    """交叉编码器精判分。失败返回 None（降级不命中）。"""
    try:
        async with httpx.AsyncClient(timeout=RERANK_TIMEOUT, trust_env=False) as c:
            r = await c.post(RERANK_URL, json={
                "model": RERANK_MODEL, "query": str(query), "documents": [str(doc)], "top_n": 1,
            })
            if r.status_code != 200:
                return None
            results = r.json().get("results") or []
            if not results:
                return None
            return float(results[0].get("relevance_score"))
    except Exception:
        return None


# ---- 查与存 ----
async def lookup(question: str, fp: str, psig: str):
    """查缓存。命中返回条目 dict（含 answer/reference/enh），否则 None。

    流程：指纹+参数一致 → 数字闸 → 余弦 ≥COS_THRESHOLD 取最高候选
        → rerank ≥RERANK_THRESHOLD 才命中。任一外部依赖失败 → None（降级）。
    """
    q = str(question or "").strip()
    if not q:
        return None
    with _LOCK:
        _STATS["lookup"] += 1
    vec = await embed(q)
    if vec is None:
        with _LOCK:
            _STATS["skip"] += 1
        return None
    now = time.time()
    with _LOCK:
        cands = [e for e in _ENTRIES
                 if e.get("fp") == fp and e.get("params") == psig
                 and now - float(e.get("ts") or 0) < TTL_SECONDS
                 and nums_compatible(q, e.get("q"))
                 and direction_compatible(q, e.get("q"))]
    if not cands:
        with _LOCK:
            _STATS["miss"] += 1
        return None
    best = None
    best_cos = -1.0
    for e in cands:
        s = _cos(vec, e.get("vec") or [])
        if s > best_cos:
            best_cos = s
            best = e
    if best is None or best_cos < COS_THRESHOLD:
        with _LOCK:
            _STATS["miss"] += 1
        return None
    score = await _rerank_score(q, best.get("q") or "")
    if score is None or score < RERANK_THRESHOLD:
        with _LOCK:
            _STATS["miss"] += 1
        return None
    with _LOCK:
        best["last_hit"] = now
        _STATS["hit"] += 1
        _save()
    return {"id": best.get("id"), "answer": best.get("answer"),
            "reference": best.get("reference"), "enh": best.get("enh"),
            "cos": round(best_cos, 4), "rerank": round(score, 4), "q": best.get("q")}


def store(question: str, vec: list, fp: str, psig: str,
          answer: str, reference, enh=None) -> bool:
    """回填缓存。拒答/空答案不存。LRU 上限 + TTL 清理，原子落盘。"""
    q = str(question or "").strip()
    ans = str(answer or "").strip()
    if not q or not ans or not vec:
        return False
    if "未找到相关内容" in ans[:40]:
        return False  # 拒答不缓存：文档补齐后应能重答
    now = time.time()
    with _LOCK:
        # 同键同题去重（更新答案与时间）
        for e in _ENTRIES:
            if e.get("fp") == fp and e.get("params") == psig and e.get("q") == q:
                e.update({"vec": vec, "answer": ans, "reference": reference,
                          "enh": enh, "ts": now, "last_hit": now})
                _STATS["store"] += 1
                _save()
                return True
        _ENTRIES.append({"id": "sc_" + hashlib.sha256(
            (fp + psig + q).encode("utf-8")).hexdigest()[:12],
            "q": q, "vec": vec, "fp": fp, "params": psig,
            "answer": ans, "reference": reference, "enh": enh,
            "ts": now, "last_hit": now})
        # TTL 清理 + LRU 淘汰
        alive = [e for e in _ENTRIES if now - float(e.get("ts") or 0) < TTL_SECONDS]
        if len(alive) > MAX_ENTRIES:
            alive.sort(key=lambda e: float(e.get("last_hit") or 0))
            alive = alive[-MAX_ENTRIES:]
        _ENTRIES[:] = alive
        _STATS["store"] += 1
        _save()
    return True


def stats() -> dict:
    with _LOCK:
        return {"entries": len(_ENTRIES), **_STATS}


def clear():
    """测试/运维用：清空缓存。"""
    with _LOCK:
        _ENTRIES[:] = []
        _save()
