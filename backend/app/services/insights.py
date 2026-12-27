"""Deterministic insight & anomaly detection (robust statistics: median / MAD / percentiles).
AI may only *phrase* summaries of these verified facts; it never decides numbers."""
from __future__ import annotations

import statistics
from collections import defaultdict
from datetime import date, timedelta

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import AnalyticLine, Category, Insight, Merchant, RecurringPattern, ReviewItem, Transaction
from app.money import format_minor
from app.services.analytics import Filters, add_months, attribution, behaviour, month_bounds, totals
from app.services.coverage import period_coverage_note
from app.services.settings import get_section

MIN_HISTORY_TXNS = 8
MIN_HISTORY_MONTHS = 4


def _mad(vals: list[int]) -> float:
    med = statistics.median(vals)
    return statistics.median([abs(v - med) for v in vals]) or 0.0


def _upsert(s: Session, fp: str, **kw) -> Insight | None:
    row = s.scalar(select(Insight).where(Insight.fingerprint == fp))
    if row is None:
        row = Insight(fingerprint=fp, **kw)
        s.add(row)
        return row
    if row.status == "dismissed":
        return None
    for k, v in kw.items():
        setattr(row, k, v)
    return row


def _m(v: int) -> str:
    return format_minor(v, "SGD")


def generate(s: Session, month: str, today: date | None = None) -> list[dict]:
    today = today or date.today()
    prefs = get_section(s, "insights") if s.get(__import__("app.models", fromlist=["AppSetting"]).AppSetting, "insights") else {}
    disabled = set(prefs.get("disabled_kinds", []))
    ms, me = month_bounds(month)
    eff_end = min(me, today)
    prev_s = add_months(ms, -1)
    days = (eff_end - ms).days
    prev_e = min(add_months(ms, 0) - timedelta(days=1), prev_s + timedelta(days=days))
    cur_f, prev_f = Filters(start=ms, end=eff_end), Filters(start=prev_s, end=prev_e)
    cov_cur = period_coverage_note(s, ms, eff_end)
    cov_prev = period_coverage_note(s, prev_s, prev_e)
    complete = cov_cur["status"] == "complete" and cov_prev["status"] in ("complete",)
    caveat = "" if complete else " (note: statement coverage is incomplete, so this comparison may be affected)"
    out: list[Insight] = []
    att = attribution(s, cur_f, prev_f)
    cur_tot, prev_tot = att["current_total_minor"], att["previous_total_minor"]

    def add(kind, fp, title, body, severity, impact, score, evidence):
        if kind in disabled:
            return
        r = _upsert(s, f"{month}:{fp}", kind=kind, period_key=month, title=title, body=body, severity=severity,
                    impact_minor=impact, score=score, evidence=evidence)
        if r is not None:
            out.append(r)

    # 1. overall spending change
    if prev_tot > 0 and abs(cur_tot - prev_tot) >= 10000:
        ch = (cur_tot - prev_tot) * 100 / prev_tot
        if abs(ch) >= 10:
            top = [c for c in att["categories"] if (c["change_minor"] > 0) == (cur_tot > prev_tot)][:3]
            drivers = ", ".join(f"{c['name']} ({'+' if c['change_minor'] > 0 else ''}{_m(c['change_minor'])})" for c in top)
            add("spending_change", "spend", f"Spending {'increased' if ch > 0 else 'decreased'} by {abs(ch):.0f}%",
                f"{_m(cur_tot)} so far vs {_m(prev_tot)} in the same days last month. Largest contributors: {drivers}.{caveat}",
                "attention" if ch > 0 else "positive", cur_tot - prev_tot, min(1.0, abs(cur_tot - prev_tot) / 100000) * (1 if complete else 0.6),
                {"current_minor": cur_tot, "previous_minor": prev_tot, "categories": [c["category_id"] for c in top]})
    # 2. category changes driven by few purchases / frequency
    for c in att["categories"][:6]:
        if abs(c["change_minor"]) < 8000 or c["previous_minor"] <= 0:
            continue
        rel = c["change_minor"] * 100 / c["previous_minor"]
        if abs(rel) < 25:
            continue
        if c["driver"] in ("more frequent purchases", "fewer purchases") and abs(c["current_count"] - c["previous_count"]) >= 4:
            add("frequency_change", f"freq:{c['category_id']}", f"{c['name']}: {c['previous_count']} → {c['current_count']} purchases",
                f"{c['name']} spending changed by {_m(c['change_minor'])}, mainly because of "
                f"{'more' if c['current_count'] > c['previous_count'] else 'fewer'} purchases "
                f"({c['previous_count']} vs {c['current_count']}).{caveat}",
                "attention" if c["change_minor"] > 0 else "positive", c["change_minor"], min(1.0, abs(c["change_minor"]) / 50000),
                {"category_id": c["category_id"], "counts": [c["previous_count"], c["current_count"]]})
        else:
            big = s.execute(select(AnalyticLine.transaction_id, func.sum(AnalyticLine.amount_minor)).where(
                AnalyticLine.kind == "expense", AnalyticLine.parent_category_id == c["category_id"],
                AnalyticLine.date >= ms, AnalyticLine.date <= eff_end, AnalyticLine.is_excluded.is_(False))
                .group_by(AnalyticLine.transaction_id).order_by(func.sum(AnalyticLine.amount_minor).desc()).limit(2)).all()
            top2 = sum(int(v) for _, v in big)
            few = c["change_minor"] > 0 and top2 >= 0.6 * c["change_minor"] and len(big) <= 2
            add("category_change", f"cat:{c['category_id']}",
                f"{c['name']} {'up' if c['change_minor'] > 0 else 'down'} {_m(abs(c['change_minor']))}",
                (f"{c['name']} increased mainly because of {len(big)} larger purchase(s) totalling {_m(top2)}."
                 if few else f"{c['name']} changed from {_m(c['previous_minor'])} to {_m(c['current_minor'])}.") + caveat,
                "attention" if c["change_minor"] > 0 else "positive", c["change_minor"], min(1.0, abs(c["change_minor"]) / 50000),
                {"category_id": c["category_id"], "transaction_ids": [t for t, _ in big] if few else []})
    # 3. weekend vs weekday
    b = behaviour(s, cur_f)
    if b["weekday_daily_avg_minor"] > 0 and b["weekend_daily_avg_minor"] >= 1.3 * b["weekday_daily_avg_minor"] and b["transactions"] >= 15:
        add("weekend", "weekend", "Weekend spending is higher than weekdays",
            f"Average {_m(b['weekend_daily_avg_minor'])} per weekend day vs {_m(b['weekday_daily_avg_minor'])} per weekday.",
            "info", b["weekend_total_minor"], 0.3, {"weekend": b["weekend_daily_avg_minor"], "weekday": b["weekday_daily_avg_minor"]})
    # 4. subscription price changes & new recurring merchants
    for p in s.scalars(select(RecurringPattern).where(RecurringPattern.is_active.is_(True))).all():
        pc = p.price_change
        if pc and ms.isoformat() <= pc.get("date", "") <= eff_end.isoformat():
            add("price_change", f"price:{p.id}", f"{p.name} price {'increased' if pc['to_minor'] > pc['from_minor'] else 'decreased'}",
                f"Charge changed from {_m(pc['from_minor'])} to {_m(pc['to_minor'])} on {pc['date']}.",
                "attention" if pc["to_minor"] > pc["from_minor"] else "positive", pc["to_minor"] - pc["from_minor"], 0.6,
                {"pattern_id": p.id})
        first = s.scalar(select(func.min(Transaction.txn_date)).where(Transaction.merchant_id == p.merchant_id,
                                                                      Transaction.deleted_at.is_(None)))
        if first and add_months(ms, -2) <= first <= eff_end and p.occurrences >= 2:
            add("new_recurring", f"newrec:{p.id}", f"New recurring payment: {p.name}",
                f"{p.name} has charged about {_m(p.typical_amount_minor)} {p.frequency.replace('_', '-')} since {first.isoformat()}.",
                "info", p.typical_amount_minor, 0.4, {"pattern_id": p.id})
    # 5. savings rate trend (3 months)
    rates = []
    for i in (2, 1, 0):
        a, z = month_bounds(add_months(ms, -i).strftime("%Y-%m"))
        t = totals(s, Filters(start=a, end=min(z, today)))
        if t["savings_rate"] is not None:
            rates.append(float(t["savings_rate"]))
    if len(rates) == 3 and abs(rates[2] - rates[0]) >= 5 and today > me:
        up = rates[2] > rates[0]
        add("savings_trend", "savings", f"Savings rate {'improved' if up else 'declined'} over 3 months",
            f"Savings rate moved from {rates[0]:.1f}% to {rates[2]:.1f}%.", "positive" if up else "attention", 0, 0.5,
            {"rates": rates})
    # 6. travel driving exceptional expenditure
    travel = s.scalar(select(Category.id).where(Category.key == "travel"))
    tc = next((c for c in att["categories"] if c["category_id"] == travel), None)
    if tc and att["change_minor"] > 0 and tc["change_minor"] >= 0.5 * att["change_minor"] and tc["change_minor"] >= 20000:
        add("travel", "travel", "Travel drove most of this month's increase",
            f"Travel added {_m(tc['change_minor'])} of the {_m(att['change_minor'])} increase.", "info", tc["change_minor"], 0.7,
            {"category_id": travel})
    # 7. anomalies
    for a in detect_anomalies(s, ms, eff_end):
        add("anomaly", a["fingerprint"], a["title"], a["body"], "attention", a["impact_minor"], a["score"], a["evidence"])
    s.flush()
    return [_dict(i) for i in sorted(out, key=lambda x: -x.score)]


