"""Deterministic analytics over `analytic_lines` (base currency minor units). No LLM arithmetic."""
from __future__ import annotations

import calendar
import statistics
from collections import defaultdict
from dataclasses import dataclass, field, replace
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal

from sqlalchemy import and_, case, func, select
from sqlalchemy.orm import Session

from app import accounting as A
from app.models import Account, AnalyticLine, Category, Merchant, Transaction, TransactionTag
from app.money import change_pct, pct


@dataclass
class Filters:
    start: date
    end: date
    account_ids: list[int] | None = None
    confirmed_only: bool = False
    category_ids: list[int] | None = None          # include only (parent or leaf)
    exclude_category_ids: list[int] = field(default_factory=list)
    tag_ids: list[int] | None = None
    exclude_tag_ids: list[int] = field(default_factory=list)
    exclude_exceptional: bool = False
    exclude_reimbursable: bool = False
    merchant_ids: list[int] | None = None

    def shifted(self, start: date, end: date) -> "Filters":
        return replace(self, start=start, end=end)


def _conds(f: Filters, kind: str | None = None):
    c = [AnalyticLine.date >= f.start, AnalyticLine.date <= f.end, AnalyticLine.is_excluded.is_(False)]
    if kind:
        c.append(AnalyticLine.kind == kind)
    if f.account_ids is not None:
        c.append(AnalyticLine.account_id.in_(f.account_ids))
    if f.confirmed_only:
        c.append(AnalyticLine.is_provisional.is_(False))
    if f.category_ids:
        c.append((AnalyticLine.category_id.in_(f.category_ids)) | (AnalyticLine.parent_category_id.in_(f.category_ids)))
    if f.exclude_category_ids:
        c.append(~func.coalesce(AnalyticLine.category_id, -1).in_(f.exclude_category_ids))
        c.append(~func.coalesce(AnalyticLine.parent_category_id, -1).in_(f.exclude_category_ids))
    if f.merchant_ids:
        c.append(AnalyticLine.merchant_id.in_(f.merchant_ids))
    if f.exclude_exceptional:
        c.append(AnalyticLine.is_exceptional.is_(False))
    if f.exclude_reimbursable:
        c.append(AnalyticLine.is_reimbursable.is_(False))
    if f.tag_ids:
        c.append(AnalyticLine.transaction_id.in_(select(TransactionTag.transaction_id).where(TransactionTag.tag_id.in_(f.tag_ids))))
    if f.exclude_tag_ids:
        c.append(~AnalyticLine.transaction_id.in_(select(TransactionTag.transaction_id).where(TransactionTag.tag_id.in_(f.exclude_tag_ids))))
    return c


def month_bounds(ym: str) -> tuple[date, date]:
    y, m = int(ym[:4]), int(ym[5:7])
    return date(y, m, 1), date(y, m, calendar.monthrange(y, m)[1])


def add_months(d: date, n: int) -> date:
    y, m = divmod(d.month - 1 + n, 12)
    y += d.year
    m += 1
    return date(y, m, min(d.day, calendar.monthrange(y, m)[1]))


def totals(s: Session, f: Filters) -> dict:
    row = s.execute(select(
        func.coalesce(func.sum(case((AnalyticLine.kind == "income", AnalyticLine.amount_minor), else_=0)), 0),
        func.coalesce(func.sum(case((AnalyticLine.kind == "expense", AnalyticLine.amount_minor), else_=0)), 0),
        func.coalesce(func.sum(AnalyticLine.gross_minor), 0),
        func.coalesce(func.sum(AnalyticLine.offset_minor), 0),
        func.coalesce(func.sum(case((AnalyticLine.is_provisional.is_(True), AnalyticLine.amount_minor), else_=0)), 0),
        func.count(func.distinct(case((AnalyticLine.kind == "expense", AnalyticLine.transaction_id)))),
    ).where(*_conds(f))).one()
    income, expense, gross, offsets, provisional, n_exp = (int(x or 0) for x in row)
    savings = income - expense
    rate = pct(savings, income)
    days = (f.end - f.start).days + 1
    return {"income_minor": income, "expense_minor": expense, "gross_expense_minor": gross, "offsets_minor": offsets,
            "net_savings_minor": savings, "savings_rate": str(rate) if rate is not None else None,
            "savings_rate_available": rate is not None, "provisional_minor": provisional, "expense_txn_count": n_exp,
            "days": days, "avg_daily_expense_minor": int(Decimal(expense) / days) if days > 0 else 0}


def elapsed_period(start: date, end: date, today: date) -> tuple[date, date, bool]:
    """Clip a period to today; returns (start, effective_end, is_partial)."""
    if start <= today < end:
        return start, today, True
    return start, end, False


def previous_window(f_start: date, f_end: date, eff_end: date) -> tuple[date, date, date, int | None]:
    """The comparison window for a period: the same number of whole months before it (for month-aligned
    periods such as "last 3 months"), otherwise the same number of days. Returns
    (prev_start, prev_equivalent_end, prev_full_end, months or None)."""
    prev_full_end = f_start - timedelta(days=1)
    if f_start.day == 1 and (f_end + timedelta(days=1)).day == 1:
        months = (f_end.year - f_start.year) * 12 + f_end.month - f_start.month + 1
        ps = add_months(f_start, -months)
    else:
        months = None
        ps = f_start - timedelta(days=(f_end - f_start).days + 1)
    equivalent = prev_full_end if eff_end >= f_end else min(ps + (eff_end - f_start), prev_full_end)
    return ps, equivalent, prev_full_end, months


