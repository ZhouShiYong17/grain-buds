"""Financial reports: deterministic data assembly + exports (PDF, XLSX, CSV, printable HTML).
All exports respect the active filters and neutralise spreadsheet formula injection."""
from __future__ import annotations

import re

import csv
import html
import io
from dataclasses import replace
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Budget, Category, Report, Statement
from app.money import from_minor
from app.paths import APP_DISPLAY_NAME
from app.services import analytics as AN
from app.services import planning, wealth
from app.services.coverage import coverage_matrix, period_coverage_note

KINDS = ("monthly", "quarterly", "annual", "custom", "category", "merchant", "account", "travel", "budget", "net_worth")
FORMULA_PREFIX = ("=", "+", "-", "@", "\t", "\r", "\n", "|", "%")


def safe_cell(v):
    """Neutralise spreadsheet formula injection in untrusted strings."""
    if isinstance(v, str) and v and v[0] in FORMULA_PREFIX:
        return "'" + v
    return v


def m(v: int | None) -> str:
    if v is None:
        return "—"
    d = from_minor(v, "SGD")
    return f"{'-' if v < 0 else ''}SGD {abs(d):,.2f}"


def period_for(kind: str, ref: date) -> tuple[date, date]:
    if kind == "monthly":
        return AN.month_bounds(ref.strftime("%Y-%m"))
    if kind == "quarterly":
        q0 = (ref.month - 1) // 3 * 3 + 1
        a = date(ref.year, q0, 1)
        return a, AN.add_months(a, 3) - timedelta(days=1)
    if kind == "annual":
        return date(ref.year, 1, 1), date(ref.year, 12, 31)
    return AN.month_bounds(ref.strftime("%Y-%m"))


def build(s: Session, kind: str, start: date, end: date, filters: AN.Filters | None = None, lang: str = "en",
          today: date | None = None, commentary: bool = False) -> dict:
    today = today or date.today()
    if kind not in KINDS:
        raise ValueError("unknown report type")
    f = filters.shifted(start, end) if filters else AN.Filters(start=start, end=end)
    span = (end - start).days + 1
    prev_end = start - timedelta(days=1)
    prev_start = AN.add_months(start, -((end.year - start.year) * 12 + end.month - start.month + 1)) if span >= 28 \
        else prev_end - timedelta(days=span - 1)
    prev = f.shifted(prev_start, prev_end)
    tot = AN.totals(s, f)
    ptot = AN.totals(s, prev)
    cats = AN.category_breakdown(s, f, compare=prev)
    att = AN.attribution(s, f, prev)
    merchants = AN.merchant_breakdown(s, f, 15)
    largest = AN.largest_transactions(s, f, 15)
    income = AN.income_analysis(s, f)
    cash = AN.cash_flow(s, f)
    monthly = AN.monthly_series(s, f.shifted(AN.add_months(date(end.year, end.month, 1), -11), end))
    budgets = [planning.budget_status(s, b, min(end, today), f) for b in s.scalars(select(Budget).where(Budget.is_active.is_(True))).all()]
    recurring = [r for r in planning.recurring_list(s) if r["is_active"] and r["group"] == "expense"]
    from app.services.insights import detect_anomalies
    unusual = detect_anomalies(s, start, min(end, today), create_reviews=False)[:10]
    nw_end = wealth.net_worth(s, min(end, today))
    nw_start = wealth.net_worth(s, prev_end)
    cov = period_coverage_note(s, start, min(end, today), f.account_ids)
    stmts = s.scalars(select(Statement).where(Statement.deleted_at.is_(None), Statement.period_start <= end,
                                              Statement.period_end >= start)).all()
    recon = {}
    for st in stmts:
        recon[st.reconciliation_status or "unknown"] = recon.get(st.reconciliation_status or "unknown", 0) + 1
    opportunities = _opportunities(cats, recurring, att)
    data = {
        "title": _title(kind, start, end, lang), "kind": kind, "start": start.isoformat(), "end": end.isoformat(),
        "generated_at": datetime.now().isoformat(timespec="minutes"), "currency": "SGD",
        "basis": (("仅已确认交易" if f.confirmed_only else "全部交易（含未审核）") if lang == "zh" else
                  ("confirmed transactions only" if f.confirmed_only else "all transactions (provisional included)")),
        "filters": {"accounts": f.account_ids, "categories": f.category_ids, "confirmed_only": f.confirmed_only,
                    "exclude_exceptional": f.exclude_exceptional},
        "summary": {**tot, "previous": {k: ptot[k] for k in ("income_minor", "expense_minor", "net_savings_minor", "savings_rate")},
                    "previous_period": [prev_start.isoformat(), prev_end.isoformat()]},
        "income": income, "categories": cats, "attribution": att, "merchants": merchants, "largest": largest,
        "recurring": recurring, "budgets": budgets, "unusual": unusual, "cash_flow": cash, "monthly": monthly,
        "net_worth": {"start": nw_start["net_worth_minor"], "end": nw_end["net_worth_minor"],
                      "change": nw_end["net_worth_minor"] - nw_start["net_worth_minor"], "complete": nw_end["complete"],
                      "accounts": nw_end["accounts"]},
        "coverage": cov, "reconciliation": recon, "statements": len(stmts), "opportunities": opportunities,
    }
    data["commentary"] = _deterministic_commentary(data, lang)
    data["commentary_source"] = "deterministic"
    if commentary:
        ai = _ai_commentary(data, lang)
        if ai:
            data["commentary"], data["commentary_source"] = ai, "ai (numbers verified)"
    if kind == "travel":
        travel = s.scalar(select(Category.id).where(Category.key == "travel"))
        tf = replace(f, category_ids=[travel])
        data["travel"] = {"total_minor": AN.totals(s, tf)["expense_minor"],
                          "subcategories": AN.category_breakdown(s, tf, level="leaf"),
                          "transactions": AN.largest_transactions(s, tf, 50)}
    data["transactions"] = _transactions(s, f)
    return data


