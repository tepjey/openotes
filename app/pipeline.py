"""The end-to-end pipeline: ingest → transcribe → read visuals → describe → write notes → export."""
from __future__ import annotations

import json
import re
import shutil
from pathlib import Path

from PIL import Image

from . import asr, export, llm, media, prompts, slides, visual

VIDEO_EXT = {".mp4", ".mkv", ".webm", ".mov", ".avi", ".m4v"}
AUDIO_EXT = {".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus"}
SLIDE_EXT = {".pptx", ".pdf"}
CHUNK_CHARS = 140_000          # above this, notes are written per part and then merged
VISION_BATCH = 4


class Cancelled(Exception):
    pass


def kind_of(name: str) -> str:
    e = Path(name).suffix.lower()
    if e in VIDEO_EXT:
        return "video"
    if e in AUDIO_EXT:
        return "audio"
    if e in SLIDE_EXT:
        return "slides"
    return "other"


# ---------------------------------------------------------------- extraction
def _process_media(k: int, item: dict, jd: Path, st: dict, ctl) -> dict:
    vdir = jd / f"video{k}"
    vdir.mkdir(exist_ok=True)
    url = item.get("url")
    if url:
        info = media.fetch_info(url)
        name, duration = info["title"], info["duration"]
        ctl.log(f"Video {k + 1}: {name} ({media.fmt_time(duration)})")
    else:
        path = Path(item["path"])
        name, duration = item.get("name", path.name), media.probe_duration(path)
        ctl.log(f"File {k + 1}: {name} ({media.fmt_time(duration)})")

    blocks, source = None, ""
    mode = st["transcript_mode"]
    transcribe_only = st.get("output_mode") == "transcribe_only"
    want_diarize = transcribe_only and bool(st.get("diarize", True))
    if url and (mode == "captions" or (mode == "auto" and not want_diarize)):
        ctl.log("Fetching video captions…")
        caps = media.fetch_captions(url, vdir / "cap")
        if caps:
            blocks, source = asr.group_captions(caps), "Video captions"
        else:
            ctl.log("No captions available; using Parakeet speech-to-text instead.")
    ctl.check()

    analyse = False if transcribe_only else bool(st.get("analyze_visuals", True))
    med = None
    if blocks is None or analyse:
        if url:
            ctl.log("Downloading " + ("video (≤720p)…" if analyse else "audio…"))
            med = media.download_media(url, vdir, want_video=analyse, progress=ctl.log)
        else:
            med = Path(item["path"])
    ctl.check()

    has_video = med is not None and media.has_video_stream(med)
    can_visual = analyse and has_video

    if blocks is None:
        asr_key = st.get("asr_model") or "parakeet-v3"
        label = asr.model_label(asr_key)
        ctl.log(f"Transcribing with {label}…")
        wav = vdir / "audio.wav"
        try:
            media.to_wav16k(med, wav)
            segs = asr.transcribe(wav, ctl.log, model_key=asr_key, asr_language=st.get("asr_language", "auto"))
            if segs and want_diarize:
                ctl.log("Detecting speakers…")
                try:
                    sp_segs = asr.diarize(wav, ctl.log)
                    if sp_segs:
                        segs = asr.assign_speakers(segs, sp_segs)
                        n_spk = len({s.get("speaker") for s in segs if s.get("speaker")})
                        ctl.log(f"Detected {n_spk} speaker(s)")
                except Exception as exc:       # noqa: BLE001
                    ctl.log(f"Speaker detection skipped ({exc})")
            blocks = asr.group_segments(segs)
            source = f"{label} ({asr.provider_name().replace('ExecutionProvider', '')})"
        except RuntimeError as exc:
            if not can_visual:
                raise
            ctl.log(f"Audio unavailable ({exc}); falling back to frame OCR and visuals.")
            blocks, source = [], "On-screen OCR / visuals only"
        finally:
            wav.unlink(missing_ok=True)
        if not blocks:
            if not can_visual:
                raise RuntimeError(f"No speech detected in {name}")
            if source != "On-screen OCR / visuals only":
                ctl.log("No speech detected; falling back to frame OCR and visuals.")
                source = "On-screen OCR / visuals only"
        else:
            ctl.log(f"Transcript: {sum(len(b['text'].split()) for b in blocks)} words")
    ctl.check()

    screen, cands = [], []
    if can_visual:
        if not duration and med is not None:
            duration = media.probe_duration(med)
        interval = float(st["frame_interval_s"])
        if not blocks or (duration and duration <= 30):
            interval = min(interval, 0.5)
        ctl.log("Extracting frames…")
        frames = visual.extract_frames(med, vdir / "frames", interval, ctl.log)
        ctl.log(f"{len(frames)} distinct frames; reading on-screen text (OCR on GPU)…")
        screen, cands = visual.analyse_frames(frames, ctl.log, int(st["max_vision_images"]))
        ctl.log(f"On-screen text in {len(screen)} frames; {len(cands)} frames queued as possible diagrams")
    if not blocks and not screen and not cands:
        raise RuntimeError(f"No speech or on-screen text/visuals detected in {name}")
    visuals = [{"uid": f"v{k}_{c['id']}", "t": c["t"], "path": c["path"], "desc": ""} for c in cands]
    if med is not None and url:
        try:                                   # keep disk usage small; frames/figures remain
            Path(med).unlink()
        except OSError:
            pass
    return {"kind": "video", "name": name, "url": url or "", "duration": duration, "transcript_source": source,
            "blocks": blocks, "screen_text": screen, "visuals": visuals,
            # a downloaded YouTube file is deleted above; a local upload stays, so timestamps can seek in it
            "path": "" if url else str(item["path"])}


