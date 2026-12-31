"""Process entry point: binds the loopback interface only, picks a free port, enforces a single instance,
writes runtime.json (port/pid/shutdown key) for the launcher, and shuts down gracefully."""
from __future__ import annotations

import argparse
import errno
import json
import os
import secrets
import socket
import sys
import time
from pathlib import Path

PREFERRED_PORT = 8765
PORT_RANGE = range(8765, 8800)


def _ensure_streams() -> None:
    # pythonw.exe has no console: give libraries harmless streams instead of None.
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")  # noqa: SIM115
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")  # noqa: SIM115


def _bind(family: int, host: str, port: int) -> socket.socket:
    listener = socket.socket(family, socket.SOCK_STREAM)
    try:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        if family == socket.AF_INET6:
            listener.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        listener.bind((host, port))
        return listener
    except OSError:
        listener.close()
        raise


def reserve_listeners(preferred: int | None) -> list[socket.socket]:
    """Hold the loopback port until Uvicorn takes it, including during database startup.

    Browsers resolve APP_HOST to ::1 as well as 127.0.0.1, so both are held. Otherwise another program could
    answer on the same origin and collect the passkey response."""
    candidates = ([preferred] if preferred else []) + list(PORT_RANGE)
    for port in dict.fromkeys(candidates):
        try:
            v4 = _bind(socket.AF_INET, "127.0.0.1", port)
        except OSError:
            continue
        try:
            return [v4, _bind(socket.AF_INET6, "::1", port)]
        except OSError as exc:
            if exc.errno in (errno.EADDRNOTAVAIL, errno.EAFNOSUPPORT):
                return [v4]  # IPv6 is disabled on this computer
            v4.close()
    raise RuntimeError("No free local port between 8765 and 8799")


def healthy(port: int, timeout: float = 1.5) -> bool:
    import httpx
    try:
        r = httpx.get(f"http://127.0.0.1:{port}/api/health", timeout=timeout, trust_env=False)
        return r.status_code == 200 and r.json().get("version") is not None
    except Exception:  # noqa: BLE001
        return False


def read_runtime() -> dict | None:
    from app.paths import runtime_file
    p = runtime_file()
    try:
        return json.loads(p.read_text("utf-8"))
    except Exception:  # noqa: BLE001
        return None


def pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    import ctypes
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    h = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return False
    code = ctypes.c_ulong()
    ctypes.windll.kernel32.GetExitCodeProcess(h, ctypes.byref(code))
    ctypes.windll.kernel32.CloseHandle(h)
    return code.value == 259  # STILL_ACTIVE


def existing_instance() -> dict | None:
    rt = read_runtime()
    if rt and pid_alive(int(rt.get("pid", 0))) and healthy(int(rt.get("port", 0))):
        return rt
    return None


def main(argv: list[str] | None = None) -> int:
    _ensure_streams()
    ap = argparse.ArgumentParser(description="Finance Manager server")
    ap.add_argument("--port", type=int, default=int(os.environ.get("FM_PORT", PREFERRED_PORT)))
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args(argv)

    rt = existing_instance()
    if rt:
        print(f"Already running at {rt['url']}")
        return 0

    from app.paths import runtime_file
    listeners = reserve_listeners(args.port)
    try:
        return _serve(listeners, runtime_file(), args.verbose)
    finally:
        for listener in listeners:
            listener.close()


def _serve(listeners: list[socket.socket], rf: Path, verbose: bool) -> int:
    port = listeners[0].getsockname()[1]
    shutdown_key = secrets.token_urlsafe(24)
    os.environ["FM_SHUTDOWN_KEY"] = shutdown_key
    setup_key = secrets.token_urlsafe(24)  # lets only the page opened by the launcher create the first passkey
    os.environ["FM_SETUP_KEY"] = setup_key

    import uvicorn

    from app import db
    from app.main import app, configure_logging
    from app.paths import APP_HOST
    configure_logging(verbose)
    db.init()  # fail here, where the launcher can show the reason; inside Uvicorn it would only reach the log
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_config=None, access_log=False, proxy_headers=False,
                            server_header=False, date_header=False, timeout_graceful_shutdown=8, ws="none")
    server = uvicorn.Server(config)
    app.state.uvicorn_server = server
    url = f"http://{APP_HOST}:{port}/"
    rf.write_text(json.dumps({"pid": os.getpid(), "port": port, "url": url, "started_at": time.time(),
                              "shutdown_key": shutdown_key, "setup_key": setup_key, "executable": sys.executable}), "utf-8")
    try:
        server.run(sockets=listeners)
    finally:
        try:
            cur = read_runtime()
            if cur and cur.get("pid") == os.getpid():
                rf.unlink(missing_ok=True)
        except Exception:  # noqa: BLE001
            pass
    return 0


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    raise SystemExit(main())
