"""Merchant normalisation: messy bank descriptions -> readable merchant names."""
from __future__ import annotations

import re
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Merchant, MerchantAlias
from app.services.merchant_kb import MERCHANT_RULES

_PREFIXES = re.compile(
    r"^(?:(?:VISA|MASTERCARD|MASTER|MST|AMEX|UPI|NETS|POS|EPS|DEBIT|CREDIT|PURCHASE|SALE|RETAIL|"
    r"ECOM|E-COMMERCE|ONLINE|CONTACTLESS|CARD|TXN|TRANSACTION|PAYMENT|PMT|BILL|POINT\s*OF\s*SALE|"
    r"UMC-S|UMC|MBK|ICT|ITR|ADV|DR|CR)\b[\s:/\-]*)+",
    re.IGNORECASE,
)
_NOISE = [
    re.compile(r"\b\d{2}[/\-]\d{2}(?:[/\-]\d{2,4})?\b"),            # dates
    re.compile(r"\b\d{1,2}\s?(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\w*\b", re.I),
    re.compile(r"\b(?:X{2,}|\*{2,})[\dX\*\-]*\b", re.I),             # masked card numbers
    re.compile(r"\b\d{4}[\s\-]?\d{2,4}[\s\-]?\d{2,4}[\s\-]?\d{0,4}\b"),  # card/account numbers
    re.compile(r"\bREF(?:ERENCE)?\s*(?:NO\.?)?[:#]?\s*[\w\-]+", re.I),
    re.compile(r"\b(?:SINGAPORE|SINGAPUR|SGP|SG|SIN)\b\.?$", re.I),
    re.compile(r"\b[A-Z]{2}\s*$"),                                   # trailing country code
    re.compile(r"\b\d{3,}\b"),                                        # long numbers
    re.compile(r"[#*]+"),
    re.compile(r"\b(?:SGD|USD|MYR|JPY|EUR|GBP|AUD|CNY|HKD|THB|KRW)\s*[\d,.]+", re.I),
]
_SMALL_WORDS = {"of", "and", "the", "at", "for", "&"}
_KEEP_UPPER = {"NTUC", "DBS", "POSB", "OCBC", "UOB", "IKEA", "KFC", "SP", "PUB", "HDB", "IRAS", "MRT", "ATM",
               "GV", "AIA", "FWD", "SBS", "SMRT", "ERP", "CPF", "UK", "US", "USA", "HK", "JR", "M1", "H&M"}


def clean_description(raw: str) -> str:
    text = " ".join((raw or "").replace("\n", " ").split())
    text = _PREFIXES.sub("", text)
    for _ in range(2):
        for rx in _NOISE:
            text = rx.sub(" ", text)
        text = " ".join(text.split()).strip(" -:/.,")
    if not text:
        text = " ".join((raw or "").split())[:60]
    return text


# Bank transfer lines (DBS/POSB "ICT …", often read by OCR without spaces) -> "PayNow to Name", "Transfer to OCBC".
_PURPOSE = r"(?:OTHER\b|OTHR|SALA|BEXP|GDDS|SUPP|IVPT|CHAR|DIVI|INTC|LOAN|RENT|TAXS|INSU|COMM|SCVE|BONU|CASH|IDCP)"
_TRANSFER_NAMES = [
    (re.compile(r"INCOMING\s*PAY\s*NOW.*?FROM\s*:\s*([A-Z0][A-Z0 .'&-]*?)\s*(?:" + _PURPOSE + r"|PAY\s*NOW|TRANSFER|$)", re.I),
     "PayNow from {}"),
    (re.compile(r"PAY\s*NOW\s*TRANSFER.*?TO\s*:\s*([A-Z0][A-Z0 .'&-]*?)\s*(?:" + _PURPOSE + r"|PAY\s*NOW|TRANSFER|$)", re.I),
     "PayNow to {}"),
    (re.compile(r"T?[O0]P\s*-?\s*UP\s*(?:T?[O0]\s*)?(?:DBS\s*)?PAY\s*LAH", re.I), "PayLah! top-up"),
]
_BANK_TRANSFER = re.compile(r"\b(?:ICT|ITR|IBG|FAST)?\s*([0O]CBC|UOB|POSB|DBS|CITI(?:BANK)?|HSBC|SCB|MAYBANK|TRUST|GXS|MARIBANK)\s*:?"
                            r".{0,30}?(?:I-?BANK|[1I]-?BANK|FUNDS?)\s*TRANSFER", re.I)


def transfer_name(raw: str, direction: str) -> str | None:
    """A readable name for a person-to-person or bank-to-bank transfer line, or None if it isn't one."""
    text = " ".join((raw or "").split())
    for rx, fmt in _TRANSFER_NAMES:
        m = rx.search(text)
        if m:
            who = title_case(" ".join(m.group(1).replace("0", "O").split())) if m.groups() else ""
            return fmt.format(who).strip() if "{}" in fmt else fmt
    if re.search(r"(?i)^Advice FAST Payment / Receipt SALARY \d+OCBCSGSG", text):
        return "Transfer from OCBC" if direction == "in" else "Transfer to OCBC"
    m = _BANK_TRANSFER.search(text)
    if m:
        bank = m.group(1).upper().replace("0CBC", "OCBC")
        bank = {"CITIBANK": "Citi", "CITI": "Citi", "MAYBANK": "Maybank", "TRUST": "Trust", "MARIBANK": "MariBank"}.get(bank, bank)
        return f"Transfer {'from' if direction == 'in' else 'to'} {bank}"
    return None