def _title(kind: str, start: date, end: date, lang: str) -> str:
    names = {"monthly": ("Monthly report", "月度报告"), "quarterly": ("Quarterly report", "季度报告"),
             "annual": ("Annual report", "年度报告"), "custom": ("Financial report", "财务报告"),
             "category": ("Category report", "类别报告"), "merchant": ("Merchant report", "商家报告"),
             "account": ("Account report", "账户报告"), "travel": ("Travel report", "旅行报告"),
             "budget": ("Budget report", "预算报告"), "net_worth": ("Net worth report", "净资产报告")}
    n = names[kind][1 if lang == "zh" else 0]
    if kind == "monthly":
        return f"{n} — {start.strftime('%B %Y')}" if lang != "zh" else f"{n} — {start.year}年{start.month}月"
    return f"{n} — {start.isoformat()} to {end.isoformat()}" if lang != "zh" else f"{n} — {start.isoformat()} 至 {end.isoformat()}"


def _transactions(s: Session, f: AN.Filters) -> list[dict]:
    from app.models import Transaction
    from sqlalchemy.orm import joinedload
    from app.models import AnalyticLine
    # Recognised entries follow the same posting/refund dates and allocation filters as totals.
    # Keep unrecognised movements (e.g. transfers) as source rows when in scope.
    recognised = select(AnalyticLine.transaction_id).where(*AN._conds(f))
    other = Transaction.id.not_in(select(AnalyticLine.transaction_id)) & Transaction.txn_date.between(f.start, f.end)
    q = select(Transaction).where(*AN.report_conditions(f), Transaction.id.in_(recognised) | other)
    q = q.options(joinedload(Transaction.account), joinedload(Transaction.merchant), joinedload(Transaction.category))
    rows = s.scalars(q.order_by(Transaction.txn_date, Transaction.id).execution_options(yield_per=500))
    return [{"date": t.txn_date.isoformat(), "account": t.account.name if t.account else "", "description": t.description_raw,
             "merchant": t.merchant.name if t.merchant else "", "category": t.category.name if t.category else "",
             "type": t.txn_type, "amount_minor": t.amount_minor, "currency": t.currency, "base_minor": t.base_amount_minor,
             "status": t.review_status, "id": t.id} for t in rows]


def _opportunities(cats: list[dict], recurring: list[dict], att: dict) -> list[str]:
    out = []
    for c in cats[:8]:
        if c.get("previous_minor") and c["change_minor"] > 5000 and c["change_minor"] * 100 / c["previous_minor"] >= 25:
            out.append(f"{c['name']} rose by {m(c['change_minor'])} versus the previous period — worth reviewing.")
    subs = [r for r in recurring if r.get("is_subscription")]
    if subs:
        out.append(f"{len(subs)} active subscription(s) cost about {m(sum(r['monthly_minor'] for r in subs))} per month — "
                   "check whether each is still used.")
    for r in recurring:
        pc = r.get("price_change")
        if pc and pc["to_minor"] > pc["from_minor"]:
            out.append(f"{r['name']} increased from {m(pc['from_minor'])} to {m(pc['to_minor'])}.")
    return out[:6]


