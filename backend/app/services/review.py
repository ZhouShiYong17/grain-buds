"""Review Center: list, accept, edit, reject, snooze, batch and undo. Every action is auditable and reversible."""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timedelta

from sqlalchemy import event, func, inspect, or_, select
from sqlalchemy.orm import Session

from app import accounting as A
from app.db import write_lock
from app.models import (
    Account, Category, ClassificationRule, Merchant, MerchantAlias, ReviewItem, Statement, Transaction, TransactionRelationship, utcnow,
)
from app.services import ledger, relationships
from app.services import transactions as T
from app.services.settings import audit

GROUPS = {
    "possible_duplicate": "duplicates", "possible_transfer": "transfers", "possible_cc_payment": "transfers",
    "unclear_purpose": "transfers", "unmatched_refund": "refunds", "refund_suggestion": "refunds",
    "unknown_merchant": "categories", "uncategorised": "categories", "low_confidence": "categories",
    "reconciliation_mismatch": "statements", "missing_account": "statements", "missing_date": "statements",
    "missing_amount": "statements", "low_confidence_ocr": "statements", "currency_ambiguity": "currency",
    "unusual_transaction": "unusual", "suspicious_content": "unusual", "recurring_suggestion": "recurring",
}
KIND_LABELS = {
    "possible_duplicate": "Possible duplicate", "possible_transfer": "Possible transfer",
    "possible_cc_payment": "Possible card repayment", "unclear_purpose": "Unclear personal transfer",
    "unmatched_refund": "Unmatched refund", "refund_suggestion": "Possible refund",
    "unknown_merchant": "Unknown merchant", "uncategorised": "Uncategorised", "low_confidence": "Low confidence",
    "reconciliation_mismatch": "Reconciliation mismatch", "missing_account": "New account",
    "missing_date": "Missing date", "missing_amount": "Missing amount", "low_confidence_ocr": "Low-confidence OCR",
    "currency_ambiguity": "Missing exchange rate", "unusual_transaction": "Unusual transaction",
    "suspicious_content": "Instruction-like text", "recurring_suggestion": "Recurring payment",
}


LINK_KINDS = ("possible_transfer", "possible_cc_payment", "refund_suggestion")


class ReviewError(ValueError):
    pass


def _wake_snoozed(s: Session) -> None:
    now = utcnow()
    for it in s.scalars(select(ReviewItem).where(ReviewItem.status == "snoozed")).all():
        until = (it.resolution or {}).get("snoozed_until")
        if until and datetime.fromisoformat(until) <= now:
            it.status = "open"


def _txn_brief(t: Transaction | None, cats: dict, accts: dict) -> dict | None:
    if t is None:
        return None
    c = cats.get(t.category_id)
    a = accts.get(t.account_id)
    return {"id": t.id, "date": t.txn_date.isoformat(), "description": t.description_raw,
            "merchant": t.merchant.name if t.merchant else None, "amount_minor": t.amount_minor, "currency": t.currency,
            "base_amount_minor": t.base_amount_minor, "account": a.name if a else None, "account_id": t.account_id,
            "account_type": a.account_type if a else None, "txn_type": t.txn_type,
            "txn_type_label": A.TXN_TYPES.get(t.txn_type, {}).get("label", t.txn_type), "purpose": t.purpose,
            "category_id": t.category_id, "category": c.name if c else None, "category_color": c.color if c else None,
            "confidence": t.classification_confidence, "explanation": t.classification_explanation,
            "method": t.classification_method, "deleted": t.deleted_at is not None}


