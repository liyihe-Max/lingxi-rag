# -*- coding: utf-8 -*-
"""文档级 ACL（2026-12-07 用户拍板，参考 Onyx 检索层过滤铁律）。

模型：
- 组 groups: {id, name, members:[uid]}
- 文档 ACL doc_acl: {ds_id: {doc_id: {mode: inherit|restricted, users:[uid], groups:[gid]}}}
  未登记的文档 = inherit（继承库权限，现状不变）
- 账号属组：users.json 的 u["groups"] = [gid]

缓存：{uid: {ds_id: {"docs": [...], "dirty": bool, "ts": float}}}
- 权限真相变更出口调 mark_dirty()；读时脏则重算；TTL 300s 兜底
- 有权文档集 = 库内全部文档中「inherit 或 ACL 含该用户/其组」者
- 过滤名单选短者：有权数 <= 无权数 塞 document_ids(有权)；否则塞 exclude(无权)
  （引擎 retrieval 不支持 exclude 时退化为有权名单，见 app.py 处理）
"""
from __future__ import annotations

import json
import os
import threading
import time
import uuid

_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
os.makedirs(_DIR, exist_ok=True)
_PATH = os.path.join(_DIR, "acl.json")
_LOCK = threading.Lock()
_TTL = 300.0

_DB = {"groups": [], "doc_acl": {}, "doc_paths": {}, "dir_acl": {}}
_CACHE: dict = {}  # uid -> ds_id -> {docs, dirty, ts}

# 全局版本号（第三阶段 P1 语义缓存）：任何权限真相/库内容变更出口都经
# mark_dirty/_dirty_all，这里顺带递增。缓存指纹带版本号 → 变更后旧缓存整体不命中。
_VERSION = 0


def version() -> int:
    return _VERSION


def _bump():
    global _VERSION
    _VERSION += 1


def _load():
    global _DB
    if os.path.exists(_PATH):
        try:
            with open(_PATH, encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict):
                _DB = {"groups": d.get("groups") or [], "doc_acl": d.get("doc_acl") or {},
                       "doc_paths": d.get("doc_paths") or {}, "dir_acl": d.get("dir_acl") or {}}
        except Exception:
            pass


def _save():
    tmp = _PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(_DB, f, ensure_ascii=False, indent=1)
    os.replace(tmp, _PATH)


_load()


# ---------- 组 ----------
def list_groups() -> list:
    with _LOCK:
        return [dict(g) for g in _DB["groups"]]


def create_group(name: str, members: list) -> dict:
    with _LOCK:
        g = {"id": "g_" + uuid.uuid4().hex[:8], "name": str(name).strip()[:40],
             "members": [str(x) for x in (members or [])]}
        _DB["groups"].append(g)
        _save()
        _dirty_all()
        return dict(g)


def update_group(gid: str, *, name=None, members=None) -> dict | None:
    with _LOCK:
        g = next((x for x in _DB["groups"] if x["id"] == gid), None)
        if not g:
            return None
        if name is not None:
            g["name"] = str(name).strip()[:40]
        if members is not None:
            g["members"] = [str(x) for x in members]
        _save()
        _dirty_all()
        return dict(g)


def delete_group(gid: str) -> bool:
    with _LOCK:
        n = len(_DB["groups"])
        _DB["groups"] = [x for x in _DB["groups"] if x["id"] != gid]
        if len(_DB["groups"]) == n:
            return False
        for ds in _DB["doc_acl"].values():
            for a in ds.values():
                a["groups"] = [x for x in (a.get("groups") or []) if x != gid]
        _save()
        _dirty_all()
        return True


def user_groups(uid: str, users_db: list) -> list:
    u = next((x for x in users_db if x.get("id") == uid), None)
    return list(u.get("groups") or []) if u else []


# ---------- 文档 ACL ----------
def get_doc_acl(ds_id: str, doc_id: str) -> dict:
    with _LOCK:
        a = (_DB["doc_acl"].get(ds_id) or {}).get(doc_id)
        return dict(a) if a else {"mode": "inherit", "users": [], "groups": []}


