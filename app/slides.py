"""Lecture slides (.pptx / .pdf): text, speaker notes, rendered page images, OCR for picture slides."""
from __future__ import annotations

import shutil
from pathlib import Path
from typing import Callable

import pypdfium2 as pdfium

from .config import find_soffice
from .media import run
from .visual import ocr_image


def _walk(shapes):
    for sh in shapes:
        if sh.shape_type == 6:  # group
            yield from _walk(sh.shapes)
        else:
            yield sh


def extract_pptx(path: Path) -> list[dict]:
    from pptx import Presentation
    prs = Presentation(str(path))
    area = (prs.slide_width or 1) * (prs.slide_height or 1)
    out = []
    for i, s in enumerate(prs.slides, 1):
        texts, pics, pic_area = [], 0, 0
        for sh in _walk(s.shapes):
            if sh.has_text_frame:
                t = "\n".join(p.text.strip() for p in sh.text_frame.paragraphs if p.text.strip())
                if t:
                    texts.append(t)
            if getattr(sh, "has_table", False) and sh.has_table:
                for r in sh.table.rows:
                    texts.append(" | ".join(c.text.strip() for c in r.cells))
            if sh.shape_type == 13:
                pics += 1
                pic_area += (sh.width or 0) * (sh.height or 0)
        notes = ""
        try:
            if s.has_notes_slide and s.notes_slide.notes_text_frame is not None:
                notes = s.notes_slide.notes_text_frame.text.strip()
        except Exception:
            pass
        out.append({"n": i, "text": "\n".join(texts), "notes": notes, "pics": pics,
                    "pic_ratio": round(pic_area / area, 2)})
    return out


def extract_pdf_text(path: Path) -> list[dict]:
    pdf = pdfium.PdfDocument(str(path))
    out = []
    for i in range(len(pdf)):
        txt = pdf[i].get_textpage().get_text_range().strip()
        out.append({"n": i + 1, "text": txt, "notes": "", "pics": 0, "pic_ratio": 0.0})
    return out


def pptx_to_pdf(path: Path, outdir: Path, log: Callable[[str], None]) -> Path | None:
    soffice = find_soffice()
    if not soffice:
        log("LibreOffice not found: cannot render slide images (text will still be extracted).")
        return None
    outdir.mkdir(parents=True, exist_ok=True)
    r = run([soffice, "--headless", "--convert-to", "pdf", "--outdir", str(outdir), str(path)], timeout=600)
    pdf = outdir / (path.stem + ".pdf")
    if r.returncode != 0 or not pdf.exists():
        log("LibreOffice conversion failed: " + (r.stderr or r.stdout)[-200:])
        return None
    return pdf


def render_pdf(pdf_path: Path, outdir: Path, scale: float = 1.5) -> list[Path]:
    outdir.mkdir(parents=True, exist_ok=True)
    pdf = pdfium.PdfDocument(str(pdf_path))
    paths = []
    for i in range(len(pdf)):
        p = outdir / f"s_{i + 1:03d}.jpg"
        pdf[i].render(scale=scale).to_pil().convert("RGB").save(p, quality=85)
        paths.append(p)
    return paths


def process_slides(path: Path, workdir: Path, log: Callable[[str], None], max_vision: int) -> dict:
    """Return {'name','slides':[{n,text,notes,ocr,img,...}],'vision':[{id,path,slide}]}."""
    workdir.mkdir(parents=True, exist_ok=True)
    ext = path.suffix.lower()
    if ext == ".pptx":
        slides = extract_pptx(path)
        pdf = pptx_to_pdf(path, workdir, log)
    elif ext == ".pdf":
        slides = extract_pdf_text(path)
        pdf = path
    else:
        raise ValueError(f"Unsupported slide format: {ext} (use .pptx or .pdf)")
    log(f"{path.name}: {len(slides)} slides read")

    imgs: list[Path] = []
    if pdf and Path(pdf).exists():
        imgs = render_pdf(Path(pdf), workdir / "pages")
        if len(imgs) != len(slides):
            log(f"Note: rendered {len(imgs)} pages vs {len(slides)} slides")
    for s, img in zip(slides, imgs):
        s["img"] = str(img)

    # OCR + vision only where text extraction can't see the content (pictures / thin slides)
    cands = []
    for s in slides:
        s.setdefault("ocr", "")
        thin = len(s["text"]) < 60
        pic = s["pics"] > 0 or s["pic_ratio"] > 0 or (ext == ".pdf" and thin)
        if "img" in s and (pic or thin):
            s["ocr"] = ocr_image(Path(s["img"]))
            if s["pics"] > 0 or thin:
                cands.append(s)
    # prioritise slides whose pictures carry the most (big picture area, little text)
    cands.sort(key=lambda s: (-(s["pic_ratio"]), len(s["text"])))
    vision = [{"id": f"s_{s['n']:03d}", "path": s["img"], "slide": s["n"]} for s in cands[:max_vision]]
    if cands:
        log(f"{len(cands)} slides contain pictures/thin text; {len(vision)} queued for visual description")
    return {"name": path.name, "slides": slides, "vision": vision}
