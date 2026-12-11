"""Analysis kinds run by the task runner (tasks.py). Importing this package registers them."""

from __future__ import annotations

import os

from . import audio as audio  # noqa: F401 - registers audio
from . import compare as compare  # noqa: F401 - registers compare
from . import frames as frames  # noqa: F401 - registers frames
from . import scan as scan  # noqa: F401 - registers scan
from . import style as style  # noqa: F401 - registers style
from . import sync as sync  # noqa: F401 - registers sync
from . import track as track  # noqa: F401 - registers track

if os.environ.get("AULVE_ENGINE_DEBUG") == "1":
    from . import debug as debug  # noqa: F401 - registers debug.wait for tests
