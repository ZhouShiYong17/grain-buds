"""Intermediate parse results (before persistence)."""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal


@dataclass
class ParsedRecord:
    row_index: int
    raw_text: str
    description: str
    txn_date: date | None
    amount: Decimal | None              # signed, account perspective (outflow < 0)
    raw_date: str | None = None
    raw_posting_date: str | None = None
    raw_amount: str | None = None
    posting_date: date | None = None
    currency: str = "SGD"
    original_amount: Decimal | None = None
    original_currency: str | None = None
    balance_after: Decimal | None = None
    reference: str | None = None
    card_last4: str | None = None
    page: int | None = None
    bbox: list | None = None
    method: str = "text"
    confidence: float = 1.0
    notes: list[str] = field(default_factory=list)
    txn_time: str | None = None

    @property
    def valid(self) -> bool:
        return self.txn_date is not None and self.amount is not None


@dataclass
class ParsedSection:
    """One account's statement (a PDF can contain several)."""
    institution_code: str | None = None
    statement_type: str = "unknown"      # bank | credit_card | unknown
    account_last4: str | None = None
    account_label: str | None = None
    account_type_hint: str | None = None
    currency: str = "SGD"
    period_start: date | None = None
    period_end: date | None = None
    statement_date: date | None = None
    opening_balance: Decimal | None = None
    closing_balance: Decimal | None = None
    closing_balance_date: date | None = None   # when the closing balance is dated later than period_end
    total_debits: Decimal | None = None
    total_credits: Decimal | None = None
    holdings: list[dict] = field(default_factory=list)
    card_summary: dict = field(default_factory=dict)
    records: list[ParsedRecord] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


@dataclass
class ParsedDocument:
    parser_name: str
    parser_version: str
    extraction_method: str
    page_count: int = 0
    sections: list[ParsedSection] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    page_info: list[dict] = field(default_factory=list)
    needs_mapping: dict | None = None    # tabular file with unknown columns
    text_sample: str | None = None
    subscription: dict | None = None
