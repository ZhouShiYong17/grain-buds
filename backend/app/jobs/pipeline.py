"""Import job pipeline with real, persisted stage progress.

Extraction stages run outside the database write lock; everything that changes financial data
(duplicate detection, canonical events, classification, matching) commits in ONE transaction under
`write_lock`, so an interrupted job never leaves partial data and re-running is idempotent."""
from __future__ import annotations

import logging
import threading
import time
import traceback
from datetime import datetime

from sqlalchemy import select, func, or_

from app.db import get_env, session_scope, write_lock
from app.importing import filetypes, pdf, tabular
from app.importing.model import ParsedDocument
from app.importing.statement_parser import parse_lines
from app.models import ImportJob, ImportProfile, ReviewItem, Statement, StatementPage, utcnow
from app.security.crypto import read_encrypted
from app.services import importer
from app.services.settings import audit, get_section

log = logging.getLogger("fm.jobs")

STAGES: list[tuple[str, str]] = [
    ("uploaded", "Uploaded"), ("validation", "File validation"), ("security", "Security and format checks"),
    ("password", "Password"), ("extraction", "Text and table extraction"), ("ocr", "OCR"),
    ("bank", "Bank identification"), ("account", "Account identification"), ("period", "Statement period"),
    ("transactions", "Transaction extraction"), ("normalisation", "Data normalisation"),
    ("reconciliation", "Balance reconciliation"), ("duplicates", "Duplicate detection"),
    ("merchants", "Merchant identification"), ("categorisation", "Categorisation"),
    ("transfers", "Transfer matching"), ("confidence", "Confidence assessment"), ("review", "Review"),
    ("finalisation", "Finalisation"), ("analytics", "Analytics refresh"),
]

# Passwords live only in memory, keyed by job id; removed after use. Never logged or persisted.
_passwords: dict[int, str] = {}
_pw_lock = threading.Lock()


def set_password(job_id: int, password: str) -> None:
    with _pw_lock:
        _passwords[job_id] = password


def _take_password(job_id: int) -> str | None:
    with _pw_lock:
        return _passwords.get(job_id)


def _drop_password(job_id: int) -> None:
    with _pw_lock:
        _passwords.pop(job_id, None)


def initial_stages() -> list[dict]:
    return [{"key": k, "label": label, "status": "pending", "message": None, "started_at": None, "finished_at": None}
            for k, label in STAGES]


class Cancelled(Exception):
    pass


class Waiting(Exception):
    def __init__(self, status: str, stage: str, message: str, result: dict | None = None):
        super().__init__(message)
        self.status, self.stage, self.message, self.result = status, stage, message, result


class Tracker:
    def __init__(self, job_id: int):
        self.job_id = job_id

    def _update(self, fn) -> None:
        with session_scope() as s:
            job = s.get(ImportJob, self.job_id)
            if job is None:
                raise Cancelled()
            stages = [dict(x) for x in (job.stages or initial_stages())]
            fn(job, stages)
            job.stages = stages
            job.updated_at = utcnow()

    def check_cancel(self) -> None:
        with session_scope() as s:
            job = s.get(ImportJob, self.job_id)
            if job is None or job.cancel_requested:
                raise Cancelled()

    def set(self, key: str, status: str, message: str | None = None) -> None:
        now = utcnow().isoformat()

        def fn(job, stages):
            for st in stages:
                if st["key"] == key:
                    if status == "running" and not st.get("started_at"):
                        st["started_at"] = now
                    if status in ("done", "skipped", "failed", "waiting"):
                        st["finished_at"] = now
                        st["started_at"] = st.get("started_at") or now
                    st["status"] = status
                    if message is not None:
                        st["message"] = message
            if status == "running":
                job.stage = key
        self._update(fn)

    def run(self, key: str, message: str | None = None):
        self.check_cancel()
        self.set(key, "running", message)


def _load_bytes(job: ImportJob) -> bytes:
    env = get_env()
    return read_encrypted(env.statements_dir / job.upload_path, env.file_key)


