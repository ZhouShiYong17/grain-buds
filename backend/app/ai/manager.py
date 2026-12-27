"""Provider registry, per-task routing, consent enforcement, caching and usage statistics."""
from __future__ import annotations

import hashlib
import json
import logging
import time

from sqlalchemy import select

from app.ai.base import AIError, AIUnavailable, Provider
from app.ai.providers.claude_cli import ClaudeCLIProvider
from app.ai.providers.codex_cli import CodexCLIProvider
from app.db import session_scope
from app.models import AICache, AIProviderState, utcnow
from app.services.settings import get_section

log = logging.getLogger("fm.ai")
TASKS = {
    "classification": "Transaction classification",
    "document": "Document interpretation",
    "analysis": "Financial analysis & insights",
    "assistant": "Financial assistant",
    "reports": "Report commentary",
}
REGISTRY: dict[str, type[Provider]] = {
    "codex_cli": CodexCLIProvider,
    "claude_cli": ClaudeCLIProvider,
}
_test_override: dict[str, Provider] = {}


def register_test_provider(task: str, provider: Provider | None) -> None:
    """Tests only: force a provider (e.g. a scripted mock) for a task."""
    if provider is None:
        _test_override.pop(task, None)
    else:
        _test_override[task] = provider


def instance(provider_id: str, config: dict | None = None) -> Provider:
    cls = REGISTRY.get(provider_id)
    if cls is None:
        raise AIUnavailable(f"unknown provider {provider_id}")
    return cls(config or {})


def provider_for(task: str) -> tuple[Provider | None, str]:
    """Return (provider, reason). None when AI is disabled/unavailable/not consented for this task."""
    if task in _test_override:
        return _test_override[task], "test"
    with session_scope() as s:
        assigned = get_section(s, "ai").get("tasks", {}).get(task, "none")
        if not assigned or assigned == "none":
            return None, "AI disabled for this task"
        state = s.get(AIProviderState, assigned)
        if state is None or not state.enabled:
            return None, f"{assigned} provider is disabled"
        cls = REGISTRY.get(assigned)
        if cls is None:
            return None, "unknown provider"
        if task not in cls.meta.capabilities:
            return None, "unsupported task"
        if not cls.meta.is_local and not state.external_consent:
            return None, "external processing not consented"
        return cls(state.config or {}), "ok"


def _record(provider_id: str, ok: bool, latency_ms: int, error: str | None = None) -> None:
    try:
        with session_scope() as s:
            st = s.get(AIProviderState, provider_id)
            if st is None:
                return
            if ok:
                st.request_count = (st.request_count or 0) + 1
                st.total_latency_ms = (st.total_latency_ms or 0) + latency_ms
                st.last_success_at = utcnow()
            else:
                st.last_error = (error or "error")[:500]
                st.last_error_at = utcnow()
    except Exception:  # noqa: BLE001
        pass


def _cache_get(task: str, h: str, provider: Provider) -> dict | None:
    with session_scope() as s:
        if not get_section(s, "ai").get("cache_enabled", True):
            return None
        row = s.scalar(select(AICache).where(AICache.task == task, AICache.input_hash == h,
                                             AICache.provider == provider.meta.id, AICache.model == provider.model))
        return row.output if row else None


def _cache_put(task: str, h: str, provider: Provider, output: dict) -> None:
    try:
        with session_scope() as s:
            if s.scalar(select(AICache.id).where(AICache.task == task, AICache.input_hash == h,
                                                 AICache.provider == provider.meta.id, AICache.model == provider.model)):
                return
            s.add(AICache(task=task, input_hash=h, provider=provider.meta.id, model=provider.model, output=output))
    except Exception:  # noqa: BLE001
        pass


def call_json(task: str, system: str, user: str, schema: dict, use_cache: bool = True,
              timeout: float | None = None) -> tuple[dict, dict]:
    """Returns (output, meta). Raises AIUnavailable / AIError — callers must fall back explicitly."""
    provider, reason = provider_for(task)
    if provider is None:
        raise AIUnavailable(reason)
    h = hashlib.sha256(json.dumps([task, system, user, schema], sort_keys=True).encode()).hexdigest()
    if use_cache:
        cached = _cache_get(task, h, provider)
        if cached is not None:
            return cached, {"provider": provider.meta.id, "model": provider.model, "cached": True,
                            "local": provider.meta.is_local}
    t0 = time.monotonic()
    try:
        out = provider.generate_json(system, user, schema, timeout=timeout)
    except AIError as exc:
        _record(provider.meta.id, False, 0, str(exc))
        raise
    except Exception as exc:  # noqa: BLE001
        _record(provider.meta.id, False, 0, type(exc).__name__)
        raise AIError(f"provider failure: {type(exc).__name__}") from exc
    ms = int((time.monotonic() - t0) * 1000)
    _record(provider.meta.id, True, ms)
    if use_cache:
        _cache_put(task, h, provider, out)
    return out, {"provider": provider.meta.id, "model": provider.model, "cached": False, "latency_ms": ms,
                 "local": provider.meta.is_local}


def call_text(task: str, system: str, user: str, timeout: float | None = None) -> tuple[str, dict]:
    provider, reason = provider_for(task)
    if provider is None:
        raise AIUnavailable(reason)
    t0 = time.monotonic()
    try:
        out = provider.generate_text(system, user, timeout=timeout)
    except AIError as exc:
        _record(provider.meta.id, False, 0, str(exc))
        raise
    except Exception as exc:  # noqa: BLE001
        _record(provider.meta.id, False, 0, type(exc).__name__)
        raise AIError(f"provider failure: {type(exc).__name__}") from exc
    ms = int((time.monotonic() - t0) * 1000)
    _record(provider.meta.id, True, ms)
    return out, {"provider": provider.meta.id, "model": provider.model, "latency_ms": ms, "local": provider.meta.is_local}


def is_external(task: str) -> bool:
    p, _ = provider_for(task)
    return p is not None and not p.meta.is_local
