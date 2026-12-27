"""Environment + database management.

Two fully isolated environments ("personal", "demo"), each with its own SQLCipher database,
encryption keys, statement store and backups. Only one is active at a time.
"""
from __future__ import annotations

import contextlib
import json
import logging
import threading
from pathlib import Path
from typing import Iterator

import sqlcipher3
from alembic import command
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, event, text
from sqlalchemy.pool import QueuePool
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from app.paths import ENVIRONMENTS, MIGRATIONS_DIR, data_root, env_dir
from app.security.crypto import get_key

log = logging.getLogger("fm.db")

# Serialises import finalisation, dedupe, transfer matching and bulk rewrites so concurrent
# imports can never create duplicate canonical events (acceptance test 27).
write_lock = threading.RLock()
_state_lock = threading.RLock()


def make_engine(db_path: Path, key: bytes) -> Engine:
    key_hex = key.hex()

    def creator():
        conn = sqlcipher3.connect(str(db_path), check_same_thread=False, timeout=30)
        conn.execute(f"PRAGMA key = \"x'{key_hex}'\"")
        return conn

    engine = create_engine("sqlite://", module=sqlcipher3, creator=creator, poolclass=QueuePool,
                           pool_size=10, max_overflow=10)

    @event.listens_for(engine, "connect")
    def _pragmas(dbapi_conn, _rec):  # pragma: no cover - trivial
        cur = dbapi_conn.cursor()
        cur.execute("PRAGMA foreign_keys=ON")
        cur.execute("PRAGMA journal_mode=WAL")
        cur.execute("PRAGMA synchronous=NORMAL")
        cur.execute("PRAGMA busy_timeout=30000")
        cur.execute("PRAGMA temp_store=MEMORY")
        cur.close()

    return engine


class Environment:
    def __init__(self, name: str):
        self.name = name
        self.dir = env_dir(name)
        self.db_path = self.dir / "finance.db"
        self.db_key = get_key(name, "db")
        self.file_key = get_key(name, "files")
        self.engine = make_engine(self.db_path, self.db_key)
        self.SessionLocal = sessionmaker(bind=self.engine, expire_on_commit=False, autoflush=False)
        self.migration_info: dict = {}

    @property
    def statements_dir(self) -> Path:
        return self.dir / "statements"

    @property
    def backups_dir(self) -> Path:
        return self.dir / "backups"

    @property
    def exports_dir(self) -> Path:
        return self.dir / "exports"

    @property
    def tmp_dir(self) -> Path:
        return self.dir / "tmp"

    def dispose(self) -> None:
        self.engine.dispose()


_env: Environment | None = None


def alembic_config() -> Config:
    cfg = Config()
    cfg.set_main_option("script_location", str(MIGRATIONS_DIR))
    return cfg


def schema_head() -> str | None:
    return ScriptDirectory.from_config(alembic_config()).get_current_head()


def current_revision(engine: Engine) -> str | None:
    with engine.connect() as conn:
        return MigrationContext.configure(conn).get_current_revision()


def migrate(env: Environment) -> dict:
    """Apply pending migrations; takes a verified backup first when upgrading existing data."""
    head = schema_head()
    current = current_revision(env.engine)
    info = {"from": current, "to": head, "backup": None, "applied": False}
    if current != head:
        if current is not None:
            from app.services.backup import create_local_snapshot  # lazy: avoids import cycle
            rec = create_local_snapshot(env, kind="pre_migration", note=f"before upgrade {current} -> {head}",
                                        record=False)
            info["backup"] = rec["file_name"]
        cfg = alembic_config()
        with env.engine.begin() as conn:
            cfg.attributes["connection"] = conn
            command.upgrade(cfg, "head")
        info["applied"] = True
        log.info("database migrated %s -> %s", current, head)
    return info


def _active_env_file() -> Path:
    return data_root() / "active_env.json"


def read_active_env_name() -> str:
    try:
        name = json.loads(_active_env_file().read_text("utf-8")).get("env", "personal")
        return name if name in ENVIRONMENTS else "personal"
    except Exception:
        return "personal"


def open_environment(name: str) -> Environment:
    env = Environment(name)
    env.migration_info = migrate(env)
    from app.seed import seed_defaults  # lazy
    with env.SessionLocal() as s:
        seed_defaults(s)
        from app.ai.preference import apply_preference
        apply_preference(s, name)
        s.commit()
    return env


def init(name: str | None = None) -> Environment:
    global _env
    with _state_lock:
        if _env is not None:
            _env.dispose()
        _env = open_environment(name or read_active_env_name())
        _active_env_file().write_text(json.dumps({"env": _env.name}), "utf-8")
        return _env


def switch_environment(name: str) -> Environment:
    if name not in ENVIRONMENTS:
        raise ValueError("unknown environment")
    with write_lock:
        return init(name)


def get_env() -> Environment:
    if _env is None:
        return init()
    return _env


def shutdown() -> None:
    global _env
    with _state_lock:
        if _env is not None:
            _env.dispose()
            _env = None


@contextlib.contextmanager
def session_scope() -> Iterator[Session]:
    s = get_env().SessionLocal()
    try:
        yield s
        s.commit()
    except Exception:
        s.rollback()
        raise
    finally:
        s.close()


def get_session() -> Iterator[Session]:
    """FastAPI dependency."""
    s = get_env().SessionLocal()
    try:
        yield s
    finally:
        s.close()


def integrity_check(engine: Engine) -> str:
    with engine.connect() as conn:
        return conn.execute(text("PRAGMA integrity_check")).scalar() or "unknown"
