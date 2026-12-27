"""CSV / XLSX / XLS statement import with automatic column mapping suggestions.

Formulas are never evaluated (openpyxl data_only reads cached values; macros rejected upstream)."""
from __future__ import annotations

import csv
import hashlib
import io
import re
from datetime import date, datetime
from decimal import Decimal

from app.importing.banks.profiles import (
    ACCOUNT_NO_RE, CARD_NO_RE, CLOSING_RE, FOREIGN_RE, OPENING_RE, detect_profile, detect_statement_type,
)
from app.importing.dates import PERIOD_RE, parse_date
from app.importing.filetypes import decode_text
from app.importing.layout import match_role
from app.importing.model import ParsedDocument, ParsedRecord, ParsedSection
from app.money import AmountParseError, normalize_currency, parse_amount

PARSER_VERSION = "1.0.0"
MAX_ROWS = 100_000


def read_rows(data: bytes, kind: str) -> list[list[str]]:
    if kind == "csv":
        text = decode_text(data)
        sample = text[:20000]
        try:
            dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
            delim = dialect.delimiter
        except csv.Error:
            delim = ","
        rows = list(csv.reader(io.StringIO(text), delimiter=delim))
    elif kind == "xlsx":
        import openpyxl
        wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        rows = []
        for ws in wb.worksheets[:5]:
            for r in ws.iter_rows(values_only=True):
                rows.append([_cell(v) for v in r])
                if len(rows) > MAX_ROWS:
                    break
            if rows:
                break
        wb.close()
    elif kind == "xls":
        import xlrd
        book = xlrd.open_workbook(file_contents=data)
        sh = book.sheet_by_index(0)
        rows = []
        for i in range(min(sh.nrows, MAX_ROWS)):
            row = []
            for j in range(sh.ncols):
                c = sh.cell(i, j)
                if c.ctype == xlrd.XL_CELL_DATE:
                    row.append(xlrd.xldate_as_datetime(c.value, book.datemode).date().isoformat())
                else:
                    row.append(_cell(c.value))
            rows.append(row)
    else:
        raise ValueError(kind)
    return [[(c or "").strip() for c in r] for r in rows[:MAX_ROWS]]


def _cell(v) -> str:
    if v is None:
        return ""
    if isinstance(v, datetime):
        return v.date().isoformat()
    if isinstance(v, date):
        return v.isoformat()
    if isinstance(v, float):
        return format(Decimal(str(v)), "f")
    return str(v)


def find_header(rows: list[list[str]]) -> tuple[int, dict[int, str]] | None:
    for i, row in enumerate(rows[:40]):
        roles: dict[int, str] = {}
        for j, cell in enumerate(row):
            r = match_role(cell) if cell else None
            if r and r not in roles.values():
                roles[j] = r
            elif r == "date" and "date" in roles.values() and "posting_date" not in roles.values():
                roles[j] = "posting_date"
        if "date" in roles.values() and ({"amount", "debit", "credit"} & set(roles.values())):
            # extra columns commonly found in exports
            for j, cell in enumerate(row):
                if j not in roles and re.search(r"currency|ccy|货币", cell, re.I):
                    roles[j] = "currency"
                elif j not in roles and re.search(r"^account|账户", cell, re.I):
                    roles[j] = "account"
                elif j not in roles and re.search(r"transaction ref|ref\d|reference", cell, re.I):
                    roles.setdefault(j, "reference")
                elif j not in roles and re.search(r"^time$|时间", cell, re.I):
                    roles[j] = "time"
            return i, roles
    return None


def header_signature(header: list[str]) -> str:
    norm = "|".join(re.sub(r"\s+", " ", h.strip().lower()) for h in header)
    return hashlib.sha256(norm.encode()).hexdigest()[:32]


def _infer_by_content(rows: list[list[str]]) -> dict[int, str]:
    """Headerless files: infer columns from values."""
    if not rows:
        return {}
    ncol = max(len(r) for r in rows[:50])
    roles: dict[int, str] = {}
    for j in range(ncol):
        vals = [r[j] for r in rows[:50] if j < len(r) and r[j]]
        if not vals:
            continue
        dates = sum(1 for v in vals if parse_date(v))
        amts = 0
        for v in vals:
            try:
                parse_amount(v)
                amts += 1
            except AmountParseError:
                pass
        if dates >= 0.8 * len(vals) and "date" not in roles.values():
            roles[j] = "date"
        elif amts >= 0.8 * len(vals):
            roles[j] = "amount" if "amount" not in roles.values() else "balance"
        elif "description" not in roles.values() and sum(len(v) for v in vals) / len(vals) > 6:
            roles[j] = "description"
    return roles


