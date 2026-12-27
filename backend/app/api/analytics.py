"""Analytics API: dashboard, spending/income/cash-flow analytics, budgets, recurring, insights, forecast,
reports and the assistant. All numbers come from deterministic services."""
from __future__ import annotations

from dataclasses import replace
from datetime import date, timedelta
from decimal import Decimal

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from fastapi.responses import Response
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app import db
from app.db import get_session, write_lock
from app.models import (
    AIAnalysisResult, Budget, Category, Goal, ImportJob, Insight, RecurringPattern, ReviewItem, Transaction, utcnow,
)
from app.money import to_minor
from app.services import analytics as AN
from app.services import planning
from app.services.coverage import day_coverage, period_coverage_note
from app.services.settings import audit, get_section

router = APIRouter()


def filters_from(request: Request, s: Session, default_start: date | None = None, default_end: date | None = None) -> AN.Filters:
    qp = request.query_params
    today = date.today()
    start = date.fromisoformat(qp["start"]) if qp.get("start") else (default_start or date(today.year, today.month, 1))
    end = date.fromisoformat(qp["end"]) if qp.get("end") else (default_end or AN.month_bounds(today.strftime("%Y-%m"))[1])
    if end < start:
        raise HTTPException(400, "end date is before start date")
    mode = qp.get("mode") or get_section(s, "financial").get("data_mode", "all")
    ints = lambda k: [int(x) for x in qp.get(k, "").split(",") if x]  # noqa: E731
    excluded_accounts = get_section(s, "financial").get("exclude_account_ids") or []
    accounts = ints("accounts") or None
    if excluded_accounts:
        from app.models import Account
        available = accounts if accounts is not None else s.scalars(select(Account.id))
        accounts = [a for a in available if a not in excluded_accounts]
    return AN.Filters(start=start, end=end, account_ids=accounts, confirmed_only=mode == "confirmed",
                      category_ids=ints("categories") or None, tag_ids=ints("tags") or None,
                      exclude_exceptional=qp.get("exclude_exceptional") == "1", exclude_reimbursable=qp.get("exclude_reimbursable") == "1",
                      merchant_ids=ints("merchants") or None)


def _today(request: Request) -> date:
    t = request.query_params.get("today")
    return date.fromisoformat(t) if t else date.today()


def _prev_period(f: AN.Filters) -> AN.Filters:
    span_months = (f.end.year - f.start.year) * 12 + f.end.month - f.start.month + 1
    if f.start.day == 1 and f.end == AN.month_bounds(f.end.strftime("%Y-%m"))[1]:
        ps = AN.add_months(f.start, -span_months)
        return f.shifted(ps, f.start - timedelta(days=1))
    days = (f.end - f.start).days + 1
    return f.shifted(f.start - timedelta(days=days), f.start - timedelta(days=1))


# ------------------------------------------------------------------------------ dashboard
def _investment_totals(s, f):
    selected = AN.investment_flows(s, f)
    return {key: sum(m[key] for m in selected.values()) for key in ("buys", "sales", "missing_fx")}


@router.get("/analytics/investment-flows")
def investment_flows(request: Request, s: Session = Depends(get_session)):
    f = filters_from(request, s)
    _, end, _ = AN.elapsed_period(f.start, f.end, _today(request))
    return _investment_totals(s, f.shifted(f.start, end))


