"""Make the pip-installed NVIDIA CUDA/cuDNN DLLs visible to onnxruntime-gpu (Windows)."""
import os
import site
import sys
from pathlib import Path


def setup_cuda_dlls() -> list[str]:
    added = []
    roots = [Path(p) / "nvidia" for p in site.getsitepackages()]
    for root in roots:
        if not root.exists():
            continue
        for bindir in root.glob("**/bin"):
            if any(bindir.glob("*.dll")):
                os.environ["PATH"] = str(bindir) + os.pathsep + os.environ.get("PATH", "")
                if hasattr(os, "add_dll_directory"):
                    os.add_dll_directory(str(bindir))
                added.append(str(bindir))
        for bindir in root.glob("**/bin/x86_64"):
            if any(bindir.glob("*.dll")):
                os.environ["PATH"] = str(bindir) + os.pathsep + os.environ.get("PATH", "")
                if hasattr(os, "add_dll_directory"):
                    os.add_dll_directory(str(bindir))
                added.append(str(bindir))
    return added
