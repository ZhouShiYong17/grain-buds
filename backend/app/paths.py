"""Filesystem locations. Keep FinanceData independent from disposable builds.

Layout (installation root FinanceData, override with FM_DATA_DIR):
    keys/            DPAPI-protected key material (per environment)
    personal/        personal environment (finance.db, statements/, backups/, exports/, tmp/)
    demo/            isolated demo environment (same layout)
    logs/            application logs (never contain statement contents)
    runtime/         private Ollama runtime + models
    runtime.json     running instance info (pid, port)
"""
from __future__ import annotations

import os
from pathlib import Path

APP_NAME = "FinanceManager"
APP_DISPLAY_NAME = "Finance Manager"
APP_VERSION = "1.0.0"
# The browser address. Passkeys belong to a host name, and every local web app shares plain "localhost", so the app uses
# its own name under it. Browsers resolve *.localhost to this computer without any DNS or hosts entry.
APP_HOST = "grainbuds.localhost"

ENVIRONMENTS = ("personal", "demo")

BACKEND_DIR = Path(__file__).resolve().parent.parent
PROJECT_DIR = BACKEND_DIR.parent
FRONTEND_DIST = PROJECT_DIR / "frontend" / "dist"
MIGRATIONS_DIR = BACKEND_DIR / "migrations"


def data_root() -> Path:
    override = os.environ.get("FM_DATA_DIR")
    if override:
        root = Path(override)
    else:
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        profile = Path(base) / APP_NAME
        root = PROJECT_DIR / "FinanceData"
        # Preserve earlier deployments. Never silently choose between two ledgers.
        if (profile / "personal" / "finance.db").exists():
            if (root / "personal" / "finance.db").exists():
                raise RuntimeError("Multiple personal databases found. Check FinanceData and the Windows profile.")
            root = profile
    root.mkdir(parents=True, exist_ok=True)
    return root


def env_dir(env: str) -> Path:
    if env not in ENVIRONMENTS:
        raise ValueError(f"unknown environment {env!r}")
    d = data_root() / env
    for sub in ("statements", "backups", "exports", "tmp"):
        (d / sub).mkdir(parents=True, exist_ok=True)
    return d


def keys_dir() -> Path:
    d = data_root() / "keys"
    d.mkdir(parents=True, exist_ok=True)
    return d


def logs_dir() -> Path:
    d = data_root() / "logs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def runtime_dir() -> Path:
    d = data_root() / "runtime"
    d.mkdir(parents=True, exist_ok=True)
    return d


def runtime_file() -> Path:
    return data_root() / "runtime.json"


def safe_child(base: Path, name: str) -> Path:
    """Resolve `name` under `base`, rejecting path traversal."""
    candidate = (base / name).resolve()
    base_r = base.resolve()
    if base_r != candidate and base_r not in candidate.parents:
        raise ValueError("path traversal rejected")
    return candidate
