"""Backups.

Local snapshot (.fmdb): consistent copy via the SQLite backup API, still SQLCipher-encrypted with the
  environment key (DPAPI-protected) — fast, automatic, usable only under this Windows account.
Portable backup (.fmbackup): plaintext export (sqlcipher_export) + optional decrypted originals, zipped
  and encrypted with a user password (scrypt + AES-256-GCM) — restorable on any computer.
Unencrypted ledger data is only ever held in memory: temporary files on disk are always encrypted.
Restores are verified in a scratch location first; the live database is replaced only after every check
passes, and a pre-restore snapshot is always taken."""
from __future__ import annotations

import io
import json
import os
import secrets
import shutil
import sqlite3
import time
import threading
from tempfile import TemporaryDirectory
import zipfile
from datetime import datetime, timedelta
from pathlib import Path

import sqlcipher3
from sqlalchemy import select

from app.paths import APP_VERSION
from app.security.crypto import (
    decrypt_bytes, encrypt_bytes, password_decrypt, password_encrypt, sha256_bytes,
)

COUNT_TABLES = ["accounts", "transactions", "statements", "categories", "classification_rules", "merchants",
                "budgets", "goals", "holdings", "review_items", "transaction_relationships"]
LOCK_SETTINGS = ("lock_enabled", "lock_password_hash")
_restore_tokens: dict[str, dict] = {}


def _connect_encrypted(path: Path, key: bytes):
    c = sqlcipher3.connect(str(path), timeout=30)
    c.execute(f"PRAGMA key = \"x'{key.hex()}'\"")
    c.execute("PRAGMA temp_store=MEMORY")  # large sorts would otherwise spill unencrypted rows to disk
    return c


def _copy_database(src, dst, skip: tuple[str, ...] = ()) -> None:
    """Copy schema and rows between connections. sqlcipher_export() can do this too, but its unencrypted side has to be
    a file, and sqlcipher3 cannot serialize a database held in memory."""
    objects = src.execute("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL").fetchall()
    objects = [o for o in objects if o[1] not in skip and o[2] not in skip and not o[1].startswith("sqlite_")]
    for kind, name, _table, sql in objects:
        if kind != "table":
            continue
        dst.execute(sql)
        q = '"' + name.replace('"', '""') + '"'
        rows = src.execute(f"SELECT * FROM {q}")  # noqa: S608 - names from sqlite_master
        marks = ",".join("?" * len(rows.description))
        dst.executemany(f"INSERT INTO {q} VALUES({marks})", rows)  # noqa: S608
    if src.execute("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").fetchone():
        dst.execute("DELETE FROM sqlite_sequence")
        dst.executemany("INSERT INTO sqlite_sequence VALUES(?,?)",
                        [r for r in src.execute("SELECT name, seq FROM sqlite_sequence") if r[0] not in skip])
    for kind, _name, _table, sql in objects:
        if kind != "table":
            dst.execute(sql)
    dst.commit()


def _open_plain(data: bytes) -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.deserialize(data)
    return conn


def remove_plaintext_leftovers() -> None:
    """Earlier versions wrote unencrypted temporary files, and a crash could leave them behind."""
    from app.paths import ENVIRONMENTS, env_dir
    for name in ENVIRONMENTS:
        tmp = env_dir(name) / "tmp"
        for f in tmp.glob("export-*.sqlite"):
            _secure_delete(f)
        for pattern in ("preview-*", "restore-*"):
            for d in tmp.glob(pattern):
                for f in d.rglob("*"):
                    if f.is_file():
                        _secure_delete(f)
                shutil.rmtree(d, ignore_errors=True)


def _ts() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S-%f")


def _schema_version(conn) -> str | None:
    try:
        row = conn.execute("SELECT version_num FROM alembic_version").fetchone()
        return row[0] if row else None
    except Exception:
        return None