def title_case(text: str) -> str:
    out = []
    for i, w in enumerate(text.split()):
        up = w.upper()
        if up in _KEEP_UPPER:
            out.append(up)
        elif i > 0 and w.lower() in _SMALL_WORDS:
            out.append(w.lower())
        elif re.search(r"[\u4e00-\u9fff]", w):
            out.append(w)
        else:
            out.append(w[:1].upper() + w[1:].lower())
    return " ".join(out)


def description_key(raw: str) -> str:
    """Stable key for learning: cleaned uppercase alpha tokens (no digits), first 4 tokens."""
    if re.search(r"(?i)PAY\s*NOW|Advice FAST Payment / Receipt", raw or ""):
        name = transfer_name(raw, "in" if re.search(r"(?i)INCOMING PAYNOW|^Advice FAST Payment / Receipt SALARY \d+OCBCSGSG", raw) else "out")
        if name:
            return name.upper()
    cleaned = clean_description(raw).upper()
    tokens = [t for t in re.split(r"[^A-Z\u4e00-\u9fff&]+", cleaned) if len(t) >= 2]
    return " ".join(tokens[:4])


@dataclass
class KBMatch:
    name: str
    category_key: str | None
    confidence: float


def kb_lookup(raw: str, direction: str) -> KBMatch | None:
    text = " ".join((raw or "").split())
    for rx, name, cat, conf, d in MERCHANT_RULES:
        if d and d != direction:
            continue
        if rx.search(text):
            return KBMatch(name, cat, conf)
    return None


def find_alias(s: Session, key: str) -> Merchant | None:
    if not key:
        return None
    alias = s.scalar(select(MerchantAlias).where(MerchantAlias.pattern == key, MerchantAlias.match_type == "exact"))
    if alias:
        return s.get(Merchant, alias.merchant_id)
    # prefix / contains aliases (user-defined), longest first
    rows = s.scalars(select(MerchantAlias).where(MerchantAlias.match_type.in_(("prefix", "contains")))).all()
    for a in sorted(rows, key=lambda r: -len(r.pattern)):
        if (a.match_type == "prefix" and key.startswith(a.pattern)) or (a.match_type == "contains" and a.pattern in key):
            return s.get(Merchant, a.merchant_id)
    return None


def get_or_create_merchant(s: Session, name: str, source: str = "learned") -> Merchant:
    name = name.strip()[:160] or "Unknown"
    m = s.scalar(select(Merchant).where(Merchant.name == name))
    if m is None:
        m = Merchant(name=name, mapping_source=source)
        s.add(m)
        s.flush()
    return m


def add_alias(s: Session, merchant: Merchant, key: str, match_type: str = "exact", source: str = "learned") -> None:
    if not key:
        return
    existing = s.scalar(select(MerchantAlias).where(MerchantAlias.pattern == key, MerchantAlias.match_type == match_type))
    if existing is None:
        s.add(MerchantAlias(merchant_id=merchant.id, pattern=key, match_type=match_type, source=source))
        s.flush()
    elif existing.merchant_id != merchant.id and source == "user":
        existing.merchant_id = merchant.id
        existing.source = "user"


def resolve_merchant(s: Session, raw: str, direction: str) -> tuple[Merchant, KBMatch | None, str]:
    """Return (merchant, knowledge-base match or None, method)."""
    key = description_key(raw)
    m = find_alias(s, key)
    if m is not None:
        better = _readable_upgrade(s, m, raw, direction, key)
        if better is not None:
            return better, kb_lookup(raw, direction), "cleaned"
        return m, kb_lookup(raw, direction), "alias"
    kb = kb_lookup(raw, direction)
    if kb is not None:
        m = get_or_create_merchant(s, kb.name, source="builtin")
        add_alias(s, m, key, source="builtin")
        return m, kb, "builtin"
    name = transfer_name(raw, direction) or title_case(clean_description(raw))[:80] or "Unknown"
    m = get_or_create_merchant(s, name)
    add_alias(s, m, key)
    return m, None, "cleaned"


def _readable_upgrade(s: Session, m: Merchant, raw: str, direction: str, key: str) -> Merchant | None:
    """An older import may have named a transfer line by its raw text ("Ictpaynowtransfer…"). Return the merchant
    with the readable name, re-pointing the learned alias, while the name is still the automatic one; else None."""
    better = transfer_name(raw, direction)
    # "Still automatic": the name is some line's cleaned raw text with this key (repeat payees share one name).
    if not (better and m.name != better and m.mapping_source == "learned" and description_key(m.name) == key):
        return None
    new = get_or_create_merchant(s, better)
    alias = s.scalar(select(MerchantAlias).where(MerchantAlias.pattern == key, MerchantAlias.match_type == "exact"))
    if alias is not None:
        if alias.source != "learned":
            return None
        if alias.merchant_id == m.id:
            alias.merchant_id = new.id
        elif alias.merchant_id != new.id:
            return None
    return new


def upgrade_transfer_merchant(s: Session, t) -> bool:
    """On re-reading a statement, existing transactions keep their corrections; only an automatic raw-text name
    of a transfer is swapped for the readable one."""
    m = s.get(Merchant, t.merchant_id) if t.merchant_id else None
    if m is None:
        return False
    new = _readable_upgrade(s, m, t.description_raw, "in" if t.amount_minor > 0 else "out", description_key(t.description_raw))
    if new is None:
        return False
    t.merchant_id = new.id
    return True