def kpis(s: Session, f: Filters, today: date) -> dict:
    """Current period KPIs with comparisons (equivalent elapsed period for incomplete months)."""
    start, eff_end, partial = elapsed_period(f.start, f.end, today)
    cur = totals(s, f.shifted(start, eff_end)) | flow_totals(s, f.shifted(start, eff_end))
    cur["missing_fx"] = s.scalar(select(func.count(Transaction.id)).where(
        *report_conditions(f), Transaction.txn_date.between(start, eff_end), Transaction.base_amount_minor.is_(None)))
    elapsed_days = (eff_end - start).days + 1
    prev_start, prev_equiv_end, prev_full_end, span = previous_window(f.start, f.end, eff_end)
    prev_f = f.shifted(prev_start, prev_equiv_end if partial else prev_full_end)
    prev = totals(s, prev_f) | flow_totals(s, prev_f)
    prev_full = totals(s, f.shifted(prev_start, prev_full_end))
    ly = totals(s, f.shifted(add_months(f.start, -12), add_months(eff_end, -12)))
    roll = [totals(s, f.shifted(add_months(f.start, -i), add_months(f.start, -i + 1) - timedelta(days=1))) for i in (1, 2, 3)]
    roll_avg_exp = sum(r["expense_minor"] for r in roll) // 3
    roll_avg_inc = sum(r["income_minor"] for r in roll) // 3

    def cmp(key):
        return {"previous": prev[key], "previous_change_pct": _s(change_pct(cur[key], prev[key])),
                "last_year": ly[key], "last_year_change_pct": _s(change_pct(cur[key], ly[key]))}
    return {"period": {"start": f.start.isoformat(), "end": f.end.isoformat(), "effective_end": eff_end.isoformat(),
                       "partial": partial, "elapsed_days": elapsed_days,
                       "comparison_basis": ("equivalent elapsed period of previous month" if partial else "previous month")
                       if span == 1 else (f"previous {span} months" if span else "previous period of equal length"),
                       "comparison_start": prev_start.isoformat(),
                       "comparison_end": (prev_equiv_end if partial else prev_full_end).isoformat()},
            "current": cur, "previous": prev, "previous_full_month": prev_full, "last_year": ly,
            "income": cmp("income_minor"), "expense": cmp("expense_minor"), "savings": cmp("net_savings_minor"),
            "rolling_3m_avg_expense_minor": roll_avg_exp, "rolling_3m_avg_income_minor": roll_avg_inc,
            "expense_vs_rolling_pct": _s(change_pct(cur["expense_minor"] * (30 if partial else 1),
                                                    roll_avg_exp * (elapsed_days if partial else 1)))
            if roll_avg_exp > 0 and span == 1 else None}


def _s(d):
    return str(d) if d is not None else None


def transaction_category_filter(categories):
    from app.models import TransactionAllocation as Part
    # A split replaces the parent's category except where an allocation inherits it.
    matching = select(Part.transaction_id).where(Part.category_id.in_(categories))
    explicit = select(Part.transaction_id).group_by(Part.transaction_id).having(
        func.count(Part.category_id) == func.count())
    return Transaction.id.in_(matching) | (Transaction.id.not_in(explicit) & Transaction.category_id.in_(categories))


def report_conditions(f: Filters) -> list:
    tx = Transaction
    conds = [tx.deleted_at.is_(None), tx.is_excluded.is_(False),
             tx.account_id.in_(select(Account.id).where(Account.include_in_reports.is_(True)))]
    if f.account_ids is not None:
        conds.append(tx.account_id.in_(f.account_ids))
    if f.confirmed_only:
        conds.extend([tx.is_provisional.is_(False), tx.review_status != "needs_review"])
    if f.category_ids:
        categories = select(Category.id).where(Category.id.in_(f.category_ids) | Category.parent_id.in_(f.category_ids))
        conds.append(transaction_category_filter(categories))
    if f.exclude_category_ids:
        conds.append(~transaction_category_filter(f.exclude_category_ids))
    if f.merchant_ids:
        conds.append(tx.merchant_id.in_(f.merchant_ids))
    if f.tag_ids:
        conds.append(tx.id.in_(select(TransactionTag.transaction_id).where(TransactionTag.tag_id.in_(f.tag_ids))))
    if f.exclude_tag_ids:
        conds.append(tx.id.not_in(select(TransactionTag.transaction_id).where(TransactionTag.tag_id.in_(f.exclude_tag_ids))))
    if f.exclude_exceptional:
        conds.append(tx.is_exceptional.is_(False))
    if f.exclude_reimbursable:
        conds.append(tx.is_reimbursable.is_(False))
    return conds


def investment_flows(s: Session, f: Filters) -> dict[str, dict]:
    """Statement purchases and sales, distinct from portfolio valuations and returns."""
    tx = Transaction
    q = select(tx.txn_date, tx.txn_type, tx.base_amount_minor).where(
        *report_conditions(f), tx.txn_type.in_((A.INVESTMENT_BUY, A.INVESTMENT_SELL)), tx.txn_date.between(f.start, f.end))
    result = {}
    for day, kind, amount in s.execute(q):
        row = result.setdefault(day.strftime("%Y-%m"), {"buys": 0, "sales": 0, "missing_fx": 0})
        if amount is None:
            row["missing_fx"] += 1
        else:
            row["buys" if kind == A.INVESTMENT_BUY else "sales"] += abs(amount)
    return result