def _counts(conn) -> dict:
    out = {}
    for t in COUNT_TABLES:
        try:
            out[t] = conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]  # noqa: S608 - constant names
        except Exception:
            out[t] = None
    try:
        row = conn.execute("SELECT COALESCE(SUM(base_amount_minor),0), MIN(txn_date), MAX(txn_date) FROM transactions "
                           "WHERE deleted_at IS NULL").fetchone()
        out["checksum_base_minor"], out["first_date"], out["last_date"] = row
    except Exception:
        pass
    return out


def _secure_delete(p: Path) -> None:
    try:
        if p.exists():
            size = p.stat().st_size
            with open(p, "r+b") as fh:
                fh.write(secrets.token_bytes(min(size, 1 << 20)))
            p.unlink()
    except Exception:
        try:
            p.unlink()
        except Exception:
            pass


def create_local_snapshot(env, kind: str = "manual", note: str | None = None, record: bool = True) -> dict:
    dest = env.backups_dir / f"{kind}-{_ts()}.fmdb"
    include_files = kind in ("pre_destructive", "pre_restore")
    # Publish only a complete, verified snapshot to the backup list.
    with TemporaryDirectory(dir=env.backups_dir, prefix="snapshot-") as tmp:
        staged = Path(tmp) / "pending.db"
        _snapshot_copy(env, staged, include_files)
        version, counts = _verify_snapshot(staged, env.db_key, include_files)
        os.replace(staged, dest)
    info = {"file_name": dest.name, "size_bytes": dest.stat().st_size, "sha256": sha256_bytes(dest.read_bytes()),
            "schema_version": version, "kind": kind, "verified": True, "counts": counts, "note": note}
    if record and version is not None:
        from app.models import BackupRecord
        with env.SessionLocal() as s:
            s.add(BackupRecord(kind=kind, file_name=dest.name, size_bytes=info["size_bytes"], sha256=info["sha256"],
                               schema_version=version, verified=True, includes_statements=include_files, note=note))
            s.commit()
        apply_retention(env)
    return info


def _snapshot_copy(env, dest, include_files):
    src = _connect_encrypted(env.db_path, env.db_key)
    dst = _connect_encrypted(dest, env.db_key)
    try:
        src.backup(dst)
        if include_files:
            # The snapshot itself is encrypted. Keep original bytes inside it, independent
            # of the live statements directory and its file key.
            dst.execute("CREATE TABLE snapshot_originals(name TEXT PRIMARY KEY, payload BLOB, digest TEXT)")
            for f in env.statements_dir.glob("*.bin"):
                payload = decrypt_bytes(env.file_key, f.read_bytes())
                dst.execute("INSERT INTO snapshot_originals VALUES(?,?,?)", (f.name, payload, sha256_bytes(payload)))
            dst.commit()
    finally:
        dst.close()
        src.close()


def _verify_snapshot(dest, key, include_files):
    v = _connect_encrypted(dest, key)
    try:
        ok = v.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        if include_files:
            for name, payload, digest in v.execute("SELECT * FROM snapshot_originals"):
                if sha256_bytes(payload) != digest:
                    ok = False
            if v.execute("SELECT 1 FROM statements WHERE stored_path IS NOT NULL AND stored_path NOT IN "
                         "(SELECT name FROM snapshot_originals) LIMIT 1").fetchone():
                ok = False
        version = _schema_version(v)
        counts = _counts(v)
    finally:
        v.close()
    if not ok:
        dest.unlink(missing_ok=True)
        raise RuntimeError("backup verification failed (integrity check)")
    return version, counts


def apply_retention(env) -> int:
    from app.models import BackupRecord
    from app.services.settings import get_section
    with env.SessionLocal() as s:
        keep = int(get_section(s, "data").get("backup_retention_count", 14))
        autos = s.scalars(select(BackupRecord).where(BackupRecord.kind == "auto").order_by(BackupRecord.created_at.desc())).all()
        removed = 0
        for rec in autos[keep:]:
            (env.backups_dir / rec.file_name).unlink(missing_ok=True)
            s.delete(rec)
            removed += 1
        s.commit()
    return removed