def detect_anomalies(s: Session, start: date, end: date, *, create_reviews: bool = True) -> list[dict]:
    out = []
    hist_start = add_months(start, -12)
    rows = s.execute(select(AnalyticLine.transaction_id, AnalyticLine.date, func.sum(AnalyticLine.amount_minor),
                            func.max(AnalyticLine.parent_category_id), func.max(AnalyticLine.merchant_id))
                     .where(AnalyticLine.kind == "expense", AnalyticLine.is_excluded.is_(False),
                            AnalyticLine.date >= hist_start, AnalyticLine.date <= end)
                     .group_by(AnalyticLine.transaction_id, AnalyticLine.date)).all()
    hist = [r for r in rows if r[1] < start]
    cur = [r for r in rows if r[1] >= start]
    by_cat = defaultdict(list)
    for r in hist:
        if r[2] > 0:
            by_cat[r[3]].append(int(r[2]))
    cats = {c.id: c for c in s.scalars(select(Category)).all()}
    all_hist = sorted(int(r[2]) for r in hist if r[2] > 0)
    p95_all = all_hist[int(len(all_hist) * 0.95)] if len(all_hist) >= 20 else None
    seen_merchants = {r[4] for r in hist}
    for tid, d, amt, cat, merch in cur:
        amt = int(amt)
        vals = by_cat.get(cat, [])
        cname = cats[cat].name if cat in cats else "this category"
        if len(vals) >= MIN_HISTORY_TXNS:
            med = statistics.median(vals)
            mad = _mad(vals)
            p90 = sorted(vals)[int(len(vals) * 0.9)]
            if amt > med + 5 * max(mad, 1) and amt > 2 * p90 and amt >= 5000:
                out.append({"fingerprint": f"large:{tid}", "transaction_id": tid, "impact_minor": amt,
                            "score": min(1.0, amt / max(p90 * 4, 1)),
                            "title": f"Unusually large {cname} transaction",
                            "body": f"{_m(amt)} on {d.isoformat()} compared with a typical {_m(int(med))} "
                                    f"(90th percentile {_m(p90)}, based on {len(vals)} past transactions). "
                                    "This is flagged for your attention only — it is not an indication of fraud.",
                            "evidence": {"transaction_ids": [tid], "median_minor": int(med), "p90_minor": p90,
                                         "history_count": len(vals), "difference_minor": amt - int(med)}})
                if create_reviews:
                    _review_unusual(s, tid, amt, int(med), len(vals))
        if merch not in seen_merchants and p95_all is not None and amt >= max(30000, p95_all):
            m = s.get(Merchant, merch) if merch else None
            out.append({"fingerprint": f"newmerchant:{tid}", "transaction_id": tid, "impact_minor": amt, "score": 0.5,
                        "title": f"New high-value merchant: {m.name if m else 'unknown'}",
                        "body": f"First transaction with {m.name if m else 'this merchant'} is {_m(amt)}, above 95% of your "
                                f"past purchases ({_m(p95_all)}).",
                        "evidence": {"transaction_ids": [tid], "p95_minor": p95_all}})
    # repeated similar charges (possible double billing)
    same = defaultdict(list)
    for tid, d, amt, cat, merch in cur:
        if merch and int(amt) >= 5000:
            same[(merch, int(amt))].append((d, tid))
    for (merch, amt), items in same.items():
        items.sort()
        for (d1, t1), (d2, t2) in zip(items, items[1:]):
            if (d2 - d1).days <= 2:
                m = s.get(Merchant, merch)
                out.append({"fingerprint": f"repeat:{t1}:{t2}", "impact_minor": amt, "score": 0.45,
                            "title": f"Repeated identical charge at {m.name if m else 'a merchant'}",
                            "body": f"Two charges of {_m(amt)} within {(d2 - d1).days or 'the same'} day(s). These may be genuine; "
                                    "verify if you expected two purchases.",
                            "evidence": {"transaction_ids": [t1, t2]}})
    # category spikes vs monthly history
    months_hist = defaultdict(lambda: defaultdict(int))
    for tid, d, amt, cat, merch in hist:
        months_hist[cat][d.strftime("%Y-%m")] += int(amt)
    cur_cat = defaultdict(int)
    for tid, d, amt, cat, merch in cur:
        cur_cat[cat] += int(amt)
    for cat, val in cur_cat.items():
        series = list(months_hist[cat].values())
        if len(series) >= MIN_HISTORY_MONTHS:
            med = statistics.median(series)
            mad = _mad(series)
            if val > med + 3 * max(mad, 1) and val > 1.5 * med and val - med >= 10000:
                out.append({"fingerprint": f"catspike:{cat}:{start.isoformat()}", "impact_minor": int(val - med), "score": 0.6,
                            "title": f"{cats[cat].name if cat in cats else 'Category'} spending well above normal",
                            "body": f"{_m(val)} this period vs a typical {_m(int(med))} per month ({len(series)} months of history).",
                            "evidence": {"category_id": cat, "median_minor": int(med), "months": len(series)}})
    return out


