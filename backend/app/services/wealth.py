"""Net worth, investment holdings (FIFO cost basis), exchange rates."""
from __future__ import annotations

from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.accounting import ACCOUNT_TYPES, is_liability_type
from app.models import (
    Statement,
    Account, ExchangeRate, Holding, InvestmentTransaction, SecurityPrice, Transaction,
)
from app.money import convert_minor, exponent, to_minor
from app.services import ledger
from app.services.analytics import add_months
from app.services.importer import compute_base, rate_for
from app.services.planning import account_balance
from app.services.settings import base_currency

# ------------------------------------------------------------------------------ investments


def _D(x) -> Decimal:
    return Decimal(str(x)) if x not in (None, "") else Decimal(0)


def holding_position(s: Session, h: Holding, as_of: date | None = None) -> dict:
    """FIFO lots. Realised gains only from sells with known cost; never invents cost basis or prices."""
    as_of = as_of or date.today()
    txns = s.scalars(select(InvestmentTransaction).where(InvestmentTransaction.holding_id == h.id,
                                                         InvestmentTransaction.trade_date <= as_of)
                     .order_by(InvestmentTransaction.trade_date, InvestmentTransaction.id)).all()
    lots: list[list[Decimal]] = []  # [qty, cost_minor]
    realised = 0
    dividends = 0
    fees = 0
    unsupported = []
    cost_unknown = False
    for t in txns:
        qty = _D(t.quantity)
        if t.kind in ("buy", "reinvest", "transfer_in"):
            if qty <= 0:
                unsupported.append(t.id)
                continue
            cost = Decimal(t.amount_minor + t.fees_minor)
            if t.kind == "transfer_in" and t.amount_minor == 0:
                cost_unknown = True
            lots.append([qty, cost])
            fees += t.fees_minor
            if t.kind == "reinvest":
                dividends += t.amount_minor
        elif t.kind in ("sell", "transfer_out"):
            remaining = qty
            cost_used = Decimal(0)
            while remaining > 0 and lots:
                lq, lc = lots[0]
                take = min(lq, remaining)
                part = (lc * take / lq) if lq else Decimal(0)
                cost_used += part
                lots[0] = [lq - take, lc - part]
                remaining -= take
                if lots[0][0] <= 0:
                    lots.pop(0)
            if remaining > 0:
                cost_unknown = True  # sold more than recorded holdings
            fees += t.fees_minor
            if t.kind == "sell" and not cost_unknown:
                realised += int((Decimal(t.amount_minor - t.fees_minor) - cost_used).to_integral_value())
        elif t.kind == "dividend":
            dividends += t.amount_minor
        elif t.kind == "fee":
            fees += t.fees_minor or t.amount_minor
        elif t.kind == "split":
            ratio = qty if qty > 0 else Decimal(1)
            lots = [[lq * ratio, lc] for lq, lc in lots]
        else:
            unsupported.append(t.id)
    qty_held = sum((lq for lq, _ in lots), Decimal(0))
    cost_basis = int(sum((lc for _, lc in lots), Decimal(0)).to_integral_value())
    price = s.scalar(select(SecurityPrice).where(SecurityPrice.holding_id == h.id, SecurityPrice.price_date <= as_of)
                     .order_by(SecurityPrice.price_date.desc()))
    mv = None
    if price is not None:
        mv = int((qty_held * Decimal(price.price) * (10 ** exponent(h.currency))).to_integral_value())
    unrealised = (mv - cost_basis) if (mv is not None and not cost_unknown) else None
    return {"holding_id": h.id, "name": h.name, "symbol": h.symbol, "asset_class": h.asset_class, "currency": h.currency,
            "account_id": h.account_id, "quantity": str(qty_held.normalize()) if qty_held else "0",
            "cost_basis_minor": cost_basis if not cost_unknown else None, "market_value_minor": mv,
            "price": price.price if price else None, "price_date": price.price_date.isoformat() if price else None,
            "price_source": price.source if price else None, "unrealised_gain_minor": unrealised,
            "realised_gain_minor": realised if not cost_unknown else None, "dividends_minor": dividends, "fees_minor": fees,
            "cost_method": "FIFO", "cost_basis_known": not cost_unknown, "unsupported_transaction_ids": unsupported,
            "stale_price": price is None or (as_of - price.price_date).days > 31}


