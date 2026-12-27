"""Transaction management: manual entry, user corrections with learning scopes, splits, soft
deletion with undo, bulk edits and detail/provenance views."""
from __future__ import annotations

from datetime import date
from decimal import Decimal

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app import accounting as A
from app.db import write_lock
from app.models import (
    Account, AuditLog, Category, ClassificationHistory, ClassificationRule, ExtractedRecord, Merchant, ReviewItem,
    Statement, Tag, Transaction, TransactionAllocation, TransactionRelationship, TransactionTag, UserCorrection, utcnow,
)
from app.money import from_minor, to_minor
from app.services import classify as C
from app.services import ledger, relationships
from app.services.importer import compute_base
from app.services.merchants import add_alias, description_key, get_or_create_merchant
from app.services.settings import audit, base_currency

EDITABLE = {"category_id", "txn_type", "purpose", "merchant_name", "notes", "is_excluded", "exclusion_reason",
            "is_exceptional", "is_reimbursable", "txn_date", "posting_date", "description_raw", "amount",
            "account_id", "tag_ids"}


class ValidationError(ValueError):
    pass


def create_manual(s: Session, data: dict) -> Transaction:
    acc = s.get(Account, int(data["account_id"]))
    if acc is None:
        raise ValidationError("account not found")
    amount = Decimal(str(data["amount"]))
    t = Transaction(account_id=acc.id, txn_date=date.fromisoformat(str(data["txn_date"])),
                    posting_date=date.fromisoformat(data["posting_date"]) if data.get("posting_date") else None,
                    description_raw=str(data.get("description") or "Manual transaction")[:500],
                    amount_minor=to_minor(amount, acc.currency), currency=acc.currency, source_kind="manual",
                    notes=data.get("notes"))
    if data.get("original_currency") and data.get("original_amount") is not None:
        t.original_currency = data["original_currency"]
        t.original_amount_minor = to_minor(Decimal(str(data["original_amount"])), t.original_currency)
    with write_lock:
        compute_base(s, t, base_currency(s))
        s.add(t)
        s.flush()
        ctx = C.Context(s)
        c = C.classify(s, t, ctx)
        C.apply(s, t, c, ctx, actor="user")
        if data.get("category_id") or data.get("txn_type"):
            _apply_user_fields(s, t, data, ctx)
            t.user_locked = True
            t.review_status = "reviewed"
        if data.get("tag_ids"):
            _set_tags(s, t, data["tag_ids"])
        if t.base_amount_minor is None:
            s.add(ReviewItem(transaction_id=t.id, kind="currency_ambiguity",
                             reason=f"No {t.currency} rate for {t.txn_date}"))
        s.flush()
        relationships.match_transfers(s, [t.id])
        ensure_purpose_review(s, t)
        relationships.match_refunds(s, [t.id])
        mirrors = relationships.mirror_cash_withdrawals(s, [t.id])
        ledger.rebuild_for(s, [t.id] + mirrors)
        audit(s, "create", "transaction", t.id, {"manual": True})
    return t


def _apply_user_fields(s: Session, t: Transaction, data: dict, ctx: C.Context) -> None:
    if "category_id" in data:
        cid = data["category_id"]
        if cid is not None and s.get(Category, int(cid)) is None:
            raise ValidationError("unknown category")
        t.category_id = int(cid) if cid is not None else None
        if "txn_type" not in data and cid is not None:
            dt = ctx.default_type_for_category(t.category_id)
            if dt:
                if t.amount_minor > 0 and dt in A.EXPENSE_TYPES:
                    dt = A.REFUND
                t.txn_type = dt
    if data.get("txn_type"):
        if data["txn_type"] not in A.TXN_TYPES:
            raise ValidationError("unknown transaction type")
        t.txn_type = data["txn_type"]
    if "purpose" in data:
        if data["purpose"] and data["purpose"] not in A.PURPOSES:
            raise ValidationError("unknown purpose")
        t.purpose = data["purpose"]
        if t.txn_type in A.INCOME_TYPES and data.get("txn_type"):
            t.purpose = None
        elif data["purpose"] == "internal":
            t.txn_type = A.TRANSFER_INTERNAL
        elif data["purpose"] and t.txn_type in (A.UNCLASSIFIED, A.EXPENSE) and A.PURPOSES[data["purpose"]]["expense"] is not None:
            t.txn_type = A.TRANSFER_EXTERNAL
            if data["purpose"] == "reimbursement" and t.amount_minor > 0:
                t.txn_type = A.REIMBURSEMENT
    if t.txn_type in A.INCOME_TYPES:
        t.purpose = None
    if data.get("merchant_name"):
        m = get_or_create_merchant(s, data["merchant_name"], source="user")
        t.merchant_id = m.id
        add_alias(s, m, description_key(t.description_raw), source="user")
    t.classification_method = "user"
    t.classification_confidence = 1.0
    t.classification_explanation = "Set by you"


