# -*- coding: utf-8 -*-
from __future__ import annotations  # py3.9 兼容（92 部署机）
"""P2 调用追踪/成本记账（Langfuse 思路轻量自实现，不搬码）。

- 每次 LLM 调用落一条 JSONL：时间/用途/模型/输入输出token/耗时/账号/成败/estimated。
- token 来源两档：百炼 API 真实 usage（可对账）；引擎生成拿不到 usage → 字符估算（标 estimated）。
- 成本 = 用量 × pricing.json 单价（原价 × 折扣系数）。折扣手动维护（百炼无查询接口，实测）。
- 异步落盘不拖慢业务；聚合接口按日/模型/用途汇总。
"""
import json
import os
import threading
import time
from collections import defaultdict

_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
os.makedirs(_DIR, exist_ok=True)
_LOG = os.path.join(_DIR, "llm_calls.jsonl")
_PRICING = os.path.join(_DIR, "pricing.json")
_LOCK = threading.Lock()

# 估算系数：中文约 0.6 token/字（DeepSeek/Qwen  tokenizer 经验值，可配）
CHARS_PER_TOKEN = float(os.environ.get("LLMLOG_CHARS_PER_TOKEN", "0.6"))

# 默认价格表（¥/百万 token）。折扣系数手动维护：百炼限时8折=0.8，结束改回1.0。
# 百炼为 Token Plan 订阅（sk-sp-），边际成本按 Credits 摊薄，此价仅作参考口径。
_DEFAULT_PRICING = {
    "currency": "CNY",
    "unit": "per_million_tokens",
    "note": "折扣系数手动维护（百炼无实时折扣查询接口，实测 models API 404/401）。百炼限时8折=0.8。",
    "models": {
        "deepseek-ai/DeepSeek-V3.1": {
            "label": "DeepSeek-V3.1（硅基流动·回答/改写/判分/出题）",
            "input": 4.0, "output": 12.0, "cached_input": 0.4,
            "discount": 1.0, "billing": "pay_as_you_go",
        },
        "qwen3.7-plus": {
            "label": "百炼 qwen3.7-plus（出题复核/OCR·订阅套餐）",
            "input": 2.0, "output": 8.0, "cached_input": 0.4,
            "discount": 0.8, "billing": "token_plan",
        },
        "qwen3-8b-nothink": {
            "label": "内网 qwen3-8b-nothink（92 Ollama·本地回答）",
            "input": 0.0, "output": 0.0, "cached_input": 0.0,
            "discount": 1.0, "billing": "local_free",
        },
    },
    # 当日估算花费告警阈值（¥）；百炼余额无接口 → 用当日花费超阈值提醒
    "daily_alert_cny": float(os.environ.get("LLMLOG_DAILY_ALERT", "20")),
}


def _load_pricing() -> dict:
    if os.path.exists(_PRICING):
        try:
            with open(_PRICING, encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict) and d.get("models"):
                return d
        except Exception:
            pass
    return json.loads(json.dumps(_DEFAULT_PRICING))


def _save_pricing(d: dict):
    tmp = _PRICING + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, indent=2)
    os.replace(tmp, _PRICING)


_PRICING_CACHE = _load_pricing()
if not os.path.exists(_PRICING):
    _save_pricing(_PRICING_CACHE)


def get_pricing() -> dict:
    with _LOCK:
        return json.loads(json.dumps(_PRICING_CACHE))


def set_pricing(patch: dict) -> dict:
    """可编辑：models 单价/折扣、daily_alert_cny。合并保存。"""
    global _PRICING_CACHE
    with _LOCK:
        d = _PRICING_CACHE
        if isinstance(patch.get("models"), dict):
            for mid, mv in patch["models"].items():
                cur = d["models"].setdefault(mid, {"input": 0, "output": 0, "discount": 1.0})
                for k in ("input", "output", "cached_input", "discount", "label", "billing"):
                    if k in mv:
                        cur[k] = mv[k]
        if patch.get("daily_alert_cny") is not None:
            d["daily_alert_cny"] = float(patch["daily_alert_cny"])
        _save_pricing(d)
        return json.loads(json.dumps(d))


def estimate_tokens(text: str) -> int:
    """字符估算 token（引擎拿不到 usage 时用）。"""
    n = len(str(text or ""))
    return max(1, int(n * CHARS_PER_TOKEN)) if n else 0


def _match_model(model: str) -> str:
    """模型 id 归一到价格表 key（去掉 @provider 后缀、大小写/前缀容错）。"""
    m = str(model or "").split("@")[0].strip()
    with _LOCK:
        keys = list(_PRICING_CACHE["models"].keys())
    if m in keys:
        return m
    low = m.lower()
    for k in keys:
        if k.lower() == low or low.endswith(k.lower()) or k.lower().endswith(low):
            return k
    # 百炼族兜底
    if "qwen" in low:
        return "qwen3.7-plus" if "qwen3.7-plus" in keys else (keys[0] if keys else m)
    if "deepseek" in low:
        return "deepseek-ai/DeepSeek-V3.1" if "deepseek-ai/DeepSeek-V3.1" in keys else (keys[0] if keys else m)
    return m


def cost_of(model: str, tin: int, tout: int) -> float:
    key = _match_model(model)
    with _LOCK:
        p = _PRICING_CACHE["models"].get(key) or {}
        disc = float(p.get("discount", 1.0))
        pi, po = float(p.get("input", 0)), float(p.get("output", 0))
    return round((tin * pi + tout * po) / 1_000_000 * disc, 6)