def _deterministic_commentary(d: dict, lang: str) -> str:
    sm = d["summary"]
    rate = f"{Decimal(sm['savings_rate']):.2f}%" if sm["savings_rate"] else None
    ch = sm["expense_minor"] - sm["previous"]["expense_minor"]
    top = d["attribution"]["categories"][:2]
    if lang == "zh":
        txt = f"本期收入 {m(sm['income_minor'])}，支出 {m(sm['expense_minor'])}，净储蓄 {m(sm['net_savings_minor'])}"
        txt += f"，储蓄率 {rate}。" if rate else "。本期没有已确认收入，因此不显示储蓄率。"
        if sm["previous"]["expense_minor"]:
            txt += f"支出较上期{'增加' if ch > 0 else '减少'} {m(abs(ch))}。"
        if top:
            zh_names = {c["category_id"]: (c.get("name_zh") or c["name"]) for c in d.get("categories", []) if c.get("category_id")}
            txt += "变化最大的类别：" + "；".join(f"{zh_names.get(c.get('category_id'), c['name'])}（{m(c['change_minor'])}）" for c in top) + "。"
        if d["coverage"].get("status") == "incomplete":
            txt += "注意：本期对账单覆盖不完整，数字可能偏低。"
        return txt
    txt = (f"Income was {m(sm['income_minor'])} and spending {m(sm['expense_minor'])}, leaving net savings of "
           f"{m(sm['net_savings_minor'])}" + (f" (savings rate {rate})." if rate else
                                              ". No income was recognised, so a savings rate is not shown."))
    if sm["previous"]["expense_minor"]:
        txt += f" Spending {'rose' if ch > 0 else 'fell'} by {m(abs(ch))} compared with the previous period."
    if top:
        txt += " Largest changes: " + "; ".join(f"{c['name']} ({'+' if c['change_minor'] > 0 else ''}{m(c['change_minor'])})"
                                                 for c in top) + "."
    if d["coverage"].get("status") == "incomplete":
        txt += " Statement coverage for this period is incomplete, so figures may be understated."
    return txt


def _ai_commentary(d: dict, lang: str) -> str | None:
    from app.ai.safety import unsupported_numbers
    from app.ai.tasks import ai_text
    facts = d["commentary"] + "\nTop categories: " + "; ".join(f"{c['name']} {m(c['amount_minor'])}" for c in d["categories"][:6])
    system = (f"Write a short, neutral executive summary (max 110 words) of this personal financial report in "
              f"{'Simplified Chinese' if lang == 'zh' else 'English'}. Use only the facts; copy amounts exactly. "
              "No judgement, no investment advice, no guessing reasons for purchases.")
    txt, _meta = ai_text("reports", system, facts, timeout=90)
    if not txt or unsupported_numbers(txt, facts, allow_small=12):
        return None
    return txt.strip()


# ------------------------------------------------------------------------------ CSV
def to_csv(d: dict) -> bytes:
    sio = io.StringIO()
    w = csv.writer(sio)
    w.writerow(["date", "account", "description", "merchant", "category", "type", "amount", "currency",
                "amount_sgd", "review_status"])
    for t in d["transactions"]:
        w.writerow([t["date"], safe_cell(t["account"]), safe_cell(t["description"]), safe_cell(t["merchant"]),
                    safe_cell(t["category"]), t["type"], f"{from_minor(t['amount_minor'], t['currency'])}", t["currency"],
                    f"{from_minor(t['base_minor'], 'SGD')}" if t["base_minor"] is not None else "", t["status"]])
    return ("\ufeff" + sio.getvalue()).encode("utf-8")


