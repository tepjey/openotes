"""Speech-to-text with local ONNX ASR models (GPU via onnxruntime, CPU fallback)."""
from __future__ import annotations

import gc
import threading
import wave
from pathlib import Path
from typing import Callable

import numpy as np

from .config import ASR_MODELS, DIARIZATION_MODELS
from .gpu_setup import setup_cuda_dlls

_lock = threading.Lock()
_model = None
_loaded_key: str | None = None
_vad = None
_provider = "unloaded"
_diarizer = None


def _spec(model_key: str) -> dict:
    return ASR_MODELS.get(model_key) or ASR_MODELS["parakeet-v3"]


def model_label(model_key: str = "parakeet-v3") -> str:
    return _spec(model_key)["label"]


def model_present(model_key: str = "parakeet-v3") -> bool:
    spec = _spec(model_key)
    return (spec["dir"] / spec["marker"]).exists()


def models_status() -> dict[str, dict]:
    return {
        k: {"label": v["label"], "detail": v["detail"], "downloaded": model_present(k)}
        for k, v in ASR_MODELS.items()
    }


def _load(log: Callable[[str], None], model_key: str = "parakeet-v3"):
    global _model, _loaded_key, _vad, _provider
    if model_key not in ASR_MODELS:
        model_key = "parakeet-v3"
    if _model is not None and _loaded_key == model_key:
        return
    if _model is not None:
        _model = None
        _loaded_key = None
        gc.collect()
        try:
            import torch
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass

    spec = _spec(model_key)

    if not model_present(model_key):
        log(f"Downloading {spec['label']} ({spec['detail']}, first run only)…")
        from huggingface_hub import snapshot_download
        # plain folder (not the symlinked HF cache): onnxruntime rejects symlinked external-data files
        snapshot_download(spec["repo"], local_dir=str(spec["dir"]), allow_patterns=spec["patterns"])

    if spec["loader"] == "transformers-whisper":
        import torch
        from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor, pipeline

        use_cuda = torch.cuda.is_available()
        device = "cuda:0" if use_cuda else "cpu"
        dtype = torch.float16 if use_cuda else torch.float32
        processor = AutoProcessor.from_pretrained(str(spec["dir"]), local_files_only=True)
        model = AutoModelForSpeechSeq2Seq.from_pretrained(
            str(spec["dir"]),
            torch_dtype=dtype,
            low_cpu_mem_usage=True,
            local_files_only=True,
        ).to(device)
        _model = pipeline(
            "automatic-speech-recognition",
            model=model,
            tokenizer=processor.tokenizer,
            feature_extractor=processor.feature_extractor,
            torch_dtype=dtype,
            device=device,
            chunk_length_s=28,
        )
        _loaded_key = model_key
        _provider = "CUDA" if use_cuda else "CPU"
        log(f"{spec['label']} loaded on {_provider}")
        return

    setup_cuda_dlls()
    import onnx_asr
    import onnxruntime as ort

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


def _read_wav_float32(wav: Path) -> tuple[np.ndarray, int]:
    with wave.open(str(wav), "rb") as wf:
        sr = wf.getframerate()
        ch = wf.getnchannels()
        frames = wf.readframes(wf.getnframes())
    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        audio = audio.reshape(-1, ch).mean(axis=1)
    return audio, sr


def transcribe(
    wav: Path,
    log: Callable[[str], None],
    model_key: str = "parakeet-v3",
    asr_language: str = "auto",
) -> list[dict]:
    """Return [{'start','end','text'}] speech segments."""
    with _lock:
        _load(log, model_key)
        spec = _spec(model_key)
        if spec["loader"] == "transformers-whisper":
            audio, sr = _read_wav_float32(wav)
            if len(audio) == 0:
                return []
            gen_kwargs: dict[str, str] = {"task": "transcribe"}
            if asr_language == "en":
                gen_kwargs["language"] = "en"
            elif asr_language in ("ms", "ms-en"):
                gen_kwargs["language"] = "ms"
            res = _model(
                {"array": audio, "sampling_rate": sr},
                return_timestamps=True,
                generate_kwargs=gen_kwargs,
            )
            dur = float(len(audio) / max(1, sr))
            segs: list[dict] = []
            for c in res.get("chunks") or []:
                text = (c.get("text") or "").strip()
                if not text:
                    continue
                ts = c.get("timestamp") or (0.0, dur)
                start = float(ts[0]) if ts[0] is not None else 0.0
                end = float(ts[1]) if len(ts) > 1 and ts[1] is not None else dur
                segs.append({"start": start, "end": end, "text": text})
            if not segs:
                full_text = (res.get("text") or "").strip()
                if full_text:
                    segs.append({"start": 0.0, "end": dur, "text": full_text})
            return segs

        m = _model.with_vad(_vad, max_speech_duration_s=30)
        segs = []
        rec_kwargs = {}
        if spec["loader"] == "whisper" and asr_language in ("ms", "en"):
            rec_kwargs["language"] = asr_language
        for s in m.recognize(str(wav), **rec_kwargs):
            text = (s.text or "").strip()
            if text:
                segs.append({"start": float(s.start), "end": float(s.end), "text": text})
    return segs


