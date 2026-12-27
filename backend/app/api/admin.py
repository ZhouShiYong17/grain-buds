"""Administration API: AI providers, backups/restore, data quality, data export/wipe, demo mode."""
from __future__ import annotations

import threading
import time
from pathlib import Path

from fastapi import APIRouter, Body, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import db
from app.ai import manager, subscription
from app.ai.base import AIError
from app.db import get_session, write_lock
from app.models import AIProviderState, Transaction
from app.paths import logs_dir, safe_child
from app.services import backup as B
from app.services.settings import audit, get_section, set_section

router = APIRouter()
# ------------------------------------------------------------------------------ AI providers
def _provider_dict(pid: str, st: AIProviderState | None, tasks: dict) -> dict:
    cls = manager.REGISTRY[pid]
    m = cls.meta
    cfg = dict((st.config or {}) if st else {})
    avg = int(st.total_latency_ms / st.request_count) if st and st.request_count else None
    return {"id": pid, "models": subscription.models(pid), "name": m.name, "local": m.is_local, "blocked": False,
            "description": m.description, "requirements": m.requirements,
            "limitations": m.limitations, "data_flow": m.data_flow, "capabilities": m.capabilities,
            "enabled": bool(st and st.enabled), "external_consent": bool(st and st.external_consent), "config": cfg,
            "tasks": [t for t, p in tasks.items() if p == pid], "request_count": st.request_count if st else 0,
            "avg_latency_ms": avg, "last_success_at": st.last_success_at.isoformat() if st and st.last_success_at else None,
            "last_error": st.last_error if st else None,
            "last_error_at": st.last_error_at.isoformat() if st and st.last_error_at else None,
            "cost_note": {"codex_cli": "Uses your ChatGPT plan’s Codex allowance",
                          "claude_cli": "Uses your Claude subscription through Claude Code"}[pid]}


@router.get("/ai/providers")
def ai_providers(s: Session = Depends(get_session)):
    ai = get_section(s, "ai")
    tasks = {k: v for k, v in ai.get("tasks", {}).items() if v in manager.REGISTRY}
    states = {st.provider: st for st in s.scalars(select(AIProviderState))}
    return {"providers": [_provider_dict(pid, states.get(pid), tasks) for pid in manager.REGISTRY],
            "tasks": [{"key": k, "label": v, "provider": tasks.get(k, "none")} for k, v in manager.TASKS.items()],
            "settings": {k: v for k, v in ai.items() if k != "tasks"}}


@router.get("/ai/providers/{pid}/status")
def provider_status(pid: str, s: Session = Depends(get_session)):
    if pid not in manager.REGISTRY:
        raise HTTPException(404, "unknown provider")
    st = s.get(AIProviderState, pid)
    try:
        return manager.instance(pid, st.config if st else {}).status()
    except Exception as exc:  # noqa: BLE001
        return {"available": False, "detail": f"Status check failed: {type(exc).__name__}"}


@router.put("/ai/providers/{pid}")
def update_provider(pid: str, body: dict = Body(...), s: Session = Depends(get_session)):
    if pid not in manager.REGISTRY:
        raise HTTPException(404, "unknown provider")
    cls = manager.REGISTRY[pid]
    st = s.get(AIProviderState, pid) or AIProviderState(provider=pid, enabled=False, config={})
    s.add(st)
    if "external_consent" in body:
        st.external_consent = bool(body["external_consent"]) and not cls.meta.is_local
    if body.get("enabled") and not cls.meta.is_local and not st.external_consent:
        raise HTTPException(400, "External AI requires your explicit consent first (review what data is sent).")
    if "enabled" in body:
        st.enabled = bool(body["enabled"])
    if "config" in body and isinstance(body["config"], dict):
        allowed = {"model", "timeout_s"}
        cfg = dict(st.config or {})
        cfg.update({k: v for k, v in body["config"].items() if k in allowed})
        model = cfg.get("model")
        if model and (not isinstance(model, str) or not model[0].isalnum()
                      or not all(c.isalnum() or c in "-._" for c in model)):
            raise HTTPException(400, "Invalid model name")
        st.config = cfg
    if not st.enabled:
        # tasks assigned to a disabled provider fall back to deterministic processing (shown in UI)
        pass
    audit(s, "ai_provider", "ai", None, {"provider": pid, "enabled": st.enabled, "consent": st.external_consent})
    s.commit()
    return ai_providers(s)


@router.get("/ai/brief/{month}")
def monthly_brief(month: str, s: Session = Depends(get_session)):
    from datetime import date
    from app.ai import monthly
    try:
        if date.fromisoformat(month+"-01").isoformat()[:7] != month:
            raise ValueError
    except ValueError:
        raise HTTPException(400, "Expected YYYY-MM")
    return monthly.read(s, month)


