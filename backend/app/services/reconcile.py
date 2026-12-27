"""Statement reconciliation. Never claims success without sufficient source information and never
creates adjustment transactions to force agreement."""
from __future__ import annotations

from decimal import Decimal

from app.importing.model import ParsedSection

RECONCILED = "reconciled"
PARTIAL = "partially_reconciled"
UNAVAILABLE = "unavailable"
MISMATCH = "mismatch"
REVIEW = "requires_review"


def reconcile_section(sec: ParsedSection) -> dict:
    recs = [r for r in sec.records if r.amount is not None]
    credits = sum((r.amount for r in recs if r.amount > 0), Decimal(0))
    debits = sum((-r.amount for r in recs if r.amount < 0), Decimal(0))
    net = credits - debits
    out: dict = {"credits": str(credits), "debits": str(debits), "record_count": len(recs),
                 "checks": [], "possible_causes": []}
    invalid = [r.row_index for r in sec.records if r.amount is None or r.txn_date is None]
    if invalid:
        out["checks"].append({"check": "record_validity", "ok": False, "rows": invalid[:50]})
        out["possible_causes"].append("Some rows have a missing date or amount")
    # running balance continuity
    breaks = []
    prev = sec.opening_balance
    running_checked = 0
    for r in recs:
        if r.balance_after is not None and prev is not None:
            running_checked += 1
            if prev + r.amount != r.balance_after:
                breaks.append({"row": r.row_index, "expected": str(prev + r.amount), "statement": str(r.balance_after),
                               "difference": str(r.balance_after - (prev + r.amount))})
        if r.balance_after is not None:
            prev = r.balance_after
        elif prev is not None:
            prev = prev + r.amount
    if running_checked:
        out["checks"].append({"check": "running_balance", "ok": not breaks, "rows_checked": running_checked,
                              "breaks": breaks[:20]})
        if breaks:
            out["possible_causes"].append(
                f"Running balance breaks after {len(breaks)} row(s) — a transaction may be missing, duplicated or misread")
    # totals provided by the statement
    if sec.total_debits is not None:
        ok = sec.total_debits == debits
        out["checks"].append({"check": "total_debits", "ok": ok, "statement": str(sec.total_debits), "calculated": str(debits)})
        if not ok:
            out["possible_causes"].append("Sum of debits differs from the statement's total withdrawals")
    if sec.total_credits is not None:
        ok = sec.total_credits == credits
        out["checks"].append({"check": "total_credits", "ok": ok, "statement": str(sec.total_credits), "calculated": str(credits)})
        if not ok:
            out["possible_causes"].append("Sum of credits differs from the statement's total deposits")
    # opening + net = closing (owner perspective: card balances are negative liabilities)
    if sec.opening_balance is not None and sec.closing_balance is not None:
        calculated = sec.opening_balance + net
        diff = sec.closing_balance - calculated
        out.update({"source_opening": str(sec.opening_balance), "calculated_closing": str(calculated),
                    "source_closing": str(sec.closing_balance), "difference": str(diff)})
        eq = "previous balance + payments/credits − purchases/charges = new balance" if sec.statement_type == "credit_card" \
            else "opening balance + credits − debits = closing balance"
        out["equation"] = eq
        out["checks"].append({"check": "balance_equation", "ok": diff == 0, "difference": str(diff)})
        if diff != 0:
            out["possible_causes"].append(
                "Opening balance plus transactions does not equal the closing balance — check for missing pages, "
                "unread rows or statement summary lines")
            status = MISMATCH
        else:
            status = RECONCILED if not invalid and not breaks else REVIEW
    else:
        out["missing"] = [k for k, v in (("opening balance", sec.opening_balance), ("closing balance", sec.closing_balance)) if v is None]
        if running_checked and not breaks:
            status = PARTIAL
        elif breaks:
            status = MISMATCH
        elif any(c["check"].startswith("total_") for c in out["checks"]):
            status = PARTIAL if all(c["ok"] for c in out["checks"] if c["check"].startswith("total_")) else MISMATCH
        else:
            status = UNAVAILABLE
            out["possible_causes"].append("The source does not include opening/closing balances, so totals cannot be verified")
    if status == RECONCILED and invalid:
        status = REVIEW
    out["status"] = status
    return out
