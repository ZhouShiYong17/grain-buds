"""Import finalisation: account resolution, 5-level duplicate detection, canonical event creation,
classification, transfer/refund matching, removal/reprocessing with impact preview."""
from __future__ import annotations

import hashlib
import re
from collections import Counter
from datetime import timedelta
from decimal import Decimal

from rapidfuzz import fuzz
from sqlalchemy import event, and_, func, or_, select
from sqlalchemy.orm import Session

from app import accounting as A
from app.db import write_lock
from app.importing.model import ParsedRecord, ParsedSection
from app.models import (
    Account, AccountBalanceSnapshot, ExchangeRate, ExtractedRecord, Institution, ReconciliationResult, ReviewItem,
    Statement, Transaction, utcnow,
)
from app.money import to_minor
from app.services import classify as C
from app.services import ledger, relationships
from app.services.merchants import clean_description, description_key, upgrade_transfer_merchant
from app.services.merchant_kb import PROMPT_INJECTION_PATTERNS
from app.services.reconcile import reconcile_section
from app.services.settings import audit, base_currency

AUTO_MERGE = 0.75
SUGGEST_DUP = 0.45


def fingerprint(account_id: int, rec: ParsedRecord, amount_minor: int, occurrence: int) -> str:
    key = f"{account_id}|{rec.txn_date.isoformat()}|{amount_minor}|{rec.currency}|{description_key(rec.description)}|{occurrence}"
    return hashlib.sha256(key.encode()).hexdigest()


# ------------------------------------------------------------------ account resolution
def _inst(s: Session, code: str | None) -> Institution | None:
    return s.scalar(select(Institution).where(Institution.code == code)) if code else None


def generic_name(inst, atype: str, last4: str | None) -> str:
    """The name an account gets when the statement does not say which product it is."""
    inst_name = inst.name if inst else "Imported"
    label = {"credit_card": "Credit Card", "current": "Current", "savings": "Savings"}.get(atype, atype.replace("_", " ").title())
    return f"{inst_name} {label}" + (f" ••{last4}" if last4 else "")


def product_name(inst, sec: ParsedSection) -> str | None:
    """'DBS yuu Visa', 'DBS Multiplier Account': the product printed on the statement, prefixed by the bank."""
    if not sec.account_label:
        return None
    short = inst.code.upper() if inst and inst.code and len(inst.code) <= 5 else (inst.name if inst else "")
    label = sec.account_label
    return label if not short or label.upper().startswith(short) else f"{short} {label}"


def adopt_product_name(s: Session, account: Account, sec: ParsedSection) -> None:
    """An account the importer created with a generic name takes the product name once a statement shows it.
    Names the user typed are never touched."""
    if not account.auto_created or not sec.account_label:
        return
    inst = s.get(Institution, account.institution_id) if account.institution_id else None
    if account.name != generic_name(inst, account.account_type, account.number_last4):
        return
    better = product_name(inst, sec)
    if better and better != account.name:
        audit(s, "rename", "account", account.id, {"from": account.name, "to": better}, actor="import")
        account.name = better


def resolve_account(s: Session, sec: ParsedSection, options: dict) -> tuple[Account, str]:
    """Return (account, how). how: selected|matched|created"""
    inst = _inst(s, sec.institution_code)
    is_card = sec.statement_type == "credit_card" or sec.account_type_hint == "credit_card"
    def compatible(a):
        special = {"srs", "fixed_deposit"}
        return (not sec.account_type_hint or
                (a.account_type not in special and sec.account_type_hint not in special)
                or a.account_type == sec.account_type_hint)

    if options.get("account_id"):
        acc = s.get(Account, int(options["account_id"]))
        if (acc and compatible(acc) and not acc.is_archived and acc.currency == sec.currency
                and not (sec.account_last4 and acc.number_last4 and acc.number_last4 != sec.account_last4)
                and not (inst and acc.institution_id and acc.institution_id != inst.id)
                and (sec.statement_type == "unknown" or (acc.account_type == "credit_card") == is_card)):
            return acc, "selected"
    q = select(Account).where(Account.is_archived.is_(False))
    if inst:
        q = q.where(Account.institution_id == inst.id)
    cands = s.scalars(q).all()
    cands = [a for a in cands if compatible(a) and a.currency == sec.currency and (a.account_type == "credit_card") == is_card]
    if sec.account_last4:
        exact = [a for a in cands if a.number_last4 == sec.account_last4]
        if len(exact) == 1 and (inst or exact[0].institution_id is None):
            return exact[0], "matched"
    atype = "credit_card" if is_card else (sec.account_type_hint or "savings")
    name = product_name(inst, sec) or generic_name(inst, atype, sec.account_last4)
    acc = Account(name=name, account_type=atype, currency=sec.currency or "SGD", number_last4=sec.account_last4,
                  institution_id=inst.id if inst else None, auto_created=True)
    s.add(acc)
    s.flush()
    audit(s, "auto_create", "account", acc.id, {"type": atype}, actor="import")
    return acc, "created"


