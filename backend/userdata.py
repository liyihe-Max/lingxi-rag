# -*- coding: utf-8 -*-
"""服务端用户数据存储（2026-12-07 迁服务端第一步）。

按账号落盘 JSON：问答消息 / 考卷 / 跑分结果 / 反馈错题。
量小（几十账号×几百条）用 JSON 文件足够，不引数据库依赖。
每账号一个文件 data/userdata/{uid}.json，写时原子替换防半写。
"""
from __future__ import annotations  # py3.9 兼容（92 部署机）
import json
import os
import threading

_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "userdata")
os.makedirs(_DIR, exist_ok=True)
_LOCK = threading.Lock()

_KINDS = ("messages", "testsets", "evals", "feedback")


def _path(uid: str) -> str:
    safe = "".join(c for c in str(uid) if c.isalnum() or c in "_-")
    return os.path.join(_DIR, f"{safe}.json")


def _load(uid: str) -> dict:
    p = _path(uid)
    if os.path.exists(p):
        try:
            with open(p, encoding="utf-8") as f:
                d = json.load(f)
                if isinstance(d, dict):
                    return d
        except Exception:
            pass
    return {}


def _save(uid: str, data: dict) -> None:
    p = _path(uid)
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, p)


def get(uid: str, kind: str):
    if kind not in _KINDS:
        raise ValueError("unknown kind")
    with _LOCK:
        return _load(uid).get(kind)


def put(uid: str, kind: str, value) -> None:
    if kind not in _KINDS:
        raise ValueError("unknown kind")
    with _LOCK:
        d = _load(uid)
        d[kind] = value
        _save(uid, d)


def get_all(uid: str) -> dict:
    with _LOCK:
        d = _load(uid)
        return {k: d.get(k) for k in _KINDS}
