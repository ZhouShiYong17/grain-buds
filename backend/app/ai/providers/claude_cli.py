"""Run the local user's official Claude Code CLI without reading its credentials."""
import json
import shutil
import subprocess
from pathlib import Path

from app.ai.base import AIError, AIUnavailable, Provider, ProviderMeta, parse_json_strict
from app.ai.providers.codex_cli import _NO_WINDOW, _scratch, _subscription_env


def _command():
    native = Path.home() / ".local" / "bin" / "claude.exe"
    return str(native) if native.is_file() else shutil.which("claude.exe") or shutil.which("claude")


def _invoke(cmd, args, cwd, prompt=None, timeout=20):
    try:
        proc = subprocess.run([cmd, *args], input=prompt, capture_output=True, text=True,
                              encoding="utf-8", cwd=cwd, env=_subscription_env(),
                              timeout=timeout, creationflags=_NO_WINDOW)
        if proc.returncode and "hit your" in proc.stdout and "limit" in proc.stdout:
            raise AIError("Claude subscription limit reached. Wait for the allowance to reset.")
        if not proc.returncode:
            data = json.loads(proc.stdout)
            if isinstance(data, dict):
                return data
    except subprocess.TimeoutExpired as exc:
        raise AIError("Claude Code timed out") from exc
    except (OSError, ValueError):
        pass
    raise AIError("Claude Code failed. Check sign-in, connection and plan limits.")


def _signed_in(cmd, cwd):
    info = _invoke(cmd, ["auth", "status", "--json"], cwd)
    return (info.get("loggedIn") is True and info.get("authMethod") == "claude.ai"
            and info.get("apiProvider") == "firstParty" and not info.get("apiKeySource")
            and info.get("subscriptionType") in ("pro", "max", "ultra", "team", "enterprise"))


class ClaudeCLIProvider(Provider):
    meta = ProviderMeta(
        id="claude_cli", name="Claude (subscription)", is_local=False,
        description="Uses your subscription through the official Claude Code CLI.",
        requirements="Install Claude Code and run claude auth login with your Claude account.",
        limitations="Usage is subject to plan limits and your account's extra usage settings.",
        data_flow="External — Anthropic servers (redacted, minimised data)",
        capabilities=["document", "classification", "analysis", "assistant", "reports"])

    def status(self):
        cmd = _command()
        if not cmd:
            return {"available": False, "installed": False, "detail": "Claude Code not installed"}
        try:
            with _scratch() as tmp:
                ok = _signed_in(cmd, tmp)
        except AIError:
            ok = False
        return {"available": ok, "installed": True, "detail": "Claude subscription signed in" if ok
                else "Claude subscription required. Run claude auth login."}

    def generate_text(self, system, user, timeout=None):
        cmd = _command()
        with _scratch() as tmp:
            if not cmd or not _signed_in(cmd, tmp):
                raise AIUnavailable("Claude subscription sign-in required")
            args = ["-p", "--safe-mode", "--tools", "", "--strict-mcp-config",
                    "--disable-slash-commands", "--no-session-persistence", "--output-format", "json"]
            if self.model:
                args.extend(["--model", self.model])
            reply = _invoke(cmd, args, tmp, f"{system}\n\n{user}", timeout or self.timeout)
            result = reply.get("result")
            if reply.get("is_error") or not isinstance(result, str) or not result.strip():
                raise AIError("Claude returned no valid answer")
            return result.strip()

    def generate_json(self, system, user, schema, timeout=None):
        instruction = f"{system}\nReturn only JSON matching this schema: {json.dumps(schema)}"
        return parse_json_strict(self.generate_text(instruction, user, timeout))