def _statement_positions(s: Session, as_of: date, base: str) -> list[dict]:
    """One snapshot per bank account. Never infer cost, activity or earlier positions."""
    manual = {(h.name.casefold().strip(), h.currency) for h in
              s.scalars(select(Holding).where(Holding.is_archived.is_(False)))}
    seen = set()
    rows = []
    statements = select(Statement).join(Account, Statement.account_id == Account.id).where(
        Statement.deleted_at.is_(None), Statement.period_end <= as_of, Account.is_archived.is_(False),
        Account.include_in_net_worth.is_(True)).order_by(Statement.period_end.desc(), Statement.id.desc())
    for st in s.scalars(statements):
        positions = (st.detected or {}).get("holdings")
        if positions is None or st.account_id in seen:
            continue
        seen.add(st.account_id)
        for index, pos in enumerate(positions):
            if (pos["name"].casefold().strip(), pos["currency"]) in manual:
                continue
            mv = _to_base(s, pos["market_value_minor"], pos["currency"], base, as_of)
            rows.append(dict(pos, holding_id=-(st.id * 10000 + index), symbol=None, asset_class="unit_trust",
                account_id=st.account_id, price_source="statement", statement_id=st.id,
                stale_price=(as_of - date.fromisoformat(pos["price_date"])).days > 31,
                cost_basis_known=False, cost_basis_minor=None, cost_basis_base_minor=None,
                realised_gain_minor=None, unrealised_gain_minor=None, fees_minor=None, dividends_minor=None,
                market_value_base_minor=mv, cost_method=None, unsupported_transaction_ids=[]))
    return rows


def portfolio(s: Session, as_of: date | None = None) -> dict:
    base = base_currency(s)
    rows = [holding_position(s, h, as_of) for h in s.scalars(select(Holding).where(Holding.is_archived.is_(False))).all()]
    rows.extend(_statement_positions(s, as_of or date.today(), base))
    tot_mv = tot_cost = tot_real = tot_div = 0
    missing = []
    for r in rows:
        mv_b = _to_base(s, r["market_value_minor"], r["currency"], base, as_of)
        r["market_value_base_minor"] = mv_b
        if mv_b is None:
            missing.append(r["name"])
        else:
            tot_mv += mv_b
        tot_cost += _to_base(s, r["cost_basis_minor"], r["currency"], base, as_of) or 0
        tot_real += _to_base(s, r["realised_gain_minor"], r["currency"], base, as_of) or 0
        tot_div += _to_base(s, r["dividends_minor"], r["currency"], base, as_of) or 0
    alloc = defaultdict(int)
    for r in rows:
        if r.get("market_value_base_minor"):
            alloc[r["asset_class"]] += r["market_value_base_minor"]
    return {"holdings": rows, "total_market_value_minor": tot_mv, "total_cost_minor": tot_cost,
            "total_realised_minor": tot_real, "total_dividends_minor": tot_div,
            "total_unrealised_minor": tot_mv - tot_cost if not missing and all(r["cost_basis_known"] for r in rows) else None, "unvalued": missing,
            "allocation": [{"asset_class": k, "amount_minor": v} for k, v in sorted(alloc.items(), key=lambda kv: -kv[1])],
            "note": "Prices are manual or imported values — never fetched or invented. Unrealised gains are shown only "
                    "when a price and the full cost basis are known."}


def _to_base(s: Session, minor: int | None, ccy: str, base: str, as_of: date | None) -> int | None:
    if minor is None:
        return None
    if ccy == base:
        return minor
    r = rate_for(s, ccy, base, as_of or date.today())
    return convert_minor(minor, ccy, base, r[0]) if r else None


def validate_inventory(s: Session, holding_id: int, proposed=None) -> None:
    # Stable sort appends a new trade after existing trades on the same day.
    tx = InvestmentTransaction
    rows = list(s.execute(select(tx.trade_date, tx.kind, tx.quantity).where(
        tx.holding_id == holding_id).order_by(tx.trade_date, tx.id)))
    if proposed:
        rows.append(proposed)
    held = Decimal(0)
    for day, kind, quantity in sorted(rows, key=lambda row: row[0]):
        if kind in ("buy", "reinvest", "transfer_in"):
            held += _D(quantity)
        elif kind == "split":
            held *= _D(quantity)
        elif kind in ("sell", "transfer_out"):
            held -= _D(quantity)
            if held < 0:
                raise ValueError(f"cannot sell more units than currently held on {day}")


