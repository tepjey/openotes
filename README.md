# openotes

Turns YouTube videos, YouTube Shorts, Instagram Reels/videos, TikTok videos, local recordings, and lecture slides (`.pptx` / `.pdf`) into organised study notes (Markdown, PDF, Word). Runs locally on your PC; only the AI synthesis/vision step talks to OpenRouter (or your local Ollama / LM Studio server).

## Quick Start (Windows)

### 1. Prerequisites
- **Python 3.10–3.12** (3.12 recommended) — check **"Add python.exe to PATH"** during installation.
- **ffmpeg** (required for audio/video processing):
  ```powershell
  winget install Gyan.FFmpeg
  ```
- **Optional tools** (for full feature support):
  - **Deno** (recommended for YouTube downloads via `yt-dlp`): `winget install DenoLand.Deno`
  - **LibreOffice** (for `.pptx` slide rendering): `winget install TheDocumentFoundation.LibreOffice`
  - **Microsoft Edge or Google Chrome** (used headless for PDF export)
  - **Tesseract OCR** (fallback OCR if EasyOCR is unavailable): `winget install UB-Mannheim.TesseractOCR`
  - **NVIDIA GPU** (optional): CUDA-capable GPU is auto-detected during setup for faster Parakeet ASR & EasyOCR; falls back to CPU otherwise.

### 2. Install & Run
Clone the repository and double-click **`run.bat`** (or run **`setup.bat`** first):

```powershell
git clone https://github.com/tepjey/openotes.git
cd openotes
.\setup.bat
.\run.bat
```

`setup.bat` creates `.venv`, installs PyTorch (with CUDA 12.8 if an NVIDIA GPU is detected) and all Python dependencies in `requirements.txt`.
`run.bat` launches the local server and opens **http://127.0.0.1:8765** in your browser. Close the terminal window to stop the server.

> **First run note:** The first transcription job downloads the Parakeet speech-to-text model (~2.5 GB) into `models/`.

## AI Connections

Configure your AI provider in the web UI under **Settings**:

- **OpenRouter**: Paste your OpenRouter API key and click *Load list* to pick any model (including `:free` models). Your key is stored locally in `data/settings.json` only and is never sent back to the browser.
- **Local AI (Ollama / LM Studio)** (100% offline & free): Run [Ollama](https://ollama.com) or [LM Studio](https://lmstudio.ai) locally, set the server URL (default `http://127.0.0.1:11434/v1` for Ollama) and model (e.g., `gemma3:12b` or `qwen3:8b`), and click *Load list*.

## How It Works

| Step | Tool | Runs on |
|---|---|---|
| Captions / download | `yt-dlp` (+ Deno for YouTube's JS challenge) | CPU |
| Speech-to-text | NVIDIA **Parakeet TDT 0.6B v3** or **Whisper Large v3 (int8)** (ONNX) + Silero VAD | **GPU** (CUDA) / CPU fallback |
| Video frames | `ffmpeg` → perceptual-hash de-duplication | CPU |
| On-screen / slide-image text | EasyOCR (Tesseract fallback) | **GPU** / CPU fallback |
| Slide text, speaker notes, pictures | `python-pptx`; LibreOffice → PDF → page images | CPU |
| Diagram / figure descriptions | OpenRouter or Local AI vision model | Cloud / Local |
| Writing & chatting with notes | OpenRouter or Local AI (Ollama / LM Studio) | Cloud / Local |
| Export | Headless Edge/Chrome → PDF, `pandoc` → Word (`.docx`) | CPU |

Per job you can choose: AI provider and model, detail level (`concise` / `standard` / `detailed`), transcript source (Parakeet, YouTube captions, or captions-with-Parakeet-fallback), video frame analysis, diagram descriptions, screenshots in notes, practice questions, and output formats.

**Output format** can be chosen up front or left on **Auto**: the app inspects the recording, suggests one of **Lecture notes**, **Lecture summary**, **Meeting minutes**, **Instructions & assignments**, or **Workshop & walkthrough** with a one-line reason, and waits for your confirmation before writing. Every format opens with a **"What happened"** timeline with clickable timestamps. **History → Regenerate** rewrites notes with another model/style/format while reusing the cached transcript, OCR, and figure descriptions.

## Local Data & Privacy

- The server binds to `127.0.0.1` only and rejects cross-site POST requests.
- `data/jobs/<id>/` stores per-job outputs (`notes.md`, `.pdf`, `.docx`), `figures/`, `context.json`, and logs.
- `data/settings.json` stores your local preferences and OpenRouter key (excluded from Git via `.gitignore`).
- Speech recognition can mishear names and figure descriptions come from an AI model—always review generated notes before relying on them for exams or critical work.
- Respect the terms of service of YouTube, Anthropic, and OpenRouter, and only download videos you are permitted to use.

## License

[MIT](LICENSE)