@router.put("/ai/subscription")
def choose_subscription(body: dict = Body(...), s: Session = Depends(get_session)):
    try:
        subscription.activate(s, body.get("provider"), body.get("model"), body.get("consent"))
    except (AIError, ValueError) as exc:
        raise HTTPException(400, str(exc)) from exc
    return ai_providers(s)


@router.put("/ai/tasks")
def update_tasks(body: dict = Body(...), s: Session = Depends(get_session)):
    ai = get_section(s, "ai")
    tasks = dict(ai.get("tasks", {}))
    states = {st.provider: st for st in s.scalars(select(AIProviderState))}
    for task, pid in body.items():
        if task not in manager.TASKS:
            continue
        if pid not in ("none", *manager.REGISTRY):
            raise HTTPException(400, f"unknown provider {pid}")
        if pid in manager.REGISTRY and task not in manager.REGISTRY[pid].meta.capabilities:
            raise HTTPException(400, "Unsupported provider task")
        if pid in manager.REGISTRY and not manager.REGISTRY[pid].meta.is_local:
            st = states.get(pid)
            if not st or not st.external_consent:
                raise HTTPException(400, f"Consent to external processing is required before assigning {pid}")
        tasks[task] = pid
    set_section(s, "ai", {"tasks": tasks})
    audit(s, "ai_tasks", "ai", None, tasks)
    s.commit()
    return ai_providers(s)


@router.put("/ai/settings")
def update_ai_settings(body: dict = Body(...), s: Session = Depends(get_session)):
    allowed = {"cache_enabled", "external_redaction", "assistant_phrasing", "fallback"}
    set_section(s, "ai", {k: v for k, v in body.items() if k in allowed})
    s.commit()
    return ai_providers(s)


SYNTHETIC_TEST = "0 | outflow | SGD 5-10 | credit_card | SYNTHETIC TEST COFFEE SHOP"


@router.post("/ai/providers/{pid}/test")
def test_provider(pid: str, s: Session = Depends(get_session)):
    """Harmless synthetic request (no personal data) to verify a provider works."""
    if pid not in manager.REGISTRY:
        raise HTTPException(404, "unknown provider")
    st = s.get(AIProviderState, pid)
    if not manager.REGISTRY[pid].meta.is_local and not (st and st.external_consent):
        raise HTTPException(400, "Consent to external processing first")
    prov = manager.instance(pid, st.config if st else {})
    schema = {"type": "object", "properties": {"merchant_name": {"type": "string"}, "category": {"type": "string"},
                                               "confidence": {"type": "number"}},
              "required": ["merchant_name", "category", "confidence"]}
    t0 = time.monotonic()
    try:
        out = prov.generate_json("Classify the synthetic test transaction. Categories: coffee, groceries, transport.",
                                 f"<data>{SYNTHETIC_TEST}</data>", schema, timeout=180)
        ok = isinstance(out, dict) and "category" in out
        manager._record(pid, ok, int((time.monotonic() - t0) * 1000))  # noqa: SLF001
        return {"ok": ok, "latency_ms": int((time.monotonic() - t0) * 1000), "output": out,
                "note": "Test used a synthetic transaction only."}
    except Exception as exc:  # noqa: BLE001
        manager._record(pid, False, 0, str(exc)[:200])  # noqa: SLF001
        return {"ok": False, "error": str(exc)[:300], "latency_ms": int((time.monotonic() - t0) * 1000)}


@router.get("/ai/data-preview")
def data_preview(pid: str = "codex_cli", s: Session = Depends(get_session)):
    """Shows exactly what a classification request would transmit to this provider (from your own data)."""
    from app.ai.safety import neutralise, redact
    from app.ai.tasks import _amount_bucket
    cls = manager.REGISTRY.get(pid)
    if cls is None:
        raise HTTPException(404, "unknown provider")
    rows = s.scalars(select(Transaction).where(Transaction.deleted_at.is_(None)).order_by(Transaction.id.desc()).limit(6)).all()
    lines = []
    for i, t in enumerate(rows):
        desc, _ = neutralise(t.description_raw[:160])
        if not cls.meta.is_local:
            from app.ai.safety import classification_description
            desc = classification_description(t.description_raw)
        lines.append(f"{i} | {'outflow' if t.amount_minor < 0 else 'inflow'} | {t.currency} {_amount_bucket(t.amount_minor, t.currency)} | "
                     f"{t.account.account_type if t.account else 'account'} | {desc}")
    return {"provider": pid, "local": cls.meta.is_local, "sample": lines,
            "sent": ["Transaction description (instruction-like text removed" + ("; personal identifiers and counterparty names redacted)" if not cls.meta.is_local else ")"),
                     "Money direction (inflow/outflow)", "Amount range bucket (not the exact amount)", "Account type",
                     "List of allowed category names"],
            "never_sent": ["Account numbers", "Full statements or PDFs", "Balances", "Your name, NRIC, email or phone",
                           "Exact amounts (classification)", "Statement passwords", "API keys"]}


