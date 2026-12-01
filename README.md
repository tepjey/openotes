<div align="center">

<img src="logo.png" alt="openotes logo" width="88" />

# openotes

**Turn lectures, short-form videos, audio recordings, and slide decks into structured study notes — locally.**

[![Python](https://img.shields.io/badge/Python-3.10--3.12-3776AB?logo=python&logoColor=white)](#quick-start)
[![FastAPI](https://img.shields.io/badge/FastAPI-Local_Web_App-009688?logo=fastapi&logoColor=white)](#how-it-works)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

</div>

---

**openotes** runs on your PC and transforms **YouTube videos, YouTube Shorts, Instagram Reels, TikToks, local video/audio files, and `.pptx` / `.pdf` slides** into formatted **Markdown, PDF, and Word** notes with clickable timestamps, extracted figures, and a built-in **Ask AI** chat panel.

## Table of Contents

- [Key Features](#key-features)
- [Quick Start](#quick-start)
- [First-Run Setup & Downloads](#first-run-setup--downloads)
- [AI Connections](#ai-connections)
- [How It Works](#how-it-works)
- [Local Data & Privacy](#local-data--privacy)
- [License](#license)

---

## Key Features

- **Multi-Source Input & Validation** — Paste YouTube, Shorts, Instagram Reels, or TikTok links (one per line) and/or drag-and-drop multiple files (`MP4`, `MKV`, `WEBM`, `MOV`, `AVI`, `M4V`, `MP3`, `WAV`, `M4A`, `AAC`, `FLAC`, `OGG`, `OPUS`, `PPTX`, `PDF`) with instant client-side validation.
- **Smart Auto Transcript + Frame/OCR Fallback** — Uses video captions when available and falls back to local GPU/CPU speech-to-text (**NVIDIA Parakeet TDT 0.6B v3** or **Whisper Large v3**). If a video has no audio track or no spoken speech (e.g. visual/text-only Reels), it automatically falls back to **frame sampling + EasyOCR (GPU → CPU → Tesseract)** and vision figure analysis.
- **Auto Format Selection & Presets** — Keep **Auto format** on to let the AI pick the best template (**Lecture notes**, **Lecture summary**, **Meeting minutes**, **Instructions & assignments**, or **Workshop & walkthrough**) and generate immediately, or pick a 1-click preset (**Study**, **Quick recap**, **Meeting minutes**, **Workshop**).
- **Merged Note Reader & Ask AI Chat** — Completed notes open directly in **History** with clickable video timestamps, inline Markdown editing, PDF/Word/Markdown downloads, **Regenerate…** (re-using cached transcripts, OCR, and figure descriptions), and a side-by-side **Ask AI about this note** chat panel.
- **Guided Onboarding & In-App Tool Manager** — Includes a 2-step first-run setup wizard, a 4-stop interactive spotlight walkthrough, a **System Check** readiness modal, and an in-app **Downloads & Setup** panel.

---

## Quick Start

### 1. Prerequisites (Windows)

- **Python 3.10–3.12** (3.12 recommended) — check **"Add python.exe to PATH"** during installation.
- **ffmpeg** (required for audio/video processing):
  ```powershell
  winget install Gyan.FFmpeg
  ```
- **Optional external tools** (can also be installed from **Settings → Downloads & Setup** inside the app):
  - **Deno** (recommended for YouTube downloads via `yt-dlp`): `winget install DenoLand.Deno`
  - **LibreOffice** (for `.pptx` slide rendering): `winget install TheDocumentFoundation.LibreOffice`
  - **Tesseract OCR** (secondary OCR fallback): `winget install UB-Mannheim.TesseractOCR`
  - **Microsoft Edge or Google Chrome** (used headless for PDF export)
  - **NVIDIA GPU** (optional): CUDA 12.8 is auto-detected by `setup.bat` for faster Parakeet ASR & EasyOCR; falls back to CPU otherwise.

### 2. Install & Launch

```powershell
git clone https://github.com/tepjey/openotes.git
cd openotes
.\setup.bat
.\run.bat
```

- `setup.bat` creates `.venv`, detects an NVIDIA GPU, and installs PyTorch (CUDA 12.8 or CPU) plus all dependencies from `requirements.txt`.
- `run.bat` starts the local FastAPI server and opens **http://127.0.0.1:8765** in your browser. Close the terminal window to stop the server.

---

## First-Run Setup & Downloads

On your first launch, an interactive **2-step setup wizard** and **4-stop spotlight tour** guide you through:
1. Choosing **Local AI (Ollama)** (free, offline, 1-click pull/install) or **OpenRouter** (cloud models).
2. Pre-downloading speech-to-text weights (**Parakeet v3**, **Whisper Large v3**) and external tools (**ffmpeg**, **Deno**, **LibreOffice**, **Tesseract**) directly in **Settings → Downloads & Setup**, with live progress and a **System Check** score.

---

## AI Connections

Configure or switch providers anytime under **Settings → AI connection**:

| Provider | Default Model | Cost & Privacy | Notes |
|---|---|---|---|
| **Local AI (Ollama / LM Studio)** | `gemma3:12b` | Free & 100% offline | Default endpoint `http://127.0.0.1:11434/v1`; load installed models in-app |
| **OpenRouter** | `deepseek/deepseek-v4.1-flash-1017` | Pay-per-use or `:free` models | API key is saved locally in `data/settings.json` and never sent back to the browser |

---

## How It Works

| Stage | Tooling | Execution |
|---|---|---|
| Captions & media download | `yt-dlp` (+ Deno for YouTube JS challenges) | CPU |
| Speech-to-text | NVIDIA **Parakeet TDT 0.6B v3** or **Whisper Large v3 (int8)** (ONNX) + Silero VAD | **GPU** (CUDA) / CPU |
| Frame sampling & de-duplication | `ffmpeg` + perceptual hash (`imagehash`) | CPU |
| On-screen / slide OCR | **EasyOCR** (GPU → CPU fallback) → Tesseract fallback | **GPU** / CPU |
| Slide decks | `python-pptx`, `pypdf`, LibreOffice → PDF → page images | CPU |
| Vision figure descriptions | OpenRouter or Local AI vision model | Cloud / Local |
| Note synthesis & Q&A chat | OpenRouter or Local AI (Ollama / LM Studio) | Cloud / Local |
| Document export | Headless Edge/Chrome → PDF, `pandoc` → Word (`.docx`), Markdown | CPU |

---

## Local Data & Privacy

- The server binds to **`127.0.0.1` only** and rejects cross-site `POST` requests.
- `data/jobs/<id>/` stores per-job notes (`notes.md`, `notes.pdf`, `notes.docx`), extracted `figures/`, `context.json`, chat conversations, and logs.
- `data/settings.json` stores your local preferences and API key (excluded from Git via `.gitignore`).
- Speech recognition and AI vision/synthesis can make mistakes — always review generated notes before relying on them for exams or critical work.
- Respect the terms of service of YouTube, Instagram, TikTok, and your AI providers, and only download media you are permitted to use.

---

## License

[MIT](LICENSE)