def _process_deck(k: int, item: dict, jd: Path, st: dict, ctl) -> dict:
    ctl.log(f"Reading slides: {item['name']}")
    d = slides.process_slides(Path(item["path"]), jd / f"deck{k}", ctl.log, int(st["max_vision_images"]) * 2)
    for s in d["slides"]:
        s["uid"] = f"d{k}_s_{s['n']:03d}"
    vis_ids = {v["slide"] for v in d["vision"]}
    d["visuals"] = [{"uid": f"d{k}_{v['id']}", "path": v["path"], "slide": v["slide"], "desc": ""}
                    for v in d["vision"]]
    d["vision"] = []
    d["_vis_ids"] = sorted(vis_ids)
    return d


# ---------------------------------------------------------------- vision
def _shrink_copy(src: Path, dst: Path, max_w: int = 1280) -> None:
    im = Image.open(src).convert("RGB")
    if im.width > max_w:
        im = im.resize((max_w, int(im.height * max_w / im.width)))
    dst.parent.mkdir(parents=True, exist_ok=True)
    im.save(dst, quality=85)


def _describe_visuals(ctx: dict, jd: Path, st: dict, ctl) -> None:
    refs = []
    for s in ctx["sources"]:
        refs += s["visuals"]
    for d in ctx["decks"]:
        refs += d["visuals"]
    if not refs or st["vision_backend"] == "off":
        return
    fdir = jd / "figures"
    for r in refs:
        dst = fdir / f"{r['uid']}.jpg"
        _shrink_copy(Path(r["path"]), dst)
        r["fig"] = str(dst)
    ctl.log(f"Describing {len(refs)} figures with the cloud model…")
    for i in range(0, len(refs), VISION_BATCH):
        ctl.check()
        batch = refs[i:i + VISION_BATCH]
        listing = "\n".join(f"{n + 1}. {r['uid']}" for n, r in enumerate(batch))
        prompt = prompts.VISION_PROMPT.format(listing=listing) + \
            "\n(The images are attached in the same order as the list.)"
        try:
            out = llm.complete(st, prompts.VISION_SYSTEM, prompt, [Path(r["fig"]) for r in batch], jd, "vision")
        except Exception as e:                       # noqa: BLE001
            ctl.log(f"  vision batch failed, continuing without it: {str(e)[:200]}")
            continue
        found = {}
        batch_uids = [r["uid"] for r in batch]
        for line in out.splitlines():
            s = line.strip()
            m = re.match(r"^(?:\d+[\.\)]\s*|[-*]\s*)?[*_`\[\s]*([A-Za-z0-9_]+)[*_`\]\s]*[:\-–—]\s*(.+)$", s)
            if m and m.group(1) in batch_uids:
                found[m.group(1)] = m.group(2).strip()
            else:
                for uid in batch_uids:
                    um = re.search(rf"\b{re.escape(uid)}\b\s*[*_`\]\s]*[:\-–—]\s*(.+)$", s)
                    if um:
                        found[uid] = um.group(1).strip()
                        break
        if len(batch) == 1 and batch[0]["uid"] not in found:
            # lenient parse for models that ignore the one-line format: drop "ID: x" echo lines and labels
            body = " ".join(l.strip() for l in out.splitlines()
                            if l.strip() and not re.match(r"^\W*ID\s*:\s*\S+\s*$", l.strip(), re.I))
            found[batch[0]["uid"]] = re.sub(r"^\W*(description|answer)\s*:\s*", "", body, flags=re.I).strip()
        for r in batch:
            desc = found.get(r["uid"], "")
            r["desc"] = "" if desc.upper().startswith("SKIP") else desc
        ctl.log(f"  figures {min(i + VISION_BATCH, len(refs))}/{len(refs)}")
    # attach descriptions to slides
    for d in ctx["decks"]:
        by_slide = {v["slide"]: v for v in d["visuals"] if v.get("desc")}
        for s in d["slides"]:
            v = by_slide.get(s["n"])
            if v:
                s["desc"] = v["desc"]


