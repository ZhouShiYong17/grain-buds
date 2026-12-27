"""Transaction classification with an explicit priority order:

1. explicit transaction-level user override (user_locked) — never touched
2. confirmed financial relationships (transfer / card repayment matches)
3. user-defined rules (ordered)
4. confirmed merchant mappings
5. historical classification patterns (user-accepted history)
6. deterministic heuristics (Singapore knowledge base)
7. AI-assisted classification (separate batched step, see app.ai.tasks)
8. uncategorised -> Review Center
"""
from __future__ import annotations

import re
from collections import Counter
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app import accounting as A
from app.models import (
    Account, Category, ClassificationHistory, ClassificationRule, Merchant, Tag, Transaction, TransactionRelationship,
    TransactionTag, UserCorrection, utcnow,
)
from app.money import from_minor
from app.services.merchant_kb import TYPE_RULES
from app.services.merchants import description_key, resolve_merchant
from app.services.settings import get_section

RULE_FIELDS = {"description", "merchant", "account_id", "direction", "currency", "amount", "txn_type", "date"}
RULE_OPS = {"contains", "not_contains", "starts_with", "equals", "regex", "in", "between", "gt", "lt", "gte", "lte"}
_NESTED_QUANT = re.compile(r"\([^)]*[+*][^)]*\)\s*[+*{]")


class RuleError(ValueError):
    pass


def compile_safe_regex(pattern: str) -> re.Pattern:
    if len(pattern) > 200:
        raise RuleError("regular expression too long (max 200 characters)")
    if _NESTED_QUANT.search(pattern):
        raise RuleError("nested quantifiers are not allowed (risk of catastrophic backtracking)")
    try:
        return re.compile(pattern, re.IGNORECASE)
    except re.error as exc:
        raise RuleError(f"invalid regular expression: {exc}") from exc


def validate_rule(conditions: list, actions: dict) -> None:
    if not conditions:
        raise RuleError("a rule needs at least one condition")
    for c in conditions:
        if c.get("field") not in RULE_FIELDS or c.get("op") not in RULE_OPS:
            raise RuleError(f"unsupported condition {c}")
        if c["op"] == "regex":
            compile_safe_regex(str(c.get("value", "")))
    if not any(actions.get(k) not in (None, "", []) for k in
               ("category_id", "txn_type", "purpose", "merchant_name", "tag_ids", "mark_exceptional",
                "mark_reimbursable", "exclude")):
        raise RuleError("a rule needs at least one action")
    if actions.get("txn_type") and actions["txn_type"] not in A.TXN_TYPES:
        raise RuleError("unknown transaction type")


@dataclass
class Classification:
    txn_type: str = A.UNCLASSIFIED
    category_id: int | None = None
    purpose: str | None = None
    merchant_id: int | None = None
    method: str = "none"
    confidence: float = 0.0
    explanation: str = "No classification evidence"
    rule_id: int | None = None
    tag_ids: list[int] = field(default_factory=list)
    flags: dict = field(default_factory=dict)
    needs_review: bool = False
    review_reason: str | None = None

    def __post_init__(self):
        if self.txn_type in A.INCOME_TYPES:
            self.purpose = None


class Context:
    def __init__(self, s: Session):
        self.s = s
        self.cat_by_key = {c.key: c for c in s.scalars(select(Category)).all()}
        self.cat_by_id = {c.id: c for c in self.cat_by_key.values()}
        self.rules = s.scalars(select(ClassificationRule).where(ClassificationRule.enabled.is_(True))
                               .order_by(ClassificationRule.priority, ClassificationRule.id)).all()
        self.compiled: dict[int, list] = {}
        self.accounts = {a.id: a for a in s.scalars(select(Account)).all()}
        cs = get_section(s, "classification")
        self.review_threshold = float(cs.get("review_threshold", 0.6))
        self.history_min = int(cs.get("history_min_occurrences", 2))
        self._history_cache: dict[int, tuple | None] = {}

    def cat_id(self, key: str | None) -> int | None:
        if not key:
            return None
        c = self.cat_by_key.get(key)
        return c.id if c else None

    def default_type_for_category(self, cat_id: int | None) -> str | None:
        c = self.cat_by_id.get(cat_id) if cat_id else None
        if c is None:
            return None
        if c.default_txn_type:
            return c.default_txn_type
        if c.parent_id:
            p = self.cat_by_id.get(c.parent_id)
            return p.default_txn_type if p else None
        return None


def _direction(t: Transaction) -> str:
    return "out" if t.amount_minor < 0 else "in"


