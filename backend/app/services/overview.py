"""Wealth overview: what every account, card and holding is worth, the grand total, and how much each
account or card spent in a period. Pure reads over existing calculations (balances, FIFO holdings,
recognised spending in analytic_lines), grouped the way a person thinks about their money: by bank,
then investments."""
from __future__ import annotations

from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal

from sqlalchemy import case, func, select
from sqlalchemy.orm import Session

from app import accounting as A
from app.models import AnalyticLine, Account, Category, ExtractedRecord, Holding, Institution, Statement, Transaction
from app.services import analytics as AN
from app.services import wealth
from app.services.settings import base_currency

SPEND_MONTHS = 12


def _account_row(s: Session, a: Account, as_of: date, base: str) -> dict:
    v = wealth.account_value(s, a, as_of)
    bal = v.get("balance_minor")
    base_val = wealth._to_base(s, bal, a.currency, base, as_of) if bal is not None else None
    meta = A.ACCOUNT_TYPES.get(a.account_type, {})
    liability = A.is_liability_type(a.account_type)
    owed = -base_val if (liability and base_val is not None and base_val < 0) else 0
    return {
        "account_id": a.id, "name": a.name, "type": a.account_type, "group": meta.get("group") or "other",
        "liability": liability, "currency": a.currency, "last4": a.number_last4, "color": a.color,
        "institution_id": a.institution_id, "balance_minor": bal, "base_minor": base_val,
        "known_date": v.get("known_date"), "estimated": bool(v.get("estimated")), "stale": bool(v.get("stale")),
        "basis": v.get("basis"), "include_in_net_worth": a.include_in_net_worth,
        "credit_limit_minor": a.credit_limit_minor, "owed_minor": owed,
        "available_credit_minor": (a.credit_limit_minor - owed) if (liability and a.credit_limit_minor) else None,
    }


def _card_bill(s: Session, a: Account, today: date) -> dict | None:
    """The latest card statement as a bill: what it asked for, when, and what has been paid since."""
    st = s.scalar(select(Statement).where(Statement.account_id == a.id, Statement.deleted_at.is_(None),
                                          Statement.closing_balance_minor.is_not(None),
                                          func.coalesce(Statement.statement_date, Statement.period_end) <= today)
                  .order_by(Statement.statement_date.desc().nulls_last(), Statement.period_end.desc(), Statement.id.desc()))
    if st is None:
        return None
    card = (st.detected or {}).get("card") or {}
    stmt_date = st.statement_date or st.period_end
    owed = max(-(st.closing_balance_minor or 0), 0)
    credits = 0
    if stmt_date is not None:
        credits = int(s.scalar(select(func.coalesce(func.sum(Transaction.amount_minor), 0)).where(
            Transaction.account_id == a.id, Transaction.deleted_at.is_(None), Transaction.amount_minor > 0,
            Transaction.txn_date > stmt_date, Transaction.txn_date <= today)) or 0)
    remaining = max(owed - credits, 0)
    due = date.fromisoformat(card["payment_due_date"]) if card.get("payment_due_date") else None
    minimum = int(Decimal(card["minimum_payment"]) * 100) if card.get("minimum_payment") else None
    if owed == 0:
        status = "nothing_due"
    elif remaining == 0:
        status = "paid"
    elif due is not None and today > due:
        covered = s.scalar(select(Statement.id).where(Statement.account_id == a.id,
            Statement.deleted_at.is_(None), Statement.period_start <= due, Statement.period_end >= due,
            Statement.period_end <= today))
        status = "overdue" if covered else "unverified"
    else:
        status = "due"
    # How the bill is made up, from the statement's own rows: previous balance + new charges - payments/credits.
    breakdown = None
    if st.opening_balance_minor is not None:
        charges, credited = s.execute(select(
            func.coalesce(func.sum(case((Transaction.amount_minor < 0, -Transaction.amount_minor), else_=0)), 0),
            func.coalesce(func.sum(case((Transaction.amount_minor > 0, Transaction.amount_minor), else_=0)), 0))
            .join(ExtractedRecord, ExtractedRecord.transaction_id == Transaction.id)
            .where(ExtractedRecord.statement_id == st.id, Transaction.deleted_at.is_(None))).one()
        previous = -st.opening_balance_minor
        if previous + int(charges) - int(credited) == -st.closing_balance_minor:
            breakdown = {"previous_minor": previous, "charges_minor": int(charges), "credits_minor": int(credited)}
    return {"statement_id": st.id, "statement_date": stmt_date.isoformat() if stmt_date else None, "breakdown": breakdown,
            "period_start": st.period_start.isoformat() if st.period_start else None,
            "period_end": st.period_end.isoformat() if st.period_end else None,
            "statement_balance_minor": st.closing_balance_minor, "owed_minor": owed, "paid_since_minor": min(credits, owed),
            "remaining_minor": remaining, "minimum_payment_minor": minimum,
            "due_date": due.isoformat() if due else None, "days_to_due": (due - today).days if due else None,
            "shared_limit": bool(card.get("shared")), "status": status}


