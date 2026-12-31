"""FastAPI application: security middleware, API routers, static frontend."""
from __future__ import annotations

import logging
import logging.handlers
import re
import secrets
import threading
import time
from contextlib import asynccontextmanager
from urllib.parse import urlparse

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from starlette.formparsers import MultiPartParser
from starlette.middleware.base import BaseHTTPMiddleware

from app import db
from app.paths import APP_HOST, APP_VERSION, FRONTEND_DIST, logs_dir

log = logging.getLogger("fm")
# 127.0.0.1 is for the launcher; the page itself moves old localhost and 127.0.0.1 links to APP_HOST.
ALLOWED_HOSTS = {APP_HOST, "127.0.0.1", "localhost"}
MultiPartParser.spool_max_size = 0  # keep uploads in memory: by default anything over 1 MB is written to disk unencrypted
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
# Reachable without a passkey session. None of these return ledger data; the register routes do their own check.
OPEN_PATHS = {"/api/health", "/api/session", "/api/auth/login/options", "/api/auth/login/verify",
              "/api/auth/register/options", "/api/auth/register/verify"}
# Copies of the ledger leaving the app, irreversible actions and changes to who can sign in: a session alone is not
# enough, the passkey must have been used in the last few minutes.
SENSITIVE = re.compile("|".join((
    r"POST /api/(backups/portable|backups/restore|data/export|data/wipe|reports/export|lock/configure)",
    r"POST /api/auth/register/options", r"GET /api/transactions/export\.csv", r"GET /api/statements/[^/]+/original",
    r"GET /api/backups/download/.+", r"DELETE /api/(backups|auth/passkeys)/.+")))
LOCK_EXEMPT = OPEN_PATHS | {"/api/unlock"}


class LockState:
    def __init__(self):
        self.unlocked_until: float = 0.0
        self.lock = threading.Lock()

    def is_locked(self) -> bool:
        with db.session_scope() as s:
            from app.services.settings import get_section
            p = get_section(s, "privacy")
        if not p.get("lock_enabled") or not p.get("lock_password_hash"):
            return False
        return time.time() > self.unlocked_until

    def touch(self, minutes: int) -> None:
        self.unlocked_until = time.time() + max(1, minutes) * 60

    def lock_now(self) -> None:
        self.unlocked_until = 0.0


lock_state = LockState()


def signed_in(request: Request, *, touch: bool = False) -> bool:
    """True when the request carries the token of a live passkey session."""
    from app.security import passkeys
    from app.services.settings import get_section
    token = request.headers.get("x-fm-token", "")
    if not token:
        return False
    with db.session_scope() as s:
        minutes = int(get_section(s, "privacy").get("inactivity_minutes", 15))
    return passkeys.session_valid(token, minutes, touch=touch)


def launcher_key_ok(request: Request) -> bool:
    """The launcher proves itself with the per-run key from runtime.json. It may only stop the app or take a snapshot."""
    import os
    key = os.environ.get("FM_SHUTDOWN_KEY", "")
    return bool(key) and secrets.compare_digest(request.headers.get("x-fm-shutdown", "").encode(), key.encode())


def configure_logging(verbose: bool = False) -> None:
    root = logging.getLogger()
    if any(getattr(h, "_fm", False) for h in root.handlers):
        return
    h = logging.handlers.RotatingFileHandler(logs_dir() / "app.log", maxBytes=2_000_000, backupCount=5, encoding="utf-8")
    h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    h._fm = True  # type: ignore[attr-defined]
    root.addHandler(h)
    root.setLevel(logging.DEBUG if verbose else logging.INFO)
    for noisy in ("httpx", "httpcore", "uvicorn.access", "multipart", "PIL", "rapidocr", "onnxruntime", "pdfminer"):
        logging.getLogger(noisy).setLevel(logging.WARNING)


