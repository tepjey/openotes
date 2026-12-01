"""Speech-to-text with local ONNX ASR models (GPU via onnxruntime, CPU fallback)."""
from __future__ import annotations

import gc
import threading
from pathlib import Path
from typing import Callable

from .config import ASR_MODELS
from .gpu_setup import setup_cuda_dlls

_lock = threading.Lock()
_model = None
_loaded_key: str | None = None
_vad = None
_provider = "unloaded"


def _spec(model_key: str) -> dict:
    return ASR_MODELS.get(model_key) or ASR_MODELS["parakeet-v2"]


def model_label(model_key: str = "parakeet-v2") -> str:
    return _spec(model_key)["label"]


def model_present(model_key: str = "parakeet-v2") -> bool:
    spec = _spec(model_key)
    return (spec["dir"] / spec["marker"]).exists()


def models_status() -> dict[str, dict]:
    return {
        k: {"label": v["label"], "detail": v["detail"], "downloaded": model_present(k)}
        for k, v in ASR_MODELS.items()
    }


def _load(log: Callable[[str], None], model_key: str = "parakeet-v2"):
    global _model, _loaded_key, _vad, _provider
    if model_key not in ASR_MODELS:
        model_key = "parakeet-v2"
    if _model is not None and _loaded_key == model_key:
        return
    if _model is not None:
        _model = None
        _loaded_key = None
        gc.collect()

    spec = _spec(model_key)
    setup_cuda_dlls()
    import onnx_asr
    import onnxruntime as ort

    if not model_present(model_key):
        log(f"Downloading {spec['label']} ({spec['detail']}, first run only)…")
        from huggingface_hub import snapshot_download
        # plain folder (not the symlinked HF cache): onnxruntime rejects symlinked external-data files
        snapshot_download(spec["repo"], local_dir=str(spec["dir"]), allow_patterns=spec["patterns"])

    want = ["CUDAExecutionProvider", "CPUExecutionProvider"]
    avail = ort.get_available_providers()
    providers = [p for p in want if p in avail]
    kwargs = {"path": str(spec["dir"]), "providers": providers}
    if spec["quantization"]:
        kwargs["quantization"] = spec["quantization"]

    _model = onnx_asr.load_model(spec["loader"], **kwargs)
    _loaded_key = model_key
    try:
        _provider = _model.asr._encoder.get_providers()[0]
    except Exception:
        _provider = providers[0]
    if _vad is None:
        _vad = onnx_asr.load_vad("silero")
    log(f"{spec['label']} loaded on {_provider.replace('ExecutionProvider', '')}")


def transcribe(wav: Path, log: Callable[[str], None], model_key: str = "parakeet-v2") -> list[dict]:
    """Return [{'start','end','text'}] speech segments."""
    with _lock:
        _load(log, model_key)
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
