"""Core API: session/lock, settings, environments, reference data, accounts, categories, rules, merchants, tags,
transactions, relationships, review center, saved filters, audit."""
from __future__ import annotations

import csv
import io
from datetime import date
from decimal import Decimal

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request
from fastapi.responses import Response
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from app import accounting as A
from app import db
from app.db import get_session, write_lock
from app.models import (
    Account, AccountBalanceSnapshot, AuditLog, Category, ClassificationRule, Institution, Merchant, MerchantAlias,
    ReviewItem, SavedFilter, Tag, Transaction, TransactionAllocation, TransactionRelationship, TransactionTag, utcnow,
)
from app.money import from_minor, to_minor
from app.paths import APP_VERSION
from app.services import classify as C
from app.services import ledger, relationships
from app.services import review as R
from app.services import transactions as T
from app.services.settings import all_settings, audit, get_section, set_section

router = APIRouter()


def _err(exc: Exception, code: int = 400):
    raise HTTPException(code, str(exc)[:500])


# ------------------------------------------------------------------------------ session & lock
@router.get("/health")
def health():
    env = db.get_env()
    from app.jobs.worker import worker
    try:
        ok = db.integrity_check(env.engine) == "ok"
    except Exception:  # noqa: BLE001
        ok = False
    return {"status": "ok" if ok else "degraded", "version": APP_VERSION, "environment": env.name, "database": ok,
            "worker": worker.alive, "schema": db.current_revision(env.engine)}


@router.get("/session")
def session_info(request: Request, s: Session = Depends(get_session)):
    from app.main import lock_state, signed_in
    from app.security import passkeys
    if not signed_in(request):
        return {"authenticated": False, "passkey_registered": passkeys.has_passkeys(), "version": APP_VERSION}
    env = db.get_env()
    g = get_section(s, "general")
    return {"authenticated": True, "locked": lock_state.is_locked(), "environment": env.name, "demo": env.name == "demo",
            "version": APP_VERSION, "onboarding": get_section(s, "onboarding"), "language": g.get("language", "en"),
            "theme": g.get("theme", "system"), "privacy": {k: v for k, v in get_section(s, "privacy").items()
                                                          if k != "lock_password_hash"},
            "lock_configured": bool(get_section(s, "privacy").get("lock_password_hash")),
            "migration": getattr(env, "migration_info", None)}


@router.post("/unlock")
def unlock(body: dict = Body(...), s: Session = Depends(get_session)):
    from app.main import lock_state
    from app.security.crypto import verify_password
    p = get_section(s, "privacy")
    if not p.get("lock_password_hash"):
        return {"unlocked": True}
    if not verify_password(str(body.get("password", "")), p["lock_password_hash"]):
        raise HTTPException(401, "Incorrect password")
    lock_state.touch(int(p.get("inactivity_minutes", 15)))
    return {"unlocked": True}


@router.post("/lock")
def lock_now():
    """Sign out everywhere. The optional app password is asked for again as well."""
    from app.main import lock_state
    from app.security import passkeys
    lock_state.lock_now()
    passkeys.end_sessions()
    return {"locked": True}


@router.post("/activity")
def activity():
    return {"ok": True}


@router.post("/lock/configure")
def configure_lock(body: dict = Body(...), s: Session = Depends(get_session)):
    """Enable/disable the optional app lock. The password is hashed (scrypt) and never stored or logged in plain text."""
    from app.security.crypto import hash_password, verify_password
    p = get_section(s, "privacy")
    if p.get("lock_password_hash") and not verify_password(str(body.get("current_password", "")), p["lock_password_hash"]):
        raise HTTPException(401, "Current password is incorrect")
    if body.get("enabled"):
        pw = str(body.get("password", ""))
        if len(pw) < 6:
            raise HTTPException(400, "Use at least 6 characters")
        set_section(s, "privacy", {"lock_enabled": True, "lock_password_hash": hash_password(pw),
                                   "inactivity_minutes": int(body.get("inactivity_minutes", p.get("inactivity_minutes", 15)))})
    else:
        set_section(s, "privacy", {"lock_enabled": False, "lock_password_hash": None})
    audit(s, "configure_lock", "settings", None, {"enabled": bool(body.get("enabled"))})
    s.commit()
    return {"ok": True}


# ------------------------------------------------------------------------------ settings & environment
@router.get("/settings")
def get_settings(s: Session = Depends(get_session)):
    return all_settings(s)


@router.put("/settings/{section}")
def put_settings(section: str, body: dict = Body(...), s: Session = Depends(get_session)):
    if section in ("privacy",):
        body = {k: v for k, v in body.items() if k not in ("lock_password_hash", "lock_enabled")}
    if section not in ("general", "financial", "classification", "privacy", "data", "ai", "dashboard", "onboarding",
                       "insights", "reports"):
        raise HTTPException(404, "unknown settings section")
    with write_lock:
        before = get_section(s, section).get("cash_treatment") if section == "financial" else None
        out = set_section(s, section, body)
        if section == "financial":
            if out.get("cash_treatment", "wallet") != (before or "wallet"):
                relationships.apply_cash_treatment(s)
            ledger.rebuild_all(s)  # recognition policy changed -> recompute analytics
        audit(s, "settings", section, None, {"keys": sorted(body)})
        s.commit()
    return {k: v for k, v in out.items() if k != "lock_password_hash"}


@router.get("/environment")
def environment():
    env = db.get_env()
    from app.paths import data_root
    return {"active": env.name, "data_dir": str(env.dir), "root": str(data_root()), "available": ["personal", "demo"]}


@router.post("/environment/switch")
def switch_env(body: dict = Body(...)):
    name = body.get("name")
    from app.jobs.worker import worker
    if worker.active:
        raise HTTPException(409, "An import is still running — wait for it to finish before switching")
    env = worker.switch(name)
    return {"active": env.name}