# ------------------------------------------------------------------ FX / base amounts
def rate_for(s: Session, from_ccy: str, to_ccy: str, on) -> tuple[Decimal, str] | None:
    if from_ccy == to_ccy:
        return Decimal(1), "identity"
    for base, quote, invert in ((from_ccy, to_ccy, False), (to_ccy, from_ccy, True)):
        r = s.scalar(select(ExchangeRate).where(ExchangeRate.base == base, ExchangeRate.quote == quote,
                                                ExchangeRate.rate_date <= on,
                                                ExchangeRate.rate_date >= on - timedelta(days=7))
                     .order_by(ExchangeRate.rate_date.desc()))
        if r:
            rate = Decimal(r.rate)
            return ((Decimal(1) / rate) if invert else rate), f"{r.source}:{r.rate_date.isoformat()}"
    return None


def compute_base(s: Session, t: Transaction, base_ccy: str) -> None:
    from app.money import convert_minor
    if t.currency == base_ccy:
        t.base_amount_minor = t.amount_minor
        t.base_currency = base_ccy
        return
    found = rate_for(s, t.currency, base_ccy, t.txn_date)
    t.base_currency = base_ccy
    if found is None:
        t.base_amount_minor = None
        t.fx_source = "missing"
    else:
        rate, src = found
        t.base_amount_minor = convert_minor(t.amount_minor, t.currency, base_ccy, rate)
        t.fx_source = src.split(":")[0]


# ------------------------------------------------------------------ duplicate detection
def _date_score(rec: ParsedRecord, t: Transaction) -> float:
    best = 0.0
    pairs = [(rec.txn_date, t.txn_date), (rec.posting_date, t.posting_date), (rec.txn_date, t.posting_date),
             (rec.posting_date, t.txn_date)]
    for a, b in pairs:
        if a is None or b is None:
            continue
        d = abs((a - b).days)
        best = max(best, {0: 0.45, 1: 0.3, 2: 0.2, 3: 0.1}.get(d, 0.0))
    return best


