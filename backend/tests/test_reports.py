from datetime import date

from app.services import reports as RP


def _data(s, h):
    h.account(s, "DBS Card", "credit_card", "dbs", "4321")
    h.import_section(s, h.section([(date(2025, 3, 3), "=HYPERLINK(\"http://evil\")", -25), (date(2025, 3, 9), "FOODPANDA SG 外卖", -30),
                                   (date(2025, 3, 12), "UNIQLO ION", -80)], stype="credit_card", last4="4321"))
    s.commit()
    return RP.build(s, "monthly", date(2025, 3, 1), date(2025, 3, 31), today=date(2025, 4, 2))


def test_report_exports(s, h, env):
    d = _data(s, h)
    assert d["summary"]["expense_minor"] == 13500
    csvb = RP.to_csv(d).decode("utf-8")
    assert "'=HYPERLINK" in csvb and "\n=HYPERLINK" not in csvb
    x = RP.to_xlsx(d)
    from openpyxl import load_workbook
    import io
    wb = load_workbook(io.BytesIO(x))
    assert {"Summary", "Categories", "Transactions"} <= set(wb.sheetnames)
    vals = [c.value for row in wb["Transactions"].iter_rows() for c in row if isinstance(c.value, str)]
    assert not any(v.startswith("=") for v in vals)
    pdf = RP.to_pdf(d)
    assert pdf[:4] == b"%PDF" and len(pdf) > 5000
    htmlb = RP.to_html(d).decode()
    assert "Executive summary" in htmlb and "&lt;" not in d["title"]
    pdf_zh = RP.to_pdf(RP.build(s, "monthly", date(2025, 3, 1), date(2025, 3, 31), lang="zh", today=date(2025, 4, 2)), "zh")
    assert pdf_zh[:4] == b"%PDF"


def test_report_incomplete_coverage_flag(s, h):
    h.account(s, "DBS Savings", "savings", "dbs", "1234")
    h.import_section(s, h.section([(date(2025, 3, 3), "NTUC", -10)], start=date(2025, 3, 1), end=date(2025, 3, 10)))
    s.commit()
    d = RP.build(s, "monthly", date(2025, 3, 1), date(2025, 3, 31), today=date(2025, 4, 2))
    assert d["coverage"]["status"] == "incomplete"
    assert "incomplete" in d["commentary"]
    assert "incomplete" in RP.to_html(d).decode()