NOT_MONEY_FLOW = (A.INVESTMENT_BUY, A.INVESTMENT_SELL, A.OPENING_BALANCE, A.BALANCE_ADJUSTMENT)


_OWN_MONEY_LINKS = ("transfer", "cc_payment", "cash_mirror")


def counted_in_flow() -> list:
    """Conditions for the rows 结余 counts, shared with the transaction list so each line of the breakdown opens
    exactly the rows it adds up. Left out are both sides of a confirmed transfer, card repayment or cash-wallet move
    (money between your own accounts), fund purchases and sales (the money is still yours) and opening balances."""
    from app.models import TransactionRelationship as Rel
    linked = select(Rel.from_txn_id).where(Rel.status == "confirmed", Rel.kind.in_(_OWN_MONEY_LINKS)) \
        .union(select(Rel.to_txn_id).where(Rel.status == "confirmed", Rel.kind.in_(_OWN_MONEY_LINKS)))
    return [Transaction.deleted_at.is_(None), Transaction.is_excluded.is_(False), Transaction.base_amount_minor.is_not(None),
            Transaction.account_id.in_(select(Account.id).where(Account.include_in_reports.is_(True))),
            Transaction.txn_type.notin_(NOT_MONEY_FLOW), Transaction.id.notin_(linked)]


def _flow_rows(s: Session, f: Filters):
    q = select(Transaction.txn_date, Transaction.base_amount_minor, Transaction.txn_type, Transaction.account_id).where(
        Transaction.txn_date.between(f.start, f.end), *counted_in_flow(), *report_conditions(f))
    # a foreign amount without a rate is neither in nor out until it has one
    return [r for r in s.execute(q) if r[1] is not None]


def money_flow(s: Session, f: Filters) -> dict[str, dict]:
    """What came into and went out of your accounts, by month, whatever each row is labelled: the answer to "did
    my money grow this month?" that a wrong category cannot change. Card purchases count when made, as spending
    does; see `counted_in_flow` for what is left out."""
    out: dict[str, dict] = {}
    for day, amount, _type, _acc in _flow_rows(s, f):
        row = out.setdefault(day.strftime("%Y-%m"), {"money_in_minor": 0, "money_out_minor": 0, "net_flow_minor": 0})
        row["money_in_minor" if amount > 0 else "money_out_minor"] += abs(amount)
        row["net_flow_minor"] += amount
    return out


_TRANSFERS = (A.TRANSFER_INTERNAL, A.TRANSFER_EXTERNAL)
_SPEND = (A.EXPENSE, A.FEE, A.LOAN_INTEREST)


def _flow_bucket(amount: int, txn_type: str, on_card: bool) -> str:
    """Group by how the money moved, not by its category: a PayNow is a transfer whoever it went to, so personal
    transfers are always visible on both sides instead of hiding in "income" or "spending"."""
    if txn_type in _TRANSFERS:
        return "transfers_in" if amount > 0 else "transfers_out"
    if amount > 0:
        return {A.INCOME_SALARY: "salary", A.INCOME_BONUS: "salary", A.INCOME_INTEREST: "interest",
                A.INCOME_DIVIDEND: "interest", A.REFUND: "refunds", A.REIMBURSEMENT: "refunds"}.get(txn_type, "other_in")
    if txn_type in _SPEND:
        return "card_spending" if on_card else "bank_payments"
    return {A.CASH_WITHDRAWAL: "cash", A.TAX: "tax"}.get(txn_type, "other_out")


FLOW_IN = ("transfers_in", "salary", "interest", "refunds", "other_in")
FLOW_OUT = ("transfers_out", "card_spending", "bank_payments", "cash", "tax", "other_out")