def _cond_matches(cond: dict, t: Transaction, merchant_name: str | None, ctx: Context, rule_id: int) -> bool:
    f, op, v = cond["field"], cond["op"], cond.get("value")
    if f == "description":
        target = (t.description_raw or "")[:500]
    elif f == "merchant":
        target = merchant_name or ""
    elif f == "direction":
        target = _direction(t)
    elif f == "currency":
        target = t.original_currency or t.currency
    elif f == "txn_type":
        target = t.txn_type
    elif f == "account_id":
        if op == "in":
            return t.account_id in [int(x) for x in (v or [])]
        return str(t.account_id) == str(v)
    elif f == "amount":
        amt = abs(from_minor(t.amount_minor, t.currency))
        try:
            if op == "between":
                lo, hi = (Decimal(str(x)) for x in v)
                return lo <= amt <= hi
            val = Decimal(str(v))
        except Exception:
            return False
        return {"gt": amt > val, "lt": amt < val, "gte": amt >= val, "lte": amt <= val, "equals": amt == val}.get(op, False)
    elif f == "date":
        try:
            if op == "between":
                lo, hi = (date.fromisoformat(x) for x in v)
                return lo <= t.txn_date <= hi
        except Exception:
            return False
        return False
    else:
        return False
    tl, vl = str(target).lower(), str(v or "").lower()
    if op == "contains":
        return vl in tl
    if op == "not_contains":
        return vl not in tl
    if op == "starts_with":
        return tl.startswith(vl)
    if op == "equals":
        return tl == vl
    if op == "in":
        return tl in [str(x).lower() for x in (v or [])]
    if op == "regex":
        key = (rule_id, v)
        rx = ctx.compiled.get(key)
        if rx is None:
            try:
                rx = compile_safe_regex(str(v))
            except RuleError:
                return False
            ctx.compiled[key] = rx
        return bool(rx.search(str(target)))
    return False


def rule_matches(rule: ClassificationRule, t: Transaction, merchant_name: str | None, ctx: Context) -> bool:
    results = (_cond_matches(c, t, merchant_name, ctx, rule.id) for c in rule.conditions or [])
    return all(results) if rule.match_all else any(results)


def _history(ctx: Context, merchant_id: int | None) -> tuple | None:
    if merchant_id is None:
        return None
    if merchant_id in ctx._history_cache:
        return ctx._history_cache[merchant_id]
    s = ctx.s
    single_scope = select(UserCorrection.transaction_id).where(UserCorrection.scope == "single",
                                                               UserCorrection.transaction_id.is_not(None))
    rows = s.execute(select(Transaction.category_id, Transaction.txn_type, Transaction.purpose).where(
        Transaction.merchant_id == merchant_id, Transaction.deleted_at.is_(None),
        Transaction.category_id.is_not(None),
        (Transaction.review_status == "reviewed") | (Transaction.user_locked.is_(True)),
        Transaction.id.not_in(single_scope))).all()
    result = None
    if len(rows) >= ctx.history_min:
        (top, n), = Counter((r[0], r[1], r[2]) for r in rows).most_common(1)
        agreement = n / len(rows)
        if agreement >= 0.8:
            result = (top, n, len(rows), agreement)
    ctx._history_cache[merchant_id] = result
    return result


