"""Speech-to-text with NVIDIA Parakeet TDT 0.6B v2 (ONNX, GPU via onnxruntime)."""
from __future__ import annotations

import threading
from pathlib import Path
from typing import Callable

from .config import PARAKEET_DIR, PARAKEET_REPO
from .gpu_setup import setup_cuda_dlls

_lock = threading.Lock()
_model = None
_vad = None
_provider = "unloaded"


def model_present() -> bool:
    return (PARAKEET_DIR / "encoder-model.onnx").exists()


def _load(log: Callable[[str], None]):
    global _model, _vad, _provider
    if _model is not None:
        return
    setup_cuda_dlls()
    import onnx_asr
    import onnxruntime as ort

    if not model_present():
        log("Downloading Parakeet v2 model (~2.5 GB, first run only)…")
        from huggingface_hub import snapshot_download
        # plain folder (not the symlinked HF cache): onnxruntime rejects symlinked external-data files
        snapshot_download(PARAKEET_REPO, local_dir=str(PARAKEET_DIR),
                          allow_patterns=["*.onnx", "*.onnx.data", "*.txt", "*.json"])
    want = ["CUDAExecutionProvider", "CPUExecutionProvider"]
    avail = ort.get_available_providers()
    providers = [p for p in want if p in avail]
    _model = onnx_asr.load_model("nemo-parakeet-tdt-0.6b-v2", path=str(PARAKEET_DIR), providers=providers)
    try:
        _provider = _model.asr._encoder.get_providers()[0]
    except Exception:
        _provider = providers[0]
    _vad = onnx_asr.load_vad("silero")
    log(f"Parakeet loaded on {_provider.replace('ExecutionProvider', '')}")


def transcribe(wav: Path, log: Callable[[str], None]) -> list[dict]:
    """Return [{'start','end','text'}] speech segments."""
    with _lock:
        _load(log)
        m = _model.with_vad(_vad, max_speech_duration_s=30)
        segs = []
        for s in m.recognize(str(wav)):
            text = (s.text or "").strip()
            if text:
                segs.append({"start": float(s.start), "end": float(s.end), "text": text})
    return segs


def group_segments(segs: list[dict], max_span: float = 40.0, gap: float = 2.5) -> list[dict]:
    """Merge short segments into paragraph-sized blocks that keep a start time."""
    blocks: list[dict] = []
    cur = None
    for s in segs:
        end = s.get("end", s["start"])
        if cur and (s["start"] - cur["end"] <= gap) and (s["start"] - cur["start"] < max_span):
            cur["text"] += " " + s["text"]
            cur["end"] = end
        else:
            cur = {"start": s["start"], "end": end, "text": s["text"]}
            blocks.append(cur)
    return blocks


def group_captions(caps: list[dict], max_span: float = 40.0) -> list[dict]:
    blocks: list[dict] = []
    cur = None
    for c in caps:
        if cur and c["start"] - cur["start"] < max_span:
            cur["text"] += " " + c["text"]
        else:
            cur = {"start": c["start"], "end": c["start"], "text": c["text"]}
            blocks.append(cur)
    return blocks


def provider_name() -> str:
    return _provider