def auto_backup_if_due(env) -> dict | None:
    from app.models import BackupRecord
    from app.services.settings import get_section
    with env.SessionLocal() as s:
        hours = int(get_section(s, "data").get("backup_frequency_hours", 24))
        if hours <= 0:
            return None
        last = s.scalar(select(BackupRecord).where(BackupRecord.kind.in_(("auto", "manual")))
                        .order_by(BackupRecord.created_at.desc()))
        has_data = s.execute(select(1).select_from(__import__("app.models", fromlist=["Transaction"]).Transaction).limit(1)).first()
    if not has_data:
        return None
    if last and datetime.utcnow() - last.created_at < timedelta(hours=hours):
        return None
    return create_local_snapshot(env, "auto", "scheduled automatic backup")


def _decrypt_to_memory(path: Path, key: bytes, skip: tuple[str, ...] = ()) -> sqlite3.Connection:
    src = _connect_encrypted(path, key)
    try:
        src.execute("BEGIN")  # one consistent view of the live database
        plain = sqlite3.connect(":memory:")
        _copy_database(src, plain, skip)
        return plain
    finally:
        src.close()


def create_portable_backup(env, password: str, include_statements: bool = True, dest_dir: Path | None = None) -> dict:
    pc = _decrypt_to_memory(env.db_path, env.db_key)
    try:
        # Consent on one computer must not authorise external processing elsewhere.
        pc.execute("UPDATE ai_provider_state SET enabled=0, external_consent=0")
        # The app password belongs to this installation; the backup has its own password.
        for (value,) in pc.execute("SELECT value FROM app_settings WHERE key='privacy'").fetchall():
            privacy = {k: v for k, v in (json.loads(value) or {}).items() if k not in LOCK_SETTINGS}
            pc.execute("UPDATE app_settings SET value=? WHERE key='privacy'", (json.dumps(privacy),))
        pc.commit()
        if pc.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise RuntimeError("export integrity check failed")
        counts, version = _counts(pc), _schema_version(pc)
        db_bytes = pc.serialize()
    finally:
        pc.close()
    buf = io.BytesIO()
    statements = []
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("finance.sqlite", db_bytes)
        if include_statements:
            for f in sorted(env.statements_dir.glob("*.bin")):
                try:
                    data = decrypt_bytes(env.file_key, f.read_bytes())
                except Exception as exc:
                    raise ValueError("Cannot read an encrypted original. Portable backup cancelled.") from exc
                z.writestr(f"statements/{f.name}", data)
                statements.append(f.name)
        manifest = {"format": "finance-manager-portable-backup", "format_version": 1, "app_version": APP_VERSION,
                    "schema_version": version, "created_at": datetime.now().isoformat(timespec="seconds"),
                    "environment": env.name, "db_sha256": sha256_bytes(db_bytes), "counts": counts,
                    "statements": statements, "includes_statements": include_statements,
                    "excludes": ["AI provider API keys", "application lock password", "encryption keys"]}
        z.writestr("manifest.json", json.dumps(manifest, indent=2, default=str))
    blob = password_encrypt(password, buf.getvalue())
    target_dir = Path(dest_dir) if dest_dir else env.backups_dir
    target_dir.mkdir(parents=True, exist_ok=True)
    dest = target_dir / f"FinanceManager-{env.name}-{_ts()}.fmbackup"
    dest.write_bytes(blob)
    from app.models import BackupRecord
    with env.SessionLocal() as s:
        s.add(BackupRecord(kind="portable", file_name=str(dest) if dest_dir else dest.name, size_bytes=len(blob),
                           sha256=sha256_bytes(blob), schema_version=version, includes_statements=include_statements,
                           verified=True, note="password-protected portable backup"))
        s.commit()
    return {"file": str(dest), "file_name": dest.name, "size_bytes": len(blob), "counts": counts, "schema_version": version}


