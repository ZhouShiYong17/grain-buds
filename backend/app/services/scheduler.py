"""Lightweight in-process scheduler: automatic backups and periodic analytics refresh."""
from __future__ import annotations

import logging
import threading
import time
from datetime import date

log = logging.getLogger("fm.scheduler")


class Scheduler:
    def __init__(self, interval: float = 600.0):
        self.interval = interval
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.last_run: dict[str, float] = {}

    def start(self) -> None:
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="fm-scheduler", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _loop(self) -> None:
        self._stop.wait(30)  # let startup finish first
        while not self._stop.is_set():
            self.tick()
            self._stop.wait(self.interval)

    def tick(self) -> None:
        from app import db
        try:
            env = db.get_env()
            from app.services.backup import auto_backup_if_due
            info = auto_backup_if_due(env)
            if info:
                log.info("automatic backup created (%s)", info["file_name"])
        except Exception as exc:  # noqa: BLE001
            log.warning("automatic backup failed: %s", type(exc).__name__)
        if time.time() - self.last_run.get("analytics", 0) > 6 * 3600:
            self.refresh_analytics()

    def refresh_analytics(self) -> None:
        from app import db
        try:
            with db.write_lock, db.session_scope() as s:
                from app.services import insights, planning
                planning.detect_recurring(s, date.today())
                insights.generate(s, date.today().strftime("%Y-%m"))
            self.last_run["analytics"] = time.time()
        except Exception as exc:  # noqa: BLE001
            log.warning("analytics refresh failed: %s", type(exc).__name__)


scheduler = Scheduler()