def list_items(s: Session, status: str = "open", kind: str | None = None, group: str | None = None,
               limit: int = 200, offset: int = 0, statement_id: int | None = None, min_priority: int = 0) -> dict:
    _wake_snoozed(s)
    q = select(ReviewItem).where(ReviewItem.status == status)
    if statement_id:
        q = q.where(ReviewItem.statement_id == statement_id)
    if min_priority:
        q = q.where(ReviewItem.priority >= min_priority)
    if kind:
        q = q.where(ReviewItem.kind == kind)
    if group:
        q = q.where(ReviewItem.kind.in_([k for k, g in GROUPS.items() if g == group]))
    total = s.scalar(select(func.count()).select_from(q.subquery()))
    order = (ReviewItem.priority.desc(), ReviewItem.id) if status == "open" else (ReviewItem.resolved_at.desc(), ReviewItem.id.desc())
    items = s.scalars(q.order_by(*order).offset(offset).limit(limit)).all()
    cats = {c.id: c for c in s.scalars(select(Category)).all()}
    accts = {a.id: a for a in s.scalars(select(Account)).all()}
    tids = {i.transaction_id for i in items if i.transaction_id} | {i.related_transaction_id for i in items if i.related_transaction_id}
    for i in items:
        for c in ((i.suggestion or {}).get("candidates") or []):
            if isinstance(c, int):
                tids.add(c)
    txns = {t.id: t for t in s.scalars(select(Transaction).where(Transaction.id.in_(tids or [-1]))).all()}
    stmts = {x.id: x for x in s.scalars(select(Statement).where(Statement.id.in_({i.statement_id for i in items if i.statement_id} or [-1]))).all()}
    out = []
    for i in items:
        st = stmts.get(i.statement_id)
        cands = [_txn_brief(txns.get(c), cats, accts) for c in ((i.suggestion or {}).get("candidates") or []) if isinstance(c, int)]
        out.append({"id": i.id, "kind": i.kind, "kind_label": KIND_LABELS.get(i.kind, i.kind), "group": GROUPS.get(i.kind, "other"),
                    "status": i.status, "priority": i.priority, "reason": i.reason, "suggestion": i.suggestion,
                    "evidence": i.evidence, "resolution": i.resolution, "created_at": i.created_at.isoformat(),
                    "resolved_at": i.resolved_at.isoformat() if i.resolved_at else None,
                    "transaction": _txn_brief(txns.get(i.transaction_id), cats, accts),
                    "related": _txn_brief(txns.get(i.related_transaction_id), cats, accts),
                    "candidates": [c for c in cands if c],
                    "statement": {"id": st.id, "file_name": st.file_name, "period_start": str(st.period_start),
                                  "period_end": str(st.period_end)} if st else None,
                    "can_undo": i.status in ("dismissed", "snoozed") or (bool(i.undo) and i.status == "resolved")})
    scope = select(ReviewItem.kind, func.count()).where(ReviewItem.status == status)
    if statement_id:
        scope = scope.where(ReviewItem.statement_id == statement_id)
    if min_priority:
        scope = scope.where(ReviewItem.priority >= min_priority)
    counts = dict(s.execute(scope.group_by(ReviewItem.kind)).all())
    by_group = defaultdict(int)
    for k, n in counts.items():
        by_group[GROUPS.get(k, "other")] += n
    open_total = s.scalar(select(func.count()).select_from(ReviewItem).where(ReviewItem.status == "open")) or 0
    if group:
        kinds_in_group = {k for k, g in GROUPS.items() if g == group}
        counts_kind = {k: n for k, n in counts.items() if k in kinds_in_group}
    else:
        counts_kind = counts
    return {"items": out, "total": total, "counts_by_kind": counts_kind, "counts_by_group": dict(by_group),
            "status_total": sum(counts.values()), "open_total": open_total}


def _close(s: Session, item: ReviewItem, status: str, resolution: dict, undo: dict | None) -> None:
    item.status = status
    item.resolution = resolution
    item.undo = undo
    item.resolved_at = utcnow()
    audit(s, f"review_{status}", "review_item", item.id, {"kind": item.kind, **{k: v for k, v in resolution.items()
                                                                               if k in ("action", "category_id", "txn_type", "purpose")}})