# ---------------------------------------------------------------- notes
def _split_text(text: str, limit: int) -> list[str]:
    if len(text) <= limit:
        return [text]
    out, cur, size = [], [], 0
    for line in text.splitlines():
        if size + len(line) > limit and cur:
            out.append("\n".join(cur))
            cur, size = [], 0
        cur.append(line)
        size += len(line) + 1
    if cur:
        out.append("\n".join(cur))
    return out


def _clean_md(md: str) -> str:
    md = md.strip()
    m = re.match(r"^```(?:markdown|md)?\s*\n(.*)\n```$", md, re.S)
    return (m.group(1) if m else md).strip()


def _write_notes(ctx: dict, jd: Path, st: dict, ctl, mode: str, timestamps: bool, style: str = "outline") -> str:
    title = ctx["title"]
    st = {**st, "timestamps": timestamps}
    src_lines = []
    for s in ctx["sources"]:
        src_lines.append(f"- Video: {s['name']}" + (f" — {s['url']}" if s["url"] else ""))
    for d in ctx["decks"]:
        src_lines.append(f"- Slides: {d['name']}")
    parts = ["SOURCES (list these in the Sources section):\n" + "\n".join(src_lines)]
    parts += [prompts.format_source(k, s) for k, s in enumerate(ctx["sources"])]
    parts += [prompts.format_deck(k, d) for k, d in enumerate(ctx["decks"])]

    figures = [v for s in ctx["sources"] for v in s["visuals"] if v.get("desc")] + \
              [v for d in ctx["decks"] for v in d["visuals"] if v.get("desc")]
    total = sum(len(p) for p in parts)
    ctl.log(f"Writing notes ({total // 1000}k characters of source material)…")

    if total <= CHUNK_CHARS:
        sys_p, user_p = prompts.build_notes_prompt(title, parts, figures, st, mode=mode, style=style)
        return _clean_md(llm.complete(st, sys_p, user_p, None, jd, "text"))

    pieces = []
    for p in parts[1:]:
        pieces += _split_text(p, CHUNK_CHARS)
    ctl.log(f"Long material: writing {len(pieces)} partial note sets, then merging.")
    partials = []
    for i, piece in enumerate(pieces, 1):
        ctl.check()
        ctl.log(f"  part {i}/{len(pieces)}")
        sys_p, user_p = prompts.build_notes_prompt(title, [piece], figures, st, partial_of=f"part {i} of {len(pieces)}",
                                                   mode=mode, style=style)
        partials.append(_clean_md(llm.complete(st, sys_p, user_p, None, jd, "text")))
    ctl.log("Merging parts…")
    merge = prompts.MERGE_PROMPT.format(
        detail=prompts.DETAIL[st["detail"]], quiz=prompts.QUIZ if st.get("add_quiz") else "",
        sources="\n".join(src_lines), title=title,
        partials="\n\n-----\n\n".join(f"PART {i}\n{p}" for i, p in enumerate(partials, 1)))
    return _clean_md(llm.complete(st, prompts.system_prompt(mode, timestamps, st.get("language", "English"), style=style),
                                  merge, None, jd, "text"))