def money_flow_breakdown(s: Session, f: Filters) -> dict:
    """结余 line by line: where the money came from and where it went, what was left out and why, and how the
    statements behind it check against the banks' own balances."""
    from sqlalchemy.orm import aliased
    from app.models import Statement, TransactionRelationship as Rel
    accounts = {a.id: a for a in s.scalars(select(Account)).all()}
    buckets: dict[str, dict] = {}
    for _day, amount, txn_type, acc_id in _flow_rows(s, f):
        on_card = accounts.get(acc_id) is not None and accounts[acc_id].account_type == "credit_card"
        b = buckets.setdefault(_flow_bucket(amount, txn_type, on_card), {"minor": 0, "count": 0, "types": set(), "accounts": set()})
        b["minor"] += abs(amount)
        b["count"] += 1
        b["types"].add(txn_type)
        b["accounts"].add(acc_id)

    def side(keys):
        return [{"key": k, "minor": buckets[k]["minor"], "count": buckets[k]["count"], "txn_types": sorted(buckets[k]["types"]),
                 "account_ids": sorted(buckets[k]["accounts"])} for k in keys if k in buckets]
    money_in = sum(b["minor"] for k, b in buckets.items() if k in FLOW_IN)
    money_out = sum(b["minor"] for k, b in buckets.items() if k in FLOW_OUT)

    # left out: each confirmed pair once, at its larger side within the period and accounts shown
    left = {"own_transfers": [0, 0], "card_repayments": [0, 0]}
    a, b = aliased(Transaction), aliased(Transaction)
    pairs = select(Rel.kind, a.txn_date, a.base_amount_minor, a.account_id, b.txn_date, b.base_amount_minor, b.account_id) \
        .join(a, a.id == Rel.from_txn_id).join(b, b.id == Rel.to_txn_id) \
        .where(Rel.status == "confirmed", Rel.kind.in_(("transfer", "cc_payment")), a.deleted_at.is_(None), b.deleted_at.is_(None))
    for kind, *sides in s.execute(pairs):
        inside = [abs(amt) for d, amt, acc in (sides[:3], sides[3:]) if amt is not None and f.start <= d <= f.end
                  and accounts[acc].include_in_reports and (f.account_ids is None or acc in f.account_ids)]
        if inside:
            slot = left["card_repayments" if kind == "cc_payment" else "own_transfers"]
            slot[0] += max(inside)
            slot[1] += 1
    inv = investment_flows(s, f)

    # the statements behind the period, each checked against its bank's opening and closing balance
    stq = select(Statement).where(Statement.deleted_at.is_(None), Statement.period_start <= f.end,
                                  Statement.period_end >= f.start, Statement.account_id.in_(select(Account.id).where(Account.include_in_reports.is_(True))))
    if f.account_ids is not None:
        stq = stq.where(Statement.account_id.in_(f.account_ids))
    statements = sorted(s.scalars(stq).all(), key=lambda st: (accounts[st.account_id].name, st.period_start))
    checks = [{"statement_id": st.id, "account_id": st.account_id, "account": accounts[st.account_id].name,
               "account_type": accounts[st.account_id].account_type, "period_start": st.period_start.isoformat(),
               "period_end": st.period_end.isoformat(), "opening_minor": st.opening_balance_minor,
               "closing_minor": st.closing_balance_minor, "status": st.reconciliation_status, "records": st.record_count}
              for st in statements]
    # days of the period a tracked account has no statement for: its spending there is not counted yet
    gaps = []
    tracked = {st.account_id for st in s.scalars(select(Statement).where(
        Statement.deleted_at.is_(None), Statement.account_id.is_not(None), Statement.period_start.is_not(None)))}
    for acc_id in sorted(tracked, key=lambda i: accounts[i].name):
        acc = accounts[acc_id]
        if acc.is_archived or not acc.include_in_reports or (f.account_ids is not None and acc_id not in f.account_ids):
            continue
        spans = [(st.period_start, st.period_end) for st in statements if st.account_id == acc_id]
        day, run = f.start, None
        while day <= f.end:
            covered = any(p0 <= day <= p1 for p0, p1 in spans)
            if not covered and run is None:
                run = day
            if covered and run is not None:
                gaps.append({"account": acc.name, "account_type": acc.account_type, "start": run.isoformat(),
                             "end": (day - timedelta(days=1)).isoformat()})
                run = None
            day += timedelta(days=1)
        if run is not None:
            gaps.append({"account": acc.name, "account_type": acc.account_type, "start": run.isoformat(), "end": f.end.isoformat()})
    return {"in": side(FLOW_IN), "out": side(FLOW_OUT), "money_in_minor": money_in, "money_out_minor": money_out,
            "net_flow_minor": money_in - money_out,
            "not_counted": {"own_transfers_minor": left["own_transfers"][0], "own_transfers_count": left["own_transfers"][1],
                            "card_repayments_minor": left["card_repayments"][0], "card_repayments_count": left["card_repayments"][1],
                            "investment_buys_minor": sum(m["buys"] for m in inv.values()),
                            "investment_sales_minor": sum(m["sales"] for m in inv.values())},
            "statements": checks, "gaps": gaps}


def flow_totals(s: Session, f: Filters) -> dict:
    months = money_flow(s, f).values()
    return {k: sum(m[k] for m in months) for k in ("money_in_minor", "money_out_minor", "net_flow_minor")}


def monthly_series(s: Session, f: Filters) -> list[dict]:
    rows = s.execute(select(AnalyticLine.month,
                            func.sum(case((AnalyticLine.kind == "income", AnalyticLine.amount_minor), else_=0)),
                            func.sum(case((AnalyticLine.kind == "expense", AnalyticLine.amount_minor), else_=0)),
                            func.sum(case((AnalyticLine.is_provisional.is_(True), AnalyticLine.amount_minor), else_=0)))
                     .where(*_conds(f)).group_by(AnalyticLine.month)).all()
    data = {m: (int(i or 0), int(e or 0), int(p or 0)) for m, i, e, p in rows}
    flow = money_flow(s, f)
    out = []
    cur = date(f.start.year, f.start.month, 1)
    while cur <= f.end:
        ym = cur.strftime("%Y-%m")
        inc, exp, prov = data.get(ym, (0, 0, 0))
        rate = pct(inc - exp, inc)
        out.append({"month": ym, "income_minor": inc, "expense_minor": exp, "savings_minor": inc - exp,
                    "savings_rate": _s(rate), "provisional_minor": prov, "has_data": ym in data or ym in flow,
                    **flow.get(ym, {"money_in_minor": 0, "money_out_minor": 0, "net_flow_minor": 0})})
        cur = add_months(cur, 1)
    return out


def _cat_meta(s: Session) -> dict[int, Category]:
    return {c.id: c for c in s.scalars(select(Category)).all()}