def _set_tags(s: Session, t: Transaction, tag_ids: list[int]) -> None:
    s.query(TransactionTag).filter(TransactionTag.transaction_id == t.id).delete()
    for tid in {int(x) for x in tag_ids}:
        if s.get(Tag, tid):
            s.add(TransactionTag(transaction_id=t.id, tag_id=tid))


def similar_transactions(s: Session, t: Transaction, include_locked: bool = False) -> list[Transaction]:
    q = select(Transaction).where(Transaction.deleted_at.is_(None), Transaction.id != t.id)
    if t.merchant_id:
        q = q.where(Transaction.merchant_id == t.merchant_id)
    else:
        q = q.where(Transaction.description_raw == t.description_raw)
    q = q.where((Transaction.amount_minor < 0) if t.amount_minor < 0 else (Transaction.amount_minor > 0))
    rows = s.scalars(q.order_by(Transaction.txn_date.desc()).limit(5000)).all()
    # A confirmed link already says what a row is: a transfer between your own accounts shares its bank wording
    # ("Advice FAST Payment / Receipt") with a PayNow to someone else, and must not become one by likeness.
    linked = relationships._linked_ids(s, confirmed_only=True)
    key = description_key(t.description_raw)
    return [r for r in rows if (include_locked or not r.user_locked) and r.id not in linked
            and (not (key.startswith("PAYNOW ") or description_key(r.description_raw).startswith("PAYNOW "))
                 or key == description_key(r.description_raw))]


def preview_correction(s: Session, txn_id: int, changes: dict, scope: str) -> dict:
    t = s.get(Transaction, txn_id)
    if t is None:
        raise ValidationError("transaction not found")
    affected = [t]
    if scope in ("historical", "rule"):
        affected += similar_transactions(s, t)
    total = sum(x.base_amount_minor or 0 for x in affected)
    return {"scope": scope, "count": len(affected), "total_minor": total,
            "sample": [{"id": x.id, "date": x.txn_date.isoformat(), "description": x.description_raw[:80],
                        "amount_minor": x.amount_minor, "currency": x.currency,
                        "current_category_id": x.category_id} for x in affected[:25]],
            "future": scope in ("future", "historical", "rule")}


def unresolved(t: Transaction) -> bool:
    return t.txn_type == A.TRANSFER_EXTERNAL and t.purpose in (None, "unknown")


def ensure_purpose_review(s, t):
    if not unresolved(t):
        return
    t.review_status = "needs_review"
    if not s.scalar(select(ReviewItem.id).where(ReviewItem.transaction_id == t.id,
                    ReviewItem.kind == "unclear_purpose", ReviewItem.status == "open")):
        s.add(ReviewItem(transaction_id=t.id, kind="unclear_purpose", reason="Choose a purpose for this transfer"))


