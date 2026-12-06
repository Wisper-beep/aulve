"""Health report used by the desktop app after it starts the engine."""

from __future__ import annotations

import os
import platform
import sys
from typing import Any

from . import PROTOCOL_VERSION, __version__


def health() -> dict[str, Any]:
    return {
        "ok": True,
        "engine": "aulve-engine",
        "version": __version__,
        "protocol": PROTOCOL_VERSION,
        "python": platform.python_version(),
        "implementation": platform.python_implementation(),
        "platform": sys.platform,
        "machine": platform.machine(),
        "executable": sys.executable,
        "pid": os.getpid(),
        "encoding": {"filesystem": sys.getfilesystemencoding(), "utf8_mode": bool(sys.flags.utf8_mode)},
    }
