from datetime import date
from app.models import Transaction
from app.services.analytics import Filters, investment_flows


def test_statement_investments(s, h):
    a, b = h.account(s, "DBS"), h.account(s, "OCBC")
    for account, kind, amount, provisional, excluded in (
        (a, "investment_buy", -10000, False, False),
        (a, "investment_sell", 2400, False, False),
        (a, "investment_buy", -150, True, False),
        (a, "investment_buy", -130, False, True),
        (b, "investment_buy", None, False, False),
        (b, "cc_payment", -5000, False, False),
    ):
        s.add(Transaction(account_id=account.id, txn_date=date(2026, 10, 1), txn_type=kind,
                          amount_minor=amount or -100, currency="SGD", description_raw="test",
                          base_amount_minor=amount, is_provisional=provisional, is_excluded=excluded))
    s.flush()
    f = Filters(date(2026, 10, 1), date(2026, 10, 31))
    assert investment_flows(s, f) == {"2026-10": {"buys": 10150, "sales": 2400, "missing_fx": 1}}
    f.account_ids = [a.id]
    f.confirmed_only = True
    assert investment_flows(s, f) == {"2026-10": {"buys": 10000, "sales": 2400, "missing_fx": 0}}
    assert not investment_flows(s, f.shifted(date(2026, 11, 1), date(2026, 11, 30)))