def correct(s: Session, txn_id: int, changes: dict, scope: str = "single") -> dict:
    """User correction. scope: single | future | historical | rule."""
    if scope not in ("single", "future", "historical", "rule"):
        raise ValidationError("invalid scope")
    unknown = set(changes) - EDITABLE
    if unknown:
        raise ValidationError(f"fields not editable: {', '.join(sorted(unknown))}")
    with write_lock:
        t = s.get(Transaction, txn_id)
        if t is None or t.deleted_at is not None:
            raise ValidationError("transaction not found")
        if scope != "single" and changes.get("purpose", t.purpose) == "pass_through":
            raise ValidationError("Forwarding requires evidence for each payment. Use single scope.")
        if "amount" in changes and t.allocations and to_minor(Decimal(str(changes["amount"])), t.currency) != t.amount_minor:
            raise ValidationError("Clear the split before changing its total")
        if "account_id" in changes and t.source_kind == "manual":
            dest = s.get(Account, int(changes["account_id"]))
            if not dest or dest.is_archived or dest.currency != t.currency:
                raise ValidationError("Choose an active account with the same currency")
        ctx = C.Context(s)
        old = C.snapshot(t)
        rel_kinds = {r.kind for r in s.scalars(select(TransactionRelationship).where(
            or_(TransactionRelationship.from_txn_id == t.id, TransactionRelationship.to_txn_id == t.id),
            TransactionRelationship.status == "confirmed")).all()}
        if rel_kinds and {"amount", "account_id"} & changes.keys():
            raise ValidationError("Unlink the transaction before changing the amount or account")
        if "cash_mirror" in rel_kinds and {"txn_date", "posting_date", "txn_type", "category_id", "purpose"} & changes.keys():
            raise ValidationError("Remove the withdrawal and record its replacement to keep the cash wallet in sync")
        if rel_kinds & {"transfer", "cc_payment"} and changes.get("txn_type") not in (None, A.TRANSFER_INTERNAL, A.CC_PAYMENT) \
                and not changes.get("_unlink_ok"):
            if "category_id" in changes or "txn_type" in changes:
                raise ValidationError("This transaction is part of a confirmed transfer/repayment. Unlink it first "
                                      "to change its type (protects accounting relationships).")
        classification_fields = {"category_id", "txn_type", "purpose", "merchant_name"} & set(changes)
        if classification_fields:
            _apply_user_fields(s, t, changes, ctx)
            t.user_locked = True
            t.review_status = "reviewed"
            s.add(ClassificationHistory(transaction_id=t.id, actor="user", method="user", old=old, new=C.snapshot(t)))
            for f in classification_fields:
                s.add(UserCorrection(transaction_id=t.id, merchant_id=t.merchant_id,
                                     description_key=description_key(t.description_raw), field=f,
                                     old_value=str(old.get(f if f != "merchant_name" else "merchant_id")),
                                     new_value=str(changes[f]), scope=scope))
        for f in ("notes", "is_excluded", "exclusion_reason", "is_exceptional", "is_reimbursable"):
            if f in changes:
                setattr(t, f, changes[f])
        if "txn_date" in changes:
            t.txn_date = date.fromisoformat(changes["txn_date"])
            compute_base(s, t, base_currency(s))
            if t.base_amount_minor is None and not s.scalar(select(ReviewItem.id).where(
                    ReviewItem.transaction_id == t.id, ReviewItem.kind == "currency_ambiguity", ReviewItem.status == "open")):
                s.add(ReviewItem(transaction_id=t.id, kind="currency_ambiguity",
                                 reason=f"No {t.currency} rate for {t.txn_date}"))
            elif t.base_amount_minor is not None:
                for issue in s.scalars(select(ReviewItem).where(ReviewItem.transaction_id == t.id,
                                      ReviewItem.kind == "currency_ambiguity", ReviewItem.status == "open")):
                    issue.status, issue.resolved_at = "resolved", utcnow()
        if "posting_date" in changes:
            t.posting_date = date.fromisoformat(changes["posting_date"]) if changes["posting_date"] else None
        if "description_raw" in changes and t.source_kind == "manual":
            t.description_raw = str(changes["description_raw"])[:500]
        if "amount" in changes:
            if t.source_kind != "manual":
                raise ValidationError("Amounts of imported transactions come from the bank statement and cannot be edited. "
                                      "Use a split or a note instead.")
            t.amount_minor = to_minor(Decimal(str(changes["amount"])), t.currency)
            compute_base(s, t, base_currency(s))
        if "account_id" in changes and t.source_kind == "manual":
            t.account_id = int(changes["account_id"])
        if "tag_ids" in changes:
            _set_tags(s, t, changes["tag_ids"])
        affected_ids = [t.id]
        # learning scopes
        if classification_fields and scope in ("future", "historical", "rule") and t.merchant_id:
            m = s.get(Merchant, t.merchant_id)
            if scope in ("future", "historical"):
                m.category_id = t.category_id
                m.default_txn_type = t.txn_type if t.txn_type not in (A.REFUND,) else None
                m.is_confirmed = True
                m.mapping_source = "user"
            if scope == "historical":
                for x in similar_transactions(s, t):
                    xo = C.snapshot(x)
                    x.category_id = t.category_id
                    if t.txn_type != A.REFUND:
                        x.txn_type = t.txn_type
                    x.purpose = t.purpose
                    x.classification_method = "user"
                    x.classification_confidence = 1.0
                    x.classification_explanation = f"Applied from your correction of transaction #{t.id}"
                    x.review_status = "reviewed"
                    s.add(ClassificationHistory(transaction_id=x.id, actor="user", method="user", old=xo, new=C.snapshot(x)))
                    affected_ids.append(x.id)
            if scope == "rule":
                key = description_key(t.description_raw)
                rule = ClassificationRule(
                    name=f"{m.name} → {s.get(Category, t.category_id).name if t.category_id else t.txn_type}",
                    priority=100, conditions=[{"field": "merchant", "op": "equals", "value": m.name}] if m.name else
                    [{"field": "description", "op": "contains", "value": key}],
                    actions={"category_id": t.category_id, "txn_type": t.txn_type, "purpose": t.purpose})
                s.add(rule)
                s.flush()
                for x in similar_transactions(s, t):
                    xc = C.Context(s)
                    C.apply(s, x, C.classify(s, x, xc), xc, actor="user")
                    affected_ids.append(x.id)
        if classification_fields:
            # Metadata edits and classification changes cannot resolve an OCR warning.
            for item in s.scalars(select(ReviewItem).where(
                    ReviewItem.transaction_id.in_(affected_ids), ReviewItem.status == "open",
                    ReviewItem.kind.in_(("unknown_merchant", "uncategorised", "unclear_purpose", "low_confidence")))):
                if item.kind == "unclear_purpose" and unresolved(s.get(Transaction, item.transaction_id)):
                    continue
                item.status, item.resolved_at = "resolved", utcnow()
                item.resolution = {"action": "user_correction", "scope": scope}
            # every row the correction reached, not only the one edited: a row it made a transfer must still find
            # the other side of that transfer in your other account. Flush first: sessions don't autoflush, and the
            # matcher's query would otherwise still see the types these rows had before the correction
            s.flush()
            relationships.match_transfers(s, affected_ids)
            for tid in affected_ids:
                ensure_purpose_review(s, s.get(Transaction, tid))
            relationships.match_refunds(s, [t.id])
            mirrors = relationships.mirror_cash_withdrawals(s, affected_ids)
            affected_ids += mirrors
        s.flush()
        ledger.rebuild_for(s, affected_ids)
        audit(s, "correct", "transaction", t.id, {"fields": sorted(changes), "scope": scope, "affected": len(affected_ids)})
    return {"updated": len(affected_ids), "ids": affected_ids[:500]}


