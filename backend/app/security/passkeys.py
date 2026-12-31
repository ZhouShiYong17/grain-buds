"""Passkey (WebAuthn) sign-in and the per-login sessions it issues.

Every API request that can return ledger data needs a session token, and a token is only issued after an
authenticator (Windows Hello, a phone, a security key) has verified the user. Other programs can reach the
loopback port, but they cannot produce that signature themselves.

- Credentials: public keys only, in keys/passkeys.bin (DPAPI-protected). Shared by the personal and demo ledgers
  and kept outside the databases, so restoring a backup never changes who can sign in.
- Sessions and challenges: memory only, so restarting the application signs everyone out.
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import threading
import time

from webauthn import (
    generate_authentication_options, generate_registration_options, options_to_json, verify_authentication_response,
    verify_registration_response,
)
from webauthn.helpers import base64url_to_bytes, bytes_to_base64url
from webauthn.helpers.structs import (
    AuthenticatorSelectionCriteria, PublicKeyCredentialDescriptor, ResidentKeyRequirement, UserVerificationRequirement,
)

from app.paths import APP_DISPLAY_NAME, APP_HOST, keys_dir
from app.security import dpapi

RP_ID = APP_HOST  # changing this makes every registered passkey unusable
CHALLENGE_SECONDS = 300
MAX_CHALLENGES = 64
FRESH_SECONDS = 300  # how long one passkey check covers exports, deletions and security changes
_ENTROPY = b"FinanceManager.passkeys.v1"


class PasskeyError(Exception):
    """The passkey response was missing, expired or did not verify."""


_lock = threading.RLock()
_challenges: dict[str, tuple[bytes, str, float]] = {}
_sessions: dict[str, dict[str, float]] = {}  # sha256(token) -> monotonic times of last activity and passkey check


# ------------------------------------------------------------------------------ credential store
def _path():
    return keys_dir() / "passkeys.bin"


def _load() -> dict:
    # An unreadable file raises instead of looking like "no passkeys", which would reopen first-time setup.
    if not _path().exists():
        return {"user_id": bytes_to_base64url(secrets.token_bytes(32)), "credentials": []}
    return json.loads(dpapi.unprotect(_path().read_bytes(), _ENTROPY))


def _save(store: dict) -> None:
    tmp = _path().with_suffix(".tmp")
    tmp.write_bytes(dpapi.protect(json.dumps(store).encode("utf-8"), _ENTROPY))
    os.replace(tmp, _path())


def has_passkeys() -> bool:
    with _lock:
        return bool(_load()["credentials"])


def list_passkeys() -> list[dict]:
    with _lock:
        return [{k: c.get(k) for k in ("id", "name", "created_at", "last_used_at")} for c in _load()["credentials"]]


def _clean_name(name) -> str:
    return " ".join(str(name or "").split())[:60] or "Passkey"


def rename_passkey(credential_id: str, name: str) -> None:
    with _lock:
        store = _load()
        found = next((c for c in store["credentials"] if c["id"] == credential_id), None)
        if found is None:
            raise PasskeyError("Passkey not found")
        found["name"] = _clean_name(name)
        _save(store)


def remove_passkey(credential_id: str) -> None:
    with _lock:
        store = _load()
        rest = [c for c in store["credentials"] if c["id"] != credential_id]
        if len(rest) == len(store["credentials"]):
            raise PasskeyError("Passkey not found")
        if not rest:
            raise PasskeyError("Add another passkey before removing the last one")
        store["credentials"] = rest
        _save(store)


# ------------------------------------------------------------------------------ challenges
def _new_challenge(purpose: str) -> tuple[str, bytes]:
    now = time.monotonic()
    with _lock:
        for k in [k for k, v in _challenges.items() if v[2] < now]:
            del _challenges[k]
        while len(_challenges) >= MAX_CHALLENGES:
            del _challenges[next(iter(_challenges))]
        cid, challenge = secrets.token_urlsafe(16), secrets.token_bytes(32)
        _challenges[cid] = (challenge, purpose, now + CHALLENGE_SECONDS)
    return cid, challenge


def _take_challenge(cid: str, purpose: str) -> bytes:
    """Single use: a challenge is gone after the first attempt, successful or not."""
    with _lock:
        found = _challenges.pop(cid, None)
    if found is None or found[1] != purpose or found[2] < time.monotonic():
        raise PasskeyError("This passkey request expired. Try again.")
    return found[0]


def _descriptors(store: dict) -> list[PublicKeyCredentialDescriptor]:
    return [PublicKeyCredentialDescriptor(id=base64url_to_bytes(c["id"])) for c in store["credentials"]]


# ------------------------------------------------------------------------------ ceremonies
def registration_options() -> dict:
    with _lock:
        store = _load()
        if not _path().exists():
            _save(store)  # keep one user id across attempts
    cid, challenge = _new_challenge("register")
    options = generate_registration_options(
        rp_id=RP_ID, rp_name=APP_DISPLAY_NAME, user_name=APP_DISPLAY_NAME, user_id=base64url_to_bytes(store["user_id"]),
        challenge=challenge, exclude_credentials=_descriptors(store),
        authenticator_selection=AuthenticatorSelectionCriteria(
            resident_key=ResidentKeyRequirement.PREFERRED, user_verification=UserVerificationRequirement.REQUIRED))
    return {"challenge_id": cid, "options": json.loads(options_to_json(options))}


def register(challenge_id: str, credential: dict, origins: list[str], *, first_only: bool, name: str = "") -> None:
    challenge = _take_challenge(challenge_id, "register")
    try:
        v = verify_registration_response(credential=credential, expected_challenge=challenge, expected_rp_id=RP_ID,
                                         expected_origin=origins, require_user_verification=True)
    except Exception as exc:  # noqa: BLE001 - malformed input fails in many ways; all of them mean "no"
        raise PasskeyError("The passkey could not be verified") from exc
    with _lock:
        store = _load()
        if first_only and store["credentials"]:
            raise PasskeyError("A passkey is already set up. Sign in with it first.")
        cid = bytes_to_base64url(v.credential_id)
        if any(c["id"] == cid for c in store["credentials"]):
            raise PasskeyError("This passkey is already registered")
        store["credentials"].append({"id": cid, "name": _clean_name(name), "public_key": bytes_to_base64url(v.credential_public_key),
                                     "sign_count": v.sign_count, "created_at": int(time.time()), "last_used_at": None})
        _save(store)


def login_options() -> dict:
    with _lock:
        store = _load()
    if not store["credentials"]:
        raise PasskeyError("No passkey is set up yet")
    cid, challenge = _new_challenge("login")
    options = generate_authentication_options(rp_id=RP_ID, challenge=challenge, allow_credentials=_descriptors(store),
                                              user_verification=UserVerificationRequirement.REQUIRED)
    return {"challenge_id": cid, "options": json.loads(options_to_json(options))}


def verify(challenge_id: str, credential: dict, origins: list[str]) -> None:
    """Raise PasskeyError unless a registered passkey signed this challenge with the user verified."""
    challenge = _take_challenge(challenge_id, "login")
    with _lock:
        store = _load()
        found = next((c for c in store["credentials"] if c["id"] == credential.get("id")), None)
        if found is None:
            raise PasskeyError("This passkey is not registered here")
        try:
            v = verify_authentication_response(
                credential=credential, expected_challenge=challenge, expected_rp_id=RP_ID, expected_origin=origins,
                credential_public_key=base64url_to_bytes(found["public_key"]),
                credential_current_sign_count=found["sign_count"], require_user_verification=True)
        except Exception as exc:  # noqa: BLE001
            raise PasskeyError("The passkey could not be verified") from exc
        found["sign_count"], found["last_used_at"] = v.new_sign_count, int(time.time())
        _save(store)


# ------------------------------------------------------------------------------ sessions
def _digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def new_session() -> str:
    token = secrets.token_urlsafe(32)
    now = time.monotonic()
    with _lock:
        _sessions[_digest(token)] = {"active": now, "verified": now}
    return token


def mark_verified(token: str) -> None:
    now = time.monotonic()
    with _lock:
        if _digest(token) in _sessions:
            _sessions[_digest(token)] = {"active": now, "verified": now}


def recently_verified(token: str) -> bool:
    with _lock:
        session = _sessions.get(_digest(token))
        return session is not None and time.monotonic() - session["verified"] <= FRESH_SECONDS


def session_valid(token: str, idle_minutes: int, *, touch: bool = False) -> bool:
    if not token:
        return False
    key, now = _digest(token), time.monotonic()
    with _lock:
        session = _sessions.get(key)
        if session is None:
            return False
        if now - session["active"] > max(1, idle_minutes) * 60:
            del _sessions[key]
            return False
        if touch:
            session["active"] = now
        return True


def end_sessions(keep: str | None = None) -> None:
    with _lock:
        kept = _digest(keep) if keep else None
        for k in [k for k in _sessions if k != kept]:
            del _sessions[k]
