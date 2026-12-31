"""Unencrypted ledger data never reaches the disk, and a missing key is reported instead of replaced."""
from __future__ import annotations

import csv
import io
import sqlite3
import tempfile
import threading
import zipfile
from datetime import date
from pathlib import Path

import pytest

SECRET = "ZEBRAMARKER"


@pytest.fixture
def ledger_env(env, s, h):
    from app.models import Statement
    from app.security.crypto import write_encrypted
    h.account(s, "DBS Savings", "savings", "dbs", "1234")
    st, _ = h.import_section(s, h.section([(date(2025, 3, d), f"{SECRET} SHOP {d}", -10) for d in range(1, 29)],
                                          opening=1000, closing=720))
    write_encrypted(env.statements_dir / "one.bin", env.file_key, f"%PDF {SECRET}".encode() * 100)
    s.get(Statement, st.id).stored_path = "one.bin"
    s.commit()
    return env


class DiskWatch:
    """Reads every file under the data folder while the work runs, looking for unencrypted content."""

    def __init__(self, root: Path):
        self.root, self.found, self.scans, self._stop = root, set(), 0, threading.Event()

    def scan(self):
        for p in self.root.rglob("*"):
            try:
                data = p.read_bytes() if p.is_file() else b""
            except OSError:
                continue
            if SECRET.encode() in data or data.startswith(b"SQLite format 3"):
                self.found.add(p.name)
        self.scans += 1

    def __enter__(self):
        def loop():
            while not self._stop.is_set():
                self.scan()
        self._t = threading.Thread(target=loop, daemon=True)
        self._t.start()
        return self

    def __exit__(self, *_exc):
        self._stop.set()
        self._t.join()
        self.scan()