def set_allocations(s: Session, txn_id: int, allocations: list[dict]) -> list[TransactionAllocation]:
    """Allocations given as {category_id, amount?|percent?, label?, txn_type?, is_reimbursable?}.
    Amounts are in major units with the parent's sign convention ignored (absolute values);
    the sum must equal the transaction amount exactly. Percentages are converted with an exact remainder."""
    with write_lock:
        t = s.get(Transaction, txn_id)
        if t is None:
            raise ValidationError("transaction not found")
        s.query(TransactionAllocation).filter(TransactionAllocation.transaction_id == t.id).delete()
        s.flush()
        if not allocations:
            s.expire(t, ["allocations"])
            ledger.rebuild_for(s, [t.id])
            audit(s, "split_clear", "transaction", t.id)
            return []
        total = abs(t.amount_minor)
        sign = -1 if t.amount_minor < 0 else 1
        minors: list[int] = []
        if all("percent" in a and a.get("amount") in (None, "") for a in allocations):
            pcts = [Decimal(str(a["percent"])) for a in allocations]
            if sum(pcts) != Decimal(100):
                raise ValidationError("percentages must add up to exactly 100")
            acc = 0
            for i, p in enumerate(pcts):
                v = total - acc if i == len(pcts) - 1 else int((Decimal(total) * p / 100).to_integral_value())
                minors.append(v)
                acc += v
        else:
            minors = [abs(to_minor(Decimal(str(a["amount"])), t.currency)) for a in allocations]
        if sum(minors) != total:
            raise ValidationError(f"allocations total {from_minor(sum(minors), t.currency)} but the transaction is "
                                  f"{from_minor(total, t.currency)} — they must match exactly")
        if any(m <= 0 for m in minors):
            raise ValidationError("each allocation must be a positive amount")
        rows = []
        for i, (a, m) in enumerate(zip(allocations, minors)):
            if a.get("category_id") is not None and s.get(Category, int(a["category_id"])) is None:
                raise ValidationError("unknown category in allocation")
            if a.get("txn_type") and a["txn_type"] not in A.TXN_TYPES:
                raise ValidationError("unknown transaction type in allocation")
            rows.append(TransactionAllocation(transaction_id=t.id, category_id=a.get("category_id"),
                                              txn_type=a.get("txn_type"), amount_minor=sign * m,
                                              label=(a.get("label") or None), is_reimbursable=bool(a.get("is_reimbursable")),
                                              sort=i))
        s.add_all(rows)
        t.user_locked = True
        s.flush()
        s.expire(t, ["allocations"])
        ledger.rebuild_for(s, [t.id])
        audit(s, "split", "transaction", t.id, {"parts": len(rows)})
        return rows


