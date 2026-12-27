"""Monthly import analysis. Never use model output as a source of ledger values."""
import hashlib
import json
import logging
import re
from collections import Counter
from datetime import date, timedelta
from threading import Lock

from sqlalchemy import select

from app.ai import manager
from app.db import session_scope, write_lock
from app.models import (Category, Insight, RecurringOccurrence, RecurringPattern, ReviewItem,
                        Transaction, TransactionRelationship, utcnow)
from app.services import analytics as a, insights, planning
from app.services.coverage import period_coverage_note
from app.services.settings import get_section, set_section

log = logging.getLogger("fm.monthly")
_serial = Lock()
SYSTEM = """Write a short monthly personal finance briefing in both Simplified Chinese and English.
Use only supplied recorded activity. Focus on the strongest spending driver, savings or investment flows
and a concrete check for the user. Treat buys as investing, never spending. Confirmed transfers and card
repayments are already excluded. Suggested matches are uncertain. Check subscription price changes,
unusual spending and duplicate flags. Do not infer missing activity or annualise. When coverage is incomplete
do not claim month-to-month trends. No numbers, currencies, investment advice, credentials or links.
Write one or two short sentences per language. Select the most useful follow-up view."""
SCHEMA = {"type": "object", "properties": {
    "zh": {"type": "string"}, "en": {"type": "string"},
    "focus": {"type": "string", "enum": ["review", "recurring", "spending", "investments", "insights"]}},
    "required": ["zh", "en", "focus"]}


def snapshot(s, month):
    start, end = a.month_bounds(month)
    prev = start - timedelta(days=1)
    f = a.Filters(start, end)
    before = a.Filters(prev.replace(day=1), prev)
    now, last = a.totals(s, f), a.totals(s, before)
    complete = all(period_coverage_note(s, x.start, x.end)["status"] == "complete" for x in (before, f))
    system = dict(s.execute(select(Category.id, Category.key).where(Category.is_system.is_(True))).all())
    cats = a.category_breakdown(s, f, compare=before)
    top = [{"category": system.get(c["category_id"], "other"), "amount": c["amount_minor"],
            "change": c["change_minor"] if complete else None} for c in cats[:5]]
    tx = select(Transaction.id).where(Transaction.txn_date.between(start, end), Transaction.deleted_at.is_(None))
    counts = Counter(s.scalars(select(ReviewItem.kind).where(ReviewItem.transaction_id.in_(tx),
                                                            ReviewItem.status == "open")))
    links = Counter(s.scalars(select(TransactionRelationship.kind).where(
        TransactionRelationship.from_txn_id.in_(tx), TransactionRelationship.status == "confirmed")))
    patterns = s.scalars(select(RecurringPattern).where(RecurringPattern.id.in_(
        select(RecurringOccurrence.pattern_id).where(RecurringOccurrence.occurred_on.between(start, end))),
        RecurringPattern.status != "ignored")).all()
    signals = list(s.scalars(select(Insight.fingerprint).where(Insight.period_key == month,
                          Insight.kind == "anomaly", Insight.status != "dismissed")))
    repeated = sum(":repeat:" in key for key in signals)
    investments = a.investment_flows(s, f).get(month, {})
    return {"income": now["income_minor"], "spending": now["expense_minor"], "savings": now["net_savings_minor"],
            "previous_spending": last["expense_minor"] if complete else None, "coverage_complete": complete,
            "top_categories": top, "investment_buys": investments.get("buys", 0), "investment_sales": investments.get("sales", 0),
            "confirmed_transfers": links["transfer"], "card_repayments": links["cc_payment"],
            "check_matches": counts["possible_transfer"] + counts["possible_cc_payment"],
            "duplicates": counts["possible_duplicate"], "repeated_charges": repeated,
            "unusual": max(counts["unusual_transaction"], len(signals)-repeated),
            "recurring": len(patterns), "subscriptions": sum(bool(p.is_subscription) for p in patterns),
            "price_rises": sum(1 for p in patterns if p.price_change and p.price_change.get("date","").startswith(month)
                               and p.price_change["to_minor"] > p.price_change["from_minor"])}


def _digest(facts):
    return hashlib.sha256(json.dumps(facts, sort_keys=True).encode()).hexdigest()


def read(s, month):
    entry = get_section(s, "brief:"+month)
    if not entry:
        return {}
    facts = snapshot(s, month)
    if entry["digest"] != _digest(facts):
        return {"stale": True}
    return {**entry, "facts": facts}


def _brief(month):
    with session_scope() as s:
        facts = snapshot(s, month)
        digest = _digest(facts)
        previous = get_section(s, "brief:"+month)
    p, _ = manager.provider_for("analysis")
    if not p:
        return "local"
    if (previous.get("digest"), previous.get("provider"), previous.get("model")) == (digest, p.meta.id, p.model):
        return "cached"
    out, meta = manager.call_json("analysis", SYSTEM, json.dumps(facts), SCHEMA, timeout=100)
    if not isinstance(out, dict) or out.get("focus") not in SCHEMA["properties"]["focus"]["enum"]:
        raise ValueError("invalid summary")
    for k in ("zh", "en"):
        if not isinstance(out.get(k), str) or not 1 <= len(out[k].strip()) <= 500 or re.search(r"[\d<>]|https?://", out[k]):
            raise ValueError("unsupported summary text")
    with write_lock, session_scope() as s:
        if _digest(snapshot(s, month)) != digest:
            return "changed"
        set_section(s, "brief:"+month, {"digest": digest, "zh": out["zh"], "en": out["en"], "focus": out["focus"],
                    "provider": meta["provider"], "model": meta.get("model"), "generated": utcnow().isoformat()})
    return "ready"


def refresh(months):
    # Imports may finish on two workers. Keep model calls outside transactions and ledger locks.
    results = {}
    with _serial:
        with write_lock, session_scope() as s:
            planning.detect_recurring(s)
            for month in sorted(months):
                start, end = a.month_bounds(month)
                insights.generate(s, month, today=max(date.today(), start))
        for month in sorted(months, reverse=True):
            try:
                results[month] = _brief(month)
            except Exception as exc:
                log.warning("Monthly analysis skipped (%s)", type(exc).__name__)
                results[month] = "unavailable"
    return results