# 评测类用途（2026-12-09 用户拍板角色口径）：出题/复核/判分/OCR 属质量评测活动，
# 管理员视角的成本账不含这些；跑分问答由前端带 eval 标记归入此类。
_EVAL_PURPOSES = {"gen", "grade", "review_blind", "review_judge", "ocr"}


def is_eval_purpose(purpose: str) -> bool:
    return str(purpose or "") in _EVAL_PURPOSES


def record(purpose: str, model: str, tin: int, tout: int, ms: int,
           uid: str = "", ok: bool = True, estimated: bool = False,
           eval_call: bool | None = None, extra: dict | None = None):
    """异步落一条调用记录。失败静默（记账不该拖垮业务）。
    eval_call：None=按用途自动判定；跑分问答显式传 True。"""
    try:
        ev = is_eval_purpose(purpose) if eval_call is None else bool(eval_call)
        rec = {
            "ts": time.time(), "purpose": purpose, "model": str(model or ""),
            "tin": int(tin), "tout": int(tout), "ms": int(ms),
            "uid": uid, "ok": bool(ok), "estimated": bool(estimated),
            "eval": ev,
            "cost": cost_of(model, tin, tout),
        }
        if extra:
            rec.update(extra)
        line = json.dumps(rec, ensure_ascii=False)
        with _LOCK:
            with open(_LOG, "a", encoding="utf-8") as f:
                f.write(line + "\n")
    except Exception:
        pass


def record_estimated(purpose: str, model: str, prompt: str, answer: str, ms: int,
                     uid: str = "", ok: bool = True, eval_call: bool | None = None,
                     extra: dict | None = None):
    record(purpose, model, estimate_tokens(prompt), estimate_tokens(answer), ms,
           uid=uid, ok=ok, estimated=True, eval_call=eval_call, extra=extra)


def _read_all() -> list:
    out = []
    if not os.path.exists(_LOG):
        return out
    try:
        with open(_LOG, encoding="utf-8") as f:
            for ln in f:
                ln = ln.strip()
                if not ln:
                    continue
                try:
                    out.append(json.loads(ln))
                except Exception:
                    continue
    except Exception:
        pass
    return out


def stats(days: int = 30, include_eval: bool = True) -> dict:
    """聚合：概览 + 按日 + 按模型 + 按用途 + 明细（最近200条）。
    include_eval=False：管理员视角，剔除评测类调用（历史无 eval 字段按用途反推）。"""
    recs = _read_all()
    now = time.time()
    cutoff = now - days * 86400
    recs = [r for r in recs if r.get("ts", 0) >= cutoff]
    if not include_eval:
        recs = [r for r in recs
                if not (r.get("eval") if "eval" in r else is_eval_purpose(r.get("purpose")))]
    today = time.strftime("%Y-%m-%d", time.localtime(now))

    def _day(r):
        return time.strftime("%Y-%m-%d", time.localtime(r.get("ts", 0)))

    by_day = defaultdict(lambda: {"calls": 0, "tin": 0, "tout": 0, "cost": 0.0, "ms": []})
    by_model = defaultdict(lambda: {"calls": 0, "tin": 0, "tout": 0, "cost": 0.0})
    by_purpose = defaultdict(lambda: {"calls": 0, "tin": 0, "tout": 0, "cost": 0.0})
    tot = {"calls": 0, "tin": 0, "tout": 0, "cost": 0.0, "estimated_calls": 0, "ms": []}
    today_cost = 0.0
    for r in recs:
        c = float(r.get("cost", 0)); ti = int(r.get("tin", 0)); to = int(r.get("tout", 0))
        ms = int(r.get("ms", 0))
        d = _day(r)
        for bucket, key in ((by_day, d), (by_model, r.get("model", "?")), (by_purpose, r.get("purpose", "?"))):
            b = bucket[key]
            b["calls"] += 1; b["tin"] += ti; b["tout"] += to; b["cost"] = round(b["cost"] + c, 6)
        by_day[d]["ms"].append(ms)
        tot["calls"] += 1; tot["tin"] += ti; tot["tout"] += to
        tot["cost"] = round(tot["cost"] + c, 6); tot["ms"].append(ms)
        if r.get("estimated"):
            tot["estimated_calls"] += 1
        if d == today:
            today_cost = round(today_cost + c, 6)

    def _p90(arr):
        if not arr:
            return 0
        s = sorted(arr)
        return s[min(len(s) - 1, int(len(s) * 0.9))]

    daily = [{"day": k, **{kk: vv for kk, vv in v.items() if kk != "ms"}, "p90_ms": _p90(v["ms"])}
             for k, v in sorted(by_day.items())]
    alert_thr = float(_PRICING_CACHE.get("daily_alert_cny", 20))
    return {
        "overview": {
            "calls": tot["calls"], "tin": tot["tin"], "tout": tot["tout"],
            "cost": tot["cost"], "estimated_calls": tot["estimated_calls"],
            "p90_ms": _p90(tot["ms"]), "today_cost": today_cost,
            "daily_alert_cny": alert_thr, "alert": today_cost >= alert_thr,
        },
        "daily": daily,
        "by_model": [{"model": k, **v} for k, v in sorted(by_model.items(), key=lambda x: -x[1]["cost"])],
        "by_purpose": [{"purpose": k, **v} for k, v in sorted(by_purpose.items(), key=lambda x: -x[1]["cost"])],
        "recent": sorted(recs, key=lambda r: -r.get("ts", 0))[:200],
        "pricing": get_pricing(),
    }
