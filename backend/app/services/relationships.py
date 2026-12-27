"""Transfer matching engine + refund/reimbursement linking + cash wallet mirroring.

Deterministic, explainable scoring. Each source movement participates in at most one
transfer/card-repayment relationship (greedy assignment by score)."""
from __future__ import annotations

import re
from datetime import timedelta

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app import accounting as A
from app.models import Account, Category, ReviewItem, Transaction, TransactionRelationship, utcnow
from app.services import ledger
from app.services.settings import audit, get_policy

TRANSFERABLE = {A.TRANSFER_EXTERNAL, A.TRANSFER_INTERNAL, A.CC_PAYMENT, A.UNCLASSIFIED, A.FX_EXCHANGE,
                A.CASH_DEPOSIT, A.INVESTMENT_BUY, A.INVESTMENT_SELL}
AUTO_CONFIRM = 0.85
SUGGEST_MIN = 0.55
_PAY_HINT = re.compile(r"PAYMENT|THANK\s*YOU|PYMT|PAYMT|BILL", re.I)
_XFER_HINT = re.compile(r"TRANSFER|TRF|TFR|FAST|PAYNOW|IBG|GIRO|FUND", re.I)


def _linked_ids(s: Session, kinds=("transfer", "cc_payment", "cash_mirror"), *, confirmed_only=False) -> set[int]:
    rows = s.execute(select(TransactionRelationship.from_txn_id, TransactionRelationship.to_txn_id).where(
        TransactionRelationship.kind.in_(kinds), TransactionRelationship.status == "confirmed" if confirmed_only else TransactionRelationship.status != "rejected")).all()
    return {i for r in rows for i in r}


def _rejected_pairs(s: Session) -> set[tuple[int, int]]:
    rows = s.execute(select(TransactionRelationship.from_txn_id, TransactionRelationship.to_txn_id).where(
        TransactionRelationship.kind.in_(("transfer", "cc_payment")), TransactionRelationship.status == "rejected")).all()
    return {(a, b) for a, b in rows}


def score_pair(out_t: Transaction, in_t: Transaction, out_acc: Account, in_acc: Account,
               history_pairs: set[tuple[int, int]]) -> tuple[float, dict, str]:
    ev: dict = {}
    if out_t.account_id == in_t.account_id:
        return 0.0, {"reason": "same account"}, "transfer"
    # amount compatibility
    if out_t.currency == in_t.currency:
        if -out_t.amount_minor != in_t.amount_minor:
            return 0.0, {"reason": "amount mismatch"}, "transfer"
        amount_score = 0.5
        ev["amount"] = "exact match"
    else:
        if out_t.base_amount_minor is None or in_t.base_amount_minor is None:
            return 0.0, {"reason": "cross-currency without conversion"}, "transfer"
        a, b = -out_t.base_amount_minor, in_t.base_amount_minor
        if a <= 0 or abs(a - b) / a > 0.03:
            return 0.0, {"reason": "cross-currency amounts differ >3%"}, "transfer"
        amount_score = 0.35
        ev["amount"] = f"cross-currency, base values within {abs(a - b) / a:.1%}"
    days = (in_t.txn_date - out_t.txn_date).days
    if days < -2 or days > 6:
        return 0.0, {"reason": f"dates {days} days apart"}, "transfer"
    date_score = 0.25 * (1 - min(abs(days), 6) / 7)
    ev["date_gap_days"] = days
    kind = "cc_payment" if in_acc.account_type == "credit_card" else "transfer"
    hint = 0.0
    if kind == "cc_payment":
        if _PAY_HINT.search(in_t.description_raw or ""):
            hint += 0.1
            ev["card_side"] = "payment wording on card statement"
        if in_acc.number_last4 and in_acc.number_last4 in (out_t.description_raw or ""):
            hint += 0.1
            ev["bank_side"] = "card number referenced"
        elif re.search(r"CARD|VISA|MASTER|AMEX", out_t.description_raw or "", re.I):
            hint += 0.05
            ev["bank_side"] = "card wording"
    else:
        if _XFER_HINT.search(out_t.description_raw or "") or _XFER_HINT.search(in_t.description_raw or ""):
            hint += 0.1
            ev["wording"] = "transfer wording"
        if in_acc.number_last4 and in_acc.number_last4 in (out_t.description_raw or ""):
            hint += 0.1
            ev["reference"] = "destination account number referenced"
    if (out_t.account_id, in_t.account_id) in history_pairs:
        hint += 0.1
        ev["history"] = "previously confirmed transfers between these accounts"
    plaus = 0.1 if (out_acc.owner == "self" and in_acc.owner in ("self", "joint")) else 0.0
    score = round(min(1.0, amount_score + date_score + hint + plaus), 3)
    ev["score"] = score
    return score, ev, kind


