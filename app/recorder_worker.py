"""Isolated subprocess worker for a single background window or audio-only recording."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import cv2
import numpy as np
from windows_capture import WindowsCapture

from .recorder_audio import AppAudioRecorder, MicAudioRecorder
from .recorder_notify import notify_windows
from .recorder_windows import window_state

CREATE_NO_WINDOW = 0x08000000


def _scaled_dims(w: int, h: int, max_height: int) -> tuple[int, int]:
    """Return even (target_w, target_h), scaling down proportionally if max_height > 0."""
    if max_height > 0 and h > max_height:
        scale = max_height / float(h)
        w = int(round(w * scale))
        h = max_height
    return max(2, w - (w % 2)), max(2, h - (h % 2))


def _fit_frame(frame: np.ndarray, target_w: int, target_h: int) -> np.ndarray:
    """Resize/letterbox a BGRA frame to exact (target_h, target_w, 4) dimensions."""
    h, w = frame.shape[:2]
    if w == target_w and h == target_h:
        return frame
    scale = min(target_w / max(1, w), target_h / max(1, h))
    new_w = max(1, int(round(w * scale)))
    new_h = max(1, int(round(h * scale)))
    resized = cv2.resize(
        frame,
        (new_w, new_h),
        interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR,
    )
    canvas = np.zeros((target_h, target_w, 4), dtype=np.uint8)
    x0 = (target_w - new_w) // 2
    y0 = (target_h - new_h) // 2
    canvas[y0:y0 + new_h, x0:x0 + new_w] = resized
    return canvas


def _write_state(state_path: Path, payload: dict) -> None:
    tmp = state_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload), encoding="utf-8")
    os.replace(tmp, state_path)


def _mux(rec_dir: Path, out_media: Path, capture_mode: str = "video") -> None:
    video = rec_dir / "video.mkv"
    app_wav = rec_dir / "app_audio.wav"
    mic_wav = rec_dir / "mic_audio.wav"

    has_app = app_wav.exists() and app_wav.stat().st_size > 44
    has_mic = mic_wav.exists() and mic_wav.stat().st_size > 44

    if capture_mode == "audio":
        if not has_app and not has_mic:
            raise RuntimeError("No audio was captured. Check your audio source or microphone.")
        cmd = ["ffmpeg", "-y", "-loglevel", "error"]
        if has_app and has_mic:
            cmd += [
                "-i", str(app_wav),
                "-i", str(mic_wav),
                "-filter_complex", "[0:a][1:a]amix=inputs=2:duration=longest:normalize=0[a]",
                "-map", "[a]",
                "-c:a", "aac",
                "-b:a", "160k",
            ]
        else:
            wav = app_wav if has_app else mic_wav
            cmd += ["-i", str(wav), "-c:a", "aac", "-b:a", "160k"]
        cmd += ["-movflags", "+faststart", str(out_media)]
    else:
        if not video.exists():
            raise RuntimeError("Recorded video stream is missing.")
        cmd = ["ffmpeg", "-y", "-loglevel", "error", "-i", str(video)]
        if has_app and has_mic:
            cmd += [
                "-i", str(app_wav),
                "-i", str(mic_wav),
                "-filter_complex", "[1:a][2:a]amix=inputs=2:duration=longest:normalize=0[a]",
                "-map", "0:v",
                "-map", "[a]",
                "-c:v", "copy",
                "-c:a", "aac",
                "-b:a", "160k",
            ]
        elif has_app or has_mic:
            wav = app_wav if has_app else mic_wav
            cmd += ["-i", str(wav), "-c:v", "copy", "-c:a", "aac", "-b:a", "160k"]
        else:
            cmd += ["-c:v", "copy", "-an"]
        cmd += ["-movflags", "+faststart", str(out_media)]

    res = subprocess.run(cmd, capture_output=True, text=True, creationflags=CREATE_NO_WINDOW)
    if res.returncode != 0 or not out_media.exists():
        raise RuntimeError(f"FFmpeg mux failed: {res.stderr.strip()}")

    for tmp in (video, app_wav, mic_wav):
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def run_worker(rec_dir: Path) -> int:
    cfg = json.loads((rec_dir / "config.json").read_text(encoding="utf-8"))
    state_path = rec_dir / "state.json"
    stop_flag = rec_dir / "stop.flag"

    hwnd = int(cfg["hwnd"])
    pid = int(cfg.get("pid", 0))
    fps = max(10, min(60, int(cfg.get("fps", 24))))
    capture_mode = cfg.get("capture_mode", "video")
    if capture_mode not in ("video", "audio"):
        capture_mode = "video"
    audio_source = cfg.get("audio_source", "app")
    if audio_source not in ("app", "system", "none"):
        audio_source = "app"
    max_height = int(cfg.get("max_height", 0) or 0)
    max_duration_s = int(cfg.get("max_duration_s", 0) or 0)
    include_mic = bool(cfg.get("include_mic", False))
    capture_cursor = bool(cfg.get("capture_cursor", False))
    display_title = cfg.get("title") or cfg.get("window_title") or "Lecture window"

    latest_frame: np.ndarray | None = None
    frame_lock = threading.Lock()
    first_frame = threading.Event()
    stop_pacer = threading.Event()
    window_closed = False
    pacer_error = ""

    capture_ctrl = None
    app_audio = None
    mic_audio = None
    pacer_thread = None

    try:
        if capture_mode == "video":
            capture = WindowsCapture(
                cursor_capture=capture_cursor,
                draw_border=False,
                window_hwnd=hwnd,
            )

            @capture.event
            def on_frame_arrived(frame, _ctrl):
                nonlocal latest_frame
                buf = frame.frame_buffer.copy()
                with frame_lock:
                    latest_frame = buf
                first_frame.set()

            @capture.event
            def on_closed():
                nonlocal window_closed
                window_closed = True

            capture_ctrl = capture.start_free_threaded()
            if not first_frame.wait(timeout=5.0):
                err = "Could not capture frames from the selected window. Make sure it is not minimized."
                notify_windows("openotes — Recording error", err, level="error")
                _write_state(state_path, {"state": "error", "error": err})
                return 1

            def _run_pacer() -> None:
                nonlocal pacer_error
                with frame_lock:
                    first = latest_frame
                if first is None:
                    return
                h, w = first.shape[:2]
                target_w, target_h = _scaled_dims(w, h, max_height)
                video_path = rec_dir / "video.mkv"

                cmd = [
                    "ffmpeg",
                    "-y",
                    "-loglevel", "error",
                    "-f", "rawvideo",
                    "-pix_fmt", "bgra",
                    "-s", f"{target_w}x{target_h}",
                    "-r", str(fps),
                    "-i", "pipe:0",
                    "-c:v", "libx264",
                    "-preset", "veryfast",
                    "-crf", "23",
                    "-pix_fmt", "yuv420p",
                    str(video_path),
                ]
                proc = subprocess.Popen(
                    cmd,
                    stdin=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    creationflags=CREATE_NO_WINDOW,
                )
                interval = 1.0 / fps
                t0 = time.monotonic()
                idx = 0
                try:
                    while not stop_pacer.is_set():
                        with frame_lock:
                            frame = latest_frame
                        if frame is not None:
                            fitted = _fit_frame(frame, target_w, target_h)
                            if proc.stdin:
                                proc.stdin.write(fitted.tobytes())
                        idx += 1
                        next_t = t0 + idx * interval
                        delay = next_t - time.monotonic()
                        if delay > 0:
                            stop_pacer.wait(timeout=delay)
                except Exception as e:
                    pacer_error = f"Video encoder error: {e}"
                finally:
                    if proc.stdin:
                        try:
                            proc.stdin.close()
                        except Exception:
                            pass
                    try:
                        proc.wait(timeout=15)
                    except Exception:
                        proc.kill()

            pacer_thread = threading.Thread(target=_run_pacer, daemon=True)
            pacer_thread.start()

        start_time = time.monotonic()

        audio_mode = "none"
        if audio_source != "none":
            app_audio = AppAudioRecorder(pid, rec_dir / "app_audio.wav", audio_source=audio_source)
            audio_mode = app_audio.start()

        mic_active = False
        if include_mic:
            mic_audio = MicAudioRecorder(rec_dir / "mic_audio.wav")
            mic_active = mic_audio.start()

        if capture_mode == "audio" and audio_mode == "none" and not mic_active:
            err = "Could not capture audio in Audio-only mode. Enable an audio source or microphone."
            notify_windows("openotes — Recording error", err, level="error")
            _write_state(state_path, {"state": "error", "error": err})
            return 1

        _write_state(state_path, {
            "state": "recording",
            "audio_mode": audio_mode,
            "mic_active": mic_active,
            "window_closed": False,
        })

        last_closed_sent = False
        was_minimized = False
        last_min_toast = 0.0
        tick = 0
        auto_stopped = False

        while not stop_flag.exists():
            if max_duration_s > 0 and (time.monotonic() - start_time) >= max_duration_s:
                auto_stopped = True
                break
            if capture_mode == "video":
                if window_closed != last_closed_sent:
                    last_closed_sent = window_closed
                    _write_state(state_path, {
                        "state": "recording",
                        "audio_mode": audio_mode,
                        "mic_active": mic_active,
                        "window_closed": window_closed,
                    })
                    if window_closed:
                        notify_windows(
                            "openotes — Window closed",
                            f"'{display_title}' was closed during recording.",
                            level="warning",
                        )
                if tick % 5 == 0 and not window_closed:
                    ws = window_state(hwnd)
                    is_min = bool(ws.get("minimized"))
                    now = time.monotonic()
                    if is_min and not was_minimized and (now - last_min_toast) > 30.0:
                        last_min_toast = now
                        notify_windows(
                            "openotes — Recording paused (minimized)",
                            f"Restore '{display_title}' behind your other apps so frames keep recording.",
                            level="warning",
                        )
                    was_minimized = is_min
            tick += 1
            time.sleep(0.1)

        duration = round(time.monotonic() - start_time, 1)
        _write_state(state_path, {
            "state": "finalizing",
            "audio_mode": audio_mode,
            "mic_active": mic_active,
            "window_closed": window_closed,
        })

        stop_pacer.set()
        if capture_ctrl:
            try:
                capture_ctrl.stop()
            except Exception:
                pass
        if pacer_thread:
            pacer_thread.join(timeout=15.0)
        if app_audio:
            app_audio.stop()
        if mic_audio:
            mic_audio.stop()

        if pacer_error:
            raise RuntimeError(pacer_error)

        ext = "m4a" if capture_mode == "audio" else "mp4"
        out_media = rec_dir / f"recording.{ext}"
        _mux(rec_dir, out_media, capture_mode=capture_mode)

        meta = {
            "rec_id": cfg["rec_id"],
            "title": cfg["title"],
            "window_title": cfg["window_title"],
            "app_name": cfg["app_name"],
            "capture_mode": capture_mode,
            "audio_source": audio_source,
            "max_height": max_height,
            "fps": fps if capture_mode == "video" else 0,
            "duration_s": duration,
            "audio_mode": audio_mode,
            "mic_active": mic_active,
            "auto_stopped": auto_stopped,
            "created": time.time(),
            "job_id": "",
            "refs": {"files": [], "urls": []},
            "file_size": out_media.stat().st_size if out_media.exists() else 0,
        }
        (rec_dir / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
        _write_state(state_path, {"state": "done", "meta": meta, "auto_stopped": auto_stopped})
        if auto_stopped:
            notify_windows(
                "openotes — Auto-stop completed",
                f"Saved '{display_title}' after reaching the timer limit.",
                level="info",
            )
        return 0

    except Exception as e:
        stop_pacer.set()
        if capture_ctrl:
            try:
                capture_ctrl.stop()
            except Exception:
                pass
        if app_audio:
            app_audio.stop()
        if mic_audio:
            mic_audio.stop()
        notify_windows("openotes — Recording error", str(e), level="error")
        _write_state(state_path, {"state": "error", "error": str(e)})
        return 1


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit(2)
    raise SystemExit(run_worker(Path(sys.argv[1])))
