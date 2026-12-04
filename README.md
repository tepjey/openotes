<div align="center">

<img src="logo.png" alt="openotes logo" width="92" />

# openotes

**Turn lectures, short-form videos, audio recordings, and slide decks into structured study notes — locally.**

[![Python](https://img.shields.io/badge/Python-3.10--3.12-3776AB?style=for-the-badge&logo=python&logoColor=white)](#quick-start)
[![FastAPI](https://img.shields.io/badge/FastAPI-Local_Web_App-009688?style=for-the-badge&logo=fastapi&logoColor=white)](#architecture--pipeline)
[![Local AI](https://img.shields.io/badge/Ollama-Local_AI-1A1D2E?style=for-the-badge)](#ai-connections)
[![Contributions Welcome](https://img.shields.io/badge/Contributions-Welcome-brightgreen?style=for-the-badge)](#contributing)
[![CI](https://img.shields.io/github/actions/workflow/status/tepjey/openotes/ci.yml?branch=main&style=for-the-badge&label=CI)](https://github.com/tepjey/openotes/actions/workflows/ci.yml)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-Support_the_Project-FF5E5B?style=for-the-badge&logo=ko-fi&logoColor=white)](https://ko-fi.com/tepjey)
[![License: MIT](https://img.shields.io/badge/License-MIT-3B6BFF?style=for-the-badge)](LICENSE)

<p>
  <a href="#key-features">Features</a> •
  <a href="#architecture--pipeline">Architecture</a> •
  <a href="#quick-start">Quick Start</a> •
  <a href="#ai-connections">AI Connections</a> •
  <a href="#how-it-works">How It Works</a> •
  <a href="#local-data--privacy">Privacy</a> •
  <a href="#contributing">Contributing</a>
</p>

<br />

<img src="docs/hero-banner.png" alt="openotes — transform videos, audio, and slides into structured study notes with clickable timestamps and Ask AI" width="100%" />

</div>

---

**openotes** runs locally on your PC and transforms **YouTube videos, YouTube Shorts, Instagram Reels, TikToks, local video/audio files, and `.pptx` / `.pdf` slides** into clean, formatted **Markdown, PDF, and Word** study notes—complete with clickable video timestamps, extracted figures, customizable note styles, dark mode, and a built-in **Ask AI** chat panel.

---

## Homepage

<img src="docs/homepage.png" alt="openotes homepage" width="100%" />

---

## Key Features

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🎬 Multi-Source Input & Validation</h3>
      Paste YouTube, Shorts, Instagram Reels, or TikTok links (one per line) and/or drag-and-drop multiple files (<code>MP4</code>, <code>MKV</code>, <code>WEBM</code>, <code>MOV</code>, <code>AVI</code>, <code>M4V</code>, <code>MP3</code>, <code>WAV</code>, <code>M4A</code>, <code>AAC</code>, <code>FLAC</code>, <code>OGG</code>, <code>OPUS</code>, <code>PPTX</code>, <code>PDF</code>) with instant client-side validation.
    </td>
    <td width="50%" valign="top">
      <h3>🧠 Smart Transcript + OCR Fallback</h3>
      Uses video captions when available, falls back to local GPU/CPU speech-to-text (<strong>NVIDIA Parakeet TDT 0.6B v3</strong>, <strong>Whisper Large v3</strong>, or <strong>Malaysian Whisper Large v3 Turbo</strong> for Malay/Manglish), and automatically switches to <strong>frame sampling + EasyOCR / Tesseract</strong> plus vision figure analysis for silent or text-only Reels.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>✨ Auto Format & Note Style Presets</h3>
      Keep <strong>Auto format</strong> on to let AI pick the best template (<em>Lecture notes</em>, <em>Lecture summary</em>, <em>Meeting minutes</em>, <em>Instructions &amp; assignments</em>, or <em>Workshop &amp; walkthrough</em>), or choose a 1-click preset (<strong>Study</strong>, <strong>Quick recap</strong>, <strong>Meeting minutes</strong>, <strong>Workshop</strong>) with a collapsible Format &amp; Note Style visualizer.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🎙️ Background Lecture Recorder</h3>
      Auto-detects Google Meet, Zoom, Teams, Discord, and open browsers; records the target window in the background (ignoring overlapping windows) with isolated app audio, optional mic, Audio-only mode, auto-stop timer, Windows alerts, and attached reference slides/YouTube links.
    </td>
    <td width="50%" valign="top">
      <h3>💬 Note Reader & Ask AI Chat</h3>
      Completed notes open in <strong>History</strong> with clickable timestamps, inline Markdown editing, PDF/Word/Markdown downloads, <strong>Regenerate…</strong> (reusing cached transcripts, OCR, and figures), light/dark mode toggle, and a side-by-side <strong>Ask AI about this note</strong> chat panel.
    </td>
  </tr>
</table>

> [!TIP]
> First-time users get a **2-step setup wizard**, a **4-stop interactive spotlight walkthrough**, a **System Check** readiness modal, and an in-app **Downloads & Setup** manager.

---

## Architecture & Pipeline

### End-to-End Processing Flow

```mermaid
flowchart LR
    subgraph Inputs ["1. Multi-Source Inputs"]
        A1["YouTube / Shorts\nReels / TikTok"]
        A2["Local Video & Audio\nMP4 · MKV · MP3 · WAV"]
        A3["Slide Decks & Docs\n.pptx · .pdf"]
    end

    subgraph Extract ["2. Extraction & Fallbacks"]
        B1["yt-dlp + Deno\nCaptions & Media"]
        B2["Parakeet v3 / Whisper v3\nGPU or CPU ASR"]
        B3["ffmpeg + imagehash\nEasyOCR / Tesseract"]
        B4["python-pptx / pypdf\nLibreOffice Slide Render"]
    end

    subgraph AI ["3. Vision & Synthesis"]
        C1["Ollama / LM Studio\n(100% Offline)"]
        C2["OpenRouter\n(Cloud Models)"]
    end

    subgraph Output ["4. Study Workspace"]
        D1["Markdown · PDF · Word\nClickable Timestamps"]
        D2["Extracted Figures\n& Inline Editor"]
        D3["Ask AI Chat Panel\nGrounded Q&A"]
    end

    A1 --> B1 --> B2
    A2 --> B2
    B2 --> B3
    A3 --> B4 --> B3
    B3 --> C1 & C2
    C1 & C2 --> D1 & D2 & D3
```

### Smart Speech & Visual Fallback Decision

```mermaid
flowchart TD
    Start(["Video / Link Input"]) --> Cap{"Captions\navailable?"}
    Cap -- Yes --> Synth["Synthesize Structured Notes"]
    Cap -- No --> ASR["Run Local ASR\n(Parakeet TDT 0.6B v3 / Whisper Large v3)"]
    ASR --> Speech{"Spoken audio\ndetected?"}
    Speech -- Yes --> Visual["Sample Key Frames + Vision Figures"]
    Speech -- No --> OCR["Frame Sampling + EasyOCR\n(GPU -> CPU -> Tesseract)"]
    Visual --> Synth
    OCR --> Synth
    Synth --> Export(["Save to History · Export .md / .pdf / .docx"])
```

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
| Background lecture capture | `windows-capture` (WGC) + WASAPI Process-Tree Loopback + `ffmpeg` | CPU |
| Speech-to-text | **Parakeet TDT 0.6B v3**, **Whisper Large v3 (int8)**, or **Malaysian Whisper v3 Turbo** | **GPU** (CUDA) / CPU |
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
- `data/recordings/<id>/` stores recorded lectures (`recording.mp4` / `recording.m4a`), `meta.json`, and attached reference files.
- `data/settings.json` stores your local preferences and API key (excluded from Git via `.gitignore`).
- Speech recognition and AI vision/synthesis can make mistakes — always review generated notes before relying on them for exams or critical work.
- Respect the terms of service of YouTube, Instagram, TikTok, and your AI providers, and only download media you are permitted to use.

---

## Contributing

**openotes** is open for contributions! Whether you'd like to report a bug, suggest a feature, improve documentation or note prompts, add macOS/Linux support, or contribute to the FastAPI backend and frontend UI, your help is welcome.

- **Report bugs or request features**: [Open an Issue](https://github.com/tepjey/openotes/issues)
- **Contribute code or docs**: Fork the repo, create a branch, test locally, and open a Pull Request (for major changes, please open an issue first to discuss).

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup, project structure, and PR guidelines.

---

## Support

If **openotes** saves you time or helps with your studies, you can support its development on [Ko-fi](https://ko-fi.com/tepjey).

---

## License

[MIT](LICENSE)
