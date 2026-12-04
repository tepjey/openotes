"""Audio capture: Windows Process-Tree Loopback (app-isolated), WASAPI fallback, and mic."""
from __future__ import annotations

import ctypes
from ctypes import wintypes
import os
import threading
import time
import wave
from pathlib import Path

import pyaudiowpatch as pyaudio

ole32 = ctypes.WinDLL("ole32")
mmdevapi = ctypes.WinDLL("mmdevapi")
kernel32 = ctypes.WinDLL("kernel32")

S_OK = 0
E_NOINTERFACE = -2147467262  # 0x80004002
COINIT_MULTITHREADED = 0x0
VT_BLOB = 65

AUDCLNT_SHAREMODE_SHARED = 0
AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000
AUDCLNT_STREAMFLAGS_EVENTCALLBACK = 0x00040000
AUDCLNT_BUFFERFLAGS_SILENT = 0x2

AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1
PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0

SAMPLE_RATE = 48000
CHANNELS = 2
BITS_PER_SAMPLE = 16
BYTES_PER_FRAME = CHANNELS * (BITS_PER_SAMPLE // 8)


class GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", ctypes.c_uint32),
        ("Data2", ctypes.c_uint16),
        ("Data3", ctypes.c_uint16),
        ("Data4", ctypes.c_ubyte * 8),
    ]

    @classmethod
    def from_str(cls, s: str) -> "GUID":
        import uuid
        u = uuid.UUID(s)
        d4 = (ctypes.c_ubyte * 8)(*u.bytes[8:])
        return cls(u.time_low, u.time_mid, u.time_hi_version, d4)

    def to_str(self) -> str:
        import uuid
        b = (
            self.Data1.to_bytes(4, "big")
            + self.Data2.to_bytes(2, "big")
            + self.Data3.to_bytes(2, "big")
            + bytes(self.Data4)
        )
        return str(uuid.UUID(bytes=b))


IID_IUnknown = GUID.from_str("00000000-0000-0000-C000-000000000046")
IID_IAgileObject = GUID.from_str("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90")
IID_IActivateAudioInterfaceCompletionHandler = GUID.from_str("41D949AB-9862-444A-80F6-C261334DA5EB")
IID_IAudioClient = GUID.from_str("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2")
IID_IAudioCaptureClient = GUID.from_str("C8ADBD64-E71E-48a0-A4DE-185C395CD317")


class WAVEFORMATEX(ctypes.Structure):
    _fields_ = [
        ("wFormatTag", ctypes.c_uint16),
        ("nChannels", ctypes.c_uint16),
        ("nSamplesPerSec", ctypes.c_uint32),
        ("nAvgBytesPerSec", ctypes.c_uint32),
        ("nBlockAlign", ctypes.c_uint16),
        ("wBitsPerSample", ctypes.c_uint16),
        ("cbSize", ctypes.c_uint16),
    ]


class AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS(ctypes.Structure):
    _fields_ = [
        ("TargetProcessId", ctypes.c_uint32),
        ("ProcessLoopbackMode", ctypes.c_uint32),
    ]


class AUDIOCLIENT_ACTIVATION_PARAMS(ctypes.Structure):
    _fields_ = [
        ("ActivationType", ctypes.c_uint32),
        ("ProcessLoopbackParams", AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS),
    ]


class PROPVARIANT_BLOB(ctypes.Structure):
    _fields_ = [
        ("vt", ctypes.c_ushort),
        ("wReserved1", ctypes.c_ushort),
        ("wReserved2", ctypes.c_ushort),
        ("wReserved3", ctypes.c_ushort),
        ("cbSize", ctypes.c_uint32),
        ("pBlobData", ctypes.c_void_p),
    ]


def _vtable_call(obj: ctypes.c_void_p, index: int, restype, argtypes, *args):
    vtable = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    fn_type = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)
    fn = fn_type(vtable[index])
    return fn(obj, *args)


