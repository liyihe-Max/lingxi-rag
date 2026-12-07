from __future__ import annotations  # py3.9 兼容（92 部署机）
# -*- coding: utf-8 -*-
"""灵犀 RAG 代理层：多用户 + 知识库级权限（P2-8）。

设计（2026-12-03 拍板）：
- 用户体系自建在代理层（不动 RAGFlow team API——那套要动引擎租户，薄代理原则不碰）。
- 存储 proxy/users.json（.gitignore，绝不入库）：pbkdf2-sha256 加盐哈希，明文密码不落盘。
- 登录发随机 token（内存 + 落盘 sessions 字段，代理重启不掉线），有效期 7 天。
- 权限过滤在【检索层】（企业 RAG 铁律）：
  * member 只能看到/检索/问答/出题于被授权的知识库（datasets 白名单）
  * 会话按创建者隔离（creator 字段存 users.json 的 chat_owners 映射）
  * admin 全量可见；新建的库/会话自动归创建者
- 首启无用户文件时初始化 admin：密码取 .env ADMIN_INIT_PASSWORD，
  未配置则随机生成并写入 proxy/ADMIN_PASSWORD.txt（仅本机可读，登录后请改密）。
"""
import os
import re
import json
import time
import uuid
import base64
import hashlib
import secrets
from urllib.parse import parse_qs, unquote

_DIR = os.path.dirname(os.path.abspath(__file__))
USERS_PATH = os.path.join(_DIR, "users.json")
TOKEN_TTL = 7 * 24 * 3600  # 7 天
_PBKDF2_ROUNDS = 120_000

# 三档角色（2026-12-03 按参考产品口径扩展）：
#   viewer 只读：能看库/问答，不能改库、传文件、改切片、管会话
#   editor 可编辑：viewer 的全部 + 库/文档/切片/会话的增删改（旧 member 自动迁移到这档）
#   admin  管理员：全量 + 用户管理 + 模型设置 + 评测/调试台
_ROLES = ("viewer", "editor", "admin")
_ROLE_ALIAS = {"member": "editor"}  # 旧数据兼容
# developer（开发者）：仅内置 admin 账号持有（2026-12-04 用户拍板），权限等同 admin
# 全量，另独占质量评测/检索调试台。不在角色下拉里，create/update 均拒绝授予。
DEV_UID = "u_admin"


def _norm_role(role) -> str | None:
    r = _ROLE_ALIAS.get(str(role or ""), str(role or ""))
    return r if r in _ROLES else None

_DB = {"users": [], "chat_owners": {}}
_TOKENS = {}  # token -> {"uid", "exp"}


# ---------- 密码 ----------
def _hash_pw(password: str, salt: str | None = None) -> tuple[str, str]:
    salt = salt or secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"),
                             bytes.fromhex(salt), _PBKDF2_ROUNDS)
    return salt, dk.hex()


def _verify_pw(password: str, salt: str, digest: str) -> bool:
    _, d = _hash_pw(password, salt)
    return secrets.compare_digest(d, digest)


# ---------- 可逆密码（管理员「眼睛」查看用） ----------
# 登录校验仍走 pbkdf2 不可逆哈希；另存一份 AES-CTR 可逆密文（pw_enc）供管理员查看。
# 密钥 proxy/.secret_key（gitignore，绝不入库）。无 cryptography 依赖，用 hashlib 派生
# 密钥流 + HMAC 校验的自制 CTR（仅本机单管理员场景，够用且不引新依赖）。
_KEY_PATH = os.path.join(_DIR, ".secret_key")
_SECRET = None


def _secret() -> bytes:
    global _SECRET
    if _SECRET is None:
        if os.path.exists(_KEY_PATH):
            _SECRET = bytes.fromhex(open(_KEY_PATH, encoding="utf-8").read().strip())
        else:
            _SECRET = secrets.token_bytes(32)
            with open(_KEY_PATH, "w", encoding="utf-8") as f:
                f.write(_SECRET.hex())
    return _SECRET