def _open_backup(env, blob: bytes, password: str | None, scratch: Path) -> tuple[bytes, dict[str, bytes], dict, str]:
    """Return (unencrypted database, unencrypted originals by name, manifest, kind). `scratch` only gets encrypted files."""
    if blob.startswith(b"FMBAK1"):
        if not password:
            raise ValueError("password required for this backup")
        data = password_decrypt(password, blob)
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            for name in z.namelist():
                if name.startswith("/") or ".." in name.replace("\\", "/").split("/"):
                    raise ValueError("unsafe path in backup archive")
            manifest = json.loads(z.read("manifest.json"))
            db = z.read("finance.sqlite")
            if sha256_bytes(db) != manifest.get("db_sha256"):
                raise ValueError("backup database checksum mismatch — file is corrupted")
            originals = {Path(name).name: z.read(name) for name in z.namelist()
                         if name.startswith("statements/") and name.endswith(".bin")}
        return db, originals, manifest, "portable"
    # local encrypted snapshot (same Windows account / environment key)
    snap = scratch / "snapshot.fmdb"
    snap.write_bytes(blob)
    conn = _connect_encrypted(snap, env.db_key)
    try:
        originals = {}
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='snapshot_originals'").fetchone():
            for name, payload, digest in conn.execute("SELECT * FROM snapshot_originals"):
                if Path(name).name != name or not name.endswith(".bin") or sha256_bytes(payload) != digest:
                    raise ValueError("invalid snapshot original")
                originals[name] = bytes(payload)
        plain = _decrypt_to_memory(snap, env.db_key, skip=("snapshot_originals",))
        db = plain.serialize()
        plain.close()
    except Exception as exc:
        raise ValueError("this snapshot cannot be opened with this environment's key") from exc
    finally:
        conn.close()
    return db, originals, {"format": "local-snapshot", "statements": list(originals)}, "snapshot"


def preview_restore(env, blob: bytes, password: str | None = None) -> dict:
    # Never leave plaintext behind while waiting for a user decision.
    with TemporaryDirectory(dir=env.tmp_dir, prefix="preview-") as tmp:
        return _preview(env, *_open_backup(env, blob, password, Path(tmp)))


_RESTORE_TTL = 900


def discard_previews(env):
    for token, info in list(_restore_tokens.items()):
        if info["env"] is env:
            _restore_tokens.pop(token, None)


def _preview(env, db_bytes, originals, manifest, kind):
    pc = _open_plain(db_bytes)
    try:
        integrity = pc.execute("PRAGMA integrity_check").fetchone()[0]
        counts, version = _counts(pc), _schema_version(pc)
    finally:
        pc.close()
    from app.db import schema_head
    head = schema_head()
    token = secrets.token_urlsafe(16)
    if integrity == "ok" and version is not None:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("finance.sqlite", db_bytes)
            for name, payload in originals.items():
                archive.writestr("statements/" + name, payload)
        _restore_tokens[token] = {"archive": encrypt_bytes(env.file_key, buf.getvalue()),
                                  "created": time.monotonic(), "env": env}
        timer = threading.Timer(_RESTORE_TTL, _restore_tokens.pop, args=(token, None))
        timer.daemon = True
        timer.start()
    with env.SessionLocal() as s:
        from sqlalchemy import text
        cur_counts = {t: s.execute(text(f"SELECT COUNT(*) FROM {t}")).scalar() for t in ("accounts", "transactions", "statements")}  # noqa: S608
    return {"token": token, "kind": kind, "integrity": integrity, "schema_version": version, "app_schema": head,
            "compatible": integrity == "ok" and version is not None, "needs_upgrade": version != head,
            "counts": counts, "current_counts": cur_counts, "manifest": {k: v for k, v in manifest.items() if k != "statements"},
            "statement_files": len(manifest.get("statements") or [])}