# ------------------------------------------------------------------------------ backups
@router.get("/backups")
def list_backups():
    env = db.get_env()
    return {"backups": B.list_backups(env), "location": str(env.backups_dir)}


@router.post("/backups")
def create_backup(body: dict = Body(default={})):
    info = B.create_local_snapshot(db.get_env(), "manual", body.get("note") or "manual backup")
    return info


@router.post("/backups/portable")
def portable_backup(body: dict = Body(...)):
    pw = str(body.get("password") or "")
    if len(pw) < 8:
        raise HTTPException(400, "Use a backup password of at least 8 characters")
    try:
        with db.write_lock:
            info = B.create_portable_backup(db.get_env(), pw, bool(body.get("include_statements", True)))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return {k: v for k, v in info.items() if k != "file"} | {"file_name": info["file_name"]}


@router.get("/backups/download/{file_name}")
def download_backup(file_name: str):
    env = db.get_env()
    p = safe_child(env.backups_dir, file_name)
    if not p.exists():
        raise HTTPException(404, "backup not found")
    return Response(p.read_bytes(), media_type="application/octet-stream",
                    headers={"Content-Disposition": f'attachment; filename="{p.name}"'})


@router.delete("/backups/{file_name}")
def delete_backup(file_name: str, s: Session = Depends(get_session)):
    from app.models import BackupRecord
    env = db.get_env()
    p = safe_child(env.backups_dir, file_name)
    p.unlink(missing_ok=True)
    for r in s.scalars(select(BackupRecord).where(BackupRecord.file_name == file_name)):
        s.delete(r)
    s.commit()
    return {"ok": True}


@router.post("/backups/restore/preview")
async def restore_preview(file: UploadFile | None = File(None), file_name: str | None = Form(None),
                          password: str | None = Form(None)):
    env = db.get_env()
    if file is not None:
        blob = await file.read()
    elif file_name:
        blob = safe_child(env.backups_dir, file_name).read_bytes()
    else:
        raise HTTPException(400, "Choose a backup file")
    try:
        return B.preview_restore(env, blob, password)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"Backup could not be opened: {str(exc)[:200] or type(exc).__name__}") from exc


@router.post("/backups/restore")
def restore(body: dict = Body(...)):
    from app.jobs.worker import worker
    if worker.active:
        raise HTTPException(409, "Wait for running imports to finish before restoring")
    target = body.get("target", "test")
    if target not in ("current", "test"):
        raise HTTPException(400, "Invalid restore target")
    if target == "current" and body.get("confirm") != "RESTORE":
        raise HTTPException(400, "Type RESTORE to confirm replacing your current data")
    try:
        with worker.maintenance():
            return B.restore(body.get("token"), target)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


# ------------------------------------------------------------------------------ data management
@router.get("/data-quality")
def data_quality(s: Session = Depends(get_session)):
    from app.services.coverage import data_quality as dq
    return dq(s)


@router.post("/data/export")
def export_data():
    p = B.export_all_csv(db.get_env())
    data = p.read_bytes()
    p.unlink(missing_ok=True)
    return Response(data, media_type="application/zip", headers={"Content-Disposition": f'attachment; filename="{p.name}"'})


@router.post("/data/rebuild")
def rebuild(s: Session = Depends(get_session)):
    from app.services import ledger
    with write_lock:
        n = ledger.rebuild_all(s)
        s.commit()
    return {"rebuilt": n}


@router.post("/data/wipe")
def wipe(body: dict = Body(...)):
    """Delete all financial data in the ACTIVE environment (settings and categories are kept).
    Requires typing the confirmation phrase; a safety snapshot is taken first."""
    if body.get("confirm") != "DELETE ALL DATA":
        raise HTTPException(400, "Type DELETE ALL DATA to confirm")
    from app.jobs.worker import worker
    if worker.active:
        raise HTTPException(409, "Wait for running imports to finish")
    with worker.maintenance(), write_lock:
        return _wipe(db.get_env())