def process(job_id: int) -> None:
    t0 = time.monotonic()
    tr = Tracker(job_id)
    with session_scope() as s:
        job = s.get(ImportJob, job_id)
        if job is None:
            return
        job.status, job.started_at, job.attempts = "running", job.started_at or utcnow(), (job.attempts or 0) + 1
        job.error = None
        if not job.stages:
            job.stages = initial_stages()
        file_name, options = job.file_name, dict(job.options or {})
        data = _load_bytes(job)
        sha = job.file_sha256
    try:
        tr.set("uploaded", "done", f"{len(data):,} bytes")
        tr.run("validation")
        kind = filetypes.sniff(data, file_name)
        tr.set("validation", "done", f"Detected {kind.upper()} content")
        tr.run("security")
        doc = _extract(tr, job_id, data, kind, options)
        if doc.needs_mapping:
            raise Waiting("awaiting_input", "transactions", "Column mapping required for this spreadsheet",
                          doc.needs_mapping)
        tr.run("bank")
        sections = doc.sections
        inst = sections[0].institution_code if sections else None
        tr.set("bank", "done", (inst or "unrecognised").upper() + (" (generic layout)" if not inst else ""))
        tr.run("account")
        tr.set("account", "done", ", ".join(
            f"{s_.statement_type.replace('_', ' ')} {('••' + s_.account_last4) if s_.account_last4 else '(number not found)'}"
            for s_ in sections))
        tr.run("period")
        ps = sections[0] if sections else None
        tr.set("period", "done", f"{ps.period_start} → {ps.period_end}" if ps and ps.period_start else "Not stated in document")
        tr.run("transactions")
        n = sum(len(s_.records) for s_ in sections)
        if n == 0:
            raise RuntimeError("No transactions were found in this document. If it is an unusual layout, "
                               "try the AI-assisted extraction or a CSV export from your bank.")
        tr.set("transactions", "done", f"{n} rows extracted")
        tr.run("normalisation")
        invalid = sum(1 for s_ in sections for r in s_.records if not r.valid)
        tr.set("normalisation", "done", f"{n - invalid} valid, {invalid} need attention" if invalid else f"{n} rows normalised")
        tr.check_cancel()
        # ---------------- single atomic financial write ----------------
        results = []
        with write_lock:
            tr.run("reconciliation")
            with session_scope() as s:
                job = s.get(ImportJob, job_id)
                if job.cancel_requested:
                    raise Cancelled()
                prev_ids: set[int] = set()
                reprocess_id = options.get("reprocess_statement_id")
                previous_accounts = {}
                if reprocess_id:
                    olds = s.scalars(select(Statement).where(Statement.file_sha256 == sha, Statement.deleted_at.is_(None))).all()
                    # A corrected account number must not detach a reviewed ledger
                    # from its source or silently create a replacement account.
                    numbers = {sec.account_last4 for sec in sections if sec.institution_code == "dbs"}
                    for old in olds:
                        prior = old.detected or {}
                        if (prior.get("institution") == "dbs" and prior.get("account_last4")
                                and prior["account_last4"] not in numbers):
                            raise RuntimeError("DBS account numbers changed during parsing. Check the account "
                                               "mapping before reprocessing. Original records were kept.")
                    for old in olds:
                        detected = old.detected or {}
                        key = (detected.get("institution"), detected.get("account_last4"), old.currency, old.statement_type)
                        previous_accounts.setdefault(key, set()).add(old.account_id)
                        for item in s.scalars(select(ReviewItem).where(ReviewItem.statement_id == old.id,
                                                                       ReviewItem.transaction_id.is_not(None))).all():
                            item.statement_id = None
                        prev_ids |= importer.detach_statement_records(s, old.id)
                        s.delete(old)
                    s.flush()
                elif s.scalar(select(Statement.id).where(Statement.file_sha256 == sha, Statement.deleted_at.is_(None))):
                    raise Waiting("duplicate", "duplicates", "This exact file was already imported", {"duplicate_file": True})
                env = get_env()
                retention = get_section(s, "data").get("statement_retention", "keep_encrypted")
                for idx, sec in enumerate(sections):
                    st = Statement(file_name=file_name, file_sha256=sha, file_size=len(data), file_kind=kind,
                                   stored_path=job.upload_path if retention == "keep_encrypted" else None,
                                   is_password_protected=bool(options.get("_encrypted")),
                                   parser_name=doc.parser_name, parser_version=doc.parser_version,
                                   page_count=doc.page_count, status="processing",
                                   detected={"section": idx, "sections": len(sections), "institution": sec.institution_code,
                                             "account_last4": sec.account_last4, "type": sec.statement_type,
                                             "warnings": doc.warnings})
                    from app.models import Institution
                    if sec.institution_code:
                        inst_row = s.scalar(select(Institution).where(Institution.code == sec.institution_code))
                        st.institution_id = inst_row.id if inst_row else None
                    s.add(st)
                    s.flush()
                    for info in doc.page_info:
                        s.add(StatementPage(statement_id=st.id, page_number=info["page"], has_text_layer=info["has_text_layer"],
                                            ocr_used=info["ocr_used"], ocr_confidence=info.get("ocr_confidence"),
                                            width=info.get("width"), height=info.get("height")))
                    sec_opts = dict(options)
                    if reprocess_id:
                        # Match the section identity, never the position of the clicked statement.
                        sec_opts.pop("account_id", None)
                        key = (sec.institution_code, sec.account_last4, sec.currency, sec.statement_type)
                        previous = previous_accounts.get(key, set())
                        if len(previous) == 1 and (sec.account_last4 or len(sections) == 1):
                            sec_opts["account_id"] = next(iter(previous))
                    elif len(sections) > 1 and idx > 0:
                        sec_opts.pop("account_id", None)  # explicit account applies to the first section only
                    counts = importer.finalise_section(s, st, sec, sec_opts, doc.extraction_method, doc.parser_version)
                    counts["statement_id"] = st.id
                    end = sec.period_end or max((r.txn_date for r in sec.records if r.txn_date), default=None)
                    counts["period_end"] = end.isoformat() if end else None
                    counts["institution"] = sec.institution_code
                    results.append(counts)
                if prev_ids:
                    removed = importer.cleanup_after_reprocess(s, prev_ids)
                    results[0]["reprocess_removed"] = len(removed)
                job.statement_id = results[0]["statement_id"] if results else None
                audit(s, "import", "statement", job.statement_id, {"records": sum(r["records"] for r in results)},
                      actor="import")
            recon = ", ".join(r["reconciliation"] for r in results)
            tr.set("reconciliation", "done", recon)
            tr.set("duplicates", "done", f"{sum(r['matched'] for r in results)} matched existing, "
                                         f"{sum(r['possible_duplicates'] for r in results)} possible")
            tr.set("merchants", "done")
        # ---------------- optional AI step (outside the lock; never blocks the import) ----------------
        tr.run("categorisation")
        ai_msg = _ai_categorise([tid for r in results for tid in r.get("transaction_ids", [])], kind)
        tr.set("categorisation", "done", ai_msg)
        if kind == "pdf":
            try:
                from app.ai import manager, transfers
                if manager.provider_for("analysis")[0]:
                    tr.set("transfers", "running", "Checking cross-account matches")
                    transfers.assess([tid for r in results for tid in r.get("transaction_ids", [])])
            except Exception as exc:
                log.warning("Optional transfer analysis skipped (%s)", type(exc).__name__)
        tr.set("transfers", "done")
        tr.set("confidence", "done")
        tr.set("analytics", "running", "Checking recurring payments and monthly activity")
        analysis = {}
        try:
            from app.ai import monthly
            months = {r.txn_date.isoformat()[:7] for sec in sections for r in sec.records if r.valid}
            months.update(r["period_end"][:7] for r in results if r.get("period_end"))
            if kind == "pdf" and months:
                analysis = monthly.refresh(months)
            with write_lock, session_scope() as s:
                for r in results:
                    st = s.get(Statement, r["statement_id"])
                    if st is None:
                        continue
                    r["review_items"] = st.review_count = s.scalar(select(func.count(ReviewItem.id)).where(
                        ReviewItem.status == "open", or_(ReviewItem.statement_id == st.id,
                        ReviewItem.statement_id.is_(None) & ReviewItem.transaction_id.in_(r["transaction_ids"]))))
                    st.status = "review" if st.review_count else "finalised"
        except Exception as exc:
            log.warning("Additional analytics skipped (%s)", type(exc).__name__)
            analysis = {"status": "unavailable"}
        reviews = sum(r["review_items"] for r in results)
        tr.set("review", "done" if reviews == 0 else "waiting", f"{reviews} item(s) in Review Center" if reviews else "Nothing to review")
        tr.set("finalisation", "done")
        tr.set("analytics", "done", "Monthly AI unavailable · local totals ready" if "unavailable" in analysis.values()
               else "Monthly analysis updated")
        if retention_discard(results):
            _discard_original(job_id)
        with session_scope() as s:
            job = s.get(ImportJob, job_id)
            job.status = "completed"
            job.stage = "analytics"
            job.finished_at = utcnow()
            job.duration_ms = int((time.monotonic() - t0) * 1000)
            job.result = {"analysis": analysis, "extractor": getattr(doc, "subscription", None), "sections": [{k: v for k, v in r.items() if k != "transaction_ids"} for r in results],
                          "records": sum(r["records"] for r in results), "new": sum(r["new"] for r in results),
                          "matched": sum(r["matched"] for r in results), "review_items": reviews,
                          "statement_ids": [r["statement_id"] for r in results]}
        _drop_password(job_id)
    except Waiting as w:
        tr.set(w.stage, "waiting", w.message)
        with session_scope() as s:
            job = s.get(ImportJob, job_id)
            job.status = w.status
            job.result = w.result
            job.error = w.message if w.status == "duplicate" else None
            if w.status == "duplicate":
                existing = s.scalar(select(Statement.id).where(Statement.file_sha256 == sha, Statement.deleted_at.is_(None)))
                job.result = {"duplicate_of_statement_id": existing}
                job.finished_at = utcnow()
    except Cancelled:
        _drop_password(job_id)
        with session_scope() as s:
            job = s.get(ImportJob, job_id)
            if job:
                job.status, job.finished_at = "cancelled", utcnow()
    except Exception as exc:  # noqa: BLE001
        _drop_password(job_id)
        msg = _safe_error(exc)
        log.error("job %s failed: %s", job_id, type(exc).__name__)
        log.debug("job %s traceback: %s", job_id, traceback.format_exc(limit=3))
        with session_scope() as s:
            job = s.get(ImportJob, job_id)
            if job:
                job.status, job.error, job.finished_at = "failed", msg, utcnow()
                stages = [dict(x) for x in (job.stages or [])]
                for st in stages:
                    if st["key"] == job.stage and st["status"] == "running":
                        st["status"], st["message"] = "failed", msg
                job.stages = stages