def _history_pairs(s: Session) -> set[tuple[int, int]]:
    rows = s.execute(select(Transaction.account_id, TransactionRelationship.to_txn_id)
                     .join(TransactionRelationship, TransactionRelationship.from_txn_id == Transaction.id)
                     .where(TransactionRelationship.status == "confirmed",
                            TransactionRelationship.kind.in_(("transfer", "cc_payment")))).all()
    out = set()
    for acc_id, to_id in rows:
        to_acc = s.scalar(select(Transaction.account_id).where(Transaction.id == to_id))
        out.add((acc_id, to_acc))
    return out


_LINK_FIELDS = ("txn_type", "category_id", "purpose", "review_status", "classification_method",
                "classification_confidence", "classification_explanation")


def _validate_pair(o: Transaction, i: Transaction) -> None:
    if o.deleted_at or i.deleted_at or o.account_id == i.account_id:
        raise ValueError("A transfer needs two active transactions in different accounts")
    if not o.amount_minor < 0 < i.amount_minor:
        raise ValueError("A transfer requires an outflow and an inflow")
    if o.currency == i.currency:
        if -o.amount_minor != i.amount_minor:
            raise ValueError("Transfer amounts must match")
    elif (not o.base_amount_minor or not i.base_amount_minor or o.base_currency != i.base_currency
          or abs(o.base_amount_minor + i.base_amount_minor) * 100 > abs(o.base_amount_minor) * 3):
        raise ValueError("Cross-currency transfer needs matching converted amounts")
    if o.allocations or i.allocations:
        raise ValueError("Clear splits before linking a whole transaction")


def confirm_link(s: Session, rel: TransactionRelationship, actor: str = "system") -> None:
    o, i = s.get(Transaction, rel.from_txn_id), s.get(Transaction, rel.to_txn_id)
    _validate_pair(o, i)
    if actor == "user" and rel.status != "confirmed":
        prior = {str(t.id): {key: getattr(t, key) for key in _LINK_FIELDS} for t in (o, i)}
        rel.evidence = {**(rel.evidence or {}), "prior_classification": prior}
    rel.status = "confirmed"
    from app.services.classify import Context
    ctx = Context(s)
    for t in (o, i):
        if actor != "user" and t.user_locked and t.txn_type not in (A.TRANSFER_INTERNAL, A.CC_PAYMENT, A.UNCLASSIFIED, A.TRANSFER_EXTERNAL):
            continue
        t.txn_type = A.CC_PAYMENT if rel.kind == "cc_payment" else A.TRANSFER_INTERNAL
        t.category_id = ctx.cat_id("transfers.card_repayment" if rel.kind == "cc_payment" else "transfers.internal_transfer")
        t.purpose = "internal" if rel.kind == "transfer" else None
        t.classification_method = "relationship"
        t.classification_confidence = max(rel.score or 0.9, 0.9)
        t.classification_explanation = f"Matched {'card repayment' if rel.kind == 'cc_payment' else 'internal transfer'} (relationship #{rel.id})"
        if t.review_status == "needs_review":
            t.review_status = "ok"
        for item in s.scalars(select(ReviewItem).where(ReviewItem.transaction_id == t.id, ReviewItem.status == "open",
                                                       ReviewItem.kind.in_(("unclear_purpose", "possible_transfer",
                                                                            "possible_cc_payment", "uncategorised",
                                                                            "unknown_merchant")))).all():
            item.status, item.resolved_at = "resolved", utcnow()
            item.resolution = {"action": "matched_transfer", "relationship_id": rel.id, "actor": actor}
    ledger.rebuild_for(s, [o.id, i.id])


