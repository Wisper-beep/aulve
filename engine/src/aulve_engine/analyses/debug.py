"""``debug.wait``: a slow, resumable task for testing progress, cancel and resume end to end.

Registered only when ``AULVE_ENGINE_DEBUG=1`` (the e2e tests set it).
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

from ..errors import AulveError
from ..tasks import AnalysisKind, AnalysisOutput, TaskContext, register


def _run(ctx: TaskContext, _path: Path, params: dict[str, Any]) -> AnalysisOutput:
    steps = int(params["steps"])
    state_file = ctx.work_dir / "state.json"
    try:
        done = int(json.loads(state_file.read_text(encoding="utf-8"))["done"])
    except (OSError, ValueError, KeyError):
        done = 0
    resumed_from = done
    ctx.progress(done / steps, f"step {done}/{steps}")
    for i in range(done, steps):
        time.sleep(float(params["seconds"]) / steps)
        if params["fail"] and i + 1 == steps // 2:
            raise AulveError("E_DEBUG_FAIL", "debug.wait failed on purpose", "Run it with fail=false.")
        state_file.write_text(json.dumps({"done": i + 1}), encoding="utf-8")
        ctx.progress((i + 1) / steps, f"step {i + 1}/{steps}")
    return AnalysisOutput(summary={"steps": steps, "resumedFrom": resumed_from}, detail={"note": "debug"})


def _validate(params: dict[str, Any]) -> None:
    if not (isinstance(params["steps"], int) and 1 <= params["steps"] <= 10_000):
        raise AulveError("E_TASK_BAD_PARAMS", "debug.wait steps must be an integer from 1 to 10000")


KIND = register(
    AnalysisKind(
        name="debug.wait",
        schema="aulve.debug-wait/1",
        version=1,
        defaults={"seconds": 2.0, "steps": 20, "fail": False},
        run=_run,
        validate=_validate,
        title="Debug wait",
    )
)
