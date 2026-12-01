"""Video frames and image OCR: extract, de-duplicate, read on-screen text, pick diagram frames."""
from __future__ import annotations

import difflib
import shutil
import threading
from pathlib import Path
from typing import Callable

import imagehash
from PIL import Image

from .config import find_tesseract
from .media import run

_ocr_lock = threading.Lock()
_reader = None
_reader_cpu = None


# ---------------------------------------------------------------- OCR
def _get_reader(force_cpu: bool = False):
    global _reader, _reader_cpu
    import easyocr
    if force_cpu:
        if _reader_cpu is None:
            _reader_cpu = easyocr.Reader(["en"], gpu=False, verbose=False)
        return _reader_cpu
    if _reader is None:
        import torch
        _reader = easyocr.Reader(["en"], gpu=torch.cuda.is_available(), verbose=False)
    return _reader


def ocr_image(path: Path) -> str:
    """OCR one image. EasyOCR on GPU first, then EasyOCR on CPU, then Tesseract as fallback."""
    with _ocr_lock:
        for force_cpu in (False, True):
            try:
                parts = _get_reader(force_cpu=force_cpu).readtext(str(path), detail=0, paragraph=True)
                return "\n".join(p.strip() for p in parts if p.strip())
            except Exception:
                continue
    tess = find_tesseract()
    if tess:
        try:
            import pytesseract
            pytesseract.pytesseract.tesseract_cmd = tess
            return pytesseract.image_to_string(Image.open(path)).strip()
        except Exception:
            return ""
    return ""


# ---------------------------------------------------------------- frames
def extract_frames(video: Path, outdir: Path, interval: float, log: Callable[[str], None]) -> list[tuple[float, Path]]:
    """Sample one frame every `interval` s (ffmpeg), then drop near-duplicates by perceptual hash."""
    raw = outdir / "_raw"
    if raw.exists():
        shutil.rmtree(raw)
    raw.mkdir(parents=True)
    r = run(["ffmpeg", "-y", "-i", str(video), "-vf", f"fps=1/{interval},scale=1024:-2",
             "-q:v", "3", str(raw / "r_%05d.jpg")])
    if r.returncode != 0:
        raise RuntimeError("ffmpeg frame extraction failed: " + r.stderr[-300:])
    frames = sorted(raw.glob("r_*.jpg"))
    log(f"Sampled {len(frames)} frames; removing near-duplicates…")
    kept: list[tuple[float, Path]] = []
    last_hash = None
    # Lower threshold for short clips so rapid text-overlay / list changes over a similar background aren't dropped
    min_dist = 2 if len(frames) <= 60 else 8
    for i, f in enumerate(frames):
        t = i * interval
        try:
            im = Image.open(f)
            h = imagehash.phash(im.convert("L"))
            extrema = im.convert("L").resize((32, 32)).getextrema()
        except Exception:
            continue
        if extrema[1] - extrema[0] < 12:          # blank / black / flat frame
            continue
        if last_hash is None or (h - last_hash) >= min_dist:
            dst = outdir / f"f_{len(kept):04d}.jpg"
            shutil.copy(f, dst)
            kept.append((t, dst))
            last_hash = h
    shutil.rmtree(raw, ignore_errors=True)
    return kept


def analyse_frames(frames: list[tuple[float, Path]], log: Callable[[str], None],
                   max_vision: int) -> tuple[list[dict], list[dict]]:
    """OCR every kept frame. Returns (screen_text_items, vision_candidates)."""
    items: list[dict] = []
    for n, (t, p) in enumerate(frames):
        text = ocr_image(p)
        items.append({"id": p.stem, "t": t, "path": str(p), "text": text, "chars": len(text)})
        if n and n % 20 == 0:
            log(f"OCR {n}/{len(frames)} frames")

    # on-screen text: skip a frame whose text is ~the same as the previous kept one
    screen: list[dict] = []
    prev = ""
    for it in items:
        if it["chars"] < 25:
            continue
        if prev and difflib.SequenceMatcher(None, prev, it["text"]).ratio() > 0.92:
            continue
        screen.append({"id": it["id"], "t": it["t"], "text": it["text"]})
        prev = it["text"]

    # diagram / figure candidates: frames with little readable text, spread evenly over time
    cands = [it for it in items if it["chars"] < 80]
    if len(cands) > max_vision:
        step = len(cands) / max_vision
        cands = [cands[int(i * step)] for i in range(max_vision)]
    vision = [{"id": c["id"], "t": c["t"], "path": c["path"]} for c in cands]
    return screen, vision
