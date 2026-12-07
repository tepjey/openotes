"""Background window & audio-only lecture recorder manager."""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

from . import config
from .recorder_notify import notify_windows
from .recorder_windows import list_windows, window_state

CREATE_NO_WINDOW = 0x08000000


def _find_media(rec_dir: Path) -> Path | None:
    for name in ("recording.mp4", "recording.m4a"):
        p = rec_dir / name
        if p.exists():
            return p
    return None


def _read_refs(rec_dir: Path) -> dict:
    refs_file = rec_dir / "refs.json"
    if refs_file.exists():
        try:
            data = json.loads(refs_file.read_text(encoding="utf-8"))
            return {
                "files": list(data.get("files") or []),
                "urls": list(data.get("urls") or []),
            }
        except Exception:
            pass
    return {"files": [], "urls": []}


def _write_refs(rec_dir: Path, refs: dict) -> None:
    (rec_dir / "refs.json").write_text(json.dumps(refs, indent=2), encoding="utf-8")


class RecorderManager:
    """Manages a single active background lecture recording and saved recordings."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self.state: str = "idle"  # idle | recording | finalizing
        self._rec_id: str = ""
        self._rec_dir: Path | None = None
        self._hwnd: int = 0
        self._title: str = ""
        self._window_title: str = ""
        self._app_name: str = ""
        self._capture_mode: str = "video"
        self._fps: int = 24
        self._max_height: int = 0
        self._max_duration_s: int = 0
        self._auto_generate: bool = True
        self._auto_options: dict = {}
        self._start_time: float = 0.0
        self._error: str = ""
        self._warning: str = ""
        self._audio_mode: str = "none"
        self._mic_active: bool = False
        self._proc: subprocess.Popen | None = None
        self._pending_auto_job_rec_id: str = ""
        self._pending_auto_options: dict = {}

    def _read_worker_state(self) -> dict:
        if not self._rec_dir:
            return {}
        state_file = self._rec_dir / "state.json"
        if not state_file.exists():
            return {}
        try:
            return json.loads(state_file.read_text(encoding="utf-8"))
        except Exception:
            return {}

    def _reset_idle(self) -> None:
        self.state = "idle"
        self._rec_id = ""
        self._rec_dir = None
        self._hwnd = 0
        self._proc = None

    def _cleanup_worker_files(self, rec_dir: Path) -> None:
        for tmp_name in ("config.json", "state.json", "stop.flag"):
            tmp = rec_dir / tmp_name
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass

    def pop_pending_auto_job(self) -> tuple[str, dict]:
        with self._lock:
            rec_id = self._pending_auto_job_rec_id
            opts = self._pending_auto_options
            self._pending_auto_job_rec_id = ""
            self._pending_auto_options = {}
            return rec_id, opts

    def status(self) -> dict:
        with self._lock:
            elapsed = round(time.monotonic() - self._start_time, 1) if self.state == "recording" else 0.0
            warning = self._warning
            auto_stopped = False

            if self.state == "recording":
                wstate = self._read_worker_state()
                if wstate.get("audio_mode"):
                    self._audio_mode = wstate["audio_mode"]
                if "mic_active" in wstate:
                    self._mic_active = bool(wstate["mic_active"])

                if self._proc and self._proc.poll() is not None:
                    if wstate.get("state") == "done" and self._rec_dir and _find_media(self._rec_dir):
                        auto_stopped = True
                        self._cleanup_worker_files(self._rec_dir)
                        if self._auto_generate:
                            self._pending_auto_job_rec_id = self._rec_id
                            self._pending_auto_options = dict(self._auto_options)
                        self._reset_idle()
                        elapsed = 0.0
                    else:
                        err = wstate.get("error") or f"Recorder worker exited unexpectedly (code {self._proc.returncode})."
                        self._error = err
                        notify_windows("openotes — Recording error", err, level="error")
                        if self._rec_dir and not _find_media(self._rec_dir):
                            shutil.rmtree(self._rec_dir, ignore_errors=True)
                        self._reset_idle()
                        elapsed = 0.0
                elif self._capture_mode == "video" and self._hwnd:
                    ws = window_state(self._hwnd)
                    if not ws["exists"] or wstate.get("window_closed"):
                        warning = "Target window was closed."
                    elif ws["minimized"]:
                        warning = "Target window is minimized — restore it so frames continue updating."

            remaining_s = 0
            if self.state == "recording" and self._max_duration_s > 0:
                remaining_s = max(0, int(round(self._max_duration_s - elapsed)))

            refs_count = 0
            if self.state == "recording" and self._rec_dir:
                refs = _read_refs(self._rec_dir)
                refs_count = len(refs["files"]) + len(refs["urls"])

            return {
                "state": self.state,
                "rec_id": self._rec_id,
                "hwnd": self._hwnd,
                "title": self._title,
                "window_title": self._window_title,
                "app_name": self._app_name,
                "capture_mode": self._capture_mode,
                "fps": self._fps,
                "max_height": self._max_height,
                "max_duration_s": self._max_duration_s,
                "remaining_s": remaining_s,
                "refs_count": refs_count,
                "elapsed_s": elapsed,
                "audio_mode": self._audio_mode,
                "mic_active": self._mic_active,
                "auto_stopped": auto_stopped,
                "warning": warning,
                "error": self._error,
            }

    def start(
        self,
        hwnd: int,
        title: str = "",
        capture_mode: str = "video",
        audio_source: str = "app",
        fps: int = 24,
        max_height: int = 1080,
        max_duration_s: int = 0,
        include_mic: bool = False,
        capture_cursor: bool = False,
        auto_generate: bool = True,
        options: dict | None = None,
    ) -> dict:
        with self._lock:
            if self.state != "idle":
                raise RuntimeError("A recording is already in progress.")

            capture_mode = "audio" if capture_mode == "audio" else "video"
            if audio_source not in ("app", "system", "none"):
                audio_source = "app"
            fps = max(10, min(60, int(fps)))
            max_height = max(0, int(max_height or 0))
            max_duration_s = max(0, int(max_duration_s or 0))

            wins = {w["hwnd"]: w for w in list_windows()}
            win = wins.get(int(hwnd))
            if not win:
                ws = window_state(int(hwnd))
                if not ws["exists"]:
                    raise ValueError("Selected window no longer exists.")
                win = {
                    "hwnd": int(hwnd),
                    "pid": 0,
                    "title": ws["title"] or "Window",
                    "app_name": "App",
                    "minimized": ws["minimized"],
                }

            if capture_mode == "video" and win.get("minimized"):
                raise ValueError("Selected window is minimized. Restore it first (or switch to Audio only).")

            rec_id = f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
            rec_dir = config.RECORDINGS / rec_id
            rec_dir.mkdir(parents=True, exist_ok=True)

            self._rec_id = rec_id
            self._rec_dir = rec_dir
            self._hwnd = int(hwnd)
            self._window_title = win.get("title", "Lecture")
            self._app_name = win.get("app_name", "App")
            self._title = title.strip() or self._window_title
            self._capture_mode = capture_mode
            self._fps = fps
            self._max_height = max_height
            self._max_duration_s = max_duration_s
            self._auto_generate = bool(auto_generate)
            self._auto_options = dict(options or {})
            self._start_time = time.monotonic()
            self._error = ""
            self._warning = ""
            self._audio_mode = "none"
            self._mic_active = False

            worker_cfg = {
                "rec_id": rec_id,
                "hwnd": self._hwnd,
                "pid": int(win.get("pid", 0)),
                "title": self._title,
                "window_title": self._window_title,
                "app_name": self._app_name,
                "capture_mode": capture_mode,
                "audio_source": audio_source,
                "fps": fps,
                "max_height": max_height,
                "max_duration_s": max_duration_s,
                "include_mic": bool(include_mic),
                "capture_cursor": bool(capture_cursor),
            }
            (rec_dir / "config.json").write_text(json.dumps(worker_cfg), encoding="utf-8")

            proc = subprocess.Popen(
                [sys.executable, "-m", "app.recorder_worker", str(rec_dir)],
                cwd=str(config.ROOT),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
                creationflags=CREATE_NO_WINDOW,
            )
            self._proc = proc

            deadline = time.monotonic() + 8.0
            while time.monotonic() < deadline:
                wstate = self._read_worker_state()
                st = wstate.get("state")
                if st == "recording":
                    self._audio_mode = wstate.get("audio_mode", "none")
                    self._mic_active = bool(wstate.get("mic_active", False))
                    self.state = "recording"
                    return self.status()
                if st == "error":
                    err = wstate.get("error") or "Failed to start recording."
                    self._cleanup_failed_start(proc, rec_dir)
                    notify_windows("openotes — Recording error", err, level="error")
                    raise RuntimeError(err)
                if proc.poll() is not None:
                    stderr = (proc.stderr.read() if proc.stderr else "").strip()
                    err = wstate.get("error") or stderr or f"Recorder worker exited with code {proc.returncode}."
                    self._cleanup_failed_start(proc, rec_dir)
                    notify_windows("openotes — Recording error", err, level="error")
                    raise RuntimeError(err)
                time.sleep(0.1)

            self._cleanup_failed_start(proc, rec_dir)
            err = "Timed out waiting for recorder worker to start."
            notify_windows("openotes — Recording error", err, level="error")
            raise RuntimeError(err)

    def _cleanup_failed_start(self, proc: subprocess.Popen, rec_dir: Path) -> None:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except Exception:
                proc.kill()
        shutil.rmtree(rec_dir, ignore_errors=True)
        self._reset_idle()

    def stop(self) -> dict:
        with self._lock:
            if self.state != "recording":
                raise RuntimeError("No recording is currently active.")
            self.state = "finalizing"
            rec_dir = self._rec_dir
            proc = self._proc

        assert rec_dir is not None
        try:
            (rec_dir / "stop.flag").write_text("1", encoding="utf-8")
            if proc is not None:
                try:
                    proc.wait(timeout=600)
                except subprocess.TimeoutExpired:
                    proc.terminate()
                    proc.wait(timeout=5)

            wstate = self._read_worker_state()
            if wstate.get("state") == "error":
                raise RuntimeError(wstate.get("error") or "Recording failed while finalizing.")

            meta_file = rec_dir / "meta.json"
            media = _find_media(rec_dir)
            if not meta_file.exists() or not media:
                stderr = (proc.stderr.read() if proc and proc.stderr else "").strip()
                raise RuntimeError(stderr or "Recording finished without producing a media file.")

            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            meta["refs"] = _read_refs(rec_dir)
            meta_file.write_text(json.dumps(meta, indent=2), encoding="utf-8")
            self._cleanup_worker_files(rec_dir)
            return meta
        except Exception as e:
            notify_windows("openotes — Recording error", str(e), level="error")
            if rec_dir and not _find_media(rec_dir):
                shutil.rmtree(rec_dir, ignore_errors=True)
            raise
        finally:
            with self._lock:
                self._reset_idle()

    def list_recordings(self) -> list[dict]:
        items: list[dict] = []
        if not config.RECORDINGS.exists():
            return items
        for d in config.RECORDINGS.iterdir():
            if not d.is_dir():
                continue
            meta_file = d / "meta.json"
            media = _find_media(d)
            if not meta_file.exists() or not media:
                continue
            try:
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
                meta["file_size"] = media.stat().st_size
                meta["media_ext"] = media.suffix.lstrip(".")
                meta["refs"] = _read_refs(d)
                items.append(meta)
            except Exception:
                continue
        items.sort(key=lambda x: x.get("created", 0), reverse=True)
        return items

    def get_recording(self, rec_id: str) -> tuple[dict, Path]:
        rec_dir = config.RECORDINGS / rec_id
        meta_file = rec_dir / "meta.json"
        media = _find_media(rec_dir)
        if not meta_file.exists() or not media:
            raise FileNotFoundError("Recording not found.")
        meta = json.loads(meta_file.read_text(encoding="utf-8"))
        meta["refs"] = _read_refs(rec_dir)
        return meta, media

    def add_refs(self, rec_id: str, saved_files: list[dict], urls: list[str]) -> dict:
        rec_dir = config.RECORDINGS / rec_id
        if not rec_dir.is_dir():
            raise FileNotFoundError("Recording not found.")
        refs = _read_refs(rec_dir)
        existing_names = {f["name"] for f in refs["files"]}
        for f in saved_files:
            if f["name"] not in existing_names:
                refs["files"].append(f)
                existing_names.add(f["name"])
        for u in urls:
            if u and u not in refs["urls"]:
                refs["urls"].append(u)
        _write_refs(rec_dir, refs)
        meta_file = rec_dir / "meta.json"
        if meta_file.exists():
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            meta["refs"] = refs
            meta_file.write_text(json.dumps(meta, indent=2), encoding="utf-8")
        return refs

    def remove_ref(self, rec_id: str, name: str) -> dict:
        rec_dir = config.RECORDINGS / rec_id
        if not rec_dir.is_dir():
            raise FileNotFoundError("Recording not found.")
        refs = _read_refs(rec_dir)
        refs["files"] = [f for f in refs["files"] if f["name"] != name]
        ref_path = (rec_dir / "refs" / Path(name).name).resolve()
        if str(ref_path).startswith(str((rec_dir / "refs").resolve())) and ref_path.is_file():
            ref_path.unlink()
        _write_refs(rec_dir, refs)
        return refs

    def set_job_id(self, rec_id: str, job_id: str) -> None:
        meta_file = config.RECORDINGS / rec_id / "meta.json"
        if meta_file.exists():
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            meta["job_id"] = job_id
            meta_file.write_text(json.dumps(meta, indent=2), encoding="utf-8")

    def clear_job_id(self, job_id: str) -> None:
        if not job_id or not config.RECORDINGS.exists():
            return
        for d in config.RECORDINGS.iterdir():
            if not d.is_dir():
                continue
            meta_file = d / "meta.json"
            if not meta_file.exists():
                continue
            try:
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
                if meta.get("job_id") == job_id:
                    meta["job_id"] = ""
                    meta_file.write_text(json.dumps(meta, indent=2), encoding="utf-8")
            except Exception:
                continue


_manager = RecorderManager()


def get_recorder() -> RecorderManager:
    return _manager