def record_investment_txn(s: Session, holding_id: int, data: dict) -> InvestmentTransaction:
    h = s.get(Holding, holding_id)
    if h is None:
        raise ValueError("holding not found")
    kind = data["kind"]
    if kind not in ("buy", "sell", "dividend", "reinvest", "fee", "transfer_in", "transfer_out", "split"):
        raise ValueError("unsupported investment transaction type (record corporate actions manually or mark for review)")
    qty = data.get("quantity")
    if kind in ("buy", "sell", "reinvest", "transfer_in", "transfer_out", "split") and _D(qty) <= 0:
        raise ValueError("quantity must be positive")
    if kind in ("sell", "transfer_out", "split"):
        validate_inventory(s, holding_id, (date.fromisoformat(data["trade_date"]), kind, _D(qty)))
    amount = data.get("amount")
    if amount in (None, "") and data.get("price") not in (None, "") and qty not in (None, ""):
        amount = _D(qty) * _D(data["price"])
    t = InvestmentTransaction(holding_id=h.id, trade_date=date.fromisoformat(data["trade_date"]), kind=kind,
                              quantity=str(qty) if qty not in (None, "") else None,
                              price=str(data["price"]) if data.get("price") not in (None, "") else None,
                              amount_minor=to_minor(_D(amount), h.currency) if amount not in (None, "") else 0,
                              fees_minor=to_minor(_D(data.get("fees") or 0), h.currency), currency=h.currency,
                              linked_transaction_id=data.get("linked_transaction_id"), note=data.get("note"))
    s.add(t)
    s.flush()
    return t


# ------------------------------------------------------------------------------ exchange rates
def add_rate(s: Session, base: str, quote: str, on: date, rate: str, source: str = "manual") -> ExchangeRate:
    r = Decimal(str(rate))
    if r <= 0:
        raise ValueError("rate must be positive")
    row = s.scalar(select(ExchangeRate).where(ExchangeRate.base == base, ExchangeRate.quote == quote,
                                              ExchangeRate.rate_date == on, ExchangeRate.source == source))
    if row is None:
        row = ExchangeRate(base=base, quote=quote, rate_date=on, rate=str(r), source=source)
        s.add(row)
    else:
        row.rate = str(r)
    s.flush()
    return row


def apply_missing_rates(s: Session) -> int:
    """Fill base amounts that were missing (never re-converts amounts that already have a base value)."""
    base = base_currency(s)
    fixed = []
    for t in s.scalars(select(Transaction).where(Transaction.base_amount_minor.is_(None), Transaction.deleted_at.is_(None))).all():
        compute_base(s, t, base)
        if t.base_amount_minor is not None:
            fixed.append(t.id)
    ledger.rebuild_for(s, fixed)
    from app.models import ReviewItem, utcnow
    for item in s.scalars(select(ReviewItem).where(ReviewItem.transaction_id.in_(fixed or [-1]),
                                                   ReviewItem.kind == "currency_ambiguity", ReviewItem.status == "open")).all():
        item.status, item.resolved_at = "resolved", utcnow()
    return len(fixed)


# ------------------------------------------------------------------------------ net worth
def account_value(s: Session, a: Account, as_of: date) -> dict:
    holdings = s.scalars(select(Holding).where(Holding.account_id == a.id, Holding.is_archived.is_(False))).all()
    if holdings and a.account_type in ("brokerage", "investment"):
        total = 0
        missing = False
        for h in holdings:
            pos = holding_position(s, h, as_of)
            v = _to_base(s, pos["market_value_minor"], h.currency, a.currency, as_of)
            if v is None:
                missing = True
            else:
                total += v
        cash = account_balance(s, a.id, as_of)
        if cash["balance_minor"] is not None and cash["known_date"]:
            total += cash["balance_minor"]
        return {"balance_minor": None if missing and total == 0 else total, "estimated": missing,
                "basis": "holdings valuation" + (" (some holdings unpriced)" if missing else ""), "stale": missing,
                "known_date": None}
    return account_balance(s, a.id, as_of)


INVESTMENT_ACCOUNT_TYPES = ("brokerage", "investment")