def _coverage(s: Session, a: Account) -> dict:
    """How far the imported statements reach for this account."""
    first, last, n = s.execute(select(func.min(Statement.period_start), func.max(Statement.period_end), func.count(Statement.id))
                               .where(Statement.account_id == a.id, Statement.deleted_at.is_(None))).one()
    last_txn = s.scalar(select(func.max(Transaction.txn_date)).where(Transaction.account_id == a.id,
                                                                    Transaction.deleted_at.is_(None)))
    return {"statements": int(n or 0), "first_date": first.isoformat() if first else None,
            "last_date": last.isoformat() if last else None, "last_txn_date": last_txn.isoformat() if last_txn else None}


def outdated_statements(s: Session) -> list[dict]:
    """Statements read by an older parser whose original file is kept, so they can be re-read in place."""
    from app.importing.statement_parser import PARSER_VERSION

    def ver(v: str | None) -> tuple:
        try:
            return tuple(int(x) for x in (v or "0").split("."))
        except ValueError:
            return (0,)
    rows = s.scalars(select(Statement).where(Statement.deleted_at.is_(None), Statement.stored_path.is_not(None),
                                             Statement.parser_name.like("layout:%"),
                                             Statement.status.in_(("finalised", "review")))).all()
    out = []
    for st in rows:
        if ver(st.parser_version) < ver(PARSER_VERSION):
            out.append({"statement_id": st.id, "file_name": st.file_name, "account_id": st.account_id,
                        "account_name": st.account.name if st.account else None})
    return out


def _daily(s: Session, f: AN.Filters) -> list[list]:
    rows = s.execute(select(AnalyticLine.date, func.sum(AnalyticLine.amount_minor))
                     .where(*AN._conds(f, "expense")).group_by(AnalyticLine.date)).all()
    return sorted([[d.isoformat(), int(v or 0)] for d, v in rows])


def _holding_row(s: Session, pos: dict, base: str, as_of: date) -> dict:
    mv = pos.get("market_value_base_minor")
    if mv is None and pos.get("market_value_minor") is not None:
        mv = wealth._to_base(s, pos["market_value_minor"], pos["currency"], base, as_of)
    cost = pos.get("cost_basis_base_minor")
    if cost is None and pos.get("cost_basis_minor") is not None:
        cost = wealth._to_base(s, pos["cost_basis_minor"], pos["currency"], base, as_of)
    gain = (mv - cost) if (mv is not None and cost is not None and pos.get("cost_basis_known")) else None
    platform = None
    if pos.get("account_id"):
        acc = s.get(Account, pos["account_id"])
        if acc is not None:
            platform = acc.institution.name if acc.institution else acc.name
    return {
        "holding_id": pos["holding_id"], "name": pos["name"], "asset_class": pos["asset_class"], "currency": pos["currency"],
        "units": pos["quantity"], "price": pos.get("price"), "price_date": pos.get("price_date"),
        "stale_price": bool(pos.get("stale_price")), "market_value_minor": mv, "cost_minor": cost, "gain_minor": gain,
        "gain_pct": str((Decimal(gain) * 100 / Decimal(cost)).quantize(Decimal("0.01"))) if (gain is not None and cost) else None,
        "account_id": pos.get("account_id"), "platform": platform,
    }


def _spending(s: Session, f: AN.Filters, prev: AN.Filters, months_from: date) -> tuple[dict, dict, dict, dict]:
    def by_account(ff: AN.Filters) -> dict[int, tuple[int, int]]:
        rows = s.execute(select(AnalyticLine.account_id, func.coalesce(func.sum(AnalyticLine.amount_minor), 0),
                                func.count(func.distinct(AnalyticLine.transaction_id)))
                         .where(*AN._conds(ff, "expense")).group_by(AnalyticLine.account_id)).all()
        return {int(a): (int(v or 0), int(n or 0)) for a, v, n in rows}

    cur, before = by_account(f), by_account(prev)
    cat_key = func.coalesce(AnalyticLine.parent_category_id, AnalyticLine.category_id)
    top: dict[int, tuple[int | None, int]] = {}
    for acc_id, cat_id, amount in s.execute(
            select(AnalyticLine.account_id, cat_key, func.sum(AnalyticLine.amount_minor))
            .where(*AN._conds(f, "expense")).group_by(AnalyticLine.account_id, cat_key)).all():
        amount = int(amount or 0)
        if amount > 0 and amount > top.get(int(acc_id), (None, 0))[1]:
            top[int(acc_id)] = (cat_id, amount)
    series: dict[int, dict[str, int]] = defaultdict(dict)
    sf = f.shifted(months_from, f.end)
    for acc_id, month, amount in s.execute(
            select(AnalyticLine.account_id, AnalyticLine.month, func.sum(AnalyticLine.amount_minor))
            .where(*AN._conds(sf, "expense")).group_by(AnalyticLine.account_id, AnalyticLine.month)).all():
        series[int(acc_id)][month] = int(amount or 0)
    return cur, before, top, series