def _resolve_siblings(s: Session, txn_id: int | None, kinds: tuple[str, ...], resolution: dict) -> None:
    if not txn_id:
        return
    for it in s.scalars(select(ReviewItem).where(ReviewItem.transaction_id == txn_id, ReviewItem.status == "open",
                                                 ReviewItem.kind.in_(kinds))).all():
        _close(s, it, "resolved", resolution, None)


CATEGORY_KINDS = ("unknown_merchant", "uncategorised", "low_confidence", "unclear_purpose")


def accept(s: Session, item_id: int) -> dict:
    """Accept the system's suggestion."""
    with write_lock:
        item = _get_open(s, item_id)
        sug = item.suggestion or {}
        k = item.kind
        if k == "possible_duplicate":
            return _merge_duplicate(s, item, (sug.get("candidates") or [item.related_transaction_id])[0])
        if k in LINK_KINDS and item.relationship_id:
            rel = s.get(TransactionRelationship, item.relationship_id)
            if rel is None:
                raise ReviewError("the suggested link no longer exists")
            if k == "refund_suggestion":
                relationships.link_refund(s, rel.from_txn_id, rel.to_txn_id, kind=rel.kind)
            else:
                relationships.confirm_link(s, rel, actor="user")
            ledger.rebuild_for(s, [rel.from_txn_id, rel.to_txn_id])
            _close(s, item, "resolved", {"action": "link_confirmed", "relationship_id": rel.id},
                   {"op": "unconfirm_link", "relationship_id": rel.id})
            return {"ok": True}
        if k in ("unusual_transaction", "suspicious_content", "low_confidence_ocr", "reconciliation_mismatch",
                 "missing_account", "currency_ambiguity", "missing_date", "missing_amount"):
            t = s.get(Transaction, item.transaction_id) if item.transaction_id else None
            undo = None
            if t is not None and t.review_status == "needs_review":
                undo = {"op": "review_status", "transaction_id": t.id, "previous": t.review_status}
                if not _other_open(s, t.id, item.id):
                    t.review_status = "reviewed"
                ledger.rebuild_for(s, [t.id])
            _close(s, item, "resolved", {"action": "acknowledged"}, undo)
            return {"ok": True}
        # categorisation-style items
        t = _txn(s, item)
        changes = {}
        if sug.get("category_id"):
            changes["category_id"] = sug["category_id"]
        if sug.get("txn_type"):
            changes["txn_type"] = sug["txn_type"]
        if not changes and t.category_id:
            changes = {"category_id": t.category_id, "txn_type": t.txn_type}
        if not changes:
            raise ReviewError("no suggestion to accept — choose a category instead")
        if T.unresolved(t) and changes.get("txn_type", t.txn_type) == A.TRANSFER_EXTERNAL:
            raise ReviewError("Choose a transfer purpose before accepting")
        before = _snap(t)
        T.correct(s, t.id, changes, "single")
        _close(s, item, "resolved", {"action": "accepted", **changes},
               {"op": "restore_txn", "transaction_id": t.id, "before": before})
        _resolve_siblings(s, t.id, CATEGORY_KINDS, {"action": "accepted_via", "item": item.id})
        return {"ok": True}


# Record changes across all flushes of one review edit. Audit history remains append-only.
_EDIT_FIELDS = {
    Transaction: ("txn_type", "category_id", "purpose", "merchant_id", "user_locked", "review_status",
                  "classification_method", "classification_confidence", "classification_explanation", "is_provisional"),
    Merchant: ("category_id", "default_txn_type", "is_confirmed", "mapping_source"),
    MerchantAlias: ("merchant_id", "pattern", "match_type", "source"),
    ClassificationRule: ("name", "conditions", "actions", "priority", "enabled", "match_all"),
    TransactionRelationship: ("from_txn_id", "to_txn_id", "kind", "status", "created_by", "amount_minor", "score", "evidence"),
    ReviewItem: ("status", "resolution", "undo"),
}
_EDIT_MODELS = {m.__tablename__: m for m in _EDIT_FIELDS}