def classify(s: Session, t: Transaction, ctx: Context) -> Classification:
    """Pure decision (does not modify t). Steps 1–6 + fallback."""
    direction = _direction(t)
    account = ctx.accounts.get(t.account_id)
    acc_type = account.account_type if account else None
    merchant, kb, mmethod = resolve_merchant(s, t.description_raw, direction)
    merchant_id = merchant.id

    # 2. relationships
    rel = s.scalar(select(TransactionRelationship).where(
        ((TransactionRelationship.from_txn_id == t.id) | (TransactionRelationship.to_txn_id == t.id)),
        TransactionRelationship.kind.in_(("transfer", "cc_payment", "cash_mirror")),
        TransactionRelationship.status == "confirmed"))
    if rel is not None:
        ttype = A.CC_PAYMENT if rel.kind == "cc_payment" else (A.CASH_WITHDRAWAL if rel.kind == "cash_mirror" and direction == "out" else A.TRANSFER_INTERNAL)
        key = {"cc_payment": "transfers.card_repayment"}.get(rel.kind, "transfers.internal_transfer")
        if rel.kind == "cash_mirror" and direction == "out":
            key = "transfers.cash_withdrawal"
        return Classification(ttype, ctx.cat_id(key), None, merchant_id, "relationship", 0.99,
                              f"Linked {rel.kind.replace('_', ' ')} (relationship #{rel.id})")

    # 3. user rules
    for rule in ctx.rules:
        if rule_matches(rule, t, merchant.name, ctx):
            a = rule.actions or {}
            cat_id = a.get("category_id")
            ttype = a.get("txn_type") or ctx.default_type_for_category(cat_id) or (A.EXPENSE if direction == "out" else A.INCOME_OTHER)
            c = Classification(ttype, cat_id, a.get("purpose"), merchant_id, "rule", 0.97,
                               f"Matched rule “{rule.name}”", rule_id=rule.id, tag_ids=list(a.get("tag_ids") or []),
                               flags={k: a[k] for k in ("mark_exceptional", "mark_reimbursable", "exclude") if a.get(k)})
            if a.get("merchant_name"):
                from app.services.merchants import get_or_create_merchant
                c.merchant_id = get_or_create_merchant(s, a["merchant_name"], source="user").id
            return c

    if direction == "in" and re.search(r"(?i)^Advice FAST Payment / Receipt SALARY \d+OCBCSGSG", t.description_raw):
        return Classification(A.TRANSFER_EXTERNAL, ctx.cat_id("transfers.personal_transfer"), "unknown",
                              merchant_id, "heuristic", 0.8, "Verify OCBC bank transfer before counting salary",
                              needs_review=True, review_reason="unclear_purpose")
    # Named payment endpoints are more specific than learned generic FAST aliases.
    if direction == "out":
        raw = " ".join((t.description_raw or "").upper().split())
        for pattern, key, purpose, label in (
            (r"\b(?:PAYNOW|FUND TRANSFER).*\bTO (?:CENTRAL PROVIDEN(?:T FUND(?: BOARD)?)?|CPF BOARD)\b",
             "transfers.personal_transfer", "cpf_contribution", "CPF contribution"),
            (r"\bTOP[- ]?UP TO (?:DBS )?PAYLAH\b", "transfers.internal_transfer", "wallet_funding", "PayLah wallet funding"),
            (r"\bTO COFFEEBOT\b", "food.coffee", "merchant_payment", "CoffeeBot"),
            (r"^FAST TRANSFER OTHR SINGAPORE POOLS?\b", "entertainment.gaming", "merchant_payment", "Singapore Pools"),
        ):
            if re.search(pattern, raw):
                from app.services.merchants import get_or_create_merchant
                endpoint = get_or_create_merchant(s, label, source="builtin")
                kind = A.EXPENSE if purpose == "merchant_payment" else A.TRANSFER_EXTERNAL
                return Classification(kind, ctx.cat_id(key), purpose, endpoint.id, "heuristic", 0.98, label)

    if t.purpose == "pass_through" and t.classification_method == "forwarding":
        return Classification(A.TRANSFER_EXTERNAL, t.category_id, t.purpose, merchant_id,
                              "forwarding", 0.95, t.classification_explanation)
    # 4. confirmed merchant mapping
    if merchant.is_confirmed and (merchant.category_id or merchant.default_txn_type):
        ttype = merchant.default_txn_type or ctx.default_type_for_category(merchant.category_id) or A.EXPENSE
        if direction == "in" and ttype in A.EXPENSE_TYPES:
            ttype = A.REFUND  # inflow from a spending merchant
        return Classification(ttype, merchant.category_id, None, merchant_id, "merchant", 0.93,
                              f"Confirmed mapping for merchant {merchant.name}")

    # 5. history
    h = _history(ctx, merchant_id)
    if h is not None and h[0][2] != "pass_through":
        (cat_id, ttype, purpose), n, total, agreement = h
        if not (direction == "in" and ttype in A.EXPENSE_TYPES):
            return Classification(ttype, cat_id, purpose, merchant_id, "history", round(0.75 + 0.2 * agreement, 2),
                                  f"{n} of {total} previously confirmed {merchant.name} transactions used this category")

    # 6. heuristics: transaction-type rules first, then merchant knowledge
    for rx, ttype, cat_key, purpose, conf, d, acc_types in TYPE_RULES:
        if d and d != direction:
            continue
        if acc_types and acc_type not in acc_types:
            continue
        if rx.search(t.description_raw or ""):
            if ttype == A.TRANSFER_EXTERNAL and kb is not None and kb.confidence >= 0.8:
                break  # e.g. "PAYNOW-QR FOODPANDA" -> merchant knowledge is more specific
            cat_id = ctx.cat_id(cat_key)
            if ttype == A.REFUND:
                cat_id = ctx.cat_id(kb.category_key) if kb else None
            c = Classification(ttype, cat_id, purpose, merchant_id, "heuristic", conf,
                               f"Description pattern indicates {A.TXN_TYPES[ttype]['label'].lower()}")
            if ttype == A.TRANSFER_EXTERNAL:
                c.needs_review, c.review_reason = True, "unclear_purpose"
                c.explanation = "Personal transfer (PayNow/FAST/GIRO) — purpose cannot be inferred from the description"
            return c
    if kb is not None and kb.category_key:
        cat_id = ctx.cat_id(kb.category_key)
        ttype = A.EXPENSE if direction == "out" else A.REFUND
        return Classification(ttype, cat_id, None, merchant_id, "heuristic", kb.confidence,
                              f"Recognised merchant {kb.name}")
    # credit-card inflow that is not a payment -> likely refund/reversal
    if acc_type == "credit_card" and direction == "in":
        return Classification(A.REFUND, None, None, merchant_id, "heuristic", 0.55,
                              "Credit on a card account that is not a repayment — likely refund", needs_review=True,
                              review_reason="unmatched_refund")
    return Classification(A.UNCLASSIFIED if direction == "in" else A.EXPENSE,
                          None, None, merchant_id, "none", 0.0,
                          "Unknown merchant — no rule, mapping, history or pattern matched",
                          needs_review=True, review_reason="unknown_merchant" if direction == "out" else "uncategorised")


