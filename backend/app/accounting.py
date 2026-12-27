"""Pure accounting vocabulary and recognition rules (no database access).

Recognition determines whether a (part of a) transaction counts as income, expense, an offset
to expenses (refund / reimbursement) or nothing (asset/liability movement).
"""
from __future__ import annotations

from dataclasses import dataclass

# ---- transaction types --------------------------------------------------------------------
INCOME_SALARY = "income_salary"
INCOME_BONUS = "income_bonus"
INCOME_INTEREST = "income_interest"
INCOME_DIVIDEND = "income_dividend"
INCOME_OTHER = "income_other"
EXPENSE = "expense"
FEE = "fee"
TAX = "tax"
TRANSFER_INTERNAL = "transfer_internal"
TRANSFER_EXTERNAL = "transfer_external"
CC_PAYMENT = "cc_payment"
REFUND = "refund"
REIMBURSEMENT = "reimbursement"
CASH_WITHDRAWAL = "cash_withdrawal"
CASH_DEPOSIT = "cash_deposit"
INVESTMENT_BUY = "investment_buy"
INVESTMENT_SELL = "investment_sell"
FX_EXCHANGE = "fx_exchange"
LOAN_PROCEEDS = "loan_proceeds"
LOAN_REPAYMENT = "loan_repayment"
LOAN_INTEREST = "loan_interest"
OPENING_BALANCE = "opening_balance"
BALANCE_ADJUSTMENT = "balance_adjustment"
UNCLASSIFIED = "unclassified"

TXN_TYPES: dict[str, dict] = {
    INCOME_SALARY: {"label": "Employment income", "group": "income"},
    INCOME_BONUS: {"label": "Bonus", "group": "income"},
    INCOME_INTEREST: {"label": "Interest income", "group": "income"},
    INCOME_DIVIDEND: {"label": "Dividend income", "group": "income"},
    INCOME_OTHER: {"label": "Other income", "group": "income"},
    EXPENSE: {"label": "Expense", "group": "expense"},
    FEE: {"label": "Fee", "group": "expense"},
    TAX: {"label": "Tax", "group": "expense"},
    TRANSFER_INTERNAL: {"label": "Internal transfer", "group": "transfer"},
    TRANSFER_EXTERNAL: {"label": "Personal transfer", "group": "transfer"},
    CC_PAYMENT: {"label": "Credit card repayment", "group": "transfer"},
    REFUND: {"label": "Refund", "group": "offset"},
    REIMBURSEMENT: {"label": "Reimbursement", "group": "offset"},
    CASH_WITHDRAWAL: {"label": "Cash withdrawal", "group": "cash"},
    CASH_DEPOSIT: {"label": "Cash deposit", "group": "cash"},
    INVESTMENT_BUY: {"label": "Investment purchase", "group": "investment"},
    INVESTMENT_SELL: {"label": "Investment sale", "group": "investment"},
    FX_EXCHANGE: {"label": "Currency exchange", "group": "transfer"},
    LOAN_PROCEEDS: {"label": "Loan proceeds", "group": "financing"},
    LOAN_REPAYMENT: {"label": "Loan principal repayment", "group": "financing"},
    LOAN_INTEREST: {"label": "Loan interest", "group": "expense"},
    OPENING_BALANCE: {"label": "Opening balance", "group": "system"},
    BALANCE_ADJUSTMENT: {"label": "Balance adjustment", "group": "system"},
    UNCLASSIFIED: {"label": "Unclassified", "group": "unknown"},
}

INCOME_TYPES = {INCOME_SALARY, INCOME_BONUS, INCOME_INTEREST, INCOME_DIVIDEND, INCOME_OTHER}
EXPENSE_TYPES = {EXPENSE, FEE, TAX, LOAN_INTEREST}

# Purposes for personal (PayNow/FAST) transfers
PURPOSES = {
    "pass_through": {"label": "Received and forwarded", "expense": False},
    "wallet_funding": {"label": "Wallet top-up", "expense": False},
    "cpf_contribution": {"label": "CPF contribution", "expense": True},
    "personal_payment": {"label": "Personal payment", "expense": True},
    "family_support": {"label": "Family support", "expense": True},
    "shared_meal": {"label": "Shared meal / expense", "expense": True},
    "gift": {"label": "Gift", "expense": True},
    "donation": {"label": "Donation", "expense": True},
    "merchant_payment": {"label": "Merchant payment", "expense": True},
    "reimbursement": {"label": "Reimbursement", "expense": False},
    "loan_to_others": {"label": "Money lent / repaid to me", "expense": False},
    "internal": {"label": "Own account", "expense": False},
    "unknown": {"label": "Unknown purpose", "expense": None},
}