def match_transfers(s: Session, txn_ids: list[int] | None = None) -> dict:
    """Find transfer / card-repayment pairs. If txn_ids is given, only pairs involving them."""
    linked = _linked_ids(s)
    rejected = _rejected_pairs(s)
    accounts = {a.id: a for a in s.scalars(select(Account)).all()}
    hist = _history_pairs(s)
    # A transfer memo may say SALA, and a bill may have no card label. Require
    # the destination number and the matching second bank record for either.
    bank_receipt = ((Transaction.txn_type == A.INCOME_SALARY) &
                    Transaction.description_raw.ilike("PAYMENT/TRANSFER DBSS from %"))
    bank_bill = ((Transaction.txn_type == A.EXPENSE) &
                 Transaction.description_raw.ilike("BILL PAYMENT INB %"))
    fallback = (bank_receipt | bank_bill) & Transaction.user_locked.is_(False) & (
        Transaction.classification_method.in_(("none", "heuristic")))
    q = select(Transaction).where(Transaction.deleted_at.is_(None), Transaction.txn_type.in_(TRANSFERABLE) | fallback)
    from app.models import TransactionAllocation
    q = q.where(Transaction.id.not_in(select(TransactionAllocation.transaction_id)))
    cands = [t for t in s.scalars(q).all() if t.id not in linked
             and (t.txn_type != A.TRANSFER_EXTERNAL or t.purpose in (None, "unknown", "internal"))]
    outs = [t for t in cands if t.amount_minor < 0]
    ins = [t for t in cands if t.amount_minor > 0]
    focus = set(txn_ids) if txn_ids else None
    pairs = []
    ins_by_amount: dict[int, list[Transaction]] = {}
    for t in ins:
        ins_by_amount.setdefault(t.amount_minor, []).append(t)
    for o in outs:
        pool = ins_by_amount.get(-o.amount_minor, []) + [i for i in ins if i.currency != o.currency]
        for i in pool:
            if focus and o.id not in focus and i.id not in focus:
                continue
            if (o.id, i.id) in rejected:
                continue
            oa, ia = accounts.get(o.account_id), accounts.get(i.account_id)
            if not oa or not ia:
                continue
            if i.txn_type == A.INCOME_SALARY or o.txn_type == A.EXPENSE:
                if (i.txn_date != o.txn_date or i.currency != o.currency or not ia.number_last4
                        or not re.search(r"\d+" + re.escape(ia.number_last4) + r"\b", o.description_raw)
                        or (o.txn_type == A.EXPENSE) != (ia.account_type == "credit_card")):
                    continue
            sc, ev, kind = score_pair(o, i, oa, ia, hist)
            if sc >= SUGGEST_MIN:
                pairs.append((sc, o, i, ev, kind))
    pairs.sort(key=lambda p: (-p[0], abs((p[2].txn_date - p[1].txn_date).days), p[1].id))
    used: set[int] = set()
    confirmed = suggested = 0
    for idx, (sc, o, i, ev, kind) in enumerate(pairs):
        if o.id in used or i.id in used:
            continue
        # ambiguity: another still-available pairing for either side with a near-equal score
        ambiguous = any(j != idx and p[0] >= sc - 0.05 and (p[1].id == o.id or p[2].id == i.id)
                        and p[1].id not in used and p[2].id not in used
                        for j, p in enumerate(pairs))
        used.update((o.id, i.id))
        rel = TransactionRelationship(kind=kind, from_txn_id=o.id, to_txn_id=i.id, amount_minor=i.amount_minor,
                                      score=sc, evidence={**ev, "ambiguous": ambiguous}, created_by="auto",
                                      status="suggested")
        s.add(rel)
        s.flush()
        strong = any(k in ev for k in ("card_side", "bank_side", "wording", "reference", "history"))
        investment = any(t.txn_type in (A.INVESTMENT_BUY, A.INVESTMENT_SELL) for t in (o, i))
        if kind == "transfer" and any(re.search(r"(?i)\bPAY\s*NOW\b", t.description_raw or "") for t in (o, i)):
            strong = "reference" in ev and not (o.user_locked or i.user_locked)
        if sc >= AUTO_CONFIRM and not ambiguous and strong and not investment:
            confirm_link(s, rel)
            confirmed += 1
        else:
            suggested += 1
            label = "credit card repayment" if kind == "cc_payment" else "internal transfer"
            s.add(ReviewItem(kind="possible_cc_payment" if kind == "cc_payment" else "possible_transfer",
                             transaction_id=o.id, related_transaction_id=i.id, relationship_id=rel.id,
                             priority=min(95, 40 + int(abs(o.base_amount_minor or 0) / 10000)),
                             reason=f"Possible {label}: matching amount in another account"
                                    + (" (several candidates)" if ambiguous else ""),
                             suggestion={"action": "confirm_link", "relationship_id": rel.id}, evidence=ev))
    s.flush()
    return {"confirmed": confirmed, "suggested": suggested}