def find_match(s: Session, account: Account, rec: ParsedRecord, amount_minor: int, fp: str, statement_id: int,
               claimed: set[int], overlap: bool) -> tuple[Transaction | None, str | None, float, list]:
    # References can recur monthly. Only a unique matching date and amount are strong evidence.
    reference_ids = []
    def conflicting_source(candidate):
        if not rec.reference and rec.balance_after is None:
            return False
        prior = s.execute(select(ExtractedRecord.bank_reference, ExtractedRecord.balance_after_minor).where(
            ExtractedRecord.transaction_id == candidate.id))
        return any((rec.reference and ref and rec.reference != ref)
                   or (rec.balance_after is not None and bal is not None and to_minor(rec.balance_after, rec.currency) != bal)
                   for ref, bal in prior)

    # Level 3: stable bank reference
    if rec.reference and len(rec.reference) >= 6:
        refs = s.scalars(select(Transaction).join(ExtractedRecord, ExtractedRecord.transaction_id == Transaction.id).where(
            Transaction.account_id == account.id, Transaction.deleted_at.is_(None),
            Transaction.currency == rec.currency, ExtractedRecord.bank_reference == rec.reference,
            ExtractedRecord.amount_minor == amount_minor, ExtractedRecord.statement_id != statement_id,
            Transaction.id.not_in(claimed or {-1}))).unique().all()
        same_date = [t for t in refs if t.txn_date == rec.txn_date]
        if len(same_date) == 1 and not conflicting_source(same_date[0]):
            return same_date[0], "reference", 1.0, []
        reference_ids = [t.id for t in refs]
    # Level 4: transaction fingerprint (multiplicity-aware via occurrence index)
    rows = s.execute(select(Transaction).join(ExtractedRecord, ExtractedRecord.transaction_id == Transaction.id).where(
        ExtractedRecord.fingerprint == fp, ExtractedRecord.statement_id != statement_id,
        Transaction.deleted_at.is_(None), Transaction.id.not_in(claimed or {-1}))).scalars().unique().all()
    if rows:
        if len(rows) == 1 and not conflicting_source(rows[0]):
            return rows[0], "fingerprint", 0.98, []
        return None, "possible", 0.9, [r.id for r in rows]
    # Level 5: fuzzy
    lo, hi = rec.txn_date - timedelta(days=3), rec.txn_date + timedelta(days=3)
    cands = s.scalars(select(Transaction).where(
        Transaction.account_id == account.id, Transaction.currency == rec.currency, Transaction.amount_minor == amount_minor,
        Transaction.deleted_at.is_(None), Transaction.id.not_in(claimed or {-1}),
        or_(and_(Transaction.txn_date >= lo, Transaction.txn_date <= hi),
            and_(Transaction.posting_date >= lo, Transaction.posting_date <= hi)))).all()
    if not cands:
        if reference_ids:
            return None, "possible", SUGGEST_DUP, reference_ids
        return None, None, 0.0, []
    same_day = [c for c in cands if c.txn_date == rec.txn_date]
    rec_clean = clean_description(rec.description).upper()
    scored = []
    for c in cands:
        sc = _date_score(rec, c)
        sim = fuzz.token_set_ratio(rec_clean, clean_description(c.description_raw).upper()) / 100
        sc += 0.35 * sim
        if description_key(rec.description) == description_key(c.description_raw):
            sc += 0.15
        if rec.balance_after is not None:
            src_bal = s.scalar(select(ExtractedRecord.balance_after_minor).where(
                ExtractedRecord.transaction_id == c.id, ExtractedRecord.balance_after_minor.is_not(None)))
            if src_bal is not None:
                sc += 0.3 if src_bal == to_minor(rec.balance_after, rec.currency) else -0.4
        if overlap:
            sc += 0.1
        if len(same_day) == 1 and c in same_day:
            sc += 0.1
        if c.source_kind == "manual":
            sc -= 0.05
        scored.append((round(sc, 3), c, {"similarity": round(sim, 2)}))
    scored.sort(key=lambda x: (-x[0], x[1].id))
    best_sc, best, ev = scored[0]
    ambiguous = []
    for sc2, c2, _ in scored[1:]:
        if sc2 >= best_sc - 0.05 and (description_key(c2.description_raw) != description_key(best.description_raw)
                                     or c2.txn_date != best.txn_date):
            ambiguous.append(c2.id)
    if (best_sc >= AUTO_MERGE and not ambiguous and best.txn_date == rec.txn_date
            and best.source_kind == "import" and description_key(best.description_raw) == description_key(rec.description)
            and not reference_ids and not conflicting_source(best)):
        return best, "fuzzy", best_sc, []
    if best_sc >= SUGGEST_DUP:
        return None, "possible", best_sc, [best.id] + ambiguous
    if reference_ids:
        return None, "possible", SUGGEST_DUP, reference_ids
    return None, None, best_sc, []


# ------------------------------------------------------------------ finalisation
def _overlapping_statements(s: Session, account_id: int, sec: ParsedSection, statement_id: int) -> list[int]:
    if not sec.period_start or not sec.period_end:
        return []
    return list(s.scalars(select(Statement.id).where(
        Statement.account_id == account_id, Statement.id != statement_id, Statement.deleted_at.is_(None),
        Statement.period_start <= sec.period_end, Statement.period_end >= sec.period_start)).all())