def set_doc_acl(ds_id: str, doc_id: str, mode: str, users: list, groups: list) -> dict:
    with _LOCK:
        ds = _DB["doc_acl"].setdefault(ds_id, {})
        if mode == "inherit":
            ds.pop(doc_id, None)
            if not ds:
                _DB["doc_acl"].pop(ds_id, None)
            a = {"mode": "inherit", "users": [], "groups": []}
        else:
            a = {"mode": "restricted", "users": [str(x) for x in (users or [])],
                 "groups": [str(x) for x in (groups or [])]}
            ds[doc_id] = a
        _save()
        _dirty_all()
        return dict(a)


def ds_has_restriction(ds_id: str) -> bool:
    with _LOCK:
        return bool(_DB["doc_acl"].get(ds_id)) or bool(_DB["dir_acl"].get(ds_id))


def any_restriction(ds_ids: list) -> bool:
    with _LOCK:
        return any(_DB["doc_acl"].get(str(d)) or _DB["dir_acl"].get(str(d)) for d in (ds_ids or []))


def remove_ds(ds_id: str) -> None:
    """删库后清该库全部 ACL/路径/目录权限（2026-12-07）。"""
    with _LOCK:
        _DB["doc_acl"].pop(ds_id, None)
        _DB.get("doc_paths", {}).pop(ds_id, None)
        _DB.get("dir_acl", {}).pop(ds_id, None)
        _save()
    mark_dirty(ds_id=ds_id)


def remove_doc(ds_id: str, doc_id: str):
    with _LOCK:
        ds = _DB["doc_acl"].get(ds_id)
        if ds and doc_id in ds:
            ds.pop(doc_id)
            if not ds:
                _DB["doc_acl"].pop(ds_id, None)
            _save()
            _dirty_all()


# ---------- 缓存与有权集 ----------
def _dirty_all():
    _bump()
    for uid in _CACHE:
        for ds in _CACHE[uid]:
            _CACHE[uid][ds]["dirty"] = True


def mark_dirty(uid: str | None = None, ds_id: str | None = None):
    """权限真相变更出口调用。uid=None 全账号；ds_id=None 全库。"""
    with _LOCK:
        _bump()
        for u in _CACHE:
            if uid and u != uid:
                continue
            for ds in _CACHE[u]:
                if ds_id and ds != ds_id:
                    continue
                _CACHE[u][ds]["dirty"] = True


def _hit(a: dict, uid: str, gids: set) -> bool:
    return uid in (a.get("users") or []) or bool(gids & set(a.get("groups") or []))


def _effective_acl(ds_id: str, doc_id: str) -> dict | None:
    """继承链（2026-12-07 目录级）：文档自身 → 所在目录逐级向上 → 库。
    返回最近一级 mode=restricted 的 ACL；全 inherit 返回 None。"""
    with _LOCK:
        da = (_DB["doc_acl"].get(ds_id) or {}).get(doc_id)
        if da and da.get("mode") == "restricted":
            return da
        path = (_DB["doc_paths"].get(ds_id) or {}).get(doc_id) or ""
        dirs = _DB["dir_acl"].get(ds_id) or {}
    # 路径形如 "根/一级/二级/文件.pdf"；目录键为不含文件名的前缀
    parts = [p for p in path.split("/") if p][:-1]
    for i in range(len(parts), 0, -1):
        key = "/".join(parts[:i])
        a = dirs.get(key)
        if a and a.get("mode") == "restricted":
            return a
    return None


def _compute(uid: str, ds_id: str, all_doc_ids: list, users_db: list) -> list:
    """有权文档集：沿继承链找最近 restricted；命中用户/组才放行。admin/developer 全放行。"""
    u = next((x for x in users_db if x.get("id") == uid), None)
    if not u or u.get("role") in ("admin", "developer"):
        return list(all_doc_ids)
    gids = set(u.get("groups") or [])
    out = []
    for d in all_doc_ids:
        a = _effective_acl(ds_id, d)
        if not a or _hit(a, uid, gids):
            out.append(d)
    return out


