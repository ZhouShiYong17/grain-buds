"""Date parsing for statements (day-first, Singapore conventions) with year inference."""
from __future__ import annotations

import re
from datetime import date, timedelta

MONTHS = {m: i for i, m in enumerate(
    ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"], start=1)}
MONTHS.update({"SEPT": 9, "JANUARY": 1, "FEBRUARY": 2, "MARCH": 3, "APRIL": 4, "JUNE": 6, "JULY": 7,
               "AUGUST": 8, "SEPTEMBER": 9, "OCTOBER": 10, "NOVEMBER": 11, "DECEMBER": 12})

_MON = r"(JAN(?:UARY)?|FEB(?:RUARY)?|MAR(?:CH)?|APR(?:IL)?|MAY|JUN(?:E)?|JUL(?:Y)?|AUG(?:UST)?|SEP(?:T(?:EMBER)?)?|OCT(?:OBER)?|NOV(?:EMBER)?|DEC(?:EMBER)?)"
PATTERNS = [
    # 01 Dec 2025 / 1 DEC 25 / 01-Dec-2025 / 01DEC2025
    ("dmy_text", re.compile(rf"^(\d{{1,2}})[\s\-/.]?{_MON}[\s\-/.,]*(\d{{4}}|\d{{2}})?$", re.I)),
    # Dec 01, 2025
    ("mdy_text", re.compile(rf"^{_MON}[\s\-/.]?(\d{{1,2}}),?\s*(\d{{4}})?$", re.I)),
    # 2025-12-01 / 2025/12/01
    ("iso", re.compile(r"^(\d{4})[\-/.](\d{1,2})[\-/.](\d{1,2})$")),
    # 01/12/2025, 01-12-25, 01.12.2025
    ("dmy_num", re.compile(r"^(\d{1,2})[\-/.](\d{1,2})[\-/.](\d{4}|\d{2})$")),
    # 01/12 (no year)
    ("dm_num", re.compile(r"^(\d{1,2})[\-/.](\d{1,2})$")),
    # 2025年12月01日 / 12月1日
    ("zh", re.compile(r"^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日?$")),
]
DATE_TOKEN_RE = re.compile(
    rf"^(\d{{1,2}}[\s\-/.]?{_MON}(?:[\s\-/.,]*(?:\d{{4}}|\d{{2}}))?|\d{{4}}[\-/.]\d{{1,2}}[\-/.]\d{{1,2}}|"
    rf"\d{{1,2}}[\-/.]\d{{1,2}}(?:[\-/.](?:\d{{4}}|\d{{2}}))?|(?:\d{{4}}年)?\d{{1,2}}月\d{{1,2}}日?)\b",
    re.I)


class PartialDate:
    """A date whose year may be unknown."""
    __slots__ = ("year", "month", "day")

    def __init__(self, year: int | None, month: int, day: int):
        self.year, self.month, self.day = year, month, day

    def resolve(self, period_start: date | None, period_end: date | None) -> date | None:
        if self.year is not None:
            try:
                return date(self.year, self.month, self.day)
            except ValueError:
                return None
        return infer_year(self.month, self.day, period_start, period_end)


def _year(y: str | None) -> int | None:
    if not y:
        return None
    n = int(y)
    return n + 2000 if n < 100 else n


def parse_partial(text: str, month_first: bool = False) -> PartialDate | None:
    t = " ".join((text or "").strip().upper().replace(",", ", ").split()).replace(" ,", ",")
    t = t.rstrip(",")
    for kind, rx in PATTERNS:
        m = rx.match(t)
        if not m:
            continue
        try:
            if kind == "dmy_text":
                return PartialDate(_year(m.group(3)), MONTHS[m.group(2)[:3] if m.group(2)[:4] != "SEPT" else "SEP"], int(m.group(1)))
            if kind == "mdy_text":
                return PartialDate(_year(m.group(3)), MONTHS[m.group(1)[:3]], int(m.group(2)))
            if kind == "iso":
                return PartialDate(int(m.group(1)), int(m.group(2)), int(m.group(3)))
            if kind == "dmy_num":
                a, b = int(m.group(1)), int(m.group(2))
                d, mo = (b, a) if month_first else (a, b)
                if mo > 12 and d <= 12:
                    d, mo = mo, d
                return PartialDate(_year(m.group(3)), mo, d)
            if kind == "dm_num":
                a, b = int(m.group(1)), int(m.group(2))
                d, mo = (b, a) if month_first else (a, b)
                return PartialDate(None, mo, d)
            if kind == "zh":
                return PartialDate(int(m.group(1)) if m.group(1) else None, int(m.group(2)), int(m.group(3)))
        except (KeyError, ValueError):
            return None
    return None


def parse_date(text: str, period_start: date | None = None, period_end: date | None = None,
               month_first: bool = False) -> date | None:
    p = parse_partial(text, month_first)
    if p is None or not (1 <= p.month <= 12 and 1 <= p.day <= 31):
        return None
    return p.resolve(period_start, period_end)


def infer_year(month: int, day: int, period_start: date | None, period_end: date | None) -> date | None:
    """Choose the year that places the date inside (or just before) the statement period.
    Handles statements spanning December–January."""
    anchor = period_end or period_start or date.today()
    lo = (period_start or anchor - timedelta(days=62)) - timedelta(days=62)
    hi = anchor + timedelta(days=10)
    best = None
    for y in (anchor.year, anchor.year - 1, anchor.year + 1):
        try:
            d = date(y, month, day)
        except ValueError:
            continue
        if lo <= d <= hi:
            if best is None or abs((d - anchor).days) < abs((best - anchor).days):
                best = d
    if best is None:
        for y in (anchor.year, anchor.year - 1):
            try:
                d = date(y, month, day)
            except ValueError:
                continue
            if d <= hi:
                return d
    return best


def starts_with_date(text: str) -> tuple[str, str] | None:
    """If text begins with a date token, return (date_token, rest)."""
    m = DATE_TOKEN_RE.match((text or "").strip())
    if not m:
        return None
    tok = m.group(1)
    if parse_partial(tok) is None:
        return None
    return tok, text.strip()[m.end():].strip()


PERIOD_RE = re.compile(
    rf"(\d{{1,2}}[\s\-/]?{_MON}[\s\-/,]*\d{{2,4}}|\d{{1,2}}/\d{{1,2}}/\d{{2,4}}|\d{{4}}-\d{{2}}-\d{{2}})\s*(?:TO|-|–|—|THROUGH|至)\s*"
    rf"(\d{{1,2}}[\s\-/]?{_MON}[\s\-/,]*\d{{2,4}}|\d{{1,2}}/\d{{1,2}}/\d{{2,4}}|\d{{4}}-\d{{2}}-\d{{2}})", re.I)
SINGLE_DATE_RE = re.compile(
    rf"(\d{{1,2}}[\s\-/]?{_MON}[\s\-/,]*\d{{4}}|\d{{1,2}}/\d{{1,2}}/\d{{4}}|\d{{4}}-\d{{2}}-\d{{2}}|\d{{1,2}}-\d{{1,2}}-\d{{4}})", re.I)
