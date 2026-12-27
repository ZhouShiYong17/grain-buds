"""AI-assisted tasks. Each validates model output strictly and degrades to deterministic behaviour."""
from __future__ import annotations

import logging
import re
from collections import defaultdict

from sqlalchemy import select

from app import accounting as A
from app.ai import manager
from app.ai.base import AIError, AIUnavailable
from app.ai.safety import UNTRUSTED_PREAMBLE, neutralise, wrap_data
from app.db import session_scope, write_lock
from app.models import Account, Category, ClassificationHistory, Merchant, ReviewItem, Transaction, utcnow
from app.services import ledger
from app.services.merchants import add_alias, description_key, get_or_create_merchant
from app.services.settings import get_section

log = logging.getLogger("fm.ai.tasks")
EXPENSE_TYPES_ALLOWED = ["expense", "fee", "tax", "transfer_external", "cc_payment", "transfer_internal",
                         "cash_withdrawal", "investment_buy", "loan_repayment", "unclassified"]
INFLOW_TYPES_ALLOWED = ["income_salary", "income_bonus", "income_interest", "income_dividend", "income_other", "refund",
                        "reimbursement", "transfer_external", "transfer_internal", "cc_payment", "investment_sell",
                        "cash_deposit", "unclassified"]


def _amount_bucket(minor: int, currency: str = "SGD") -> str:
    from app.money import from_minor
    v = abs(from_minor(minor, currency))
    for lim, label in ((10, "<10"), (50, "10-50"), (200, "50-200"), (1000, "200-1000"), (5000, "1000-5000")):
        if v < lim:
            return label
    return "5000+"


def _schema(category_keys: list[str]) -> dict:
    item = {"type": "object", "properties": {
        "i": {"type": "integer"},
        "merchant_name": {"type": "string"},
        "suggested_transaction_type": {"type": "string", "enum": sorted(set(EXPENSE_TYPES_ALLOWED + INFLOW_TYPES_ALLOWED))},
        "category_key": {"type": "string", "enum": category_keys + ["unknown"]},
        "confidence": {"type": "number"},
        "explanation": {"type": "string"},
        "requires_review": {"type": "boolean"}},
        "required": ["i", "merchant_name", "suggested_transaction_type", "category_key", "confidence", "explanation",
                     "requires_review"]}
    return {"type": "object", "properties": {"items": {"type": "array", "items": item}}, "required": ["items"]}


SYSTEM_CLASSIFY = (
    "You classify Singapore personal bank and credit card transactions for a personal finance app. "
    "For each numbered transaction return: a clean merchant_name (brand only, no locations/reference numbers), "
    "suggested_transaction_type, category_key chosen ONLY from the allowed list (use 'unknown' if unsure), a "
    "confidence between 0 and 1, a short explanation, and requires_review=true when the purpose is ambiguous "
    "(e.g. PayNow/FAST transfers to individuals). Distinguish Grab products: GrabFood = food delivery, Grab rides = "
    "ride-hailing, GrabPay top-ups are wallet top-ups. Identify unit trust subscriptions, brokerage trades and redemptions as investment_buy or investment_sell. Insurance premiums are expenses. Never infer internal transfers from a single PayNow line. Never invent amounts or transactions. " + UNTRUSTED_PREAMBLE
)


def validate_classification(item: dict, n: int, allowed_keys: set[str], direction: str) -> dict | None:
    """Return a cleaned suggestion or None if the item is invalid/inconsistent."""
    try:
        i = int(item["i"])
        ttype = str(item["suggested_transaction_type"])
        cat = str(item["category_key"])
        conf = float(item["confidence"])
        name = str(item["merchant_name"]).strip()
        expl = str(item.get("explanation", ""))[:200]
    except (KeyError, TypeError, ValueError):
        return None
    if not (0 <= i < n):
        return None
    if cat != "unknown" and cat not in allowed_keys:
        return None  # invented category
    if ttype not in A.TXN_TYPES:
        return None
    allowed_types = EXPENSE_TYPES_ALLOWED if direction == "out" else INFLOW_TYPES_ALLOWED
    if ttype not in allowed_types:
        return None  # inconsistent with money direction
    if not (0.0 <= conf <= 1.0):
        return None
    if len(name) > 60 or "\n" in name or re.search(r"\d{4,}", name):
        name = ""
    return {"i": i, "txn_type": ttype, "category_key": None if cat == "unknown" else cat, "confidence": conf,
            "merchant_name": name, "explanation": expl, "requires_review": bool(item.get("requires_review"))}