def _enc_pw(password: str) -> str:
    """AES 风格 CTR 流加密（sha256 派生密钥流）+ HMAC 防篡改。返回 base64(nonce+ct+tag)。"""
    key = _secret()
    nonce = secrets.token_bytes(16)
    data = password.encode("utf-8")
    stream = b""
    ctr = 0
    while len(stream) < len(data):
        stream += hashlib.sha256(key + nonce + ctr.to_bytes(8, "big")).digest()
        ctr += 1
    ct = bytes(a ^ b for a, b in zip(data, stream))
    tag = hashlib.sha256(key + nonce + ct).digest()[:16]
    return base64.b64encode(nonce + ct + tag).decode("ascii")


def _dec_pw(enc: str) -> str | None:
    try:
        raw = base64.b64decode(enc)
        nonce, ct, tag = raw[:16], raw[16:-16], raw[-16:]
        key = _secret()
        if not secrets.compare_digest(hashlib.sha256(key + nonce + ct).digest()[:16], tag):
            return None
        stream = b""
        ctr = 0
        while len(stream) < len(ct):
            stream += hashlib.sha256(key + nonce + ctr.to_bytes(8, "big")).digest()
            ctr += 1
        return bytes(a ^ b for a, b in zip(ct, stream)).decode("utf-8")
    except Exception:
        return None


def reveal_password(uid: str) -> tuple[str | None, str | None]:
    """管理员查看某用户明文密码。旧用户无密文时返回提示。"""
    u = _user(uid)
    if not u:
        return None, "用户不存在"
    enc = u.get("pw_enc")
    if not enc:
        return None, "该用户密码设置于本功能上线前，无法回看；重置密码后即可查看"
    pw = _dec_pw(enc)
    if pw is None:
        return None, "密码密文损坏或密钥已更换，请重置密码"
    return pw, None


def kick_user(uid: str) -> tuple[int, str | None]:
    """踢出某用户全部登录态。返回 (踢掉数量, 错误)。"""
    u = _user(uid)
    if not u:
        return 0, "用户不存在"
    toks = list(u.get("sessions") or {})
    for tok in toks:
        _TOKENS.pop(tok, None)
    u["sessions"] = {}
    _save()
    return len(toks), None


# ---------- 存储 ----------
def _save():
    tmp = USERS_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(_DB, f, ensure_ascii=False, indent=2)
    os.replace(tmp, USERS_PATH)


def _load():
    global _DB
    if os.path.exists(USERS_PATH):
        try:
            d = json.load(open(USERS_PATH, encoding="utf-8"))
            _DB = {"users": d.get("users") or [], "chat_owners": d.get("chat_owners") or {}}
        except Exception:
            pass
    # 旧数据迁移：member → editor；补 download 字段（默认允许）
    dirty = False
    for u in _DB["users"]:
        if u.get("role") == "member":
            u["role"] = "editor"
            dirty = True
        if "download" not in u:
            u["download"] = True
            dirty = True
        if u.get("role") == "viewer" and u.get("download") is not False:
            u["download"] = False  # 只读恒禁下载（含旧数据迁移）
            dirty = True
        if u["id"] == DEV_UID and u.get("role") != "developer":
            u["role"] = "developer"  # 内置 admin 账号固定开发者
            dirty = True
    if dirty:
        _save()
    # 恢复未过期 token（代理重启不掉线）
    now = time.time()
    for u in _DB["users"]:
        for tok, exp in (u.get("sessions") or {}).items():
            if exp > now:
                _TOKENS[tok] = {"uid": u["id"], "exp": exp}


