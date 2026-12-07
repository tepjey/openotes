"""Video link (YouTube, Shorts, Instagram, TikTok) & local media ingestion."""
from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path
from typing import Callable

import yt_dlp

from . import config

CREATE_NO_WINDOW = 0x08000000


def run(cmd: list[str], **kw) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                          creationflags=CREATE_NO_WINDOW, **kw)


def is_url(s: str) -> bool:
    return bool(re.match(r"^https?://", s.strip(), re.I))


def fmt_time(sec: float) -> str:
    sec = int(max(0, sec))
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


def probe_duration(path: Path) -> float:
    r = run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)])
    try:
        return float(r.stdout.strip())
    except ValueError:
        return 0.0


def has_video_stream(path: Path) -> bool:
    r = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_type",
             "-of", "csv=p=0", str(path)])
    return "video" in r.stdout


# ---------------------------------------------------------------- YouTube
def _ydl_opts(extra: dict | None = None) -> dict:
    o: dict = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "retries": 5,
        "remote_components": {"ejs:github"},
    }
    browser = (config.load_settings().get("yt_cookies_browser") or "none").lower()
    cookies_txt = config.DATA / "cookies.txt"
    if browser == "file" and cookies_txt.is_file():
        o["cookiefile"] = str(cookies_txt)
    elif browser in ("edge", "chrome", "brave", "firefox"):
        o["cookiesfrombrowser"] = (browser,)
    if extra:
        o.update(extra)
    return o


def fetch_info(url: str) -> dict:
    with yt_dlp.YoutubeDL(_ydl_opts({"skip_download": True})) as y:
        i = y.extract_info(url, download=False)
    return {"id": i.get("id"), "title": i.get("title") or i.get("id"), "duration": i.get("duration") or 0,
            "channel": i.get("channel") or i.get("uploader") or "", "url": url}


def fetch_captions(url: str, outdir: Path, lang: str = "en") -> list[dict]:
    """Return [{'start': s, 'text': t}] from YouTube captions (manual preferred), or []."""
    outdir.mkdir(parents=True, exist_ok=True)
    opts = _ydl_opts({"skip_download": True, "writesubtitles": True, "writeautomaticsub": True,
                      "subtitleslangs": [lang, f"{lang}-orig"], "subtitlesformat": "json3",
                      "outtmpl": str(outdir / "cap.%(ext)s")})
    try:
        with yt_dlp.YoutubeDL(opts) as y:
            y.extract_info(url, download=True)
    except Exception:
        return []
    files = sorted(outdir.glob("cap.*.json3"), key=lambda p: ("orig" in p.name, len(p.name)))
    for f in files:
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        out = []
        for ev in data.get("events", []):
            text = "".join(s.get("utf8", "") for s in ev.get("segs", []) or []).replace("\n", " ").strip()
            if text:
                out.append({"start": ev.get("tStartMs", 0) / 1000.0, "text": text})
        if out:
            return out
    return []


def download_media(url: str, outdir: Path, want_video: bool,
                   progress: Callable[[str], None] | None = None) -> Path:
    outdir.mkdir(parents=True, exist_ok=True)
    for old in outdir.glob("media.*"):
        old.unlink()
    last = {"pct": -10}

    def hook(d):
        if progress and d.get("status") == "downloading":
            tot = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            if tot:
                pct = int(d.get("downloaded_bytes", 0) * 100 / tot)
                if pct >= last["pct"] + 10:
                    last["pct"] = pct
                    progress(f"Downloading… {pct}%")

    fmt = "bv*[height<=720]+ba/bv*[width<=720]+ba/b[height<=720]/b[width<=720]/b" if want_video else "ba/b"
    opts = _ydl_opts({"format": fmt, "outtmpl": str(outdir / "media.%(ext)s"),
                      "merge_output_format": "mp4", "progress_hooks": [hook]})
    with yt_dlp.YoutubeDL(opts) as y:
        y.download([url])
    files = sorted(outdir.glob("media.*"))
    if not files:
        raise RuntimeError("yt-dlp produced no media file")
    return files[0]


def to_wav16k(src: Path, dst: Path) -> Path:
    r = run(["ffmpeg", "-y", "-i", str(src), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(dst)])
    if r.returncode != 0 or not dst.exists():
        raise RuntimeError("ffmpeg audio extraction failed: " + r.stderr[-400:])
    return dst