def finalise_section(s: Session, statement: Statement, sec: ParsedSection, options: dict,
                     extraction_method: str, parser_version: str) -> dict:
    """Persist one parsed section atomically. Caller holds write_lock and commits."""
    if any(rec.currency != sec.currency for rec in sec.records):
        raise ValueError("Mixed settlement currencies require separate statement sections")
    account, how = resolve_account(s, sec, options)
    adopt_product_name(s, account, sec)
    statement.account_id = account.id
    statement.institution_id = statement.institution_id or account.institution_id
    statement.statement_type = sec.statement_type
    statement.period_start, statement.period_end = sec.period_start, sec.period_end
    statement.statement_date = sec.statement_date
    statement.currency = sec.currency
    cur = sec.currency
    statement.opening_balance_minor = to_minor(sec.opening_balance, cur) if sec.opening_balance is not None else None
    statement.closing_balance_minor = to_minor(sec.closing_balance, cur) if sec.closing_balance is not None else None
    statement.total_debits_minor = to_minor(sec.total_debits, cur) if sec.total_debits is not None else None
    statement.total_credits_minor = to_minor(sec.total_credits, cur) if sec.total_credits is not None else None
    if sec.card_summary:
        card = {k: (v.isoformat() if hasattr(v, "isoformat") else str(v) if isinstance(v, Decimal) else v)
                for k, v in sec.card_summary.items()}
        statement.detected = {**(statement.detected or {}), "card": card}
        limit = sec.card_summary.get("credit_limit")
        if limit is not None and not sec.card_summary.get("shared") and account.account_type == "credit_card":
            newest = s.scalar(select(func.max(Statement.statement_date)).where(
                Statement.account_id == account.id, Statement.id != statement.id, Statement.deleted_at.is_(None)))
            if account.credit_limit_minor is None or newest is None or (sec.statement_date and sec.statement_date >= newest):
                account.credit_limit_minor = to_minor(limit, cur)
    base_ccy = base_currency(s)
    rec_result = reconcile_section(sec)
    statement.reconciliation_status = rec_result["status"]
    s.add(ReconciliationResult(statement_id=statement.id, status=rec_result["status"],
                               source_opening_minor=statement.opening_balance_minor,
                               calculated_closing_minor=to_minor(Decimal(rec_result["calculated_closing"]), cur)
                               if "calculated_closing" in rec_result else None,
                               source_closing_minor=statement.closing_balance_minor,
                               difference_minor=to_minor(Decimal(rec_result["difference"]), cur)
                               if "difference" in rec_result else None, details=rec_result))
    overlaps = _overlapping_statements(s, account.id, sec, statement.id)
    warnings = list(sec.warnings)
    if overlaps:
        warnings.append(f"Period overlaps {len(overlaps)} previously imported statement(s) for this account; "
                        "overlapping transactions were matched instead of duplicated")
    occ: Counter = Counter()
    claimed: set[int] = set()
    created: list[Transaction] = []
    counts = {"records": 0, "new": 0, "matched": 0, "possible_duplicates": 0, "invalid": 0, "account": how,
              "account_id": account.id}
    review_rows: list[tuple[str, int | None, str, dict]] = []
    for rec in sec.records:
        counts["records"] += 1
        amount_minor = to_minor(rec.amount, cur) if rec.amount is not None else None
        er = ExtractedRecord(statement_id=statement.id, row_index=rec.row_index, page_number=rec.page,
                             raw_text=(rec.raw_text or "")[:2000], raw_date=rec.raw_date,
                             raw_posting_date=rec.raw_posting_date, raw_amount=rec.raw_amount,
                             txn_date=rec.txn_date, posting_date=rec.posting_date, description=rec.description,
                             amount_minor=amount_minor, currency=cur,
                             original_amount_minor=to_minor(rec.original_amount, rec.original_currency)
                             if rec.original_amount is not None and rec.original_currency else None,
                             original_currency=rec.original_currency,
                             balance_after_minor=to_minor(rec.balance_after, cur) if rec.balance_after is not None else None,
                             bank_reference=rec.reference, card_last4=rec.card_last4, bbox=rec.bbox,
                             extraction_method=rec.method, parser_version=parser_version,
                             confidence=rec.confidence, validation_notes=rec.notes or None)
        if not rec.valid:
            er.validation_status = "invalid"
            s.add(er)
            counts["invalid"] += 1
            review_rows.append(("missing_date" if rec.txn_date is None else "missing_amount", None,
                                f"Row {rec.row_index} could not be read completely: {', '.join(rec.notes) or 'missing data'}",
                                {"row_index": rec.row_index, "raw_text": (rec.raw_text or "")[:300], "page": rec.page}))
            continue
        if rec.txn_date and sec.period_start and sec.period_end and not (
                sec.period_start - timedelta(days=62) <= rec.txn_date <= sec.period_end + timedelta(days=10)):
            er.validation_status = "warning"
            er.validation_notes = (er.validation_notes or []) + ["date outside statement period"]
        if rec.confidence < 0.8:
            er.validation_status = "warning"
        key = (rec.txn_date, amount_minor, description_key(rec.description))
        fp = fingerprint(account.id, rec, amount_minor, occ[key])
        occ[key] += 1
        er.fingerprint, er.occurrence_index = fp, occ[key] - 1
        match, method, score, cands = find_match(s, account, rec, amount_minor, fp, statement.id, claimed, bool(overlaps))
        if match is not None:
            er.transaction_id, er.match_method = match.id, method
            claimed.add(match.id)
            counts["matched"] += 1
            if match.posting_date is None and rec.posting_date:
                match.posting_date = rec.posting_date
            if rec.txn_time and not match.txn_time:
                match.txn_time, match.has_time = rec.txn_time, True
            if upgrade_transfer_merchant(s, match):
                s.flush()
                ledger.rebuild_for(s, [match.id])  # analytics carry the merchant too
            s.add(er)
            continue
        t = Transaction(account_id=account.id, txn_date=rec.txn_date, posting_date=rec.posting_date,
                        description_raw=rec.description or rec.raw_text[:200], amount_minor=amount_minor, currency=cur,
                        source_kind="import", reconciliation_status=rec_result["status"],
                        txn_time=rec.txn_time, has_time=bool(rec.txn_time))
        if rec.original_currency and rec.original_amount is not None and rec.original_currency != cur:
            sign = -1 if amount_minor < 0 else 1
            t.original_currency = rec.original_currency
            t.original_amount_minor = sign * abs(to_minor(rec.original_amount, rec.original_currency))
            if rec.original_amount:
                t.fx_rate = str((abs(rec.amount) / rec.original_amount).quantize(Decimal("0.000001")))
                t.fx_source = "bank"
            t.is_overseas = rec.original_currency != base_ccy
        compute_base(s, t, base_ccy)
        if t.fx_source == "bank" and t.currency == base_ccy:
            pass  # settled in base currency: bank amount is final, never re-converted
        s.add(t)
        s.flush()
        er.transaction_id, er.match_method = t.id, "new"
        s.add(er)
        claimed.add(t.id)
        created.append(t)
        counts["new"] += 1
        if method == "possible":
            counts["possible_duplicates"] += 1
            review_rows.append(("possible_duplicate", t.id, "Possible duplicate of an existing transaction from another source",
                                {"candidates": cands, "score": score}))
        if t.base_amount_minor is None:
            review_rows.append(("currency_ambiguity", t.id,
                                f"No {t.currency}→{base_ccy} exchange rate available for {t.txn_date.isoformat()}",
                                {"currency": t.currency}))
    s.flush()
    # balance snapshots from statement (known balances, not estimates)
    start = sec.period_start
    if start and any(w.startswith("Statement period estimated") for w in sec.warnings):
        start = min([start] + [r.txn_date for r in sec.records if r.valid and r.txn_date])
    if sec.holdings or sec.account_label == "Multiplier" or "holdings" in (statement.detected or {}):
        statement.detected = {**(statement.detected or {}), "holdings": sec.holdings}
    for snap_date, bal in ((start - timedelta(days=1) if start else None, sec.opening_balance),
                           (sec.closing_balance_date or sec.period_end, sec.closing_balance)):
        if snap_date is not None and bal is not None:
            s.add(AccountBalanceSnapshot(account_id=account.id, as_of_date=snap_date, balance_minor=to_minor(bal, cur),
                                         currency=cur, source="statement", statement_id=statement.id))
    # classification (steps 1-6); AI step runs afterwards in the pipeline
    ctx = C.Context(s)
    from app.services.forwarding import groups
    decisions = {t.id: C.classify(s, t, ctx) for t in created}
    blocked = {tid for _, tid, _, _ in review_rows}
    eligible = {tid for tid, c in decisions.items() if c.method in ("heuristic", "none")
                and c.txn_type in (A.TRANSFER_EXTERNAL, A.UNCLASSIFIED, A.TRANSFER_INTERNAL)
                and c.purpose in (None, "unknown", "internal") and tid not in blocked}
    # Overlapping statements may contain matches with already reviewed or locked rows.
    if (len(created) == len(sec.records) and all(r.confidence >= 0.9 for r in sec.records)
            and not any(PROMPT_INJECTION_PATTERNS.search(t.description_raw or "") for t in created)):
        matched = [g for g in groups(created) if eligible.issuperset(g)]
        if matched:
            statement.detected = {**(statement.detected or {}), "forwarding": matched}
        for group in matched:
            for tid in group:
                decisions[tid] = C.Classification(A.TRANSFER_EXTERNAL, ctx.cat_id("transfers.personal_transfer"),
                    "pass_through", decisions[tid].merchant_id, "forwarding", 0.95,
                    "Unique PayNow receipt(s) forwarded in full. Transaction IDs " + ", ".join(map(str, group)))
    conf_by_txn = {}
    for t in created:
        er_conf = min((r.confidence for r in sec.records if r.valid and to_minor(r.amount, cur) == t.amount_minor
                       and r.txn_date == t.txn_date), default=1.0)
        conf_by_txn[t.id] = er_conf
        c = decisions[t.id]
        C.apply(s, t, c, ctx, actor="import", parse_confidence=er_conf)
        reason = C.review_reason_for(c, t.classification_confidence or 0, ctx)
        if er_conf < 0.75:
            reason = reason or "low_confidence_ocr"
            t.review_status = "needs_review"
        if reason:
            review_rows.append((reason, t.id, _reason_text(reason, c), {"explanation": c.explanation}))
        if PROMPT_INJECTION_PATTERNS.search(t.description_raw or ""):
            # instruction-like text is only statement content: never acted upon, surfaced for the user to see
            t.review_status = "needs_review"
            review_rows.append(("suspicious_content", t.id, _reason_text("suspicious_content", c),
                                {"note": "Description contains instruction-like text; it was treated as plain data."}))
    ids = [t.id for t in created]
    if ids:
        relationships.match_transfers(s, ids)
        relationships.match_refunds(s, ids)
    # Classification flags every card credit as an unmatched refund before matching runs; drop the flag for
    # credits the matcher has just linked to their purchase.
    from app.models import TransactionRelationship
    linked = set(s.scalars(select(TransactionRelationship.to_txn_id).where(
        TransactionRelationship.kind == "refund", TransactionRelationship.status != "rejected",
        TransactionRelationship.to_txn_id.in_(ids or [-1]))).all())
    dropped = {r[1] for r in review_rows if r[0] == "unmatched_refund" and r[1] in linked}
    review_rows = [r for r in review_rows if not (r[0] == "unmatched_refund" and r[1] in linked)]
    for tid in dropped - {r[1] for r in review_rows}:
        t = s.get(Transaction, tid)
        if t is not None and t.review_status == "needs_review":
            t.review_status = "ok"
    mirror_ids = relationships.mirror_cash_withdrawals(s, ids) if ids else []
    # reconciliation review
    if rec_result["status"] in ("mismatch", "requires_review"):
        review_rows.append(("reconciliation_mismatch", None, "Statement does not reconcile: "
                            + "; ".join(rec_result.get("possible_causes", [])[:2]), rec_result))
    if how == "created":
        review_rows.append(("missing_account", None, f"New account detected and created: {account.name}. "
                            "Confirm or merge it with an existing account.", {"account_id": account.id}))
    for kind, tid, reason, ev in review_rows:
        txn = s.get(Transaction, tid) if tid else None
        if txn is not None and txn.review_status != "needs_review" and kind not in ("possible_duplicate", "currency_ambiguity"):
            continue  # resolved meanwhile (e.g. matched as a transfer)
        conds = [ReviewItem.kind == kind, ReviewItem.status == "open"]
        if tid:
            conds.append(ReviewItem.transaction_id == tid)
        else:
            conds += [ReviewItem.statement_id == statement.id, ReviewItem.reason == reason]
        if s.scalar(select(ReviewItem.id).where(*conds)):
            continue
        prio = _priority(kind, txn)
        s.add(ReviewItem(kind=kind, transaction_id=tid, statement_id=statement.id, priority=prio, reason=reason,
                         evidence=ev, suggestion=_suggestion(kind, txn, ev),
                         related_transaction_id=(ev.get("candidates") or [None])[0] if kind == "possible_duplicate" else None))
    s.flush()
    ledger.rebuild_for(s, ids + mirror_ids)
    open_reviews = s.scalar(select(func.count()).select_from(ReviewItem).where(ReviewItem.statement_id == statement.id,
                                                                               ReviewItem.status == "open")) or 0
    open_reviews += s.scalar(select(func.count()).select_from(ReviewItem).where(
        ReviewItem.transaction_id.in_(ids or [-1]), ReviewItem.status == "open", ReviewItem.statement_id.is_(None))) or 0
    statement.record_count = counts["records"]
    statement.duplicate_count = counts["matched"]
    statement.review_count = open_reviews
    statement.warnings = warnings
    statement.extraction_method = extraction_method
    statement.status = "review" if open_reviews else "finalised"
    statement.finalised_at = utcnow()
    counts.update({"reconciliation": rec_result["status"], "review_items": open_reviews, "overlaps": overlaps,
                   "transaction_ids": ids[:5000]})
    return counts