def _capture_edit(s, item, apply):
    s.flush()
    previous = {}
    created = set()

    def capture(session, context):
        for obj in session.new | session.dirty:
            if obj is item or type(obj) not in _EDIT_FIELDS:
                continue
            if obj in session.new:
                if isinstance(obj, (MerchantAlias, ClassificationRule, TransactionRelationship, Transaction, ReviewItem)):
                    created.add(obj)
                continue
            if obj in created:
                continue
            state = inspect(obj)
            for key in _EDIT_FIELDS[type(obj)]:
                history = state.attrs[key].history
                if history.deleted:
                    previous.setdefault(obj, {}).setdefault(key, history.deleted[0])

    event.listen(s, "after_flush", capture)
    try:
        result = apply()
        s.flush()
    finally:
        event.remove(s, "after_flush", capture)
    rows = []
    for obj in [*previous, *created]:
        keys = _EDIT_FIELDS[type(obj)] if obj in created else previous[obj]
        rows.append({"table": obj.__tablename__, "id": obj.id, "before": previous.get(obj),
                     "after": {k: getattr(obj, k) for k in keys}})
    return result, {"op": "edit", "rows": rows}


def _undo_edit(s, rows):
    pending = []
    affected = set()
    for row in rows:
        model = _EDIT_MODELS[row["table"]]
        obj = s.get(model, row["id"])
        if (obj is None or any(getattr(obj, k) != v for k, v in row["after"].items())
                or isinstance(obj, Transaction) and obj.deleted_at is not None):
            raise ReviewError("A later change conflicts with this edit. Review the current values first.")
        pending.append((obj, row["before"]))
    for obj, before in pending:
        if isinstance(obj, Transaction):
            affected.add(obj.id)
        if isinstance(obj, TransactionRelationship):
            affected.update([obj.from_txn_id, obj.to_txn_id])
        if before is None:
            if isinstance(obj, Transaction):
                obj.deleted_at = utcnow()
            else:
                s.delete(obj)
        else:
            for key, value in before.items():
                setattr(obj, key, value)
            if isinstance(obj, ReviewItem) and obj.status in ("open", "snoozed"):
                obj.resolved_at = None
    s.flush()
    ledger.rebuild_for(s, affected)


def edit(s: Session, item_id: int, changes: dict, scope: str = "single") -> dict:
    """Resolve by applying user-chosen values (category, type, purpose, merchant) with a learning scope."""
    with write_lock:
        item = _get_open(s, item_id)
        if item.kind == "possible_duplicate":
            raise ReviewError("use 'Keep both' or 'Merge' for duplicates")
        t = _txn(s, item)
        fields = {k: v for k, v in changes.items() if not k.startswith("_")}
        if not fields or fields.keys() - {"category_id", "txn_type", "purpose", "merchant_name"}:
            raise ReviewError("Choose classification fields to edit")

        if (fields.get("txn_type", t.txn_type) == A.TRANSFER_EXTERNAL
                and fields.get("purpose", t.purpose) in (None, "unknown") and not fields.get("category_id")):
            raise ReviewError("Choose a transfer purpose before resolving")

        def apply():
            res = T.correct(s, t.id, fields, scope)
            if T.unresolved(t):
                raise ReviewError("Choose a transfer purpose before resolving")
            if fields.get("purpose") == "reimbursement" and changes.get("_reimburses"):
                relationships.link_refund(s, int(changes["_reimburses"]), t.id, kind="reimbursement")
            _resolve_siblings(s, t.id, CATEGORY_KINDS, {"action": "edited_via", "item": item.id})
            return res

        res, undo_data = _capture_edit(s, item, apply)
        _close(s, item, "resolved", {"action": "edited", "scope": scope, **fields}, undo_data)
        return {"ok": True, "affected": res["updated"]}