class SecurityMiddleware(BaseHTTPMiddleware):
    """Loopback-only Host check (DNS-rebinding defence), same-origin, passkey session for
    every data request, optional app lock, strict security headers. Request bodies and query strings are never logged."""

    async def dispatch(self, request: Request, call_next):
        host = (request.headers.get("host") or "").rsplit(":", 1)[0].strip("[]").lower()
        if host not in ALLOWED_HOSTS:
            return JSONResponse({"detail": "Host not allowed"}, status_code=400)
        path = request.url.path
        if path == "/api/system/shutdown" and request.method == "POST":
            if launcher_key_ok(request):
                srv = getattr(request.app.state, "uvicorn_server", None)
                if srv is not None:
                    srv.should_exit = True
                return JSONResponse({"stopping": True})
            return JSONResponse({"detail": "Forbidden"}, status_code=403)
        if path.startswith("/api/"):
            origin = request.headers.get("origin")
            if origin:
                o = urlparse(origin)
                if (o.hostname or "").lower() != APP_HOST:
                    return JSONResponse({"detail": "Cross-origin request blocked"}, status_code=403)
            launcher_backup = path == "/api/backups" and request.method == "POST" and launcher_key_ok(request)
            if path not in OPEN_PATHS and not launcher_backup:
                try:
                    # Background polling is GET, so only real actions postpone the inactivity timeout.
                    allowed = signed_in(request, touch=request.method not in SAFE_METHODS)
                except Exception:  # noqa: BLE001
                    return JSONResponse({"detail": "Cannot verify sign-in"}, status_code=503)
                if not allowed:
                    return JSONResponse({"detail": "Sign in with your passkey", "auth_required": True}, status_code=401)
            if SENSITIVE.fullmatch(f"{'GET' if request.method == 'HEAD' else request.method} {path}"):
                from app.security import passkeys
                # Without a session, only the register route gets this far, and it does its own check.
                if signed_in(request) and not passkeys.recently_verified(request.headers["x-fm-token"]):
                    return JSONResponse({"detail": "Confirm with your passkey", "reauth_required": True}, status_code=403)
            expected = request.headers.get("x-fm-environment")
            if expected and expected != db.get_env().name and path not in OPEN_PATHS:
                return JSONResponse({"detail": "Environment changed. Reload this tab."}, status_code=409)
            if path not in LOCK_EXEMPT:
                try:
                    locked = lock_state.is_locked()
                except Exception:  # noqa: BLE001
                    return JSONResponse({"detail": "Cannot verify application lock"}, status_code=503)
                if locked:
                    return JSONResponse({"detail": "Application is locked", "locked": True}, status_code=423)
        t0 = time.monotonic()
        response: Response = await call_next(request)
        if path in ("/api/demo/exit", "/api/demo/enter", "/api/environment/switch") and response.status_code < 400:
            lock_state.lock_now()
        elif path.startswith("/api/") and path not in LOCK_EXEMPT and path != "/api/lock" and request.method != "GET" \
                and response.status_code < 400:
            try:
                with db.session_scope() as s:
                    from app.services.settings import get_section
                    lock_state.touch(int(get_section(s, "privacy").get("inactivity_minutes", 15)))
            except Exception:  # noqa: BLE001
                pass
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Cross-Origin-Opener-Policy"] = "same-origin"
        response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
        response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=(), payment=()"
        if not path.startswith("/api/"):
            response.headers["Content-Security-Policy"] = (
                "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
                "font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; "
                "form-action 'self'")
        else:
            response.headers["Cache-Control"] = "no-store"
        if log.isEnabledFor(logging.DEBUG):
            log.debug("%s %s -> %s (%d ms)", request.method, path, response.status_code, (time.monotonic() - t0) * 1000)
        return response


@asynccontextmanager
async def lifespan(app: FastAPI):
    configure_logging()
    env = db.init()
    from app.services.backup import remove_plaintext_leftovers
    remove_plaintext_leftovers()
    log.info("Finance Manager %s starting (environment: %s)", APP_VERSION, env.name)
    from app.jobs.worker import worker
    worker.start()
    from app.services.scheduler import scheduler
    scheduler.start()
    yield
    scheduler.stop()
    worker.stop()
    db.shutdown()
    log.info("Finance Manager stopped")


def create_app() -> FastAPI:
    app = FastAPI(title="Finance Manager", version=APP_VERSION, docs_url=None, redoc_url=None, openapi_url=None,
                  lifespan=lifespan)
    app.add_middleware(SecurityMiddleware)
    from app.api import admin, analytics, auth, core, imports, wealth_api
    for r in (auth.router, core.router, imports.router, analytics.router, wealth_api.router, admin.router):
        app.include_router(r, prefix="/api")

    @app.exception_handler(ValueError)
    async def value_error(_req: Request, exc: ValueError):
        return JSONResponse({"detail": str(exc)[:500]}, status_code=400)

    @app.exception_handler(Exception)
    async def unhandled(_req: Request, exc: Exception):
        log.error("unhandled %s", type(exc).__name__, exc_info=log.isEnabledFor(logging.DEBUG))
        return JSONResponse({"detail": f"Internal error ({type(exc).__name__}). Details are in the local log."},
                            status_code=500)

    index = FRONTEND_DIST / "index.html"

    @app.get("/{full_path:path}", include_in_schema=False)
    async def spa(full_path: str):
        if full_path.startswith("api/"):
            return JSONResponse({"detail": "Not found"}, status_code=404)
        if full_path:
            candidate = (FRONTEND_DIST / full_path).resolve()
            if FRONTEND_DIST.resolve() in candidate.parents and candidate.is_file():
                headers = {"Cache-Control": "public, max-age=31536000, immutable"} if "/assets/" in f"/{full_path}" else {}
                return FileResponse(candidate, headers=headers)
        if index.exists():
            return FileResponse(index, headers={"Cache-Control": "no-cache"})
        return JSONResponse({"detail": "Frontend not built. Run Repair Finance Manager."}, status_code=503)

    return app


app = create_app()