def snapshot(t: Transaction) -> dict:
    return {"txn_type": t.txn_type, "category_id": t.category_id, "purpose": t.purpose, "merchant_id": t.merchant_id,
            "method": t.classification_method}


def apply(s: Session, t: Transaction, c: Classification, ctx: Context, actor: str = "system",
          parse_confidence: float = 1.0) -> bool:
    """Apply a classification unless the transaction is user-locked. Returns True if applied."""
    if t.user_locked:
        return False
    old = snapshot(t)
    t.txn_type = c.txn_type
    t.category_id = c.category_id
    if c.txn_type == A.TRANSFER_EXTERNAL and c.purpose in (None, "unknown"):
        c.needs_review, c.review_reason = True, "unclear_purpose"
    t.purpose = c.purpose
    t.merchant_id = c.merchant_id
    t.classification_method = c.method
    t.classification_rule_id = c.rule_id
    conf = round(min(c.confidence, parse_confidence if parse_confidence < 1 else c.confidence), 3)
    t.classification_confidence = conf
    t.classification_explanation = c.explanation
    if c.flags.get("mark_exceptional"):
        t.is_exceptional = True
    if c.flags.get("mark_reimbursable"):
        t.is_reimbursable = True
    if c.flags.get("exclude"):
        t.is_excluded, t.exclusion_reason = True, "Excluded by rule"
    for tag_id in c.tag_ids:
        if s.get(Tag, tag_id) and not s.get(TransactionTag, (t.id, tag_id)):
            s.add(TransactionTag(transaction_id=t.id, tag_id=tag_id))
    needs = c.needs_review or conf < ctx.review_threshold or (c.txn_type == A.EXPENSE and c.category_id is None)
    if t.review_status != "reviewed" or needs:
        t.review_status = "needs_review" if needs else ("reviewed" if t.review_status == "reviewed" else "ok")
    if c.rule_id:
        rule = s.get(ClassificationRule, c.rule_id)
        if rule:
            rule.match_count = (rule.match_count or 0) + 1
            rule.last_matched_at = utcnow()
    new = snapshot(t)
    if new != old:
        s.add(ClassificationHistory(transaction_id=t.id, actor=actor if c.method != "rule" else f"rule:{c.rule_id}",
                                    method=c.method, old=old, new=new))
    return True


def review_reason_for(c: Classification, conf: float, ctx: Context) -> str | None:
    if c.review_reason:
        return c.review_reason
    if c.txn_type == A.EXPENSE and c.category_id is None:
        return "uncategorised"
    if conf < ctx.review_threshold:
        return "low_confidence"
    return None


def merchant_spend_summary(s: Session, merchant_id: int) -> dict:
    n, total = s.execute(select(func.count(), func.coalesce(func.sum(Transaction.amount_minor), 0)).where(
        Transaction.merchant_id == merchant_id, Transaction.deleted_at.is_(None))).one()
    return {"count": n, "total_minor": total}


def description_key_for(t: Transaction) -> str:
    return description_key(t.description_raw)