def _with_wallet_entries(s: Session, ids: list[int]) -> list[int]:
    # A generated wallet entry is part of the withdrawal, not independently editable.
    requested = set(ids)
    linked = s.scalars(select(TransactionRelationship).where(
        TransactionRelationship.kind == "cash_mirror",
        or_(TransactionRelationship.from_txn_id.in_(ids), TransactionRelationship.to_txn_id.in_(ids))))
    for rel in linked:
        requested.update((rel.from_txn_id, rel.to_txn_id))
    return sorted(requested)


def soft_delete(s: Session, ids: list[int]) -> int:
    with write_lock:
        ids = _with_wallet_entries(s, ids)
        n = 0
        for tid in ids:
            t = s.get(Transaction, tid)
            if t and t.deleted_at is None:
                t.deleted_at = utcnow()
                n += 1
        s.flush()
        ledger.rebuild_for(s, ids)
        audit(s, "delete", "transaction", None, {"ids": ids[:200], "count": n})
        return n


def restore(s: Session, ids: list[int]) -> int:
    with write_lock:
        ids = _with_wallet_entries(s, ids)
        n = 0
        for tid in ids:
            t = s.get(Transaction, tid)
            if t and t.deleted_at is not None:
                t.deleted_at = None
                n += 1
        s.flush()
        ledger.rebuild_for(s, ids)
        if ids:
            relationships.mirror_cash_withdrawals(s, ids)
        audit(s, "restore", "transaction", None, {"ids": ids[:200], "count": n})
        return n


def bulk_update(s: Session, ids: list[int], changes: dict) -> dict:
    allowed = {"category_id", "txn_type", "tag_ids_add", "is_excluded", "is_exceptional", "is_reimbursable", "purpose",
               "mark_reviewed"}
    if set(changes) - allowed:
        raise ValidationError("unsupported bulk change")
    updated = 0
    for tid in ids:
        c = {k: v for k, v in changes.items() if k in ("category_id", "txn_type", "is_excluded", "is_exceptional",
                                                        "is_reimbursable", "purpose")}
        try:
            if c:
                correct(s, tid, c, "single")
            if changes.get("tag_ids_add"):
                t = s.get(Transaction, tid)
                for tag_id in changes["tag_ids_add"]:
                    if not s.get(TransactionTag, (tid, int(tag_id))):
                        s.add(TransactionTag(transaction_id=tid, tag_id=int(tag_id)))
            if changes.get("mark_reviewed"):
                t = s.get(Transaction, tid)
                if unresolved(t):
                    ensure_purpose_review(s, t)
                    continue
                t.review_status = "reviewed"
                for item in s.scalars(select(ReviewItem).where(ReviewItem.transaction_id == tid,
                                                               ReviewItem.status == "open")).all():
                    item.status, item.resolved_at = "resolved", utcnow()
                ledger.rebuild_for(s, [tid])
            updated += 1
        except ValidationError:
            continue
    s.flush()
    return {"updated": updated, "requested": len(ids)}


