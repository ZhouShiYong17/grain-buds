"""Layout-driven statement parser shared by text PDFs, scanned PDFs and photos.

Strategy: detect bank + metadata from the top of the document, find the transaction table header
(per page; headers repeat), assign amount segments to columns by right-edge alignment, treat
date-led lines as new transactions and following non-date lines as wrapped descriptions."""
from __future__ import annotations

import re
from datetime import date, timedelta
from decimal import Decimal

from app.importing.banks.profiles import (
    ACCOUNT_NO_RE, ACCOUNT_TYPE_HINTS, CARD_NO_RE, CLOSING_RE, CURRENCY_HDR_RE, FOREIGN_RE, OPENING_RE,
    PERIOD_HINT_RE, SKIP_RE, STATEMENT_DATE_RE, SUPPLEMENTARY_RE, TOTAL_CREDITS_RE, TOTAL_DEBITS_RE, BankProfile,
    detect_profile, detect_statement_type,
)
from app.importing.dates import PERIOD_RE, SINGLE_DATE_RE, parse_date, parse_partial, starts_with_date
from app.importing.layout import Column, Line, assign_amount_column, detect_header
from app.importing.model import ParsedDocument, ParsedRecord, ParsedSection
from app.money import AmountParseError, looks_like_amount, normalize_currency, parse_amount

PARSER_VERSION = "1.3.0"
_TIME_RE = re.compile(r"\b([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\b")


def _last4(raw: str) -> str | None:
    digits = re.sub(r"[^\dXx*]", "", raw)
    tail = re.sub(r"[^\d]", "", digits[-4:])
    return tail if len(tail) == 4 else None


def extract_metadata(text: str, profile: BankProfile) -> dict:
    meta: dict = {}
    up = text.upper()
    m = PERIOD_RE.search(up)
    if m:
        # PERIOD_RE groups: 1=start, 2=month(start), 3=end, 4=month(end)
        a, b = parse_date(m.group(1)), parse_date(m.group(3))
        if a and b and a <= b:
            meta["period_start"], meta["period_end"] = a, b
    for line in up.splitlines():
        if STATEMENT_DATE_RE.search(line):
            d = SINGLE_DATE_RE.search(line[STATEMENT_DATE_RE.search(line).end():] or line)
            if d and parse_date(d.group(1)):
                meta["statement_date"] = parse_date(d.group(1))
                break
    if "period_start" not in meta:
        for line in up.splitlines():
            if PERIOD_HINT_RE.search(line):
                ds = [parse_date(match.group(1)) for match in SINGLE_DATE_RE.finditer(line)]
                ds = [d for d in ds if d]
                if len(ds) >= 2 and ds[0] <= ds[1]:
                    meta["period_start"], meta["period_end"] = ds[0], ds[1]
                    break
    stype = detect_statement_type(up, profile)
    meta["statement_type"] = stype
    # account / card number
    last4 = None
    if stype == "credit_card":
        cm = CARD_NO_RE.search(up)
        if cm:
            last4 = _last4(cm.group(1))
    if not last4:
        am = ACCOUNT_NO_RE.search(up)
        if am:
            last4 = _last4(am.group(1))
    meta["account_last4"] = last4
    for rx, t in ACCOUNT_TYPE_HINTS:
        if rx.search(up):
            meta["account_type_hint"] = t
            break
    if stype == "credit_card":
        meta["account_type_hint"] = "credit_card"
    cur = CURRENCY_HDR_RE.search(up)
    if cur:
        meta["currency"] = normalize_currency((cur.group(1) or cur.group(2) or "SGD").replace("S$", "SGD"))
    # derive a period when only a statement date is present
    if "period_start" not in meta and meta.get("statement_date"):
        sd = meta["statement_date"]
        prev = (sd.replace(day=1) - timedelta(days=1))
        try:
            start = prev.replace(day=min(sd.day, 28)) + timedelta(days=1)
        except ValueError:
            start = sd - timedelta(days=30)
        meta["period_start"], meta["period_end"], meta["period_estimated"] = start, sd, True
    return meta