class _CompletionHandler:
    """Minimal COM object implementing IActivateAudioInterfaceCompletionHandler + IAgileObject."""

    def __init__(self, event: threading.Event):
        self._event = event
        self._ref = 1
        self.operation = None

        qi_t = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p))
        addref_t = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)
        release_t = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)
        completed_t = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p)

        def _qi(this, riid, ppv):
            gid = riid.contents.to_str().lower()
            if gid in (
                IID_IUnknown.to_str().lower(),
                IID_IAgileObject.to_str().lower(),
                IID_IActivateAudioInterfaceCompletionHandler.to_str().lower(),
            ):
                ppv[0] = this
                self._ref += 1
                return S_OK
            ppv[0] = 0
            return E_NOINTERFACE

        def _addref(this):
            self._ref += 1
            return self._ref

        def _release(this):
            self._ref -= 1
            return self._ref

        def _completed(this, operation):
            self.operation = ctypes.c_void_p(operation)
            self._event.set()
            return S_OK

        self._callbacks = [
            qi_t(_qi),
            addref_t(_addref),
            release_t(_release),
            completed_t(_completed),
        ]
        vtable_arr = (ctypes.c_void_p * 4)(*[ctypes.cast(cb, ctypes.c_void_p) for cb in self._callbacks])
        self._vtable = vtable_arr
        self._ptr = ctypes.pointer(ctypes.cast(ctypes.pointer(self._vtable), ctypes.c_void_p))

    @property
    def ptr(self) -> ctypes.c_void_p:
        return ctypes.cast(self._ptr, ctypes.c_void_p)


mmdevapi.ActivateAudioInterfaceAsync.argtypes = [
    wintypes.LPCWSTR,
    ctypes.POINTER(GUID),
    ctypes.POINTER(PROPVARIANT_BLOB),
    ctypes.c_void_p,
    ctypes.POINTER(ctypes.c_void_p),
]
mmdevapi.ActivateAudioInterfaceAsync.restype = ctypes.HRESULT


def _activate_process_loopback(pid: int) -> ctypes.c_void_p:
    params = AUDIOCLIENT_ACTIVATION_PARAMS(
        ActivationType=AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        ProcessLoopbackParams=AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS(
            TargetProcessId=pid,
            ProcessLoopbackMode=PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
        ),
    )
    prop = PROPVARIANT_BLOB(
        vt=VT_BLOB,
        wReserved1=0,
        wReserved2=0,
        wReserved3=0,
        cbSize=ctypes.sizeof(params),
        pBlobData=ctypes.cast(ctypes.pointer(params), ctypes.c_void_p),
    )

    done = threading.Event()
    handler = _CompletionHandler(done)
    async_op = ctypes.c_void_p()

    hr = mmdevapi.ActivateAudioInterfaceAsync(
        "VAD\\Process_Loopback",
        ctypes.byref(IID_IAudioClient),
        ctypes.byref(prop),
        handler.ptr,
        ctypes.byref(async_op),
    )
    if hr < 0:
        raise OSError(f"ActivateAudioInterfaceAsync failed: 0x{hr & 0xFFFFFFFF:08X}")

    if not done.wait(timeout=5.0):
        raise TimeoutError("ActivateAudioInterfaceAsync timed out")

    op = handler.operation or async_op
    activate_hr = ctypes.HRESULT()
    unk = ctypes.c_void_p()
    hr = _vtable_call(
        op,
        3,
        ctypes.HRESULT,
        [ctypes.POINTER(ctypes.HRESULT), ctypes.POINTER(ctypes.c_void_p)],
        ctypes.byref(activate_hr),
        ctypes.byref(unk),
    )
    if async_op.value:
        _vtable_call(async_op, 2, ctypes.c_ulong, [])
    if hr < 0 or activate_hr.value < 0 or not unk.value:
        raise OSError(f"GetActivateResult failed: hr=0x{hr & 0xFFFFFFFF:08X}, act=0x{activate_hr.value & 0xFFFFFFFF:08X}")

    return unk, handler