def manual_link(s: Session, from_id: int, to_id: int, kind: str = "transfer") -> TransactionRelationship:
    o, i = s.get(Transaction, from_id), s.get(Transaction, to_id)
    if o is None or i is None:
        raise ValueError("transaction not found")
    if kind not in ("transfer", "cc_payment"):
        raise ValueError("unsupported manual link type")
    if o.amount_minor > 0 and i.amount_minor < 0:
        o, i = i, o
    _validate_pair(o, i)
    if {o.id, i.id} & _linked_ids(s):
        raise ValueError("one of these transactions is already linked to another transfer — unlink it first")
    acc_i = s.get(Account, i.account_id)
    kind = "cc_payment" if acc_i and acc_i.account_type == "credit_card" else "transfer"
    rel = s.scalar(select(TransactionRelationship).where(TransactionRelationship.kind == kind,
                                                         TransactionRelationship.from_txn_id == o.id,
                                                         TransactionRelationship.to_txn_id == i.id))
    if rel is None:
        rel = TransactionRelationship(kind=kind, from_txn_id=o.id, to_txn_id=i.id, amount_minor=abs(i.amount_minor),
                                      score=1.0, created_by="user", evidence={"manual": True})
        s.add(rel)
        s.flush()
    rel.created_by = "user"
    confirm_link(s, rel, actor="user")
    audit(s, "link", "relationship", rel.id, {"kind": kind})
    return rel


def unlink(s: Session, rel_id: int, reject: bool = True) -> None:
    rel = s.get(TransactionRelationship, rel_id)
    if rel is None:
        raise ValueError("relationship not found")
    if rel.kind == "cash_mirror":
        raise ValueError("Automatic cash wallet entries are managed with their withdrawal")
    ids = [rel.from_txn_id, rel.to_txn_id]
    if reject:
        rel.status = "rejected"
    else:
        s.delete(rel)
    s.flush()
    if rel.kind in ("transfer", "cc_payment"):
        from app.services.classify import Context, apply, classify
        ctx = Context(s)
        for tid in ids:
            t = s.get(Transaction, tid)
            prior = (rel.evidence or {}).get("prior_classification", {}).get(str(tid))
            if t and prior and t.classification_method == "relationship":
                for key in _LINK_FIELDS:
                    setattr(t, key, prior[key])
            elif t and not t.user_locked:
                apply(s, t, classify(s, t, ctx), ctx, actor="system")
    ledger.rebuild_for(s, ids)
    audit(s, "unlink", "relationship", rel_id, {"kind": rel.kind, "rejected": reject})


# ------------------------------------------------------------------------------ refunds
def refunded_so_far(s: Session, original_id: int, exclude_rel: int | None = None) -> int:
    rows = s.scalars(select(TransactionRelationship).where(
        TransactionRelationship.from_txn_id == original_id,
        TransactionRelationship.kind.in_(("refund", "reimbursement")),
        TransactionRelationship.status != "rejected")).all()
    return sum((r.amount_minor or 0) for r in rows if r.id != exclude_rel)