def _resolve_figures(md: str, jd: Path) -> str:
    def repl(m):
        uid = m.group(2)
        f = jd / "figures" / f"{uid}.jpg"
        return f"![{m.group(1)}](figures/{uid}.jpg)" if f.exists() else ""
    return re.sub(r"!\[([^\]]*)\]\(img:([A-Za-z0-9_]+)\)", repl, md)


def _export(md: str, jd: Path, st: dict, title: str, ctl, txt: str | None = None) -> list[str]:
    outs = []
    for stale in ("notes.pdf", "notes.docx", "notes.txt"):   # never leave files from an older version behind
        (jd / stale).unlink(missing_ok=True)
    (jd / "notes.md").write_text(md, encoding="utf-8")
    outs.append("md")
    for fmt in st["formats"]:
        try:
            if fmt == "txt":
                (jd / "notes.txt").write_text(txt if txt is not None else md, encoding="utf-8")
                outs.append("txt")
            elif fmt == "pdf":
                ctl.log("Exporting PDF…")
                export.to_pdf(md, jd, jd / "notes.pdf", title)
                outs.append("pdf")
            elif fmt == "docx":
                ctl.log("Exporting Word…")
                export.to_docx(md, jd, jd / "notes.docx")
                outs.append("docx")
        except Exception as e:                       # noqa: BLE001
            ctl.log(f"  {fmt} export failed: {e}")
    return outs


def _format_transcript(ctx: dict, timestamps: bool) -> tuple[str, str]:
    """Format verbatim speaker-labeled transcript as Markdown and plain text."""
    md_lines = [f"# {ctx['title']}", ""]
    txt_lines = [ctx["title"], "=" * len(ctx["title"]), ""]
    multi = len(ctx.get("sources", [])) > 1
    for s in ctx.get("sources", []):
        dur = media.fmt_time(s.get("duration", 0))
        src = s.get("transcript_source", "Speech-to-text")
        if multi:
            md_lines.extend([f"## {s['name']}", ""])
            txt_lines.extend([s["name"], "-" * len(s["name"])])
        meta = f"Source: {s['name']} ({dur}) · {src}"
        md_lines.extend([f"*{meta}*", ""])
        txt_lines.extend([meta, ""])
        for b in s.get("blocks", []):
            ts = f"[{media.fmt_time(b['start'])}]" if timestamps else ""
            spk = b.get("speaker") or ""
            prefix_md = " ".join(p for p in (ts, f"**{spk}:**" if spk else "") if p)
            prefix_txt = " ".join(p for p in (ts, f"{spk}:" if spk else "") if p)
            md_lines.append(f"{prefix_md} {b['text']}".strip() if prefix_md else b["text"])
            md_lines.append("")
            txt_lines.append(f"{prefix_txt} {b['text']}".strip() if prefix_txt else b["text"])
        txt_lines.append("")
    return "\n".join(md_lines).rstrip() + "\n", "\n".join(txt_lines).rstrip() + "\n"