# ------------------------------------------------------------------------------ XLSX
def to_xlsx(d: dict) -> bytes:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter
    wb = Workbook()
    money_fmt = '#,##0.00;[Red]-#,##0.00'
    head_fill = PatternFill("solid", fgColor="1F3A5F")
    head_font = Font(color="FFFFFF", bold=True)

    def sheet(ws, headers, rows, widths=None, money_cols=()):
        ws.append(headers)
        for c in ws[1]:
            c.fill, c.font = head_fill, head_font
            c.alignment = Alignment(vertical="center")
        for r in rows:
            ws.append([safe_cell(v) for v in r])
        for col in money_cols:
            for cell in ws.iter_rows(min_row=2, min_col=col, max_col=col):
                cell[0].number_format = money_fmt
        for i, w in enumerate(widths or [], start=1):
            ws.column_dimensions[get_column_letter(i)].width = w
        ws.freeze_panes = "A2"
        if rows:
            ws.auto_filter.ref = ws.dimensions

    ws = wb.active
    ws.title = "Summary"
    sm = d["summary"]
    ws.append([d["title"]])
    ws["A1"].font = Font(bold=True, size=14)
    ws.append([f"Period {d['start']} to {d['end']} · Basis: {d['basis']} · Generated {d['generated_at']}"])
    ws.append([])
    rows = [("Income", sm["income_minor"]), ("Expenses", sm["expense_minor"]), ("Net savings", sm["net_savings_minor"]),
            ("Gross spending (before refunds)", sm["gross_expense_minor"]), ("Refunds & reimbursements", sm["offsets_minor"]),
            ("Previous period expenses", sm["previous"]["expense_minor"]), ("Net worth (end)", d["net_worth"]["end"]),
            ("Net worth change", d["net_worth"]["change"])]
    ws.append(["Metric", "SGD"])
    for c in ws[4]:
        c.fill, c.font = head_fill, head_font
    for label, v in rows:
        ws.append([label, float(from_minor(v, "SGD")) if v is not None else None])
        ws.cell(ws.max_row, 2).number_format = money_fmt
    ws.append(["Savings rate", f"{Decimal(sm['savings_rate']):.2f}%" if sm["savings_rate"] else "n/a (no income)"])
    ws.append(["Coverage", d["coverage"].get("message", "")])
    ws.append([])
    ws.append(["Commentary"])
    ws.append([safe_cell(d["commentary"])])
    ws.column_dimensions["A"].width = 38
    ws.column_dimensions["B"].width = 22

    def f(v):
        return float(from_minor(v, "SGD")) if v is not None else None
    sheet(wb.create_sheet("Categories"), ["Category", "Amount", "Previous", "Change", "Share %", "Transactions"],
          [(c["name"], f(c["amount_minor"]), f(c.get("previous_minor")), f(c.get("change_minor")),
            float(c["share_pct"]) if c["share_pct"] else None, c["count"]) for c in d["categories"]],
          [28, 14, 14, 14, 10, 12], money_cols=(2, 3, 4))
    sheet(wb.create_sheet("Merchants"), ["Merchant", "Amount", "Transactions", "Average", "First", "Last"],
          [(x["name"], f(x["amount_minor"]), x["count"], f(x["avg_minor"]), x["first_date"], x["last_date"]) for x in d["merchants"]],
          [30, 14, 12, 14, 12, 12], money_cols=(2, 4))
    sheet(wb.create_sheet("Monthly"), ["Month", "Income", "Expenses", "Savings", "Savings rate %"],
          [(x["month"], f(x["income_minor"]), f(x["expense_minor"]), f(x["savings_minor"]),
            float(x["savings_rate"]) if x["savings_rate"] else None) for x in d["monthly"]], [10, 14, 14, 14, 14], money_cols=(2, 3, 4))
    sheet(wb.create_sheet("Budgets"), ["Budget", "Period", "Available", "Spent", "Remaining", "Status"],
          [(b["name"], f"{b['period_start']}–{b['period_end']}", f(b["available_minor"]), f(b["spent_minor"]),
            f(b["remaining_minor"]), b["status"]) for b in d["budgets"]], [24, 24, 14, 14, 14, 18], money_cols=(3, 4, 5))
    sheet(wb.create_sheet("Recurring"), ["Name", "Frequency", "Typical amount", "Monthly equivalent", "Next expected"],
          [(r["name"], r["frequency"], f(r["typical_amount_minor"]), f(r["monthly_minor"]), r["next_expected_date"])
           for r in d["recurring"]], [28, 14, 16, 18, 14], money_cols=(3, 4))
    sheet(wb.create_sheet("Transactions"), ["Date", "Account", "Description", "Merchant", "Category", "Type", "Amount",
                                            "Currency", "Amount SGD", "Status"],
          [(t["date"], t["account"], t["description"], t["merchant"], t["category"], t["type"],
            float(from_minor(t["amount_minor"], t["currency"])), t["currency"], f(t["base_minor"]), t["status"])
           for t in d["transactions"]], [11, 18, 42, 22, 20, 16, 13, 9, 13, 12], money_cols=(7, 9))
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


# ------------------------------------------------------------------------------ export localisation
_ZH = {
    "Executive summary": "摘要", "Key figures": "关键数据", "Major spending categories": "主要支出类别", "Spending changes": "支出变化",
    "Income": "收入", "Top merchants": "主要商户", "Largest transactions": "最大额交易", "Recurring expenses": "周期性支出",
    "Budget performance": "预算执行", "Unusual spending": "异常支出", "Cash flow": "现金流", "Net worth": "净资产",
    "Data coverage and reconciliation": "数据覆盖与核对", "Data coverage & reconciliation": "数据覆盖与核对",
    "Opportunities to reduce spending": "可减少支出的方面", "Appendix — transactions": "附录 — 交易明细",
    "Income vs expenses (12 months; green = income, orange = expenses)": "收入与支出（12 个月；绿色为收入，橙色为支出）",
    "Expenses": "支出", "Net savings": "净储蓄", "Savings rate": "储蓄率", "Category": "类别", "Amount": "金额", "Previous": "上期",
    "Change": "变化", "Share": "占比", "Frequency effect": "频次影响", "Amount effect": "金额影响", "Driver": "原因", "Type": "类型",
    "Merchant": "商户", "Count": "笔数", "Date": "日期", "Description": "描述", "Name": "名称", "Frequency": "频率", "Typical": "典型金额",
    "Monthly": "月均", "Budget": "预算", "Spent": "已支出", "Available": "可用", "Status": "状态", "Received": "流入", "Paid": "流出",
    "Net": "净额", "Amount SGD": "金额（新元）", "No data": "无数据", "None detected.": "未发现。",
    "No specific opportunities identified.": "未发现具体可改进之处。",
    # values
    "on_track": "正常", "approaching_limit": "接近上限", "likely_to_exceed": "可能超支", "exceeded": "已超支",
    "weekly": "每周", "fortnightly": "每两周", "monthly": "每月", "quarterly": "每季度", "semiannual": "每半年", "annual": "每年", "yearly": "每年",
    "Employment income": "工资收入", "Bonus": "奖金", "Interest income": "利息收入", "Dividend income": "股息收入", "Other income": "其他收入",
}


