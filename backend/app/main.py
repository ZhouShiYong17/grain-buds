"""FastAPI application: security middleware, API routers, static frontend."""
from __future__ import annotations

import logging
import logging.handlers
import secrets
import threading
import time
from contextlib import asynccontextmanager
from urllib.parse import urlparse

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from starlette.middleware.base import BaseHTTPMiddleware

from app import db
from app.paths import APP_VERSION, FRONTEND_DIST, logs_dir

log = logging.getLogger("fm")
SESSION_TOKEN = secrets.token_urlsafe(32)
ALLOWED_HOSTS = {"127.0.0.1", "localhost"}
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
LOCK_EXEMPT = {"/api/health", "/api/session", "/api/unlock"}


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
    """Loopback-only Host check (DNS-rebinding defence), same-origin + token for state changes,
    app lock, strict security headers. Request bodies and query strings are never logged."""

    async def dispatch(self, request: Request, call_next):
        host = (request.headers.get("host") or "").rsplit(":", 1)[0].strip("[]").lower()
        if host not in ALLOWED_HOSTS:
            return JSONResponse({"detail": "Host not allowed"}, status_code=400)
        path = request.url.path
        if path == "/api/system/shutdown" and request.method == "POST":
            import os
            key = os.environ.get("FM_SHUTDOWN_KEY", "")
            if key and secrets.compare_digest(request.headers.get("x-fm-shutdown", ""), key):
                srv = getattr(request.app.state, "uvicorn_server", None)
                if srv is not None:
                    srv.should_exit = True
                return JSONResponse({"stopping": True})
            return JSONResponse({"detail": "Forbidden"}, status_code=403)
        if path.startswith("/api/"):
            origin = request.headers.get("origin")
            if origin:
                o = urlparse(origin)
                if (o.hostname or "").lower() not in ALLOWED_HOSTS:
                    return JSONResponse({"detail": "Cross-origin request blocked"}, status_code=403)
            if request.method not in SAFE_METHODS and path not in ("/api/session",):
                if not secrets.compare_digest(request.headers.get("x-fm-token", ""), SESSION_TOKEN):
                    return JSONResponse({"detail": "Missing or invalid session token"}, status_code=403)
            expected = request.headers.get("x-fm-environment")
            if expected and expected != db.get_env().name and path != "/api/session":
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
    from app.api import admin, analytics, core, imports, wealth_api
    for r in (core.router, imports.router, analytics.router, wealth_api.router, admin.router):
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