def match_refunds(s: Session, txn_ids: list[int] | None = None) -> dict:
    linked = {r for (r,) in s.execute(select(TransactionRelationship.to_txn_id).where(
        TransactionRelationship.kind == "refund", TransactionRelationship.status != "rejected")).all()}
    q = select(Transaction).where(Transaction.deleted_at.is_(None), Transaction.txn_type == A.REFUND,
                                  Transaction.amount_minor > 0)
    if txn_ids:
        q = q.where(Transaction.id.in_(txn_ids))
    linked_n = unmatched = 0
    for r in s.scalars(q).all():
        if r.id in linked:
            continue
        cands = s.scalars(select(Transaction).where(
            Transaction.deleted_at.is_(None), Transaction.amount_minor < 0, Transaction.currency == r.currency,
            Transaction.txn_type.in_((A.EXPENSE, A.FEE)), Transaction.txn_date <= r.txn_date,
            Transaction.txn_date >= r.txn_date - timedelta(days=180),
            or_(Transaction.merchant_id == r.merchant_id, Transaction.account_id == r.account_id))).all()
        best, best_sc = None, 0.0
        for p in cands:
            remaining = -p.amount_minor - refunded_so_far(s, p.id)
            if remaining < r.amount_minor:
                continue
            sc = 0.0
            if p.merchant_id and p.merchant_id == r.merchant_id:
                sc += 0.5
            if -p.amount_minor == r.amount_minor:
                sc += 0.3
            elif p.merchant_id == r.merchant_id:
                sc += 0.15
            sc += 0.2 * max(0.0, 1 - (r.txn_date - p.txn_date).days / 180)
            if sc > best_sc:
                best, best_sc = p, sc
        if best is not None and best_sc >= 0.6:
            rel = TransactionRelationship(kind="refund", from_txn_id=best.id, to_txn_id=r.id, amount_minor=r.amount_minor,
                                          score=round(best_sc, 3), status="confirmed" if best_sc >= 0.8 else "suggested",
                                          evidence={"merchant_match": best.merchant_id == r.merchant_id,
                                                    "full_refund": -best.amount_minor == r.amount_minor,
                                                    "days_after_purchase": (r.txn_date - best.txn_date).days})
            s.add(rel)
            s.flush()
            if rel.status == "suggested":
                s.add(ReviewItem(kind="refund_suggestion", transaction_id=r.id, related_transaction_id=best.id,
                                 relationship_id=rel.id, priority=50, evidence=rel.evidence,
                                 reason="This credit looks like a refund of an earlier purchase",
                                 suggestion={"action": "confirm_link", "relationship_id": rel.id}))
            if r.category_id is None:
                r.category_id = best.category_id
            ledger.rebuild_for(s, [best.id, r.id])
            linked_n += 1
        else:
            unmatched += 1
            exists = s.scalar(select(ReviewItem.id).where(ReviewItem.transaction_id == r.id,
                                                          ReviewItem.kind == "unmatched_refund",
                                                          ReviewItem.status == "open"))
            if not exists:
                s.add(ReviewItem(kind="unmatched_refund", transaction_id=r.id, priority=45,
                                 reason="Refund or reversal without an identifiable original purchase",
                                 suggestion={"action": "link_original"}))
    s.flush()
    return {"linked": linked_n, "unmatched": unmatched}


def link_refund(s: Session, original_id: int, refund_id: int, kind: str = "refund") -> TransactionRelationship:
    o, r = s.get(Transaction, original_id), s.get(Transaction, refund_id)
    if o is None or r is None:
        raise ValueError("transaction not found")
    if o.amount_minor >= 0 or r.amount_minor <= 0:
        raise ValueError("original must be an outflow and refund/reimbursement an inflow")
    existing = s.scalar(select(TransactionRelationship).where(TransactionRelationship.kind == kind,
                                                              TransactionRelationship.from_txn_id == o.id,
                                                              TransactionRelationship.to_txn_id == r.id))
    if kind == "refund":
        remaining = -o.amount_minor - refunded_so_far(s, o.id, exclude_rel=existing.id if existing else None)
        if r.amount_minor > remaining:
            raise ValueError("refund exceeds the remaining unrefunded amount of the original purchase")
    if existing is not None:
        rel = existing
        rel.status, rel.score = "confirmed", max(rel.score or 0, 0.9)
    else:
        rel = TransactionRelationship(kind=kind, from_txn_id=o.id, to_txn_id=r.id, amount_minor=r.amount_minor,
                                      score=1.0, status="confirmed", created_by="user", evidence={"manual": True})
        s.add(rel)
    if not r.user_locked or r.txn_type in (A.TRANSFER_EXTERNAL, A.UNCLASSIFIED, A.REFUND, A.REIMBURSEMENT):
        r.txn_type = A.REFUND if kind == "refund" else A.REIMBURSEMENT
        r.category_id = r.category_id or o.category_id
    for item in s.scalars(select(ReviewItem).where(ReviewItem.transaction_id == r.id, ReviewItem.status == "open",
                                                   ReviewItem.kind == "unmatched_refund")).all():
        item.status, item.resolved_at = "resolved", utcnow()
    s.flush()
    ledger.rebuild_for(s, [o.id, r.id])
    audit(s, "link", "relationship", rel.id, {"kind": kind})
    return rel


