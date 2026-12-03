# Contributing to openotes

Thank you for your interest in contributing to **openotes**! Contributions of all kinds are welcome—whether it's reporting a bug, improving documentation, adding cross-platform support, or building new features.

---

## Ways to Contribute

- **Bug Reports & Feature Requests**: Open an [issue](https://github.com/tepjey/openotes/issues) with clear reproduction steps, your OS/Python version, and any relevant logs or screenshots.
- **Code Contributions**: Help improve the FastAPI backend (`app/`), frontend UI (`static/`), or the ASR, OCR, slide-parsing, and AI synthesis pipelines.
- **Cross-Platform Support**: `openotes` currently targets Windows via `setup.bat` and `run.bat`. Contributions that add or test macOS and Linux setup/launch scripts are especially welcome.
- **Documentation & Note Styles**: Improve the README, guides, or refine the note-format templates and prompts in `app/prompts.py`.

---

## Development Setup

1. **Fork and clone** the repository:
   ```powershell
   git clone https://github.com/<your-username>/openotes.git
   cd openotes
   ```

2. **Install dependencies** (Windows):
   ```powershell
   .\setup.bat
   ```
   This creates `.venv`, detects an NVIDIA GPU (CUDA 12.8 or CPU), and installs packages from `requirements.txt`.

3. **Run the app locally**:
   ```powershell
   .\run.bat
   ```
   The server starts at **http://127.0.0.1:8765**.

   > **Note (macOS / Linux):** You can create a Python 3.10–3.12 virtual environment, install `requirements.txt` + `ffmpeg`, and start the server with `uvicorn app.main:app --host 127.0.0.1 --port 8765`.

---

## Project Structure

```text
openotes/
├── app/
│   ├── main.py          # FastAPI routes and server entry point
│   ├── pipeline.py      # End-to-end extraction, ASR, OCR, and note synthesis
│   ├── asr.py           # Local speech-to-text (Parakeet / Whisper)
│   ├── visual.py        # Frame sampling, de-duplication, EasyOCR / Tesseract
│   ├── slides.py        # .pptx and .pdf extraction & rendering
│   ├── llm.py           # Ollama / LM Studio / OpenRouter integration
│   ├── prompts.py       # Note format templates and system prompts
│   ├── export.py        # Markdown, PDF, and Word (.docx) export
│   ├── downloads.py     # In-app model & external tool downloads
│   ├── jobs.py          # Job state, history, and persistence
│   ├── media.py         # yt-dlp media & caption handling
│   └── config.py        # Settings and path configuration
├── static/
│   ├── index.html       # Single-page web UI
│   ├── app.js           # Client-side state, reader, and Ask AI chat
│   └── style.css        # Light/dark themes and layout styles
├── setup.bat            # Windows environment & dependency setup
└── run.bat              # Windows server launcher
```

---

## Pull Request Workflow

1. **Open an issue first for major changes** (new pipeline stages, architectural changes, or large UI redesigns) so we can align on the approach before you invest time.
2. **Create a feature branch** from `main`:
   ```bash
   git checkout -b feat/your-feature-name
   ```
3. **Keep changes focused** and match the existing code style. Avoid committing local `data/` files, `.venv/`, or API keys.
4. **Test locally** by running the app (`.\run.bat`) and verifying the affected flow end to end.
5. **Open a Pull Request** against `main` with a clear description of what changed and why.