def _encrypt_into(db_bytes: bytes, target: Path, key: bytes) -> None:
    plain, conn = _open_plain(db_bytes), _connect_encrypted(target, key)
    try:
        _copy_database(plain, conn)
    finally:
        conn.close()
        plain.close()


def restore(token: str, target: str = "current") -> dict:
    """target='current' replaces the active environment's data (after a pre-restore snapshot);
    target='test' restores into an isolated verification environment and returns its totals."""
    from app import db
    if not isinstance(token, str) or target not in ("test", "current"):
        raise ValueError("invalid restore target")
    with db.write_lock:
        info = _restore_tokens.pop(token, None)
        env = db.get_env()
        if not info or info["env"] is not env or time.monotonic() - info["created"] >= _RESTORE_TTL:
            raise ValueError("restore session expired or environment changed — check the backup again")
        with TemporaryDirectory(dir=env.tmp_dir, prefix="restore-") as tmp:
            scratch = Path(tmp)
            with zipfile.ZipFile(io.BytesIO(decrypt_bytes(env.file_key, info["archive"]))) as archive:
                db_bytes = archive.read("finance.sqlite")
                originals = {Path(n).name: archive.read(n) for n in archive.namelist() if n.startswith("statements/")}
            if target == "test":
                return _restore_to_test(scratch, db_bytes)
            pre = create_local_snapshot(env, "pre_restore", "automatic snapshot before restore")
            staged = env.dir / f"finance.restore-{secrets.token_hex(4)}.db"
            _encrypt_into(db_bytes, staged, env.db_key)
            chk = _connect_encrypted(staged, env.db_key)
            try:
                if chk.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                    raise RuntimeError("restored database failed integrity check")
                counts = _counts(chk)
            finally:
                chk.close()
            from app.services.settings import get_section, set_section
            with env.SessionLocal() as s:
                lock = {k: get_section(s, "privacy").get(k) for k in LOCK_SETTINGS}
            name = env.name
            db.shutdown()
            aside = env.dir / f"finance.before-restore-{_ts()}.db"
            moved, installed = [], []
            try:
                for suffix in ("", "-wal", "-shm"):
                    p = Path(str(env.db_path) + suffix)
                    if p.exists():
                        dst = Path(str(aside) + suffix)
                        os.replace(p, dst)
                        moved.append((dst, p))
                os.replace(staged, env.db_path)
                installed.append(env.db_path)
                for original, payload in originals.items():
                    dest = env.statements_dir / original
                    if dest.exists():
                        old = scratch / ("previous-" + original)
                        os.replace(dest, old)
                        moved.append((old, dest))
                    installed.append(dest)
                    dest.write_bytes(encrypt_bytes(env.file_key, payload))
                new_env = db.init(name)
                from app.services import ledger
                with new_env.SessionLocal() as s:
                    ledger.rebuild_all(s)
                    # Keep this installation's app password (or lack of one). Older portable backups and local
                    # snapshots still carry the one that was set when they were made.
                    set_section(s, "privacy", lock)
                    from app.services.settings import audit
                    audit(s, "restore", "backup", None, {"pre_restore_snapshot": pre["file_name"]})
                    s.commit()
            except Exception:
                db.shutdown()
                if installed:
                    for suffix in ("-wal", "-shm"):
                        Path(str(env.db_path) + suffix).unlink(missing_ok=True)
                for p in installed:
                    p.unlink(missing_ok=True)
                for dst, p in reversed(moved):
                    os.replace(dst, p)
                db.init(name)
                raise
            finally:
                staged.unlink(missing_ok=True)
            for dst, _p in moved:
                _secure_delete(dst)
            return {"restored": True, "counts": counts, "pre_restore_snapshot": pre["file_name"],
                    "migration": new_env.migration_info}