def category_breakdown(s: Session, f: Filters, level: str = "parent", compare: Filters | None = None,
                       kind: str = "expense") -> list[dict]:
    col = AnalyticLine.parent_category_id if level == "parent" else AnalyticLine.category_id
    q = select(col, func.sum(AnalyticLine.amount_minor), func.count(func.distinct(AnalyticLine.transaction_id)),
               func.sum(AnalyticLine.gross_minor), func.sum(AnalyticLine.offset_minor)).where(*_conds(f, kind)).group_by(col)
    rows = s.execute(q).all()
    prev = {}
    if compare is not None:
        prev = {k: int(v or 0) for k, v, *_ in s.execute(
            select(col, func.sum(AnalyticLine.amount_minor)).where(*_conds(compare, kind)).group_by(col)).all()}
    meta = _cat_meta(s)
    total = sum(int(r[1] or 0) for r in rows)
    out = []
    for cid, amt, n, gross, offs in rows:
        amt = int(amt or 0)
        c = meta.get(cid)
        item = {"category_id": cid, "name": c.name if c else "Uncategorised", "name_zh": c.name_zh if c else "未分类",
                "color": c.color if c else "#9E9E9E", "icon": c.icon if c else None, "amount_minor": amt,
                "gross_minor": int(gross or 0), "offset_minor": int(offs or 0), "count": n,
                "share_pct": _s(pct(amt, total)) if total > 0 else None}
        if compare is not None:
            p = prev.get(cid, 0)
            item.update({"previous_minor": p, "change_minor": amt - p, "change_pct": _s(change_pct(amt, p))})
        out.append(item)
    out.sort(key=lambda x: -x["amount_minor"])
    return out


def merchant_breakdown(s: Session, f: Filters, limit: int = 20, order: str = "amount") -> list[dict]:
    q = (select(AnalyticLine.merchant_id, func.sum(AnalyticLine.amount_minor),
                func.count(func.distinct(AnalyticLine.transaction_id)), func.min(AnalyticLine.date), func.max(AnalyticLine.date))
         .where(*_conds(f, "expense")).group_by(AnalyticLine.merchant_id))
    rows = s.execute(q).all()
    names = {m.id: m for m in s.scalars(select(Merchant).where(Merchant.id.in_([r[0] for r in rows if r[0]] or [-1]))).all()}
    out = []
    for mid, amt, n, first, last in rows:
        m = names.get(mid)
        amt = int(amt or 0)
        out.append({"merchant_id": mid, "name": m.name if m else "Unknown", "amount_minor": amt, "count": n,
                    "avg_minor": amt // n if n else 0, "first_date": first.isoformat() if first else None,
                    "last_date": last.isoformat() if last else None})
    out.sort(key=lambda x: -(x["amount_minor"] if order == "amount" else x["count"]))
    return out[:limit]


def _txn_amounts(s: Session, f: Filters, kind: str = "expense") -> list[tuple]:
    """Per-transaction recognised amounts: (txn_id, date, amount, category, parent, merchant, exceptional, overseas, account)."""
    rows = s.execute(select(AnalyticLine.transaction_id, AnalyticLine.date, func.sum(AnalyticLine.amount_minor),
                            func.max(AnalyticLine.category_id), func.max(AnalyticLine.parent_category_id),
                            func.max(AnalyticLine.merchant_id), func.max(AnalyticLine.is_exceptional),
                            func.max(AnalyticLine.is_overseas), func.max(AnalyticLine.account_id))
                     .where(*_conds(f, kind)).group_by(AnalyticLine.transaction_id, AnalyticLine.date)).all()
    return [(r[0], r[1], int(r[2] or 0), r[3], r[4], r[5], bool(r[6]), bool(r[7]), r[8]) for r in rows]


def largest_transactions(s: Session, f: Filters, n: int = 10) -> list[dict]:
    rows = sorted(_txn_amounts(s, f), key=lambda r: -r[2])[:n]
    return _txn_rows(s, [r[0] for r in rows], {r[0]: r[2] for r in rows})


def _txn_rows(s: Session, ids: list[int], recognised: dict | None = None) -> list[dict]:
    if not ids:
        return []
    txns = {t.id: t for t in s.scalars(select(Transaction).where(Transaction.id.in_(ids))).all()}
    meta = _cat_meta(s)
    out = []
    for i in ids:
        t = txns.get(i)
        if not t:
            continue
        c = meta.get(t.category_id)
        out.append({"id": t.id, "date": t.txn_date.isoformat(), "description": t.description_raw,
                    "merchant": t.merchant.name if t.merchant else None, "amount_minor": t.amount_minor,
                    "currency": t.currency, "base_amount_minor": t.base_amount_minor,
                    "recognised_minor": (recognised or {}).get(i), "category": c.name if c else None,
                    "category_color": c.color if c else None, "account": t.account.name if t.account else None,
                    "txn_type": t.txn_type})
    return out


def daily_spending(s: Session, f: Filters, coverage_days: dict[date, str] | None = None, today: date | None = None) -> list[dict]:
    per = defaultdict(lambda: {"amount": 0, "count": 0, "largest": 0, "largest_id": None, "cats": defaultdict(int)})
    for tid, d, amt, cat, parent, *_ in _txn_amounts(s, f):
        p = per[d]
        p["amount"] += amt
        p["count"] += 1
        if amt > p["largest"]:
            p["largest"], p["largest_id"] = amt, tid
        p["cats"][parent or cat] += amt
    meta = _cat_meta(s)
    out = []
    d = f.start
    today = today or date.today()
    while d <= f.end:
        p = per.get(d)
        status = "future" if d > today else ((coverage_days or {}).get(d, "covered"))
        dom = max(p["cats"].items(), key=lambda kv: kv[1])[0] if p and p["cats"] else None
        out.append({"date": d.isoformat(), "amount_minor": p["amount"] if p else 0, "count": p["count"] if p else 0,
                    "largest_minor": p["largest"] if p else 0, "largest_txn_id": p["largest_id"] if p else None,
                    "dominant_category": meta[dom].name if dom in meta else None, "status": status})
        d += timedelta(days=1)
    return out


