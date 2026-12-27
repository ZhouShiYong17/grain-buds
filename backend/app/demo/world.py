"""Deterministic synthetic Singapore financial world (for demo mode, sample statements and tests).

Everything here is fictional: names, account numbers, balances and amounts are generated. Merchant names are
generic public businesses used only as transaction descriptions."""
from __future__ import annotations

import calendar
import random
from dataclasses import dataclass, field
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal

from app.importing.model import ParsedRecord, ParsedSection

D = Decimal
CENT = D("0.01")


def q(x) -> Decimal:
    return D(str(x)).quantize(CENT, rounding=ROUND_HALF_UP)


@dataclass
class WAccount:
    key: str
    name: str
    atype: str
    inst: str
    last4: str
    number: str
    opening: Decimal
    cycle_day: int | None = None  # card statement day
    label: str = ""


@dataclass
class WTxn:
    d: date
    desc: str
    amount: Decimal                    # signed, account perspective
    orig_amount: Decimal | None = None
    orig_ccy: str | None = None
    tags: list[str] = field(default_factory=list)
    kind: str = ""                     # hint for demo post-processing (reimbursement, refund_of, ...)
    ref: str | None = None


ACCOUNTS = [
    WAccount("dbs_sav", "DBS Multiplier Account", "savings", "dbs", "4471", "120-38804-471", q(18250.40), label="DBS MULTIPLIER ACCOUNT"),
    WAccount("ocbc_sav", "OCBC 360 Account", "savings", "ocbc", "8812", "601-228812-001", q(24100.00), label="OCBC 360 ACCOUNT"),
    WAccount("posb_sav", "POSB Everyday Savings", "savings", "posb", "3305", "198-73305-0", q(2140.75), label="POSB SAVINGS ACCOUNT"),
    WAccount("dbs_card", "DBS Live Fresh Card", "credit_card", "dbs", "7016", "4119-1100-2233-7016", q(0), cycle_day=22,
             label="DBS LIVE FRESH CARD"),
    WAccount("ocbc_card", "OCBC 365 Credit Card", "credit_card", "ocbc", "2290", "5420-8800-1144-2290", q(0), cycle_day=5,
             label="OCBC 365 CREDIT CARD"),
    WAccount("uob_card", "UOB One Card", "credit_card", "uob", "9583", "4265-8811-0042-9583", q(0), cycle_day=14,
             label="UOB ONE CARD"),
]
ACC = {a.key: a for a in ACCOUNTS}


def month_iter(start: date, end: date):
    cur = date(start.year, start.month, 1)
    while cur <= end:
        yield cur
        cur = date(cur.year + (cur.month == 12), cur.month % 12 + 1, 1)


def _day(m: date, day: int) -> date:
    return date(m.year, m.month, min(day, calendar.monthrange(m.year, m.month)[1]))