def _tr(lang: str):
    """Return a translator for fixed report strings (numbered headings keep their number)."""
    if lang != "zh":
        return lambda x: x if not isinstance(x, str) else x.replace("_", " ") if x in ("on_track", "approaching_limit", "likely_to_exceed") else x

    def L(x):
        if not isinstance(x, str):
            return x
        mm_ = re.match(r"^(\d+\. )(.*)$", x)
        if mm_ and mm_.group(2) in _ZH:
            return mm_.group(1) + _ZH[mm_.group(2)]
        return _ZH.get(x, x)
    return L


def _cname(c: dict, lang: str) -> str:
    return (c.get("name_zh") or c.get("name") or "") if lang == "zh" else (c.get("name") or "")


# ------------------------------------------------------------------------------ HTML
def to_html(d: dict, lang: str = "en") -> bytes:
    e = html.escape
    L = _tr(lang)
    zh = lang == "zh"
    sm = d["summary"]
    rate = f"{Decimal(sm['savings_rate']):.2f}%" if sm["savings_rate"] else "n/a"

    def table(headers, rows, num_cols=()):
        h = "".join(f"<th class='{'n' if i in num_cols else ''}'>{e(L(x))}</th>" for i, x in enumerate(headers))
        b = "".join("<tr>" + "".join(f"<td class='{'n' if i in num_cols else ''}'>{e(str(v)) if v is not None else '—'}</td>"
                                     for i, v in enumerate(r)) + "</tr>" for r in rows)
        return f"<table><thead><tr>{h}</tr></thead><tbody>{b or f"<tr><td colspan=9>{L('No data')}</td></tr>"}</tbody></table>"
    maxc = max([c["amount_minor"] for c in d["categories"]] or [1]) or 1
    bars = "".join(f"<div class='bar'><span class='lbl'>{e(_cname(c, lang))}</span><span class='track'><span class='fill' "
                   f"style='width:{max(1, c['amount_minor'] * 100 // maxc)}%;background:{e(c['color'] or '#4a7')}'></span></span>"
                   f"<span class='val'>{m(c['amount_minor'])}</span></div>" for c in d["categories"][:10])
    sections = [
        ("Executive summary", f"<p>{e(d['commentary'])}</p><p class='muted'>{'评述来源' if zh else 'Commentary source'}: {e(d['commentary_source'])}</p>"),
        ("Key figures", f"<div class='kpis'><div><b>{m(sm['income_minor'])}</b><span>{L('Income')}</span></div>"
                        f"<div><b>{m(sm['expense_minor'])}</b><span>{L('Expenses')}</span></div>"
                        f"<div><b>{m(sm['net_savings_minor'])}</b><span>{L('Net savings')}</span></div>"
                        f"<div><b>{rate}</b><span>{L('Savings rate')}</span></div></div>"),
        ("Major spending categories", bars + table(["Category", "Amount", "Previous", "Change", "Share"],
                                                   [(_cname(c, lang), m(c["amount_minor"]), m(c.get("previous_minor")),
                                                     m(c.get("change_minor")), f"{c['share_pct']}%" if c["share_pct"] else "")
                                                    for c in d["categories"]], (1, 2, 3, 4))),
        ("Spending changes", table(["Category", "Change", "Driver"], [(_cname(c, lang), m(c["change_minor"]), c["driver"])
                                                                     for c in d["attribution"]["categories"][:10]], (1,))),
        ("Income", table(["Type", "Amount"], [(L(x["label"]), m(x["amount_minor"])) for x in d["income"]["by_type"]], (1,))),
        ("Top merchants", table(["Merchant", "Amount", "Count"], [(x["name"], m(x["amount_minor"]), x["count"]) for x in d["merchants"]], (1, 2))),
        ("Largest transactions", table(["Date", "Description", "Category", "Amount"],
                                       [(x["date"], x["merchant"] or x["description"], x["category"], m(x["recognised_minor"]))
                                        for x in d["largest"]], (3,))),
        ("Recurring expenses", table(["Name", "Frequency", "Typical", "Monthly"],
                                     [(r["name"], L(r["frequency"]), m(r["typical_amount_minor"]), m(r["monthly_minor"])) for r in d["recurring"]], (2, 3))),
        ("Budget performance", table(["Budget", "Spent", "Available", "Status"],
                                     [(b["name"], m(b["spent_minor"]), m(b["available_minor"]), L(b["status"])) for b in d["budgets"]], (1, 2))),
        ("Unusual spending", "".join(f"<p><b>{e(u['title'])}</b><br>{e(u['body'])}</p>" for u in d["unusual"]) or f"<p>{L('None detected.')}</p>"),
        ("Cash flow", table(["Received", "Paid", "Net"], [(m(d["cash_flow"]["cash_received_minor"]), m(d["cash_flow"]["cash_paid_minor"]),
                                                           m(d["cash_flow"]["net_cash_flow_minor"]))], (0, 1, 2))),
        ("Net worth", f"<p>{m(d['net_worth']['start'])} → <b>{m(d['net_worth']['end'])}</b> ({'变化' if zh else 'change'} {m(d['net_worth']['change'])})"
                      f"{'' if d['net_worth']['complete'] else (' — 部分余额未知' if zh else ' — some balances unknown')}</p>"),
        ("Data coverage & reconciliation", f"<p>{e(d['coverage'].get('message', ''))}</p><p>{'账单' if zh else 'Statements'}: {d['statements']} · "
                                           + ", ".join(f"{e(k)}: {v}" for k, v in d["reconciliation"].items()) + "</p>"),
        ("Opportunities to reduce spending", "<ul>" + "".join(f"<li>{e(o)}</li>" for o in d["opportunities"]) + "</ul>"
         if d["opportunities"] else f"<p>{L('No specific opportunities identified.')}</p>"),
    ]
    body = "".join(f"<section><h2>{e(L(t))}</h2>{c}</section>" for t, c in sections)
    doc = f"""<!doctype html><html lang="{'zh-CN' if lang == 'zh' else 'en'}"><head><meta charset="utf-8">
<title>{e(d['title'])}</title><style>
body{{font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;color:#1d2433;max-width:960px;margin:32px auto;padding:0 20px;line-height:1.5}}
h1{{font-size:26px;margin:0}} h2{{font-size:17px;border-bottom:2px solid #e4e8f0;padding-bottom:4px;margin-top:28px}}
.muted{{color:#6b7488;font-size:12px}} table{{width:100%;border-collapse:collapse;font-size:13px;margin-top:8px}}
th,td{{padding:6px 8px;border-bottom:1px solid #edf0f5;text-align:left}} th{{background:#f5f7fb;font-weight:600}} .n{{text-align:right;font-variant-numeric:tabular-nums}}
.kpis{{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}} .kpis div{{background:#f5f7fb;border-radius:10px;padding:14px}}
.kpis b{{display:block;font-size:18px}} .kpis span{{color:#6b7488;font-size:12px}}
.bar{{display:grid;grid-template-columns:180px 1fr 130px;gap:8px;align-items:center;font-size:13px;margin:3px 0}}
.track{{background:#eef1f6;border-radius:4px;height:10px;display:block}} .fill{{display:block;height:10px;border-radius:4px}} .val{{text-align:right}}
section{{page-break-inside:avoid}} @media print{{body{{margin:0}} section{{page-break-inside:avoid}}}}
</style></head><body><header><h1>{e(d['title'])}</h1><p class="muted">{APP_DISPLAY_NAME} · Period {d['start']} – {d['end']} ·
Basis: {e(d['basis'])} · Generated {d['generated_at']} · Amounts in SGD</p></header>{body}
<footer class="muted" style="margin-top:40px">Generated locally. Figures are derived deterministically from imported statements.</footer></body></html>"""
    return doc.encode("utf-8")