def reject(s: Session, item_id: int) -> dict:
    """Reject the suggestion (e.g. 'not a duplicate — keep both', 'not a transfer')."""
    with write_lock:
        item = _get_open(s, item_id)
        undo = None
        if item.kind in LINK_KINDS and item.relationship_id:
            rel = s.get(TransactionRelationship, item.relationship_id)
            if rel is not None:
                undo = {"op": "unreject_link", "relationship_id": rel.id, "previous": rel.status}
                relationships.unlink(s, rel.id, reject=True)
        elif item.kind == "possible_duplicate":
            t = s.get(Transaction, item.transaction_id)
            if t is not None and t.review_status == "needs_review" and not _other_open(s, t.id, item.id):
                undo = {"op": "review_status", "transaction_id": t.id, "previous": t.review_status}
                t.review_status = "ok"
                ledger.rebuild_for(s, [t.id])
        _close(s, item, "dismissed", {"action": "rejected" if item.kind != "possible_duplicate" else "kept_both"}, undo)
        return {"ok": True}


def snooze(s: Session, item_id: int, days: int = 7) -> dict:
    item = _get_open(s, item_id)
    item.status = "snoozed"
    item.resolution = {"snoozed_until": (utcnow() + timedelta(days=max(1, min(days, 90)))).isoformat()}
    return {"ok": True}


def undo(s: Session, item_id: int) -> dict:
    with write_lock:
        item = s.get(ReviewItem, item_id)
        if item is None or item.status not in ("resolved", "dismissed", "snoozed"):
            raise ReviewError("nothing to undo")
        u = item.undo or {}
        op = u.get("op")
        if op == "edit":
            _undo_edit(s, u["rows"])
        elif op == "restore_txn":
            t = s.get(Transaction, u["transaction_id"])
            if t is not None:
                b = u["before"]
                for k in ("txn_type", "category_id", "purpose", "merchant_id", "user_locked", "review_status",
                          "classification_method", "classification_confidence", "classification_explanation"):
                    setattr(t, k, b.get(k))
                ledger.rebuild_for(s, [t.id])
        elif op == "unconfirm_link":
            rel = s.get(TransactionRelationship, u["relationship_id"])
            if rel is not None:
                relationships.unlink(s, rel.id, reject=True)  # re-derives both sides' classification
                rel.status = "suggested"
        elif op == "unreject_link":
            rel = s.get(TransactionRelationship, u["relationship_id"])
            if rel is not None:
                rel.status = "suggested"
        elif op == "unmerge":
            t = s.get(Transaction, u["transaction_id"])
            if t is not None:
                t.deleted_at = None
                from app.models import ExtractedRecord
                for rid in u.get("record_ids", []):
                    r = s.get(ExtractedRecord, rid)
                    if r is not None:
                        r.transaction_id = t.id
                        r.match_method = "new"
                ledger.rebuild_for(s, [t.id])
        elif op == "review_status":
            t = s.get(Transaction, u["transaction_id"])
            if t is not None:
                t.review_status = u.get("previous", "needs_review")
                ledger.rebuild_for(s, [t.id])
        elif op is not None:
            raise ReviewError("this action cannot be undone automatically")
        item.status, item.resolution, item.undo, item.resolved_at = "open", None, None, None
        audit(s, "review_undo", "review_item", item.id, {"kind": item.kind, "op": op})
        return {"ok": True}


def batch(s: Session, item_ids: list[int], action: str, changes: dict | None = None, scope: str = "single") -> dict:
    ok, failed = 0, []
    for iid in item_ids[:500]:
        try:
            with s.begin_nested():
                if action == "accept":
                    accept(s, iid)
                elif action == "reject":
                    reject(s, iid)
                elif action == "edit":
                    edit(s, iid, dict(changes or {}), scope)
                elif action == "snooze":
                    snooze(s, iid)
                else:
                    raise ReviewError("unknown action")
            ok += 1
        except (ReviewError, T.ValidationError, ValueError) as exc:
            failed.append({"id": iid, "error": str(exc)})
    return {"ok": ok, "failed": failed}