def init_admin() -> str | None:
    """首启初始化 admin。返回初始密码（仅随机生成时），已有用户则返回 None。"""
    _load()
    if _DB["users"]:
        return None
    pw = os.environ.get("ADMIN_INIT_PASSWORD", "").strip()
    generated = None
    if len(pw) < 6:
        pw = "lx-" + secrets.token_urlsafe(9)
        generated = pw
    salt, digest = _hash_pw(pw)
    _DB["users"].append({
        "id": "u_admin", "username": "admin", "role": "developer",
        "salt": salt, "pw": digest, "pw_enc": _enc_pw(pw),
        "download": True, "datasets": [], "sessions": {},
        "createdAt": time.time(),
    })
    _save()
    if generated:
        p = os.path.join(_DIR, "ADMIN_PASSWORD.txt")
        with open(p, "w", encoding="utf-8") as f:
            f.write("灵犀 RAG 初始管理员账号\n用户名: admin\n密码: " + generated +
                    "\n（首次登录后请在 设置→用户与权限 修改密码，然后删除本文件）\n")
    return generated


# ---------- 用户查询 ----------
def _user(uid: str) -> dict | None:
    return next((u for u in _DB["users"] if u["id"] == uid), None)


def _by_name(username: str) -> dict | None:
    return next((u for u in _DB["users"] if u["username"] == username), None)


def user_from_token(token: str) -> dict | None:
    t = _TOKENS.get(token or "")
    if not t or t["exp"] < time.time():
        if t:
            _TOKENS.pop(token, None)
        return None
    return _user(t["uid"])


def public_user(u: dict) -> dict:
    return {"id": u["id"], "username": u["username"], "role": u["role"],
            "download": bool(u.get("download", True)),
            "online": len(u.get("sessions") or {}),
            "datasets": list(u.get("datasets") or []), "createdAt": u.get("createdAt"),
            "groups": list(u.get("groups") or [])}


# ---------- 登录 / 登出 / 改密 ----------
def login(username: str, password: str) -> tuple[str, dict] | None:
    u = _by_name(str(username or "").strip())
    if not u or not _verify_pw(str(password or ""), u["salt"], u["pw"]):
        return None
    tok = secrets.token_urlsafe(32)
    exp = time.time() + TOKEN_TTL
    _TOKENS[tok] = {"uid": u["id"], "exp": exp}
    u.setdefault("sessions", {})[tok] = exp
    # 顺手清理该用户过期 token
    u["sessions"] = {k: v for k, v in u["sessions"].items() if v > time.time()}
    _save()
    return tok, public_user(u)


def logout(token: str):
    t = _TOKENS.pop(token or "", None)
    if t:
        u = _user(t["uid"])
        if u:
            (u.get("sessions") or {}).pop(token, None)
            _save()


def change_password(uid: str, old: str, new: str) -> str | None:
    """返回错误文案；成功返回 None。改密后其他端 token 全部失效。"""
    u = _user(uid)
    if not u:
        return "用户不存在"
    if not _verify_pw(str(old or ""), u["salt"], u["pw"]):
        return "旧密码不正确"
    if len(str(new or "")) < 6:
        return "新密码至少 6 位"
    u["salt"], u["pw"] = _hash_pw(new)
    u["pw_enc"] = _enc_pw(new)
    for tok in list(u.get("sessions") or {}):
        _TOKENS.pop(tok, None)
    u["sessions"] = {}
    _save()
    return None


# ---------- 用户管理（admin） ----------
_NAME_RE = re.compile(r"^[A-Za-z0-9_\-\u4e00-\u9fff]{2,32}$")


def create_user(username: str, password: str, role: str, datasets: list,
                download: bool = True) -> tuple[dict | None, str | None]:
    username = str(username or "").strip()
    if not _NAME_RE.match(username):
        return None, "用户名 2~32 位，仅限中英文/数字/_-"
    if _by_name(username):
        return None, "用户名已存在"
    if len(str(password or "")) < 6:
        return None, "密码至少 6 位"
    role = _norm_role(role)
    if not role:
        return None, "role 只能是 viewer / editor / admin"
    if role == "viewer":
        download = False  # 只读恒禁下载
    salt, digest = _hash_pw(password)
    u = {"id": "u_" + uuid.uuid4().hex[:10], "username": username, "role": role,
         "salt": salt, "pw": digest, "pw_enc": _enc_pw(password),
         "download": bool(download),
         "datasets": [str(x) for x in (datasets or []) if str(x).strip()],
         "sessions": {}, "createdAt": time.time()}
    _DB["users"].append(u)
    _save()
    return public_user(u), None


