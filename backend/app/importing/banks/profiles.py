"""Bank profiles: detection signatures and statement vocabulary.

IMPORTANT: profiles for DBS/POSB, OCBC and UOB are built from publicly known statement
conventions and validated against *synthetic* layouts only (see docs/KNOWN_LIMITATIONS.md).
New institutions can be added by appending a BankProfile — the layout engine is shared."""
from __future__ import annotations

import re
from dataclasses import dataclass, field

R = lambda p: re.compile(p, re.I)  # noqa: E731


@dataclass
class BankProfile:
    code: str
    name: str
    version: str
    detect: list[re.Pattern]
    card_detect: list[re.Pattern] = field(default_factory=list)
    card_credit_markers: tuple[str, ...] = ("CR", "NEG")
    notes: str = ""


COMMON_CARD = [R(r"CREDIT\s*CARD"), R(r"MINIMUM\s*(PAYMENT|AMOUNT)\s*DUE|MINIMUM\s*PAYMENT"), R(r"CREDIT\s*LIMIT"),
               R(r"PAYMENT\s*DUE\s*DATE"), R(r"CARD\s*(NO|NUMBER)")]

PROFILES: list[BankProfile] = [
    BankProfile("posb", "POSB", "1.0", [R(r"\bPOSB\b")], COMMON_CARD,
                notes="POSB savings/everyday statements (DBS group layout)"),
    BankProfile("dbs", "DBS Bank", "1.0", [R(r"\bDBS\s*BANK\b"), R(r"\bDBS\b.*(STATEMENT|ACCOUNT|CARD)"), R(r"DBS\s*MULTIPLIER"),
                                           R(r"DBS\s*(LIVE\s*FRESH|ALTITUDE|WOMAN|YUU|TAKASHIMAYA)")],
                COMMON_CARD + [R(r"DBS\s*(LIVE\s*FRESH|ALTITUDE|WOMAN|YUU|BLACK|VANTAGE)")]),
    BankProfile("ocbc", "OCBC Bank", "1.0", [R(r"\bOCBC\b"), R(r"OVERSEA-?\s*CHINESE\s*BANKING")],
                COMMON_CARD + [R(r"OCBC\s*(365|90°N|90N|FRANK|REWARDS|INFINITY|ROBINSONS|PLATINUM)")],
                card_credit_markers=("CR", "NEG")),
    BankProfile("uob", "UOB", "1.0", [R(r"UNITED\s*OVERSEAS\s*BANK"), R(r"\bUOB\b")],
                COMMON_CARD + [R(r"UOB\s*(ONE|LADY'?S|PRVI|KRISFLYER|EVOL|ABSOLUTE|PREFERRED)\s*CARD")]),
    BankProfile("citi", "Citibank", "1.0", [R(r"\bCITIBANK\b"), R(r"\bCITI\b")], COMMON_CARD),
    BankProfile("hsbc", "HSBC", "1.0", [R(r"\bHSBC\b")], COMMON_CARD),
    BankProfile("scb", "Standard Chartered", "1.0", [R(r"STANDARD\s*CHARTERED")], COMMON_CARD),
    BankProfile("maybank", "Maybank", "1.0", [R(r"\bMAYBANK\b|MALAYAN\s*BANKING")], COMMON_CARD),
    BankProfile("trust", "Trust Bank", "1.0", [R(r"\bTRUST\s*BANK\b")], COMMON_CARD),
]
GENERIC = BankProfile("other", "Generic", "1.0", [], COMMON_CARD)


def detect_profile(header_text: str) -> tuple[BankProfile, float]:
    """Score profiles on the top-of-document text. Returns (profile, confidence)."""
    best, best_score = GENERIC, 0
    for p in PROFILES:
        score = sum(len(rx.findall(header_text)) for rx in p.detect)
        if score > best_score:
            best, best_score = p, score
    conf = 0.0 if best is GENERIC else min(1.0, 0.6 + 0.15 * best_score)
    return best, conf


BANK_HINTS = [R(r"WITHDRAWAL"), R(r"DEPOSIT"), R(r"BALANCE\s*(B/F|BROUGHT|C/F|CARRIED)"), R(r"STATEMENT\s*OF\s*ACCOUNT"),
              R(r"(SAVINGS|CURRENT|MULTIPLIER|360|ONE)\s*ACCOUNT")]


def detect_statement_type(text: str, profile: BankProfile) -> str:
    card = sum(1 for rx in profile.card_detect if rx.search(text))
    bank = sum(1 for rx in BANK_HINTS if rx.search(text))
    if card >= 2 and card >= bank:
        return "credit_card"
    if bank >= 1:
        return "bank"
    return "credit_card" if card else "unknown"