def _amount_of(seg_text: str) -> tuple[Decimal, str | None] | None:
    try:
        return parse_amount(seg_text)
    except AmountParseError:
        return None


def _under_headings(label, values) -> dict[str, str]:
    """Pair each value of a summary row with the heading printed above it (largest horizontal overlap,
    else the nearest centre): {"TOTAL CREDIT LIMIT": "S$5,000", ...}."""
    out: dict[str, str] = {}
    for v in values.segments:
        best = max(label.segments, key=lambda h: min(v.x1, h.x1) - max(v.x0, h.x0))
        if min(v.x1, best.x1) - max(v.x0, best.x0) <= 0:
            best = min(label.segments, key=lambda h: abs((h.x0 + h.x1) - (v.x0 + v.x1)))
        out.setdefault(best.text.upper(), v.text)
    return out


def _split_amount_tokens(text: str) -> list[str]:
    """Segments may contain an amount glued to text; return trailing amount tokens."""
    toks = re.findall(r"\(?-?[\d,]+\.\d{2}\)?(?:\s*(?:CR|DR|Cr|Dr))?", text)
    return toks


class _State:
    def __init__(self, profile: BankProfile, meta: dict):
        self.profile = profile
        self.meta = meta
        self.cols: list[Column] | None = None
        self.section = ParsedSection()
        self.sections: list[ParsedSection] = []
        self.current: ParsedRecord | None = None
        self.continuations = 0
        self.card_last4: str | None = None
        self.row = 0
        self.prev_balance: Decimal | None = None
        self.last_line: Line | None = None   # last physical line of the current record


def _continues(prev: Line | None, line: Line) -> bool:
    """A wrapped description / FX line sits directly below the record it belongs to, on the same page.
    Page furniture (footers, the next page's letterhead) is further away or on another page."""
    if prev is None or prev.page != line.page:
        return False
    height = max(prev.y1 - prev.y0, line.y1 - line.y0, 1.0)
    return -0.5 * height <= line.y0 - prev.y1 <= 1.5 * height


def _new_section(st: _State, last4: str | None) -> None:
    if st.section.records or st.section.opening_balance is not None:
        st.sections.append(st.section)
    sec = ParsedSection()
    sec.account_last4 = last4
    st.section = sec
    st.current = None
    st.prev_balance = None


def _spaced(text: str) -> str:
    """OCR of DBS exports drops spaces ("20 Dec2026", "DBSMultiplierAccount"): put the obvious ones back."""
    text = re.sub(r"(?<=\d)(?=[A-Za-z])|(?<=[A-Za-z])(?=\d)", " ", text)
    text = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", text)
    return re.sub(r"\b(DBS|POSB|OCBC|UOB)(?=[A-Z][a-z])", r"\1 ", text)


_BRAND_CASE = {"VISA": "Visa", "MASTERCARD": "Mastercard", "AMEX": "Amex", "YUU": "yuu", "UOB": "UOB", "DBS": "DBS",
               "OCBC": "OCBC", "POSB": "POSB", "PPV": "PPV", "KF": "KF", "SQ": "SQ"}


def _card_label(prefix: str) -> str | None:
    """'DBS YUU VISA CARD NO.:' -> 'yuu Visa'. The product name printed beside a card number."""
    s = re.sub(r"(?i)\b(CARD\s*)?(NO|NUMBER)\b\.?\s*:?\s*$", "", prefix.strip()).strip(" :.-")
    s = re.sub(r"(?i)^(DBS|POSB|OCBC|UOB|CITI(BANK)?|HSBC|MAYBANK|SCB|STANDARD\s+CHARTERED)\s+", "", s)
    s = re.sub(r"(?i)\s+CARD$", "", s).strip()
    if not s or len(s) > 40 or not re.search(r"[A-Za-z]{2}", s) or SUPPLEMENTARY_RE.search(s.upper()):
        return None
    return " ".join(_BRAND_CASE.get(w.upper(), w[:1].upper() + w[1:].lower()) for w in s.split())