@router.get("/dashboard")
def dashboard(request: Request, s: Session = Depends(get_session)):
    today = _today(request)
    f = filters_from(request, s)
    k = AN.kpis(s, f, today)
    eff_end = date.fromisoformat(k["period"]["effective_end"])
    cur = f.shifted(f.start, eff_end)
    ps, pe, _full, _span = AN.previous_window(f.start, f.end, eff_end)
    prev = f.shifted(ps, pe)
    trend_months = int(request.query_params.get("trend_months", 12))
    trend_filter = f.shifted(AN.add_months(date(f.end.year, f.end.month, 1), -(trend_months - 1)), eff_end)
    trend = AN.monthly_series(s, trend_filter)
    flows = AN.investment_flows(s, trend_filter)
    for month in trend:
        month["investment"] = flows.get(month["month"])
    investment = _investment_totals(s, cur)
    cats = AN.category_breakdown(s, cur, compare=prev)
    budgets = [planning.budget_status(s, b, min(today, f.end), f) for b in s.scalars(select(Budget).where(Budget.is_active.is_(True))).all()]
    total_budget = next((b for b in budgets if b["scope"] == "total"), None)
    if total_budget is None and budgets:
        cat_budgets = [b for b in budgets if b["scope"] == "category"]
        available = sum(b["remaining_minor"] for b in cat_budgets)
    else:
        available = total_budget["remaining_minor"] if total_budget else None
    from app.services import wealth
    nw = wealth.net_worth(s, today)
    fc = planning.forecast_month(s, today, f) if f.start <= today <= f.end else None
    cov = period_coverage_note(s, f.start, eff_end, f.account_ids)
    heat = AN.daily_spending(s, f, day_coverage(s, f.start, f.end, f.account_ids), today)
    insights = s.scalars(select(Insight).where(Insight.status != "dismissed", Insight.period_key == f.start.strftime("%Y-%m"))
                         .order_by(Insight.score.desc()).limit(6)).all()
    review_open = s.scalar(select(func.count()).select_from(ReviewItem).where(ReviewItem.status == "open")) or 0
    recent = s.scalars(select(Transaction).where(Transaction.deleted_at.is_(None)).order_by(Transaction.txn_date.desc(), Transaction.id.desc()).limit(8)).all()
    from app.api.core import _rows
    summary = s.scalar(select(AIAnalysisResult).where(AIAnalysisResult.kind == "monthly_summary",
                                                     AIAnalysisResult.period_key == f.start.strftime("%Y-%m"))
                       .order_by(AIAnalysisResult.id.desc()))
    goals = [planning.goal_status(s, g, today) for g in s.scalars(select(Goal).where(Goal.status == "active")).all()]
    jobs_active = s.scalar(select(func.count()).select_from(ImportJob).where(ImportJob.status.in_(("queued", "running")))) or 0
    has_data = bool(s.scalar(select(Transaction.id).where(Transaction.deleted_at.is_(None)).limit(1)))
    return {
        "has_data": has_data, "kpis": k, "investment": investment, "available_budget_minor": available, "net_worth": {k2: nw[k2] for k2 in (
            "net_worth_minor", "assets_minor", "liabilities_minor", "liquid_minor", "complete", "unknown_balances")},
        "accounts": [a for a in nw["accounts"]][:12], "forecast": fc, "trend": trend, "categories": cats,
        "flow": AN.money_flow_breakdown(s, cur),
        "merchants": AN.merchant_breakdown(s, cur, 8), "largest": AN.largest_transactions(s, cur, 6),
        "recent": _rows(s, recent), "heatmap": heat, "budgets": budgets[:8],
        "upcoming": planning.upcoming_payments(s, today, 30)[:8], "goals": goals[:4],
        "insights": [{"id": i.id, "kind": i.kind, "title": i.title, "body": i.body, "severity": i.severity, "evidence": i.evidence}
                     for i in insights],
        "unusual": [{"id": i.id, "title": i.title, "body": i.body, "evidence": i.evidence} for i in insights if i.kind == "anomaly"][:4],
        "review_open": review_open, "coverage": cov, "summary": {"text": summary.content, "provider": summary.provider,
                                                                  "created_at": summary.created_at.isoformat()} if summary else None,
        "imports_active": jobs_active, "settings": get_section(s, "dashboard"),
    }


@router.post("/dashboard/summary")
def generate_summary(request: Request, s: Session = Depends(get_session)):
    """Monthly narrative summary: deterministic facts, optionally phrased by AI with number verification."""
    from app.services import reports
    f = filters_from(request, s)
    lang = request.query_params.get("lang", "en")
    d = reports.build(s, "monthly", f.start, f.end, f, lang=lang, commentary=True)
    row = AIAnalysisResult(kind="monthly_summary", period_key=f.start.strftime("%Y-%m"),
                           provider=d["commentary_source"], model=None, content=d["commentary"])
    s.add(row)
    s.commit()
    return {"text": d["commentary"], "provider": d["commentary_source"], "created_at": row.created_at.isoformat()}


