"""Statement import API: uploads -> background jobs, password/mapping prompts, statements, coverage."""
from __future__ import annotations

import secrets
from datetime import date

from fastapi import APIRouter, Body, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app import db
from app.db import get_session, write_lock
from app.importing import filetypes
from app.jobs import pipeline
from app.models import (
    ExtractedRecord, ImportJob, ImportProfile, ReconciliationResult, ReviewItem, Statement, StatementPage, utcnow,
)
from app.security.crypto import read_encrypted, sha256_bytes, write_encrypted
from app.services import importer
from app.services.coverage import coverage_matrix
from app.services.settings import audit

router = APIRouter()
MAX_FILES = 40


def _notify():
    from app.jobs.worker import worker
    worker.notify()


def job_dict(j: ImportJob) -> dict:
    return {"id": j.id, "file_name": j.file_name, "status": j.status, "stage": j.stage, "stages": j.stages or [],
            "result": j.result, "error": j.error, "attempts": j.attempts, "statement_id": j.statement_id,
            "encrypted": bool((j.options or {}).get("_encrypted")), "account_id": (j.options or {}).get("account_id"),
            "created_at": j.created_at.isoformat(), "updated_at": j.updated_at.isoformat() if j.updated_at else None,
            "finished_at": j.finished_at.isoformat() if j.finished_at else None, "duration_ms": j.duration_ms,
            "progress": _progress(j)}


def _progress(j: ImportJob) -> int:
    st = j.stages or []
    if not st:
        return 0
    done = sum(1 for x in st if x.get("status") in ("done", "skipped"))
    return 100 if j.status == "completed" else int(done * 100 / len(st))


@router.post("/imports")
async def upload(files: list[UploadFile] = File(...), account_id: int | None = Form(None),
                 allow_ai_extraction: bool | None = Form(None), preview_mapping: bool = Form(False),
                 s: Session = Depends(get_session)):
    if len(files) > MAX_FILES:
        raise HTTPException(400, f"Upload at most {MAX_FILES} files at a time")
    env = db.get_env()
    created, rejected = [], []
    for f in files:
        data = await f.read()
        name = importer.safe_filename(f.filename or "statement")
        try:
            filetypes.sniff(data, name)  # early validation (size, type, macros, executables)
        except filetypes.FileRejected as exc:
            rejected.append({"file_name": name, "error": str(exc)})
            continue
        upload_path = f"{secrets.token_hex(16)}.bin"
        write_encrypted(env.statements_dir / upload_path, env.file_key, data)
        job = ImportJob(file_name=name, upload_path=upload_path, file_sha256=sha256_bytes(data), status="queued",
                        stages=pipeline.initial_stages(), options={"account_id": account_id, "allow_ai_extraction": allow_ai_extraction,
                                                                  "preview_mapping": preview_mapping})
        s.add(job)
        s.flush()
        created.append(job.id)
        del data
    s.commit()
    _notify()
    jobs = [job_dict(s.get(ImportJob, i)) for i in created]
    return {"jobs": jobs, "rejected": rejected}


@router.get("/imports/jobs")
def list_jobs(active: bool = False, limit: int = 50, s: Session = Depends(get_session)):
    q = select(ImportJob)
    if active:
        q = q.where(ImportJob.status.in_(("queued", "running", "awaiting_password", "awaiting_input", "duplicate")))
    return [job_dict(j) for j in s.scalars(q.order_by(ImportJob.id.desc()).limit(min(limit, 500)))]


@router.get("/imports/jobs/{job_id}")
def get_job(job_id: int, s: Session = Depends(get_session)):
    j = s.get(ImportJob, job_id)
    if j is None:
        raise HTTPException(404, "job not found")
    return job_dict(j)