def attribution(s: Session, cur: Filters, prev: Filters, coverage_note: dict | None = None, level: str = "parent") -> dict:
    """Explain the change in spending between two periods. Contributions reconcile exactly to the total."""
    cur_rows = _txn_amounts(s, cur)
    prev_rows = _txn_amounts(s, prev)
    meta = _cat_meta(s)

    def by_cat(rows):
        d = defaultdict(lambda: {"amount": 0, "n": 0, "exceptional": 0, "merchants": set()})
        for tid, dt, amt, cat, parent, merch, exc, _o, _a in rows:
            k = cat if level == "leaf" else (parent or cat)
            d[k]["amount"] += amt
            if amt > 0:
                d[k]["n"] += 1
            if exc:
                d[k]["exceptional"] += amt
            d[k]["merchants"].add(merch)
        return d
    c, p = by_cat(cur_rows), by_cat(prev_rows)
    total_cur = sum(r[2] for r in cur_rows)
    total_prev = sum(r[2] for r in prev_rows)
    items = []
    for k in set(c) | set(p):
        a1, n1 = c[k]["amount"], c[k]["n"]
        a0, n0 = p[k]["amount"], p[k]["n"]
        delta = a1 - a0
        if delta == 0 and a1 == 0:
            continue
        avg0 = Decimal(a0) / n0 if n0 else Decimal(0)
        freq_eff = int(((n1 - n0) * avg0).quantize(Decimal(1), rounding=ROUND_HALF_UP)) if n0 else (a1 if n1 else 0)
        amt_eff = delta - freq_eff  # residual => exact reconciliation
        new_merchants = len(c[k]["merchants"] - p[k]["merchants"] - {None})
        cm = meta.get(k)
        items.append({"category_id": k, "name": cm.name if cm else "Uncategorised", "name_zh": (cm.name_zh or cm.name) if cm else "未分类",
                      "color": cm.color if cm else "#9E9E9E",
                      "current_minor": a1, "previous_minor": a0, "change_minor": delta,
                      "current_count": n1, "previous_count": n0,
                      "frequency_effect_minor": freq_eff, "average_amount_effect_minor": amt_eff,
                      "exceptional_current_minor": c[k]["exceptional"], "new_merchants": new_merchants,
                      "driver": _driver(n0, n1, freq_eff, amt_eff, c[k]["exceptional"], delta)})
    items.sort(key=lambda x: -abs(x["change_minor"]))
    total_delta = total_cur - total_prev
    assert sum(i["change_minor"] for i in items) == total_delta, "attribution must reconcile"
    offs_cur = s.scalar(select(func.coalesce(func.sum(AnalyticLine.offset_minor), 0)).where(*_conds(cur, "expense"))) or 0
    offs_prev = s.scalar(select(func.coalesce(func.sum(AnalyticLine.offset_minor), 0)).where(*_conds(prev, "expense"))) or 0
    # waterfall: previous -> top contributors -> other -> current
    top = items[:6]
    other = total_delta - sum(i["change_minor"] for i in top)
    steps = [{"label": i["name"], "value_minor": i["change_minor"], "category_id": i["category_id"]} for i in top]
    if other:
        steps.append({"label": "Other categories", "value_minor": other, "category_id": None})
    return {"current_total_minor": total_cur, "previous_total_minor": total_prev, "change_minor": total_delta,
            "change_pct": _s(change_pct(total_cur, total_prev)), "categories": items,
            "waterfall": {"start_minor": total_prev, "steps": steps, "end_minor": total_cur},
            "refund_timing": {"current_offsets_minor": int(offs_cur), "previous_offsets_minor": int(offs_prev),
                              "effect_minor": -(int(offs_cur) - int(offs_prev))},
            "coverage": coverage_note or {}}


def _driver(n0, n1, freq, amt, exceptional, delta) -> str:
    if n0 == 0 and n1 > 0:
        return "new spending this period"
    if n1 == 0 and n0 > 0:
        return "no spending this period"
    if exceptional and abs(exceptional) >= abs(delta) * 0.5 and delta > 0:
        return "exceptional purchases"
    if abs(freq) >= abs(amt):
        return "more frequent purchases" if freq > 0 else "fewer purchases"
    return "higher average purchase amount" if amt > 0 else "lower average purchase amount"


def category_detail(s: Session, f: Filters, category_id: int, prev: Filters) -> dict:
    ff = replace(f, category_ids=[category_id])
    rows = _txn_amounts(s, ff)
    amounts = sorted(r[2] for r in rows if r[2] > 0)
    tot = totals(s, ff)["expense_minor"]
    all_tot = totals(s, f)["expense_minor"]
    prev_tot = totals(s, replace(prev, category_ids=[category_id]))["expense_minor"]
    months = monthly_series(s, replace(ff, start=add_months(date(f.end.year, f.end.month, 1), -11)))
    days = (f.end - f.start).days + 1
    largest = max(rows, key=lambda r: r[2]) if rows else None
    smallest = min((r for r in rows if r[2] > 0), key=lambda r: r[2], default=None)
    return {"category_id": category_id, "total_minor": tot, "share_pct": _s(pct(tot, all_tot)), "count": len(amounts),
            "avg_minor": int(Decimal(sum(amounts)) / len(amounts)) if amounts else 0,
            "median_minor": int(statistics.median(amounts)) if amounts else 0,
            "largest": _txn_rows(s, [largest[0]])[0] if largest else None,
            "smallest": _txn_rows(s, [smallest[0]])[0] if smallest else None,
            "previous_minor": prev_tot, "change_minor": tot - prev_tot, "change_pct": _s(change_pct(tot, prev_tot)),
            "frequency_per_week": str((Decimal(len(amounts)) * 7 / days).quantize(Decimal("0.1"))) if days else "0",
            "trend": [{"month": m["month"], "amount_minor": m["expense_minor"]} for m in months],
            "top_merchants": merchant_breakdown(s, ff, 10),
            "subcategories": category_breakdown(s, ff, level="leaf", compare=replace(prev, category_ids=[category_id]))}