def _reason_text(reason: str, c) -> str:
    return {
        "unknown_merchant": "Unknown merchant — please confirm the category",
        "uncategorised": "Transaction could not be categorised",
        "unclear_purpose": "Personal transfer — what was this payment for?",
        "low_confidence": f"Low classification confidence: {c.explanation}",
        "low_confidence_ocr": "Low-confidence text recognition — please verify the date and amount",
        "unmatched_refund": "Credit without an identifiable original purchase",
        "suspicious_content": "Description contains instruction-like text (treated as plain statement data) — please verify",
    }.get(reason, reason.replace("_", " ").capitalize())


def _priority(kind: str, txn: Transaction | None) -> int:
    base = {"reconciliation_mismatch": 90, "possible_duplicate": 80, "missing_amount": 85, "missing_date": 85,
            "currency_ambiguity": 70, "low_confidence_ocr": 70, "unclear_purpose": 60, "missing_account": 75,
            "unknown_merchant": 50, "uncategorised": 50, "low_confidence": 40, "unmatched_refund": 45,
            "suspicious_content": 65}.get(kind, 50)
    if txn is not None and txn.base_amount_minor is not None:
        base += min(20, int(abs(txn.base_amount_minor) / 20000))  # +1 per SGD 200
    return min(base, 100)