def _dump(path_or_conn):
    c = path_or_conn
    names = [r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
    schema = sorted(r for r in c.execute("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL"))
    return schema, {n: sorted(map(repr, c.execute(f'SELECT * FROM "{n}"'))) for n in names}


def test_backup_restore_and_export_stay_encrypted_on_disk(ledger_env):
    from app import db
    from app.models import Transaction
    from app.security.crypto import read_encrypted, write_encrypted
    from app.services import backup as B
    env = ledger_env
    real = B.zipfile.ZipFile
    with DiskWatch(env.dir.parent) as watch:
        portable = B.create_portable_backup(env, "correct horse")
        name, data = B.export_all_csv(env)
        with real(io.BytesIO(data)) as z:
            rows = list(csv.reader(io.StringIO(z.read("transactions.csv").decode())))
        assert name.endswith(".zip") and len(rows) == 29 and any(SECRET in c for c in rows[1])
        blob = Path(portable["file"]).read_bytes()
        snap = env.backups_dir / B.create_local_snapshot(env, "pre_destructive")["file_name"]
        for source, pw in ((blob, "correct horse"), (snap.read_bytes(), None)):
            preview = B.preview_restore(env, source, pw)
            assert preview["compatible"] and preview["counts"]["transactions"] == 28 and preview["statement_files"] == 1
            assert B.restore(preview["token"], "test")["transactions"] == 28
        write_encrypted(env.statements_dir / "one.bin", env.file_key, b"changed since the backup")
        preview = B.preview_restore(env, blob, "correct horse")
        assert B.restore(preview["token"], "current")["restored"]
    assert watch.scans > 3 and watch.found == set()
    new = db.get_env()
    assert SECRET.encode() in read_encrypted(new.statements_dir / "one.bin", new.file_key)
    with new.SessionLocal() as s:
        assert s.query(Transaction).count() == 28
    assert db.integrity_check(new.engine) == "ok"


@pytest.mark.parametrize("here", [None, "newhash"])
def test_app_password_stays_with_the_installation(ledger_env, here):
    from app import db
    from app.services import backup as B
    from app.services.settings import get_section, set_section

    def use(password_hash):
        with db.session_scope() as s:
            set_section(s, "privacy", {"lock_enabled": bool(password_hash), "lock_password_hash": password_hash,
                                       "inactivity_minutes": 30})
    env = ledger_env
    use("OLDHASH")
    blob = Path(B.create_portable_backup(env, "correct horse")["file"]).read_bytes()
    db_bytes, _, manifest, _ = B._open_backup(env, blob, "correct horse", env.tmp_dir)
    assert b"OLDHASH" not in db_bytes and "application lock password" in manifest["excludes"]
    with db.session_scope() as s:  # the live ledger is not touched
        assert get_section(s, "privacy")["lock_password_hash"] == "OLDHASH"
    # A snapshot stands in for backups that still contain the old password.
    snap = (env.backups_dir / B.create_local_snapshot(env, "pre_destructive")["file_name"]).read_bytes()
    for source, pw in ((blob, "correct horse"), (snap, None)):
        use(here)
        B.restore(B.preview_restore(db.get_env(), source, pw)["token"], "current")
        with db.session_scope() as s:
            p = get_section(s, "privacy")
        assert (p["lock_password_hash"], p["lock_enabled"], p["inactivity_minutes"]) == (here, bool(here), 30)


def test_copy_matches_the_original(ledger_env, tmp_path):
    from app.services import backup as B
    env = ledger_env
    src = B._connect_encrypted(env.db_path, env.db_key)
    plain = B._decrypt_to_memory(env.db_path, env.db_key)
    B._encrypt_into(plain.serialize(), tmp_path / "x.db", env.db_key)
    again = B._connect_encrypted(tmp_path / "x.db", env.db_key)
    assert _dump(src) == _dump(plain) == _dump(again)
    # Backups made by earlier versions contain a database written by sqlcipher_export.
    old = tmp_path / "old.sqlite"
    src.execute(f"ATTACH DATABASE '{old}' AS p KEY ''")
    src.execute("SELECT sqlcipher_export('p')")
    src.execute("DETACH DATABASE p")
    assert _dump(B._open_plain(old.read_bytes())) == _dump(sqlite3.connect(old)) == _dump(plain)
    for c in (src, plain, again):
        c.close()


def test_large_uploads_do_not_touch_the_disk(env, monkeypatch):
    from fastapi.testclient import TestClient

    from app.main import create_app
    from app.security import passkeys
    rolled = []
    real = tempfile.SpooledTemporaryFile.rollover
    monkeypatch.setattr(tempfile.SpooledTemporaryFile, "rollover", lambda self: (rolled.append(1), real(self))[1])
    with TestClient(create_app(), base_url="http://127.0.0.1:8765", headers={"X-FM-Token": passkeys.new_session()}) as c:
        r = c.post("/api/backups/restore/preview", files={"file": ("x.fmbackup", b"FMBAK1" + b"x" * 3_000_000)},
                   data={"password": "wrong password"})
    assert r.status_code == 400 and "incorrect password" in r.text and not rolled


def test_leftovers_of_a_crash_are_removed(env):
    from app.services.backup import remove_plaintext_leftovers
    (env.tmp_dir / "export-abc.sqlite").write_bytes(b"SQLite format 3")
    (env.tmp_dir / "preview-x" / "statements").mkdir(parents=True)
    (env.tmp_dir / "preview-x" / "statements" / "a.bin").write_bytes(b"x")
    (env.tmp_dir / "notes.txt").write_text("not ours")
    remove_plaintext_leftovers()
    assert [p.name for p in env.tmp_dir.iterdir()] == ["notes.txt"]


@pytest.mark.parametrize("purpose", ["db", "files"])
def test_missing_key_is_reported_not_replaced(ledger_env, purpose):
    from app import db
    from app.paths import keys_dir
    from app.security import crypto
    db.shutdown()
    crypto._key_cache.clear()
    key = keys_dir() / f"personal.{purpose}.key"
    saved = key.read_bytes()
    key.unlink()
    with pytest.raises(crypto.MissingKeyError, match="is missing"):
        db.init("personal")
    assert not key.exists()
    # The other environment has its own keys and still opens; putting the file back is enough to recover.
    assert db.init("demo").name == "demo"
    with pytest.raises(crypto.MissingKeyError):
        db.switch_environment("personal")
    with db.session_scope():  # the demo ledger stays usable after the failed switch
        pass
    key.write_bytes(saved)
    assert db.init("personal").name == "personal"
