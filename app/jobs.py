"""Background job manager: one worker thread, progress log, persisted job metadata."""
from __future__ import annotations

import json
import queue
import threading
import time
import traceback
import uuid
from pathlib import Path

from . import config, pipeline


class Job:
    def __init__(self, jid: str, req: dict):
        self.id = jid
        self.dir = config.JOBS / jid
        self.req = req
        self.status = "queued"          # queued | running | done | error | cancelled
        self.stage = ""
        self.pct = 0.0
        self.logs: list[str] = []
        self.result: dict = {}
        self.error = ""
        self.cancel = False
        self.created = time.time()

    def to_dict(self, with_logs: bool = False, since: int = 0) -> dict:
        d = {"id": self.id, "title": self.result.get("title") or self.req.get("title") or "Untitled",
             "status": self.status, "stage": self.stage, "pct": round(self.pct, 1), "error": self.error,
             "outputs": self.result.get("outputs", []), "created": self.created,
             "recommendation": self.result.get("recommendation", {}), "mode": self.result.get("mode", ""),
             "timestamps": self.result.get("timestamps", True), "media": self.result.get("media", []),
             "n_logs": len(self.logs)}
        if with_logs:
            d["logs"] = self.logs[since:]
        return d

    def save(self) -> None:
        meta = {**self.to_dict(), "req": self.req, "logs": self.logs}
        (self.dir / "job.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")


class Ctl:
    def __init__(self, job: Job):
        self.job = job

    def log(self, msg: str) -> None:
        self.job.logs.append(f"{time.strftime('%H:%M:%S')}  {msg}")

    def stage(self, name: str, pct: float) -> None:
        self.job.stage, self.job.pct = name, pct
        self.log(f"▶ {name}")

    def check(self) -> None:
        if self.job.cancel:
            raise pipeline.Cancelled()


class Manager:
    def __init__(self):
        self.jobs: dict[str, Job] = {}
        self.q: queue.Queue = queue.Queue()
        self._load_history()
        threading.Thread(target=self._worker, daemon=True).start()

    def _load_history(self) -> None:
        for f in sorted(config.JOBS.glob("*/job.json")):
            try:
                m = json.loads(f.read_text(encoding="utf-8"))
                j = Job(m["id"], m.get("req", {}))
                j.status = m["status"] if m["status"] in ("done", "error", "cancelled", "awaiting") else "error"
                if m["status"] in ("queued", "running"):
                    j.error = "Interrupted (the app was closed while this was running)."
                if j.status == "awaiting" and not (j.dir / "context.json").exists():
                    j.status, j.error = "error", "Interrupted before the format was approved."
                j.stage, j.pct, j.error = m.get("stage", ""), m.get("pct", 0), j.error or m.get("error", "")
                j.result = {k: v for k, v in {k: m.get(k) for k in
                                              ("title", "outputs", "recommendation", "mode", "timestamps", "media")}.items()
                            if v is not None}
                j.logs, j.created = m.get("logs", []), m.get("created", 0)
                self.jobs[j.id] = j
            except Exception:
                continue

    @staticmethod
    def new_id() -> str:
        return time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:4]

    def create(self, req: dict, jid: str | None = None) -> Job:
        jid = jid or self.new_id()
        job = Job(jid, req)
        job.dir.mkdir(parents=True, exist_ok=True)
        self.jobs[jid] = job
        job.save()
        self.q.put(("run", job, config.load_settings() | req.get("options", {})))
        return job

    def regenerate(self, jid: str, options: dict, title: str | None) -> Job:
        job = self.jobs[jid]
        if job.status in ("queued", "running"):
            raise RuntimeError("Job is still running.")
        if not (job.dir / "context.json").exists():
            raise RuntimeError("No cached extraction for this job; run it again.")
        job.status, job.error, job.cancel = "queued", "", False
        job.logs.append("— Regenerating notes —")
        self.q.put(("regen", job, config.load_settings() | options, title))
        return job

    def approve(self, jid: str, options: dict) -> Job:
        job = self.jobs[jid]
        if job.status != "awaiting":
            raise RuntimeError("This job is not waiting for a format.")
        if not (job.dir / "context.json").exists():
            raise RuntimeError("No cached extraction for this job; run it again.")
        job.status, job.error, job.cancel = "queued", "", False
        job.logs.append("— Format approved —")
        self.q.put(("write", job, config.load_settings() | job.req.get("options", {}) | options))
        return job

    def _worker(self) -> None:
        while True:
            kind, job, st, *rest = self.q.get()
            ctl = Ctl(job)
            job.status = "running"
            try:
                if kind == "run":
                    job.result = pipeline.run_job(job.dir, job.req, st, ctl)
                    if job.result.get("awaiting"):
                        job.status = "awaiting"
                        job.save()
                        continue
                elif kind == "write":
                    job.result = pipeline.write_notes(job.dir, st, ctl)
                else:
                    job.result = pipeline.regenerate(job.dir, st, ctl, rest[0] if rest else None)
                job.status = "done"
            except pipeline.Cancelled:
                job.status, job.error = "cancelled", "Cancelled."
            except Exception as e:                       # noqa: BLE001
                ctl.log("ERROR: " + traceback.format_exc(limit=3).splitlines()[-1])
                if kind == "regen" and (job.dir / "notes.md").exists() and job.result.get("outputs"):
                    # keep the earlier notes usable; just report why the new attempt failed
                    job.status, job.error = "done", ""
                    ctl.log(f"Regeneration failed ({type(e).__name__}: {e}). The previous notes are unchanged.")
                else:
                    job.status, job.error = "error", f"{type(e).__name__}: {e}"
            finally:
                job.save()


manager: Manager | None = None


def get_manager() -> Manager:
    global manager
    if manager is None:
        manager = Manager()
    return manager