def suggest_mapping(rows: list[list[str]]) -> dict:
    found = find_header(rows)
    if found:
        idx, roles = found
        header = rows[idx]
        mapping = {"header_row": idx, "columns": {str(k): v for k, v in roles.items()},
                   "header": header, "signature": header_signature(header), "date_order": _date_order(rows[idx + 1:], roles),
                   "amount_sign": "as_is"}
        conf = 0.9 if "description" in roles.values() else 0.7
    else:
        roles = _infer_by_content(rows)
        mapping = {"header_row": -1, "columns": {str(k): v for k, v in roles.items()}, "header": [],
                   "signature": None, "date_order": _date_order(rows, roles), "amount_sign": "as_is"}
        conf = 0.5 if roles else 0.0
    mapping["confidence"] = conf
    return mapping


def _date_order(rows: list[list[str]], roles: dict[int, str]) -> str:
    """Detect day-first vs month-first from values > 12."""
    col = next((k for k, v in roles.items() if v == "date"), None)
    if col is None:
        return "dmy"
    for r in rows[:200]:
        if col < len(r):
            m = re.match(r"^(\d{1,2})[/\-.](\d{1,2})[/\-.]\d{2,4}$", r[col])
            if m:
                a, b = int(m.group(1)), int(m.group(2))
                if a > 12:
                    return "dmy"
                if b > 12:
                    return "mdy"
    return "dmy"


def mapping_is_complete(mapping: dict) -> bool:
    roles = set(mapping.get("columns", {}).values())
    return "date" in roles and bool(roles & {"amount", "debit", "credit"}) and "description" in roles


def preamble_meta(rows: list[list[str]], header_row: int) -> dict:
    text = "\n".join(" ".join(c for c in r if c) for r in rows[:max(header_row, 0) + 1] + rows[-8:])
    up = text.upper()
    profile, conf = detect_profile(up)
    meta = {"institution_code": profile.code if conf > 0 else None, "statement_type": detect_statement_type(up, profile)}
    m = PERIOD_RE.search(up)
    if m and parse_date(m.group(1)) and parse_date(m.group(3)):
        meta["period_start"], meta["period_end"] = parse_date(m.group(1)), parse_date(m.group(3))
    cm = CARD_NO_RE.search(up) or ACCOUNT_NO_RE.search(up)
    if cm:
        tail = re.sub(r"\D", "", cm.group(1))[-4:]
        meta["account_last4"] = tail if len(tail) == 4 else None
    for r in rows[:max(header_row, 0)]:
        line = " ".join(r).upper()
        amts = [c for c in r if re.search(r"\d+\.\d{2}", c)]
        if OPENING_RE.search(line) and amts:
            meta["opening_balance"] = parse_amount(amts[-1])[0]
        if CLOSING_RE.search(line) and amts:
            meta["closing_balance"] = parse_amount(amts[-1])[0]
    return meta