@router.get("/reference")
def reference(s: Session = Depends(get_session)):
    return {"txn_types": [{"key": k, **v} for k, v in A.TXN_TYPES.items()],
            "purposes": [{"key": k, **v} for k, v in A.PURPOSES.items()],
            "account_types": [{"key": k, **v} for k, v in A.ACCOUNT_TYPES.items()],
            "institutions": [{"id": i.id, "code": i.code, "name": i.name} for i in s.scalars(select(Institution).order_by(Institution.name))],
            "currencies": sorted(__import__("app.money", fromlist=["SUPPORTED_CURRENCIES"]).SUPPORTED_CURRENCIES)}


# ------------------------------------------------------------------------------ accounts
def _mask(last4: str | None, s: Session) -> str | None:
    if not last4:
        return None
    return f"••{last4}" if get_section(s, "privacy").get("mask_account_numbers", True) else last4


def account_dict(s: Session, a: Account) -> dict:
    from app.services.planning import account_balance
    bal = account_balance(s, a.id)
    n = s.scalar(select(func.count()).select_from(Transaction).where(Transaction.account_id == a.id, Transaction.deleted_at.is_(None)))
    last_stmt = s.scalar(select(func.max(__import__("app.models", fromlist=["Statement"]).Statement.period_end)).where(
        __import__("app.models", fromlist=["Statement"]).Statement.account_id == a.id))
    return {"id": a.id, "name": a.name, "type": a.account_type, "type_label": A.ACCOUNT_TYPES.get(a.account_type, {}).get("label"),
            "group": A.ACCOUNT_TYPES.get(a.account_type, {}).get("group"), "liability": A.is_liability_type(a.account_type),
            "currency": a.currency, "institution_id": a.institution_id, "institution": a.institution.name if a.institution else None,
            "institution_code": a.institution.code if a.institution else None, "number": _mask(a.number_last4, s),
            "last4": a.number_last4, "owner": a.owner, "opening_balance_minor": a.opening_balance_minor,
            "opening_balance_date": a.opening_balance_date.isoformat() if a.opening_balance_date else None,
            "credit_limit_minor": a.credit_limit_minor, "include_in_net_worth": a.include_in_net_worth,
            "include_in_reports": a.include_in_reports, "is_archived": a.is_archived, "auto_created": a.auto_created,
            "color": a.color, "notes": a.notes, "balance": bal, "transaction_count": n,
            "last_statement_date": last_stmt.isoformat() if last_stmt else None}


@router.get("/accounts")
def list_accounts(include_archived: bool = False, s: Session = Depends(get_session)):
    q = select(Account).order_by(Account.is_archived, Account.account_type, Account.name)
    if not include_archived:
        q = q.where(Account.is_archived.is_(False))
    return [account_dict(s, a) for a in s.scalars(q).all()]


ACCOUNT_FIELDS = {"name", "account_type", "currency", "institution_id", "number_last4", "owner", "credit_limit",
                  "include_in_net_worth", "include_in_reports", "color", "notes", "opening_balance", "opening_balance_date",
                  "is_archived"}


def _apply_account(a: Account, body: dict) -> None:
    for k, v in body.items():
        if k not in ACCOUNT_FIELDS:
            continue
        if k == "account_type":
            if v not in A.ACCOUNT_TYPES:
                raise HTTPException(400, "unknown account type")
            a.account_type = v
        elif k == "credit_limit":
            a.credit_limit_minor = to_minor(Decimal(str(v)), a.currency or "SGD") if v not in (None, "") else None
        elif k == "opening_balance":
            a.opening_balance_minor = to_minor(Decimal(str(v or 0)), a.currency or "SGD")
        elif k == "opening_balance_date":
            a.opening_balance_date = date.fromisoformat(v) if v else None
        elif k == "number_last4":
            digits = "".join(ch for ch in str(v or "") if ch.isdigit())[-4:]
            a.number_last4 = digits or None
        elif k == "currency":
            a.currency = str(v).upper()[:3]
        else:
            setattr(a, k, v)


@router.post("/accounts")
def create_account(body: dict = Body(...), s: Session = Depends(get_session)):
    if not body.get("name") or body.get("account_type") not in A.ACCOUNT_TYPES:
        raise HTTPException(400, "name and a valid account type are required")
    with write_lock:
        a = Account(name=str(body["name"])[:120], account_type=body["account_type"], currency=str(body.get("currency", "SGD")).upper())
        _apply_account(a, body)
        s.add(a)
        s.flush()
        audit(s, "create", "account", a.id, {"type": a.account_type})
        s.commit()
    return account_dict(s, a)