# ------------------------------------------------------------------------------ cash wallet
def ensure_cash_wallet(s: Session, currency: str = "SGD") -> Account:
    acc = s.scalar(select(Account).where(Account.account_type == "cash_wallet", Account.currency == currency,
                                         Account.is_archived.is_(False)))
    if acc is None:  # reopen the wallet put away when withdrawals counted as spending, rather than add another
        acc = s.scalar(select(Account).where(Account.account_type == "cash_wallet", Account.currency == currency,
                                             Account.auto_created.is_(True)).order_by(Account.id))
        if acc is not None:
            acc.is_archived = False
    if acc is None:
        from app.models import Institution
        inst = s.scalar(select(Institution).where(Institution.code == "cash"))
        acc = Account(name=f"Cash Wallet ({currency})", account_type="cash_wallet", currency=currency,
                      institution_id=inst.id if inst else None, auto_created=True)
        s.add(acc)
        s.flush()
    return acc


def mirror_cash_withdrawals(s: Session, txn_ids: list[int] | None = None) -> list[int]:
    """Under wallet policy, each ATM withdrawal moves money into the cash wallet (no spending).
    Returns ids of the created wallet entries."""
    if get_policy(s).cash_treatment != "wallet":
        return []
    mirrored = {r for (r,) in s.execute(select(TransactionRelationship.from_txn_id).where(
        TransactionRelationship.kind == "cash_mirror")).all()}
    q = select(Transaction).where(Transaction.deleted_at.is_(None), Transaction.txn_type == A.CASH_WITHDRAWAL,
                                  Transaction.amount_minor < 0)
    if txn_ids:
        q = q.where(Transaction.id.in_(txn_ids))
    created: list[int] = []
    for w in s.scalars(q).all():
        if w.id in mirrored:
            continue
        wallet = ensure_cash_wallet(s, w.currency)
        cash_cat = s.scalar(select(Category.id).where(Category.key == "transfers.cash_withdrawal"))
        m = Transaction(account_id=wallet.id, txn_date=w.txn_date, posting_date=w.posting_date, category_id=cash_cat,
                        description_raw=f"Cash received — {w.description_raw[:60]}", amount_minor=-w.amount_minor,
                        currency=w.currency, base_currency=w.base_currency, base_amount_minor=(-w.base_amount_minor
                        if w.base_amount_minor is not None else None), txn_type=A.TRANSFER_INTERNAL,
                        classification_method="relationship", classification_confidence=1.0,
                        classification_explanation="Automatic cash wallet entry for ATM withdrawal",
                        source_kind="system")
        s.add(m)
        s.flush()
        s.add(TransactionRelationship(kind="cash_mirror", from_txn_id=w.id, to_txn_id=m.id,
                                      amount_minor=m.amount_minor, status="confirmed", score=1.0, created_by="system"))
        created.append(m.id)
    s.flush()
    return created


def apply_cash_treatment(s: Session) -> list[int]:
    """Bring the automatic wallet entries in line with the cash policy. When a withdrawal counts as spending,
    the cash is gone: keeping its wallet entry would show the same money as spent and as still held. Returns
    the ids of transactions added or removed, for the ledger to recompute."""
    if get_policy(s).cash_treatment == "wallet":
        return mirror_cash_withdrawals(s)
    changed: list[int] = []
    for rel in s.scalars(select(TransactionRelationship).where(TransactionRelationship.kind == "cash_mirror")).all():
        m = s.get(Transaction, rel.to_txn_id)
        if m is not None and m.source_kind == "system" and m.deleted_at is None:
            m.deleted_at = utcnow()
            changed.append(m.id)
        s.delete(rel)
    s.flush()
    for acc in s.scalars(select(Account).where(Account.account_type == "cash_wallet", Account.auto_created.is_(True),
                                               Account.is_archived.is_(False))).all():
        if not s.scalar(select(Transaction.id).where(Transaction.account_id == acc.id,
                                                     Transaction.deleted_at.is_(None)).limit(1)):
            acc.is_archived = True  # only ever held withdrawals; a wallet you add entries to yourself stays
    s.flush()
    return changed
