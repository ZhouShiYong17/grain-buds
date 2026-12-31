"""Passkey sign-in. The login and register routes are reachable without a session (see OPEN_PATHS in app.main)."""
from __future__ import annotations

import os
import secrets

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from app.db import get_session
from app.security import passkeys
from app.services.settings import audit

router = APIRouter(prefix="/auth")


def _origins(request: Request) -> list[str]:
    # The port comes from the listening socket, never from the Host header: a page served by another local program
    # could otherwise collect a passkey response on its own port and replay it here with a matching header.
    origins = [f"http://{passkeys.RP_ID}:{request.scope['server'][1]}"]
    dev = os.environ.get("FM_DEV_ORIGIN")  # Vite dev server, e.g. http://grainbuds.localhost:5173
    return origins + [dev] if dev else origins


def _may_register(request: Request) -> bool:
    """Returns True for first-time setup, which needs the one-time key the launcher puts in the URL it opens. Later passkeys can only be added from a signed-in, unlocked session."""
    from app.main import lock_state, signed_in
    if not passkeys.has_passkeys():
        key = os.environ.get("FM_SETUP_KEY", "")
        if not key or not secrets.compare_digest(request.headers.get("x-fm-setup", "").encode(), key.encode()):
            raise HTTPException(403, "Open the app with Start Finance Manager to create the first passkey")
        return True
    if not signed_in(request):
        raise HTTPException(403, "Sign in with an existing passkey first")
    if lock_state.is_locked():
        raise HTTPException(423, "Application is locked")
    return False


@router.post("/register/options")
def register_options(request: Request):
    _may_register(request)
    return passkeys.registration_options()


@router.post("/register/verify")
def register_verify(request: Request, body: dict = Body(...), s: Session = Depends(get_session)):
    first = _may_register(request)
    try:
        passkeys.register(str(body.get("challenge_id", "")), body.get("credential") or {}, _origins(request),
                          first_only=first, name=body.get("name", ""))
    except passkeys.PasskeyError as exc:
        raise HTTPException(400, str(exc)) from exc
    audit(s, "add_passkey", "settings")
    s.commit()
    return {"token": passkeys.new_session()} if first else {"ok": True}


@router.post("/login/options")
def login_options():
    try:
        return passkeys.login_options()
    except passkeys.PasskeyError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/login/verify")
def login_verify(request: Request, body: dict = Body(...)):
    """Sign in, or confirm it is still the user when the request already carries a live session."""
    from app.main import signed_in
    try:
        passkeys.verify(str(body.get("challenge_id", "")), body.get("credential") or {}, _origins(request))
    except passkeys.PasskeyError as exc:
        raise HTTPException(400, str(exc)) from exc
    if signed_in(request):
        token = request.headers["x-fm-token"]
        passkeys.mark_verified(token)
        return {"token": token}
    return {"token": passkeys.new_session()}


@router.get("/passkeys")
def get_passkeys():
    return passkeys.list_passkeys()


@router.patch("/passkeys/{credential_id}")
def rename_passkey(credential_id: str, body: dict = Body(...)):
    try:
        passkeys.rename_passkey(credential_id, body.get("name", ""))
    except passkeys.PasskeyError as exc:
        raise HTTPException(400, str(exc)) from exc
    return {"ok": True}


@router.delete("/passkeys/{credential_id}")
def delete_passkey(credential_id: str, request: Request, s: Session = Depends(get_session)):
    try:
        passkeys.remove_passkey(credential_id)
    except passkeys.PasskeyError as exc:
        raise HTTPException(400, str(exc)) from exc
    passkeys.end_sessions(keep=request.headers.get("x-fm-token"))
    audit(s, "remove_passkey", "settings")
    s.commit()
    return {"ok": True}
