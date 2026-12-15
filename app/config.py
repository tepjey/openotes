"""Paths, persisted settings and external-tool discovery."""
from __future__ import annotations

import json
import os
import shutil
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = Path(os.environ.get("OPENOTES_DATA_DIR") or (ROOT / "data"))
JOBS = DATA / "jobs"
RECORDINGS = DATA / "recordings"
MODELS = ROOT / "models"
STATIC = ROOT / "static"
SETTINGS_FILE = DATA / "settings.json"
PARAKEET_DIR = MODELS / "parakeet-tdt-0.6b-v2-onnx"
PARAKEET_REPO = "istupakov/parakeet-tdt-0.6b-v2-onnx"

ASR_MODELS = {
    "parakeet-v3": {
        "label": "NVIDIA Parakeet TDT 0.6B v3",
        "detail": "25 European languages, ~2.5 GB",
        "repo": "istupakov/parakeet-tdt-0.6b-v3-onnx",
        "dir": MODELS / "parakeet-tdt-0.6b-v3-onnx",
        "loader": "nemo-parakeet-tdt-0.6b-v3",
        "marker": "encoder-model.onnx",
        "patterns": ["*.onnx", "*.onnx.data", "*.txt", "*.json"],
        "quantization": None,
    },
    "whisper-large-v3": {
        "label": "OpenAI Whisper Large v3 (int8)",
        "detail": "99+ languages, ~1.6 GB",
        "repo": "onnx-community/whisper-large-v3-ONNX",
        "dir": MODELS / "whisper-large-v3-onnx",
        "loader": "whisper",
        "marker": "onnx/encoder_model_int8.onnx",
        "patterns": [
            "onnx/encoder_model_int8.onnx*",
            "onnx/decoder_model_merged_int8.onnx*",
            "vocab.json",
            "added_tokens.json",
            "config.json",
            "preprocessor_config.json",
        ],
        "quantization": "int8",
    },
    "malaysian-whisper-v3-turbo": {
        "label": "Malaysian Whisper Large v3 Turbo (Mesolitica)",
        "detail": "Malay, Manglish & English, ~1.6 GB",
        "repo": "mesolitica/Malaysian-whisper-large-v3-turbo-v3",
        "dir": MODELS / "malaysian-whisper-large-v3-turbo-v3",
        "loader": "transformers-whisper",
        "marker": "model.safetensors",
        "patterns": ["*.safetensors", "*.json", "*.txt"],
        "quantization": None,
    },
}

DIARIZATION_MODELS = {
    "segmentation": {
        "repo": "csukuangfj/sherpa-onnx-pyannote-segmentation-3-0",
        "filename": "model.onnx",
        "path": MODELS / "diarization" / "pyannote-segmentation-3-0.onnx",
    },
    "embedding": {
        "repo": "csukuangfj/speaker-embedding-models",
        "filename": "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx",
        "path": MODELS / "diarization" / "3dspeaker_eres2net_base.onnx",
    },
}

for p in (DATA, JOBS, RECORDINGS, MODELS):
    p.mkdir(parents=True, exist_ok=True)

DEFAULTS = {
    "provider": "local",                 # openrouter | local
    "local_url": "http://127.0.0.1:11434/v1",
    "local_model": "gemma3:12b",

    "openrouter_api_key": "",
    "openrouter_model": "deepseek/deepseek-v4.1-flash-1017",
    "openrouter_effort": "medium",       # default | none | minimal | low | medium | high | xhigh | max

    "vision_backend": "cloud",           # cloud (same provider) | off
    "transcript_mode": "auto",           # auto | parakeet | captions
    "asr_model": "parakeet-v3",          # key of ASR_MODELS
    "asr_language": "auto",              # auto | ms-en | ms | en
    "diarize": True,                     # auto-detect speakers in transcribe_only mode
    "output_mode": "auto",               # auto (AI suggests) | any key of prompts.MODES
    "note_style": "auto",                # auto (AI picks) | any key of prompts.STYLES
    "timestamps": True,                  # time prefixes in the "What happened" timeline
    "detail": "standard",                # concise | standard | detailed
    "formats": ["md", "pdf"],            # md | pdf | docx
    "analyze_visuals": True,             # sample video frames: OCR + diagram descriptions
    "max_vision_images": 16,
    "frame_interval_s": 2.0,
    "include_screenshots": True,
    "add_quiz": False,
    "delete_uploaded_media": False,      # remove local uploaded video/audio after notes finish
    "yt_cookies_browser": "none",        # none | edge | chrome | brave | firefox | file
    "language": "English",
}

_lock = threading.Lock()
EFFORT_LEVELS = {
    "openrouter_effort": ("default", "none", "minimal", "low", "medium", "high", "xhigh", "max"),
    "yt_cookies_browser": ("none", "edge", "chrome", "brave", "firefox", "file"),
}


def load_settings() -> dict:
    with _lock:
        s = dict(DEFAULTS)
        if SETTINGS_FILE.exists():
            try:
                s.update(json.loads(SETTINGS_FILE.read_text(encoding="utf-8")))
            except Exception:
                pass
        if s.get("provider") not in ("openrouter", "local"):
            s["provider"] = DEFAULTS["provider"]

        return s


def save_settings(patch: dict) -> dict:
    for key, levels in EFFORT_LEVELS.items():
        if key in patch and patch[key] not in levels:
            raise ValueError(f"Invalid {key.replace('_', ' ')} level.")
    s = load_settings()
    for k, v in patch.items():
        if k not in DEFAULTS:
            continue
        # the UI never receives the key back; an empty value there means "leave unchanged"
        if k == "openrouter_api_key" and v in ("", None):
            continue
        s[k] = v
    with _lock:
        SETTINGS_FILE.write_text(json.dumps(s, indent=2), encoding="utf-8")
    return s


def public_settings() -> dict:
    s = load_settings()
    key = s.pop("openrouter_api_key", "")
    s["openrouter_key_set"] = bool(key)
    s["openrouter_key_hint"] = ("…" + key[-4:]) if key else ""
    s["cookies_file_present"] = (DATA / "cookies.txt").is_file()
    return s


# ---------------------------------------------------------------- tools
def _first_existing(*paths: str) -> str | None:
    for p in paths:
        if p and Path(p).exists():


            return str(p)
    return None


def find_soffice() -> str | None:
    return shutil.which("soffice") or _first_existing(
        r"C:\Program Files\LibreOffice\program\soffice.exe",
        r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
    )


def find_tesseract() -> str | None:
    return shutil.which("tesseract") or _first_existing(
        r"C:\Program Files\Tesseract-OCR\tesseract.exe",
        r"C:\Program Files (x86)\Tesseract-OCR\tesseract.exe",
    )


def find_browser() -> str | None:
    return _first_existing(
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ) or shutil.which("msedge") or shutil.which("chrome")









def ensure_path() -> None:
    """Make freshly installed tools (winget/npm) visible to subprocesses."""
    extra = [
        str(Path(os.environ.get("APPDATA", "")) / "npm"),
        str(Path(os.environ.get("LOCALAPPDATA", "")) / "Microsoft" / "WinGet" / "Links"),
        str(Path(os.environ.get("USERPROFILE", "")) / ".deno" / "bin"),
        r"C:\Program Files\Tesseract-OCR",
        r"C:\Program Files\LibreOffice\program",
    ]
    cur = os.environ.get("PATH", "")
    add = [p for p in extra if p and Path(p).exists() and p not in cur]
    if add:
        os.environ["PATH"] = os.pathsep.join(add + [cur])
