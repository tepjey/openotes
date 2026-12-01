"""LLM backends: Claude Code CLI (your subscription) and OpenRouter (your API key)."""
from __future__ import annotations

import base64
import mimetypes
import subprocess
import time
from pathlib import Path

import httpx

from . import config

CREATE_NO_WINDOW = 0x08000000


class LLMError(RuntimeError):
    pass


def _data_url(p: Path) -> str:
    mime = mimetypes.guess_type(p.name)[0] or "image/jpeg"
    return f"data:{mime};base64," + base64.b64encode(p.read_bytes()).decode()


# ---------------------------------------------------------------- Claude Code CLI
def claude_exe() -> str:
    exe = config.find_claude()
    if not exe:
        raise LLMError("Claude Code CLI not found. Install it with: npm install -g @anthropic-ai/claude-code")
    # prefer the native binary behind the npm shim (no cmd.exe quoting problems)
    shim = Path(exe)
    native = shim.parent / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
    return str(native if native.exists() else shim)


def claude_status() -> dict:
    try:
        r = subprocess.run([claude_exe(), "auth", "status"], capture_output=True, text=True, timeout=30,
                           creationflags=CREATE_NO_WINDOW)
        import json
        d = json.loads(r.stdout[r.stdout.index("{"):])
        return {"found": True, "logged_in": bool(d.get("loggedIn")), "method": d.get("authMethod", "")}
    except LLMError:
        return {"found": False, "logged_in": False, "method": ""}
    except Exception as e:
        return {"found": True, "logged_in": False, "method": "", "error": str(e)[:120]}


def claude_complete(system: str, prompt: str, images: list[Path], model: str, workdir: Path,
                    timeout: int = 1500, effort: str = "default") -> str:
    cmd = [claude_exe(), "-p", "--safe-mode", "--model", model or "sonnet", "--output-format", "text",
           "--system-prompt", system, "--no-session-persistence"]
    if effort != "default":
        cmd += ["--effort", effort]
    if images:
        # images are read by Claude's Read tool, which is confined to the job folder
        cmd += ["--tools", "Read", "--allowedTools", "Read", "--add-dir", str(workdir)]
        listing = "\n".join(f"- {p}" for p in images)
        prompt = f"{prompt}\n\nImage files (open each one with the Read tool):\n{listing}"
    else:
        cmd += ["--tools", ""]
    r = subprocess.run(cmd, input=prompt, capture_output=True, text=True, encoding="utf-8", errors="replace",
                       cwd=str(workdir), timeout=timeout, creationflags=CREATE_NO_WINDOW)
    out = (r.stdout or "").strip()
    if r.returncode != 0 or not out:
        raise LLMError(f"claude CLI failed (exit {r.returncode}): {(r.stderr or r.stdout)[-500:]}")
    return out


# ---------------------------------------------------------------- OpenRouter
def openrouter_complete(system: str, prompt: str, images: list[Path], model: str, api_key: str,
                        timeout: int = 900, effort: str = "default") -> str:
    if not api_key:
        raise LLMError("OpenRouter API key is not set (Settings tab).")
    content: list[dict] = [{"type": "text", "text": prompt}]
    for p in images:
        content.append({"type": "image_url", "image_url": {"url": _data_url(p)}})
    body = {"model": model, "temperature": 0.3, "max_tokens": 32000,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": content}]}
    if effort != "default":
        body["reasoning"] = {"effort": effort}
        body["provider"] = {"require_parameters": True}
        body.pop("temperature")
    headers = {"Authorization": f"Bearer {api_key}", "X-Title": "Lecture Notes"}
    last = ""
    for attempt in range(4):
        try:
            r = httpx.post("https://openrouter.ai/api/v1/chat/completions", json=body, headers=headers,
                           timeout=timeout)
        except httpx.HTTPError as e:
            last = str(e)
            time.sleep(3 * (attempt + 1))
            continue
        if r.status_code in (429, 500, 502, 503, 504):
            last = f"HTTP {r.status_code}"
            time.sleep(4 * (attempt + 1))
            continue
        if r.status_code != 200:
            raise LLMError(f"OpenRouter error {r.status_code}: {r.text[:400]}")
        data = r.json()
        try:
            return data["choices"][0]["message"]["content"].strip()
        except (KeyError, IndexError):
            raise LLMError(f"Unexpected OpenRouter reply: {str(data)[:400]}")
    raise LLMError(f"OpenRouter failed after retries: {last}")


def openrouter_models() -> list[dict]:
    r = httpx.get("https://openrouter.ai/api/v1/models", timeout=30)
    r.raise_for_status()
    out = []
    for m in r.json().get("data", []):
        arch = m.get("architecture", {}) or {}
        out.append({"id": m["id"], "name": m.get("name", m["id"]),
                    "vision": "image" in (arch.get("input_modalities") or []),
                    "context": m.get("context_length", 0)})
    out.sort(key=lambda m: m["id"])
    return out


# ---------------------------------------------------------------- facade
def complete(settings: dict, system: str, prompt: str, images: list[Path] | None, workdir: Path,
             purpose: str = "text") -> str:
    """purpose: 'text' (notes) or 'vision' (image description)."""
    images = images or []
    if settings["provider"] == "openrouter":
        effort = settings.get("openrouter_effort", "default")
        if effort not in config.EFFORT_LEVELS["openrouter_effort"]:
            raise LLMError("Invalid OpenRouter effort setting.")
        return openrouter_complete(system, prompt, images, settings["openrouter_model"],
                                   settings["openrouter_api_key"], effort=effort)
    if settings["provider"] == "dryrun":
        (workdir / f"dryrun_{purpose}_{int(time.time())}.txt").write_text(prompt, encoding="utf-8")
        return "# (dry run — prompt saved, no model called)\n" if purpose == "text" else ""
    effort = settings.get("claude_effort", "default")
    if effort not in config.EFFORT_LEVELS["claude_effort"]:
        raise LLMError("Invalid Claude effort setting.")
    return claude_complete(system, prompt, images, settings["claude_model"], workdir, effort=effort)