def _wipe(env):
    try:
        snap = B.create_local_snapshot(env, "pre_destructive", "before deleting all data")
    except Exception as exc:
        raise HTTPException(409, "Could not verify a complete backup. No data was cleared.") from exc
    from sqlalchemy import text
    tables = ["analytic_lines", "review_items", "transaction_tags", "transaction_allocations", "transaction_relationships",
              "classification_history", "user_corrections", "recurring_occurrences", "recurring_patterns", "extracted_records",
              "reconciliation_results", "statement_pages", "import_jobs", "investment_transactions", "security_prices",
              "holdings", "goal_accounts", "goals", "budgets", "account_balance_snapshots", "insights", "chat_messages",
              "chat_conversations", "ai_analysis_results", "ai_cache", "reports", "transactions", "statements", "merchant_aliases",
              "merchants", "accounts", "exchange_rates", "saved_filters", "tags", "classification_rules", "import_profiles"]
    with write_lock, db.session_scope() as s:
        for t in tables:
            s.execute(text(f"DELETE FROM {t}"))  # noqa: S608 - constant table names
        # Monthly reports share storage with preferences, but are ledger data.
        s.execute(text("DELETE FROM app_settings WHERE key LIKE 'brief:%'"))
        audit(s, "wipe", "data", None, {"snapshot": snap["file_name"]})
    B.discard_previews(env)
    for f in env.statements_dir.glob("*.bin"):
        f.unlink(missing_ok=True)
    return {"ok": True, "safety_snapshot": snap["file_name"]}


@router.get("/logs/tail")
def logs_tail(lines: int = 200):
    p = logs_dir() / "app.log"
    if not p.exists():
        return {"lines": []}
    data = p.read_text("utf-8", errors="replace").splitlines()[-min(lines, 1000):]
    return {"lines": data, "path": str(p)}


# ------------------------------------------------------------------------------ demo mode
_demo_state: dict = {"status": "idle", "message": "", "result": None}


@router.get("/demo/status")
def demo_status(s: Session = Depends(get_session)):
    env = db.get_env()
    has = bool(s.scalar(select(Transaction.id).limit(1))) if env.name == "demo" else None
    return {**_demo_state, "active": env.name == "demo", "has_data": has}


def _run_demo_generation() -> None:
    from app.demo.generate import generate
    try:
        _demo_state.update(status="running", message="Generating synthetic data")
        res = generate(progress=lambda m: _demo_state.update(message=m))
        _demo_state.update(status="done", message="Demo data ready", result=res)
    except Exception as exc:  # noqa: BLE001
        _demo_state.update(status="error", message=str(exc)[:300])


@router.post("/demo/enter")
def demo_enter():
    from app.jobs.worker import worker
    if worker.active:
        raise HTTPException(409, "Wait for running imports to finish")
    env = worker.switch("demo")
    with db.session_scope() as s:
        empty = not s.scalar(select(Transaction.id).limit(1))
    if empty and _demo_state["status"] != "running":
        threading.Thread(target=_run_demo_generation, name="fm-demo", daemon=True).start()
    return {"active": env.name, "generating": empty}


@router.post("/demo/exit")
def demo_exit():
    from app.jobs.worker import worker
    env = worker.switch("personal")
    return {"active": env.name}


@router.post("/demo/reset")
def demo_reset():
    if db.get_env().name != "demo":
        raise HTTPException(409, "Switch to demo mode first")
    from app.demo.generate import reset_demo
    from app.jobs.worker import worker
    with worker._claim_lock, db.write_lock:
        if worker.active or db.get_env().name != "demo":
            raise HTTPException(409, "Demo must be active and imports finished")
        reset_demo()
    threading.Thread(target=_run_demo_generation, name="fm-demo", daemon=True).start()
    return {"ok": True}


@router.get("/samples")
def samples():
    from app.paths import PROJECT_DIR
    d = PROJECT_DIR / "samples"
    if not d.exists():
        return []
    return [{"name": p.name, "size": p.stat().st_size, "folder": p.parent.name} for p in sorted(d.rglob("*")) if p.is_file()
            and p.suffix.lower() in (".pdf", ".csv", ".xlsx", ".png", ".jpg")]


@router.get("/samples/{name}")
def sample_file(name: str):
    from app.paths import PROJECT_DIR
    d = PROJECT_DIR / "samples"
    for p in d.rglob(Path(name).name):
        if p.is_file() and d.resolve() in p.resolve().parents:
            return Response(p.read_bytes(), media_type="application/octet-stream",
                            headers={"Content-Disposition": f'attachment; filename="{p.name}"'})
    raise HTTPException(404, "sample not found")
