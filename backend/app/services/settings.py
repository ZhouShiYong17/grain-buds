from __future__ import annotations

import copy

from sqlalchemy.orm import Session

from app.accounting import Policy
from app.models import AppSetting, AuditLog
from app.seed import DEFAULT_SETTINGS


def get_section(s: Session, key: str) -> dict:
    row = s.get(AppSetting, key)
    base = copy.deepcopy(DEFAULT_SETTINGS.get(key, {}))
    if row is not None and isinstance(row.value, dict):
        base.update(row.value)
    return base


def set_section(s: Session, key: str, values: dict) -> dict:
    current = get_section(s, key)
    current.update(values)
    row = s.get(AppSetting, key)
    if row is None:
        s.add(AppSetting(key=key, value=current))
    else:
        row.value = copy.deepcopy(current)
    s.flush()
    return current


def all_settings(s: Session) -> dict:
    out = {k: get_section(s, k) for k in DEFAULT_SETTINGS}
    out["privacy"].pop("lock_password_hash", None)
    return out


def get_policy(s: Session) -> Policy:
    f = get_section(s, "financial")
    return Policy(date_basis=f.get("date_basis", "transaction"),
                  refund_treatment=f.get("refund_treatment", "refund_date"),
                  cash_treatment=f.get("cash_treatment", "wallet"),
                  reimbursement_adjusted=bool(f.get("reimbursement_adjusted", True)),
                  count_unclassified_outflows=bool(f.get("count_unclassified_outflows", True)))


def base_currency(s: Session) -> str:
    return get_section(s, "general").get("base_currency", "SGD")


def audit(s: Session, action: str, entity: str, entity_id: int | None = None, details: dict | None = None,
          actor: str = "user") -> None:
    """Audit entries must never contain statement text, passwords or account numbers."""
    s.add(AuditLog(action=action, entity=entity, entity_id=entity_id, details=details, actor=actor))
