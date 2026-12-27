"""Wealth API: net worth, investments, goals, exchange rates."""
from __future__ import annotations

from datetime import date
from decimal import Decimal

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import get_session, write_lock
from app.models import ExchangeRate, Goal, GoalAccount, Holding, InvestmentTransaction, SecurityPrice
from app.money import to_minor
from app.services import overview as OV
from app.services import planning, wealth
from app.services.settings import audit

router = APIRouter()


@router.get("/networth")
def networth(months: int = 12, s: Session = Depends(get_session)):
    nw = wealth.net_worth(s)
    hist = wealth.net_worth_history(s, min(max(months, 2), 60))
    prev = hist[-2]["net_worth_minor"] if len(hist) >= 2 else None
    return {**nw, "history": hist, "change_vs_last_month_minor": nw["net_worth_minor"] - prev if prev is not None else None}


@router.get("/wealth/overview")
def wealth_overview(request: Request, s: Session = Depends(get_session)):
    """Every account, card and holding with its value, the grand total, and spending per account for the
    selected period (global date/account filters apply to spending only)."""
    from app.api.analytics import _today, filters_from
    today = _today(request)
    cur, prev = OV.effective_periods(filters_from(request, s), today)
    return OV.overview(s, cur, prev, today)


# ------------------------------------------------------------------------------ investments
@router.get("/investments")
def investments(s: Session = Depends(get_session)):
    p = wealth.portfolio(s)
    for h in p["holdings"]:
        h["transactions"] = [{"id": t.id, "date": t.trade_date.isoformat(), "kind": t.kind, "quantity": t.quantity, "price": t.price,
                              "amount_minor": t.amount_minor, "fees_minor": t.fees_minor, "note": t.note}
                             for t in s.scalars(select(InvestmentTransaction).where(InvestmentTransaction.holding_id == h["holding_id"])
                                                .order_by(InvestmentTransaction.trade_date.desc()))]
    return p


@router.post("/holdings")
def create_holding(body: dict = Body(...), s: Session = Depends(get_session)):
    if not body.get("name"):
        raise HTTPException(400, "name required")
    h = Holding(name=str(body["name"])[:160], symbol=body.get("symbol"), asset_class=body.get("asset_class", "stock"),
                currency=str(body.get("currency", "SGD")).upper(), account_id=body.get("account_id"), notes=body.get("notes"))
    s.add(h)
    s.flush()
    audit(s, "create", "holding", h.id, {})
    s.commit()
    return {"id": h.id}


def _dec(body: dict, key: str) -> Decimal | None:
    v = body.get(key)
    if v in (None, ""):
        return None
    try:
        return Decimal(str(v).replace(",", ""))
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"{key} must be a number") from exc


@router.post("/holdings/quick")
def create_holding_quick(body: dict = Body(...), s: Session = Depends(get_session)):
    """Add a fund (e.g. a unit trust) in one step: units held, amount invested and either the latest NAV per unit
    or the current market value. Creates the holding, an opening buy and a manual price atomically."""
    name = str(body.get("name") or "").strip()
    units, invested = _dec(body, "units"), _dec(body, "invested")
    nav, value = _dec(body, "nav"), _dec(body, "market_value")
    if not name:
        raise HTTPException(400, "name required")
    if units is None or units <= 0:
        raise HTTPException(400, "units must be positive")
    if invested is None or invested < 0:
        raise HTTPException(400, "invested amount must be zero or more")
    if nav is None and value is not None:
        if value <= 0:
            raise HTTPException(400, "market value must be positive")
        nav = value / units
    if nav is not None and nav <= 0:
        raise HTTPException(400, "NAV must be positive")
    trade_date = body.get("trade_date") or date.today().isoformat()
    try:
        value_date = date.fromisoformat(body.get("value_date") or date.today().isoformat())
        if value_date < date.fromisoformat(trade_date):
            raise HTTPException(400, "the value date cannot be before the purchase date")
        with write_lock:
            h = Holding(name=name[:160], symbol=body.get("symbol") or None, asset_class=body.get("asset_class") or "unit_trust",
                        currency=str(body.get("currency") or "SGD").upper()[:3], account_id=body.get("account_id") or None,
                        notes=body.get("notes") or None)
            s.add(h)
            s.flush()
            wealth.record_investment_txn(s, h.id, {"kind": "buy", "trade_date": trade_date, "quantity": str(units),
                                                   "amount": str(invested), "note": "Opening position"})
            if nav is not None:
                s.add(SecurityPrice(holding_id=h.id, price_date=value_date, price=format(nav.normalize(), "f"), currency=h.currency,
                                    source="manual"))
            audit(s, "create", "holding", h.id, {"quick": True})
            s.commit()
    except ValueError as exc:
        s.rollback()
        raise HTTPException(400, str(exc)) from exc
    return {"id": h.id}