def _suggestion(kind: str, txn: Transaction | None, ev: dict) -> dict | None:
    if kind == "possible_duplicate":
        return {"action": "confirm_duplicate", "candidates": ev.get("candidates")}
    if kind == "unclear_purpose":
        return {"action": "set_purpose", "options": [k for k in A.PURPOSES if k != "unknown"]}
    if txn is not None and txn.category_id:
        return {"action": "accept", "category_id": txn.category_id, "txn_type": txn.txn_type}
    return None


# ------------------------------------------------------------------ removal / reprocessing
def removal_impact(s: Session, statement_id: int) -> dict:
    st = s.get(Statement, statement_id)
    if st is None:
        raise ValueError("statement not found")
    txn_ids = set(s.scalars(select(ExtractedRecord.transaction_id).where(
        ExtractedRecord.statement_id == statement_id, ExtractedRecord.transaction_id.is_not(None))).all())
    shared = set(s.scalars(select(ExtractedRecord.transaction_id).where(
        ExtractedRecord.transaction_id.in_(txn_ids or {-1}), ExtractedRecord.statement_id != statement_id)).all())
    to_remove = txn_ids - shared
    from app.models import AnalyticLine
    spend = s.scalar(select(func.coalesce(func.sum(AnalyticLine.amount_minor), 0)).where(
        AnalyticLine.transaction_id.in_(to_remove or {-1}), AnalyticLine.kind == "expense")) or 0
    income = s.scalar(select(func.coalesce(func.sum(AnalyticLine.amount_minor), 0)).where(
        AnalyticLine.transaction_id.in_(to_remove or {-1}), AnalyticLine.kind == "income")) or 0
    locked = s.scalar(select(func.count()).select_from(Transaction).where(
        Transaction.id.in_(to_remove or {-1}), Transaction.user_locked.is_(True))) or 0
    from app.models import TransactionRelationship
    rels = s.scalar(select(func.count()).select_from(TransactionRelationship).where(
        or_(TransactionRelationship.from_txn_id.in_(to_remove or {-1}),
            TransactionRelationship.to_txn_id.in_(to_remove or {-1})))) or 0
    return {"statement_id": statement_id, "file_name": st.file_name, "transactions_linked": len(txn_ids),
            "transactions_removed": len(to_remove), "transactions_kept_other_sources": len(shared),
            "expense_change_minor": -spend, "income_change_minor": -income, "user_corrected_removed": locked,
            "relationships_affected": rels}


