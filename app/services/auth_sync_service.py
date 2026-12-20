import base64
import hashlib
import hmac
import json
import os
import re
import time
from pathlib import Path
from typing import Any, Dict, Optional

from config import AUTH_SECRET, SYNC_DATA_DIR

USERS_FILE = SYNC_DATA_DIR / "_users.json"


def _clean_username(raw: str) -> str:
    u = re.sub(r"[^a-zA-Z0-9_.-]", "", (raw or "").strip().lower())
    if len(u) < 3:
        raise ValueError("Username must be at least 3 letters/numbers.")
    return u[:40]


def _load_users() -> Dict[str, Any]:
    if not USERS_FILE.exists():
        return {}
    try:
        return json.loads(USERS_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save_users(data: Dict[str, Any]):
    SYNC_DATA_DIR.mkdir(parents=True, exist_ok=True)
    USERS_FILE.write_text(json.dumps(data, indent=2), encoding="utf-8")


def _hash_password(password: str, salt_hex: Optional[str] = None) -> tuple[str, str]:
    salt = bytes.fromhex(salt_hex) if salt_hex else os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 120_000)
    return salt.hex(), dk.hex()


def _make_token(username: str) -> str:
    exp = int(time.time()) + 60 * 60 * 24 * 30  # 30 days
    payload = f"{username}:{exp}"
    sig = hmac.new(AUTH_SECRET.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return base64.urlsafe_b64encode(f"{payload}:{sig}".encode("utf-8")).decode("ascii")


def verify_token(auth_header: Optional[str]) -> Optional[str]:
    if not auth_header:
        return None
    token = auth_header.replace("Bearer ", "").strip()
    try:
        raw = base64.urlsafe_b64decode(token.encode("ascii")).decode("utf-8")
        username, exp_str, sig = raw.split(":", 2)
        if int(exp_str) < int(time.time()):
            return None
        expected = hmac.new(
            AUTH_SECRET.encode("utf-8"),
            f"{username}:{exp_str}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        if not hmac.compare_digest(sig, expected):
            return None
        return username
    except Exception:
        return None


def register_user(username: str, password: str) -> Dict[str, Any]:
    u = _clean_username(username)
    users = _load_users()
    if u in users:
        raise ValueError("Username already exists. Please sign in instead.")
    salt_hex, hash_hex = _hash_password(password)
    users[u] = {"salt": salt_hex, "hash": hash_hex, "created_at": int(time.time())}
    _save_users(users)
    return {"username": u, "token": _make_token(u)}


def login_user(username: str, password: str) -> Dict[str, Any]:
    u = _clean_username(username)
    users = _load_users()
    rec = users.get(u)
    if not rec:
        raise ValueError("Account not found. Tap Create Account first.")
    _, check_hex = _hash_password(password, rec["salt"])
    if not hmac.compare_digest(check_hex, rec["hash"]):
        raise ValueError("Incorrect password.")
    return {"username": u, "token": _make_token(u)}


def save_user_vault(username: str, vault_data: Dict[str, Any]) -> Dict[str, Any]:
    u = _clean_username(username)
    SYNC_DATA_DIR.mkdir(parents=True, exist_ok=True)
    path = SYNC_DATA_DIR / f"vault_{u}.json"
    envelope = {"username": u, "updated_at": int(time.time()), "vault": vault_data}
    path.write_text(json.dumps(envelope, ensure_ascii=False), encoding="utf-8")
    return {"ok": True, "updated_at": envelope["updated_at"]}


def load_user_vault(username: str) -> Dict[str, Any]:
    u = _clean_username(username)
    path = SYNC_DATA_DIR / f"vault_{u}.json"
    if not path.exists():
        return {"username": u, "updated_at": 0, "vault": None}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {"username": u, "updated_at": 0, "vault": None}
