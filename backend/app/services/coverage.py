"""Statement coverage matrix (account × month) and data-quality metrics."""
from __future__ import annotations

import calendar
from datetime import date, timedelta

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import (
    Account, AccountBalanceSnapshot, ExtractedRecord, ReviewItem, Statement, Transaction, TransactionRelationship,
)
from app.services.analytics import add_months


def _months(start: date, end: date) -> list[str]:
    out, cur = [], date(start.year, start.month, 1)
    while cur <= end:
        out.append(cur.strftime("%Y-%m"))
        cur = add_months(cur, 1)
    return out


def coverage_matrix(s: Session, start: date, end: date) -> dict:
    accounts = s.scalars(select(Account).where(Account.is_archived.is_(False)).order_by(Account.id)).all()
    stmts = s.scalars(select(Statement).where(Statement.deleted_at.is_(None), Statement.period_start.is_not(None))).all()
    months = _months(start, end)
    rows = []
    for a in accounts:
        a_st = [x for x in stmts if x.account_id == a.id]
        has_txn = s.scalar(select(func.count()).select_from(Transaction).where(
            Transaction.account_id == a.id, Transaction.deleted_at.is_(None))) or 0
        cells = []
        first_cov = min((x.period_start for x in a_st), default=None)
        for ym in months:
            y, m = int(ym[:4]), int(ym[5:])
            ms, me = date(y, m, 1), date(y, m, calendar.monthrange(y, m)[1])
            days = set()
            issues = False
            overlap_days = 0
            ids = []
            for x in a_st:
                lo, hi = max(ms, x.period_start), min(me, x.period_end or x.period_start)
                if lo <= hi:
                    ids.append(x.id)
                    rng = {lo + timedelta(days=i) for i in range((hi - lo).days + 1)}
                    overlap_days += len(days & rng)
                    days |= rng
                    if x.reconciliation_status in ("mismatch", "requires_review"):
                        issues = True
            total_days = (me - ms).days + 1
            if a.account_type in ("cash_wallet", "cpf_oa", "cpf_sa", "cpf_ma", "cpf_ra", "other_asset", "other_liability") \
                    and not a_st:
                status = "not_applicable"
            elif first_cov is None and not has_txn:
                status = "missing"
            elif first_cov is not None and me < first_cov:
                status = "not_applicable"  # before tracking started
            elif len(days) >= total_days:
                status = "issue" if issues else "complete"
            elif days:
                status = "issue" if issues else "partial"
            else:
                status = "missing"
            if ms > date.today():
                status = "future"
            cells.append({"month": ym, "status": status, "covered_days": len(days), "days": total_days,
                          "overlap_days": overlap_days, "statement_ids": ids})
        rows.append({"account_id": a.id, "account": a.name, "type": a.account_type, "cells": cells})
    return {"months": months, "rows": rows}


def day_coverage(s: Session, start: date, end: date, account_ids: list[int] | None = None) -> dict[date, str]:
    """Per-day coverage status across (selected) statement-tracked accounts: covered | partial | missing."""
    q = select(Statement).where(Statement.deleted_at.is_(None), Statement.period_start.is_not(None))
    stmts = s.scalars(q).all()
    tracked = {x.account_id for x in stmts if x.account_id}
    if account_ids is not None:
        tracked &= set(account_ids)
    if not tracked:
        return {}
    out = {}
    d = start
    while d <= end:
        covered = {x.account_id for x in stmts if x.account_id in tracked and x.period_start <= d <= (x.period_end or x.period_start)}
        out[d] = "covered" if covered == tracked else ("partial" if covered else "missing")
        d += timedelta(days=1)
    return out


def period_coverage_note(s: Session, start: date, end: date, account_ids: list[int] | None = None) -> dict:
    dc = day_coverage(s, start, end, account_ids)
    if not dc:
        return {"status": "unknown", "message": "No statements imported yet for this period.", "missing_days": 0}
    missing = sum(1 for v in dc.values() if v == "missing")
    partial = sum(1 for v in dc.values() if v == "partial")
    days_past = [d for d in dc if d <= date.today()]
    missing_past = sum(1 for d in days_past if dc[d] == "missing")
    partial_past = sum(1 for d in days_past if dc[d] == "partial")
    if missing_past == 0 and partial_past == 0:
        return {"status": "complete", "message": "All tracked accounts are covered for this period.", "missing_days": 0}
    return {"status": "incomplete", "missing_days": missing_past, "partial_days": partial_past,
            "message": _coverage_message(missing_past, partial_past),
            "_total_missing": missing, "_total_partial": partial}