# --------------------------------------------------------------- statement vocabulary (all banks)
OPENING_RE = R(r"BALANCE\s*B/?F|BAL\s*B/?F|BALANCE\s*BROUGHT\s*FORWARD|BROUGHT\s*FORWARD|OPENING\s*BALANCE|"
               r"PREVIOUS\s*(STATEMENT\s*)?BALANCE|LAST\s*MONTH'?S\s*BALANCE|期初余额|上期余额")
CLOSING_RE = R(r"BALANCE\s*C/?F|BAL\s*C/?F|BALANCE\s*CARRIED\s*FORWARD|CARRIED\s*FORWARD|CLOSING\s*BALANCE|"
               r"NEW\s*BALANCE|TOTAL\s*BALANCE\s*(CARRIED|FOR)|STATEMENT\s*BALANCE|TOTAL\s*AMOUNT\s*DUE|"
               r"TOTAL\s*OUTSTANDING\s*BALANCE|期末余额|本期余额")
SKIP_RE = R(r"^\s*(SUB-?\s*TOTAL|TOTAL\b|GRAND\s*TOTAL|PAGE\s*\d+|CONTINUED|CREDIT\s*LIMIT|MINIMUM\s*(PAYMENT|AMOUNT)|"
            r"PAYMENT\s*DUE|AVAILABLE\s*(CREDIT|BALANCE)|STATEMENT\s*DATE|INTEREST\s*RATE|ANNUAL\s*INTEREST|"
            r"END\s*OF\s*(STATEMENT|TRANSACTION)|TRANSACTION\s*DETAILS|ACCOUNT\s*SUMMARY|SUMMARY\s*OF|"
            r"PLEASE\s*(NOTE|SETTLE|REFER)|IMPORTANT\s*NOTICE|DEPOSIT\s*INSURANCE|"
            r"TOTAL\s*(WITHDRAWALS?|DEPOSITS?|DEBITS?|CREDITS?)|NO\s*TRANSACTION)")
TOTAL_DEBITS_RE = R(r"TOTAL\s*(WITHDRAWALS?|DEBITS?)\b")
TOTAL_CREDITS_RE = R(r"TOTAL\s*(DEPOSITS?|CREDITS?)\b")
ACCOUNT_NO_RE = R(r"(?:ACCOUNT|A/C|ACCT|CARD)\s*(?:NO\.?|NUMBER|#)?\s*[:.]?\s*((?:[\dXx*]{2,6}[\s\-]?){2,5}[\dXx*]{2,6})")
CARD_NO_RE = re.compile(r"\b((?:\d{4}|[Xx*]{4})[\s\-]?(?:\d{4}|[Xx*]{4})[\s\-]?(?:\d{4}|[Xx*]{4})[\s\-]?\d{4})\b")
SUPPLEMENTARY_RE = R(r"SUPPLEMENTARY|SUPP\s*CARD|ADDITIONAL\s*CARD")
STATEMENT_DATE_RE = R(r"STATEMENT\s*DATE|AS\s*AT|AS\s*OF|结单日期")
PERIOD_HINT_RE = R(r"STATEMENT\s*PERIOD|PERIOD|FROM|结单期间")
FOREIGN_RE = re.compile(
    r"\b(USD|EUR|GBP|JPY|AUD|MYR|CNY|RMB|HKD|THB|KRW|TWD|IDR|NZD|CHF|CAD|VND|PHP|INR)\s*([\d,]+(?:\.\d{1,2})?)\b|"
    r"\b([\d,]+\.\d{2})\s*(USD|EUR|GBP|JPY|AUD|MYR|CNY|RMB|HKD|THB|KRW|TWD|IDR|NZD|CHF|CAD|VND|PHP|INR)\b")
CURRENCY_HDR_RE = re.compile(r"\((SGD|USD|EUR|GBP|JPY|AUD|MYR|CNY|HKD|THB|KRW|S\$)\)|CURRENCY\s*[:]?\s*(SGD|USD|EUR|GBP|JPY|AUD|MYR|CNY|HKD)", re.I)
ACCOUNT_TYPE_HINTS = [
    (R(r"CREDIT\s*CARD|CARD\s*NO"), "credit_card"),
    (R(r"CURRENT\s*ACCOUNT|CHEQUE\s*ACCOUNT"), "current"),
    (R(r"FIXED\s*DEPOSIT|TIME\s*DEPOSIT"), "fixed_deposit"),
    (R(r"MULTI-?CURRENCY|FOREIGN\s*CURRENCY\s*ACCOUNT|FCA\b"), "savings"),
    (R(r"SAVINGS|MULTIPLIER|360\s*ACCOUNT|ONE\s*ACCOUNT|EVERYDAY|PASSBOOK|STASH"), "savings"),
]
