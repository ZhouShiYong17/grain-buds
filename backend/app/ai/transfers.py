"""Additional scrutiny for unresolved links. Only strong, corroborated pairs may clear."""
from sqlalchemy import select, or_
from app import accounting as A
from app.ai import manager
from app.db import session_scope, write_lock
from app.models import Account, Transaction, ReviewItem, TransactionRelationship as Link
from app.services import relationships
import json

SCHEMA = {"type":"object", "properties":{"likely":{"type":"array","items":{"type":"integer"}}},
          "required":["likely"]}
SYSTEM = """Review possible transfers between a user's bank accounts and card repayments.
Return indices of likely matches based on paired evidence, especially exact amount, payment wording,
destination reference, prior pair history and short settlement delay. Equal amount alone is insufficient.
Omit ambiguous alternatives, unrelated payments and investment activity. Output indices only."""


def assess(ids):
    if not ids:
        return
    with session_scope() as s:
        pairs = s.scalars(select(Link).where(Link.status=="suggested", Link.kind.in_(("transfer","cc_payment")),
            or_(Link.from_txn_id.in_(ids), Link.to_txn_id.in_(ids))).order_by(Link.id)).all()
        data = []
        for rel in pairs:
            ev = rel.evidence or {}
            data.append({"index":len(data), "kind":rel.kind, "days":ev.get("date_gap_days"),
                "exact":ev.get("amount")=="exact match", "ambiguous":bool(ev.get("ambiguous")),
                "signals":[k for k in ("card_side","bank_side","wording","reference","history") if k in ev]})
        keys = [r.id for r in pairs]
    for start in range(0,len(data),40):
        batch = data[start:start+40]
        result, meta = manager.call_json("analysis", SYSTEM, json.dumps(batch), SCHEMA, timeout=90)
        if not isinstance(result,dict) or not isinstance(result.get("likely"),list):
            continue
        likely = {i for i in result["likely"] if type(i) is int and start <= i < start+len(batch)}
        with write_lock, session_scope() as s:
            for i in likely:
                r = s.get(Link, keys[i])
                if not r or r.status != "suggested":
                    continue
                item = s.scalar(select(ReviewItem).where(ReviewItem.relationship_id==r.id, ReviewItem.status=="open"))
                if not item:
                    continue
                x,y = s.get(Transaction,r.from_txn_id),s.get(Transaction,r.to_txn_id)
                if any(not t or t.deleted_at or t.user_locked or t.txn_type not in relationships.TRANSFERABLE
                       or t.txn_type in (A.INVESTMENT_BUY, A.INVESTMENT_SELL) for t in (x,y)):
                    continue
                a,b = s.get(Account,x.account_id),s.get(Account,y.account_id)
                item.evidence = {**(item.evidence or {}), "model_match":meta["provider"]}
                item.priority = max(item.priority,75)
                # No automatic linking without independent account-specific proof.
                proof = "reference" in data[i]["signals"] or (
                    "card_side" in data[i]["signals"] and (r.evidence or {}).get("bank_side")=="card number referenced")
                if (proof and not data[i]["ambiguous"] and (r.score or 0) >= 0.80 and
                    x.currency == y.currency and -x.amount_minor == y.amount_minor > 0 and
                    abs((x.txn_date-y.txn_date).days)<=3 and a.id != b.id and a.owner==b.owner=="self" and
                    not ({x.id,y.id} & relationships._linked_ids(s, confirmed_only=True))):
                    relationships.confirm_link(s,r,actor="ai_verified")