def _review_unusual(s: Session, tid: int, amt: int, med: int, n: int) -> None:
    if s.scalar(select(ReviewItem.id).where(ReviewItem.transaction_id == tid, ReviewItem.kind == "unusual_transaction")):
        return
    s.add(ReviewItem(kind="unusual_transaction", transaction_id=tid, priority=min(90, 50 + amt // 20000),
                     reason=f"Unusually large compared with your history (typical {_m(med)}, {n} past transactions)",
                     suggestion={"action": "mark_expected"}, evidence={"median_minor": med, "history_count": n}))


def _dict(i: Insight) -> dict:
    return {"id": i.id, "kind": i.kind, "period": i.period_key, "title": i.title, "body": i.body, "severity": i.severity,
            "impact_minor": i.impact_minor, "score": i.score, "evidence": i.evidence, "status": i.status,
            "created_at": i.created_at.isoformat() if i.created_at else None}


def list_insights(s: Session, month: str | None = None, include_dismissed: bool = False) -> list[dict]:
    q = select(Insight)
    if month:
        q = q.where(Insight.period_key == month)
    if not include_dismissed:
        q = q.where(Insight.status != "dismissed")
    return [_dict(i) for i in s.scalars(q.order_by(Insight.score.desc(), Insight.id.desc()).limit(200)).all()]