# ------------------------------------------------------------------------------ PDF
_FONT = None


def _font() -> str:
    global _FONT
    if _FONT:
        return _FONT
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    candidates = [(r"C:\Windows\Fonts\msyh.ttc", 0), (r"C:\Windows\Fonts\simhei.ttf", None), (r"C:\Windows\Fonts\simsun.ttc", 0)]
    for path, idx in candidates:
        if Path(path).exists():
            try:
                pdfmetrics.registerFont(TTFont("FMCJK", path, subfontIndex=idx) if idx is not None else TTFont("FMCJK", path))
                _FONT = "FMCJK"
                return _FONT
            except Exception:  # noqa: BLE001
                continue
    from reportlab.pdfbase.cidfonts import UnicodeCIDFont
    pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
    _FONT = "STSong-Light"
    return _FONT


def to_pdf(d: dict, lang: str = "en") -> bytes:
    from reportlab.graphics.charts.barcharts import HorizontalBarChart, VerticalBarChart
    from reportlab.graphics.shapes import Drawing
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.units import mm
    from reportlab.platypus import KeepTogether, PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
    font = _font()
    base = ParagraphStyle("b", fontName=font, fontSize=9.5, leading=13.5, textColor=colors.HexColor("#1d2433"))
    h1 = ParagraphStyle("h1", parent=base, fontSize=18, leading=23, spaceAfter=4)
    h2 = ParagraphStyle("h2", parent=base, fontSize=12.5, leading=17, spaceBefore=10, spaceAfter=5,
                        textColor=colors.HexColor("#1f3a5f"))
    muted = ParagraphStyle("m", parent=base, fontSize=8, textColor=colors.HexColor("#6b7488"))
    e = html.escape
    L = _tr(lang)
    zh = lang == "zh"

    def P(t, st=base):
        return Paragraph(e(str(L(t))), st)

    def tbl(headers, rows, widths, num_cols=()):
        data = [[P(h) for h in headers]] + [[P(v if v is not None else "—") for v in r] for r in rows] if rows else \
            [[P(h) for h in headers], [P("No data")] + [P("")] * (len(headers) - 1)]
        t = Table(data, colWidths=widths, repeatRows=1)
        st = [("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#eef2f8")), ("LINEBELOW", (0, 0), (-1, -1), 0.25, colors.HexColor("#dfe4ec")),
              ("VALIGN", (0, 0), (-1, -1), "TOP"), ("TOPPADDING", (0, 0), (-1, -1), 3), ("BOTTOMPADDING", (0, 0), (-1, -1), 3)]
        for c in num_cols:
            st.append(("ALIGN", (c, 0), (c, -1), "RIGHT"))
        t.setStyle(TableStyle(st))
        return t
    sm = d["summary"]
    rate = f"{Decimal(sm['savings_rate']):.2f}%" if sm["savings_rate"] else "n/a"
    story = [P(d["title"], h1), P(f"{APP_DISPLAY_NAME} · {d['start']} – {d['end']} · {'口径' if zh else 'Basis'}: {d['basis']} · "
                                  f"{'生成于' if zh else 'Generated'} {d['generated_at']} · {'金额单位：新元' if zh else 'Amounts in SGD'}", muted), Spacer(1, 6)]
    kpi = Table([[P("Income"), P("Expenses"), P("Net savings"), P("Savings rate")],
                 [P(m(sm["income_minor"]), h2), P(m(sm["expense_minor"]), h2), P(m(sm["net_savings_minor"]), h2), P(rate, h2)]],
                colWidths=[44 * mm] * 4)
    kpi.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, -1), colors.HexColor("#f5f7fb")), ("BOX", (0, 0), (-1, -1), 0.3, colors.HexColor("#dfe4ec"))]))
    story += [P("1. Executive summary", h2), P(d["commentary"]), P(f"{'评述来源' if zh else 'Commentary source'}: {d['commentary_source']}", muted),
              Spacer(1, 6), kpi]
    # charts
    cats = d["categories"][:8]
    if cats:
        dr = Drawing(170 * mm, 62 * mm)
        bc = HorizontalBarChart()
        bc.x, bc.y, bc.width, bc.height = 45 * mm, 4 * mm, 115 * mm, 54 * mm
        bc.data = [[float(from_minor(c["amount_minor"], "SGD")) for c in reversed(cats)]]
        bc.categoryAxis.categoryNames = [_cname(c, lang)[:22] for c in reversed(cats)]
        bc.categoryAxis.labels.fontName = font
        bc.categoryAxis.labels.fontSize = 7.5
        bc.valueAxis.labels.fontName = font
        bc.valueAxis.labels.fontSize = 7
        bc.valueAxis.valueMin = 0
        bc.bars[0].fillColor = colors.HexColor("#3f6fb5")
        bc.barWidth = 5
        dr.add(bc)
        story += [P("2. Major spending categories", h2), dr]
    story.append(tbl(["Category", "Amount", "Previous", "Change", "Share"],
                     [(_cname(c, lang), m(c["amount_minor"]), m(c.get("previous_minor")), m(c.get("change_minor")),
                       f"{c['share_pct']}%" if c["share_pct"] else "") for c in d["categories"]],
                     [55 * mm, 30 * mm, 30 * mm, 30 * mm, 20 * mm], (1, 2, 3, 4)))
    months = [x for x in d["monthly"] if x["has_data"]]
    if len(months) >= 2:
        dr2 = Drawing(170 * mm, 55 * mm)
        vc = VerticalBarChart()
        vc.x, vc.y, vc.width, vc.height = 15 * mm, 8 * mm, 150 * mm, 42 * mm
        vc.data = [[float(from_minor(x["income_minor"], "SGD")) for x in months], [float(from_minor(x["expense_minor"], "SGD")) for x in months]]
        vc.categoryAxis.categoryNames = [x["month"][2:] for x in months]
        vc.categoryAxis.labels.fontName = vc.valueAxis.labels.fontName = font
        vc.categoryAxis.labels.fontSize = vc.valueAxis.labels.fontSize = 7
        vc.valueAxis.valueMin = 0
        vc.bars[0].fillColor = colors.HexColor("#3aa17e")
        vc.bars[1].fillColor = colors.HexColor("#e07a3f")
        dr2.add(vc)
        story += [KeepTogether([P("3. Income vs expenses (12 months; green = income, orange = expenses)", h2), dr2])]
    story += [P("4. Spending changes", h2),
              tbl(["Category", "Change", "Frequency effect", "Amount effect", "Driver"],
                  [(_cname(c, lang), m(c["change_minor"]), m(c["frequency_effect_minor"]), m(c["average_amount_effect_minor"]), c["driver"])
                   for c in d["attribution"]["categories"][:10]], [40 * mm, 27 * mm, 30 * mm, 30 * mm, 43 * mm], (1, 2, 3)),
              P("5. Income", h2), tbl(["Type", "Amount"], [(x["label"], m(x["amount_minor"])) for x in d["income"]["by_type"]],
                                      [100 * mm, 40 * mm], (1,)),
              P("6. Top merchants", h2), tbl(["Merchant", "Amount", "Count"], [(x["name"], m(x["amount_minor"]), x["count"]) for x in d["merchants"]],
                                             [100 * mm, 40 * mm, 25 * mm], (1, 2)),
              P("7. Largest transactions", h2), tbl(["Date", "Description", "Category", "Amount"],
                                                    [(x["date"], (x["merchant"] or x["description"])[:48], x["category"], m(x["recognised_minor"]))
                                                     for x in d["largest"]], [22 * mm, 75 * mm, 38 * mm, 32 * mm], (3,)),
              P("8. Recurring expenses", h2), tbl(["Name", "Frequency", "Typical", "Monthly"],
                                                  [(r["name"], L(r["frequency"]), m(r["typical_amount_minor"]), m(r["monthly_minor"]))
                                                   for r in d["recurring"]], [70 * mm, 30 * mm, 32 * mm, 32 * mm], (2, 3)),
              P("9. Budget performance", h2), tbl(["Budget", "Spent", "Available", "Status"],
                                                  [(b["name"], m(b["spent_minor"]), m(b["available_minor"]), L(b["status"])) for b in d["budgets"]],
                                                  [60 * mm, 35 * mm, 35 * mm, 35 * mm], (1, 2)),
              P("10. Unusual spending", h2)]
    story += [P(f"{u['title']} — {u['body']}") for u in d["unusual"]] or [P("None detected.")]
    cf = d["cash_flow"]
    story += [P("11. Cash flow", h2), tbl(["Received", "Paid", "Net"], [(m(cf["cash_received_minor"]), m(cf["cash_paid_minor"]),
                                                                          m(cf["net_cash_flow_minor"]))], [50 * mm] * 3, (0, 1, 2)),
              P("12. Net worth", h2), P(f"{m(d['net_worth']['start'])} → {m(d['net_worth']['end'])} ({'变化' if zh else 'change'} {m(d['net_worth']['change'])})"
                                        + ("" if d["net_worth"]["complete"] else (" — 部分余额未知" if zh else " — some balances unknown"))),
              P("13. Data coverage and reconciliation", h2), P(d["coverage"].get("message", "")),
              P((f"期间账单：{d['statements']} 份。" if zh else f"Statements in period: {d['statements']}. ") + ", ".join(f"{k}: {v}" for k, v in d["reconciliation"].items())),
              P("14. Opportunities to reduce spending", h2)]
    story += [P("• " + o) for o in d["opportunities"]] or [P("No specific opportunities identified.")]
    if d.get("transactions"):
        story += [PageBreak(), P("Appendix — transactions", h2),
                  tbl(["Date", "Description", "Category", "Amount SGD"],
                      [(t["date"], (t["merchant"] or t["description"])[:52], t["category"], m(t["base_minor"])) for t in d["transactions"][:1500]],
                      [22 * mm, 85 * mm, 35 * mm, 28 * mm], (3,))]

    def footer(canvas, doc):
        canvas.saveState()
        canvas.setFont(font, 7)
        canvas.setFillColor(colors.HexColor("#8a93a6"))
        canvas.drawString(15 * mm, 10 * mm, f"{d['title']}")
        canvas.drawRightString(195 * mm, 10 * mm, f"第 {doc.page} 页" if zh else f"Page {doc.page}")
        canvas.restoreState()
    buf = io.BytesIO()
    SimpleDocTemplate(buf, pagesize=A4, leftMargin=15 * mm, rightMargin=15 * mm, topMargin=15 * mm, bottomMargin=16 * mm,
                      title=d["title"], author=APP_DISPLAY_NAME).build(story, onFirstPage=footer, onLaterPages=footer)
    return buf.getvalue()


def export(s: Session, env, d: dict, fmt: str, lang: str = "en") -> tuple[str, bytes, str]:
    fmt = fmt.lower()
    if fmt == "pdf":
        data, mime = to_pdf(d, lang), "application/pdf"
    elif fmt == "xlsx":
        data, mime = to_xlsx(d), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    elif fmt == "csv":
        data, mime = to_csv(d), "text/csv"
    elif fmt == "html":
        data, mime = to_html(d, lang), "text/html"
    else:
        raise ValueError("unsupported format")
    name = f"{d['kind']}-report-{d['start']}-to-{d['end']}.{fmt}"
    s.add(Report(kind=d["kind"], title=d["title"], period_start=date.fromisoformat(d["start"]),
                 period_end=date.fromisoformat(d["end"]), params=d["filters"], file_name=name, format=fmt,
                 includes_provisional=not d["filters"].get("confirmed_only")))
    return name, data, mime


__all__ = ["build", "export", "safe_cell", "period_for", "KINDS", "coverage_matrix"]
