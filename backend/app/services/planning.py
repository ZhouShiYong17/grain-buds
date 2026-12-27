"""Budgets, recurring payment detection, goals, forecasting."""
from __future__ import annotations

import calendar
import statistics
from collections import defaultdict
from dataclasses import replace
from datetime import date, timedelta
from decimal import Decimal

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app import accounting as A
from app.models import (
    Account, AccountBalanceSnapshot, AnalyticLine, Budget, Category, Goal, GoalAccount, Merchant, RecurringOccurrence,
    RecurringPattern, Transaction, utcnow,
)
from app.money import pct
from app.services.analytics import Filters, add_months, totals

# ------------------------------------------------------------------------------ budgets


def budget_period(b: Budget, today: date) -> tuple[date, date]:
    if b.period_type == "weekly":
        start = today - timedelta(days=today.weekday())
        return start, start + timedelta(days=6)
    if b.period_type == "annual":
        return date(today.year, 1, 1), date(today.year, 12, 31)
    if b.period_type in ("custom", "event"):
        return b.start_date or today, b.end_date or today
    return date(today.year, today.month, 1), date(today.year, today.month, calendar.monthrange(today.year, today.month)[1])


def _budget_filters(b: Budget, start: date, end: date, base: Filters | None) -> Filters:
    f = Filters(start=start, end=end, account_ids=base.account_ids if base else None,
                confirmed_only=base.confirmed_only if base else False)
    if b.scope == "category" and b.category_id:
        f.category_ids = [b.category_id]
    if b.scope == "tag" and b.tag_id:
        f.tag_ids = [b.tag_id]
    return f


def budget_status(s: Session, b: Budget, today: date, base: Filters | None = None) -> dict:
    start, end = budget_period(b, today)
    spent = totals(s, _budget_filters(b, start, end, base))["expense_minor"]
    amount = b.amount_minor
    rollover_minor = 0
    if b.rollover and b.period_type == "monthly":
        ps, pe = add_months(start, -1), start - timedelta(days=1)
        prev_spent = totals(s, _budget_filters(b, ps, pe, base))["expense_minor"]
        if b.created_at.date() <= pe:
            rollover_minor = max(0, amount - prev_spent)
    available = amount + rollover_minor
    total_days = (end - start).days + 1
    eff = min(max(today, start), end)
    elapsed = (eff - start).days + 1 if today >= start else 0
    remaining_days = max(0, (end - max(today, start)).days + (0 if today > end else 1)) if today <= end else 0
    remaining = available - spent
    projected = int(Decimal(spent) * total_days / elapsed) if elapsed > 0 and today <= end else spent
    used = pct(spent, available) if available > 0 else None
    warn = b.warn_threshold_pct or 80
    if spent > available:
        status = "exceeded"
    elif projected > available and elapsed >= 5:
        status = "likely_to_exceed"
    elif used is not None and used >= warn:
        status = "approaching_limit"
    else:
        status = "on_track"
    return {"id": b.id, "name": b.name, "scope": b.scope, "category_id": b.category_id, "tag_id": b.tag_id,
            "period_type": b.period_type, "period_start": start.isoformat(), "period_end": end.isoformat(),
            "amount_minor": amount, "rollover_minor": rollover_minor, "available_minor": available, "spent_minor": spent,
            "remaining_minor": remaining, "used_pct": str(used) if used is not None else None,
            "remaining_days": remaining_days, "daily_available_minor": remaining // remaining_days if remaining_days and remaining > 0 else 0,
            "projected_minor": projected, "expected_overspend_minor": max(0, projected - available), "status": status,
            "warn_threshold_pct": warn, "rollover": b.rollover, "is_active": b.is_active}


def budget_history(s: Session, b: Budget, months: int = 6, today: date | None = None) -> list[dict]:
    today = today or date.today()
    out = []
    for i in range(months, 0, -1):
        ms = add_months(date(today.year, today.month, 1), -i)
        me = add_months(ms, 1) - timedelta(days=1)
        spent = totals(s, _budget_filters(b, ms, me, None))["expense_minor"]
        out.append({"month": ms.strftime("%Y-%m"), "spent_minor": spent, "amount_minor": b.amount_minor,
                    "over": spent > b.amount_minor})
    return out