# ------------------------------------------------------------------------------ spending analytics
@router.get("/analytics/spending")
def spending(request: Request, s: Session = Depends(get_session)):
    today = _today(request)
    f = filters_from(request, s)
    prev = _prev_period(f)
    tot = AN.totals(s, f)
    travel = [c.id for c in s.scalars(select(Category).where(Category.key == "travel"))]
    from app.services.planning import recurring_list
    rec_merchants = {r["merchant_id"] for r in recurring_list(s) if r["is_active"]}
    return {"totals": tot, "previous": AN.totals(s, prev), "previous_period": [prev.start.isoformat(), prev.end.isoformat()],
            "categories": AN.category_breakdown(s, f, compare=prev),
            "subcategories": AN.category_breakdown(s, f, level="leaf", compare=prev),
            "merchants": AN.merchant_breakdown(s, f, 25), "merchants_by_count": AN.merchant_breakdown(s, f, 15, order="count"),
            "largest": AN.largest_transactions(s, f, 15),
            "monthly": AN.monthly_series(s, f.shifted(AN.add_months(date(f.end.year, f.end.month, 1), -11), f.end)),
            "daily": AN.daily_spending(s, f, day_coverage(s, f.start, f.end, f.account_ids), today),
            "behaviour": AN.behaviour(s, f, rec_merchants),
            "normalised": AN.normalised(s, f, travel,
                [int(i) for i in request.query_params.get("exclude_categories", "").split(",") if i.isdecimal()],
                [int(i) for i in request.query_params.get("exclude_tags", "").split(",") if i.isdecimal()]),
            "coverage": period_coverage_note(s, f.start, min(f.end, today), f.account_ids)}


@router.get("/analytics/attribution")
def attribution(request: Request, s: Session = Depends(get_session)):
    today = _today(request)
    f = filters_from(request, s)
    start, eff_end, partial = AN.elapsed_period(f.start, f.end, today)
    cur = f.shifted(start, eff_end)
    if request.query_params.get("compare_start"):
        prev = f.shifted(date.fromisoformat(request.query_params["compare_start"]), date.fromisoformat(request.query_params["compare_end"]))
    elif partial:
        ps, pe, _full, _span = AN.previous_window(f.start, f.end, eff_end)
        prev = f.shifted(ps, pe)
    else:
        prev = _prev_period(f)
    cov = {"current": period_coverage_note(s, cur.start, cur.end, f.account_ids),
           "previous": period_coverage_note(s, prev.start, prev.end, f.account_ids)}
    out = AN.attribution(s, cur, prev, cov)
    out.update({"current_period": [cur.start.isoformat(), cur.end.isoformat()], "previous_period": [prev.start.isoformat(), prev.end.isoformat()],
                "partial": partial})
    return out


@router.get("/analytics/category/{category_id}")
def category_detail(category_id: int, request: Request, s: Session = Depends(get_session)):
    f = filters_from(request, s)
    return AN.category_detail(s, f, category_id, _prev_period(f))


@router.get("/analytics/income")
def income(request: Request, s: Session = Depends(get_session)):
    today = date.today()
    f = filters_from(request, s, AN.add_months(date(today.year, today.month, 1), -11))
    result = AN.income_analysis(s, f)
    result["coverage"] = period_coverage_note(s, f.start, f.end, f.account_ids)
    return result


@router.get("/analytics/cashflow")
def cashflow(request: Request, s: Session = Depends(get_session)):
    today = date.today()
    f = filters_from(request, s, AN.add_months(date(today.year, today.month, 1), -11))
    cf = AN.cash_flow(s, f)
    cf["spending_vs_cash"] = {"recognised_expense_minor": AN.totals(s, f)["expense_minor"], "cash_paid_minor": cf["cash_paid_minor"]}
    cf["forecast"] = planning.forecast_month(s, today, None)
    cf["upcoming"] = planning.upcoming_payments(s, today, 45)
    return cf


# ------------------------------------------------------------------------------ budgets
@router.get("/budgets")
def list_budgets(request: Request, s: Session = Depends(get_session)):
    today = _today(request)
    f = filters_from(request, s)
    rows = []
    for b in s.scalars(select(Budget).order_by(Budget.is_active.desc(), Budget.scope, Budget.name)).all():
        st = planning.budget_status(s, b, today, f)
        st["history"] = planning.budget_history(s, b, 6, today)
        rows.append(st)
    return {"budgets": rows, "warnings": planning.overlapping_budget_warning(s), "suggestions": planning.suggest_budgets(s, today)}


def _budget_apply(b: Budget, body: dict) -> None:
    for k in ("name", "scope", "category_id", "tag_id", "period_type", "rollover", "warn_threshold_pct", "is_active"):
        if k in body:
            setattr(b, k, body[k])
    if "amount" in body:
        b.amount_minor = to_minor(Decimal(str(body["amount"])), "SGD")
        if b.amount_minor <= 0:
            raise HTTPException(400, "budget amount must be positive")
    for k in ("start_date", "end_date"):
        if k in body:
            setattr(b, k, date.fromisoformat(body[k]) if body[k] else None)
    if b.scope == "category" and not b.category_id:
        raise HTTPException(400, "choose a category")


