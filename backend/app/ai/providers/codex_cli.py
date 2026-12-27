"""Optional OpenAI Codex CLI provider using the user's own ChatGPT sign-in (official tooling only).

Isolation: runs `codex exec` in an empty temporary directory with
  --sandbox read-only --ephemeral --skip-git-repo-check --ignore-user-config
  --disable shell_tool -c web_search="disabled" -c approval_policy="never" --output-schema <schema>
so the model has no shell, no web, no MCP servers, no project files — it only answers text.
The app never reads, copies or inspects Codex authentication files; it only calls
`codex login status`. Usage counts against the user's ChatGPT plan allowance.
External provider => requires explicit consent; prompts are redacted and minimised by the caller."""
from __future__ import annotations

import json
import re
import os
import shutil
import subprocess
import sys
import tempfile
import secrets
from contextlib import contextmanager
from pathlib import Path

from app.ai.base import AIError, AIUnavailable, Provider, ProviderMeta, parse_json_strict

_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0


@contextmanager
def _scratch():
    # Inherit the Windows user's temp folder ACL. No statement files go here.
    path = Path(tempfile.gettempdir()) / ("fm-codex-" + secrets.token_hex(16))
    path.mkdir(mode=0o777 if os.name == "nt" else 0o700)
    try:
        yield str(path)
    finally:
        shutil.rmtree(path)


def _subscription_env():
    return {k: v for k, v in os.environ.items()
            if not k.upper().startswith(("OPENAI_", "ANTHROPIC_", "CLAUDE_", "CLAUDECODE", "CODEX_"))
            and k.upper() != "FM_SHUTDOWN_KEY" and k.upper() != "CODEX"}


def _strict(value):
    if isinstance(value, list):
        return [_strict(v) for v in value]
    if not isinstance(value, dict):
        return value
    result = {k: _strict(v) for k, v in value.items()}
    if value.get("type") == "object":
        result["additionalProperties"] = False
    return result


def _codex_command() -> list[str] | None:
    """Prefer `node <codex.js>` over the .cmd shim (avoids cmd.exe argument parsing)."""
    appdata = os.environ.get("APPDATA")
    node = shutil.which("node")
    if appdata and node:
        js = Path(appdata) / "npm" / "node_modules" / "@openai" / "codex" / "bin" / "codex.js"
        if js.exists():
            return [node, str(js)]
    exe = shutil.which("codex")
    return [exe] if exe else None


class CodexCLIProvider(Provider):
    meta = ProviderMeta(
        id="codex_cli", name="OpenAI Codex (ChatGPT sign-in)", is_local=False,
        description="Uses the official Codex CLI with your existing ChatGPT plan. No API key or billing.",
        requirements="Codex CLI installed and signed in with ChatGPT (`codex login`)",
        limitations="Uses your plan allowance. Check connection verifies sign-in. Test synthetic request verifies inference.",
        data_flow="External — OpenAI servers (redacted, minimised data)",
        capabilities=["document", "classification", "analysis", "assistant", "reports"])

    def status(self) -> dict:
        cmd = _codex_command()
        if not cmd:
            return {"available": False, "detail": "Codex CLI not installed", "models": [], "installed": False}
        try:
            ver = subprocess.run(cmd + ["--version"], capture_output=True, text=True, timeout=20, env=_subscription_env(),
                                 creationflags=_NO_WINDOW).stdout.strip()
            st = subprocess.run(cmd + ["login", "status"], capture_output=True, text=True, timeout=20, env=_subscription_env(),
                                creationflags=_NO_WINDOW)
            out = (st.stdout + st.stderr).strip()
        except Exception as exc:  # noqa: BLE001
            return {"available": False, "detail": f"Codex CLI error: {type(exc).__name__}", "models": [], "installed": True}
        logged_in = "logged in" in out.lower() and "not logged" not in out.lower()
        chatgpt = st.returncode == 0 and bool(re.search(r"(?im)^logged in (?:using|with) chatgpt\b", out))
        detail = ("Signed in with ChatGPT" if chatgpt else "Signed in (API key — would bill your API account; not used)") \
            if logged_in else "Not signed in — run `codex login` once"
        return {"available": logged_in and chatgpt, "detail": detail, "version": ver, "installed": True,
                "models": [self.model] if self.model else ["(Codex default)"], "auth_mode": "chatgpt" if chatgpt else None}

    def _run(self, prompt: str, schema: dict | None, timeout: float) -> str:
        cmd = _codex_command()
        if not cmd:
            raise AIUnavailable("Codex CLI not installed")
        if not self.status().get("available"):
            raise AIUnavailable("ChatGPT sign-in required. No API fallback.")
        with _scratch() as tmp:
            out_file = Path(tmp) / "out.txt"
            args = cmd + ["exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check",
                          "--ignore-user-config", "--no-subagents", "--disable", "shell_tool",
                          "--disable", "apps", "--disable", "plugins", "-c", 'forced_login_method="chatgpt"',
                          "-c", 'web_search="disabled"', "-c", 'approval_policy="never"',
                          "-C", tmp, "-o", str(out_file), "--color", "never"]
            if self.model:
                args += ["-m", self.model]
            if schema is not None:
                sp = Path(tmp) / "schema.json"
                sp.write_text(json.dumps(_strict(schema)), "utf-8")
                args += ["--output-schema", str(sp)]
            args.append("-")  # prompt from stdin (never on the command line)
            try:
                proc = subprocess.run(args, input=prompt, capture_output=True, text=True, encoding="utf-8",
                                      timeout=timeout, cwd=tmp, env=_subscription_env(), creationflags=_NO_WINDOW)
            except subprocess.TimeoutExpired as exc:
                raise AIError("Codex request timed out") from exc
            if proc.returncode != 0:
                raise AIError(f"Codex request failed (exit {proc.returncode}). Check sign-in, connectivity and plan limits.")
            if not out_file.exists():
                raise AIError("Codex produced no final message")
            return out_file.read_text("utf-8")

    def generate_json(self, system: str, user: str, schema: dict, timeout: float | None = None) -> dict:
        prompt = f"{system}\n\nRespond only with JSON matching the provided schema.\n\n{user}"
        return parse_json_strict(self._run(prompt, schema, timeout or self.timeout))

    def generate_text(self, system: str, user: str, timeout: float | None = None) -> str:
        return self._run(f"{system}\n\n{user}", None, timeout or self.timeout).strip()