def reclassify(s: Session, ids: list[int] | None = None) -> int:
    with write_lock:
        q = select(Transaction).where(Transaction.deleted_at.is_(None), Transaction.user_locked.is_(False))
        if ids:
            q = q.where(Transaction.id.in_(ids))
        ctx = C.Context(s)
        n = 0
        changed = []
        for t in s.scalars(q).all():
            if C.apply(s, t, C.classify(s, t, ctx), ctx, actor="system"):
                ensure_purpose_review(s, t)
                n += 1
                changed.append(t.id)
        s.flush()
        ledger.rebuild_for(s, changed)
        return n


def detail(s: Session, txn_id: int) -> dict:
    t = s.get(Transaction, txn_id)
    if t is None:
        raise ValidationError("transaction not found")
    sources = []
    for er in s.scalars(select(ExtractedRecord).where(ExtractedRecord.transaction_id == t.id)).all():
        st = s.get(Statement, er.statement_id)
        sources.append({"record_id": er.id, "statement_id": er.statement_id, "file_name": st.file_name if st else None,
                        "page": er.page_number, "row": er.row_index, "raw_text": er.raw_text, "raw_date": er.raw_date,
                        "raw_amount": er.raw_amount, "bbox": er.bbox, "method": er.extraction_method,
                        "parser_version": er.parser_version, "confidence": er.confidence,
                        "validation_status": er.validation_status, "validation_notes": er.validation_notes,
                        "match_method": er.match_method, "balance_after_minor": er.balance_after_minor,
                        "statement_period": [st.period_start.isoformat() if st and st.period_start else None,
                                             st.period_end.isoformat() if st and st.period_end else None]})
    rels = []
    for r in s.scalars(select(TransactionRelationship).where(or_(TransactionRelationship.from_txn_id == t.id,
                                                                 TransactionRelationship.to_txn_id == t.id))).all():
        other_id = r.to_txn_id if r.from_txn_id == t.id else r.from_txn_id
        o = s.get(Transaction, other_id)
        rels.append({"id": r.id, "kind": r.kind, "status": r.status, "score": r.score, "evidence": r.evidence,
                     "role": "from" if r.from_txn_id == t.id else "to", "amount_minor": r.amount_minor,
                     "other": {"id": o.id, "date": o.txn_date.isoformat(), "description": o.description_raw,
                               "amount_minor": o.amount_minor, "currency": o.currency,
                               "account": o.account.name if o.account else None} if o else None})
    history = [{"at": h.created_at.isoformat(), "actor": h.actor, "method": h.method, "old": h.old, "new": h.new}
               for h in s.scalars(select(ClassificationHistory).where(ClassificationHistory.transaction_id == t.id)
                                  .order_by(ClassificationHistory.id)).all()]
    corrections = [{"at": c.created_at.isoformat(), "field": c.field, "old": c.old_value, "new": c.new_value, "scope": c.scope}
                   for c in s.scalars(select(UserCorrection).where(UserCorrection.transaction_id == t.id)).all()]
    audits = [{"at": a.ts.isoformat(), "action": a.action, "actor": a.actor, "details": a.details}
              for a in s.scalars(select(AuditLog).where(AuditLog.entity == "transaction", AuditLog.entity_id == t.id)
                                 .order_by(AuditLog.id)).all()]
    rule = s.get(ClassificationRule, t.classification_rule_id) if t.classification_rule_id else None
    return {"sources": sources, "relationships": rels, "classification_history": history, "corrections": corrections,
            "audit": audits, "rule": {"id": rule.id, "name": rule.name} if rule else None,
            "allocations": [{"id": a.id, "category_id": a.category_id, "txn_type": a.txn_type, "amount_minor": a.amount_minor,
                             "label": a.label, "is_reimbursable": a.is_reimbursable} for a in t.allocations],
            "tags": [tt.tag_id for tt in s.scalars(select(TransactionTag).where(TransactionTag.transaction_id == t.id)).all()],
            "review_items": [{"id": r.id, "kind": r.kind, "status": r.status, "reason": r.reason}
                             for r in s.scalars(select(ReviewItem).where(ReviewItem.transaction_id == t.id)).all()]}


def count_open_reviews(s: Session) -> int:
    return s.scalar(select(func.count()).select_from(ReviewItem).where(ReviewItem.status == "open")) or 0
