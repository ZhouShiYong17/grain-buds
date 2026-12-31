"""Wealth overview: per-account values grouped by bank, standalone unit trusts in net worth, spending per account."""
from __future__ import annotations

import os
from datetime import date
from decimal import Decimal

import pytest
from fastapi.testclient import TestClient

os.environ["FM_DISABLE_AI_RUNTIME"] = "1"


@pytest.fixture
def client(env):
    from app.main import create_app
    from app.security import passkeys
    with TestClient(create_app(), base_url="http://127.0.0.1:8765") as c:
        c.headers["X-FM-Token"] = passkeys.new_session()
        yield c


def test_standalone_unit_trust_counts_once_in_net_worth(s, h):
    from app.models import Holding, SecurityPrice
    from app.services import wealth
    savings = h.account(s, "DBS Savings", "savings", "dbs", "1234")
    h.import_section(s, h.section([(date(2025, 3, 25), "GIRO SALARY ACME", 5000, {"balance_after": Decimal("15000")})],
                                  opening=10000, closing=15000))
    # Unit trust bought through the bank account (not a brokerage account) and one with no account at all.
    linked = Holding(name="Global Equity Fund", asset_class="unit_trust", currency="SGD", account_id=savings.id)
    loose = Holding(name="Income Fund", asset_class="unit_trust", currency="SGD")
    s.add_all([linked, loose])
    s.flush()
    for hd, units, cost, nav in ((linked, "1000", "1500", "1.80"), (loose, "200", "2000", "9.50")):
        wealth.record_investment_txn(s, hd.id, {"kind": "buy", "trade_date": "2025-03-01", "quantity": units, "amount": cost})
        s.add(SecurityPrice(holding_id=hd.id, price_date=date(2025, 3, 20), price=nav, currency="SGD"))
    s.flush()
    nw = wealth.net_worth(s, date(2025, 3, 31))
    assert nw["investments_minor"] == 180000 + 190000
    assert nw["net_worth_minor"] == 1500000 + 370000
    assert nw["complete"]
    # Before the purchase date the funds are not held.
    assert wealth.net_worth(s, date(2025, 2, 28))["investments_minor"] == 0


def test_unpriced_fund_marks_total_incomplete(s, h):
    from app.models import Holding
    from app.services import wealth
    hd = Holding(name="Unpriced Fund", asset_class="unit_trust", currency="SGD")
    s.add(hd)
    s.flush()
    wealth.record_investment_txn(s, hd.id, {"kind": "buy", "trade_date": "2025-03-01", "quantity": "10", "amount": "100"})
    nw = wealth.net_worth(s, date(2025, 3, 31))
    assert not nw["complete"] and "Unpriced Fund" in nw["unknown_balances"]


def test_overview_groups_and_spending_by_account(client):
    dbs = next(i for i in client.get("/api/reference").json()["institutions"] if i["code"] == "dbs")
    ocbc = next(i for i in client.get("/api/reference").json()["institutions"] if i["code"] == "ocbc")
    sav = client.post("/api/accounts", json={"name": "DBS Savings", "account_type": "savings", "institution_id": dbs["id"],
                                             "opening_balance": "1000", "opening_balance_date": "2026-05-01"}).json()
    card = client.post("/api/accounts", json={"name": "OCBC Card", "account_type": "credit_card", "institution_id": ocbc["id"],
                                              "credit_limit": "5000", "opening_balance": "0",
                                              "opening_balance_date": "2026-05-01"}).json()
    for acc, day, amt, desc in ((card, "2026-06-03", "-120.50", "NTUC FAIRPRICE"), (card, "2026-06-10", "-30", "GRAB"),
                                (sav, "2026-06-12", "-200", "SP SERVICES"), (card, "2026-05-15", "-50", "GRAB")):
        r = client.post("/api/transactions", json={"account_id": acc["id"], "txn_date": day, "amount": amt,
                                                   "description": desc, "txn_type": "expense", "currency": "SGD"})
        assert r.status_code == 200, r.text
    r = client.post("/api/holdings/quick", json={"name": "Asia Bond Fund", "units": "1,000", "invested": "1000",
                                                  "market_value": "1100", "trade_date": "2026-05-01", "value_date": "2026-06-01"})
    assert r.status_code == 200, r.text
    d = client.get("/api/wealth/overview?start=2026-06-01&end=2026-06-30&today=2026-06-30").json()
    names = [g["name"] for g in d["groups"]]
    assert names[:2] == ["DBS Bank", "OCBC Bank"] or names[:2] == ["OCBC Bank", "DBS Bank"]
    assert names[-1] == "Investments"
    inv = d["groups"][-1]
    assert inv["total_minor"] == 110000 and inv["holdings"][0]["gain_minor"] == 10000
    t = d["totals"]
    assert t["cash_minor"] == 80000 and t["cards_owed_minor"] == 20050 and t["investments_minor"] == 110000
    assert t["net_worth_minor"] == 80000 - 20050 + 110000
    spend = {a["account_id"]: a for a in d["spending"]["by_account"]}
    assert spend[card["id"]]["spend_minor"] == 15050 and spend[card["id"]]["spend_count"] == 2
    assert spend[card["id"]]["spend_prev_minor"] == 5000
    assert spend[sav["id"]]["spend_minor"] == 20000
    assert d["spending"]["total_minor"] == 35050
    assert len(spend[card["id"]]["spend_series"]) == 12
    ocbc_group = next(g for g in d["groups"] if g["name"] == "OCBC Bank")
    assert ocbc_group["accounts"][0]["available_credit_minor"] == 500000 - 20050


def test_quick_holding_validation_and_market_value_price(client):
    assert client.post("/api/holdings/quick", json={"name": "X", "units": "0", "invested": "1"}).status_code == 400
    assert client.post("/api/holdings/quick", json={"name": "", "units": "1", "invested": "1"}).status_code == 400
    hid = client.post("/api/holdings/quick", json={"name": "Fund", "units": "50", "invested": "500",
                                                    "trade_date": "2026-01-02"}).json()["id"]
    assert client.post(f"/api/holdings/{hid}/prices", json={"market_value": "600", "date": "2026-02-01"}).status_code == 200
    h = next(x for x in client.get("/api/investments").json()["holdings"] if x["holding_id"] == hid)
    assert h["price"] == "12" and h["market_value_minor"] == 60000
    # No units held before the purchase date -> a market value cannot be converted.
    assert client.post(f"/api/holdings/{hid}/prices", json={"market_value": "600", "date": "2025-12-01"}).status_code == 400