def _coverage_message(missing: int, partial: int) -> str:
    parts = []
    if missing:
        parts.append(f"{missing} day{'s' if missing != 1 else ''} with no statement from any account")
    if partial:
        parts.append(f"{partial} day{'s' if partial != 1 else ''} where some accounts have no statement")
    return " and ".join(parts).capitalize() + ". Totals may be understated until those statements are imported."


def data_quality(s: Session) -> dict:
    base = s.query
    n_stmt = s.scalar(select(func.count()).select_from(Statement).where(Statement.deleted_at.is_(None))) or 0
    n_rec = s.scalar(select(func.count()).select_from(ExtractedRecord)) or 0
    live = Transaction.deleted_at.is_(None)
    n_txn = s.scalar(select(func.count()).select_from(Transaction).where(live)) or 0
    confirmed = s.scalar(select(func.count()).select_from(Transaction).where(live, Transaction.review_status != "needs_review")) or 0
    unclassified = s.scalar(select(func.count()).select_from(Transaction).where(
        live, (Transaction.txn_type == "unclassified") | ((Transaction.txn_type == "expense") & Transaction.category_id.is_(None)))) or 0
    dup = s.scalar(select(func.count()).select_from(ReviewItem).where(ReviewItem.kind == "possible_duplicate", ReviewItem.status == "open")) or 0
    unmatched_transfers = s.scalar(select(func.count()).select_from(Transaction).where(
        live, Transaction.txn_type == "transfer_external", Transaction.purpose == "unknown")) or 0
    suggested_links = s.scalar(select(func.count()).select_from(TransactionRelationship).where(
        TransactionRelationship.status == "suggested")) or 0
    recon = dict(s.execute(select(Statement.reconciliation_status, func.count()).where(Statement.deleted_at.is_(None))
                           .group_by(Statement.reconciliation_status)).all())
    missing_fx = s.scalar(select(func.count()).select_from(Transaction).where(live, Transaction.base_amount_minor.is_(None))) or 0
    low_conf = s.scalar(select(func.count()).select_from(ExtractedRecord).where(ExtractedRecord.confidence < 0.75)) or 0
    invalid = s.scalar(select(func.count()).select_from(ExtractedRecord).where(ExtractedRecord.validation_status == "invalid")) or 0
    stale = []
    for a in s.scalars(select(Account).where(Account.is_archived.is_(False))).all():
        last = s.scalar(select(func.max(AccountBalanceSnapshot.as_of_date)).where(AccountBalanceSnapshot.account_id == a.id))
        if last is None or (date.today() - last).days > 45:
            stale.append({"account_id": a.id, "account": a.name, "last_balance_date": last.isoformat() if last else None})
    end = date.today()
    start = date(end.year - 1, end.month, 1)
    cov = coverage_matrix(s, start, end)
    missing_months = sum(1 for r in cov["rows"] for c in r["cells"] if c["status"] == "missing")
    open_reviews = s.scalar(select(func.count()).select_from(ReviewItem).where(ReviewItem.status == "open")) or 0
    del base
    return {"statements": n_stmt, "extracted_records": n_rec, "transactions": n_txn, "confirmed_transactions": confirmed,
            "provisional_transactions": n_txn - confirmed, "unclassified": unclassified, "unresolved_duplicates": dup,
            "unmatched_transfers": unmatched_transfers, "suggested_links": suggested_links,
            "reconciliation": recon, "missing_months": missing_months, "missing_exchange_rates": missing_fx,
            "stale_balances": stale, "low_confidence_extractions": low_conf, "invalid_records": invalid,
            "open_review_items": open_reviews,
            "notes": [
                "Provisional transactions are included in 'All data' mode and excluded in 'Confirmed only' mode.",
                "Transactions without an exchange rate are excluded from totals until a rate is provided.",
                "Missing coverage means figures for that month may be understated — missing data is never shown as zero spending.",
            ]}