@event.listens_for(Session, "after_commit")
def _delete_committed_files(session):
    if not session.in_nested_transaction():
        for p in session.info.pop("removed_statement_files", set()):
            try:
                p.unlink(missing_ok=True)
            except OSError:
                import logging
                logging.getLogger(__name__).warning("Could not remove an unreferenced encrypted original")


@event.listens_for(Session, "after_rollback")
def _forget_removed_files(session):
    session.info.pop("removed_statement_files", None)


def remove_statement(s: Session, statement_id: int, delete_file: bool = True) -> dict:
    with write_lock:
        impact = removal_impact(s, statement_id)
        st = s.get(Statement, statement_id)
        txn_ids = set(s.scalars(select(ExtractedRecord.transaction_id).where(
            ExtractedRecord.statement_id == statement_id, ExtractedRecord.transaction_id.is_not(None))).all())
        for er in s.scalars(select(ExtractedRecord).where(ExtractedRecord.statement_id == statement_id)).all():
            s.delete(er)
        s.flush()
        orphan = _soft_delete_orphans(s, txn_ids)
        for item in s.scalars(select(ReviewItem).where(ReviewItem.statement_id == statement_id)).all():
            s.delete(item)
        from app.models import AccountBalanceSnapshot as Snap
        for snap in s.scalars(select(Snap).where(Snap.statement_id == statement_id)).all():
            s.delete(snap)
        if delete_file and st.stored_path and not s.scalar(select(Statement.id).where(
                Statement.stored_path == st.stored_path, Statement.id != st.id)):
            from app.db import get_env
            p = get_env().statements_dir / st.stored_path
            s.info.setdefault("removed_statement_files", set()).add(p)
        s.delete(st)
        s.flush()
        ledger.rebuild_for(s, txn_ids)
        audit(s, "remove", "statement", statement_id, {"removed_transactions": len(orphan)})
        impact["removed_ids"] = sorted(orphan)
        return impact


