"""Match only explicit PayNow receipts and onward payments in bank row order."""
import re
from collections import Counter, defaultdict

from sqlalchemy import select

from app import accounting as A
from app.models import ExtractedRecord, Statement, Transaction
from app.services.merchants import transfer_name


def groups(rows):
    receipts = defaultdict(list)
    candidates = []
    for t in rows:
        if re.search(r"(?i)\b(?:RENT|LOAN|SALA|SALARY|TAXS|GDDS|BEXP|CHAR|DIVI|BONU|INSU|REFUND)\b", t.description_raw):
            continue
        incoming = t.amount_minor > 0
        name = transfer_name(t.description_raw, "in" if incoming else "out") or ""
        prefix = "PayNow from " if incoming else "PayNow to "
        if not name.startswith(prefix):
            continue
        party = name.removeprefix(prefix).casefold().strip()
        if not party or party in ("unknown", "other", "self"):
            continue
        key = (t.account_id, t.currency)
        if incoming:
            receipts[key].append((party, t))
            continue
        pool = defaultdict(list)
        for sender, r in receipts[key]:
            days = (t.txn_date - r.txn_date).days
            if not 0 <= days <= 2 or sender == party:
                continue
            if days == 0 and r.txn_time and t.txn_time and r.txn_time > t.txn_time:
                continue
            target = -t.amount_minor
            if days == 0 and r.amount_minor == target:
                candidates.append((r.id, t.id))
            for earlier in pool.get((sender, target - r.amount_minor), ()):
                candidates.append((earlier.id, r.id, t.id))
            pool[sender, r.amount_minor].append(r)
    uses = Counter(i for group in candidates for i in group)
    return [group for group in candidates if all(uses[i] == 1 for i in group)]


def invalidate(s, ids):
    """If a leg is removed or corrected, return the other automatic legs to review."""
    from app.services.transactions import ensure_purpose_review
    changed = set()
    sources = select(ExtractedRecord.statement_id).where(ExtractedRecord.transaction_id.in_(ids))
    for detected in s.scalars(select(Statement.detected).where(Statement.id.in_(sources))):
        for group in (detected or {}).get("forwarding", []):
            if not set(ids).intersection(group):
                continue
            rows = [s.get(Transaction, tid) for tid in group]
            if all(t and not t.deleted_at and t.purpose == "pass_through" and t.txn_type == A.TRANSFER_EXTERNAL
                   and not t.is_excluded for t in rows) and groups(rows):
                continue
            for t in rows:
                if t and t.classification_method == "forwarding" and not t.user_locked:
                    t.purpose, t.classification_method = "unknown", "heuristic"
                    t.classification_explanation = "Onward payment evidence changed"
                    t.classification_confidence = 0.5
                    if not t.deleted_at:
                        ensure_purpose_review(s, t)
                    changed.add(t.id)
    return changed