ACCOUNT_TYPES: dict[str, dict] = {
    "savings": {"label": "Savings account", "liability": False, "liquid": True, "group": "cash"},
    "current": {"label": "Current account", "liability": False, "liquid": True, "group": "cash"},
    "credit_card": {"label": "Credit card", "liability": True, "liquid": False, "group": "credit"},
    "cash_wallet": {"label": "Cash wallet", "liability": False, "liquid": True, "group": "cash"},
    "digital_wallet": {"label": "Digital wallet", "liability": False, "liquid": True, "group": "cash"},
    "brokerage": {"label": "Brokerage account", "liability": False, "liquid": False, "group": "investment"},
    "investment": {"label": "Investment account", "liability": False, "liquid": False, "group": "investment"},
    "srs": {"label": "SRS", "liability": False, "liquid": False, "group": "investment"},
    "cpf_oa": {"label": "CPF Ordinary Account", "liability": False, "liquid": False, "group": "cpf"},
    "cpf_sa": {"label": "CPF Special Account", "liability": False, "liquid": False, "group": "cpf"},
    "cpf_ma": {"label": "CPF MediSave Account", "liability": False, "liquid": False, "group": "cpf"},
    "cpf_ra": {"label": "CPF Retirement Account", "liability": False, "liquid": False, "group": "cpf"},
    "fixed_deposit": {"label": "Fixed deposit", "liability": False, "liquid": False, "group": "cash"},
    "loan": {"label": "Loan", "liability": True, "liquid": False, "group": "loan"},
    "mortgage": {"label": "Mortgage", "liability": True, "liquid": False, "group": "loan"},
    "other_asset": {"label": "Other asset", "liability": False, "liquid": False, "group": "other"},
    "other_liability": {"label": "Other liability", "liability": True, "liquid": False, "group": "other"},
}


def is_liability_type(account_type: str) -> bool:
    return ACCOUNT_TYPES.get(account_type, {}).get("liability", False)


@dataclass(frozen=True)
class Policy:
    """Reporting policy (user-configurable in Settings → Financial)."""
    date_basis: str = "transaction"          # transaction | posting
    refund_treatment: str = "refund_date"     # refund_date | original_purchase
    cash_treatment: str = "wallet"            # wallet | simplified (withdrawal = spending)
    reimbursement_adjusted: bool = True       # reimbursements reduce personal spending
    count_unclassified_outflows: bool = True  # unclassified outflows -> provisional spending


@dataclass(frozen=True)
class Recognition:
    kind: str            # income | expense | none
    sign: int            # +1 adds to the kind total, -1 offsets (refund/reimbursement)
    provisional: bool


NONE = Recognition("none", 0, False)


def recognise(txn_type: str, amount_minor: int, purpose: str | None, policy: Policy) -> Recognition:
    """Decide how a signed amount (outflow<0) is recognised. Returned amounts are applied by caller:
    expense value = -amount * sign for outflows; income value = amount for inflows."""
    if txn_type in INCOME_TYPES:
        if amount_minor > 0:
            return Recognition("income", 1, False)
        # negative income line (e.g. salary clawback) reduces income
        return Recognition("income", 1, False)
    if txn_type in EXPENSE_TYPES:
        return Recognition("expense", 1, False)
    if txn_type == REFUND:
        return Recognition("expense", 1, False)  # positive inflow -> reduces expense (value computed as -amount)
    if txn_type == REIMBURSEMENT:
        return Recognition("expense", 1, False) if policy.reimbursement_adjusted else NONE
    if txn_type == CASH_WITHDRAWAL:
        return Recognition("expense", 1, False) if policy.cash_treatment == "simplified" else NONE
    if txn_type == TRANSFER_EXTERNAL:
        p = PURPOSES.get(purpose or "unknown", PURPOSES["unknown"])
        if p["expense"] is True:
            return Recognition("expense", 1, False)
        if p["expense"] is None:
            if amount_minor < 0 and policy.count_unclassified_outflows:
                return Recognition("expense", 1, True)
            return NONE
        if purpose == "reimbursement" and amount_minor > 0 and policy.reimbursement_adjusted:
            return Recognition("expense", 1, False)
        return NONE
    if txn_type == UNCLASSIFIED:
        if amount_minor < 0 and policy.count_unclassified_outflows:
            return Recognition("expense", 1, True)
        return NONE
    return NONE


def recognised_value(rec: Recognition, amount_minor: int) -> int:
    """Value added to the recognised kind total. Expenses: outflow -> positive spending, inflow
    (refund/reimbursement) -> negative spending. Income: inflow positive."""
    if rec.kind == "expense":
        return -amount_minor
    if rec.kind == "income":
        return amount_minor
    return 0


def cash_flow_class(txn_type: str) -> str:
    """Classification for cash-flow statements of *cash* accounts."""
    if txn_type in (INVESTMENT_BUY, INVESTMENT_SELL) or txn_type == INCOME_DIVIDEND:
        return "investing"
    if txn_type in (LOAN_PROCEEDS, LOAN_REPAYMENT):
        return "financing"
    if txn_type in (TRANSFER_INTERNAL, CC_PAYMENT, FX_EXCHANGE, CASH_WITHDRAWAL, CASH_DEPOSIT):
        return "transfer"
    if txn_type in (OPENING_BALANCE, BALANCE_ADJUSTMENT):
        return "adjustment"
    return "operating"