def overlapping_budget_warning(s: Session) -> list[str]:
    """Category budgets and a total budget are independent views; their sum is never added together."""
    warns = []
    bs = s.scalars(select(Budget).where(Budget.is_active.is_(True), Budget.period_type == "monthly")).all()
    total = [b for b in bs if b.scope == "total"]
    cats = [b for b in bs if b.scope == "category"]
    if total and cats:
        csum = sum(b.amount_minor for b in cats)
        if csum > total[0].amount_minor:
            warns.append("Category budgets add up to more than your total monthly budget.")
    parents = {c.id: c.parent_id for c in s.scalars(select(Category)).all()}
    ids = {b.category_id for b in cats}
    for b in cats:
        if parents.get(b.category_id) in ids:
            warns.append("A subcategory budget overlaps its parent category budget; spending counts toward both views "
                         "but totals are never double counted.")
            break
    return warns


def suggest_budgets(s: Session, today: date) -> list[dict]:
    """Median of the last 3 complete months per top-level category (rounded up to SGD 10). Not activated."""
    sugg = []
    months = [add_months(date(today.year, today.month, 1), -i) for i in (1, 2, 3)]
    per = defaultdict(list)
    for ms in months:
        me = add_months(ms, 1) - timedelta(days=1)
        rows = s.execute(select(AnalyticLine.parent_category_id, func.sum(AnalyticLine.amount_minor)).where(
            AnalyticLine.kind == "expense", AnalyticLine.date >= ms, AnalyticLine.date <= me,
            AnalyticLine.is_excluded.is_(False), AnalyticLine.is_exceptional.is_(False))
            .group_by(AnalyticLine.parent_category_id)).all()
        got = {k: int(v or 0) for k, v in rows}
        for k in set(got) | set(per):
            per[k].append(got.get(k, 0))
    cats = {c.id: c for c in s.scalars(select(Category)).all()}
    for cid, vals in per.items():
        vals = (vals + [0, 0, 0])[:3]
        med = int(statistics.median(vals))
        if med <= 0 or cid not in cats:
            continue
        rounded = ((med + 999) // 1000) * 1000
        sugg.append({"category_id": cid, "name": cats[cid].name, "suggested_minor": rounded, "median_minor": med,
                     "basis": "median of the last 3 complete months, excluding exceptional purchases"})
    sugg.sort(key=lambda x: -x["suggested_minor"])
    return sugg


# ------------------------------------------------------------------------------ recurring detection
FREQS = [("weekly", 7, 2), ("fortnightly", 14, 3), ("monthly", 30, 5), ("quarterly", 91, 10),
         ("half_yearly", 182, 15), ("annual", 365, 20)]
SUBSCRIPTION_CATS = ("subscriptions", "utilities", "insurance")


def detect_recurring(s: Session, today: date | None = None) -> dict:
    """Group outflows by merchant; recurring if intervals are regular and amounts stable. Frequent but irregular
    purchases (coffee, groceries) are rejected by the interval-regularity test."""
    today = today or date.today()
    since = add_months(today, -24)
    rows = s.execute(select(Transaction.id, Transaction.merchant_id, Transaction.txn_date, Transaction.base_amount_minor,
                            Transaction.account_id, Transaction.category_id, Transaction.currency, Transaction.txn_type)
                     .where(Transaction.deleted_at.is_(None), Transaction.amount_minor < 0, Transaction.txn_date >= since,
                            Transaction.merchant_id.is_not(None), Transaction.base_amount_minor.is_not(None),
                            Transaction.txn_type.in_((A.EXPENSE, A.FEE, A.TAX, A.TRANSFER_EXTERNAL, A.LOAN_REPAYMENT,
                                                      A.INVESTMENT_BUY)))).all()
    groups = defaultdict(list)
    for r in rows:
        groups[r.merchant_id].append(r)
    cats = {c.id: c for c in s.scalars(select(Category)).all()}
    found = updated = 0
    for mid, items in groups.items():
        items.sort(key=lambda r: r.txn_date)
        if len(items) < 3:
            continue
        # one charge per period: collapse same-day duplicates
        dates = sorted({r.txn_date for r in items})
        if len(dates) < 3:
            continue
        gaps = [(b - a).days for a, b in zip(dates, dates[1:])]
        med_gap = statistics.median(gaps)
        freq = next(((n, d) for n, d, tol in FREQS if abs(med_gap - d) <= tol), None)
        if freq is None:
            continue
        name, days = freq
        tol = next(t for n, d, t in FREQS if n == name)
        regular = sum(1 for g in gaps if abs(g - days) <= tol * 1.6) / len(gaps)
        if regular < 0.7:
            continue
        per_day = len(items) / max(1, (dates[-1] - dates[0]).days)
        if name == "weekly" and per_day > 0.3:
            continue  # very frequent purchases are not a subscription
        amounts = [-r.base_amount_minor for r in items]
        med_amt = int(statistics.median(amounts))
        stable = sum(1 for a in amounts if abs(a - med_amt) <= max(med_amt * 0.15, 200)) / len(amounts)
        if stable < 0.6:
            continue
        conf = round(min(0.95, 0.4 + 0.1 * min(len(dates), 6) + 0.2 * (regular - 0.7) / 0.3 + 0.1 * stable), 2)
        last = items[-1]
        next_date = dates[-1] + timedelta(days=days if name != "monthly" else 0)
        if name == "monthly":
            next_date = add_months(dates[-1], 1)
        elif name == "quarterly":
            next_date = add_months(dates[-1], 3)
        elif name == "half_yearly":
            next_date = add_months(dates[-1], 6)
        elif name == "annual":
            next_date = add_months(dates[-1], 12)
        active = (today - dates[-1]).days <= days * 1.8 + tol
        cat = cats.get(last.category_id)
        parent_key = (cats.get(cat.parent_id).key if cat and cat.parent_id and cats.get(cat.parent_id) else (cat.key if cat else ""))
        is_sub = parent_key in SUBSCRIPTION_CATS
        price_change = None
        if len(amounts) >= 2 and amounts[-1] != amounts[-2] and abs(amounts[-1] - amounts[-2]) > max(50, amounts[-2] * 0.02):
            price_change = {"from_minor": amounts[-2], "to_minor": amounts[-1], "date": dates[-1].isoformat()}
        key = f"m{mid}:a{last.account_id}"
        p = s.scalar(select(RecurringPattern).where(RecurringPattern.key == key))
        m = s.get(Merchant, mid)
        if p is None:
            p = RecurringPattern(key=key, name=m.name if m else "Recurring payment", merchant_id=mid, account_id=last.account_id,
                                 frequency=name, interval_days=days, typical_amount_minor=med_amt, created_by="auto")
            s.add(p)
            found += 1
        elif p.status == "dismissed":
            continue
        else:
            updated += 1
        p.category_id, p.frequency, p.interval_days = last.category_id, name, days
        p.typical_amount_minor, p.last_amount_minor = med_amt, amounts[-1]
        p.last_date, p.next_expected_date, p.occurrences = dates[-1], next_date, len(dates)
        p.confidence, p.is_active, p.is_subscription, p.price_change = conf, active, is_sub, price_change
        if not active and p.status != "confirmed":
            p.status = "inactive"
        elif p.status == "inactive" and active:
            p.status = "inferred"
        s.flush()
        s.query(RecurringOccurrence).filter(RecurringOccurrence.pattern_id == p.id).delete()
        for r in items:
            s.add(RecurringOccurrence(pattern_id=p.id, transaction_id=r.id, occurred_on=r.txn_date,
                                      amount_minor=-r.base_amount_minor))
    # patterns whose merchant has disappeared
    for p in s.scalars(select(RecurringPattern).where(RecurringPattern.is_active.is_(True))).all():
        if p.last_date and (today - p.last_date).days > p.interval_days * 2 + 10:
            p.is_active = False
            if p.status == "inferred":
                p.status = "inactive"
    s.flush()
    return {"new": found, "updated": updated}


def monthly_equivalent(p: RecurringPattern) -> int:
    factor = {"weekly": Decimal("52") / 12, "fortnightly": Decimal("26") / 12, "monthly": Decimal(1),
              "quarterly": Decimal(1) / 3, "half_yearly": Decimal(1) / 6, "annual": Decimal(1) / 12}.get(
        p.frequency, Decimal(30) / Decimal(max(p.interval_days, 1)))
    return int(Decimal(p.typical_amount_minor) * factor)


RECURRING_GROUPS = {A.INVESTMENT_BUY: "investment", A.TRANSFER_EXTERNAL: "transfer", A.LOAN_REPAYMENT: "loan"}


def _recurring_groups(s: Session) -> dict[int, str]:
    """merchant_id -> 'expense' | 'investment' | 'transfer' | 'loan', from the type of the merchant's latest outflow."""
    latest = {}
    for mid, ttype, d, tid in s.execute(select(Transaction.merchant_id, Transaction.txn_type, Transaction.txn_date, Transaction.id)
                                        .where(Transaction.deleted_at.is_(None), Transaction.amount_minor < 0,
                                               Transaction.merchant_id.in_(select(RecurringPattern.merchant_id)))).all():
        if mid not in latest or (d, tid) > latest[mid][0]:
            latest[mid] = ((d, tid), ttype)
    return {mid: RECURRING_GROUPS.get(ttype, "expense") for mid, (_k, ttype) in latest.items()}


def recurring_list(s: Session) -> list[dict]:
    cats = {c.id: c for c in s.scalars(select(Category)).all()}
    groups = _recurring_groups(s)
    out = []
    for p in s.scalars(select(RecurringPattern).where(RecurringPattern.status != "dismissed")
                       .order_by(RecurringPattern.is_active.desc(), RecurringPattern.typical_amount_minor.desc())).all():
        mo = monthly_equivalent(p)
        c = cats.get(p.category_id)
        out.append({"id": p.id, "name": p.name, "merchant_id": p.merchant_id, "category": c.name if c else None,
                    "category_id": p.category_id, "frequency": p.frequency, "interval_days": p.interval_days,
                    "last_date": p.last_date.isoformat() if p.last_date else None, "typical_amount_minor": p.typical_amount_minor,
                    "last_amount_minor": p.last_amount_minor,
                    "next_expected_date": p.next_expected_date.isoformat() if p.next_expected_date else None,
                    "monthly_minor": mo, "annual_minor": mo * 12, "confidence": p.confidence, "status": p.status,
                    "is_active": p.is_active, "is_subscription": p.is_subscription, "price_change": p.price_change,
                    "occurrences": p.occurrences, "created_by": p.created_by, "account_id": p.account_id,
                    "category_zh": (c.name_zh or c.name) if c else None,
                    "group": groups.get(p.merchant_id, "expense")})
    return out


def upcoming_payments(s: Session, today: date, days: int = 45) -> list[dict]:
    out = []
    for p in s.scalars(select(RecurringPattern).where(RecurringPattern.is_active.is_(True),
                                                      RecurringPattern.status.in_(("inferred", "confirmed")))).all():
        d = p.next_expected_date
        while d and d < today:
            d = add_months(d, 1) if p.frequency == "monthly" else d + timedelta(days=p.interval_days)
        if d and d <= today + timedelta(days=days):
            out.append({"pattern_id": p.id, "name": p.name, "date": d.isoformat(), "amount_minor": p.typical_amount_minor,
                        "confirmed": p.status == "confirmed", "confidence": p.confidence})
    return sorted(out, key=lambda x: x["date"])


def duplicate_subscriptions(s: Session) -> list[dict]:
    pats = s.scalars(select(RecurringPattern).where(RecurringPattern.is_active.is_(True), RecurringPattern.is_subscription.is_(True))).all()
    by_merchant = defaultdict(list)
    for p in pats:
        by_merchant[p.merchant_id].append(p)
    return [{"merchant_id": k, "patterns": [p.id for p in v], "name": v[0].name} for k, v in by_merchant.items() if len(v) > 1]


# ------------------------------------------------------------------------------ goals
def account_balance(s: Session, account_id: int, as_of: date | None = None) -> dict:
    """Known balance = latest snapshot (statement/manual) + transactions after it. Never adds a snapshot to the
    full transaction history (that would double count)."""
    as_of = as_of or date.today()
    acc = s.get(Account, account_id)
    snap = s.scalar(select(AccountBalanceSnapshot).where(AccountBalanceSnapshot.account_id == account_id,
                                                         AccountBalanceSnapshot.as_of_date <= as_of)
                    .order_by(AccountBalanceSnapshot.as_of_date.desc(), AccountBalanceSnapshot.id.desc()))
    if snap is not None:
        after = s.scalar(select(func.coalesce(func.sum(Transaction.amount_minor), 0)).where(
            Transaction.account_id == account_id, Transaction.deleted_at.is_(None),
            Transaction.txn_date > snap.as_of_date, Transaction.txn_date <= as_of)) or 0
        estimated = after != 0 or snap.is_estimated
        return {"balance_minor": snap.balance_minor + int(after), "currency": acc.currency, "as_of": as_of.isoformat(),
                "basis": f"{snap.source} balance on {snap.as_of_date.isoformat()}" + (" + later transactions" if after else ""),
                "known_date": snap.as_of_date.isoformat(), "estimated": estimated,
                "stale": (as_of - snap.as_of_date).days > 45}
    if acc.opening_balance_date is not None and acc.opening_balance_date <= as_of:
        tx = s.scalar(select(func.coalesce(func.sum(Transaction.amount_minor), 0)).where(
            Transaction.account_id == account_id, Transaction.deleted_at.is_(None),
            Transaction.txn_date >= acc.opening_balance_date, Transaction.txn_date <= as_of)) or 0
        return {"balance_minor": acc.opening_balance_minor + int(tx), "currency": acc.currency, "as_of": as_of.isoformat(),
                "basis": f"opening balance {acc.opening_balance_date.isoformat()} + transactions", "estimated": True,
                "known_date": acc.opening_balance_date.isoformat(), "stale": False}
    tx = s.scalar(select(func.coalesce(func.sum(Transaction.amount_minor), 0)).where(
        Transaction.account_id == account_id, Transaction.deleted_at.is_(None), Transaction.txn_date <= as_of)) or 0
    if acc.account_type == "cash_wallet":
        return {"balance_minor": int(tx), "currency": acc.currency, "as_of": as_of.isoformat(),
                "basis": "sum of recorded cash movements", "estimated": True, "known_date": None, "stale": False}
    return {"balance_minor": None, "currency": acc.currency, "as_of": as_of.isoformat(),
            "basis": "unknown — no statement balance, snapshot or opening balance", "estimated": True,
            "known_date": None, "stale": True, "movement_minor": int(tx)}


def goal_status(s: Session, g: Goal, today: date) -> dict:
    links = s.scalars(select(GoalAccount).where(GoalAccount.goal_id == g.id)).all()
    linked_total = 0
    linked = []
    unknown = []
    for l in links:
        bal = account_balance(s, l.account_id, today)
        acc = s.get(Account, l.account_id)
        from app.services.wealth import _to_base
        converted = _to_base(s, bal["balance_minor"], acc.currency, g.currency, today)
        if converted is None:
            unknown.append(acc.name if acc else l.account_id)
            continue
        part = converted * l.allocation_pct // 100
        linked_total += part
        linked.append({"account_id": l.account_id, "account": acc.name if acc else None, "allocation_pct": l.allocation_pct,
                       "amount_minor": part, "estimated": bal["estimated"]})
    current = g.manual_amount_minor + linked_total
    remaining = max(0, g.target_amount_minor - current)
    months_left = None
    required = None
    if g.target_date:
        months_left = max(0, (g.target_date.year - today.year) * 12 + g.target_date.month - today.month)
        required = remaining // months_left if months_left > 0 else remaining
    eta = None
    if g.monthly_contribution_minor and g.monthly_contribution_minor > 0 and remaining > 0:
        n = -(-remaining // g.monthly_contribution_minor)
        eta = add_months(today, int(n)).isoformat()
    progress = pct(current, g.target_amount_minor) if g.target_amount_minor > 0 else None
    on_track = None
    if required is not None and g.monthly_contribution_minor is not None:
        on_track = g.monthly_contribution_minor >= required
    return {"id": g.id, "name": g.name, "goal_type": g.goal_type, "target_minor": g.target_amount_minor,
            "current_minor": current, "manual_minor": g.manual_amount_minor, "linked": linked, "unknown_balances": unknown,
            "remaining_minor": remaining, "progress_pct": str(progress) if progress is not None else None,
            "target_date": g.target_date.isoformat() if g.target_date else None, "months_left": months_left,
            "required_monthly_minor": required, "monthly_contribution_minor": g.monthly_contribution_minor,
            "estimated_completion": eta, "on_track": on_track, "color": g.color, "status": g.status, "notes": g.notes}


def goal_allocation_warnings(s: Session) -> list[str]:
    per = defaultdict(int)
    for l in s.scalars(select(GoalAccount)).all():
        per[l.account_id] += l.allocation_pct
    out = []
    for acc_id, total in per.items():
        if total > 100:
            a = s.get(Account, acc_id)
            out.append(f"{a.name if a else acc_id} is allocated {total}% across goals — the same money is counted more than once.")
    return out


def what_if(monthly_saving_minor: int, extra_minor: int = 0, reduce_category_minor: int = 0, reduce_pct: Decimal = Decimal(0),
            months: int = 12, target_minor: int | None = None, current_minor: int = 0) -> dict:
    """Pure projection with explicit assumptions."""
    reduction = int(Decimal(reduce_category_minor) * reduce_pct / 100)
    monthly = monthly_saving_minor + extra_minor + reduction
    out = {"assumptions": {"base_monthly_savings_minor": monthly_saving_minor, "extra_monthly_minor": extra_minor,
                           "category_reduction_minor": reduction, "months": months,
                           "note": "Projection assumes constant monthly savings; no investment returns or inflation."},
           "monthly_savings_minor": monthly, "total_over_period_minor": monthly * months,
           "baseline_over_period_minor": monthly_saving_minor * months}
    if target_minor is not None:
        rem = max(0, target_minor - current_minor)
        out["months_to_target"] = (-(-rem // monthly)) if monthly > 0 else None
    return out


# ------------------------------------------------------------------------------ forecast
def forecast_month(s: Session, today: date, base: Filters | None = None) -> dict:
    ms = date(today.year, today.month, 1)
    me = date(today.year, today.month, calendar.monthrange(today.year, today.month)[1])
    f = base.shifted(ms, today) if base else Filters(start=ms, end=today)
    spent = totals(s, f)["expense_minor"]
    elapsed = (today - ms).days + 1
    days = (me - ms).days + 1
    remaining_days = days - elapsed
    run_rate = int(Decimal(spent) * days / elapsed) if elapsed else 0
    # historical: average share of a month's spending that typically happens after this day
    shares = []
    hist_totals = []
    for i in (1, 2, 3, 4, 5, 6):
        hs = add_months(ms, -i)
        he = add_months(hs, 1) - timedelta(days=1)
        hf = (base.shifted(hs, he) if base else Filters(start=hs, end=he))
        full = totals(s, hf)["expense_minor"]
        upto = totals(s, hf.shifted(hs, min(he, hs + timedelta(days=elapsed - 1))))["expense_minor"]
        if full > 0:
            shares.append(Decimal(full - upto) / Decimal(full))
            hist_totals.append(full)
    # confirmed upcoming obligations not yet paid this month
    upcoming = [u for u in upcoming_payments(s, today + timedelta(days=1), remaining_days) if u["date"] <= me.isoformat()]
    paid_this_month = {r for (r,) in s.execute(select(RecurringOccurrence.pattern_id).where(
        RecurringOccurrence.occurred_on >= ms, RecurringOccurrence.occurred_on <= today)).all()}
    upcoming = [u for u in upcoming if u["pattern_id"] not in paid_this_month]
    obligations = sum(u["amount_minor"] for u in upcoming)
    result = {"spent_to_date_minor": spent, "elapsed_days": elapsed, "days_in_month": days,
              "run_rate_minor": run_rate, "upcoming_obligations_minor": obligations, "upcoming": upcoming[:10],
              "assumptions": ["Run-rate extrapolates spending so far evenly over the month.",
                              "Historical pattern uses how much of each of the last 6 months' spending happened after this day.",
                              "Recurring payments already charged this month are not projected again."]}
    if len(shares) >= 3 and elapsed >= 3:
        avg_share = sum(shares) / len(shares)
        hist_proj = int(Decimal(spent) + Decimal(statistics.median(hist_totals)) * avg_share)
        lo = int(Decimal(spent) + Decimal(min(hist_totals)) * min(shares))
        hi = int(Decimal(spent) + Decimal(max(hist_totals)) * max(shares))
        result.update({"historical_minor": hist_proj, "range_low_minor": max(spent, lo), "range_high_minor": max(hist_proj, hi),
                       "projection_minor": max(hist_proj, spent + obligations), "method": "historical pattern",
                       "confidence": "medium" if len(shares) >= 5 else "low"})
    elif elapsed >= 7:
        result.update({"projection_minor": max(run_rate, spent + obligations), "method": "run rate",
                       "confidence": "low", "range_low_minor": spent + obligations, "range_high_minor": max(run_rate, spent + obligations)})
    else:
        result.update({"projection_minor": None, "method": "insufficient data", "confidence": "none",
                       "note": "Not enough history or elapsed days for a reliable month-end projection."})
    return result


def touch(p: RecurringPattern) -> None:
    p.updated_at = utcnow()


__all__ = ["replace"]