def parse_with_mapping(rows: list[list[str]], mapping: dict, kind: str, file_meta: dict | None = None) -> ParsedDocument:
    cols = {int(k): v for k, v in mapping["columns"].items()}
    by_role: dict[str, list[int]] = {}
    for k, v in sorted(cols.items()):
        by_role.setdefault(v, []).append(k)
    start = mapping.get("header_row", -1) + 1
    month_first = mapping.get("date_order") == "mdy"
    invert = mapping.get("amount_sign") == "inverted"
    meta = preamble_meta(rows, mapping.get("header_row", -1))
    if file_meta:
        meta.update({k: v for k, v in file_meta.items() if v is not None})
    is_card = meta.get("statement_type") == "credit_card"
    pstart, pend = meta.get("period_start"), meta.get("period_end")
    doc = ParsedDocument(parser_name=f"tabular:{meta.get('institution_code') or 'generic'}",
                         parser_version=PARSER_VERSION, extraction_method=kind, page_count=1)
    sections: dict[tuple[str, str], ParsedSection] = {}

    def cell(row, role):
        idxs = by_role.get(role, [])
        vals = [row[i] for i in idxs if i < len(row) and row[i]]
        return " ".join(vals) if vals else None

    row_no = 0
    for i, row in enumerate(rows[start:], start=start):
        if not any(row):
            continue
        raw_date = cell(row, "date")
        if not raw_date:
            continue
        joined = " ".join(row).upper()
        if OPENING_RE.search(joined) or CLOSING_RE.search(joined) or re.match(r"^\s*TOTAL", joined):
            continue
        d = parse_date(raw_date, pstart, pend, month_first=month_first)
        if d is None and not re.search(r"\d", raw_date):
            continue  # footer text
        desc = cell(row, "description") or ""
        amount = None
        raw_amount = None
        notes: list[str] = []
        try:
            if by_role.get("debit") or by_role.get("credit"):
                deb, cre = cell(row, "debit"), cell(row, "credit")
                raw_amount = f"{deb or ''}|{cre or ''}"
                dv = abs(parse_amount(deb)[0]) if deb else Decimal(0)
                cv = abs(parse_amount(cre)[0]) if cre else Decimal(0)
                amount = cv - dv
                if deb and cre and dv and cv:
                    notes.append("both debit and credit populated")
            elif by_role.get("amount"):
                raw_amount = cell(row, "amount")
                val, marker = parse_amount(raw_amount)
                if is_card and mapping.get("amount_sign", "as_is") == "as_is":
                    val = abs(val) if marker in ("CR", "NEG") else -abs(val)
                amount = -val if invert else val
        except AmountParseError:
            notes.append("unparseable amount")
        if amount is None and not notes:
            continue
        bal = None
        if by_role.get("balance") and cell(row, "balance"):
            try:
                bv, bm = parse_amount(cell(row, "balance"))
                bal = -abs(bv) if bm == "DR" else bv
            except AmountParseError:
                pass
        ccy = normalize_currency(cell(row, "currency")) if by_role.get("currency") and cell(row, "currency") else None
        acct = cell(row, "account") or "_"
        key = (acct, ccy or meta.get("currency") or "SGD")
        sec = sections.get(key)
        if sec is None:
            sec = ParsedSection(currency=ccy or meta.get("currency") or "SGD")
            if acct != "_":
                tail = re.sub(r"\D", "", acct)[-4:]
                sec.account_last4 = tail if len(tail) == 4 else None
                sec.account_label = acct
            sections[key] = sec
        row_no += 1
        posting = cell(row, "posting_date")
        rec = ParsedRecord(row_index=row_no, raw_text=",".join(row)[:1000], description=desc.strip(),
                           txn_date=d, amount=amount, raw_date=raw_date, raw_amount=raw_amount,
                           posting_date=parse_date(posting, pstart, pend, month_first) if posting else None,
                           raw_posting_date=posting, currency=ccy or sec.currency, balance_after=bal,
                           reference=(cell(row, "reference") or None), page=None, bbox=[i], method=kind,
                           confidence=1.0 if d and amount is not None else 0.3, notes=notes,
                           txn_time=cell(row, "time"))
        if rec.reference and len(rec.reference) > 80:
            rec.reference = rec.reference[:80]
        fx = FOREIGN_RE.search((cell(row, "foreign") or "").upper())
        if fx and normalize_currency(fx.group(1) or fx.group(4)) != rec.currency:
            # "Foreign Amount" column such as "USD 45.12" / "86,400 JPY": keep the original amount
            rec.original_currency = normalize_currency(fx.group(1) or fx.group(4))
            rec.original_amount = Decimal((fx.group(2) or fx.group(3)).replace(",", ""))
        sec.records.append(rec)
    for sec in sections.values() or [ParsedSection()]:
        sec.institution_code = meta.get("institution_code")
        sec.statement_type = meta.get("statement_type", "unknown")
        if sec.account_last4 is None:
            sec.account_last4 = meta.get("account_last4")
        first_dates = [r.txn_date for r in sec.records if r.txn_date]
        sec.period_start = pstart or (min(first_dates) if first_dates else None)
        sec.period_end = pend or (max(first_dates) if first_dates else None)
        if not pstart and first_dates:
            sec.warnings.append("Statement period inferred from first/last transaction dates (export has no period)")
        if len(sections) == 1:
            sec.opening_balance = meta.get("opening_balance")
            sec.closing_balance = meta.get("closing_balance")
        if is_card:
            sec.account_type_hint = "credit_card"
    doc.sections = list(sections.values()) or [ParsedSection()]
    return doc