def overview(s: Session, f: AN.Filters, prev: AN.Filters, today: date) -> dict:
    base = base_currency(s)
    nw = wealth.net_worth(s, today)
    history = wealth.net_worth_history(s, 12, today)
    # A month-on-month change only means something when last month knew the same balances as today: an account
    # whose first statement arrived this month would otherwise show its whole balance as "growth".
    prev_nw = (history[-2]["net_worth_minor"]
               if len(history) >= 2 and history[-2]["unknown"] <= len(nw["unknown_balances"]) else None)

    accounts = s.scalars(select(Account).where(Account.is_archived.is_(False)).order_by(Account.id)).all()
    institutions = {i.id: i for i in s.scalars(select(Institution)).all()}
    rows = {a.id: _account_row(s, a, today, base) for a in accounts}

    # Spending per account
    first_month = AN.add_months(date(f.end.year, f.end.month, 1), -(SPEND_MONTHS - 1))
    months = [AN.add_months(first_month, i).strftime("%Y-%m") for i in range(SPEND_MONTHS)]
    cur, before, top, series = _spending(s, f, prev, first_month)
    cats = {c.id: c for c in s.scalars(select(Category)).all()}

    groups: dict[str, dict] = {}

    def group(key: str, kind: str, name: str, code: str | None = None, color: str | None = None) -> dict:
        if key not in groups:
            groups[key] = {"key": key, "kind": kind, "name": name, "code": code, "color": color, "accounts": [],
                           "holdings": [], "total_minor": 0, "assets_minor": 0, "liabilities_minor": 0, "unknown": 0,
                           "spend_minor": 0, "spend_prev_minor": 0}
        return groups[key]

    for a in accounts:
        r = rows[a.id]
        spend, count = cur.get(a.id, (0, 0))
        r["spend_minor"], r["spend_count"] = spend, count
        r["spend_prev_minor"] = before.get(a.id, (0, 0))[0]
        r["spend_series"] = [series.get(a.id, {}).get(m, 0) for m in months]
        cat_id, cat_amount = top.get(a.id, (None, 0))
        c = cats.get(cat_id) if cat_id else None
        r["top_category"] = ({"id": c.id, "name": c.name, "name_zh": c.name_zh, "color": c.color, "amount_minor": cat_amount}
                             if c else None)
        inst = institutions.get(a.institution_id) if a.institution_id else None
        r["coverage"] = _coverage(s, a)
        r["bill"] = _card_bill(s, a, today) if a.account_type == "credit_card" else None
        r["institution"] = inst.name if inst else None
        r["institution_code"] = inst.code if inst else None
        if r["group"] == "investment":
            g = group("investments", "investments", "Investments")
        elif r["group"] == "cpf":
            g = group("cpf", "cpf", "CPF", "cpf")
        elif inst is not None:
            g = group(f"inst:{inst.id}", "institution", inst.name, inst.code, inst.color)
        else:
            g = group("other", "other", "Other accounts")
        g["accounts"].append(r)
        g["spend_minor"] += spend
        g["spend_prev_minor"] += r["spend_prev_minor"]
        if not a.include_in_net_worth:
            continue
        if r["base_minor"] is None:
            g["unknown"] += 1
            continue
        g["total_minor"] += r["base_minor"]
        if r["base_minor"] >= 0:
            g["assets_minor"] += r["base_minor"]
        else:
            g["liabilities_minor"] += -r["base_minor"]

    # Holdings: standalone ones are valued on their own; others are inside an investment account's balance.
    for pos in nw.get("holdings", []):
        g = group("investments", "investments", "Investments")
        h = _holding_row(s, pos, base, today)
        g["holdings"].append(h)
        if h["market_value_minor"] is None:
            g["unknown"] += 1
        else:
            g["total_minor"] += h["market_value_minor"]
            g["assets_minor"] += h["market_value_minor"]
    for acc in groups.get("investments", {}).get("accounts", []):
        acc["holdings"] = []
        for h in s.scalars(select(Holding).where(Holding.account_id == acc["account_id"], Holding.is_archived.is_(False))).all():
            pos = wealth.holding_position(s, h, today)
            acc["holdings"].append(_holding_row(s, pos, base, today))
    if "investments" in groups:
        inv = groups["investments"]
        held = [h for h in inv["holdings"] if h["cost_minor"] is not None and h["market_value_minor"] is not None]
        inv["cost_minor"] = sum(h["cost_minor"] for h in held)
        inv["gain_minor"] = sum(h["gain_minor"] or 0 for h in held) if held else None

    order = {"institution": 0, "other": 1, "investments": 2, "cpf": 3}
    ordered = sorted(groups.values(), key=lambda g: (order[g["kind"]], -abs(g["total_minor"]), g["name"]))
    for g in ordered:
        g["accounts"].sort(key=lambda r: (r["liability"], r["type"], r["name"]))
        g["holdings"].sort(key=lambda h: -(h["market_value_minor"] or 0))

    spenders = [r for r in rows.values() if r["spend_minor"] or r["spend_prev_minor"] or r["type"] == "credit_card"]
    spenders.sort(key=lambda r: (-r["spend_minor"], -r["spend_prev_minor"], r["name"]))
    cash = sum(r["base_minor"] for r in rows.values()
               if r["include_in_net_worth"] and r["group"] == "cash" and r["base_minor"] is not None)
    return {
        "as_of": today.isoformat(), "base_currency": base,
        "period": {"start": f.start.isoformat(), "end": f.end.isoformat(), "prev_start": prev.start.isoformat(),
                   "prev_end": prev.end.isoformat()},
        "totals": {
            "net_worth_minor": nw["net_worth_minor"], "assets_minor": nw["assets_minor"],
            "liabilities_minor": nw["liabilities_minor"], "cash_minor": cash, "investments_minor": nw["investments_minor"],
            "cpf_minor": nw["cpf_minor"], "cards_owed_minor": nw["credit_card_outstanding_minor"],
            "loans_minor": nw["loans_minor"], "complete": nw["complete"], "unknown": nw["unknown_balances"],
            "change_vs_last_month_minor": nw["net_worth_minor"] - prev_nw if prev_nw is not None else None,
        },
        "groups": ordered,
        "spending": {
            "total_minor": sum(v for v, _ in cur.values()), "prev_total_minor": sum(v for v, _ in before.values()),
            "months": months, "by_account": [{k: r[k] for k in (
                "account_id", "name", "type", "liability", "last4", "institution", "institution_code", "color",
                "spend_minor", "spend_prev_minor", "spend_count", "spend_series", "top_category", "credit_limit_minor",
                "owed_minor", "bill", "coverage")} for r in spenders],
            "daily": _daily(s, f), "daily_prev": _daily(s, prev),
        },
        "outdated_statements": outdated_statements(s),
        "suggested_period": suggested_period(list(rows.values()), today),
        "history": [{"date": h["date"], "net_worth_minor": h["net_worth_minor"], "complete": h["complete"]} for h in history],
    }