def ai_classify_transactions(txn_ids: list[int], force: bool = False) -> str:
    provider, reason = manager.provider_for("classification")
    if provider is None:
        return f"AI not used ({reason}) — rule-based categorisation applied"
    external = not provider.meta.is_local
    with session_scope() as s:
        cats = {c.key: c for c in s.scalars(select(Category).where(Category.is_archived.is_(False))).all()}
        leaf_keys = sorted(k for k in cats if "." in k and (not external or cats[k].is_system))
        settings = get_section(s, "classification")
        review_threshold = max(float(settings.get("review_threshold", 0.6)),
                               float(settings.get("auto_accept_threshold", 0.85)))
        accounts = {a.id: a for a in s.scalars(select(Account)).all()}
        q = select(Transaction).where(Transaction.id.in_(txn_ids), Transaction.deleted_at.is_(None),
                                      Transaction.user_locked.is_(False))
        txns = [t for t in s.scalars(q).all()
                if force or (t.classification_method in ("none", "heuristic") and
                             ((t.classification_confidence or 0) < 0.7 or t.category_id is None)
                             and t.txn_type not in (A.CC_PAYMENT, A.TRANSFER_INTERNAL))]
        groups: dict[tuple, list[int]] = defaultdict(list)
        samples: dict[tuple, Transaction] = {}
        for t in txns:
            k = (description_key(t.description_raw) or t.description_raw[:40], "out" if t.amount_minor < 0 else "in")
            groups[k].append(t.id)
            samples.setdefault(k, t)
        keys = list(groups)
    if not keys:
        return "No transactions needed AI assistance"
    applied = reviewed = rejected = 0
    for start in range(0, len(keys), 20):
        batch = keys[start:start + 20]
        lines = []
        flags = {}
        for i, k in enumerate(batch):
            t = samples[k]
            desc, inj = neutralise(t.description_raw[:160])
            flags[i] = inj
            if external:
                from app.ai.safety import classification_description
                desc = classification_description(t.description_raw)
            acc = accounts.get(t.account_id)
            lines.append(f"{i} | {'outflow' if k[1] == 'out' else 'inflow'} | {t.currency} {_amount_bucket(t.amount_minor, t.currency)} | "
                         f"{acc.account_type if acc else 'account'} | {desc}")
        allowed_text = ", ".join(leaf_keys) if external else ", ".join(f"{k} ({cats[k].name})" for k in leaf_keys)
        user = f"Allowed category keys: {allowed_text}\n\nTransactions:\n" + wrap_data("\n".join(lines))
        try:
            out, meta = manager.call_json("classification", SYSTEM_CLASSIFY, user, _schema(leaf_keys), timeout=180)
        except (AIUnavailable, AIError) as exc:
            log.info("AI classification unavailable: %s", exc)
            return f"AI unavailable ({str(exc)[:80]}) — rule-based categorisation used"
        items = out.get("items") if isinstance(out, dict) else None
        if not isinstance(items, list):
            rejected += len(batch)
            continue
        seen = set()
        with write_lock, session_scope() as s:
            for raw in items:
                if not isinstance(raw, dict):
                    rejected += 1
                    continue
                idx = raw.get("i")
                if type(idx) is not int or idx in seen or not (0 <= idx < len(batch)):
                    rejected += 1
                    continue
                k = batch[idx]
                v = validate_classification(raw, len(batch), set(leaf_keys), k[1])
                if v is None:
                    rejected += 1
                    continue
                seen.add(idx)
                cat = cats.get(v["category_key"]) if v["category_key"] else None
                if v["txn_type"] in (A.INVESTMENT_BUY, A.INVESTMENT_SELL):
                    cat = cats.get("investments." + v["txn_type"])
                if cat and ((cat.kind == "investment") != (v["txn_type"] in (A.INVESTMENT_BUY, A.INVESTMENT_SELL))
                            or cat.kind == "income" and v["txn_type"] not in A.INCOME_TYPES):
                    rejected += 1
                    continue
                # Use the reported confidence only after checking type and category.
                combined = round(min(v["confidence"], 0.95), 3)
                needs = v["requires_review"] or combined < review_threshold or cat is None or flags.get(idx)
                # A model cannot establish ownership, remove spending or confirm a repayment.
                if v["txn_type"] in (A.TRANSFER_INTERNAL, A.CC_PAYMENT) or flags.get(idx):
                    rejected += 1
                    continue
                for tid in groups[k]:
                    t = s.get(Transaction, tid)
                    if t is None or t.user_locked or t.deleted_at or t.txn_type in (A.CC_PAYMENT, A.TRANSFER_INTERNAL):
                        continue
                    old = {"txn_type": t.txn_type, "category_id": t.category_id, "method": t.classification_method}
                    if t.txn_type == A.TRANSFER_EXTERNAL or t.review_status == "reviewed":
                        continue
                    if cat is not None and not needs:
                        t.category_id = cat.id
                        t.txn_type = v["txn_type"]
                    t.classification_method = "ai"
                    t.classification_confidence = combined
                    t.classification_explanation = (f"AI suggestion ({meta['provider']}/{meta.get('model') or 'default'}): "
                                                    f"{v['explanation']}") + (" [instruction-like text removed]" if flags.get(idx) else "")
                    if not needs and v["merchant_name"] and t.merchant_id:
                        m = s.get(Merchant, t.merchant_id)
                        if m and m.mapping_source == "learned" and not m.is_confirmed and m.name != v["merchant_name"]:
                            target = get_or_create_merchant(s, v["merchant_name"], source="ai")
                            add_alias(s, target, description_key(t.description_raw), source="ai")
                            t.merchant_id = target.id
                    other_open = s.scalar(select(ReviewItem.id).where(ReviewItem.transaction_id == tid,
                        ReviewItem.status == "open", ReviewItem.kind.notin_(("unknown_merchant", "uncategorised", "low_confidence"))))
                    t.review_status = "needs_review" if needs or other_open else "ok"
                    s.add(ClassificationHistory(transaction_id=t.id, actor=f"ai:{meta['provider']}", method="ai", old=old,
                                                new={"txn_type": t.txn_type, "category_id": t.category_id}))
                    for item in s.scalars(select(ReviewItem).where(ReviewItem.transaction_id == t.id,
                                                                   ReviewItem.status == "open",
                                                                   ReviewItem.kind.in_(("unknown_merchant", "uncategorised",
                                                                                        "low_confidence")))).all():
                        if needs:
                            item.suggestion = {"action": "accept", "category_id": cat.id if cat else None, "txn_type": v["txn_type"],
                                               "source": "ai", "confidence": combined}
                        else:
                            item.status, item.resolved_at = "resolved", utcnow()
                            item.resolution = {"action": "ai_classified", "confidence": combined}
                    if needs:
                        reviewed += 1
                    else:
                        applied += 1
                ledger.rebuild_for(s, groups[k])
            rejected += len(batch) - len(seen)
    return (f"AI ({provider.meta.name}): {applied} classified, {reviewed} sent to review"
            + (f", {rejected} invalid responses rejected" if rejected else ""))


def ai_text(task: str, system: str, facts: str, timeout: float = 120) -> tuple[str | None, dict]:
    """Free-text generation over verified facts; numbers are post-validated by the caller."""
    try:
        txt, meta = manager.call_text(task, system + " " + UNTRUSTED_PREAMBLE, wrap_data(facts), timeout=timeout)
        return txt, meta
    except (AIUnavailable, AIError) as exc:
        return None, {"error": str(exc)}