@router.patch("/holdings/{holding_id}")
def update_holding(holding_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    h = s.get(Holding, holding_id)
    if h is None:
        raise HTTPException(404, "not found")
    for k in ("name", "symbol", "asset_class", "account_id", "notes", "is_archived"):
        if k in body:
            setattr(h, k, body[k])
    s.commit()
    return {"ok": True}


@router.post("/holdings/{holding_id}/transactions")
def add_investment_txn(holding_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    try:
        with write_lock:
            t = wealth.record_investment_txn(s, holding_id, body)
            audit(s, "create", "investment_txn", t.id, {"kind": t.kind})
            s.commit()
    except ValueError as exc:
        s.rollback()
        raise HTTPException(400, str(exc)) from exc
    return {"id": t.id}


@router.delete("/investment-transactions/{txn_id}")
def delete_investment_txn(txn_id: int, s: Session = Depends(get_session)):
    t = s.get(InvestmentTransaction, txn_id)
    if t:
        with write_lock:
            s.delete(t)
            s.flush()
            try:
                wealth.validate_inventory(s, t.holding_id)
            except ValueError as exc:
                s.rollback()
                raise HTTPException(400, str(exc)) from exc
            audit(s, "delete", "investment_txn", txn_id, {})
            s.commit()
    return {"ok": True}


@router.post("/holdings/{holding_id}/prices")
def add_price(holding_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    h = s.get(Holding, holding_id)
    if h is None:
        raise HTTPException(404, "not found")
    d = date.fromisoformat(body.get("date") or date.today().isoformat())
    if body.get("price") in (None, "") and body.get("market_value") not in (None, ""):
        # Current value of the whole position -> price per unit on that date.
        units = Decimal(wealth.holding_position(s, h, d)["quantity"])
        if units <= 0:
            raise HTTPException(400, "no units are held on that date, so a market value cannot be converted to a price")
        value = _dec(body, "market_value")
        if value is None or value <= 0:
            raise HTTPException(400, "market value must be positive")
        price = value / units
    else:
        price = Decimal(str(body["price"]))
    if price <= 0:
        raise HTTPException(400, "price must be positive")
    row = s.scalar(select(SecurityPrice).where(SecurityPrice.holding_id == h.id, SecurityPrice.price_date == d,
                                               SecurityPrice.source == "manual"))
    if row is None:
        row = SecurityPrice(holding_id=h.id, price_date=d, price=format(price.normalize(), "f"), currency=h.currency, source="manual")
        s.add(row)
    else:
        row.price = format(price.normalize(), "f")
    s.commit()
    return {"ok": True}


# ------------------------------------------------------------------------------ goals
@router.get("/goals")
def goals(s: Session = Depends(get_session)):
    today = date.today()
    rows = [planning.goal_status(s, g, today) for g in s.scalars(select(Goal).order_by(Goal.status, Goal.id)).all()]
    for r in rows:
        r["account_ids"] = [l.account_id for l in s.scalars(select(GoalAccount).where(GoalAccount.goal_id == r["id"]))]
    return {"goals": rows, "warnings": planning.goal_allocation_warnings(s)}


def _goal_apply(s: Session, g: Goal, body: dict) -> None:
    for k in ("name", "goal_type", "color", "status", "notes"):
        if k in body:
            setattr(g, k, body[k])
    if "target_amount" in body:
        g.target_amount_minor = to_minor(Decimal(str(body["target_amount"])), "SGD")
        if g.target_amount_minor <= 0:
            raise HTTPException(400, "target must be positive")
    if "manual_amount" in body:
        g.manual_amount_minor = to_minor(Decimal(str(body["manual_amount"] or 0)), "SGD")
    if "monthly_contribution" in body:
        g.monthly_contribution_minor = to_minor(Decimal(str(body["monthly_contribution"])), "SGD") if body["monthly_contribution"] not in (None, "") else None
    if "target_date" in body:
        g.target_date = date.fromisoformat(body["target_date"]) if body["target_date"] else None


@router.post("/goals")
def create_goal(body: dict = Body(...), s: Session = Depends(get_session)):
    g = Goal(name=str(body.get("name") or "Goal")[:120], target_amount_minor=0)
    _goal_apply(s, g, body)
    s.add(g)
    s.flush()
    _set_goal_accounts(s, g, body.get("accounts"))
    audit(s, "create", "goal", g.id, {})
    s.commit()
    return {"id": g.id}


def _set_goal_accounts(s: Session, g: Goal, accounts) -> None:
    if accounts is None:
        return
    s.query(GoalAccount).filter(GoalAccount.goal_id == g.id).delete()
    for a in accounts:
        pct = int(a.get("allocation_pct", 100))
        if not (1 <= pct <= 100):
            raise HTTPException(400, "allocation must be between 1 and 100%")
        s.add(GoalAccount(goal_id=g.id, account_id=int(a["account_id"]), allocation_pct=pct))


@router.patch("/goals/{goal_id}")
def update_goal(goal_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    g = s.get(Goal, goal_id)
    if g is None:
        raise HTTPException(404, "not found")
    _goal_apply(s, g, body)
    _set_goal_accounts(s, g, body.get("accounts"))
    s.commit()
    return {"ok": True}


@router.delete("/goals/{goal_id}")
def delete_goal(goal_id: int, s: Session = Depends(get_session)):
    g = s.get(Goal, goal_id)
    if g:
        s.delete(g)
        s.commit()
    return {"ok": True}


@router.post("/goals/what-if")
def goals_what_if(body: dict = Body(...), s: Session = Depends(get_session)):
    from app.services import analytics as AN
    today = date.today()
    ms = date(today.year, today.month, 1)
    a, b = AN.add_months(ms, -3), ms
    from datetime import timedelta
    series = [m for m in AN.monthly_series(s, AN.Filters(start=a, end=b - timedelta(days=1))) if m["has_data"]]
    base = int(sum(m["savings_minor"] for m in series) / len(series)) if series else 0
    if body.get("monthly_saving") not in (None, ""):
        base = to_minor(Decimal(str(body["monthly_saving"])), "SGD")
    cat_minor = 0
    if body.get("category_id"):
        f = AN.Filters(start=a, end=b - timedelta(days=1), category_ids=[int(body["category_id"])])
        cat_minor = AN.totals(s, f)["expense_minor"] // 3
    target = current = None
    if body.get("goal_id"):
        g = s.get(Goal, int(body["goal_id"]))
        if g:
            st = planning.goal_status(s, g, today)
            target, current = st["target_minor"], st["current_minor"]
    res = planning.what_if(base, to_minor(Decimal(str(body.get("extra") or 0)), "SGD"), cat_minor,
                           Decimal(str(body.get("reduce_pct") or 0)), int(body.get("months") or 12), target, current or 0)
    res["basis"] = f"average monthly net savings over {len(series)} complete month(s)" if body.get("monthly_saving") in (None, "") else "your input"
    return res


# ------------------------------------------------------------------------------ exchange rates
@router.get("/fx-rates")
def fx_rates(s: Session = Depends(get_session)):
    from sqlalchemy import func
    from app.models import Transaction
    missing = s.scalar(select(func.count()).select_from(Transaction).where(Transaction.base_amount_minor.is_(None),
                                                                           Transaction.deleted_at.is_(None))) or 0
    rows = s.scalars(select(ExchangeRate).order_by(ExchangeRate.rate_date.desc()).limit(500)).all()
    return {"rates": [{"id": r.id, "base": r.base, "quote": r.quote, "date": r.rate_date.isoformat(), "rate": r.rate, "source": r.source}
                      for r in rows], "missing_conversions": missing,
            "note": "Rates are entered manually (no automatic downloads). Bank-settled amounts are never re-converted."}


@router.post("/fx-rates")
def add_fx_rate(body: dict = Body(...), s: Session = Depends(get_session)):
    try:
        with write_lock:
            wealth.add_rate(s, str(body["base"]).upper(), str(body.get("quote", "SGD")).upper(), date.fromisoformat(body["date"]),
                            str(body["rate"]), "manual")
            fixed = wealth.apply_missing_rates(s) if body.get("apply", True) else 0
            s.commit()
    except (ValueError, KeyError) as exc:
        s.rollback()
        raise HTTPException(400, str(exc)) from exc
    return {"ok": True, "converted": fixed}


@router.delete("/fx-rates/{rate_id}")
def delete_fx_rate(rate_id: int, s: Session = Depends(get_session)):
    r = s.get(ExchangeRate, rate_id)
    if r:
        s.delete(r)
        s.commit()
    return {"ok": True}


@router.post("/holdings/{holding_id}/csv")
def import_trades(holding_id: int, body: dict = Body(...), s: Session = Depends(get_session)):
    """One UTF-8 trade file per holding. Validate and commit all rows together."""
    import csv
    import hashlib
    import io
    import json
    import re

    from app.models import AuditLog

    raw = body.get("csv")
    if not isinstance(raw, str) or len(raw) > 512_000 or "\x00" in raw:
        raise HTTPException(400, "Expected a UTF-8 CSV up to 512 KB")
    line = 1
    with write_lock:
        holding = s.get(Holding, holding_id)
        if not holding or holding.is_archived:
            raise HTTPException(404, "Select an active holding")
        try:
            reader = csv.DictReader(io.StringIO(raw.lstrip("\ufeff")), strict=True)
            keys = reader.fieldnames or []
            allowed = {"trade_date", "kind", "quantity", "amount", "price", "fees", "currency", "note"}
            if not {"trade_date", "kind"} <= set(keys) <= allowed or len(set(keys)) != len(keys):
                raise ValueError("Invalid or repeated column names")
            rows = []
            for line, row in enumerate(reader, 2):
                if line > 1001 or None in row or None in row.values():
                    raise ValueError("Check column count and 1,000-row limit")
                values = {k: v.strip() for k, v in row.items() if v.strip()}
                if values.get("currency", holding.currency) != holding.currency:
                    raise ValueError("Currency does not match the holding")
                for key in ("price", "quantity", "amount", "fees"):
                    if key in values and not re.fullmatch(r"[0-9]{1,12}(?:\.[0-9]{1,10})?", values[key]):
                        raise ValueError(f"Invalid {key}")
                kind = values.get("kind")
                if not kind or not values.get("trade_date"):
                    raise ValueError("Trade date and activity are required")
                if date.fromisoformat(values["trade_date"]).isoformat() != values["trade_date"]:
                    raise ValueError("Use YYYY-MM-DD")
                amount = Decimal(values.get("amount", "0"))
                price = Decimal(values.get("price", "0"))
                if kind in ("buy", "sell", "reinvest") and (amount if "amount" in values else price) <= 0:
                    raise ValueError("Enter gross amount or unit price")
                if kind in ("dividend", "fee") and amount <= 0:
                    raise ValueError("Enter a positive amount")
                rows.append((line, values))
            if not rows:
                raise ValueError("Empty trade file")
            rows.sort(key=lambda item: item[1]["trade_date"])
            digest = hashlib.sha256(json.dumps([r for _, r in rows], sort_keys=True).encode()).hexdigest()
            previous = s.scalars(select(AuditLog.details).where(AuditLog.entity_id == holding_id,
                                                                  AuditLog.action == "holding_csv"))
            if any(r.get("digest") == digest for r in previous):
                raise HTTPException(409, "This trade file was already imported")
            for line, values in rows:
                wealth.record_investment_txn(s, holding_id, values)
            units = Decimal(0)
            for txn in s.scalars(select(InvestmentTransaction).where(InvestmentTransaction.holding_id == holding_id)
                                 .order_by(InvestmentTransaction.trade_date, InvestmentTransaction.id)):
                qty = Decimal(txn.quantity or "0")
                if txn.kind in ("buy", "reinvest", "transfer_in"):
                    units += qty
                elif txn.kind in ("sell", "transfer_out"):
                    units -= qty
                elif txn.kind == "split":
                    units *= qty
                if units < 0:
                    raise ValueError("Trades would leave a negative position")
            audit(s, "holding_csv", "holding", holding_id, {"digest": digest, "count": len(rows)})
            s.commit()
            return {"imported": len(rows)}
        except (csv.Error, ValueError, ArithmeticError) as exc:
            s.rollback()
            raise HTTPException(400, f"Trade file row {line}: {exc}") from exc
