"""Exact money handling: integer minor units + Decimal. Never float."""
from __future__ import annotations

import re
from decimal import ROUND_HALF_EVEN, ROUND_HALF_UP, Decimal, InvalidOperation

CURRENCY_EXPONENT: dict[str, int] = {
    "SGD": 2, "USD": 2, "CNY": 2, "RMB": 2, "MYR": 2, "EUR": 2, "GBP": 2, "JPY": 0, "AUD": 2,
    "HKD": 2, "THB": 2, "KRW": 0, "TWD": 2, "IDR": 2, "PHP": 2, "VND": 0, "INR": 2, "NZD": 2,
    "CHF": 2, "CAD": 2, "AED": 2,
}
SUPPORTED_CURRENCIES = ["SGD", "USD", "CNY", "MYR", "EUR", "GBP", "JPY", "AUD", "HKD", "THB", "KRW",
                        "TWD", "IDR", "PHP", "VND", "INR", "NZD", "CHF", "CAD", "AED"]
CURRENCY_ALIASES = {"RMB": "CNY", "S$": "SGD", "US$": "USD", "RM": "MYR", "¥": "JPY", "€": "EUR", "£": "GBP"}


def exponent(currency: str) -> int:
    return CURRENCY_EXPONENT.get(normalize_currency(currency), 2)


def normalize_currency(code: str | None) -> str:
    if not code:
        return "SGD"
    c = code.strip().upper()
    return CURRENCY_ALIASES.get(c, c)


def to_minor(value: Decimal | str | int, currency: str) -> int:
    d = Decimal(str(value))
    q = Decimal(1).scaleb(-exponent(currency))
    return int((d.quantize(q, rounding=ROUND_HALF_UP) * (10 ** exponent(currency))).to_integral_value())


def from_minor(minor: int, currency: str) -> Decimal:
    return Decimal(minor).scaleb(-exponent(currency))


def format_minor(minor: int | None, currency: str = "SGD") -> str:
    if minor is None:
        return "—"
    d = from_minor(minor, currency)
    e = exponent(currency)
    s = f"{abs(d):,.{e}f}"
    return f"{'-' if minor < 0 else ''}{currency} {s}"


def convert_minor(minor: int, from_ccy: str, to_ccy: str, rate: Decimal | str) -> int:
    """Convert minor units using rate = units of to_ccy per 1 unit of from_ccy. Single rounding."""
    if normalize_currency(from_ccy) == normalize_currency(to_ccy):
        return minor
    amount = from_minor(minor, from_ccy) * Decimal(str(rate))
    q = Decimal(1).scaleb(-exponent(to_ccy))
    return int((amount.quantize(q, rounding=ROUND_HALF_EVEN) * (10 ** exponent(to_ccy))).to_integral_value())


def pct(numerator: int, denominator: int, places: int = 2) -> Decimal | None:
    """Percentage with exact decimal math; None when denominator is not positive."""
    if denominator is None or denominator <= 0 or numerator is None:
        return None
    return (Decimal(numerator) * 100 / Decimal(denominator)).quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP)


def change_pct(current: int, previous: int) -> Decimal | None:
    """Relative change; None when previous is zero/negative (a % would be misleading)."""
    if previous is None or previous <= 0 or current is None:
        return None
    return ((Decimal(current) - Decimal(previous)) * 100 / Decimal(previous)).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)


# --- parsing of bank amount representations --------------------------------------------------
_AMOUNT_RE = re.compile(
    r"""^\s*
    (?P<pre_sign>[-+])?\s*
    (?P<paren>\()?\s*
    (?P<ccy>[A-Z]{3}|S\$|US\$|\$|RM|¥|€|£)?\s*
    (?P<sign2>[-+])?\s*
    (?P<num>\d{1,3}(?:[,\s']\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?)
    \s*(?P<paren2>\))?
    \s*(?P<suffix>CR|DR|Cr|Dr|cr|dr|-)?\s*$""",
    re.VERBOSE,
)


class AmountParseError(ValueError):
    pass


def parse_amount(text: str, decimal_sep: str = ".") -> tuple[Decimal, str | None]:
    """Parse a bank amount string. Returns (signed Decimal, explicit marker).

    Marker: 'CR', 'DR', 'NEG' (minus/parentheses) or None. The sign is negative for DR/minus/parens;
    CR is returned positive. Callers decide semantics (e.g. card statements).
    """
    if text is None:
        raise AmountParseError("empty")
    t = text.strip().replace("−", "-").replace("\xa0", " ")
    m = _AMOUNT_RE.match(t)
    if not m:
        raise AmountParseError(f"unrecognised amount {text!r}")
    num = m.group("num")
    if decimal_sep == ",":
        num = num.replace(".", "").replace(" ", "").replace("'", "").replace(",", ".")
    else:
        # thousands separators: comma, space, apostrophe; treat a lone comma with 2 decimals as decimal
        if re.fullmatch(r"\d+,\d{2}", num):
            num = num.replace(",", ".")
        else:
            num = num.replace(",", "").replace(" ", "").replace("'", "")
    try:
        value = Decimal(num)
    except InvalidOperation as exc:
        raise AmountParseError(text) from exc
    marker = None
    negative = False
    if m.group("pre_sign") == "-" or m.group("sign2") == "-" or m.group("suffix") == "-":
        negative, marker = True, "NEG"
    if m.group("paren") and m.group("paren2"):
        negative, marker = True, "NEG"
    suf = (m.group("suffix") or "").upper()
    if suf == "DR":
        negative, marker = True, "DR"
    elif suf == "CR":
        marker = "CR"
    return (-value if negative else value), marker


_STATEMENT_AMOUNT_RE = re.compile(r"\d[.,]\d{2}\s*\)?\s*(CR|DR|Cr|Dr|cr|dr|-)?\s*$")


def looks_like_amount(text: str) -> bool:
    """True for statement-style amounts that carry exactly two decimals (e.g. '1,234.50', '12.00 CR')."""
    if not text or not _STATEMENT_AMOUNT_RE.search(text.strip()):
        return False
    try:
        parse_amount(text)
        return True
    except AmountParseError:
        return False