@router.patch("/accounts/{account_id}")
def update_account(account_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    with write_lock:
        a = s.get(Account, account_id)
        if a is None:
            raise HTTPException(404, "account not found")
        if "currency" in body and str(body["currency"]).upper() != a.currency:
            from app.models import Holding, Statement
            if (a.opening_balance_date or a.opening_balance_minor or a.credit_limit_minor
                    or any(s.scalar(select(model.id).where(model.account_id == a.id).limit(1))
                           for model in (Transaction, Statement, AccountBalanceSnapshot, Holding))):
                raise HTTPException(400, "An account with financial history cannot change currency")
        _apply_account(a, body)
        s.flush()
        a.auto_created = False
        if {"include_in_reports", "account_type"} & set(body):
            ledger.rebuild_all(s)
        audit(s, "update", "account", a.id, {"fields": sorted(body)})
        s.commit()
    return account_dict(s, a)


@router.post("/accounts/{account_id}/merge")
def merge_account(account_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    """Merge an (auto-created) account into another: moves transactions, statements and snapshots."""
    from app.models import Statement
    target_id = int(body["into_account_id"])
    with write_lock:
        src, dst = s.get(Account, account_id), s.get(Account, target_id)
        if src is None or dst is None or src.id == dst.id:
            raise HTTPException(400, "invalid accounts")
        if dst.is_archived or src.currency != dst.currency or A.is_liability_type(src.account_type) != A.is_liability_type(dst.account_type):
            raise HTTPException(400, "Choose an active destination with compatible currency and account type")
        if src.opening_balance_date is not None:
            if dst.opening_balance_date is not None and (
                    src.opening_balance_date != dst.opening_balance_date or src.opening_balance_minor != dst.opening_balance_minor):
                raise HTTPException(409, "Resolve conflicting opening balances before merging")
            dst.opening_balance_date, dst.opening_balance_minor = src.opening_balance_date, src.opening_balance_minor
        from app.models import GoalAccount, Holding, ImportProfile
        for link in s.scalars(select(GoalAccount).where(GoalAccount.account_id == src.id)):
            existing = s.get(GoalAccount, (link.goal_id, dst.id))
            if existing:
                if link.allocation_pct != existing.allocation_pct:
                    raise HTTPException(409, "Resolve conflicting savings goal allocations before merging")
                s.delete(link)
            else:
                link.account_id = dst.id
        for model in (Holding, ImportProfile):
            s.query(model).filter(model.account_id == src.id).update({model.account_id: dst.id})
        s.flush()
        moved = s.query(Transaction).filter(Transaction.account_id == src.id).update({Transaction.account_id: dst.id})
        s.query(Statement).filter(Statement.account_id == src.id).update({Statement.account_id: dst.id})
        s.query(AccountBalanceSnapshot).filter(AccountBalanceSnapshot.account_id == src.id).update(
            {AccountBalanceSnapshot.account_id: dst.id})
        if src.number_last4 and not dst.number_last4:
            dst.number_last4 = src.number_last4
        src.is_archived = True
        for item in s.scalars(select(ReviewItem).where(ReviewItem.kind == "missing_account", ReviewItem.status == "open")).all():
            if (item.evidence or {}).get("account_id") == src.id:
                item.status, item.resolved_at = "resolved", utcnow()
        ledger.rebuild_all(s)
        audit(s, "merge", "account", src.id, {"into": dst.id, "transactions": moved})
        s.commit()
    return {"moved_transactions": moved}


@router.post("/accounts/{account_id}/snapshots")
def add_snapshot(account_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    a = s.get(Account, account_id)
    if a is None:
        raise HTTPException(404, "account not found")
    with write_lock:
        snap = AccountBalanceSnapshot(account_id=a.id, as_of_date=date.fromisoformat(body["as_of_date"]),
                                      balance_minor=to_minor(Decimal(str(body["balance"])), a.currency), currency=a.currency,
                                      source="manual", note=body.get("note"))
        s.add(snap)
        audit(s, "snapshot", "account", a.id, {"date": body["as_of_date"]})
        s.commit()
    return {"ok": True, "id": snap.id}


@router.get("/accounts/{account_id}/snapshots")
def list_snapshots(account_id: int, s: Session = Depends(get_session)):
    rows = s.scalars(select(AccountBalanceSnapshot).where(AccountBalanceSnapshot.account_id == account_id)
                     .order_by(AccountBalanceSnapshot.as_of_date.desc())).all()
    return [{"id": r.id, "as_of_date": r.as_of_date.isoformat(), "balance_minor": r.balance_minor, "source": r.source,
             "is_estimated": r.is_estimated, "note": r.note} for r in rows]


@router.delete("/snapshots/{snapshot_id}")
def delete_snapshot(snapshot_id: int, s: Session = Depends(get_session)):
    r = s.get(AccountBalanceSnapshot, snapshot_id)
    if r is None or r.source != "manual":
        raise HTTPException(400, "only manual snapshots can be deleted")
    s.delete(r)
    s.commit()
    return {"ok": True}


# ------------------------------------------------------------------------------ categories
def category_dict(c: Category, counts: dict | None = None) -> dict:
    return {"id": c.id, "key": c.key, "name": c.name, "name_zh": c.name_zh, "parent_id": c.parent_id, "kind": c.kind,
            "color": c.color, "icon": c.icon, "essential": c.essential, "fixed": c.fixed, "is_archived": c.is_archived,
            "is_system": getattr(c, "is_system", False), "default_txn_type": c.default_txn_type, "sort_order": c.sort_order,
            "transaction_count": (counts or {}).get(c.id, 0)}


@router.get("/categories")
def list_categories(include_archived: bool = False, s: Session = Depends(get_session)):
    counts = dict(s.execute(select(Transaction.category_id, func.count()).where(Transaction.deleted_at.is_(None))
                            .group_by(Transaction.category_id)).all())
    q = select(Category).order_by(Category.kind, Category.parent_id.is_not(None), Category.sort_order, Category.name)
    if not include_archived:
        q = q.where(Category.is_archived.is_(False))
    return [category_dict(c, counts) for c in s.scalars(q).all()]


@router.post("/categories")
def create_category(body: dict = Body(...), s: Session = Depends(get_session)):
    import re
    name = str(body.get("name", "")).strip()
    if not name:
        raise HTTPException(400, "name required")
    parent = s.get(Category, int(body["parent_id"])) if body.get("parent_id") else None
    if body.get("parent_id") and (not parent or parent.parent_id is not None):
        raise HTTPException(400, "Choose a top-level category")
    slug = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_") or "custom"
    key = f"{parent.key}.{slug}" if parent else slug
    n = 1
    while s.scalar(select(Category.id).where(Category.key == key)):
        n += 1
        key = f"{key.rsplit('_', 1)[0] if n > 2 else key}_{n}"
    with write_lock:
        c = Category(key=key, name=name[:80], name_zh=body.get("name_zh"), parent_id=parent.id if parent else None,
                     kind=parent.kind if parent else body.get("kind", "expense"), color=body.get("color") or (parent.color if parent else "#7A8699"),
                     icon=body.get("icon") or (parent.icon if parent else "tag"), essential=body.get("essential"),
                     fixed=body.get("fixed"), sort_order=int(body.get("sort_order") or 0))
        s.add(c)
        s.flush()
        audit(s, "create", "category", c.id, {"key": key})
        s.commit()
    return category_dict(c)


@router.patch("/categories/{category_id}")
def update_category(category_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    c = s.get(Category, category_id)
    if c is None:
        raise HTTPException(404, "category not found")
    with write_lock:
        if "sort_order" in body:
            c.sort_order = int(body["sort_order"] or 0)
        for k in ("name", "name_zh", "color", "icon", "essential", "fixed", "is_archived"):
            if k in body:
                setattr(c, k, body[k])
        if "parent_id" in body and body["parent_id"] != c.parent_id:
            p = s.get(Category, int(body["parent_id"])) if body["parent_id"] else None
            if p is not None and (p.id == c.id or p.parent_id is not None or p.kind != c.kind
                                  or s.scalar(select(Category.id).where(Category.parent_id == c.id).limit(1))):
                raise HTTPException(400, "categories support two levels")
            c.parent_id = p.id if p else None
            ledger.rebuild_all(s)
        audit(s, "update", "category", c.id, {"fields": sorted(body)})
        s.commit()
    return category_dict(c)


@router.post("/categories/{category_id}/merge")
def merge_category(category_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    src, dst = s.get(Category, category_id), s.get(Category, int(body["into_category_id"]))
    if src is None or dst is None or src.id == dst.id or dst.parent_id == src.id or src.kind != dst.kind:
        raise HTTPException(400, "invalid categories")
    with write_lock:
        moved = s.query(Transaction).filter(Transaction.category_id == src.id).update({Transaction.category_id: dst.id})
        s.query(TransactionAllocation).filter(TransactionAllocation.category_id == src.id).update({TransactionAllocation.category_id: dst.id})
        s.query(Merchant).filter(Merchant.category_id == src.id).update({Merchant.category_id: dst.id})
        s.query(Category).filter(Category.parent_id == src.id).update({Category.parent_id: dst.id if dst.parent_id is None else dst.parent_id})
        src.is_archived = True
        ledger.rebuild_all(s)
        audit(s, "merge", "category", src.id, {"into": dst.id, "transactions": moved})
        s.commit()
    return {"moved_transactions": moved}


# ------------------------------------------------------------------------------ rules
def rule_dict(r: ClassificationRule) -> dict:
    return {"id": r.id, "name": r.name, "priority": r.priority, "enabled": r.enabled, "match_all": r.match_all,
            "conditions": r.conditions, "actions": r.actions, "match_count": r.match_count,
            "last_matched_at": r.last_matched_at.isoformat() if r.last_matched_at else None}


@router.get("/rules")
def list_rules(s: Session = Depends(get_session)):
    return {"rules": [rule_dict(r) for r in s.scalars(select(ClassificationRule).order_by(ClassificationRule.priority, ClassificationRule.id))],
            "fields": sorted(C.RULE_FIELDS), "operators": sorted(C.RULE_OPS)}


def _rule_payload(body: dict) -> dict:
    conds, actions = body.get("conditions") or [], body.get("actions") or {}
    try:
        C.validate_rule(conds, actions)
    except C.RuleError as exc:
        raise HTTPException(400, str(exc)) from exc
    return {"name": str(body.get("name") or "Rule")[:120], "priority": int(body.get("priority", 100)),
            "enabled": bool(body.get("enabled", True)), "match_all": bool(body.get("match_all", True)),
            "conditions": conds, "actions": actions}


@router.post("/rules/test")
def test_rule(body: dict = Body(...), s: Session = Depends(get_session)):
    data = _rule_payload(body)
    rule = ClassificationRule(id=-1, **data)
    ctx = C.Context(s)
    hits = []
    for t in s.scalars(select(Transaction).where(Transaction.deleted_at.is_(None)).order_by(Transaction.txn_date.desc()).limit(5000)):
        if C.rule_matches(rule, t, t.merchant.name if t.merchant else None, ctx):
            hits.append({"id": t.id, "date": t.txn_date.isoformat(), "description": t.description_raw,
                         "amount_minor": t.amount_minor, "locked": t.user_locked})
    return {"matches": len(hits), "sample": hits[:50], "locked_excluded": sum(1 for h in hits if h["locked"])}


@router.post("/rules")
def create_rule(body: dict = Body(...), s: Session = Depends(get_session)):
    with write_lock:
        r = ClassificationRule(**_rule_payload(body))
        s.add(r)
        s.flush()
        applied = _apply_rules(s) if body.get("apply_existing") else 0
        audit(s, "create", "rule", r.id, {"applied": applied})
        s.commit()
    return {**rule_dict(r), "applied": applied}


@router.patch("/rules/{rule_id}")
def update_rule(rule_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    r = s.get(ClassificationRule, rule_id)
    if r is None:
        raise HTTPException(404, "rule not found")
    with write_lock:
        merged = {**rule_dict(r), **body}
        for k, v in _rule_payload(merged).items():
            setattr(r, k, v)
        applied = _apply_rules(s) if body.get("apply_existing") else 0
        audit(s, "update", "rule", r.id, {})
        s.commit()
    return {**rule_dict(r), "applied": applied}


@router.delete("/rules/{rule_id}")
def delete_rule(rule_id: int, s: Session = Depends(get_session)):
    r = s.get(ClassificationRule, rule_id)
    if r is None:
        raise HTTPException(404, "rule not found")
    s.delete(r)
    audit(s, "delete", "rule", rule_id, {})
    s.commit()
    return {"ok": True}


def _apply_rules(s: Session) -> int:
    """Re-run classification on unlocked transactions (user-confirmed ones are never overwritten)."""
    ids = list(s.scalars(select(Transaction.id).where(Transaction.deleted_at.is_(None), Transaction.user_locked.is_(False))))
    return T.reclassify(s, ids)


# ------------------------------------------------------------------------------ merchants & tags
@router.get("/merchants")
def list_merchants(q: str | None = None, limit: int = 200, s: Session = Depends(get_session)):
    stmt = select(Merchant, func.count(Transaction.id), func.coalesce(func.sum(Transaction.base_amount_minor), 0)).join(
        Transaction, and_(Transaction.merchant_id == Merchant.id, Transaction.deleted_at.is_(None)), isouter=True).group_by(Merchant.id)
    if q:
        stmt = stmt.where(Merchant.name.ilike(f"%{q}%"))
    rows = s.execute(stmt.order_by(func.count(Transaction.id).desc()).limit(min(limit, 1000))).all()
    cats = {c.id: c for c in s.scalars(select(Category))}
    return [{"id": m.id, "name": m.name, "category_id": m.category_id, "category": cats[m.category_id].name if m.category_id in cats else None,
             "is_confirmed": m.is_confirmed, "source": m.mapping_source, "transactions": n, "total_minor": int(total or 0),
             "aliases": [a.pattern for a in s.scalars(select(MerchantAlias).where(MerchantAlias.merchant_id == m.id).limit(10))]}
            for m, n, total in rows]


@router.patch("/merchants/{merchant_id}")
def update_merchant(merchant_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    m = s.get(Merchant, merchant_id)
    if m is None:
        raise HTTPException(404, "merchant not found")
    with write_lock:
        if "name" in body and body["name"] and body["name"] != m.name:
            other = s.scalar(select(Merchant).where(Merchant.name == body["name"]))
            if other:
                s.query(Transaction).filter(Transaction.merchant_id == m.id).update({Transaction.merchant_id: other.id})
                s.query(MerchantAlias).filter(MerchantAlias.merchant_id == m.id).update({MerchantAlias.merchant_id: other.id})
                s.delete(m)
                m = other
            else:
                m.name = str(body["name"])[:160]
        if "category_id" in body:
            m.category_id = body["category_id"]
            m.is_confirmed, m.mapping_source = True, "user"
            if body.get("apply_existing"):
                T.reclassify(s, list(s.scalars(select(Transaction.id).where(Transaction.merchant_id == m.id,
                                                                             Transaction.user_locked.is_(False)))))
        audit(s, "update", "merchant", m.id, {"fields": sorted(body)})
        s.commit()
    return {"ok": True, "id": m.id}


@router.get("/tags")
def list_tags(s: Session = Depends(get_session)):
    rows = s.execute(select(Tag, func.count(TransactionTag.transaction_id)).join(TransactionTag, TransactionTag.tag_id == Tag.id, isouter=True)
                     .group_by(Tag.id).order_by(Tag.name)).all()
    return [{"id": t.id, "name": t.name, "color": t.color, "transactions": n} for t, n in rows]


@router.post("/tags")
def create_tag(body: dict = Body(...), s: Session = Depends(get_session)):
    name = str(body.get("name", "")).strip()[:60]
    if not name:
        raise HTTPException(400, "name required")
    t = s.scalar(select(Tag).where(Tag.name == name)) or Tag(name=name, color=body.get("color"))
    s.add(t)
    s.commit()
    return {"id": t.id, "name": t.name, "color": t.color}


@router.delete("/tags/{tag_id}")
def delete_tag(tag_id: int, s: Session = Depends(get_session)):
    t = s.get(Tag, tag_id)
    if t:
        s.query(TransactionTag).filter(TransactionTag.tag_id == tag_id).delete()
        s.delete(t)
        s.commit()
    return {"ok": True}


# ------------------------------------------------------------------------------ transactions
SORTS = {"date": Transaction.txn_date, "amount": Transaction.base_amount_minor, "description": Transaction.description_raw,
         "created": Transaction.created_at, "confidence": Transaction.classification_confidence}


def _txn_query(s: Session, p: dict):
    q = select(Transaction)
    conds = []
    if not p.get("include_deleted"):
        conds.append(Transaction.deleted_at.is_(None))
    if p.get("start"):
        conds.append(Transaction.txn_date >= date.fromisoformat(p["start"]))
    if p.get("end"):
        conds.append(Transaction.txn_date <= date.fromisoformat(p["end"]))
    if p.get("account_ids"):
        conds.append(Transaction.account_id.in_(p["account_ids"]))
    if p.get("category_ids"):
        sub = select(Category.id).where(or_(Category.id.in_(p["category_ids"]), Category.parent_id.in_(p["category_ids"])))
        from app.services.analytics import transaction_category_filter
        conds.append(transaction_category_filter(sub))
    if p.get("uncategorised"):
        conds.append(Transaction.category_id.is_(None))
    if p.get("merchant_id"):
        conds.append(Transaction.merchant_id == int(p["merchant_id"]))
    if p.get("txn_types"):
        conds.append(Transaction.txn_type.in_(p["txn_types"]))
    if p.get("review"):
        conds.append(Transaction.review_status == p["review"])
    if p.get("direction") == "in":
        conds.append(Transaction.amount_minor > 0)
    elif p.get("direction") == "out":
        conds.append(Transaction.amount_minor < 0)
    if p.get("min_amount") not in (None, ""):
        conds.append(func.abs(Transaction.base_amount_minor) >= to_minor(Decimal(str(p["min_amount"])), "SGD"))
    if p.get("max_amount") not in (None, ""):
        conds.append(func.abs(Transaction.base_amount_minor) <= to_minor(Decimal(str(p["max_amount"])), "SGD"))
    if p.get("tag_id"):
        conds.append(Transaction.id.in_(select(TransactionTag.transaction_id).where(TransactionTag.tag_id == int(p["tag_id"]))))
    if p.get("source"):
        conds.append(Transaction.source_kind == p["source"])
    if p.get("statement_id"):
        from app.models import ExtractedRecord
        conds.append(Transaction.id.in_(select(ExtractedRecord.transaction_id).where(ExtractedRecord.statement_id == int(p["statement_id"]))))
    if p.get("ids"):
        conds.append(Transaction.id.in_(p["ids"]))
    if p.get("flag") == "exceptional":
        conds.append(Transaction.is_exceptional.is_(True))
    elif p.get("flag") == "excluded":
        conds.append(Transaction.is_excluded.is_(True))
    elif p.get("flag") == "reimbursable":
        conds.append(Transaction.is_reimbursable.is_(True))
    elif p.get("flag") == "foreign":
        conds.append(Transaction.original_currency.is_not(None))
    elif p.get("flag") == "split":
        conds.append(Transaction.id.in_(select(TransactionAllocation.transaction_id)))
    elif p.get("flag") == "counted":  # the rows 结余 adds up, so a line of the overview opens exactly its rows
        from app.services.analytics import counted_in_flow
        conds.extend(counted_in_flow())
    if p.get("q"):
        term = str(p["q"]).strip()[:100]
        # Treat user-entered percent and underscore as text. SQLite LIKE is case-insensitive for ASCII.
        conds.append(or_(Transaction.description_raw.contains(term, autoescape=True),
                         Transaction.notes.contains(term, autoescape=True),
                         Transaction.merchant_id.in_(select(Merchant.id).where(Merchant.name.contains(term, autoescape=True)))))
    return q.where(*conds), conds


def _list_params(start, end, account_ids, category_ids, merchant_id, txn_types, review, direction, min_amount, max_amount,
                 tag_id, source, statement_id, q, flag, include_deleted, uncategorised, ids=None) -> dict:
    split = lambda v: [x for x in (v or "").split(",") if x]  # noqa: E731
    return {"start": start, "end": end, "account_ids": [int(x) for x in split(account_ids)],
            "category_ids": [int(x) for x in split(category_ids)], "merchant_id": merchant_id, "txn_types": split(txn_types),
            "review": review, "direction": direction, "min_amount": min_amount, "max_amount": max_amount, "tag_id": tag_id,
            "source": source, "statement_id": statement_id, "q": q, "flag": flag, "include_deleted": include_deleted,
            "uncategorised": uncategorised, "ids": [int(x) for x in split(ids)]}


def txn_row(t: Transaction, cats: dict, tags: dict, rels: dict, splits: set, s: Session) -> dict:
    c = cats.get(t.category_id)
    parent = cats.get(c.parent_id) if c and c.parent_id else None
    a = t.account
    return {"id": t.id, "date": t.txn_date.isoformat(), "posting_date": t.posting_date.isoformat() if t.posting_date else None,
            "description": t.description_raw, "merchant": t.merchant.name if t.merchant else None, "merchant_id": t.merchant_id,
            "amount_minor": t.amount_minor, "currency": t.currency, "base_amount_minor": t.base_amount_minor,
            "original_amount_minor": t.original_amount_minor, "original_currency": t.original_currency, "fx_rate": t.fx_rate,
            "account_id": t.account_id, "account": a.name if a else None, "account_type": a.account_type if a else None,
            "account_number": f"••{a.number_last4}" if a and a.number_last4 else None,
            "category_id": t.category_id, "category": c.name if c else None, "category_zh": c.name_zh if c else None,
            "category_color": (c.color if c else None) or (parent.color if parent else None), "category_icon": c.icon if c else None,
            "parent_category": parent.name if parent else None, "txn_type": t.txn_type,
            "txn_type_label": A.TXN_TYPES.get(t.txn_type, {}).get("label", t.txn_type), "purpose": t.purpose,
            "review_status": t.review_status, "confidence": t.classification_confidence, "method": t.classification_method,
            "explanation": t.classification_explanation, "is_excluded": t.is_excluded, "is_exceptional": t.is_exceptional,
            "is_reimbursable": t.is_reimbursable, "is_overseas": t.is_overseas, "user_locked": t.user_locked,
            "source_kind": t.source_kind, "notes": t.notes, "tags": tags.get(t.id, []), "relationships": rels.get(t.id, []),
            "has_split": t.id in splits, "deleted": t.deleted_at is not None, "has_time": t.has_time, "txn_time": t.txn_time}


@router.get("/transactions")
def list_transactions(start: str | None = None, end: str | None = None, account_ids: str | None = None,
                      category_ids: str | None = None, merchant_id: int | None = None, txn_types: str | None = None,
                      review: str | None = None, direction: str | None = None, min_amount: str | None = None,
                      max_amount: str | None = None, tag_id: int | None = None, source: str | None = None,
                      statement_id: int | None = None, q: str | None = None, flag: str | None = None,
                      include_deleted: bool = False, uncategorised: bool = False, ids: str | None = None,
                      sort: str = "date", order: str = "desc", page: int = 1, page_size: int = Query(50, le=500),
                      s: Session = Depends(get_session)):
    p = _list_params(start, end, account_ids, category_ids, merchant_id, txn_types, review, direction, min_amount, max_amount,
                     tag_id, source, statement_id, q, flag, include_deleted, uncategorised, ids)
    query, conds = _txn_query(s, p)
    col = SORTS.get(sort, Transaction.txn_date)
    order_by = (col.desc(), Transaction.id.desc()) if order == "desc" else (col.asc(), Transaction.id.asc())
    offset = (max(page, 1) - 1) * page_size
    aggregates = (func.count(), func.sum(func.max(Transaction.base_amount_minor, 0)),
                  func.sum(func.min(Transaction.base_amount_minor, 0)))
    # Search requires a substring scan. Window totals share that scan and only page IDs are materialised in Python.
    if q:
        hits = s.execute(select(Transaction.id, *(a.over() for a in aggregates))
                         .where(*conds).order_by(*order_by).offset(offset).limit(page_size)).all()
        if hits:
            _, total, inflow, outflow = hits[0]
            rows = s.scalars(select(Transaction).where(Transaction.id.in_([hit[0] for hit in hits]))
                             .order_by(*order_by)).all()
        else:
            rows = []
            total, inflow, outflow = s.execute(select(*aggregates).select_from(Transaction).where(*conds)).one() if offset else (0, 0, 0)
    else:
        total, inflow, outflow = s.execute(select(*aggregates).select_from(Transaction).where(*conds)).one()
        rows = s.scalars(query.order_by(*order_by).offset(offset).limit(page_size)).all()
    inflow, outflow = inflow or 0, outflow or 0
    return {"rows": _rows(s, rows), "total": total, "page": page, "page_size": page_size,
            "inflow_minor": int(inflow or 0), "outflow_minor": int(outflow or 0)}


def _rows(s: Session, rows: list[Transaction]) -> list[dict]:
    ids = [t.id for t in rows] or [-1]
    cats = {c.id: c for c in s.scalars(select(Category))}
    tags: dict[int, list] = {}
    for tid, tag_id, name, color in s.execute(select(TransactionTag.transaction_id, Tag.id, Tag.name, Tag.color)
                                              .join(Tag, Tag.id == TransactionTag.tag_id).where(TransactionTag.transaction_id.in_(ids))):
        tags.setdefault(tid, []).append({"id": tag_id, "name": name, "color": color})
    rels: dict[int, list] = {}
    for r in s.scalars(select(TransactionRelationship).where(or_(TransactionRelationship.from_txn_id.in_(ids),
                                                                 TransactionRelationship.to_txn_id.in_(ids)),
                                                             TransactionRelationship.status != "rejected")):
        for tid, other in ((r.from_txn_id, r.to_txn_id), (r.to_txn_id, r.from_txn_id)):
            rels.setdefault(tid, []).append({"id": r.id, "kind": r.kind, "status": r.status, "other_id": other})
    splits = set(s.scalars(select(TransactionAllocation.transaction_id).where(TransactionAllocation.transaction_id.in_(ids))))
    return [txn_row(t, cats, tags, rels, splits, s) for t in rows]


@router.get("/transactions/export.csv")
def export_transactions(start: str | None = None, end: str | None = None, account_ids: str | None = None,
                        category_ids: str | None = None, q: str | None = None, txn_types: str | None = None,
                        merchant_id: int | None = None, direction: str | None = None, min_amount: str | None = None,
                        max_amount: str | None = None, tag_id: int | None = None, source: str | None = None,
                        statement_id: int | None = None, flag: str | None = None, include_deleted: bool = False,
                        uncategorised: bool = False, ids: str | None = None,
                        review: str | None = None, s: Session = Depends(get_session)):
    from app.services.reports import safe_cell
    p = _list_params(start, end, account_ids, category_ids, merchant_id, txn_types, review, direction, min_amount,
                     max_amount, tag_id, source, statement_id, q, flag, include_deleted, uncategorised, ids)
    query, _ = _txn_query(s, p)
    # Bound the number of IDs used in tag, relationship and allocation queries.
    from sqlalchemy.orm import joinedload
    query = query.options(joinedload(Transaction.account), joinedload(Transaction.merchant))
    stream = s.scalars(query.order_by(Transaction.txn_date, Transaction.id).execution_options(yield_per=500))
    rows = (row for batch in stream.partitions() for row in _rows(s, batch))
    sio = io.StringIO()
    w = csv.writer(sio)
    w.writerow(["date", "account", "description", "merchant", "category", "type", "purpose", "amount", "currency",
                "amount_sgd", "original_amount", "original_currency", "review_status", "tags", "notes"])
    for r in rows:
        w.writerow([r["date"], safe_cell(r["account"]), safe_cell(r["description"]), safe_cell(r["merchant"]), safe_cell(r["category"]),
                    r["txn_type"], r["purpose"], from_minor(r["amount_minor"], r["currency"]), r["currency"],
                    from_minor(r["base_amount_minor"], "SGD") if r["base_amount_minor"] is not None else "",
                    from_minor(r["original_amount_minor"], r["original_currency"]) if r["original_amount_minor"] else "",
                    r["original_currency"] or "", r["review_status"], safe_cell(";".join(t["name"] for t in r["tags"])),
                    safe_cell(r["notes"] or "")])
    return Response(("﻿" + sio.getvalue()).encode("utf-8"), media_type="text/csv",
                    headers={"Content-Disposition": f'attachment; filename="transactions-{date.today().isoformat()}.csv"'})


@router.get("/transactions/{txn_id}")
def get_transaction(txn_id: int, s: Session = Depends(get_session)):
    try:
        d = T.detail(s, txn_id)
    except T.ValidationError as exc:
        raise HTTPException(404, str(exc)) from exc
    t = s.get(Transaction, txn_id)
    d["row"] = _rows(s, [t])[0]
    return d


@router.post("/transactions")
def create_transaction(body: dict = Body(...), s: Session = Depends(get_session)):
    try:
        t = T.create_manual(s, body)
        s.commit()
    except (T.ValidationError, KeyError, ValueError) as exc:
        s.rollback()
        _err(exc)
    return _rows(s, [t])[0]


@router.post("/transactions/{txn_id}/preview")
def preview_correction(txn_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    return T.preview_correction(s, txn_id, body.get("changes", {}), body.get("scope", "single"))


@router.patch("/transactions/{txn_id}")
def correct_transaction(txn_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    try:
        res = T.correct(s, txn_id, body.get("changes", {}), body.get("scope", "single"))
        s.commit()
    except T.ValidationError as exc:
        s.rollback()
        _err(exc)
    return {**res, "row": _rows(s, [s.get(Transaction, txn_id)])[0]}


@router.put("/transactions/{txn_id}/split")
def split_transaction(txn_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    try:
        rows = T.set_allocations(s, txn_id, body.get("allocations", []))
        s.commit()
    except T.ValidationError as exc:
        s.rollback()
        _err(exc)
    return {"allocations": len(rows)}


@router.post("/transactions/bulk")
def bulk(body: dict = Body(...), s: Session = Depends(get_session)):
    ids = [int(x) for x in body.get("ids", [])][:5000]
    action = body.get("action", "update")
    try:
        if action == "delete":
            res = {"deleted": T.soft_delete(s, ids)}
        elif action == "restore":
            res = {"restored": T.restore(s, ids)}
        elif action == "reclassify":
            res = {"reclassified": T.reclassify(s, ids)}
        else:
            res = T.bulk_update(s, ids, body.get("changes", {}))
        s.commit()
    except T.ValidationError as exc:
        s.rollback()
        _err(exc)
    return res


@router.post("/relationships")
def link(body: dict = Body(...), s: Session = Depends(get_session)):
    kind = body.get("kind", "transfer")
    try:
        with write_lock:
            if kind in ("refund", "reimbursement"):
                rel = relationships.link_refund(s, int(body["from_id"]), int(body["to_id"]), kind=kind)
            else:
                rel = relationships.manual_link(s, int(body["from_id"]), int(body["to_id"]), kind=kind)
            s.commit()
    except ValueError as exc:
        s.rollback()
        _err(exc)
    return {"id": rel.id, "kind": rel.kind, "status": rel.status}


@router.delete("/relationships/{rel_id}")
def unlink(rel_id: int, s: Session = Depends(get_session)):
    with write_lock:
        try:
            relationships.unlink(s, rel_id, reject=True)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        s.commit()
    return {"ok": True}


@router.get("/transactions/{txn_id}/link-candidates")
def link_candidates(txn_id: int, s: Session = Depends(get_session)):
    t = s.get(Transaction, txn_id)
    if t is None:
        raise HTTPException(404, "not found")
    from datetime import timedelta
    lo, hi = t.txn_date - timedelta(days=180 if t.amount_minor > 0 else 7), t.txn_date + timedelta(days=7)
    q = select(Transaction).where(Transaction.deleted_at.is_(None), Transaction.id != t.id, Transaction.txn_date.between(lo, hi),
                                  (Transaction.amount_minor < 0) if t.amount_minor > 0 else (Transaction.amount_minor > 0))
    rows = s.scalars(q.order_by(func.abs(func.abs(Transaction.amount_minor) - abs(t.amount_minor)), Transaction.txn_date.desc()).limit(25)).all()
    return _rows(s, rows)


# ------------------------------------------------------------------------------ review center
@router.get("/review")
def review_list(status: str = "open", kind: str | None = None, group: str | None = None, limit: int = 200, offset: int = 0,
                statement_id: int | None = None, min_priority: int = 0, s: Session = Depends(get_session)):
    out = R.list_items(s, status, kind, group, min(limit, 500), offset, statement_id, min_priority)
    s.commit()
    return out


def _review_action(fn, *args, s: Session):
    try:
        res = fn(s, *args)
        s.commit()
        return res
    except (R.ReviewError, T.ValidationError, ValueError) as exc:
        s.rollback()
        _err(exc)


@router.post("/review/{item_id}/accept")
def review_accept(item_id: int, s: Session = Depends(get_session)):
    return _review_action(R.accept, item_id, s=s)


@router.post("/review/{item_id}/edit")
def review_edit(item_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    return _review_action(R.edit, item_id, body.get("changes", {}), body.get("scope", "single"), s=s)


@router.post("/review/{item_id}/reject")
def review_reject(item_id: int, s: Session = Depends(get_session)):
    return _review_action(R.reject, item_id, s=s)


@router.post("/review/{item_id}/snooze")
def review_snooze(item_id: int, body: dict = Body(default={}), s: Session = Depends(get_session)):
    return _review_action(R.snooze, item_id, int(body.get("days", 7)), s=s)


@router.post("/review/{item_id}/undo")
def review_undo(item_id: int, s: Session = Depends(get_session)):
    return _review_action(R.undo, item_id, s=s)


@router.post("/review/batch")
def review_batch(body: dict = Body(...), s: Session = Depends(get_session)):
    res = R.batch(s, [int(x) for x in body.get("ids", [])], body.get("action", "accept"), body.get("changes"), body.get("scope", "single"))
    s.commit()
    return res


@router.get("/review/count")
def review_count(s: Session = Depends(get_session)):
    return {"open": s.scalar(select(func.count()).select_from(ReviewItem).where(ReviewItem.status == "open")) or 0}


# ------------------------------------------------------------------------------ saved filters & audit
@router.get("/saved-filters")
def saved_filters(page: str = "transactions", s: Session = Depends(get_session)):
    return [{"id": f.id, "name": f.name, "filters": f.filters} for f in s.scalars(select(SavedFilter).where(SavedFilter.page == page))]


@router.post("/saved-filters")
def save_filter(body: dict = Body(...), s: Session = Depends(get_session)):
    f = SavedFilter(name=str(body.get("name", "Filter"))[:120], page=body.get("page", "transactions"), filters=body.get("filters", {}))
    s.add(f)
    s.commit()
    return {"id": f.id}


@router.delete("/saved-filters/{fid}")
def delete_filter(fid: int, s: Session = Depends(get_session)):
    f = s.get(SavedFilter, fid)
    if f:
        s.delete(f)
        s.commit()
    return {"ok": True}


@router.get("/audit")
def audit_log(limit: int = 200, entity: str | None = None, entity_id: int | None = None, s: Session = Depends(get_session)):
    q = select(AuditLog)
    if entity:
        q = q.where(AuditLog.entity == entity)
    if entity_id:
        q = q.where(AuditLog.entity_id == entity_id)
    return [{"id": a.id, "ts": a.ts.isoformat(), "actor": a.actor, "action": a.action, "entity": a.entity, "entity_id": a.entity_id,
             "details": a.details} for a in s.scalars(q.order_by(AuditLog.id.desc()).limit(min(limit, 1000)))]
