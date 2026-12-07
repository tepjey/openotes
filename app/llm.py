"""LLM backends: OpenRouter (API key) and local OpenAI-compatible servers (Ollama / LM Studio)."""
from __future__ import annotations

import base64
import contextlib
import contextvars
import mimetypes
import time
from pathlib import Path

import httpx

from . import config

_usage_var: contextvars.ContextVar[dict | None] = contextvars.ContextVar("openotes_llm_usage", default=None)


@contextlib.contextmanager
def track_usage():
    """Accumulate token and cost usage across all llm.complete() calls in this context."""
    acc = {
        "provider": "",
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "total_tokens": 0,
        "cost_usd": 0.0,
        "calls": 0,
    }
    token = _usage_var.set(acc)
    try:
        yield acc
    finally:
        _usage_var.reset(token)


def _record_usage(provider: str, data: dict) -> None:
    acc = _usage_var.get()
    if acc is None:
        return
    u = data.get("usage") or {}
    pt = int(u.get("prompt_tokens") or 0)
    ct = int(u.get("completion_tokens") or 0)
    tt = int(u.get("total_tokens") or (pt + ct))
    cost = float(u.get("cost") or 0.0)
    acc["provider"] = provider
    acc["prompt_tokens"] += pt
    acc["completion_tokens"] += ct
    acc["total_tokens"] += tt
    acc["cost_usd"] = round(acc["cost_usd"] + cost, 8)
    acc["calls"] += 1


class LLMError(RuntimeError):
    pass


def _data_url(p: Path) -> str:
    mime = mimetypes.guess_type(p.name)[0] or "image/jpeg"
    return f"data:{mime};base64," + base64.b64encode(p.read_bytes()).decode()


# ---------------------------------------------------------------- OpenRouter
def openrouter_complete(system: str, prompt: str, images: list[Path], model: str, api_key: str,
                        timeout: int = 900, effort: str = "default") -> str:
    if not api_key:
        raise LLMError("OpenRouter API key is not set (Settings tab).")
    content: list[dict] = [{"type": "text", "text": prompt}]
    for p in images:
        content.append({"type": "image_url", "image_url": {"url": _data_url(p)}})
    body = {"model": model, "temperature": 0.3, "max_tokens": 32000,
            "usage": {"include": True},
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": content}]}
    if effort != "default":
        body["reasoning"] = {"effort": effort}
        body["provider"] = {"require_parameters": True}
        body.pop("temperature")
    headers = {"Authorization": f"Bearer {api_key}", "X-Title": "openotes"}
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
        _record_usage("openrouter", data)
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


# ---------------------------------------------------------------- Local (Ollama / LM Studio)
def local_complete(system: str, prompt: str, images: list[Path], model: str, base_url: str,
                   timeout: int = 900) -> str:
    base = (base_url or "http://127.0.0.1:11434/v1").strip().rstrip("/")
    if not model:
        raise LLMError("Local model name is not set (Settings tab).")
    content: list[dict] = [{"type": "text", "text": prompt}]
    for p in images:
        content.append({"type": "image_url", "image_url": {"url": _data_url(p)}})
    body = {
        "model": model,
        "temperature": 0.3,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": content}],
    }
    try:
        r = httpx.post(f"{base}/chat/completions", json=body, timeout=timeout)
    except httpx.HTTPError as e:
        raise LLMError(f"Could not reach local AI at {base} ({e}). Is Ollama or LM Studio running?")
    if r.status_code != 200:
        raise LLMError(f"Local AI error {r.status_code}: {r.text[:400]}")
    data = r.json()
    _record_usage("local", data)
    try:
        return data["choices"][0]["message"]["content"].strip()
    except (KeyError, IndexError):
        raise LLMError(f"Unexpected local AI reply: {str(data)[:400]}")


def local_models(base_url: str) -> list[dict]:
    base = (base_url or "http://127.0.0.1:11434/v1").strip().rstrip("/")
    r = httpx.get(f"{base}/models", timeout=10)
    r.raise_for_status()
    out = [{"id": m["id"], "name": m.get("id", "")} for m in r.json().get("data", []) if m.get("id")]
    out.sort(key=lambda m: m["id"])
    return out


# ---------------------------------------------------------------- facade
def complete(settings: dict, system: str, prompt: str, images: list[Path] | None, workdir: Path,
             purpose: str = "text") -> str:
    """purpose: 'text' (notes) or 'vision' (image description)."""
    images = images or []
    provider = settings.get("provider", "openrouter")
    if provider == "local":
        return local_complete(system, prompt, images, settings.get("local_model", ""),
                              settings.get("local_url", "http://127.0.0.1:11434/v1"))
    if provider == "dryrun":
        (workdir / f"dryrun_{purpose}_{int(time.time())}.txt").write_text(prompt, encoding="utf-8")
        return "# (dry run — prompt saved, no model called)\n" if purpose == "text" else ""
    if provider != "openrouter":
        raise LLMError(f"Unsupported AI provider: {provider}. Choose OpenRouter or Local in Settings.")
    effort = settings.get("openrouter_effort", "default")
    if effort not in config.EFFORT_LEVELS["openrouter_effort"]:
        raise LLMError("Invalid OpenRouter effort setting.")
    return openrouter_complete(system, prompt, images, settings["openrouter_model"],
                               settings["openrouter_api_key"], effort=effort)