def retention_discard(results) -> bool:
    with session_scope() as s:
        return get_section(s, "data").get("statement_retention") == "discard_after_import"


def _discard_original(job_id: int) -> None:
    with session_scope() as s:
        job = s.get(ImportJob, job_id)
        if job and job.upload_path:
            still_used = s.scalar(select(Statement.id).where(Statement.stored_path == job.upload_path))
            if not still_used:
                p = get_env().statements_dir / job.upload_path
                if p.exists():
                    p.unlink()


def _safe_error(exc: Exception) -> str:
    """User-facing error text that never contains document content or passwords."""
    if isinstance(exc, filetypes.FileRejected):
        return f"File rejected: {exc}"
    if isinstance(exc, pdf.PdfError):
        return str(exc)
    if isinstance(exc, RuntimeError):
        return str(exc)[:500]
    return f"Processing failed ({type(exc).__name__}). The file may be corrupted or in an unsupported layout."


def _extract(tr: Tracker, job_id: int, data: bytes, kind: str, options: dict) -> ParsedDocument:
    if kind == "pdf":
        encrypted = pdf.is_encrypted(data)
        options["_encrypted"] = encrypted
        if encrypted:
            with session_scope() as s:
                job = s.get(ImportJob, job_id)
                job.options = {**(job.options or {}), "_encrypted": True}
        tr.set("security", "done", "Encrypted PDF" if encrypted else "PDF structure OK")
        if encrypted:
            pw = _take_password(job_id)
            if not pw:
                raise Waiting("awaiting_password", "password", "This PDF is password-protected")
            tr.run("password")
            try:
                d = pdf.open_pdf(data, pw)
            except pdf.WrongPassword:
                _drop_password(job_id)
                raise Waiting("awaiting_password", "password", "Incorrect password — please try again",
                              {"wrong_password": True})
            tr.set("password", "done", "Decrypted in memory")
        else:
            tr.set("password", "skipped", "Not required")
            d = pdf.open_pdf(data)
        tr.run("extraction")
        try:
            pages, info, method = pdf.extract_lines(d, progress=lambda m: tr.set("ocr", "running", m))
        finally:
            d.close()
        ocr_pages = sum(1 for i in info if i["ocr_used"])
        tr.set("extraction", "done", f"{len(pages)} page(s), method: {method}")
        tr.set("ocr", "done" if ocr_pages else "skipped",
               f"OCR on {ocr_pages} page(s)" if ocr_pages else "Text layer present — OCR not needed")
        from app.ai import document, manager
        provider, _ = manager.provider_for("document")
        if provider and options.get("allow_ai_extraction") is not False:
            label = f"{provider.meta.name} / {provider.model or 'default'}"
            tr.run("extraction", f"{label} · PDF")
            doc = document.extract(pages, options.get("profile"), provider, tr.check_cancel)
            doc.subscription = {"provider": provider.meta.id, "model": provider.model}
            tr.set("extraction", "done", f"{label} · {len(pages)} pages · {method}")
        else:
            doc = parse_lines(pages, options.get("profile"))
            doc.extraction_method = method
        doc.page_info = info
        return doc
    if kind == "image":
        tr.set("security", "done", "Image file")
        tr.set("password", "skipped", "Not required")
        tr.run("extraction")
        tr.set("ocr", "running", "Recognising text")
        pages, info, method = pdf.image_lines(data)
        tr.set("extraction", "done", "Image")
        conf = info[0].get("ocr_confidence") or 0
        tr.set("ocr", "done", f"Mean OCR confidence {conf:.0%}")
        doc = parse_lines(pages, options.get("profile"))
        doc.page_info, doc.extraction_method = info, "ocr"
        for sec in doc.sections:
            for r in sec.records:
                r.method = "ocr"
        return doc
    # tabular
    tr.set("security", "done", "Spreadsheet values only (formulas/macros never executed)")
    tr.set("password", "skipped", "Not required")
    tr.run("extraction")
    rows = tabular.read_rows(data, kind)
    tr.set("extraction", "done", f"{len(rows)} rows read")
    tr.set("ocr", "skipped", "Not applicable")
    mapping = options.get("mapping")
    if not mapping:
        mapping = tabular.suggest_mapping(rows)
        if rows:
            with session_scope() as s:
                headers = {tabular.header_signature(row): i for i, row in reversed(list(enumerate(rows[:20]))) if len(row) >= 3}
                prof = s.scalar(select(ImportProfile).where(ImportProfile.header_signature.in_(headers.keys()))
                                .order_by(ImportProfile.id.desc()))
                if prof:
                    idx = headers[prof.header_signature]
                    mapping = {**prof.mapping, "header_row": idx, "header": rows[idx],
                               "signature": prof.header_signature, "confidence": 1.0, "profile_id": prof.id}
                    prof.use_count += 1
                    if prof.account_id and not options.get("account_id"):
                        options["account_id"] = prof.account_id
    if options.get("preview_mapping") or not tabular.mapping_is_complete(mapping) or mapping.get("confidence", 0) < 0.6:
        doc = ParsedDocument(parser_name="tabular", parser_version=tabular.PARSER_VERSION, extraction_method=kind)
        doc.needs_mapping = {"mapping": mapping, "preview": rows[:20], "columns": max((len(r) for r in rows[:50]), default=0)}
        return doc
    doc = tabular.parse_with_mapping(rows, mapping, kind)
    doc.page_info = []
    return doc


def _ai_categorise(txn_ids: list[int], kind: str) -> str:
    if not txn_ids:
        return "No new transactions"
    try:
        from app.ai.tasks import ai_classify_transactions
        from app.services.settings import get_section
        from app.db import session_scope
        with session_scope() as session:
            if not get_section(session, "classification").get("ai_enabled_for_unknown", True):
                return "AI classification disabled"
            if kind != "pdf" and get_section(session, "ai").get("tasks", {}).get("classification") in ("codex_cli", "claude_cli"):
                return "Subscription classification is limited to PDF statements"
        return ai_classify_transactions(txn_ids)
    except Exception as exc:  # noqa: BLE001 - AI must never break imports
        log.warning("AI categorisation skipped: %s", type(exc).__name__)
        return "AI unavailable — rule-based categorisation used"


def started_at_iso(dt: datetime | None) -> str | None:
    return dt.isoformat() if dt else None
