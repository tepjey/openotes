"""Background downloader & installer for ASR weights and external tools."""
from __future__ import annotations

import shutil
import subprocess
import threading
import time
from pathlib import Path

from . import asr, config

DOWNLOAD_ITEMS: list[dict] = [
    {
        "id": "parakeet-v3",
        "kind": "asr",
        "label": "NVIDIA Parakeet TDT 0.6B v3",
        "detail": "25 European languages · ~2.5 GB",
        "est_bytes": 2_500_000_000,
        "browser_url": "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/tree/main",
    },
    {
        "id": "whisper-large-v3",
        "kind": "asr",
        "label": "OpenAI Whisper Large v3 (int8)",
        "detail": "99+ languages · ~1.6 GB",
        "est_bytes": 1_600_000_000,
        "browser_url": "https://huggingface.co/onnx-community/whisper-large-v3-ONNX/tree/main",
    },
    {
        "id": "malaysian-whisper-v3-turbo",
        "kind": "asr",
        "label": "Malaysian Whisper Large v3 Turbo (Mesolitica)",
        "detail": "Malay, Manglish & English · ~1.6 GB",
        "est_bytes": 1_620_000_000,
        "browser_url": "https://huggingface.co/mesolitica/Malaysian-whisper-large-v3-turbo-v3/tree/main",
    },
    {
        "id": "ffmpeg",
        "kind": "tool",
        "label": "ffmpeg",
        "detail": "Required for video & audio processing",
        "winget_id": "Gyan.FFmpeg",
        "browser_url": "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
    },
    {
        "id": "libreoffice",
        "kind": "tool",
        "label": "LibreOffice",
        "detail": "Required for PowerPoint (.pptx) slides",
        "winget_id": "TheDocumentFoundation.LibreOffice",
        "browser_url": "https://www.libreoffice.org/download/download-libreoffice/",
    },
    {
        "id": "tesseract",
        "kind": "tool",
        "label": "Tesseract OCR",
        "detail": "Extracts text from slides & video frames",
        "winget_id": "UB-Mannheim.TesseractOCR",
        "browser_url": "https://github.com/UB-Mannheim/tesseract/wiki",
    },
    {
        "id": "deno",
        "kind": "tool",
        "label": "Deno",
        "detail": "Improves YouTube video extraction",
        "winget_id": "DenoLand.Deno",
        "browser_url": "https://deno.com/#installation",
    },
    {
        "id": "ollama",
        "kind": "tool",
        "label": "Ollama (Local AI)",
        "detail": "Runs local LLMs like gemma3:12b offline",
        "winget_id": "Ollama.Ollama",
        "browser_url": "https://ollama.com/download",
    },
]

_ITEMS_BY_ID = {item["id"]: item for item in DOWNLOAD_ITEMS}
_lock = threading.Lock()
_states: dict[str, dict] = {}


def _is_installed(item_id: str) -> bool:
    config.ensure_path()
    if item_id in config.ASR_MODELS:
        return asr.model_present(item_id)
    if item_id == "ffmpeg":
        return bool(shutil.which("ffmpeg"))
    if item_id == "libreoffice":
        return bool(config.find_soffice())
    if item_id == "tesseract":
        return bool(config.find_tesseract())
    if item_id == "deno":
        return bool(shutil.which("deno"))
    if item_id == "ollama":
        return bool(shutil.which("ollama")) or (
            Path.home() / "AppData" / "Local" / "Programs" / "Ollama" / "ollama.exe"
        ).exists()
    return False


def _dir_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    total = 0
    for p in path.rglob("*"):
        if p.is_file():
            try:
                total += p.stat().st_size
            except OSError:
                pass
    return total


def _run_asr_download(item: dict) -> None:
    item_id = item["id"]
    spec = config.ASR_MODELS[item_id]
    stop_poll = threading.Event()
    total_bytes = item["est_bytes"]

    def _poll_size() -> None:
        while not stop_poll.is_set():
            got = _dir_bytes(spec["dir"])
            pct = min(96, max(3, int(got * 100 / max(1, total_bytes))))
            with _lock:
                st = _states.get(item_id)
                if st and st["status"] == "running":
                    st["pct"] = pct
                    mb = got / (1024 * 1024)
                    st["message"] = f"Downloading… {mb:.0f} MB"
            stop_poll.wait(0.8)

    poller = threading.Thread(target=_poll_size, daemon=True)
    poller.start()
    try:
        from huggingface_hub import snapshot_download

        snapshot_download(
            spec["repo"],
            local_dir=str(spec["dir"]),
            allow_patterns=spec["patterns"],
        )
        with _lock:
            _states[item_id] = {"status": "done", "pct": 100, "message": "Downloaded & ready"}
    except Exception as exc:
        with _lock:
            _states[item_id] = {"status": "error", "pct": 0, "message": f"Download failed: {exc}"}
    finally:
        stop_poll.set()


def _run_tool_install(item: dict) -> None:
    item_id = item["id"]
    winget = shutil.which("winget")
    if not winget:
        with _lock:
            _states[item_id] = {
                "status": "error",
                "pct": 0,
                "message": "winget not found — use Download in browser instead.",
            }
        return
    try:
        proc = subprocess.Popen(
            [
                winget,
                "install",
                "--id",
                item["winget_id"],
                "-e",
                "--accept-package-agreements",
                "--accept-source-agreements",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
        )
        pct = 15
        while proc.poll() is None:
            pct = min(92, pct + 4)
            with _lock:
                st = _states.get(item_id)
                if st and st["status"] == "running":
                    st["pct"] = pct
                    st["message"] = "Installing via winget…"
            time.sleep(1.5)
        config.ensure_path()
        if proc.returncode == 0 or _is_installed(item_id):
            with _lock:
                _states[item_id] = {"status": "done", "pct": 100, "message": "Installed & ready"}
        else:
            with _lock:
                _states[item_id] = {
                    "status": "error",
                    "pct": 0,
                    "message": f"Installer exited ({proc.returncode}). Try Download in browser.",
                }
    except Exception as exc:
        with _lock:
            _states[item_id] = {"status": "error", "pct": 0, "message": f"Install failed: {exc}"}


def list_downloads() -> dict:
    winget_ok = bool(shutil.which("winget"))
    out = []
    with _lock:
        for item in DOWNLOAD_ITEMS:
            iid = item["id"]
            st = _states.get(iid, {"status": "idle", "pct": 0, "message": ""})
            installed = _is_installed(iid)
            status = st["status"]
            pct = 100 if installed and status == "idle" else st["pct"]
            out.append(
                {
                    "id": iid,
                    "kind": item["kind"],
                    "label": item["label"],
                    "detail": item["detail"],
                    "installed": installed,
                    "status": status,
                    "pct": pct,
                    "message": st["message"] or ("Ready" if installed else "Not installed"),
                    "browser_url": item["browser_url"],
                    "can_auto": item["kind"] == "asr" or winget_ok,
                }
            )
    return {"winget_available": winget_ok, "items": out}


def start_download(item_id: str) -> dict:
    item = _ITEMS_BY_ID.get(item_id)
    if not item:
        raise KeyError(item_id)
    with _lock:
        cur = _states.get(item_id)
        if cur and cur["status"] == "running":
            return {"ok": True, "status": "running"}
        _states[item_id] = {"status": "running", "pct": 5, "message": "Starting…"}
    target = _run_asr_download if item["kind"] == "asr" else _run_tool_install
    threading.Thread(target=target, args=(item,), daemon=True).start()
    return {"ok": True, "status": "running"}