def _soft_delete_orphans(s: Session, txn_ids: set[int]) -> set[int]:
    removed = set()
    for tid in txn_ids:
        n = s.scalar(select(func.count()).select_from(ExtractedRecord).where(ExtractedRecord.transaction_id == tid))
        t = s.get(Transaction, tid)
        if n == 0 and t is not None and t.source_kind == "import" and t.deleted_at is None:
            t.deleted_at = utcnow()
            removed.add(tid)
            from app.models import TransactionRelationship
            for rel in s.scalars(select(TransactionRelationship).where(or_(
                    TransactionRelationship.from_txn_id == tid, TransactionRelationship.to_txn_id == tid))).all():
                other = rel.to_txn_id if rel.from_txn_id == tid else rel.from_txn_id
                if rel.kind == "cash_mirror":
                    m = s.get(Transaction, other)
                    if m and m.source_kind == "system":
                        m.deleted_at = utcnow()
                        removed.add(other)
                s.delete(rel)
                s.flush()
                o = s.get(Transaction, other)
                if o is not None and o.deleted_at is None and not o.user_locked and rel.kind in ("transfer", "cc_payment"):
                    ctx = C.Context(s)
                    C.apply(s, o, C.classify(s, o, ctx), ctx)
                txn_ids_rebuild = [other]
                ledger.rebuild_for(s, txn_ids_rebuild)
            for item in s.scalars(select(ReviewItem).where(ReviewItem.transaction_id == tid, ReviewItem.status == "open")).all():
                item.status = "dismissed"
    s.flush()
    return removed


def detach_statement_records(s: Session, statement_id: int) -> set[int]:
    """For reprocessing: drop extracted records but keep canonical events (matched back later)."""
    txn_ids = set(s.scalars(select(ExtractedRecord.transaction_id).where(
        ExtractedRecord.statement_id == statement_id, ExtractedRecord.transaction_id.is_not(None))).all())
    for er in s.scalars(select(ExtractedRecord).where(ExtractedRecord.statement_id == statement_id)).all():
        s.delete(er)
    for r in s.scalars(select(ReconciliationResult).where(ReconciliationResult.statement_id == statement_id)).all():
        s.delete(r)
    for snap in s.scalars(select(AccountBalanceSnapshot).where(AccountBalanceSnapshot.statement_id == statement_id)).all():
        s.delete(snap)
    for item in s.scalars(select(ReviewItem).where(ReviewItem.statement_id == statement_id, ReviewItem.transaction_id.is_(None))).all():
        s.delete(item)
    s.flush()
    return txn_ids


def cleanup_after_reprocess(s: Session, previous_ids: set[int]) -> set[int]:
    return _soft_delete_orphans(s, previous_ids)


_SAFE_NAME = re.compile(r"[^\w.\- ()一-鿿]+")


def safe_filename(name: str) -> str:
    base = (name or "statement").replace("\\", "/").split("/")[-1]
    return (_SAFE_NAME.sub("_", base).strip() or "statement")[:200]
