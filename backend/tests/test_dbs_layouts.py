from datetime import date
from decimal import Decimal

from app.importing.layout import Line, Segment
from app.importing.statement_parser import parse_lines


def page(number, *rows):
    return [Line(number, i*20, i*20+10, [
        Segment(j*120, j*120+100, text) for j, text in enumerate(row.split("|"))
    ]) for i, row in enumerate(rows)]


def test_dbs_card_summary_is_not_a_purchase():
    doc = parse_lines([page(1, "DBS CREDIT CARD STATEMENT", "From 01 Dec 2021 onwards",
        "STATEMENT DATE|CREDIT LIMIT|MINIMUM PAYMENT|PAYMENT DUE DATE",
        "03 Jan 2022|$5,000.00|$0.00|25 Jan 2022",
        "DATE|DESCRIPTION|AMOUNT (S$)", "DBS YUU VISA CARD NO.: XXXX XXXX XXXX 1234",
        "PREVIOUS BALANCE|20.00", "22 DEC|PAYMENT|30.00 CR", "01 JAN|SHOP|5.00",
        "GRAND TOTAL FOR ALL CARD ACCOUNTS:|5.00 CR")])
    sec, = doc.sections
    assert sec.statement_date == date(2022, 1, 3)
    assert [(r.txn_date, r.amount) for r in sec.records] == [
        (date(2021, 12, 22), 30), (date(2022, 1, 1), -5)]
    assert sec.opening_balance + sum(r.amount for r in sec.records) == sec.closing_balance == 5


def test_dbs_history_grouped_days_across_pages():
    doc = parse_lines([page(1, "DBS Bank|Transaction History", "DBSMultiplierAccount",
        "123-456789-0", "AvailableBalance|LedgerBalance|Transactions as of:",
        "SGD300.00|SGD300.00|20 Dec2025", "November 2025", "30Nov2025",
        "Interest|SGD 1.25", "Interest Earned", "Transfer|SGD -1,200.00", "28 Nov 2025"),
        page(2, "Transaction History", "November2025-November2025", "Salary|SGD2,000.00")])
    sec, = doc.sections
    assert sec.account_last4 == "7890"
    assert [(r.txn_date, r.amount) for r in sec.records] == [
        (date(2025, 11, 30), Decimal("1.25")), (date(2025, 11, 30), -1200),
        (date(2025, 11, 28), 2000)]
