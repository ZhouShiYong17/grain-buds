"""Single subscription selection, shared by all AI tasks."""
import json
import re
from pathlib import Path

from app.ai import manager
from app.ai.base import AIError
from app.models import AIProviderState
from app.services.settings import audit, set_section


def models(pid):
    if pid == "claude_cli":
        return ["sonnet", "opus", "haiku"]
    try:
        items = json.loads((Path.home()/".codex"/"models_cache.json").read_text("utf-8"))["models"]
        return list(dict.fromkeys(x["slug"] for x in items if x.get("visibility") == "list"
                    and re.fullmatch(r"gpt-[a-zA-Z0-9.-]+", x.get("slug", ""))))
    except (KeyError, TypeError, AttributeError, OSError, ValueError):
        return []


def activate(s, pid, model, consent):
    if pid not in manager.REGISTRY or consent is not True:
        raise ValueError("Select a subscription and confirm cloud processing.")
    if not isinstance(model, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}", model):
        raise ValueError("Invalid model")
    # A sign-in alone doesn't establish that the plan includes this model.
    p = manager.instance(pid, {"model": model})
    reply = p.generate_text("Connection test. Reply only OK.", "OK", timeout=60)
    if not reply.strip():
        raise AIError("Empty model response")
    state = s.get(AIProviderState, pid)
    if state is None:
        state = AIProviderState(provider=pid)
        s.add(state)
    state.config = {**(state.config or {}), "model": model}
    state.enabled = state.external_consent = True
    set_section(s, "ai", {"tasks": dict.fromkeys(manager.TASKS, pid), "assistant_phrasing": True})
    set_section(s, "classification", {"ai_enabled_for_unknown": True})
    audit(s, "subscription_selected", "ai", None, {"provider": pid, "model": model})
    s.commit()