@router.post("/imports/jobs/{job_id}/password")
def submit_password(job_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    """The password is held in memory only for the duration of processing; never logged or stored."""
    j = s.get(ImportJob, job_id)
    if j is None or j.status != "awaiting_password":
        raise HTTPException(409, "This import is not waiting for a password")
    pw = body.get("password")
    if not isinstance(pw, str) or not pw:
        raise HTTPException(400, "Password required")
    pipeline.set_password(job_id, pw)
    j.status = "queued"
    s.commit()
    _notify()
    return {"ok": True}


@router.post("/imports/jobs/{job_id}/cancel")
def cancel_job(job_id: int, s: Session = Depends(get_session)):
    j = s.get(ImportJob, job_id)
    if j is None:
        raise HTTPException(404, "job not found")
    pipeline._drop_password(job_id)  # noqa: SLF001
    if j.status == "running":
        j.cancel_requested = True
    elif j.status in ("queued", "awaiting_password", "awaiting_input", "duplicate", "failed"):
        j.status, j.finished_at = "cancelled", utcnow()
        _discard_upload(s, j)
    s.commit()
    return job_dict(j)


def _discard_upload(s: Session, j: ImportJob) -> None:
    if j.upload_path and not s.scalar(select(Statement.id).where(Statement.stored_path == j.upload_path)):
        p = db.get_env().statements_dir / j.upload_path
        p.unlink(missing_ok=True)


@router.post("/imports/jobs/{job_id}/retry")
def retry_job(job_id: int, s: Session = Depends(get_session)):
    j = s.get(ImportJob, job_id)
    if j is None or j.status not in ("failed", "cancelled"):
        raise HTTPException(409, "Only failed or cancelled imports can be retried")
    if not j.upload_path or not (db.get_env().statements_dir / j.upload_path).exists():
        raise HTTPException(409, "The original file is no longer stored — upload it again")
    # A manual retry uses the current document subscription assignment.
    j.options = {**(j.options or {}), "allow_ai_extraction": None}
    j.status, j.error, j.cancel_requested, j.stages = "queued", None, False, pipeline.initial_stages()
    s.commit()
    _notify()
    return job_dict(j)


@router.post("/imports/jobs/{job_id}/mapping")
def submit_mapping(job_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    from app.importing import tabular
    j = s.get(ImportJob, job_id)
    if j is None or j.status != "awaiting_input":
        raise HTTPException(409, "This import is not waiting for a column mapping")
    mapping = body.get("mapping") or {}
    header_row = mapping.get("header_row", -1)
    preview = (j.result or {}).get("preview", [])
    if not isinstance(header_row, int) or not -1 <= header_row < len(preview):
        raise HTTPException(400, "Choose a header row in the preview")
    mapping["header"] = preview[header_row] if header_row >= 0 else []
    mapping["signature"] = tabular.header_signature(mapping["header"]) if mapping["header"] else None
    mapping["columns"] = {str(k): v for k, v in (mapping.get("columns") or {}).items() if v}
    mapping["confidence"] = 1.0
    if not tabular.mapping_is_complete(mapping):
        raise HTTPException(400, "Mapping needs a date column, a description column and an amount (or debit/credit) column")
    opts = dict(j.options or {})
    opts["mapping"] = mapping
    opts["preview_mapping"] = False
    if body.get("account_id"):
        opts["account_id"] = int(body["account_id"])
    j.options = opts
    if body.get("save_profile") and mapping.get("signature"):
        prof = s.scalar(select(ImportProfile).where(ImportProfile.header_signature == mapping["signature"]))
        if prof is None:
            prof = ImportProfile(name=str(body.get("profile_name") or j.file_name)[:120], header_signature=mapping["signature"],
                                 mapping={k: v for k, v in mapping.items() if k not in ("preview",)})
            s.add(prof)
        else:
            prof.mapping = {k: v for k, v in mapping.items() if k not in ("preview",)}
        prof.account_id = opts.get("account_id")
    j.status, j.stages = "queued", pipeline.initial_stages()
    s.commit()
    _notify()
    return job_dict(j)


@router.post("/imports/jobs/{job_id}/replace-duplicate")
def replace_duplicate(job_id: int, s: Session = Depends(get_session)):
    """The exact file was imported before: reprocess it (replaces the earlier import's records, keeps corrections)."""
    j = s.get(ImportJob, job_id)
    if j is None or j.status != "duplicate":
        raise HTTPException(409, "This import is not a duplicate file")
    opts = dict(j.options or {})
    opts["reprocess_statement_id"] = (j.result or {}).get("duplicate_of_statement_id") or True
    j.options, j.status, j.stages, j.error = opts, "queued", pipeline.initial_stages(), None
    s.commit()
    _notify()
    return job_dict(j)


@router.delete("/imports/jobs/{job_id}")
def delete_job(job_id: int, s: Session = Depends(get_session)):
    j = s.get(ImportJob, job_id)
    if j is None:
        return {"ok": True}
    if j.status in ("running", "queued"):
        raise HTTPException(409, "Cancel the import first")
    _discard_upload(s, j)
    s.delete(j)
    s.commit()
    return {"ok": True}


# ------------------------------------------------------------------------------ statements
def _review_counts(s: Session):
    direct = select(ReviewItem.statement_id, ReviewItem.id).where(
        ReviewItem.status == "open", ReviewItem.statement_id.is_not(None))
    indirect = select(ExtractedRecord.statement_id, ReviewItem.id).join(
        ReviewItem, ReviewItem.transaction_id == ExtractedRecord.transaction_id).where(
        ReviewItem.status == "open", ReviewItem.statement_id.is_(None))
    issues = direct.union(indirect).subquery()
    return dict(s.execute(select(issues.c.statement_id, func.count()).group_by(issues.c.statement_id)).all())


def statement_dict(st: Statement, reviews: int) -> dict:
    status = st.status
    if status in ("review", "finalised"):
        status = "review" if reviews else "finalised"
    return {"id": st.id, "file_name": st.file_name, "file_kind": st.file_kind, "status": status,
            "institution": st.institution.name if st.institution else None,
            "institution_code": st.institution.code if st.institution else None,
            "account_id": st.account_id, "account": st.account.name if st.account else None,
            "statement_type": st.statement_type, "period_start": st.period_start.isoformat() if st.period_start else None,
            "period_end": st.period_end.isoformat() if st.period_end else None,
            "opening_balance_minor": st.opening_balance_minor, "closing_balance_minor": st.closing_balance_minor,
            "total_debits_minor": st.total_debits_minor, "total_credits_minor": st.total_credits_minor,
            "currency": st.currency, "reconciliation_status": st.reconciliation_status, "record_count": st.record_count,
            "duplicate_count": st.duplicate_count, "review_count": reviews, "parser": st.parser_name,
            "parser_version": st.parser_version, "extraction_method": st.extraction_method, "page_count": st.page_count,
            "password_protected": st.is_password_protected, "original_stored": bool(st.stored_path),
            "warnings": st.warnings or [], "uploaded_at": st.uploaded_at.isoformat(),
            "finalised_at": st.finalised_at.isoformat() if st.finalised_at else None}


@router.get("/statements")
def list_statements(account_id: int | None = None, s: Session = Depends(get_session)):
    q = select(Statement).where(Statement.deleted_at.is_(None))
    if account_id:
        q = q.where(Statement.account_id == account_id)
    counts = _review_counts(s)
    return [statement_dict(st, counts.get(st.id, 0)) for st in s.scalars(q.order_by(Statement.period_end.desc().nulls_last(), Statement.id.desc()).limit(2000))]


@router.get("/statements/{statement_id}")
def get_statement(statement_id: int, s: Session = Depends(get_session)):
    st = s.get(Statement, statement_id)
    if st is None:
        raise HTTPException(404, "statement not found")
    recs = s.scalars(select(ExtractedRecord).where(ExtractedRecord.statement_id == st.id).order_by(ExtractedRecord.row_index)).all()
    recon = s.scalar(select(ReconciliationResult).where(ReconciliationResult.statement_id == st.id)
                     .order_by(ReconciliationResult.id.desc()))
    pages = s.scalars(select(StatementPage).where(StatementPage.statement_id == st.id).order_by(StatementPage.page_number)).all()
    reviews = _review_counts(s).get(st.id, 0)
    return {**statement_dict(st, reviews), "open_reviews": reviews,
            "reconciliation": {"status": recon.status, "difference_minor": recon.difference_minor,
                               "calculated_closing_minor": recon.calculated_closing_minor, "details": recon.details} if recon else None,
            "pages": [{"page": p.page_number, "has_text_layer": p.has_text_layer, "ocr_used": p.ocr_used,
                       "ocr_confidence": p.ocr_confidence, "width": p.width, "height": p.height} for p in pages],
            "records": [{"id": r.id, "row": r.row_index, "page": r.page_number, "date": r.txn_date.isoformat() if r.txn_date else None,
                         "raw_date": r.raw_date, "description": r.description, "amount_minor": r.amount_minor,
                         "raw_amount": r.raw_amount, "balance_minor": r.balance_after_minor, "method": r.extraction_method,
                         "confidence": r.confidence, "validation": r.validation_status, "notes": r.validation_notes,
                         "transaction_id": r.transaction_id, "match": r.match_method, "bbox": r.bbox} for r in recs]}


@router.get("/statements/{statement_id}/impact")
def statement_impact(statement_id: int, s: Session = Depends(get_session)):
    return importer.removal_impact(s, statement_id)


@router.delete("/statements/{statement_id}")
def delete_statement(statement_id: int, s: Session = Depends(get_session)):
    from app.services.backup import create_local_snapshot
    with write_lock:
        create_local_snapshot(db.get_env(), "pre_destructive", f"before removing statement {statement_id}")
        res = importer.remove_statement(s, statement_id)
        s.commit()
    return res


@router.post("/statements/{statement_id}/reprocess")
def reprocess_statement(statement_id: int, s: Session = Depends(get_session)):
    st = s.get(Statement, statement_id)
    if st is None:
        raise HTTPException(404, "statement not found")
    if not st.stored_path or not (db.get_env().statements_dir / st.stored_path).exists():
        raise HTTPException(409, "The original file was not kept (retention setting). Upload it again to reprocess.")
    job = ImportJob(file_name=st.file_name, upload_path=st.stored_path, file_sha256=st.file_sha256, status="queued",
                    stages=pipeline.initial_stages(), options={"reprocess_statement_id": st.id, "account_id": st.account_id})
    s.add(job)
    audit(s, "reprocess", "statement", st.id, {})
    s.commit()
    _notify()
    return job_dict(job)


@router.post("/statements/reread-outdated")
def reread_outdated(s: Session = Depends(get_session)):
    """Re-read every kept statement that an older parser read, once per file, so new details
    (balances, card due dates, product names) are picked up. Corrections are kept, as with reprocess."""
    from app.services.overview import outdated_statements
    seen: set[str] = set()
    jobs = []
    for row in outdated_statements(s):
        st = s.get(Statement, row["statement_id"])
        if st is None or st.file_sha256 in seen or not (db.get_env().statements_dir / st.stored_path).exists():
            continue
        first = s.scalar(select(Statement).where(Statement.file_sha256 == st.file_sha256, Statement.deleted_at.is_(None))
                         .order_by(Statement.id)) or st
        seen.add(st.file_sha256)
        job = ImportJob(file_name=first.file_name, upload_path=first.stored_path, file_sha256=first.file_sha256, status="queued",
                        stages=pipeline.initial_stages(),
                        options={"reprocess_statement_id": first.id, "account_id": first.account_id})
        s.add(job)
        audit(s, "reprocess", "statement", first.id, {"reason": "parser upgrade"})
        jobs.append(job)
    s.commit()
    if jobs:
        _notify()
    return {"queued": len(jobs), "jobs": [job_dict(j) for j in jobs]}


@router.get("/statements/{statement_id}/original")
def download_original(statement_id: int, s: Session = Depends(get_session)):
    st = s.get(Statement, statement_id)
    if st is None or not st.stored_path:
        raise HTTPException(404, "original not stored")
    env = db.get_env()
    data = read_encrypted(env.statements_dir / st.stored_path, env.file_key)
    mime = {"pdf": "application/pdf", "csv": "text/csv", "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "xls": "application/vnd.ms-excel", "image": "application/octet-stream"}.get(st.file_kind, "application/octet-stream")
    return Response(data, media_type=mime, headers={"Content-Disposition": f'attachment; filename="{importer.safe_filename(st.file_name)}"'})


@router.get("/statements/{statement_id}/pages/{page}.png")
def page_image(statement_id: int, page: int, s: Session = Depends(get_session)):
    """Render a statement page for source verification (unencrypted PDFs and images only)."""
    import fitz
    st = s.get(Statement, statement_id)
    if st is None or not st.stored_path:
        raise HTTPException(404, "original not stored")
    if st.is_password_protected:
        raise HTTPException(409, "Password-protected statements are not previewed (the password is never stored)")
    env = db.get_env()
    data = read_encrypted(env.statements_dir / st.stored_path, env.file_key)
    if st.file_kind == "image":
        return Response(data, media_type="image/png")
    if st.file_kind != "pdf":
        raise HTTPException(409, "No page preview for spreadsheets")
    with fitz.open(stream=data, filetype="pdf") as doc:
        if not (1 <= page <= doc.page_count):
            raise HTTPException(404, "page out of range")
        pix = doc[page - 1].get_pixmap(dpi=110)
        png = pix.tobytes("png")
    return Response(png, media_type="image/png", headers={"Cache-Control": "no-store"})


@router.get("/coverage")
def coverage(start: str | None = None, end: str | None = None, s: Session = Depends(get_session)):
    e = date.fromisoformat(end) if end else date.today()
    st = date.fromisoformat(start) if start else date(e.year - 1, e.month, 1)
    return coverage_matrix(s, st, e)


__all__ = ["router", "write_lock"]