_MONTH_SPAN_RE = re.compile(r"([A-Za-z]{3,9})\s*(\d{4})\s*-\s*([A-Za-z]{3,9})\s*(\d{4})")


def _month_span(text: str) -> tuple[date, date] | None:
    m = _MONTH_SPAN_RE.search(text)
    if not m:
        return None
    a, b = parse_date(f"1 {m.group(1)[:3]} {m.group(2)}"), parse_date(f"1 {m.group(3)[:3]} {m.group(4)}")
    if not a or not b or a > b:
        return None
    nxt = (b.replace(day=28) + timedelta(days=4)).replace(day=1)
    return a, nxt - timedelta(days=1)


def _dbs_history(lines: list[Line], doc: ParsedDocument) -> None:
    """DBS mobile export groups signed amounts under day headings, even across pages."""
    sec = ParsedSection(institution_code="dbs", statement_type="bank", currency="SGD")
    doc.sections.append(sec)
    day = None
    date_conf = 1.0
    span = None
    expect_balance = False
    for line in lines:
        text = line.text.strip()
        if day is None:
            if re.search(r"Multiplier\s*Account", text, re.I):
                sec.account_type_hint = "savings"
            if re.fullmatch(r"\d{3}-\d{6}-\d", text):
                sec.account_last4 = _last4(text)
            label = re.fullmatch(r"(?i)(?:DBS|POSB)?\s*([A-Za-z][A-Za-z!\s]{1,40}?)\s*Account", text)
            if label and sec.account_label is None and not re.search(r"(?i)balance|history", text):
                sec.account_label = _spaced(label.group(1)).strip() + " Account"
            span = span or _month_span(_spaced(text))
            # "Available Balance  Ledger Balance  Transactions as of:" then the values on the next line
            if re.search(r"Ledger\s*Balance", text, re.I):
                expect_balance = True
                if not re.search(r"SGD\s*[+-]?[\d,]+\.\d{2}", text):
                    continue
            if expect_balance:
                vals = re.findall(r"SGD([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})", text.replace(" ", "").replace("−", "-"))
                if vals:
                    expect_balance = False
                    sec.closing_balance = Decimal(vals[1 if len(vals) > 1 else 0].replace(",", ""))
                    asof = SINGLE_DATE_RE.search(_spaced(text))
                    sec.closing_balance_date = parse_date(asof.group(1)) if asof else None
                    continue
        if SINGLE_DATE_RE.fullmatch(text):
            day = parse_date(text)
            date_conf = line.conf
            continue
        if len(line.segments) < 2:
            continue
        raw = line.segments[-1].text.strip()
        if not re.match(r"^SGD", raw, re.I):
            continue
        desc = " ".join(s.text for s in line.segments[:-1])
        if desc.upper().startswith("SGD"):  # available and ledger balance row
            continue
        token = raw[3:].replace(" ", "").replace("−", "-")
        value = _amount_of(token) if re.fullmatch(r"[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}", token) else None
        conf = min(line.conf, date_conf)
        sec.records.append(ParsedRecord(
            row_index=len(sec.records)+1, raw_text=text, description=desc, txn_date=day,
            amount=value[0] if value else None, raw_amount=raw, page=line.page, bbox=line.bbox,
            confidence=conf if day and value else 0.3, method="ocr" if conf < 1 else "text",
            notes=[] if day and value else ["Check transaction date and amount"]))
    dates = [r.txn_date for r in sec.records if r.txn_date]
    if dates:
        sec.period_start, sec.period_end = min(dates), max(dates)
    # The export names whole months ("November 2026 - November 2026"): days without activity are still covered,
    # up to the "transactions as of" date for a month in progress.
    if span and (not dates or (span[0] <= min(dates) and max(dates) <= span[1])):
        end = min(span[1], sec.closing_balance_date) if sec.closing_balance_date else span[1]
        if end >= span[0] and (not dates or end >= max(dates)):
            sec.period_start, sec.period_end = span[0], end
    if sec.closing_balance_date:
        sec.statement_date = sec.closing_balance_date


