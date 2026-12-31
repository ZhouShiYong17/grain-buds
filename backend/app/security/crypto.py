"""Key management and authenticated encryption helpers (cryptography library).

- Environment keys: random 32-byte keys, stored DPAPI-protected in keys/<env>.<purpose>.key
- File encryption: AES-256-GCM, format  MAGIC(6) | nonce(12) | ciphertext+tag
- Password encryption (portable backups): scrypt(N=2^15,r=8,p=1) -> AES-256-GCM,
  format  MAGIC(6) | salt(16) | nonce(12) | ciphertext+tag
"""
from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import threading
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

from app.paths import env_dir, keys_dir
from app.security import dpapi

FILE_MAGIC = b"FMENC1"
PW_MAGIC = b"FMBAK1"
_ENTROPY = b"FinanceManager.v1"
_key_cache: dict[str, bytes] = {}
_key_lock = threading.Lock()


class MissingKeyError(ValueError):
    """Encrypted data exists but its key file does not."""


def _require_no_data(env: str, purpose: str, path: Path) -> None:
    """A new key cannot open existing data, and having one in place hides that the real key is missing."""
    d = env_dir(env)
    db_file = d / "finance.db"
    if purpose == "db":
        orphaned = (db_file.exists() and db_file.stat().st_size > 0) or any((d / "backups").glob("*.fmdb"))
    else:
        orphaned = any((d / "statements").glob("*.bin"))
    if orphaned:
        raise MissingKeyError(f"The key file {path} is missing, so your {env} data cannot be opened. Nothing was changed. "
                              "Put the original key file back from a copy of FinanceData. Without it, move the FinanceData "
                              "folder aside, start again and restore a portable backup.")


def get_key(env: str, purpose: str) -> bytes:
    """Return the 32-byte key for env/purpose, creating it only while there is no data it would have to open."""
    name = f"{env}.{purpose}"
    with _key_lock:
        if name in _key_cache:
            return _key_cache[name]
        path = keys_dir() / f"{name}.key"
        if path.exists():
            key = dpapi.unprotect(path.read_bytes(), _ENTROPY)
        else:
            _require_no_data(env, purpose, path)
            key = secrets.token_bytes(32)
            tmp = path.with_suffix(".tmp")
            tmp.write_bytes(dpapi.protect(key, _ENTROPY))
            os.replace(tmp, path)
        if len(key) != 32:
            raise ValueError("corrupt key material")
        _key_cache[name] = key
        return key


def key_exists(env: str, purpose: str) -> bool:
    return (keys_dir() / f"{env}.{purpose}.key").exists()


def store_secret(name: str, value: str | None) -> None:
    """Persist a provider secret (e.g. API key) protected with DPAPI. None deletes."""
    path = keys_dir() / f"secret.{hashlib.sha256(name.encode()).hexdigest()[:16]}.bin"
    if value is None or value == "":
        if path.exists():
            path.unlink()
        return
    path.write_bytes(dpapi.protect(value.encode("utf-8"), _ENTROPY))


def load_secret(name: str) -> str | None:
    path = keys_dir() / f"secret.{hashlib.sha256(name.encode()).hexdigest()[:16]}.bin"
    if not path.exists():
        return None
    try:
        return dpapi.unprotect(path.read_bytes(), _ENTROPY).decode("utf-8")
    except OSError:
        return None


def encrypt_bytes(key: bytes, data: bytes, aad: bytes = b"") -> bytes:
    nonce = secrets.token_bytes(12)
    return FILE_MAGIC + nonce + AESGCM(key).encrypt(nonce, data, aad or None)


def decrypt_bytes(key: bytes, blob: bytes, aad: bytes = b"") -> bytes:
    if not blob.startswith(FILE_MAGIC):
        raise ValueError("not an encrypted Finance Manager file")
    nonce = blob[6:18]
    return AESGCM(key).decrypt(nonce, blob[18:], aad or None)


def write_encrypted(path: Path, key: bytes, data: bytes) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_bytes(encrypt_bytes(key, data))
    os.replace(tmp, path)


def read_encrypted(path: Path, key: bytes) -> bytes:
    return decrypt_bytes(key, path.read_bytes())


def _derive(password: str, salt: bytes) -> bytes:
    return Scrypt(salt=salt, length=32, n=2**15, r=8, p=1).derive(password.encode("utf-8"))


def password_encrypt(password: str, data: bytes) -> bytes:
    if len(password) < 8:
        raise ValueError("backup password must be at least 8 characters")
    salt = secrets.token_bytes(16)
    nonce = secrets.token_bytes(12)
    return PW_MAGIC + salt + nonce + AESGCM(_derive(password, salt)).encrypt(nonce, data, PW_MAGIC)


def password_decrypt(password: str, blob: bytes) -> bytes:
    if not blob.startswith(PW_MAGIC):
        raise ValueError("not a Finance Manager portable backup")
    salt, nonce = blob[6:22], blob[22:34]
    try:
        return AESGCM(_derive(password, salt)).decrypt(nonce, blob[34:], PW_MAGIC)
    except Exception as exc:  # InvalidTag
        raise ValueError("incorrect password or corrupted backup") from exc


# --- password hashing for the optional application lock -----------------------------------

def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = Scrypt(salt=salt, length=32, n=2**14, r=8, p=1).derive(password.encode("utf-8"))
    return f"scrypt$16384$8$1${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, n, r, p, salt_hex, dk_hex = stored.split("$")
        dk = Scrypt(salt=bytes.fromhex(salt_hex), length=32, n=int(n), r=int(r), p=int(p)).derive(password.encode("utf-8"))
        return hmac.compare_digest(dk.hex(), dk_hex)
    except Exception:
        return False


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()