# ---------------------------------------------------------------- format choice
def _excerpt(blocks: list[dict], screen_text: list[dict] | None = None, limit: int = 14000) -> str:
    if blocks:
        text = "\n".join(f"[{media.fmt_time(b['start'])}] {b['text']}" for b in blocks)
    else:
        text = "\n".join(f"[{media.fmt_time(it['t'])}] {it['text']}" for it in (screen_text or []))
    return text if len(text) <= limit else text[:limit * 2 // 3] + "\n…\n" + text[-limit // 3:]


def _recommend(ctx: dict, jd: Path, st: dict, ctl) -> dict:
    """Ask the model which output format fits this recording."""
    lines = [f"Title: {ctx['title']}"]
    for k, s in enumerate(ctx["sources"]):
        lines.append(f"=== RECORDING {k + 1}: {s['name']} ({media.fmt_time(s.get('duration', 0))}) ===\n"
                     + _excerpt(s["blocks"], s.get("screen_text")))
    for d in ctx["decks"]:
        heads = [s["text"].strip().splitlines()[0][:100] for s in d["slides"] if s["text"].strip()]
        lines.append(f"=== SLIDE DECK: {d['name']} ===\n" + "\n".join(heads[:40]))
    prompt = prompts.RECOMMEND_PROMPT.format(context="\n\n".join(lines))
    try:
        rec = prompts.parse_recommendation(llm.complete(st, prompts.RECOMMEND_SYSTEM, prompt, None, jd, "text"))
    except Exception as e:                          # noqa: BLE001
        ctl.log(f"  could not analyse the format ({str(e)[:140]}); suggesting Lecture notes / Outline")
        rec = {"mode": "lecture_notes", "style": "outline", "reason": ""}
    style_lbl = prompts.STYLES.get(rec.get("style", "outline"), ("Outline",))[0]
    ctl.log(f"Suggested format: {prompts.MODES[rec['mode']][0]} (style: {style_lbl})"
            + (f" — {rec['reason']}" if rec["reason"] else ""))
    return rec


def _media_info(ctx: dict) -> list[dict]:
    return [{"k": k, "name": s["name"], "url": s.get("url", ""),
             "local": bool(s.get("path") and Path(s["path"]).is_file())}
            for k, s in enumerate(ctx.get("sources", []))]


def _resolve_output(ctx: dict, st: dict) -> tuple[str, str, bool]:
    """Format and style chosen now (auto / regenerate) win; otherwise the ones saved with this job."""
    saved = ctx.get("output") or {}
    mode = st.get("output_mode")
    valid_modes = set(prompts.MODES) | {"transcribe_only"}
    mode = mode if mode in valid_modes else saved.get("mode", "lecture_notes")
    style = st.get("note_style")
    style = style if style in prompts.STYLES else saved.get("style", "outline")
    timestamps = st.get("timestamps")
    timestamps = timestamps if isinstance(timestamps, bool) else saved.get("timestamps", True)
    return mode, style, timestamps


# ---------------------------------------------------------------- entry points
def _log_usage(ctl, usage: dict) -> None:
    if not usage or not usage.get("calls"):
        return
    tot = usage.get("total_tokens", 0)
    cost = usage.get("cost_usd", 0.0)
    if usage.get("provider") == "openrouter":
        cost_str = f"${cost:.4f}" if cost < 0.1 else f"${cost:.2f}"
        ctl.log(f"Usage: {tot:,} tokens · {cost_str} ({usage['calls']} calls)")
    else:
        ctl.log(f"Usage: {tot:,} tokens · Local AI ({usage['calls']} calls)")


def run_job(jd: Path, req: dict, st: dict, ctl) -> dict:
    with llm.track_usage() as usage:
        ctl.stage("Reading sources", 5)
        ctx = {"title": req.get("title") or "", "sources": [], "decks": []}
        items = [{"url": u} for u in req.get("urls", [])] + \
                [dict(f) for f in req.get("files", []) if f["kind"] in ("video", "audio")]
        decks = [f for f in req.get("files", []) if f["kind"] == "slides"]
        if not items and not decks:
            raise RuntimeError("Nothing to process: add a video link, a media file, or slides.")

        n_work = len(items) + len(decks)
        done = 0
        for k, it in enumerate(items):
            ctl.stage(f"Video {k + 1}/{len(items)}", 5 + 60 * done / n_work)
            ctx["sources"].append(_process_media(k, it, jd, st, ctl))
            done += 1
            ctl.check()
        for k, d in enumerate(decks):
            ctl.stage(f"Slides {k + 1}/{len(decks)}", 5 + 60 * done / n_work)
            ctx["decks"].append(_process_deck(k, d, jd, st, ctl))
            done += 1
            ctl.check()

        if not ctx["title"]:
            ctx["title"] = (ctx["sources"][0]["name"] if ctx["sources"] else
                            Path(decks[0]["name"]).stem) + (" (+more)" if n_work > 1 else "")

        if st.get("output_mode") == "transcribe_only":
            ctx["recommendation"] = {
                "mode": "transcribe_only",
                "style": "outline",
                "reason": "Verbatim transcript with automatic speaker detection",
            }
            (jd / "context.json").write_text(json.dumps(ctx, ensure_ascii=False, indent=1), encoding="utf-8")
            ctl.log("Format chosen: Transcribe only")
            res = _notes_and_export(jd, ctx, st, ctl)
            res["usage"] = usage
            return res

        ctl.stage("Describing figures", 68)
        _describe_visuals(ctx, jd, st, ctl)
        ctl.stage("Choosing the format", 72)
        rec = ctx["recommendation"] = _recommend(ctx, jd, st, ctl)
        (jd / "context.json").write_text(json.dumps(ctx, ensure_ascii=False, indent=1), encoding="utf-8")

        mode = st.get("output_mode")
        if mode not in prompts.MODES:                  # "auto": use the AI-chosen format directly without pausing
            ctl.log(f"Format chosen: {prompts.MODES[rec['mode']][0]}")
            st = {**st, "output_mode": rec["mode"]}
        elif rec["mode"] != mode:
            ctl.log(f"Format chosen: {prompts.MODES[mode][0]}")
            ctl.log(f"Note: the AI would have chosen {prompts.MODES[rec['mode']][0]}"
                    + (f" ({rec['reason']})" if rec["reason"] else "") + ".")
        else:
            ctl.log(f"Format chosen: {prompts.MODES[mode][0]}")

        style = st.get("note_style")
        if style not in prompts.STYLES:
            picked_style = rec.get("style", "outline")
            ctl.log(f"Style chosen: {prompts.STYLES.get(picked_style, ('Outline',))[0]}")
            st = {**st, "note_style": picked_style}
        else:
            ctl.log(f"Style chosen: {prompts.STYLES[style][0]}")
        res = _notes_and_export(jd, ctx, st, ctl)
    res["usage"] = usage
    _log_usage(ctl, usage)
    return res


def write_notes(jd: Path, st: dict, ctl) -> dict:
    """Approved format for an extracted job: write the document from the cached context."""
    with llm.track_usage() as usage:
        ctx = json.loads((jd / "context.json").read_text(encoding="utf-8"))
        res = _notes_and_export(jd, ctx, st, ctl)
    res["usage"] = usage
    _log_usage(ctl, usage)
    return res


def regenerate(jd: Path, st: dict, ctl, title: str | None = None) -> dict:
    with llm.track_usage() as usage:
        ctx = json.loads((jd / "context.json").read_text(encoding="utf-8"))
        if title:
            ctx["title"] = title
        ctl.log("Re-using cached transcripts, OCR and figure descriptions.")
        res = _notes_and_export(jd, ctx, st, ctl)
    res["usage"] = usage
    _log_usage(ctl, usage)
    return res


def _cleanup_uploaded_media(ctx: dict, jd: Path, ctl) -> None:
    """Delete local uploaded video/audio copies after notes are written to save disk space."""
    removed = False
    for s in ctx.get("sources", []):
        p = Path(s["path"]) if s.get("path") else None
        if p and p.is_file():
            try:
                p.unlink()
                removed = True
            except OSError:
                pass
    up = jd / "uploads"
    if up.is_dir() and not any(up.iterdir()):
        try:
            up.rmdir()
        except OSError:
            pass
    if removed:
        ctl.log("Removed uploaded media to save disk space.")


def _notes_and_export(jd: Path, ctx: dict, st: dict, ctl) -> dict:
    mode, style, timestamps = _resolve_output(ctx, st)
    ctx["output"] = {"mode": mode, "style": style, "timestamps": timestamps}
    (jd / "context.json").write_text(json.dumps(ctx, ensure_ascii=False, indent=1), encoding="utf-8")
    if mode == "transcribe_only":
        ctl.stage("Formatting transcript", 78)
        md, txt = _format_transcript(ctx, timestamps)
        ctl.stage("Exporting", 94)
        outs = _export(md, jd, st, ctx["title"], ctl, txt=txt)
    else:
        ctl.stage(f"Writing {prompts.MODES[mode][0].lower()}", 78)
        md = _write_notes(ctx, jd, st, ctl, mode, timestamps, style=style)
        md = _resolve_figures(md, jd)
        ctl.stage("Exporting", 94)
        outs = _export(md, jd, st, ctx["title"], ctl)
    if st.get("delete_uploaded_media"):
        _cleanup_uploaded_media(ctx, jd, ctl)
    ctl.stage("Done", 100)
    return {"title": ctx["title"], "outputs": outs, "mode": mode, "style": style, "timestamps": timestamps,
            "recommendation": ctx.get("recommendation", {}), "media": _media_info(ctx)}