def _dbs_summary(lines, sections, end):
    """Keep statement valuations separate from trade history. Only use explicit SGD values."""
    if not end:
        return
    main = next((s for s in sections if s.account_label == "Multiplier"), None)
    funds = []
    in_funds = fixed_sgd = False
    number = r"([\d,]+\.\d+)"
    for i, line in enumerate(lines):
        row = line.text.strip()
        if row.startswith("Transaction Details"):
            break
        if row.startswith("Fixed Deposit Total: SGD Equivalent"):
            fixed_sgd = True
        if fixed_sgd and (m := re.fullmatch(r"FIXED DEPOSIT ([\d-]+) " + number + " " + number, row)):
            if m[2] == m[3] == "0.00":
                sections.append(ParsedSection(institution_code="dbs", statement_type="bank",
                    account_last4=_last4(m[1]), account_type_hint="fixed_deposit", period_end=end,
                    statement_date=end, closing_balance=Decimal(0)))
        if row.startswith("Unit Trusts Total Market Value: SGD"):
            in_funds = True
        if not in_funds or i + 1 >= len(lines):
            continue
        m = re.fullmatch(r"(.+?) " + number + " " + number + " SGD " + number + " " + number, row)
        tail = re.fullmatch(r"(.*?)\s*@\s*(\d{2}/\d{2}/\d{4})", lines[i+1].text.strip())
        if m and tail and m[4] == m[5] and (day := parse_date(tail[2])) and day <= end:
            funds.append(dict(name=(m[1] + " " + tail[1]).strip(), currency="SGD",
                quantity=m[2].replace(",", ""), price=m[3].replace(",", ""), price_date=day.isoformat(),
                market_value_minor=int(Decimal(m[4].replace(",", "")) * 100)))
    if main:
        main.holdings = funds


