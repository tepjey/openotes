"""Win32 window enumeration and meeting/browser auto-detection."""
from __future__ import annotations

import ctypes
from ctypes import wintypes
from pathlib import Path

user32 = ctypes.WinDLL("user32", use_last_error=True)
dwmapi = ctypes.WinDLL("dwmapi", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

DWMWA_CLOAKED = 14
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
GWL_EXSTYLE = -20
WS_EX_TOOLWINDOW = 0x00000080

WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

user32.EnumWindows.argtypes = [WNDENUMPROC, wintypes.LPARAM]
user32.EnumWindows.restype = wintypes.BOOL
user32.IsWindow.argtypes = [wintypes.HWND]
user32.IsWindow.restype = wintypes.BOOL
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.IsIconic.argtypes = [wintypes.HWND]
user32.IsIconic.restype = wintypes.BOOL
user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
user32.GetWindowTextLengthW.restype = ctypes.c_int
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetClassNameW.restype = ctypes.c_int
user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
user32.GetWindowLongW.restype = ctypes.c_long
user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
user32.GetWindowRect.restype = wintypes.BOOL
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowThreadProcessId.restype = wintypes.DWORD

dwmapi.DwmGetWindowAttribute.argtypes = [
    wintypes.HWND,
    wintypes.DWORD,
    ctypes.c_void_p,
    wintypes.DWORD,
]
dwmapi.DwmGetWindowAttribute.restype = ctypes.HRESULT

kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
kernel32.CloseHandle.restype = wintypes.BOOL
kernel32.QueryFullProcessImageNameW.argtypes = [
    wintypes.HANDLE,
    wintypes.DWORD,
    wintypes.LPWSTR,
    ctypes.POINTER(wintypes.DWORD),
]
kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL

MEETING_PROCESSES = {
    "zoom.exe": "Zoom",
    "cpthost.exe": "Zoom",
    "ms-teams.exe": "Microsoft Teams",
    "teams.exe": "Microsoft Teams",
    "webex.exe": "Webex",
    "ciscocollabhost.exe": "Webex",
    "atmgr.exe": "Webex",
    "discord.exe": "Discord",
    "slack.exe": "Slack",
    "skype.exe": "Skype",
    "loom.exe": "Loom",
}

BROWSER_PROCESSES = {
    "chrome.exe": "Google Chrome",
    "msedge.exe": "Microsoft Edge",
    "brave.exe": "Brave",
    "firefox.exe": "Firefox",
    "opera.exe": "Opera",
    "vivaldi.exe": "Vivaldi",
    "arc.exe": "Arc",
    "zen.exe": "Zen Browser",
}

MEETING_TITLE_KEYWORDS = (
    "google meet",
    "meet - ",
    "meet.google.com",
    "zoom meeting",
    "zoom workplace",
    "microsoft teams",
    "teams.microsoft.com",
    "webex",
    "bigbluebutton",
    "jitsi",
    "whereby",
    "panopto",
    "echo360",
    "kaltura",
    "coursera",
    "udemy",
    "edx",
    "canvas",
    "blackboard",
    "moodle",
    "lecture",
    "youtube",
)

IGNORED_CLASSES = {
    "Progman",
    "WorkerW",
    "Shell_TrayWnd",
    "Shell_SecondaryTrayWnd",
    "Windows.UI.Core.CoreWindow",
    "ApplicationFrameWindow",
}


def _process_name(pid: int) -> str:
    if not pid:
        return ""
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(512)
        size = wintypes.DWORD(len(buf))
        if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
            return Path(buf.value).name.lower()
        return ""
    finally:
        kernel32.CloseHandle(handle)


def _window_title(hwnd: int) -> str:
    length = user32.GetWindowTextLengthW(hwnd)
    if length <= 0:
        return ""
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buf, len(buf))
    return buf.value.strip()


def _class_name(hwnd: int) -> str:
    buf = ctypes.create_unicode_buffer(256)
    user32.GetClassNameW(hwnd, buf, len(buf))
    return buf.value


def _is_cloaked(hwnd: int) -> bool:
    cloaked = wintypes.DWORD(0)
    hr = dwmapi.DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED,
        ctypes.byref(cloaked),
        ctypes.sizeof(cloaked),
    )
    return hr == 0 and cloaked.value != 0


def window_state(hwnd: int) -> dict:
    """Return live existence, minimized state, and title for a window handle."""
    if not hwnd or not user32.IsWindow(hwnd):
        return {"exists": False, "minimized": False, "title": ""}
    return {
        "exists": True,
        "minimized": bool(user32.IsIconic(hwnd)),
        "title": _window_title(hwnd),
    }


def _classify(proc: str, title: str) -> tuple[str, str]:
    lower_title = title.lower()
    if proc in MEETING_PROCESSES:
        return "meeting", MEETING_PROCESSES[proc]
    if proc in BROWSER_PROCESSES:
        browser = BROWSER_PROCESSES[proc]
        for kw in MEETING_TITLE_KEYWORDS:
            if kw in lower_title:
                return "meeting", f"{browser} (Detected)"
        return "browser", browser
    app_name = Path(proc).stem.capitalize() if proc else "App"
    return "other", app_name


def list_windows() -> list[dict]:
    """Enumerate visible top-level windows, ranked by meetings, browsers, then others."""
    results: list[dict] = []

    def _callback(hwnd: int, _lparam: int) -> bool:
        if not user32.IsWindowVisible(hwnd):
            return True
        if _is_cloaked(hwnd):
            return True
        ex_style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
        if ex_style & WS_EX_TOOLWINDOW:
            return True

        title = _window_title(hwnd)
        if not title:
            return True

        cls = _class_name(hwnd)
        if cls in IGNORED_CLASSES:
            return True

        minimized = bool(user32.IsIconic(hwnd))
        rect = wintypes.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        width = max(0, rect.right - rect.left)
        height = max(0, rect.bottom - rect.top)
        if not minimized and (width < 120 or height < 80):
            return True

        pid = wintypes.DWORD(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        proc = _process_name(pid.value)
        if not proc:
            return True

        category, app_name = _classify(proc, title)
        results.append({
            "hwnd": int(hwnd),
            "pid": int(pid.value),
            "title": title,
            "process": proc,
            "app_name": app_name,
            "category": category,
            "minimized": minimized,
            "width": width,
            "height": height,
        })
        return True

    enum_proc = WNDENUMPROC(_callback)
    user32.EnumWindows(enum_proc, 0)

    order = {"meeting": 0, "browser": 1, "other": 2}
    results.sort(key=lambda w: (order[w["category"]], w["minimized"], w["title"].lower()))
    return results