class World:
    def __init__(self, end: date, months: int = 13, seed: int = 20240601):
        self.rng = random.Random(seed)
        self.end = end
        first = date(end.year, end.month, 1)
        for _ in range(months - 1):
            first = date(first.year - (first.month == 1), (first.month - 2) % 12 + 1, 1)
        self.start = first
        self.txns: dict[str, list[WTxn]] = {a.key: [] for a in ACCOUNTS}
        self.holdings: list[dict] = []
        self.notes: dict = {}
        self._build()

    # ------------------------------------------------------------------ helpers
    def add(self, acc: str, d: date, desc: str, amount, **kw) -> WTxn | None:
        if d > self.end or d < self.start:
            return None
        t = WTxn(d, desc, q(amount), **kw)
        self.txns[acc].append(t)
        return t

    def r(self, a: float, b: float) -> Decimal:
        return q(self.rng.uniform(a, b))

    def days(self, m: date, n: int) -> list[date]:
        last = calendar.monthrange(m.year, m.month)[1]
        return sorted(_day(m, self.rng.randint(1, last)) for _ in range(n))

    # ------------------------------------------------------------------ world
    def _build(self) -> None:
        rng = self.rng
        months = list(month_iter(self.start, self.end))
        trip_month = months[min(5, len(months) - 1)]
        big_month = months[min(9, len(months) - 1)]
        self.notes = {"trip_month": trip_month.isoformat(), "big_purchase_month": big_month.isoformat()}
        for i, m in enumerate(months):
            # ---- income (DBS)
            salary = q(6850 + (150 if i >= 7 else 0))
            self.add("dbs_sav", _day(m, 25), "GIRO SALARY NORTHWIND ANALYTICS PTE LTD", salary)
            if m.month in (3,):
                self.add("dbs_sav", _day(m, 27), "GIRO BONUS NORTHWIND ANALYTICS PTE LTD", q(salary * D("1.5")))
            if m.month == 12:
                self.add("dbs_sav", _day(m, 20), "GIRO AWS NORTHWIND ANALYTICS PTE LTD", salary)
            self.add("dbs_sav", _day(m, 31), "INTEREST EARNED", self.r(28, 64))
            self.add("ocbc_sav", _day(m, 31), "BONUS INTEREST", self.r(40, 85))
            self.add("posb_sav", _day(m, 31), "INTEREST CREDIT", self.r(0.1, 0.4))
            # ---- fixed outflows (DBS)
            self.add("dbs_sav", _day(m, 3), "GIRO SP SERVICES UTILITIES", -self.r(88, 142))
            self.add("dbs_sav", _day(m, 8), "GIRO AIA SINGAPORE PREMIUM", D("-182.40"))
            self.add("dbs_sav", _day(m, 26), "FUNDS TRANSFER TO OCBC 360 8812", D("-1500.00"))
            self.add("ocbc_sav", _day(m, 27), "FAST TRANSFER FROM DBS 4471", D("1500.00"))
            self.add("dbs_sav", _day(m, 28), "PAYNOW TRANSFER TO MDM LIM MEI LING", D("-800.00"), kind="family")
            self.add("dbs_sav", _day(m, 10), "FAST TRANSFER ENDOWUS SINGAPORE", D("-1000.00"), kind="invest")
            if i % 2 == 0:
                self.add("dbs_sav", _day(m, 12), "FUNDS TRANSFER TO POSB 3305", D("-200.00"))
                self.add("posb_sav", _day(m, 12), "FUNDS TRANSFER FROM DBS 4471", D("200.00"))
            # ---- cash
            for d in self.days(m, 2):
                self.add("dbs_sav", d, "ATM WITHDRAWAL DBS TAMPINES CENTRAL", D("-100.00") if rng.random() < .5 else D("-200.00"))
            # ---- hawker / NETS from POSB
            for d in self.days(m, rng.randint(5, 9)):
                self.add("posb_sav", d, rng.choice(["NETS QR KOPITIAM TAMPINES", "NETS QR OLD AIRPORT RD FOOD CTR",
                                                    "NETS QR MAXWELL FOOD CENTRE"]), -self.r(4.5, 12.5))
            # ---- DBS card: food delivery, rides, online, subscriptions, transport
            for d in self.days(m, rng.randint(8, 16) + (6 if i == len(months) - 2 else 0)):
                self.add("dbs_card", d, rng.choice(["GRABFOOD SINGAPORE", "FOODPANDA SINGAPORE", "DELIVEROO SINGAPORE"]),
                         -self.r(14, 42))
            for d in self.days(m, rng.randint(3, 7)):
                self.add("dbs_card", d, "GRAB RIDES SINGAPORE", -self.r(9, 28))
            for d in self.days(m, rng.randint(10, 16)):
                self.add("dbs_card", d, "BUS/MRT SIMPLYGO", -self.r(1.2, 4.5))
            for d in self.days(m, rng.randint(1, 4)):
                self.add("dbs_card", d, rng.choice(["SHOPEE SINGAPORE MP", "LAZADA SINGAPORE", "TAOBAO.COM"]), -self.r(12, 95))
            self.add("dbs_card", _day(m, 6), "NETFLIX.COM SINGAPORE", D("-19.98"))
            self.add("dbs_card", _day(m, 11), "SPOTIFY SINGAPORE", D("-10.98") if i < 8 else D("-11.98"))
            self.add("dbs_card", _day(m, 17), "APPLE.COM/BILL ICLOUD", D("-3.98"))
            self.add("dbs_card", _day(m, 19), "SINGTEL MOBILE BILL", -self.r(42, 48))
            # ---- OCBC card: groceries, dining
            for d in self.days(m, rng.randint(4, 7)):
                self.add("ocbc_card", d, rng.choice(["NTUC FAIRPRICE TAMPINES", "SHENG SIONG SUPERMARKET", "COLD STORAGE CENTREPOINT",
                                                     "GIANT TAMPINES"]), -self.r(18, 120))
            for d in self.days(m, rng.randint(2, 5)):
                self.add("ocbc_card", d, rng.choice(["TONKICHI ION ORCHARD", "DIN TAI FUNG PARAGON", "SUSHI TEI SERANGOON",
                                                     "PASTAMANIA TAMPINES"]), -self.r(28, 95))
            for d in self.days(m, rng.randint(2, 5)):
                self.add("ocbc_card", d, rng.choice(["STARBUCKS RAFFLES CITY", "TOAST BOX TAMPINES", "YA KUN KAYA TOAST"]),
                         -self.r(4.8, 11.5))
            # ---- UOB card: pets, health, insurance, misc
            self.add("uob_card", _day(m, 9), "PET LOVERS CENTRE TAMPINES", -self.r(55, 110))
            if i % 4 == 1:
                self.add("uob_card", _day(m, 15), "MOUNT PLEASANT VET CENTRE", -self.r(120, 260))
            if i % 3 == 0:
                self.add("uob_card", _day(m, 21), "GUARDIAN HEALTH & BEAUTY", -self.r(15, 45))
            if m.month == 7:
                self.add("uob_card", _day(m, 2), "GREAT EASTERN LIFE PREMIUM", D("-1450.00"))
            if rng.random() < 0.6:
                self.add("uob_card", _day(m, rng.randint(1, 28)), "UNIQLO ION ORCHARD", -self.r(39, 160))
            # ---- trip
            if m == trip_month:
                self.add("uob_card", _day(m, 3), "SINGAPORE AIRLINES SINGAPORE", D("-1186.40"), tags=["Japan trip"])
                for k, (desc, jpy) in enumerate([("TOKYU STAY SHINJUKU TOKYO JP", 86400), ("ICHIRAN SHIBUYA TOKYO JP", 4380),
                                                  ("JR EAST TOKYO JP", 14200), ("DON QUIJOTE SHIBUYA JP", 23650),
                                                  ("LAWSON SHINJUKU JP", 1890)]):
                    rate = D("0.00893")
                    sgd = q(D(jpy) * rate * D("1.0325"))
                    self.add("uob_card", _day(m, 12 + k), desc, -sgd, orig_amount=D(jpy), orig_ccy="JPY", tags=["Japan trip"])
                self.add("uob_card", _day(m, 18), "FCY TRANSACTION FEE", D("-14.62"), tags=["Japan trip"])
            # ---- USD online
            if i % 3 == 2:
                usd = self.r(18, 65)
                self.add("dbs_card", _day(m, 14), "AMAZON.COM SEATTLE US", -q(usd * D("1.3585")), orig_amount=usd, orig_ccy="USD")
            # ---- big unusual purchase
            if m == big_month:
                self.add("ocbc_card", _day(m, 16), "APPLE STORE ORCHARD ROAD", D("-2899.00"))
            # ---- refunds
            if i == 3:
                self.add("dbs_card", _day(m, 4), "SHOPEE SINGAPORE MP", D("-129.90"))
                self.add("dbs_card", _day(m, 13), "SHOPEE SINGAPORE MP REFUND", D("45.00"), kind="refund")
            if i == 7:
                self.add("uob_card", _day(m, 5), "UNIQLO ION ORCHARD", D("-89.80"))
                self.add("uob_card", _day(m, 9), "UNIQLO ION ORCHARD REFUND", D("89.80"), kind="refund")
            # ---- shared dinner with reimbursements
            if i in (2, 8):
                self.add("ocbc_card", _day(m, 20), "JUMBO SEAFOOD RIVERSIDE", D("-264.00"), kind="shared_meal")
                self.add("dbs_sav", _day(m, 21), "PAYNOW FROM TAN WEI JIE", D("88.00"), kind="reimbursement")
                self.add("dbs_sav", _day(m, 22), "PAYNOW FROM NUR AISYAH", D("88.00"), kind="reimbursement")
            # ---- investment sale
            if i == 8:
                self.add("dbs_sav", _day(m, 18), "TIGER BROKERS WITHDRAWAL", D("3250.00"), kind="invest_sale")
        self._card_payments()
        for k in self.txns:
            self.txns[k].sort(key=lambda t: (t.d, t.desc))
        self._holdings(months)

    def _card_payments(self) -> None:
        """Pay each card's statement balance in full ~17 days after the statement date, from DBS savings."""
        for key in ("dbs_card", "ocbc_card", "uob_card"):
            acc = ACC[key]
            for ps, pe in self.card_periods(acc):
                bal = sum((t.amount for t in self.txns[key] if ps <= t.d <= pe), D(0))
                if bal >= 0:
                    continue
                pay_day = pe + timedelta(days=17)
                if pay_day > self.end:
                    continue
                inst = {"dbs_card": "DBS", "ocbc_card": "OCBC", "uob_card": "UOB"}[key]
                self.add("dbs_sav", pay_day - timedelta(days=1), f"BILL PAYMENT {inst} CARD {acc.last4}", bal)
                self.add(key, pay_day, "PAYMENT - THANK YOU" if key != "uob_card" else "PAYMENT RECEIVED - THANK YOU", -bal)

    def card_periods(self, acc: WAccount) -> list[tuple[date, date]]:
        """Statement cycles ending on the card's statement day (first one starts at the world start)."""
        out, ps, pe = [], self.start, _day(self.start, acc.cycle_day)
        while ps <= self.end:
            out.append((ps, pe))
            ps = pe + timedelta(days=1)
            nm = date(pe.year + (pe.month == 12), pe.month % 12 + 1, 1)
            pe = _day(nm, acc.cycle_day)
        return out

    def bank_periods(self) -> list[tuple[date, date]]:
        return [(m, _day(m, 31)) for m in month_iter(self.start, self.end)]

    def _holdings(self, months: list[date]) -> None:
        price = D("3.120")
        lots = []
        for i, m in enumerate(months):
            price = (price * D(str(1 + self.rng.uniform(-0.03, 0.04)))).quantize(D("0.001"))
            lots.append({"trade_date": _day(m, 12).isoformat(), "kind": "buy", "quantity": str((D(1000) / price).quantize(D("0.0001"))),
                         "amount": "1000.00", "price": str(price)})
            if i == 8:
                lots.append({"trade_date": _day(m, 16).isoformat(), "kind": "sell", "quantity": "900", "price": str(price),
                             "amount": str(q(D(900) * price))})
        self.holdings = [{"name": "Demo Global Equity Fund (synthetic)", "symbol": "DEMO-GEF", "asset_class": "fund",
                          "currency": "SGD", "account": "Endowus (demo)", "txns": lots,
                          "price": str(price), "price_date": self.end.isoformat()}]

    # ------------------------------------------------------------------ statements
    def sections(self) -> list[tuple[str, ParsedSection]]:
        out = []
        for acc in ACCOUNTS:
            periods = self.card_periods(acc) if acc.atype == "credit_card" else self.bank_periods()
            bal = acc.opening
            for ps, pe in periods:
                pe_eff = min(pe, self.end)
                recs = [t for t in self.txns[acc.key] if ps <= t.d <= pe_eff]
                sec = ParsedSection(institution_code=acc.inst, statement_type="credit_card" if acc.atype == "credit_card" else "bank",
                                    account_last4=acc.last4, account_label=acc.label, currency="SGD", period_start=ps,
                                    period_end=pe_eff, statement_date=pe_eff, opening_balance=bal)
                running = bal
                for idx, t in enumerate(recs, start=1):
                    running += t.amount
                    sec.records.append(ParsedRecord(row_index=idx, raw_text=f"{t.d} {t.desc} {t.amount}", description=t.desc,
                                                    txn_date=t.d, amount=t.amount, original_amount=t.orig_amount,
                                                    original_currency=t.orig_ccy,
                                                    balance_after=running if acc.atype != "credit_card" else None))
                sec.closing_balance = running
                sec.total_debits = sum((-t.amount for t in recs if t.amount < 0), D(0))
                sec.total_credits = sum((t.amount for t in recs if t.amount > 0), D(0))
                bal = running
                out.append((acc.key, sec))
        return out

    def all_txns(self) -> list[tuple[str, WTxn]]:
        return [(k, t) for k, ts in self.txns.items() for t in ts]
