"""One-time installation preference. No credentials or financial data."""
import os
from app.models import AIProviderState, AppSetting
from app.paths import PROJECT_DIR
from app.security import dpapi

FILE = PROJECT_DIR / ".runtime" / "pdf-classification.dpapi"
SCOPE = b"FinanceManager.v1:personal:codex_cli:redacted-pdf-classification"

def approved():
    if os.getenv("FM_DATA_DIR") or not dpapi.is_os_protected():
        return False
    try:
        return dpapi.unprotect(FILE.read_bytes(), str(PROJECT_DIR).encode()) == SCOPE
    except (OSError, ValueError):
        return False

def apply_preference(s, name):
    if name != "personal" or not approved():
        return
    row = s.get(AppSetting, "ai")
    if row.value.get("subscription_preference_applied"):
        return
    tasks = {k: "none" for k in row.value["tasks"]}
    tasks["classification"] = "codex_cli"
    row.value = {**row.value, "tasks": tasks, "subscription_preference_applied": True}
    for state in s.query(AIProviderState):
        state.enabled = state.external_consent = state.provider == "codex_cli"
    s.flush()