def parse_lines(pages: list[list[Line]], profile_override: str | None = None) -> ParsedDocument:
    all_lines = [ln for page in pages for ln in page]
    head_text = "\n".join(ln.text for ln in all_lines[:80])
    full_text = "\n".join(ln.text for ln in all_lines)
    profile, inst_conf = detect_profile(head_text)
    if profile_override:
        from app.importing.banks.profiles import GENERIC, PROFILES
        profile = next((p for p in PROFILES if p.code == profile_override), GENERIC)
    doc = ParsedDocument(parser_name=f"layout:{profile.code}", parser_version=PARSER_VERSION, extraction_method="text",
                         page_count=len(pages), text_sample=head_text[:2000])
    if profile.code == "dbs" and re.search(r"Transaction\s*History", head_text, re.I) and re.search(
            r"Available\s*Balance\s+Ledger\s*Balance", head_text, re.I):
        _dbs_history(all_lines, doc)
        return doc
    # A card statement's summary row (statement date, due date, credit limit, minimum payment...) sits under a
    # row of headings. Its figures include the credit limit and available credit: never a purchase.
    summary = summary_label = None
    for label, values in zip(all_lines[:30], all_lines[1:31]):
        lt = label.text.upper()
        if (label.page == values.page and values.segments and len(values.segments) >= 3
                and re.search(r"STATEMENT\s*DATE", lt) and re.search(r"CREDIT\s*LIMIT", lt)
                and re.search(r"PAYMENT\s*DUE|MINIMUM", lt)
                and (SINGLE_DATE_RE.fullmatch(values.segments[0].text) or parse_date(values.segments[0].text))):
            summary, summary_label = values, label
            full_text = "STATEMENT DATE " + values.segments[0].text + "\n" + full_text
            break
    dbs_summary = summary is not None and profile.code == "dbs"
    meta = extract_metadata(full_text[:8000], profile)
    is_card = meta.get("statement_type") == "credit_card"
    card_summary: dict = {}
    if dbs_summary and len(summary.segments) >= 4:
        segs = [sg.text for sg in summary.segments]
        for key, raw in (("credit_limit", segs[1]), ("minimum_payment", segs[2])):
            val = _amount_of(raw.replace("$", ""))
            if val is not None:
                card_summary[key] = abs(val[0])
        due = parse_date(segs[3])
        if due:
            card_summary["payment_due_date"] = due
    elif summary is not None:
        for head, raw in _under_headings(summary_label, summary).items():
            if "AVAILABLE" in head:
                continue
            if re.search(r"CREDIT\s*LIMIT", head):
                key = "credit_limit"
            elif "MINIMUM" in head:
                key = "minimum_payment"
            elif re.search(r"DUE\s*DATE", head):
                due = parse_date(raw)
                if due:
                    card_summary["payment_due_date"] = due
                continue
            else:
                continue
            val = _amount_of(re.sub(r"S?\$", "", raw).strip())
            if val is not None:
                card_summary[key] = abs(val[0])
    st = _State(profile, meta)
    st.section.account_last4 = meta.get("account_last4")
    pstart, pend = meta.get("period_start"), meta.get("period_end") or meta.get("statement_date")
    if (profile.code == "dbs" and not is_card and pend and meta.get("period_estimated")
            and "ACCOUNT SUMMARY AS AT" in head_text.upper() and (pend + timedelta(days=1)).day == 1):
        pstart = pend.replace(day=1)
    seen_last4 = {meta.get("account_last4")} if meta.get("account_last4") else set()

    for page in pages:
        for line in page:
            if line is summary:
                continue
            text = line.text.strip()
            up = text.upper()
            if not text:
                continue
            # supplementary / additional card marker inside a card statement
            if is_card:
                cm = CARD_NO_RE.search(up)
                if cm and not starts_with_date(line.segments[0].text):
                    st.card_last4 = _last4(cm.group(1))
                    supp = SUPPLEMENTARY_RE.search(up)
                    header = re.search(r"CARD\s*(NO|NUMBER)", up)
                    label = _card_label(text[:cm.start()]) if header else None
                    # A consolidated statement lists each principal card under its own "<PRODUCT> CARD NO.:" header.
                    if (header and not supp and dbs_summary and st.card_last4
                            and st.section.account_last4 and st.card_last4 != st.section.account_last4
                            and (st.section.records or st.section.opening_balance is not None)):
                        _new_section(st, st.card_last4)
                    if st.section.account_last4 is None:
                        st.section.account_last4 = st.card_last4
                    if label and not supp and st.section.account_label is None:
                        st.section.account_label = label
                    continue
            # new account section inside a consolidated bank statement
            if not is_card:
                dbs = re.fullmatch(r"(DBS MULTIPLIER|SUPPLEMENTARY RETIREMENT SCHEME) ACCOUNT ACCOUNT NO\.?\s*([\d-]+)", up) if profile.code == "dbs" else None
                if dbs:
                    suffix = _last4(dbs[2])
                    srs = dbs[1].startswith("SUPPLEMENTARY")
                    kind = "srs" if srs else "savings"
                    if (st.section.records or st.section.opening_balance is not None) and (
                            suffix != st.section.account_last4 or kind != st.section.account_type_hint):
                        _new_section(st, suffix)
                    st.section.account_last4 = suffix
                    st.section.account_label = "SRS" if srs else "Multiplier"
                    st.section.account_type_hint = kind
                    continue
                am = ACCOUNT_NO_RE.search(up)
                if am and not starts_with_date(line.segments[0].text):
                    l4 = _last4(am.group(1))
                    if l4 and l4 != st.section.account_last4:
                        if st.section.records or st.section.opening_balance is not None:
                            _new_section(st, l4)
                        else:
                            st.section.account_last4 = l4
                        seen_last4.add(l4)
                        for rx, t in ACCOUNT_TYPE_HINTS:
                            if rx.search(up):
                                st.section.account_type_hint = t
                                break
                        cur = CURRENCY_HDR_RE.search(up)
                        if cur:
                            st.section.currency = normalize_currency((cur.group(1) or cur.group(2)).replace("S$", "SGD"))
                    continue
            hdr = detect_header(line)
            if hdr:
                st.cols = hdr
                st.current = None
                cur = CURRENCY_HDR_RE.search(up)
                if cur:
                    st.section.currency = normalize_currency((cur.group(1) or cur.group(2)).replace("S$", "SGD"))
                continue
            amounts = [(seg, _amount_of(seg.text)) for seg in line.segments if looks_like_amount(seg.text)]
            amounts = [(seg, a) for seg, a in amounts if a is not None]
            if not is_card and up.startswith(("TOTAL WITHDRAWALS/DEPOSITS", "TOTAL BALANCE CARRIED FORWARD IN SGD:")):
                values = re.findall(r"[\d,]+\.\d{2}\b", up)
                if len(values) == (2 if up.startswith("TOTAL WITHDRAWALS") else 3):
                    st.section.total_debits, st.section.total_credits = [Decimal(v.replace(",", "")) for v in values[:2]]
                    st.current = None
                    if len(values) == 2:
                        continue
            if OPENING_RE.search(up) and amounts:
                val, marker = amounts[-1][1]
                bal = _balance_value(val, marker, is_card)
                # A "BALANCE B/F" after transactions is the carry-forward printed at the top of a
                # continuation page: the statement's opening balance is the first one, never replaced.
                if st.section.opening_balance is None or not st.section.records:
                    st.section.opening_balance = bal
                st.prev_balance = bal
                st.current = None
                continue
            if dbs_summary and amounts and re.match(r"TOTAL\s*:", up):
                # DBS prints "TOTAL:" under each card account: that card's new balance.
                val, marker = amounts[-1][1]
                st.section.closing_balance = _balance_value(val, marker, is_card)
                st.current = None
                continue
            if dbs_summary and up.startswith("GRAND TOTAL FOR ALL CARD ACCOUNTS"):
                # Only a single-card statement can take the grand total as its own balance.
                if amounts and not st.sections and st.section.closing_balance is None:
                    val, marker = amounts[-1][1]
                    st.section.closing_balance = _balance_value(val, marker, is_card)
                st.current = None
                continue
            if CLOSING_RE.search(up) and amounts:
                val, marker = amounts[-1][1]
                st.section.closing_balance = _balance_value(val, marker, is_card)
                st.current = None
                continue
            if TOTAL_DEBITS_RE.search(up) and amounts:
                st.section.total_debits = abs(amounts[-1][1][0])
                continue
            if TOTAL_CREDITS_RE.search(up) and amounts:
                st.section.total_credits = abs(amounts[-1][1][0])
                continue
            if SKIP_RE.search(up):
                st.current = None if amounts else st.current
                continue
            first = line.segments[0].text
            dt = starts_with_date(first)
            desc_col = next((c for c in st.cols or [] if c.role == "description"), None)
            if dt and not amounts and desc_col is not None and line.segments[0].x0 >= desc_col.x0 - 2:
                dt = None   # a date printed inside the description (a card purchase's original date): detail, not a new row
            if dt and (st.cols is not None or amounts):
                _start_record(st, line, dt, amounts, is_card, pstart, pend)
                continue
            # continuation of the previous record (wrapped description / FX line / reference)
            if st.current is not None and not _continues(st.last_line, line):
                st.current = None   # footer / next page's letterhead: not part of the description
            if st.current is not None and st.continuations < 4:
                st.last_line = line
                fx = FOREIGN_RE.search(up)
                if fx and st.current.original_amount is None:
                    _apply_fx(st.current, fx)
                desc_parts = [seg.text for seg in line.segments if not looks_like_amount(seg.text)]
                if st.current.amount is None and amounts:
                    _assign_amounts(st, st.current, amounts, is_card)
                if desc_parts and not fx:
                    st.current.description = (st.current.description + " " + " ".join(desc_parts)).strip()
                st.current.raw_text += "\n" + text
                st.continuations += 1
    if st.section.records or st.section.opening_balance is not None or not st.sections:
        st.sections.append(st.section)

    for sec in st.sections:
        sec.institution_code = profile.code if profile.code != "other" else None
        sec.statement_type = meta.get("statement_type", "unknown")
        sec.period_start, sec.period_end = pstart, pend
        sec.statement_date = meta.get("statement_date")
        if card_summary:
            sec.card_summary = dict(card_summary, shared=len(st.sections) > 1)
        if sec.account_last4 is None:
            sec.account_last4 = meta.get("account_last4")
        sec.account_type_hint = sec.account_type_hint or meta.get("account_type_hint")
        if sec.currency == "SGD" and meta.get("currency"):
            sec.currency = meta["currency"]
        for r in sec.records:
            r.currency = sec.currency
        _infer_signs_from_balance(sec)
        if meta.get("period_estimated"):
            sec.warnings.append("Statement period estimated from the statement date")
        if not sec.records:
            sec.warnings.append("No transactions recognised in this section")
    doc.sections = [s for s in st.sections if s.records or s.opening_balance is not None] or st.sections[:1]
    if profile.code == "dbs" and not is_card:
        _dbs_summary(all_lines, doc.sections, pend)
    if inst_conf == 0:
        doc.warnings.append("Bank not recognised — generic layout parsing used")
    return doc