def update_user(uid: str, *, role=None, datasets=None, password=None,
                download=None, groups=None) -> tuple[dict | None, str | None]:
    u = _user(uid)
    if not u:
        return None, "用户不存在"
    if role is not None:
        if u["role"] == "developer":
            return None, "开发者账号角色不可修改"
        role = _norm_role(role)
        if not role:
            return None, "role 只能是 viewer / editor / admin"
        if u["role"] == "admin" and role != "admin" and \
                sum(1 for x in _DB["users"] if x["role"] in ("admin", "developer")) <= 1:
            return None, "至少保留一个管理员"
        u["role"] = role
    if datasets is not None:
        u["datasets"] = [str(x) for x in datasets if str(x).strip()]
    if groups is not None:
        u["groups"] = [str(x) for x in groups if str(x).strip()]
    if download is not None:
        u["download"] = bool(download)
    if u["role"] == "viewer":
        u["download"] = False  # 只读恒禁下载（改角色/改开关都兜底）
    if password is not None:
        if len(str(password)) < 6:
            return None, "密码至少 6 位"
        u["salt"], u["pw"] = _hash_pw(password)
        u["pw_enc"] = _enc_pw(password)
        for tok in list(u.get("sessions") or {}):
            _TOKENS.pop(tok, None)
        u["sessions"] = {}
    _save()
    return public_user(u), None


def unbind_dataset_everywhere(ds_id: str) -> None:
    """删库后从所有账号授权列表移除该库（2026-12-07）。"""
    dirty = False
    for u in _DB["users"]:
        ds = u.get("datasets") or []
        if ds_id in ds:
            u["datasets"] = [x for x in ds if x != ds_id]
            dirty = True
    if dirty:
        _save()


def delete_user(uid: str) -> str | None:
    u = _user(uid)
    if not u:
        return "用户不存在"
    if u["role"] == "developer":
        return "开发者账号不可删除"
    if u["role"] == "admin" and sum(1 for x in _DB["users"] if x["role"] in ("admin", "developer")) <= 1:
        return "至少保留一个管理员"
    for tok in list(u.get("sessions") or {}):
        _TOKENS.pop(tok, None)
    _DB["users"] = [x for x in _DB["users"] if x["id"] != uid]
    # 该用户的会话归属映射一并清掉（会话本体仍在 RAGFlow，admin 可见）
    _DB["chat_owners"] = {k: v for k, v in _DB["chat_owners"].items() if v != uid}
    _save()
    return None


def list_users() -> list:
    return [public_user(u) for u in _DB["users"]]


# ---------- 权限判定 ----------
def allowed_datasets(u: dict) -> set | None:
    """admin → None（不限）；member → 白名单 set。"""
    if u["role"] in ("admin", "developer"):
        return None
    return set(u.get("datasets") or [])


def can_ds(u: dict, ds_id: str) -> bool:
    allow = allowed_datasets(u)
    return allow is None or str(ds_id) in allow


def own_chat(u: dict, chat_id: str) -> bool:
    if u["role"] in ("admin", "developer"):
        return True
    owner = _DB["chat_owners"].get(str(chat_id))
    # 无主会话（功能上线前建的）：仅 admin 可见，member 不可见
    return owner == u["id"]


def bind_chat(chat_id: str, uid: str):
    _DB["chat_owners"][str(chat_id)] = uid
    _save()