def _restore_to_test(scratch: Path, db_bytes: bytes) -> dict:
    """Restore into a separate, temporary environment and compute verification totals."""
    from app.db import Environment, migrate
    from app.services import ledger
    from app.services.analytics import Filters, totals
    root = scratch / "restore_test"
    root.mkdir(parents=True)
    test_db = root / "finance.db"
    key = secrets.token_bytes(32)
    _encrypt_into(db_bytes, test_db, key)

    class _TestEnv(Environment):
        def __init__(self):  # noqa: D401 - lightweight isolated environment
            from app.db import make_engine
            from sqlalchemy.orm import sessionmaker
            self.name, self.dir, self.db_path, self.db_key = "restore_test", root, test_db, key
            self.file_key = key
            (root / "backups").mkdir(exist_ok=True)
            self.engine = make_engine(test_db, key)
            self.SessionLocal = sessionmaker(bind=self.engine, expire_on_commit=False, autoflush=False)
    tenv = _TestEnv()
    try:
        migrate(tenv)
        with tenv.SessionLocal() as s:
            ledger.rebuild_all(s)
            s.commit()
            from sqlalchemy import func
            from app.models import Transaction, TransactionRelationship
            first = s.scalar(select(func.min(Transaction.txn_date)))
            last = s.scalar(select(func.max(Transaction.txn_date)))
            tot = totals(s, Filters(start=first, end=last)) if first else {}
            rels = s.scalar(select(func.count()).select_from(TransactionRelationship))
            txns = s.scalar(select(func.count()).select_from(Transaction).where(Transaction.deleted_at.is_(None)))
        return {"restored": True, "target": "test", "transactions": txns, "relationships": rels, "totals": tot,
                "period": [str(first), str(last)]}
    finally:
        tenv.engine.dispose()
        shutil.rmtree(root, ignore_errors=True)


def list_backups(env) -> list[dict]:
    from app.models import BackupRecord
    with env.SessionLocal() as s:
        rows = s.scalars(select(BackupRecord).order_by(BackupRecord.created_at.desc())).all()
        out = []
        for r in rows:
            p = Path(r.file_name) if os.path.isabs(r.file_name) else env.backups_dir / r.file_name
            out.append({"id": r.id, "kind": r.kind, "file_name": Path(r.file_name).name, "size_bytes": r.size_bytes,
                        "created_at": r.created_at.isoformat(), "schema_version": r.schema_version,
                        "verified": r.verified, "exists": p.exists(), "includes_statements": r.includes_statements,
                        "note": r.note})
        known = {Path(o["file_name"]).name for o in out}
        for f in sorted(env.backups_dir.glob("*.fm*"), reverse=True):
            if f.name not in known:
                out.append({"id": None, "kind": f.name.split("-")[0], "file_name": f.name, "size_bytes": f.stat().st_size,
                            "created_at": datetime.fromtimestamp(f.stat().st_mtime).isoformat(), "exists": True,
                            "verified": None, "note": "unrecorded file"})
        return out


def export_all_csv(env) -> tuple[str, bytes]:
    """Full data export (UNENCRYPTED CSV files in a zip) for portability. Returns (file name, content)."""
    import csv
    buf = io.BytesIO()
    conn = _connect_encrypted(env.db_path, env.db_key)
    try:
        conn.execute("BEGIN")  # one consistent view across tables
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
            for t in tables:
                cur = conn.execute(f'SELECT * FROM "{t}"')  # noqa: S608 - names from sqlite_master
                cols = [d[0] for d in cur.description]
                sio = io.StringIO()
                w = csv.writer(sio)
                w.writerow(cols)
                for row in cur:
                    w.writerow([_safe_cell(v) for v in row])
                z.writestr(f"{t}.csv", sio.getvalue())
        return f"FinanceManager-data-export-{_ts()}.zip", buf.getvalue()
    finally:
        conn.close()


def _safe_cell(v):
    if isinstance(v, str) and v[:1] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + v
    return v