def behaviour(s: Session, f: Filters, recurring_merchant_ids: set[int] | None = None) -> dict:
    rows = _txn_amounts(s, f)
    meta = _cat_meta(s)
    accounts = {a.id: a for a in s.scalars(select(Account)).all()}
    dow = [0] * 7
    dow_n = [0] * 7
    dom = [0] * 31
    per_day = defaultdict(int)
    small_n = small_amt = large_n = large_amt = 0
    ess = disc = fixed = variable = unknown_ess = 0
    rec = nonrec = dom_amt = overseas = cash = card = other_pay = 0
    amounts = [r[2] for r in rows if r[2] > 0]
    p95 = sorted(amounts)[int(len(amounts) * 0.95)] if len(amounts) >= 20 else None
    for tid, d, amt, cat, parent, merch, exc, ovs, acc_id in rows:
        dow[d.weekday()] += amt
        dow_n[d.weekday()] += 1
        dom[d.day - 1] += amt
        per_day[d] += amt
        if 0 < amt < 1000:
            small_n += 1
            small_amt += amt
        if (p95 is not None and amt >= p95) or exc:
            large_n += 1
            large_amt += amt
        c = meta.get(cat)
        pc = meta.get(parent) if parent else None
        e = c.essential if c and c.essential is not None else (pc.essential if pc else None)
        fx = c.fixed if c and c.fixed is not None else (pc.fixed if pc else None)
        if e is True:
            ess += amt
        elif e is False:
            disc += amt
        else:
            unknown_ess += amt
        if fx:
            fixed += amt
        else:
            variable += amt
        if recurring_merchant_ids and merch in recurring_merchant_ids:
            rec += amt
        else:
            nonrec += amt
        if ovs:
            overseas += amt
        else:
            dom_amt += amt
        at = accounts.get(acc_id).account_type if accounts.get(acc_id) else None
        if at == "cash_wallet":
            cash += amt
        elif at == "credit_card":
            card += amt
        else:
            other_pay += amt
    days = (f.end - f.start).days + 1
    all_days = [f.start + timedelta(days=i) for i in range(days)]
    weekend_days = sum(1 for d in all_days if d.weekday() >= 5)
    weekday_days = days - weekend_days
    weekend = sum(dow[5:])
    weekday = sum(dow[:5])
    no_spend = sum(1 for d in all_days if per_day.get(d, 0) <= 0 and d <= date.today())
    daily_vals = sorted(per_day.values())
    high_threshold = daily_vals[int(len(daily_vals) * 0.9)] if len(daily_vals) >= 10 else None
    return {
        "weekday_total_minor": weekday, "weekend_total_minor": weekend,
        "weekday_daily_avg_minor": weekday // weekday_days if weekday_days else 0,
        "weekend_daily_avg_minor": weekend // weekend_days if weekend_days else 0,
        "by_day_of_week": [{"dow": i, "amount_minor": dow[i], "count": dow_n[i]} for i in range(7)],
        "by_day_of_month": [{"day": i + 1, "amount_minor": dom[i]} for i in range(31)],
        "no_spend_days": no_spend, "days": days,
        "high_spend_days": [{"date": d.isoformat(), "amount_minor": v} for d, v in sorted(per_day.items(), key=lambda kv: -kv[1])
                            if high_threshold is not None and v >= high_threshold][:10],
        "transactions": len(amounts), "avg_basket_minor": sum(amounts) // len(amounts) if amounts else 0,
        "small_frequent": {"threshold_minor": 1000, "count": small_n, "amount_minor": small_amt},
        "large_one_off": {"threshold_minor": p95, "count": large_n, "amount_minor": large_amt,
                          "note": None if p95 is not None else "Needs at least 20 transactions for a percentile threshold"},
        "essential_minor": ess, "discretionary_minor": disc, "unclassified_essential_minor": unknown_ess,
        "fixed_minor": fixed, "variable_minor": variable, "recurring_minor": rec, "non_recurring_minor": nonrec,
        "domestic_minor": dom_amt, "overseas_minor": overseas, "cash_minor": cash, "card_minor": card,
        "bank_and_other_minor": other_pay,
        "time_of_day": _time_of_day(s, f),
    }


def _time_of_day(s: Session, f: Filters) -> dict:
    rows = s.execute(select(Transaction.txn_time, AnalyticLine.amount_minor).join(
        AnalyticLine, AnalyticLine.transaction_id == Transaction.id).where(
        *_conds(f, "expense"), Transaction.has_time.is_(True), Transaction.txn_time.is_not(None))).all()
    if len(rows) < 10:
        return {"available": False, "reason": "Statements do not include reliable transaction times; "
                                              "time-of-day analysis is not shown (dates are never turned into times)."}
    buckets = defaultdict(int)
    for t, amt in rows:
        h = int(t[:2])
        buckets["night" if h < 6 else "morning" if h < 12 else "afternoon" if h < 18 else "evening"] += int(amt)
    return {"available": True, "buckets": dict(buckets), "transactions_with_time": len(rows)}


