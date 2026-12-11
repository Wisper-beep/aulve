"""Analysis tasks: run in the background, report progress, can be cancelled and resumed, cached.

docs/01-DESIGN.md section 7, output conventions. Every analysis (scan, audio, frames, ...) is an
``AnalysisKind``. ``TaskRunner`` runs them on a small thread pool so the JSON-RPC loop stays free
for quick requests, and reports each change as a ``task.update`` notification.

- Cache: one JSON per (media content fingerprint, kind, parameters, versions) in
  ``<outDir>/<fingerprint>/``, named by ``result_name``: ``<kind>`` for the default parameters or
  ``<kind>-<hash>``, then the kind's version and the versions of the kinds it needs
  (``scan.v1.json``, ``sync.v1.audio3.scan1.json``). The file holds the summary first and the
  detail after it. A repeat request returns it without running; a new version writes a new file and
  leaves the old one, which a brief may refer to.
- The same request while one is queued or running joins that task instead of starting another.
- Cancel: the task stops at its next ``ctx.progress()`` / ``ctx.check()``.
- Resume: ``ctx.work_dir`` survives a cancel or failure (it is removed after success), so a kind
  can keep partial work there and continue from it the next time.
- Needs: a kind can name other kinds it reads (``needs``). Starting it starts (or joins, or takes
  from the cache) each of them with its default parameters, as tasks of their own; the task waits,
  queued, until they are done and then reads their result files from ``ctx.inputs``. It fails if one
  of them fails or is cancelled. Cancelling the waiting task leaves them running (their results are
  cached and useful by themselves).
  ``needs`` may also be a function of the parameters and the media file, for kinds where only some
  requests read another kind (a contact sheet picked by motion needs scan; one picked evenly does
  not; the edit style of media without an audio stream does without audio).
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import secrets
import shutil
import sys
import threading
import time
import traceback
from collections import OrderedDict
from collections.abc import Callable, Mapping
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import __version__
from .errors import AulveError
from .media import fingerprint

#: Bump to rebuild every cached analysis (each kind also has its own version).
TASKS_VERSION = 1
#: Finished tasks kept in memory for status queries.
KEEP_FINISHED = 200
#: Progress notifications per task are sent at most this often (state changes always are).
PROGRESS_INTERVAL = 0.1

TERMINAL = ("done", "failed", "cancelled")


class Cancelled(Exception):
    """Raised inside a task by ``ctx.progress()`` / ``ctx.check()`` once it has been cancelled."""


@dataclass
class AnalysisOutput:
    #: A few key numbers, returned to the caller and written first in the result file.
    summary: dict[str, Any]
    #: Everything else, written after the summary; read on demand from the file.
    detail: dict[str, Any] = field(default_factory=dict)
    #: Extra files the analysis wrote (images, binary data): name -> path relative to the cache folder.
    files: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class AnalysisKind:
    name: str
    #: Schema id of the result file, e.g. "aulve.scan/1".
    schema: str
    #: Bump when the output changes, so cached results are rebuilt.
    version: int
    #: Every parameter with its default. Requests may only use these keys.
    defaults: Mapping[str, Any]
    run: Callable[[TaskContext, Path, dict[str, Any]], AnalysisOutput]
    #: Optional check of the merged parameters; raise AulveError("E_TASK_BAD_PARAMS", ...) to refuse.
    validate: Callable[[dict[str, Any]], None] | None = None
    #: Short human label, e.g. "Cuts and motion".
    title: str = ""
    #: Kinds whose default-parameter results this one reads (``ctx.inputs``); they run first. A function
    #: of the merged parameters when only some requests need them (frames picked by motion need scan).
    needs: tuple[str, ...] | Callable[[Mapping[str, Any]], tuple[str, ...]] = ()

    def needs_for(self, params: Mapping[str, Any], path: Path | None = None) -> tuple[str, ...]:
        return tuple(self.needs(params, path)) if callable(self.needs) else self.needs


REGISTRY: dict[str, AnalysisKind] = {}


def register(kind: AnalysisKind) -> AnalysisKind:
    REGISTRY[kind.name] = kind
    return kind


def _canonical(params: Mapping[str, Any]) -> str:
    return json.dumps(params, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def normalize_params(kind: AnalysisKind, given: Mapping[str, Any] | None) -> dict[str, Any]:
    given = dict(given or {})
    unknown = sorted(set(given) - set(kind.defaults))
    if unknown:
        raise AulveError(
            "E_TASK_BAD_PARAMS",
            f"Unknown parameter(s) for {kind.name}: {', '.join(unknown)}",
            f"Parameters of {kind.name}: {', '.join(sorted(kind.defaults)) or '(none)'}.",
        )
    params = {**kind.defaults, **given}
    for key, default in kind.defaults.items():
        value = params[key]
        if default is None or value is None:
            continue
        ok = (
            isinstance(value, bool)
            if isinstance(default, bool)
            else (isinstance(value, (int, float)) and not isinstance(value, bool))
            if isinstance(default, (int, float))
            else isinstance(value, type(default))
        )
        if not ok:
            raise AulveError(
                "E_TASK_BAD_PARAMS",
                f"{kind.name}.{key} must be a {type(default).__name__}, got {value!r}",
                f"The default is {default!r}.",
            )
        if isinstance(default, float) and isinstance(value, int):
            params[key] = float(value)  # 15 and 15.0 are the same request (and cache entry)
    if kind.validate:
        kind.validate(params)
    return params


def result_name(kind: AnalysisKind, params: Mapping[str, Any], needs: Mapping[str, int] | None = None) -> str:
    """The cache file of a request: ``<kind>`` for the default parameters or ``<kind>-<hash>``, then the
    kind's version and the versions of the kinds it was made from, e.g. ``scan.v1.json``,
    ``frames-3f2a9c01de.v1.scan1.json``, ``sync.v1.audio3.scan1.json``.

    A new version writes a new file and leaves the old one: a brief that refers to a result keeps
    reading the version it was sent with (docs/01-DESIGN.md section 7)."""
    stem = kind.name
    if _canonical(params) != _canonical(kind.defaults):
        stem += "-" + hashlib.blake2b(_canonical(params).encode(), digest_size=5).hexdigest()
    tag = f"v{kind.version}" + "".join(f".{name}{version}" for name, version in sorted((needs or {}).items()))
    return f"{stem}.{tag}.json"


def _finite(value: Any) -> Any:
    """NaN and infinities as null, everywhere in the value."""
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {k: _finite(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_finite(v) for v in value]
    return value


def _dumps(data: Any) -> str:
    """Strict JSON: Python writes NaN and Infinity, which JSON (and the app's parser) does not allow."""
    try:
        return json.dumps(data, ensure_ascii=False, indent=1, allow_nan=False)
    except ValueError:
        return json.dumps(_finite(data), ensure_ascii=False, indent=1, allow_nan=False)


def _write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(_dumps(data) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _needs_versions(needs: tuple[str, ...], registry: Mapping[str, AnalysisKind]) -> dict[str, int]:
    """A result is stale once a kind it was made from changes."""
    return {name: registry[name].version for name in needs if name in registry}


def _read_result(
    path: Path, kind: AnalysisKind, fp: str, params: Mapping[str, Any], needs: Mapping[str, int] | None = None
) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if (
        isinstance(data, dict)
        and data.get("schema") == kind.schema
        and data.get("fingerprint") == fp
        and data.get("tasksVersion") == TASKS_VERSION
        and data.get("kindVersion") == kind.version
        and _canonical(data.get("params") or {}) == _canonical(params)
        and (data.get("needs") or {}) == dict(needs or {})
        and all((path.parent / rel).is_file() for rel in (data.get("files") or {}).values())
    ):
        return data
    return None


def _result_of(data: Mapping[str, Any], path: Path) -> dict[str, Any]:
    """What callers get: the summary and where the detail is (absolute paths)."""
    folder = path.parent
    return {
        "summary": data.get("summary", {}),
        "file": str(path),
        "files": {name: str(folder / rel) for name, rel in (data.get("files") or {}).items()},
    }


class TaskContext:
    """What a running analysis uses to report progress, notice a cancel, and keep files."""

    def __init__(
        self,
        task: Task,
        folder: Path,
        work_dir: Path,
        on_progress: Callable[[], None],
        inputs: Mapping[str, Path] | None = None,
    ) -> None:
        self._task = task
        #: The media's cache folder (``<outDir>/<fingerprint>/``); put extra files here.
        self.folder = folder
        #: Survives cancel and failure, removed after success: keep partial work here to resume.
        self.work_dir = work_dir
        #: The result file of each kind in ``needs`` (default parameters, same media).
        self.inputs: dict[str, Path] = dict(inputs or {})
        self._on_progress = on_progress

    @property
    def cancelled(self) -> bool:
        return self._task.cancel_event.is_set()

    def check(self) -> None:
        if self._task.cancel_event.is_set():
            raise Cancelled

    def progress(self, fraction: float | None, message: str | None = None) -> None:
        """Report progress (0-1, or None when unknown) and stop here if the task was cancelled."""
        self.check()
        if fraction is not None:
            fraction = min(1.0, max(0.0, float(fraction)))
        self._task.progress = {"fraction": fraction, "message": message}
        self._on_progress()


@dataclass
class Task:
    id: str
    kind: AnalysisKind
    params: dict[str, Any]
    path: Path
    folder: Path
    result_path: Path
    key: str
    meta: dict[str, Any]
    state: str = "queued"
    progress: dict[str, Any] = field(default_factory=lambda: {"fraction": None, "message": None})
    cached: bool = False
    created_at: int = field(default_factory=lambda: int(time.time() * 1000))
    started_at: int | None = None
    finished_at: int | None = None
    result: dict[str, Any] | None = None
    error: dict[str, Any] | None = None
    cancel_event: threading.Event = field(default_factory=threading.Event)
    future: Future[None] | None = None
    last_notified: float = 0.0
    fp: str = ""
    #: What this task needs (``kind.needs_for(params)``), the tasks of those it waits for (id -> kind
    #: name), and the result files of those done.
    needs: tuple[str, ...] = ()
    waiting: dict[str, str] = field(default_factory=dict)
    inputs: dict[str, Path] = field(default_factory=dict)

    def snapshot(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "taskId": self.id,
            "kind": self.kind.name,
            "title": self.kind.title or self.kind.name,
            "params": self.params,
            "meta": self.meta,
            "state": self.state,
            "progress": dict(self.progress),
            "cached": self.cached,
            "createdAt": self.created_at,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
        }
        if self.result is not None:
            out["result"] = self.result
        if self.error is not None:
            out["error"] = self.error
        return out


def default_workers() -> int:
    configured = os.environ.get("AULVE_ENGINE_WORKERS")
    if configured and configured.isdigit() and int(configured) > 0:
        return int(configured)
    return max(1, min(3, (os.cpu_count() or 2) // 2))


class TaskRunner:
    def __init__(
        self,
        notify: Callable[[dict[str, Any]], None],
        workers: int | None = None,
        registry: Mapping[str, AnalysisKind] | None = None,
    ) -> None:
        self._notify = notify
        self._registry = registry if registry is not None else REGISTRY
        self._pool = ThreadPoolExecutor(max_workers=workers or default_workers(), thread_name_prefix="aulve-task")
        self._lock = threading.Lock()
        self._tasks: OrderedDict[str, Task] = OrderedDict()
        self._active: dict[str, Task] = {}  # key -> queued or running task
        self._waiters: dict[str, list[Task]] = {}  # task id -> tasks waiting for it

    # -- requests ---------------------------------------------------------------------------------

    def start(
        self,
        kind_name: str,
        path: str,
        out_dir: str,
        params: Mapping[str, Any] | None = None,
        meta: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        kind = self._registry.get(kind_name)
        if kind is None:
            raise AulveError(
                "E_TASK_UNKNOWN_KIND",
                f"No analysis called {kind_name!r}",
                f"Available: {', '.join(sorted(self._registry)) or '(none)'}.",
            )
        merged = normalize_params(kind, params)
        media = Path(path)
        if not media.is_file():
            raise AulveError(
                "E_MEDIA_NOT_FOUND", f"Media file not found: {media}", "Check the path, or relink the media."
            )
        fp = fingerprint(media)
        folder = Path(out_dir) / fp
        key = f"{Path(out_dir).resolve()}|{fp}|{kind.name}|{_canonical(merged)}"
        needs = kind.needs_for(merged, media)
        missing = [name for name in needs if name not in self._registry]
        if missing:
            raise AulveError("E_TASK_UNKNOWN_KIND", f"{kind.name} needs {', '.join(missing)}, which is not available")
        result_path = folder / result_name(kind, merged, _needs_versions(needs, self._registry))

        with self._lock:
            running = self._active.get(key)
            if running is not None:
                return running.snapshot()
            task = Task(
                id=f"t-{secrets.token_hex(4)}",
                kind=kind,
                params=merged,
                path=media,
                folder=folder,
                result_path=result_path,
                key=key,
                meta=dict(meta or {}),
                fp=fp,
                needs=needs,
            )
            cached = _read_result(result_path, kind, fp, merged, _needs_versions(needs, self._registry))
            if cached is not None:
                task.state, task.cached = "done", True
                task.started_at = task.finished_at = task.created_at
                task.result = _result_of(cached, result_path)
                task.progress = {"fraction": 1.0, "message": None}
                self._remember(task)
            else:
                self._remember(task)
                self._active[key] = task
                if needs:
                    task.progress = {"fraction": None, "message": f"waiting for {', '.join(needs)}"}
                else:
                    task.future = self._pool.submit(self._run, task, fp)
        self._send(task, force=True)
        if task.state == "queued" and needs:
            self._start_needs(task, path, out_dir, meta)
        return task.snapshot()

    def _start_needs(self, task: Task, path: str, out_dir: str, meta: Mapping[str, Any] | None) -> None:
        """Start (or join) each kind the task needs, then run it once they are all done."""
        snapshots: list[dict[str, Any]] = []
        try:
            for name in task.needs:
                snapshots.append(self.start(name, path, out_dir, None, meta))
        except AulveError as e:
            with self._lock:
                if task.state == "queued":
                    task.error = e.to_json()
                    self._finish(task, "failed")
            self._send(task, force=True)
            return
        with self._lock:
            if task.state != "queued":  # cancelled meanwhile
                return
            for snap in snapshots:
                need = self._tasks.get(snap["taskId"])
                if need is not None and need.state not in TERMINAL:
                    task.waiting[need.id] = need.kind.name
                    self._waiters.setdefault(need.id, []).append(task)
                elif need is not None:  # finished meanwhile
                    self._needs_finished(task, need.kind.name, need.state, need.result, need.error)
                else:  # forgotten already: its snapshot says how it ended
                    self._needs_finished(task, snap["kind"], snap["state"], snap.get("result"), snap.get("error"))
            self._maybe_submit(task)
        self._send(task, force=True)

    def _needs_finished(
        self, task: Task, name: str, state: str, result: Mapping[str, Any] | None, error: Mapping[str, Any] | None
    ) -> None:
        """Call with the lock held: one needed kind ended."""
        if task.state != "queued":
            return
        if state == "done" and result and result.get("file"):
            task.inputs[name] = Path(str(result["file"]))
            return
        task.error = {
            "code": "E_TASK_NEEDS",
            "message": f"{task.kind.name} needs {name}, which "
            + ("was cancelled" if state == "cancelled" else f"failed: {(error or {}).get('message', 'unknown error')}"),
            "hint": (error or {}).get("hint") or f"Run {name} by itself to see why.",
            "needs": {"kind": name, "error": dict(error) if error else None},
        }
        self._finish(task, "failed")

    def _maybe_submit(self, task: Task) -> None:
        """Call with the lock held: run the task once every kind it needs has a result."""
        if task.state == "queued" and task.future is None and all(n in task.inputs for n in task.needs):
            if task.cancel_event.is_set():
                self._finish(task, "cancelled")
                return
            task.progress = {"fraction": None, "message": None}
            task.future = self._pool.submit(self._run, task, task.fp)

    def _wake_waiters(self, finished: Task) -> None:
        """After a task ended: let the tasks waiting for it go on (or fail)."""
        with self._lock:
            waiters = self._waiters.pop(finished.id, [])
            for w in waiters:
                w.waiting.pop(finished.id, None)
                self._needs_finished(w, finished.kind.name, finished.state, finished.result, finished.error)
                self._maybe_submit(w)
        for w in waiters:
            self._send(w, force=True)

    def status(self, task_id: str) -> dict[str, Any]:
        with self._lock:
            task = self._tasks.get(task_id)
            if task is None:
                raise AulveError(
                    "E_TASK_NOT_FOUND",
                    f"No task {task_id!r}",
                    "Tasks are forgotten when the engine restarts; start the analysis again (results are cached).",
                )
            return task.snapshot()

    def list(self) -> dict[str, Any]:
        with self._lock:
            return {"tasks": [t.snapshot() for t in self._tasks.values()]}

    def cancel(self, task_id: str) -> dict[str, Any]:
        with self._lock:
            task = self._tasks.get(task_id)
            if task is None:
                raise AulveError("E_TASK_NOT_FOUND", f"No task {task_id!r}", "It may have finished long ago.")
            if task.state in TERMINAL:
                return task.snapshot()
            task.cancel_event.set()
            if task.state == "queued" and task.future is not None and task.future.cancel():
                self._finish(task, "cancelled")
            elif task.state == "queued" and task.future is None:  # waiting for what it needs
                for need_id in task.waiting:
                    if task in self._waiters.get(need_id, []):
                        self._waiters[need_id].remove(task)
                task.waiting.clear()
                self._finish(task, "cancelled")
        if task.state == "cancelled":
            self._send(task, force=True)
            self._wake_waiters(task)
        return task.snapshot()

    def shutdown(self) -> None:
        with self._lock:
            for task in self._active.values():
                task.cancel_event.set()
        self._pool.shutdown(wait=False, cancel_futures=True)

    # -- internals --------------------------------------------------------------------------------

    def _remember(self, task: Task) -> None:
        self._tasks[task.id] = task
        finished = [t for t in self._tasks.values() if t.state in TERMINAL]
        for old in finished[: max(0, len(finished) - KEEP_FINISHED)]:
            del self._tasks[old.id]

    def _finish(self, task: Task, state: str) -> None:
        """Call with the lock held."""
        task.state = state
        task.finished_at = int(time.time() * 1000)
        if self._active.get(task.key) is task:
            del self._active[task.key]

    def _send(self, task: Task, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - task.last_notified < PROGRESS_INTERVAL:
            return
        task.last_notified = now
        try:
            self._notify(task.snapshot())
        except Exception:  # noqa: BLE001 - a broken pipe must not kill the task
            traceback.print_exc(file=sys.stderr)

    def _run(self, task: Task, fp: str) -> None:
        kind = task.kind
        work_dir = task.folder / ".partial" / task.result_path.stem
        with self._lock:
            if task.cancel_event.is_set():
                self._finish(task, "cancelled")
                cancelled_early = True
            else:
                task.state = "running"
                task.started_at = int(time.time() * 1000)
                cancelled_early = False
        self._send(task, force=True)
        if cancelled_early:
            self._wake_waiters(task)
            return
        try:
            work_dir.mkdir(parents=True, exist_ok=True)
            ctx = TaskContext(task, task.folder, work_dir, lambda: self._send(task), task.inputs)
            output = kind.run(ctx, task.path, dict(task.params))
            data = {
                "schema": kind.schema,
                "fingerprint": fp,
                "tasksVersion": TASKS_VERSION,
                "kindVersion": kind.version,
                "engine": __version__,
                "params": task.params,
                **({"needs": _needs_versions(task.needs, self._registry)} if task.needs else {}),
                "summary": output.summary,
                "files": output.files,
                **output.detail,
            }
            _write_json(task.result_path, data)
            shutil.rmtree(work_dir, ignore_errors=True)
            with self._lock:
                task.result = _result_of(data, task.result_path)
                task.progress = {"fraction": 1.0, "message": None}
                self._finish(task, "done")
        except Cancelled:
            with self._lock:
                self._finish(task, "cancelled")
        except AulveError as e:
            with self._lock:
                task.error = e.to_json()
                self._finish(task, "failed")
        except Exception as e:  # noqa: BLE001 - report every failure
            traceback.print_exc(file=sys.stderr)
            with self._lock:
                task.error = {
                    "code": "E_TASK_FAILED",
                    "message": f"{kind.name} failed: {e!r}",
                    "hint": "See the engine log for details.",
                }
                self._finish(task, "failed")
        self._send(task, force=True)
        self._wake_waiters(task)