class AppAudioRecorder:
    """Captures target process-tree audio (or falls back to system WASAPI loopback) to WAV."""

    def __init__(self, pid: int, out_wav: Path, audio_source: str = "app"):
        self.pid = pid
        self.out_wav = out_wav
        self.audio_source = audio_source
        self.mode: str = "none"
        self.error: str = ""
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._thread: threading.Thread | None = None
        self._handler = None

    def start(self, timeout: float = 4.0) -> str:
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        self._ready.wait(timeout=timeout)
        return self.mode

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=5.0)

    def _run(self) -> None:
        if self.audio_source == "system":
            try:
                self._run_system_loopback()
            except Exception as e2:
                self.mode = "none"
                self.error = f"System loopback failed ({e2})"
                self._ready.set()
            return
        try:
            self._run_process_loopback()
        except Exception as e:
            self.error = str(e)
            try:
                self._run_system_loopback()
            except Exception as e2:
                self.mode = "none"
                self.error = f"Process loopback failed ({e}); system loopback failed ({e2})"
                self._ready.set()

    def _run_process_loopback(self) -> None:
        ole32.CoInitializeEx(None, COINIT_MULTITHREADED)
        audio_client = None
        capture_client = None
        event_handle = None
        try:
            audio_client, self._handler = _activate_process_loopback(self.pid)
            wfx = WAVEFORMATEX(
                wFormatTag=1,  # WAVE_FORMAT_PCM
                nChannels=CHANNELS,
                nSamplesPerSec=SAMPLE_RATE,
                nAvgBytesPerSec=SAMPLE_RATE * BYTES_PER_FRAME,
                nBlockAlign=BYTES_PER_FRAME,
                wBitsPerSample=BITS_PER_SAMPLE,
                cbSize=0,
            )
            hr = _vtable_call(
                audio_client,
                3,  # Initialize
                ctypes.HRESULT,
                [
                    ctypes.c_int,
                    ctypes.c_uint32,
                    ctypes.c_int64,
                    ctypes.c_int64,
                    ctypes.POINTER(WAVEFORMATEX),
                    ctypes.c_void_p,
                ],
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                1000000,  # 100ms
                0,
                ctypes.byref(wfx),
                None,
            )
            if hr < 0:
                raise OSError(f"IAudioClient.Initialize failed: 0x{hr & 0xFFFFFFFF:08X}")

            event_handle = kernel32.CreateEventW(None, False, False, None)
            hr = _vtable_call(audio_client, 13, ctypes.HRESULT, [wintypes.HANDLE], event_handle)
            if hr < 0:
                raise OSError(f"SetEventHandle failed: 0x{hr & 0xFFFFFFFF:08X}")

            capture_client = ctypes.c_void_p()
            hr = _vtable_call(
                audio_client,
                14,  # GetService
                ctypes.HRESULT,
                [ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)],
                ctypes.byref(IID_IAudioCaptureClient),
                ctypes.byref(capture_client),
            )
            if hr < 0:
                raise OSError(f"GetService(IAudioCaptureClient) failed: 0x{hr & 0xFFFFFFFF:08X}")

            hr = _vtable_call(audio_client, 10, ctypes.HRESULT, [])  # Start
            if hr < 0:
                raise OSError(f"IAudioClient.Start failed: 0x{hr & 0xFFFFFFFF:08X}")

            self.mode = "app_loopback"
            self._ready.set()

            with wave.open(str(self.out_wav), "wb") as wf:
                wf.setnchannels(CHANNELS)
                wf.setsampwidth(BITS_PER_SAMPLE // 8)
                wf.setframerate(SAMPLE_RATE)

                start_t = time.monotonic()
                frames_written = 0
                block_frames = SAMPLE_RATE // 50  # 20ms

                while not self._stop.is_set():
                    kernel32.WaitForSingleObject(event_handle, 20)
                    packet_frames = ctypes.c_uint32(0)
                    got_any = False
                    while True:
                        hr = _vtable_call(
                            capture_client,
                            5,  # GetNextPacketSize
                            ctypes.HRESULT,
                            [ctypes.POINTER(ctypes.c_uint32)],
                            ctypes.byref(packet_frames),
                        )
                        if hr < 0 or packet_frames.value == 0:
                            break
                        data_ptr = ctypes.c_void_p()
                        num_frames = ctypes.c_uint32(0)
                        flags = ctypes.c_uint32(0)
                        hr = _vtable_call(
                            capture_client,
                            3,  # GetBuffer
                            ctypes.HRESULT,
                            [
                                ctypes.POINTER(ctypes.c_void_p),
                                ctypes.POINTER(ctypes.c_uint32),
                                ctypes.POINTER(ctypes.c_uint32),
                                ctypes.c_void_p,
                                ctypes.c_void_p,
                            ],
                            ctypes.byref(data_ptr),
                            ctypes.byref(num_frames),
                            ctypes.byref(flags),
                            None,
                            None,
                        )
                        if hr < 0:
                            break
                        n = num_frames.value
                        if n > 0:
                            got_any = True
                            if flags.value & AUDCLNT_BUFFERFLAGS_SILENT:
                                wf.writeframes(b"\x00" * (n * BYTES_PER_FRAME))
                            else:
                                raw = ctypes.string_at(data_ptr.value, n * BYTES_PER_FRAME)
                                wf.writeframes(raw)
                            frames_written += n
                        _vtable_call(capture_client, 4, ctypes.HRESULT, [ctypes.c_uint32], n)

                    if not got_any:
                        expected = int((time.monotonic() - start_t) * SAMPLE_RATE)
                        missing = expected - frames_written
                        if missing >= block_frames:
                            wf.writeframes(b"\x00" * (missing * BYTES_PER_FRAME))
                            frames_written += missing

            _vtable_call(audio_client, 11, ctypes.HRESULT, [])  # Stop
        finally:
            if event_handle:
                kernel32.CloseHandle(event_handle)
            if capture_client and capture_client.value:
                _vtable_call(capture_client, 2, ctypes.c_ulong, [])
            if audio_client and audio_client.value:
                _vtable_call(audio_client, 2, ctypes.c_ulong, [])
            ole32.CoUninitialize()
            self._handler = None

    def _run_system_loopback(self) -> None:
        p = pyaudio.PyAudio()
        try:
            wasapi_info = p.get_host_api_info_by_type(pyaudio.paWASAPI)
            default_speakers = p.get_device_info_by_index(wasapi_info["defaultOutputDevice"])
            if not default_speakers.get("isLoopbackDevice"):
                for loopback in p.get_loopback_device_info_generator():
                    if default_speakers["name"] in loopback["name"]:
                        default_speakers = loopback
                        break

            rate = int(default_speakers["defaultSampleRate"])
            ch = int(default_speakers["maxInputChannels"])
            bpf = ch * 2
            stream = p.open(
                format=pyaudio.paInt16,
                channels=ch,
                rate=rate,
                frames_per_buffer=1024,
                input=True,
                input_device_index=default_speakers["index"],
            )
            self.mode = "system_loopback"
            self._ready.set()
            with wave.open(str(self.out_wav), "wb") as wf:
                wf.setnchannels(ch)
                wf.setsampwidth(2)
                wf.setframerate(rate)
                while not self._stop.is_set():
                    data = stream.read(1024, exception_on_overflow=False)
                    wf.writeframes(data)
            stream.stop_stream()
            stream.close()
        finally:
            p.terminate()


class MicAudioRecorder:
    """Captures the default microphone input to a WAV file."""

    def __init__(self, out_wav: Path):
        self.out_wav = out_wav
        self.active = False
        self.error = ""
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._thread: threading.Thread | None = None
        self._handler = None

    def start(self, timeout: float = 3.0) -> bool:
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        self._ready.wait(timeout=timeout)
        return self.active

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=5.0)

    def _run(self) -> None:
        p = pyaudio.PyAudio()
        try:
            dev = p.get_default_input_device_info()
            rate = int(dev.get("defaultSampleRate", 48000))
            ch = min(2, max(1, int(dev.get("maxInputChannels", 1))))
            stream = p.open(
                format=pyaudio.paInt16,
                channels=ch,
                rate=rate,
                frames_per_buffer=1024,
                input=True,
                input_device_index=dev["index"],
            )
            self.active = True
            self._ready.set()
            with wave.open(str(self.out_wav), "wb") as wf:
                wf.setnchannels(ch)
                wf.setsampwidth(2)
                wf.setframerate(rate)
                while not self._stop.is_set():
                    data = stream.read(1024, exception_on_overflow=False)
                    wf.writeframes(data)
            stream.stop_stream()
            stream.close()
        except Exception as e:
            self.error = str(e)
            self.active = False
            self._ready.set()
        finally:
            p.terminate()