def _load_diarizer(log: Callable[[str], None]):
    global _diarizer
    if _diarizer is not None:
        return _diarizer
    import shutil
    from huggingface_hub import hf_hub_download
    import sherpa_onnx

    paths: dict[str, Path] = {}
    for key, spec in DIARIZATION_MODELS.items():
        dst: Path = spec["path"]
        if not dst.exists():
            dst.parent.mkdir(parents=True, exist_ok=True)
            log(f"Downloading speaker diarization {key} model (first run only)…")
            cached = Path(hf_hub_download(repo_id=spec["repo"], filename=spec["filename"]))
            shutil.copyfile(cached, dst)
        paths[key] = dst

    cfg = sherpa_onnx.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
            pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(
                model=str(paths["segmentation"]),
            ),
            num_threads=2,
            debug=False,
        ),
        embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=str(paths["embedding"]),
            num_threads=2,
        ),
        clustering=sherpa_onnx.FastClusteringConfig(
            num_clusters=-1,
            threshold=0.5,
        ),
        min_duration_on=0.3,
        min_duration_off=0.5,
    )
    _diarizer = sherpa_onnx.OfflineSpeakerDiarization(cfg)
    return _diarizer


def diarize(wav: Path, log: Callable[[str], None]) -> list[dict]:
    """Return [{'start','end','speaker'}] speaker segments using local ONNX diarization."""
    with _lock:
        diarizer = _load_diarizer(log)
        audio, sr = _read_wav_float32(wav)
        if len(audio) == 0:
            return []
        if sr != diarizer.sample_rate:
            raise RuntimeError(f"Expected {diarizer.sample_rate}Hz audio for diarization, got {sr}Hz")
        result = diarizer.process(audio.tolist())
        segs = result.sort_by_start_time()
        return [
            {"start": float(s.start), "end": float(s.end), "speaker": int(s.speaker)}
            for s in segs
        ]


def assign_speakers(segs: list[dict], speaker_segs: list[dict]) -> list[dict]:
    """Assign 'Speaker N' labels to ASR segments by max overlap (or nearest speaker turn)."""
    if not segs or not speaker_segs:
        return segs
    speaker_map: dict[int, str] = {}
    out: list[dict] = []
    for seg in segs:
        s0, s1 = float(seg["start"]), float(seg.get("end", seg["start"]))
        if s1 <= s0:
            s1 = s0 + 0.1
        best_spk = None
        best_overlap = 0.0
        for sp in speaker_segs:
            ov = min(s1, sp["end"]) - max(s0, sp["start"])
            if ov > best_overlap:
                best_overlap = ov
                best_spk = sp["speaker"]
        if best_spk is None:
            mid = 0.5 * (s0 + s1)
            nearest = min(
                speaker_segs,
                key=lambda sp: min(abs(mid - sp["start"]), abs(mid - sp["end"])),
            )
            best_spk = nearest["speaker"]
        if best_spk not in speaker_map:
            speaker_map[best_spk] = f"Speaker {len(speaker_map) + 1}"
        out.append({**seg, "speaker": speaker_map[best_spk]})
    return out


def group_segments(segs: list[dict], max_span: float = 40.0, gap: float = 2.5) -> list[dict]:
    """Merge short segments into paragraph-sized blocks that keep a start time (and speaker)."""
    blocks: list[dict] = []
    cur = None
    for s in segs:
        end = s.get("end", s["start"])
        spk = s.get("speaker")
        same_spk = cur is not None and cur.get("speaker") == spk
        if cur and same_spk and (s["start"] - cur["end"] <= gap) and (s["start"] - cur["start"] < max_span):
            cur["text"] += " " + s["text"]
            cur["end"] = end
        else:
            cur = {"start": s["start"], "end": end, "text": s["text"]}
            if spk:
                cur["speaker"] = spk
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