def bind_dataset(ds_id: str, u: dict):
    """非 admin 建库自动加入自己的白名单；admin 不用记。"""
    if u["role"] not in ("admin", "developer") and str(ds_id) not in (u.get("datasets") or []):
        u.setdefault("datasets", []).append(str(ds_id))
        _save()


def can_download(u: dict) -> bool:
    """下载权限（源文件下载/导出）。admin 恒可；viewer 恒禁（2026-12-04 用户拍板：
    只读=仅浏览与问答，下载开关只对 editor 可配）。"""
    if u["role"] in ("admin", "developer"):
        return True
    if u["role"] == "viewer":
        return False
    return bool(u.get("download", True))


def filter_datasets_payload(u: dict, data) -> None:
    """就地过滤 RAGFlow datasets 列表响应（data 可能是 list 或 {datasets,total}）。"""
    allow = allowed_datasets(u)
    if allow is None or not isinstance(data, (list, dict)):
        return
    if isinstance(data, list):
        data[:] = [d for d in data if isinstance(d, dict) and d.get("id") in allow]
    elif isinstance(data.get("datasets"), list):
        kept = [d for d in data["datasets"] if isinstance(d, dict) and d.get("id") in allow]
        data["datasets"] = kept
        if "total" in data:
            data["total"] = len(kept)


def filter_chats_payload(u: dict, data) -> None:
    """就地过滤会话列表（data.chats），无主/他人会话对 member 隐藏。"""
    if u["role"] in ("admin", "developer") or not isinstance(data, dict):
        return
    chats = data.get("chats")
    if isinstance(chats, list):
        kept = [c for c in chats if isinstance(c, dict) and own_chat(u, c.get("id"))]
        data["chats"] = kept
        if "total" in data:
            data["total"] = len(kept)


# ---------- 请求路径守卫 ----------
# id 形态放宽到通用 token（RAGFlow 实际是 32 位 hex，但守卫宁可多认不可漏认——
# 认不出的路径会绕过白名单检查，属安全洞）
_DS_PATH = re.compile(r"^datasets/([0-9a-zA-Z_\-]{6,64})(?:/|$)")
_CHAT_PATH = re.compile(r"^chats/([0-9a-zA-Z_\-]{6,64})(?:/|$)")
_OPENAI_CHAT = re.compile(r"^openai/([0-9a-zA-Z_\-]{6,64})(?:/|$)")