def _balance_value(val: Decimal, marker: str | None, is_card: bool) -> Decimal:
    """Statement balances in owner perspective. Card balances owed are liabilities (negative)."""
    if is_card:
        return val if marker in ("CR", "NEG") and val > 0 else -abs(val)
    if marker == "DR" or (marker == "NEG"):
        return -abs(val)
    return val


def _apply_fx(rec: ParsedRecord, fx: re.Match) -> None:
    ccy = fx.group(1) or fx.group(4)
    amt = fx.group(2) or fx.group(3)
    ccy = normalize_currency(ccy)
    if ccy == rec.currency:
        return
    try:
        rec.original_amount = Decimal(amt.replace(",", ""))
        rec.original_currency = ccy
    except Exception:
        pass


def _start_record(st: _State, line: Line, dt: tuple[str, str], amounts, is_card: bool,
                  pstart: date | None, pend: date | None) -> None:
    date_tok, rest_first = dt
    segs = line.segments
    posting_tok = None
    desc_parts: list[str] = []
    if rest_first and not looks_like_amount(rest_first):
        nxt = starts_with_date(rest_first)
        if nxt:
            posting_tok, rest_first = nxt
        if rest_first:
            desc_parts.append(rest_first)
    for seg in segs[1:]:
        if looks_like_amount(seg.text):
            continue
        if posting_tok is None and not desc_parts and starts_with_date(seg.text) and \
                parse_partial(seg.text.strip()) and len(seg.text.strip()) <= 12:
            posting_tok = seg.text.strip()
            continue
        desc_parts.append(seg.text)
    description = " ".join(desc_parts).strip()
    st.row += 1
    rec = ParsedRecord(row_index=st.row, raw_text=line.text, description=description,
                       txn_date=parse_date(date_tok, pstart, pend), raw_date=date_tok, amount=None,
                       page=line.page, bbox=line.bbox, confidence=min(1.0, line.conf), card_last4=st.card_last4,
                       method="ocr" if line.conf < 0.999 else "text")
    if posting_tok:
        rec.raw_posting_date = posting_tok
        rec.posting_date = parse_date(posting_tok, pstart, pend)
        # card statements commonly list POST date first, then TRANS date
        if rec.posting_date and rec.txn_date and rec.posting_date < rec.txn_date and st.cols:
            roles = [c.role for c in st.cols]
            if "posting_date" in roles and roles.index("posting_date") < roles.index("date"):
                rec.txn_date, rec.posting_date = rec.posting_date, rec.txn_date
                rec.raw_date, rec.raw_posting_date = rec.raw_posting_date, rec.raw_date
    tm = _TIME_RE.search(line.text)
    if tm:
        rec.txn_time = tm.group(0)
    fx = FOREIGN_RE.search(description.upper())
    if fx:
        _apply_fx(rec, fx)
    if rec.txn_date is None:
        rec.notes.append("unparseable date")
        rec.confidence = min(rec.confidence, 0.3)
    st.section.records.append(rec)
    st.current = rec
    st.last_line = line
    st.continuations = 0
    if amounts:
        _assign_amounts(st, rec, amounts, is_card)


