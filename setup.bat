@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo === Lecture Notes Setup ===

set "PY_CMD="
where py >nul 2>&1
if %errorlevel%==0 (
    py -3.12 -c "import sys" >nul 2>&1
    if !errorlevel!==0 (
        set "PY_CMD=py -3.12"
    ) else (
        py -3 -c "import sys" >nul 2>&1
        if !errorlevel!==0 set "PY_CMD=py -3"
    )
)
if not defined PY_CMD (
    where python >nul 2>&1
    if %errorlevel%==0 set "PY_CMD=python"
)

if not defined PY_CMD (
    echo [ERROR] Python 3.10+ was not found on PATH.
    echo Install Python 3.12 from https://www.python.org/downloads/ and check "Add python.exe to PATH".
    pause
    exit /b 1
)

if not exist ".venv\Scripts\python.exe" (
    echo Creating virtual environment in .venv ...
    %PY_CMD% -m venv .venv
    if errorlevel 1 (
        echo [ERROR] Failed to create .venv.
        pause
        exit /b 1
    )
)

echo Upgrading pip...
".venv\Scripts\python.exe" -m pip install --upgrade pip

where nvidia-smi >nul 2>&1
if %errorlevel%==0 (
    echo NVIDIA GPU detected. Installing PyTorch with CUDA 12.8 support...
    ".venv\Scripts\python.exe" -m pip install torch --index-url https://download.pytorch.org/whl/cu128
) else (
    echo No NVIDIA GPU detected. PyTorch will install in CPU mode.
)

echo Installing dependencies from requirements.txt...
".venv\Scripts\python.exe" -m pip install -r requirements.txt
if errorlevel 1 (
    echo [ERROR] Dependency installation failed.
    pause
    exit /b 1
)

echo.
where ffmpeg >nul 2>&1
if errorlevel 1 (
    echo [NOTE] ffmpeg was not found on PATH. Audio/video processing requires ffmpeg.
    echo        Install via: winget install Gyan.FFmpeg
)

echo Setup complete! Run run.bat to start Lecture Notes.
if "%~1" neq "--no-pause" pause
