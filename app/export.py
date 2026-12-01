"""Markdown → HTML / PDF (headless Edge or Chrome) / DOCX (pandoc)."""
from __future__ import annotations

import re
import shutil
import subprocess
import tempfile
from pathlib import Path

import markdown
import nh3

from .config import find_browser

CSS = """
@page{size:A4;margin:18mm 16mm}
:root{color-scheme:light}
body{font-family:'Segoe UI',Arial,sans-serif;font-size:10.5pt;line-height:1.5;color:#1a1a1a;background:#fff}
h1{font-size:20pt;color:#1f3a5f;border-bottom:3px solid #1f3a5f;padding-bottom:6px}
h2{font-size:14pt;color:#fff;background:#1f3a5f;padding:5px 10px;border-radius:4px;margin-top:22px;break-after:avoid}
h3{font-size:11.5pt;color:#1f3a5f;margin-bottom:4px;break-after:avoid}
h4{font-size:10.5pt;color:#1f3a5f;margin-bottom:2px;break-after:avoid}
table{border-collapse:collapse;width:100%;margin:8px 0;break-inside:avoid}
th{background:#e3ebf5;text-align:left}
th,td{border:1px solid #b8c4d4;padding:5px 7px;vertical-align:top}
tr:nth-child(even) td{background:#f7f9fc}
pre,code{background:#f3f5f8;font-size:9.5pt}
pre{border-left:4px solid #1f3a5f;padding:8px 12px;white-space:pre-wrap}
blockquote{border-left:4px solid #9bb0cc;margin:8px 0;padding:2px 12px;background:#f3f6fa}
img{max-width:100%;max-height:300px;display:block;margin:8px auto;border:1px solid #ccd6e3;border-radius:4px}
hr{border:none;border-top:1px solid #ddd;margin:16px 0}
a{color:#2b5ea7;word-break:break-all}
li{margin:2px 0}
"""


def _fix_lists(md: str) -> str:
    # python-markdown needs a blank line before a list that follows a paragraph line
    return re.sub(r"(?m)^(?!- |\* |\d+\. |\s|\||#|>|`)(.+)\n(?=(- |\d+\. ))", r"\1\n\n", md)


def md_to_html(md: str, base_dir: Path | None = None, standalone: bool = True, title: str = "Notes") -> str:
    body = markdown.markdown(_fix_lists(md), extensions=["tables", "fenced_code", "sane_lists"])
    # notes are LLM output built from untrusted transcripts: strip scripts, handlers, iframes, etc.
    body = nh3.clean(body)
    if not standalone:
        return body
    base = f'<base href="{base_dir.as_uri()}/">' if base_dir else ""
    return (f"<!doctype html><html><head><meta charset='utf-8'><title>{title}</title>{base}"
            f"<style>{CSS}</style></head><body>{body}</body></html>")


def to_pdf(md: str, job_dir: Path, out: Path, title: str) -> None:
    browser = find_browser()
    if not browser:
        raise RuntimeError("No Edge/Chrome found for PDF export.")
    html_path = job_dir / "_notes.html"
    html_path.write_text(md_to_html(md, job_dir, title=title), encoding="utf-8")
    prof = tempfile.mkdtemp(prefix="ln_edge_")
    try:
        subprocess.run([browser, "--headless=new", "--disable-gpu", "--no-pdf-header-footer",
                        f"--user-data-dir={prof}", f"--print-to-pdf={out}", html_path.as_uri()],
                       capture_output=True, timeout=180, creationflags=0x08000000)
    finally:
        shutil.rmtree(prof, ignore_errors=True)
        html_path.unlink(missing_ok=True)
    if not out.exists():
        raise RuntimeError("PDF export failed (browser produced no file).")


def to_docx(md: str, job_dir: Path, out: Path) -> None:
    import pypandoc
    pypandoc.convert_text(md, "docx", format="gfm", outputfile=str(out),
                          extra_args=[f"--resource-path={job_dir}"])
