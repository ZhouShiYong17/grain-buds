"""AI provider interface. Providers only produce text/JSON; all financial numbers come from
deterministic code and every structured response is validated by the caller."""
from __future__ import annotations

import json
import re
from abc import ABC, abstractmethod
from dataclasses import dataclass, field


class AIError(RuntimeError):
    pass


class AIUnavailable(AIError):
    pass


@dataclass
class ProviderMeta:
    id: str
    name: str
    is_local: bool
    description: str
    requirements: str
    limitations: str
    data_flow: str
    capabilities: list[str] = field(default_factory=list)


class Provider(ABC):
    meta: ProviderMeta

    def __init__(self, config: dict | None = None):
        self.config = dict(config or {})

    @property
    def model(self) -> str | None:
        return self.config.get("model")

    @property
    def timeout(self) -> float:
        return float(self.config.get("timeout_s") or 60)

    @abstractmethod
    def status(self) -> dict:
        """{'available': bool, 'detail': str, 'models': [...]}"""

    def list_models(self) -> list[str]:
        return list(self.status().get("models") or [])

    @abstractmethod
    def generate_json(self, system: str, user: str, schema: dict, timeout: float | None = None) -> dict:
        ...

    @abstractmethod
    def generate_text(self, system: str, user: str, timeout: float | None = None) -> str:
        ...


def parse_json_strict(text: str) -> dict:
    """Parse a model reply as a JSON object; tolerate code fences but nothing else."""
    if text is None:
        raise AIError("empty response")
    t = text.strip()
    m = re.match(r"^```(?:json)?\s*(.*?)\s*```$", t, re.S)
    if m:
        t = m.group(1)
    try:
        obj = json.loads(t)
    except json.JSONDecodeError as exc:
        raise AIError(f"malformed JSON from model: {exc.msg}") from exc
    if not isinstance(obj, dict):
        raise AIError("model returned JSON that is not an object")
    return obj