# ---------- 目录路径与目录 ACL（2026-12-07 文件夹上传） ----------
def set_doc_paths(ds_id: str, mapping: dict):
    with _LOCK:
        ds = _DB["doc_paths"].setdefault(ds_id, {})
        for k, v in (mapping or {}).items():
            ds[str(k)] = str(v)
        _save()
        _dirty_all()


def get_doc_paths(ds_id: str) -> dict:
    with _LOCK:
        return dict(_DB["doc_paths"].get(ds_id) or {})


def set_dir_acl(ds_id: str, dir_key: str, mode: str, users: list, groups: list) -> dict:
    with _LOCK:
        ds = _DB["dir_acl"].setdefault(ds_id, {})
        if mode == "inherit":
            ds.pop(dir_key, None)
            if not ds:
                _DB["dir_acl"].pop(ds_id, None)
            a = {"mode": "inherit", "users": [], "groups": []}
        else:
            a = {"mode": "restricted", "users": [str(x) for x in (users or [])],
                 "groups": [str(x) for x in (groups or [])]}
            ds[dir_key] = a
        _save()
        _dirty_all()
        return dict(a)


def get_dir_acl_table(ds_id: str) -> dict:
    with _LOCK:
        return {k: dict(v) for k, v in (_DB["dir_acl"].get(ds_id) or {}).items()}


def dir_has_restriction(ds_id: str) -> bool:
    with _LOCK:
        return bool(_DB["dir_acl"].get(ds_id))


def allowed_docs(uid: str, ds_id: str, all_doc_ids: list, users_db: list) -> list:
    now = time.time()
    with _LOCK:
        c = _CACHE.setdefault(uid, {}).get(ds_id)
        if c and not c["dirty"] and now - c["ts"] < _TTL and c.get("total") == len(all_doc_ids):
            return list(c["docs"])
    docs = _compute(uid, ds_id, all_doc_ids, users_db)
    with _LOCK:
        _CACHE.setdefault(uid, {})[ds_id] = {"docs": docs, "dirty": False, "ts": now, "total": len(all_doc_ids)}
    return docs


def sync_user(uid: str, ds_ids: list, docs_by_ds: dict, users_db: list) -> dict:
    """手动同步：强制重算并返回统计（同步按钮用）。"""
    stats = {}
    for ds in ds_ids:
        docs = _compute(uid, ds, docs_by_ds.get(ds) or [], users_db)
        with _LOCK:
            _CACHE.setdefault(uid, {})[ds] = {"docs": docs, "dirty": False, "ts": time.time(),
                                             "total": len(docs_by_ds.get(ds) or [])}
        stats[ds] = {"allowed": len(docs), "total": len(docs_by_ds.get(ds) or [])}
    return stats


def doc_denied(uid: str, ds_id: str, doc_id: str, users_db: list) -> bool:
    """单文档判定（纵深防御用）：沿继承链 restricted 且不命中 → True。"""
    u = next((x for x in users_db if x.get("id") == uid), None)
    if not u or u.get("role") in ("admin", "developer"):
        return False
    a = _effective_acl(ds_id, doc_id)
    if not a:
        return False
    return not _hit(a, uid, set(u.get("groups") or []))


def filter_payload(uid: str, ds_id: str, all_doc_ids: list, users_db: list) -> dict:
    """返回检索过滤指令：{mode: none|include|exclude, ids: [...]}，选短名单。"""
    if not ds_has_restriction(ds_id):
        return {"mode": "none", "ids": []}
    allowed = allowed_docs(uid, ds_id, all_doc_ids, users_db)
    denied = [d for d in all_doc_ids if d not in set(allowed)]
    if not denied:
        return {"mode": "none", "ids": []}
    if not allowed:
        return {"mode": "include", "ids": []}  # 全无权 → 空检索
    if len(allowed) <= len(denied):
        return {"mode": "include", "ids": allowed}
    return {"mode": "exclude", "ids": denied}
