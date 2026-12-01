@echo off
rem Lecture Notes - starts the local server and opens the browser.
cd /d "%~dp0"
set PATH=%APPDATA%\npm;%LOCALAPPDATA%\Microsoft\WinGet\Links;%PATH%
set PYTHONIOENCODING=utf-8

if not exist ".venv\Scripts\python.exe" (
    echo First-time launch: running setup.bat...
    call "%~dp0setup.bat" --no-pause
    if errorlevel 1 exit /b 1
)

start "" /b cmd /c "timeout /t 3 >nul & start http://127.0.0.1:8765"
".venv\Scripts\python.exe" -m uvicorn app.main:app --host 127.0.0.1 --port 8765 --log-level warning
pause