@router.post("/budgets")
def create_budget(body: dict = Body(...), s: Session = Depends(get_session)):
    b = Budget(name=str(body.get("name") or "Budget")[:120], amount_minor=0)
    _budget_apply(b, body)
    s.add(b)
    s.flush()
    audit(s, "create", "budget", b.id, {})
    s.commit()
    return {"id": b.id}


@router.patch("/budgets/{budget_id}")
def update_budget(budget_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    b = s.get(Budget, budget_id)
    if b is None:
        raise HTTPException(404, "budget not found")
    _budget_apply(b, body)
    audit(s, "update", "budget", b.id, {})
    s.commit()
    return {"ok": True}


@router.delete("/budgets/{budget_id}")
def delete_budget(budget_id: int, s: Session = Depends(get_session)):
    b = s.get(Budget, budget_id)
    if b:
        s.delete(b)
        audit(s, "delete", "budget", budget_id, {})
        s.commit()
    return {"ok": True}


# ------------------------------------------------------------------------------ recurring
@router.get("/recurring")
def recurring(request: Request, s: Session = Depends(get_session)):
    today = _today(request)
    rows = planning.recurring_list(s)
    active = [r for r in rows if r["is_active"] and r["status"] != "dismissed"]
    spend = [r for r in active if r["group"] == "expense"]
    by_group = {}
    for r in active:
        by_group[r["group"]] = by_group.get(r["group"], 0) + r["monthly_minor"]
    return {"items": rows, "upcoming": planning.upcoming_payments(s, today, 60),
            # headline totals are recurring *expenses*; investments, personal transfers and loan principal are listed separately
            "monthly_total_minor": sum(r["monthly_minor"] for r in spend),
            "annual_total_minor": sum(r["annual_minor"] for r in spend),
            "monthly_by_group_minor": by_group,
            "all_outflows_monthly_minor": sum(r["monthly_minor"] for r in active),
            "subscriptions_monthly_minor": sum(r["monthly_minor"] for r in active if r["is_subscription"]),
            "duplicates": planning.duplicate_subscriptions(s)}


@router.post("/recurring/detect")
def detect(s: Session = Depends(get_session)):
    with write_lock:
        res = planning.detect_recurring(s, date.today())
        s.commit()
    return res


@router.patch("/recurring/{pattern_id}")
def update_recurring(pattern_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    p = s.get(RecurringPattern, pattern_id)
    if p is None:
        raise HTTPException(404, "not found")
    for k in ("status", "name", "is_subscription", "notes", "category_id"):
        if k in body:
            setattr(p, k, body[k])
    if body.get("status") == "confirmed":
        p.created_by = "user" if p.created_by == "user" else p.created_by
    p.updated_at = utcnow()
    s.commit()
    return {"ok": True}


@router.post("/recurring")
def create_recurring(body: dict = Body(...), s: Session = Depends(get_session)):
    freq = body.get("frequency", "monthly")
    days = {"weekly": 7, "fortnightly": 14, "monthly": 30, "quarterly": 91, "half_yearly": 182, "annual": 365}.get(freq, 30)
    if freq == "custom":
        try:
            days = int(body.get("interval_days", 0))
        except (TypeError, ValueError):
            days = 0
        if not 1 <= days <= 3650:
            raise HTTPException(400, "Specify an interval of 1 to 3650 days")
    nd = date.fromisoformat(body["next_date"]) if body.get("next_date") else None
    p = RecurringPattern(key=f"manual:{utcnow().timestamp()}", name=str(body.get("name", "Recurring payment"))[:160],
                         frequency=freq, interval_days=days, typical_amount_minor=to_minor(Decimal(str(body.get("amount", 0))), "SGD"),
                         next_expected_date=nd, last_date=None, status="confirmed", created_by="user",
                         is_subscription=bool(body.get("is_subscription")), category_id=body.get("category_id"), confidence=1.0)
    s.add(p)
    s.commit()
    return {"id": p.id}


# ------------------------------------------------------------------------------ insights & forecast
@router.get("/insights")
def insights(month: str | None = None, include_dismissed: bool = False, s: Session = Depends(get_session)):
    from app.services.insights import list_insights
    return list_insights(s, month, include_dismissed)


@router.post("/insights/generate")
def generate_insights(body: dict = Body(default={}), s: Session = Depends(get_session)):
    from app.services.insights import generate
    month = body.get("month") or date.today().strftime("%Y-%m")
    with write_lock:
        planning.detect_recurring(s, date.today())
        out = generate(s, month)
        s.commit()
    return out


@router.patch("/insights/{insight_id}")
def update_insight(insight_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    i = s.get(Insight, insight_id)
    if i is None:
        raise HTTPException(404, "not found")
    if body.get("status") in ("new", "dismissed", "useful"):
        i.status = body["status"]
    s.commit()
    return {"ok": True}


@router.get("/forecast")
def forecast(request: Request, s: Session = Depends(get_session)):
    return planning.forecast_month(s, _today(request), filters_from(request, s))


# ------------------------------------------------------------------------------ reports
@router.post("/reports/preview")
def report_preview(request: Request, body: dict = Body(...), s: Session = Depends(get_session)):
    from app.services import reports
    kind = body.get("kind", "monthly")
    start, end = date.fromisoformat(body["start"]), date.fromisoformat(body["end"])
    f = replace(filters_from(request, s), start=start, end=end)
    if body.get("category_ids"):
        f.category_ids = [int(x) for x in body["category_ids"]]
    if body.get("account_ids"):
        f.account_ids = [int(x) for x in body["account_ids"] if f.account_ids is None or int(x) in f.account_ids]
    d = reports.build(s, kind, start, end, f, lang=body.get("lang", "en"), commentary=bool(body.get("ai_commentary")))
    d["transactions_count"] = len(d["transactions"])
    d["transactions"] = d["transactions"][:200]
    return d


@router.post("/reports/export")
def report_export(request: Request, body: dict = Body(...), s: Session = Depends(get_session)):
    from app.services import reports
    kind = body.get("kind", "monthly")
    start, end = date.fromisoformat(body["start"]), date.fromisoformat(body["end"])
    f = replace(filters_from(request, s), start=start, end=end)
    if body.get("category_ids"):
        f.category_ids = [int(x) for x in body["category_ids"]]
    if body.get("account_ids"):
        f.account_ids = [int(x) for x in body["account_ids"] if f.account_ids is None or int(x) in f.account_ids]
    lang = body.get("lang", "en")
    d = reports.build(s, kind, start, end, f, lang=lang, commentary=bool(body.get("ai_commentary")))
    name, data, mime = reports.export(s, db.get_env(), d, body.get("format", "pdf"), lang)
    s.commit()
    return Response(data, media_type=mime, headers={"Content-Disposition": f'attachment; filename="{name}"'})


@router.get("/reports/history")
def report_history(s: Session = Depends(get_session)):
    from app.models import Report
    return [{"id": r.id, "kind": r.kind, "title": r.title, "start": r.period_start.isoformat(), "end": r.period_end.isoformat(),
             "format": r.format, "generated_at": r.generated_at.isoformat(), "includes_provisional": r.includes_provisional}
            for r in s.scalars(select(Report).order_by(Report.id.desc()).limit(100))]


# ------------------------------------------------------------------------------ assistant
@router.post("/assistant/ask")
def ask(body: dict = Body(...), s: Session = Depends(get_session)):
    from app.services import assistant
    q = str(body.get("question", "")).strip()
    if not q:
        raise HTTPException(400, "Ask a question")
    mode = get_section(s, "financial").get("data_mode", "all")
    res = assistant.ask(s, q, body.get("conversation_id"), use_ai=body.get("use_ai", True), confirmed_only=mode == "confirmed")
    s.commit()
    return res


@router.get("/assistant/conversations")
def conversations(s: Session = Depends(get_session)):
    from app.services import assistant
    return assistant.conversations(s)


@router.get("/assistant/conversations/{cid}")
def conversation_messages(cid: int, s: Session = Depends(get_session)):
    from app.services import assistant
    return assistant.messages(s, cid)


@router.delete("/assistant/conversations/{cid}")
def delete_conversation(cid: int, s: Session = Depends(get_session)):
    from app.services import assistant
    n = assistant.delete_conversation(s, cid)
    s.commit()
    return {"deleted": n}


@router.delete("/assistant/conversations")
def clear_conversations(s: Session = Depends(get_session)):
    from app.services import assistant
    n = assistant.delete_conversation(s, None)
    s.commit()
    return {"deleted": n}


@router.get("/assistant/suggestions")
def suggestions(lang: str = "en"):
    from app.services.assistant import SUGGESTIONS
    return SUGGESTIONS.get(lang, SUGGESTIONS["en"])
