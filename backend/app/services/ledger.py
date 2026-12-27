"""Derived analytic lines. Every financial figure in dashboards/reports is a SUM over this table,
which is rebuilt for affected transactions on every change (structural cache invalidation)."""
from __future__ import annotations

from collections.abc import Iterable

from sqlalchemy import delete, select
from sqlalchemy.orm import Session, selectinload

from app.accounting import REFUND, REIMBURSEMENT, Policy, recognise, recognised_value
from app.models import Account, AnalyticLine, Category, Transaction, TransactionRelationship
from app.services.settings import get_policy

_cat_cache: dict[int, tuple[int | None, str]] = {}


def _category_maps(s: Session) -> tuple[dict[int, int | None], int | None]:
    parents = {c.id: c.parent_id for c in s.scalars(select(Category)).all()}
    uncategorised = s.scalar(select(Category.id).where(Category.key == "other.uncategorised"))
    return parents, uncategorised


def _split_base(parent_amount: int, parent_base: int, parts: list[int]) -> list[int]:
    """Allocate base amount across parts proportionally with exact remainder (no drift)."""
    if parent_amount == 0:
        return [0 for _ in parts]
    out, acc = [], 0
    for i, p in enumerate(parts):
        if i == len(parts) - 1:
            out.append(parent_base - acc)
        else:
            v = (parent_base * p) // parent_amount if parent_base * p >= 0 else -((-parent_base * p) // parent_amount)
            out.append(v)
            acc += v
    return out


def _linked_original(s: Session, txn: Transaction) -> Transaction | None:
    rel = s.scalar(select(TransactionRelationship).where(
        TransactionRelationship.to_txn_id == txn.id,
        TransactionRelationship.kind.in_(("refund", "reimbursement")),
        TransactionRelationship.status != "rejected"))
    if rel is None:
        return None
    return s.get(Transaction, rel.from_txn_id)


def lines_for(s: Session, txn: Transaction, policy: Policy, parents: dict, uncategorised: int | None,
              excluded_accounts: set[int]) -> list[AnalyticLine]:
    if txn.deleted_at is not None or txn.base_amount_minor is None:
        return []
    parts: list[tuple[int | None, str, int | None, int, bool]] = []  # alloc_id, type, category, amount, reimbursable
    if txn.allocations:
        bases = _split_base(txn.amount_minor, txn.base_amount_minor, [a.amount_minor for a in txn.allocations])
        for a, b in zip(txn.allocations, bases):
            parts.append((a.id, a.txn_type or txn.txn_type, a.category_id or txn.category_id, b,
                          a.is_reimbursable or txn.is_reimbursable))
    else:
        parts.append((None, txn.txn_type, txn.category_id, txn.base_amount_minor, txn.is_reimbursable))

    eff_date = txn.posting_date if (policy.date_basis == "posting" and txn.posting_date) else txn.txn_date
    original = None
    if txn.txn_type in (REFUND, REIMBURSEMENT) or txn.purpose == "reimbursement":
        original = _linked_original(s, txn)
    out = []
    for alloc_id, ttype, cat, base_amt, reimb in parts:
        rec = recognise(ttype, base_amt, txn.purpose, policy)
        if rec.kind == "none":
            continue
        value = recognised_value(rec, base_amt)
        line_date = eff_date
        if original is not None:
            if cat is None:
                cat = original.category_id
            if policy.refund_treatment == "original_purchase" and ttype == REFUND:
                line_date = original.txn_date
        if cat is None and rec.kind == "expense":
            cat = uncategorised
        provisional = rec.provisional or txn.review_status == "needs_review" or txn.is_provisional
        out.append(AnalyticLine(
            transaction_id=txn.id, allocation_id=alloc_id, account_id=txn.account_id, date=line_date,
            month=line_date.strftime("%Y-%m"), kind=rec.kind, amount_minor=value,
            gross_minor=value if (rec.kind == "expense" and value > 0) else 0,
            offset_minor=-value if (rec.kind == "expense" and value < 0) else 0,
            txn_type=ttype, category_id=cat, parent_category_id=(parents.get(cat) or cat) if cat else None,
            merchant_id=txn.merchant_id, is_provisional=provisional,
            is_excluded=txn.is_excluded or txn.account_id in excluded_accounts,
            is_exceptional=txn.is_exceptional, is_reimbursable=reimb, is_overseas=txn.is_overseas,
        ))
    return out


def _excluded_accounts(s: Session) -> set[int]:
    return set(s.scalars(select(Account.id).where(Account.include_in_reports.is_(False))).all())


def rebuild_for(s: Session, txn_ids: Iterable[int]) -> None:
    ids = sorted({i for i in txn_ids if i})
    if not ids:
        return
    from app.services.forwarding import invalidate
    ids = sorted(set(ids) | invalidate(s, ids))
    policy = get_policy(s)
    parents, uncategorised = _category_maps(s)
    excluded = _excluded_accounts(s)
    # include refunds/reimbursements linked to these transactions (their attribution depends on originals)
    linked = s.scalars(select(TransactionRelationship.to_txn_id).where(
        TransactionRelationship.from_txn_id.in_(ids),
        TransactionRelationship.kind.in_(("refund", "reimbursement")))).all()
    ids = sorted(set(ids) | set(linked))
    for chunk_start in range(0, len(ids), 500):
        chunk = ids[chunk_start:chunk_start + 500]
        s.execute(delete(AnalyticLine).where(AnalyticLine.transaction_id.in_(chunk)))
        txns = s.scalars(select(Transaction).options(selectinload(Transaction.allocations))
                         .where(Transaction.id.in_(chunk))).all()
        for t in txns:
            s.add_all(lines_for(s, t, policy, parents, uncategorised, excluded))
    s.flush()


def rebuild_all(s: Session) -> int:
    policy = get_policy(s)
    parents, uncategorised = _category_maps(s)
    excluded = _excluded_accounts(s)
    s.execute(delete(AnalyticLine))
    last_id, count = 0, 0
    while True:
        txns = s.scalars(select(Transaction).options(selectinload(Transaction.allocations))
                         .where(Transaction.id > last_id, Transaction.deleted_at.is_(None))
                         .order_by(Transaction.id).limit(2000)).all()
        if not txns:
            break
        for t in txns:
            lines = lines_for(s, t, policy, parents, uncategorised, excluded)
            s.add_all(lines)
            count += len(lines)
        last_id = txns[-1].id
        s.flush()
    return count
