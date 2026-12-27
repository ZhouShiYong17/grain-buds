"""Background worker threads: claim queued jobs from the database, recover after restarts."""
from __future__ import annotations

import logging
import threading
from contextlib import contextmanager
import time

from sqlalchemy import select, update

from app.db import session_scope
from app.models import ImportJob, utcnow

log = logging.getLogger("fm.worker")


class Worker:
    def __init__(self, threads: int = 2):
        self.threads = threads
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._claim_lock = threading.RLock()
        self._pool: list[threading.Thread] = []
        self.last_heartbeat: float = 0.0
        self.active: set[int] = set()

    def start(self) -> None:
        recover_interrupted()
        self._stop.clear()
        for i in range(self.threads):
            t = threading.Thread(target=self._loop, name=f"fm-worker-{i}", daemon=True)
            t.start()
            self._pool.append(t)

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        self._wake.set()
        for t in self._pool:
            t.join(timeout)
        self._pool.clear()

    def notify(self) -> None:
        self._wake.set()

    @property
    def alive(self) -> bool:
        return any(t.is_alive() for t in self._pool)

    def _claim(self) -> int | None:
        with self._claim_lock:
            with session_scope() as s:
                job_id = s.scalar(select(ImportJob.id).where(ImportJob.status == "queued")
                                  .order_by(ImportJob.id).limit(1))
                if job_id is None:
                    return None
                n = s.execute(update(ImportJob).where(ImportJob.id == job_id, ImportJob.status == "queued")
                              .values(status="running", updated_at=utcnow())).rowcount
                return job_id if n else None

    def _loop(self) -> None:
        from app.jobs.pipeline import process
        while not self._stop.is_set():
            self.last_heartbeat = time.time()
            try:
                with self._claim_lock:
                    job_id = self._claim()
                    if job_id is not None:
                        self.active.add(job_id)
            except Exception:  # noqa: BLE001 - e.g. environment switching
                job_id = None
            if job_id is None:
                self._wake.wait(1.0)
                self._wake.clear()
                continue
            try:
                process(job_id)
            except Exception as exc:  # noqa: BLE001
                log.error("worker error on job %s: %s", job_id, type(exc).__name__)
            finally:
                with self._claim_lock:
                    self.active.discard(job_id)

    @contextmanager
    def maintenance(self):
        from fastapi import HTTPException
        with self._claim_lock:
            if self.active:
                raise HTTPException(409, "Wait for imports to finish")
            yield

    def switch(self, name):
        from app import db
        from fastapi import HTTPException
        with self._claim_lock:
            if self.active:
                raise HTTPException(409, "Wait for imports to finish")
            return db.switch_environment(name)


def recover_interrupted() -> int:
    """Jobs left 'running' by a crash/restart are re-queued. Financial writes are atomic, so
    re-running is safe; password-protected files return to 'awaiting_password'."""
    n = 0
    with session_scope() as s:
        for job in s.scalars(select(ImportJob).where(ImportJob.status == "running")).all():
            enc = bool((job.options or {}).get("_encrypted"))
            job.status = "awaiting_password" if enc else "queued"
            stages = [dict(x) for x in (job.stages or [])]
            for st in stages:
                if st["status"] == "running":
                    st["status"], st["message"] = "pending", "Interrupted — resumed after restart"
            job.stages = stages
            n += 1
    if n:
        log.info("recovered %d interrupted job(s)", n)
    return n


worker = Worker()