def guard_api_path(u: dict, method: str, path: str, body_bytes: bytes,
                   query: str) -> tuple[bool, str | None, bytes]:
    """透传前的权限检查。返回 (放行?, 新body或None, 错误文案)。

    - datasets/{id}/*：member 必须在白名单
    - 批量 DELETE datasets / chats：把 ids 收敛到有权的
    - POST datasets / chats：放行（创建后由响应侧绑定归属）
    - retrieval：dataset_ids 收敛到白名单；空则 403
    - chats/{id}/* 与 openai/{id}/*：member 必须是会话主人
    """
    allow = allowed_datasets(u)
    is_admin = allow is None
    p = path.strip("/")

    m = _DS_PATH.match(p)
    if m and not is_admin and not can_ds(u, m.group(1)):
        return False, None, "无权访问该知识库"

    m = _CHAT_PATH.match(p) or _OPENAI_CHAT.match(p)
    if m and not own_chat(u, m.group(1)):
        return False, None, "无权访问该会话"

    # 只读（viewer）：禁库/文档/切片写操作（建/改/删库、传文件、解析、改切片）。
    # 放行：问答 completions、retrieval（POST 但属读）；自己会话的建/删/改名
    # （问答必需——没有会话就问不了；归属校验在上面已保证只能动自己的）。
    if u["role"] == "viewer" and method in ("POST", "PUT", "DELETE", "PATCH"):
        allowed = p == "retrieval"
        if m and p.startswith("openai/") and p.endswith("/chat/completions"):
            allowed = True
        if p == "chats" and method in ("POST", "DELETE"):
            allowed = True
        if _CHAT_PATH.match(p) and method == "PUT":
            allowed = True
        if not allowed:
            return False, None, "当前账号为只读，不能修改知识库内容"

    # 下载权限：源文件下载一律拦（download=false 时）。
    # RAGFlow 下载端点是 GET datasets/{ds}/documents/{doc}（无 /download 后缀，实测返回文件流），
    # 列表是 GET .../documents（复数结尾），两者要分清。
    if not can_download(u) and method == "GET":
        if "/download" in p or re.match(r"^datasets/[0-9a-zA-Z_\-]{6,64}/documents/[0-9a-zA-Z_\-]{6,64}$", p):
            return False, None, "当前账号无下载权限，请联系管理员"

    # 批量删除收敛
    if method == "DELETE" and p in ("datasets", "chats") and body_bytes:
        try:
            j = json.loads(body_bytes)
            ids = j.get("ids")
            if isinstance(ids, list):
                if p == "datasets":
                    kept = [i for i in ids if is_admin or can_ds(u, i)]
                else:
                    kept = [i for i in ids if own_chat(u, i)]
                if not kept:
                    return False, None, "没有可删除的项（权限不足）"
                if len(kept) != len(ids):
                    j["ids"] = kept
                    return True, json.dumps(j, ensure_ascii=False).encode("utf-8"), None
        except Exception:
            pass

    # 检索层过滤（铁律：权限过滤在检索层，不靠前端藏）
    if method == "POST" and p == "retrieval" and body_bytes:
        try:
            j = json.loads(body_bytes)
            ids = [str(x) for x in (j.get("dataset_ids") or [])]
            if not is_admin:
                kept = [i for i in ids if i in allow]
                if not kept:
                    return False, None, "没有可检索的知识库（权限不足）"
                if len(kept) != len(ids):
                    j["dataset_ids"] = kept
                    return True, json.dumps(j, ensure_ascii=False).encode("utf-8"), None
        except Exception:
            pass

    # GET 单库详情兜底（datasets?id=xxx 形式）
    if method == "GET" and p == "datasets" and not is_admin:
        q = parse_qs(query or "")
        one = q.get("id")
        if one and not can_ds(u, unquote(one[0])):
            return False, None, "无权访问该知识库"

    # 会话绑库校验（2026-12-07 补安全缺口）：建会话/改会话时 dataset_ids 必须在白名单内。
    # 引擎不认代理白名单，若不拦，member 可建绑未授权库的会话再走原生问答越权。
    if not is_admin and body_bytes and (
        (method == "POST" and p == "chats") or
        (method == "PUT" and _CHAT_PATH.match(p))
    ):
        try:
            j = json.loads(body_bytes)
            kb = j.get("dataset_ids") or j.get("kb_ids")
            if isinstance(kb, list) and kb:
                bad = [str(x) for x in kb if str(x) not in allow]
                if bad:
                    return False, None, "会话绑定了未授权的知识库，请只选已授权的库"
        except Exception:
            pass

    return True, None, None


def guard_rag_body(u: dict, body: dict) -> str | None:
    """/rag/retrieve、/rag/answer、/rag/gen-testset 的库权限：收敛 dataset_ids。
    返回错误文案（403）；通过返回 None（body 已就地收敛）。"""
    allow = allowed_datasets(u)
    if allow is None:
        return None
    if "dataset_ids" in body:
        ids = [str(x) for x in (body.get("dataset_ids") or [])]
        kept = [i for i in ids if i in allow]
        if not kept:
            return "没有可检索的知识库（权限不足）"
        body["dataset_ids"] = kept
    ds = str(body.get("dataset_id") or "").strip()
    if ds and ds not in allow:
        return "无权访问该知识库"
    return None


def guard_doc_query(u: dict, dataset_id: str) -> str | None:
    """/rag/doc-text、/rag/doc-locate 的库权限。"""
    if dataset_id and not can_ds(u, dataset_id):
        return "无权访问该知识库"
    return None