def normalised(s: Session, f: Filters, travel_ids: list[int], extra_exclude_cats: list[int] | None = None,
               extra_exclude_tags: list[int] | None = None) -> list[dict]:
    views = [
        ("actual", "Actual total spending", f, []),
        ("regular", "Regular lifestyle spending", replace(f, exclude_exceptional=True, exclude_reimbursable=True,
                                                            exclude_category_ids=f.exclude_category_ids + travel_ids),
         ["exceptional purchases", "reimbursable expenses", "travel"]),
        ("ex_travel", "Excluding travel", replace(f, exclude_category_ids=f.exclude_category_ids + travel_ids), ["travel"]),
        ("ex_exceptional", "Excluding exceptional purchases", replace(f, exclude_exceptional=True), ["exceptional purchases"]),
        ("ex_reimbursable", "Excluding reimbursable expenses", replace(f, exclude_reimbursable=True), ["reimbursable expenses"]),
    ]
    if extra_exclude_cats or extra_exclude_tags:
        views.append(("custom", "Excluding selected categories/tags",
                      replace(f, exclude_category_ids=f.exclude_category_ids + (extra_exclude_cats or []),
                              exclude_tag_ids=f.exclude_tag_ids + (extra_exclude_tags or [])), ["selected categories/tags"]))
    actual = totals(s, f)["expense_minor"]
    out = []
    for key, label, ff, excluded in views:
        tot = totals(s, ff)["expense_minor"]
        out.append({"key": key, "label": label, "expense_minor": tot, "excluded_minor": actual - tot, "excludes": excluded})
    return out


def income_analysis(s: Session, f: Filters) -> dict:
    by_type = {t: int(v or 0) for t, v in s.execute(select(AnalyticLine.txn_type, func.sum(AnalyticLine.amount_minor))
                                                     .where(*_conds(f, "income")).group_by(AnalyticLine.txn_type)).all()}
    series = monthly_series(s, f)
    incomes = [m["income_minor"] for m in series if m["has_data"]]
    mean = int(statistics.mean(incomes)) if incomes else 0
    cv = (Decimal(statistics.pstdev(incomes)) / Decimal(mean)).quantize(Decimal("0.01")) if len(incomes) >= 3 and mean > 0 else None
    sources = category_breakdown(s, f, level="leaf", kind="income")
    total_inc = sum(by_type.values())
    total_exp = totals(s, f)["expense_minor"]
    return {"by_type": [{"txn_type": k, "label": A.TXN_TYPES.get(k, {}).get("label", k), "amount_minor": v}
                        for k, v in sorted(by_type.items(), key=lambda kv: -kv[1])],
            "sources": sources, "monthly": series, "avg_monthly_income_minor": mean,
            "variability_cv": _s(cv), "variability_note": None if cv is not None else "Needs 3+ months of income data",
            "total_income_minor": total_inc, "total_expense_minor": total_exp, "net_savings_minor": total_inc - total_exp,
            "savings_rate": _s(pct(total_inc - total_exp, total_inc))}


CASH_ACCOUNT_TYPES = ("savings", "current", "cash_wallet", "digital_wallet", "fixed_deposit")


def cash_flow(s: Session, f: Filters) -> dict:
    """Cash basis on cash-type accounts only — separate from spending recognition (card purchases appear
    here only when the card is settled from a bank account)."""
    accs = s.scalars(select(Account.id).where(Account.account_type.in_(CASH_ACCOUNT_TYPES))).all()
    if f.account_ids is not None:
        accs = [a for a in accs if a in f.account_ids]
    rows = s.execute(select(Transaction.txn_type, Transaction.base_amount_minor, Transaction.txn_date)
                     .where(*report_conditions(f), Transaction.account_id.in_(accs),
                            Transaction.txn_date >= f.start, Transaction.txn_date <= f.end,
                            Transaction.base_amount_minor.is_not(None))).all()
    classes = defaultdict(lambda: {"in": 0, "out": 0})
    received = paid = 0
    for ttype, amt, _d in rows:
        cls = A.cash_flow_class(ttype)
        if ttype == A.CC_PAYMENT:
            cls = "card_settlement"
        if amt >= 0:
            classes[cls]["in"] += amt
            received += amt
        else:
            classes[cls]["out"] += -amt
            paid += -amt
    monthly = defaultdict(lambda: {"in": 0, "out": 0})
    for _t, amt, d in rows:
        k = d.strftime("%Y-%m")
        monthly[k]["in" if amt >= 0 else "out"] += abs(amt)
    return {"cash_received_minor": received, "cash_paid_minor": paid, "net_cash_flow_minor": received - paid,
            "by_class": {k: {"in_minor": v["in"], "out_minor": v["out"], "net_minor": v["in"] - v["out"]} for k, v in classes.items()},
            "monthly": [{"month": k, "in_minor": v["in"], "out_minor": v["out"], "net_minor": v["in"] - v["out"]}
                        for k, v in sorted(monthly.items())],
            "accounts_included": len(accs),
            "explanation": "Cash flow counts money entering/leaving bank, cash and wallet accounts. Credit card purchases "
                           "are spending when made, but affect cash only when the card bill is paid (card settlement). "
                           "Transfers between your own accounts move cash without changing net worth."}