def suggested_period(rows: list[dict], today: date) -> dict | None:
    """The latest month every account with statements is covered for. Statements arrive monthly, so the
    current month is usually still empty; this is the month worth opening on."""
    reach = [(r["coverage"]["last_date"], r["name"]) for r in rows
             if r["coverage"]["statements"] and r["include_in_net_worth"] and r["coverage"]["last_date"]]
    if not reach:
        return None
    through, who = min(reach)
    d = date.fromisoformat(through)
    month_end = AN.add_months(date(d.year, d.month, 1), 1) - timedelta(days=1)
    start = date(d.year, d.month, 1) if (d >= month_end or d >= today) else AN.add_months(date(d.year, d.month, 1), -1)
    end = AN.add_months(start, 1) - timedelta(days=1)
    latest = max(x for x, _ in reach)
    return {"start": start.isoformat(), "end": end.isoformat(), "covered_through": through, "limited_by": who,
            "latest_statement_end": latest}


def effective_periods(f: AN.Filters, today: date) -> tuple[AN.Filters, AN.Filters]:
    """Current period clipped to today and the matching earlier period (same number of elapsed days for a
    month in progress, otherwise the previous period of equal length)."""
    eff_end = min(f.end, today) if f.start <= today else f.end
    cur = f.shifted(f.start, eff_end)
    month_like = f.start.day == 1
    if month_like:
        span = (f.end.year - f.start.year) * 12 + f.end.month - f.start.month + 1
        ps = AN.add_months(f.start, -span)
        pe = min(ps + (eff_end - f.start), f.start - timedelta(days=1))
    else:
        days = (eff_end - f.start).days + 1
        ps, pe = f.start - timedelta(days=days), f.start - timedelta(days=1)
    return cur, f.shifted(ps, pe)