def is_standalone_holding(s: Session, h: Holding) -> bool:
    """A holding that no account valuation covers: no account, or an account that is not a brokerage/investment
    account (e.g. a unit trust bought through a bank savings account). Such holdings are valued on their own so
    they are neither lost from nor double counted in net worth. Holdings of accounts excluded from net worth stay
    excluded."""
    if h.is_archived:
        return False
    acc = s.get(Account, h.account_id) if h.account_id else None
    if acc is None:
        return True
    if not acc.include_in_net_worth:
        return False
    return acc.is_archived or acc.account_type not in INVESTMENT_ACCOUNT_TYPES


def standalone_holdings(s: Session, as_of: date, base: str) -> list[dict]:
    out = []
    for h in s.scalars(select(Holding).where(Holding.is_archived.is_(False)).order_by(Holding.id)).all():
        if not is_standalone_holding(s, h):
            continue
        pos = holding_position(s, h, as_of)
        if _D(pos["quantity"]) == 0:
            pos["market_value_minor"] = pos["market_value_minor"] or 0
        pos["market_value_base_minor"] = _to_base(s, pos["market_value_minor"], h.currency, base, as_of)
        pos["cost_basis_base_minor"] = _to_base(s, pos["cost_basis_minor"], h.currency, base, as_of)
        out.append(pos)
    out.extend(_statement_positions(s, as_of, base))
    return out


def net_worth(s: Session, as_of: date | None = None) -> dict:
    as_of = as_of or date.today()
    base = base_currency(s)
    assets = liabilities = liquid = cpf = invest = cards = loans = 0
    accounts = []
    unknown = []
    for a in s.scalars(select(Account).where(Account.is_archived.is_(False)).order_by(Account.id)).all():
        if not a.include_in_net_worth:
            continue
        v = account_value(s, a, as_of)
        bal = v.get("balance_minor")
        base_val = _to_base(s, bal, a.currency, base, as_of) if bal is not None else None
        meta = ACCOUNT_TYPES.get(a.account_type, {})
        row = {"account_id": a.id, "name": a.name, "type": a.account_type, "group": meta.get("group"),
               "currency": a.currency, "balance_minor": bal, "base_minor": base_val, "basis": v.get("basis"),
               "estimated": v.get("estimated"), "stale": v.get("stale"), "known_date": v.get("known_date"),
               "liability": is_liability_type(a.account_type)}
        accounts.append(row)
        if base_val is None:
            unknown.append(a.name)
            continue
        if row["liability"]:
            liabilities += -base_val if base_val < 0 else 0
            assets += base_val if base_val > 0 else 0  # credit balance on a card
            if a.account_type == "credit_card":
                cards += -min(base_val, 0)
            else:
                loans += -min(base_val, 0)
        else:
            assets += base_val
            if meta.get("liquid"):
                liquid += base_val
            if meta.get("group") == "cpf":
                cpf += base_val
            if meta.get("group") == "investment":
                invest += base_val
    alloc = defaultdict(int)
    for r in accounts:
        if r["base_minor"] and not r["liability"] and r["base_minor"] > 0:
            alloc[r["group"] or "other"] += r["base_minor"]
    holdings = standalone_holdings(s, as_of, base)
    for h in holdings:
        v = h["market_value_base_minor"]
        if v is None:
            unknown.append(h["name"])
            continue
        assets += v
        invest += v
        if v > 0:
            alloc["investment"] += v
    return {"as_of": as_of.isoformat(), "assets_minor": assets, "liabilities_minor": liabilities,
            "net_worth_minor": assets - liabilities, "liquid_minor": liquid, "cpf_minor": cpf, "investments_minor": invest,
            "credit_card_outstanding_minor": cards, "loans_minor": loans, "accounts": accounts, "holdings": holdings,
            "unknown_balances": unknown, "allocation": [{"group": k, "amount_minor": v} for k, v in alloc.items()],
            "complete": not unknown,
            "note": None if not unknown else f"{len(unknown)} account(s) or holding(s) have no known value and are excluded: "
                                             + ", ".join(unknown[:5])}


def net_worth_history(s: Session, months: int = 12, today: date | None = None) -> list[dict]:
    today = today or date.today()
    out = []
    for i in range(months - 1, -1, -1):
        me = add_months(date(today.year, today.month, 1), -i + 1) - timedelta(days=1)
        if me > today:
            me = today
        nw = net_worth(s, me)
        out.append({"date": me.isoformat(), "net_worth_minor": nw["net_worth_minor"], "assets_minor": nw["assets_minor"],
                    "liabilities_minor": nw["liabilities_minor"], "complete": nw["complete"],
                    "unknown": len(nw["unknown_balances"])})
    return out