def _merge_duplicate(s: Session, item: ReviewItem, keep_id: int | None) -> dict:
    """Confirm duplicate: the newer transaction is merged into the existing canonical one."""
    from app.models import ExtractedRecord
    dup = s.get(Transaction, item.transaction_id)
    keep = s.get(Transaction, keep_id) if keep_id else None
    if dup is None or keep is None or keep.deleted_at is not None:
        raise ReviewError("the transactions to merge are no longer available")
    if dup.account_id != keep.account_id or dup.amount_minor != keep.amount_minor:
        raise ReviewError("only identical-amount transactions in the same account can be merged")
    recs = s.scalars(select(ExtractedRecord).where(ExtractedRecord.transaction_id == dup.id)).all()
    for r in recs:
        r.transaction_id = keep.id
        r.match_method = "user_merge"
    dup.deleted_at = utcnow()
    for rel in s.scalars(select(TransactionRelationship).where(or_(TransactionRelationship.from_txn_id == dup.id,
                                                                   TransactionRelationship.to_txn_id == dup.id))).all():
        relationships.unlink(s, rel.id, reject=True)
    for other in s.scalars(select(ReviewItem).where(ReviewItem.transaction_id == dup.id, ReviewItem.status == "open",
                                                    ReviewItem.id != item.id)).all():
        _close(s, other, "resolved", {"action": "merged_duplicate"}, None)
    ledger.rebuild_for(s, [dup.id, keep.id])
    _close(s, item, "resolved", {"action": "merged", "kept": keep.id, "removed": dup.id},
           {"op": "unmerge", "transaction_id": dup.id, "record_ids": [r.id for r in recs]})
    return {"ok": True, "kept": keep.id}


def _get_open(s: Session, item_id: int) -> ReviewItem:
    item = s.get(ReviewItem, item_id)
    if item is None:
        raise ReviewError("review item not found")
    if item.status not in ("open", "snoozed"):
        raise ReviewError("review item is already resolved")
    return item


def _txn(s: Session, item: ReviewItem) -> Transaction:
    t = s.get(Transaction, item.transaction_id) if item.transaction_id else None
    if t is None or t.deleted_at is not None:
        raise ReviewError("transaction not available")
    return t


def _other_open(s: Session, txn_id: int, except_id: int) -> bool:
    return bool(s.scalar(select(ReviewItem.id).where(ReviewItem.transaction_id == txn_id, ReviewItem.status == "open",
                                                     ReviewItem.id != except_id)))


def _snap(t: Transaction) -> dict:
    return {"txn_type": t.txn_type, "category_id": t.category_id, "purpose": t.purpose, "merchant_id": t.merchant_id,
            "user_locked": t.user_locked, "review_status": t.review_status,
            "classification_method": t.classification_method, "classification_confidence": t.classification_confidence,
            "classification_explanation": t.classification_explanation}


def suggested_links_as_review(s: Session) -> int:
    """Expose suggested refund links as review items (transfer/card-payment suggestions already create theirs)."""
    n = 0
    for rel in s.scalars(select(TransactionRelationship).where(TransactionRelationship.status == "suggested",
                                                               TransactionRelationship.kind.in_(("refund", "reimbursement")))).all():
        if s.scalar(select(ReviewItem.id).where(ReviewItem.relationship_id == rel.id)):
            continue
        s.add(ReviewItem(kind="refund_suggestion", transaction_id=rel.to_txn_id, related_transaction_id=rel.from_txn_id,
                         relationship_id=rel.id, priority=50 + int((rel.score or 0) * 10),
                         reason="This credit looks like a refund of an earlier purchase",
                         evidence=rel.evidence, suggestion={"action": "confirm_link", "score": rel.score}))
        n += 1
    s.flush()
    return n