def _assign_amounts(st: _State, rec: ParsedRecord, amounts, is_card: bool) -> None:
    cols = st.cols or []
    debit = credit = single = balance = None
    raw_parts = []
    unassigned = []
    for seg, (val, marker) in amounts:
        role = assign_amount_column(seg, cols) if cols else None
        raw_parts.append(seg.text)
        if role == "debit":
            debit = (val, marker)
        elif role == "credit":
            credit = (val, marker)
        elif role == "balance":
            balance = (val, marker)
        elif role == "foreign":
            continue
        elif role == "amount":
            single = (val, marker)
        else:
            unassigned.append((val, marker))
    if not cols and unassigned:
        # headerless: [amount] or [amount, balance]
        single = unassigned[0]
        if len(unassigned) >= 2 and not is_card:
            balance = unassigned[-1]
    rec.raw_amount = " | ".join(raw_parts)
    if debit is not None and credit is None:
        rec.amount = -abs(debit[0])
    elif credit is not None and debit is None:
        rec.amount = abs(credit[0])
    elif debit is not None and credit is not None:
        rec.amount = abs(credit[0]) - abs(debit[0])
        rec.notes.append("both debit and credit columns populated")
        rec.confidence = min(rec.confidence, 0.6)
    elif single is not None:
        val, marker = single
        if is_card:
            rec.amount = abs(val) if marker in st.profile.card_credit_markers else -abs(val)
        else:
            if marker in ("DR", "NEG"):
                rec.amount = -abs(val)
            elif marker == "CR":
                rec.amount = abs(val)
            else:
                rec.amount = val  # provisional; sign resolved from running balance when possible
                rec.notes.append("sign_from_balance")
    if balance is not None:
        bval, bmark = balance
        rec.balance_after = -abs(bval) if bmark in ("DR", "NEG") else bval
    if rec.amount is None:
        rec.notes.append("no amount found")
        rec.confidence = min(rec.confidence, 0.3)


def _infer_signs_from_balance(sec: ParsedSection) -> None:
    prev = sec.opening_balance
    for r in sec.records:
        if "sign_from_balance" in r.notes and r.amount is not None:
            if prev is not None and r.balance_after is not None:
                delta = r.balance_after - prev
                if abs(delta) == abs(r.amount):
                    r.amount = delta
                    r.notes.remove("sign_from_balance")
                else:
                    r.notes.append("sign uncertain")
                    r.confidence = min(r.confidence, 0.5)
            else:
                r.amount = -abs(r.amount)
                r.notes.append("sign assumed debit")
                r.confidence = min(r.confidence, 0.5)
        if r.balance_after is not None:
            prev = r.balance_after
        elif prev is not None and r.amount is not None:
            prev = prev + r.amount
