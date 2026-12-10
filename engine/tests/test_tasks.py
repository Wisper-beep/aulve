"""Background analysis tasks: progress, cache, joining, cancel, resume, failures."""

from __future__ import annotations

import io
import json
import re
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from aulve_engine import tasks
from aulve_engine.analyses import debug
from aulve_engine.errors import AulveError
from aulve_engine.rpc import APP_ERROR, RpcServer
from aulve_engine.tasks import AnalysisKind, AnalysisOutput, TaskContext, TaskRunner


@pytest.fixture()
def media(tmp_path: Path) -> Path:
    path = tmp_path / "素材 a.webm"
    path.write_bytes(b"not really a video, the runner only fingerprints it" * 100)
    return path


class Recorder:
    def __init__(self) -> None:
        self.updates: list[dict[str, Any]] = []
        self._cond = threading.Condition()

    def __call__(self, snapshot: dict[str, Any]) -> None:
        with self._cond:
            self.updates.append(snapshot)
            self._cond.notify_all()

    def wait(self, task_id: str, ok: Callable[[dict[str, Any]], bool], timeout: float = 10) -> dict[str, Any]:
        end = time.monotonic() + timeout
        with self._cond:
            while True:
                for u in reversed(self.updates):
                    if u["taskId"] == task_id and ok(u):
                        return u
                left = end - time.monotonic()
                if left <= 0:
                    raise AssertionError(f"no matching update for {task_id}: {self.updates[-3:]}")
                self._cond.wait(left)

    def final(self, task_id: str) -> dict[str, Any]:
        return self.wait(task_id, lambda u: u["state"] in tasks.TERMINAL)

    def states(self, task_id: str) -> list[str]:
        out: list[str] = []
        for u in self.updates:
            if u["taskId"] == task_id and (not out or out[-1] != u["state"]):
                out.append(u["state"])
        return out


def _counting_kind(calls: list[dict[str, Any]], **overrides: Any) -> AnalysisKind:
    def run(ctx: TaskContext, path: Path, params: dict[str, Any]) -> AnalysisOutput:
        calls.append(params)
        for i in range(5):
            ctx.progress((i + 1) / 5, f"{i + 1}/5")
        (ctx.folder / "count-sheet.txt").write_text("sheet", encoding="utf-8")
        return AnalysisOutput(
            summary={"n": params["n"], "name": path.name},
            detail={"items": list(range(params["n"]))},
            files={"sheet": "count-sheet.txt"},
        )

    return AnalysisKind(
        **{
            "name": "count",
            "schema": "aulve.count/1",
            "version": 1,
            "defaults": {"n": 3, "label": "x", "fine": False, "ratio": 0.5},
            "run": run,
            "title": "Count",
            **overrides,
        }
    )


def _runner(rec: Recorder, *kinds: AnalysisKind, workers: int = 2) -> TaskRunner:
    return TaskRunner(rec, workers=workers, registry={k.name: k for k in kinds})


def test_runs_in_the_background_and_writes_summary_then_detail(media: Path, tmp_path: Path) -> None:
    rec, calls = Recorder(), []
    runner = _runner(rec, _counting_kind(calls))
    out = tmp_path / "analysis" / "m1"
    started = runner.start("count", str(media), str(out), {}, {"media": "m1"})
    assert started["state"] in ("queued", "running", "done")
    done = rec.final(started["taskId"])
    assert done["state"] == "done" and done["cached"] is False
    assert done["meta"] == {"media": "m1"}
    assert done["result"]["summary"] == {"n": 3, "name": "素材 a.webm"}
    assert done["progress"]["fraction"] == 1.0
    assert rec.states(started["taskId"])[0] == "queued"
    assert rec.states(started["taskId"])[-2:] == ["running", "done"]

    file = Path(done["result"]["file"])
    assert file.name == "count.v1.json" and file.parent.parent == out
    data = json.loads(file.read_text(encoding="utf-8"))
    keys = list(data)
    assert keys.index("summary") < keys.index("items")  # summary first, detail after
    assert data["items"] == [0, 1, 2] and data["params"] == {"n": 3, "label": "x", "fine": False, "ratio": 0.5}
    assert Path(done["result"]["files"]["sheet"]).read_text(encoding="utf-8") == "sheet"
    assert not (file.parent / ".partial" / "count").exists()  # work dir removed after success


def test_repeat_request_comes_from_the_cache(media: Path, tmp_path: Path) -> None:
    rec, calls = Recorder(), []
    runner = _runner(rec, _counting_kind(calls))
    first = rec.final(runner.start("count", str(media), str(tmp_path), {"n": 2})["taskId"])
    again = runner.start("count", str(media), str(tmp_path), {"n": 2})
    assert again["state"] == "done" and again["cached"] is True
    assert again["result"] == first["result"]
    assert len(calls) == 1

    # Other parameters: another file (<kind>-<hash>.v<version>.json); defaults: <kind>.v<version>.json.
    other = rec.final(runner.start("count", str(media), str(tmp_path), {"n": 4, "ratio": 1})["taskId"])
    assert re.fullmatch(r"count-[0-9a-f]{10}\.v1\.json", Path(other["result"]["file"]).name)
    assert Path(other["result"]["file"]) != Path(first["result"]["file"])
    assert len(calls) == 2


def test_cache_is_rebuilt_when_the_kind_changes_or_a_file_is_missing(media: Path, tmp_path: Path) -> None:
    rec, calls = Recorder(), []
    old = rec.final(_runner(rec, _counting_kind(calls)).start("count", str(media), str(tmp_path))["taskId"])
    newer = _runner(rec, _counting_kind(calls, version=2))
    fresh = rec.final(newer.start("count", str(media), str(tmp_path))["taskId"])
    assert fresh["cached"] is False
    # The new version is a new file; the old one stays as it was (a brief may refer to it).
    assert Path(fresh["result"]["file"]).name == "count.v2.json"
    assert Path(old["result"]["file"]).name == "count.v1.json" and Path(old["result"]["file"]).is_file()
    done = newer.start("count", str(media), str(tmp_path))
    assert done["cached"] is True
    Path(done["result"]["files"]["sheet"]).unlink()
    assert rec.final(newer.start("count", str(media), str(tmp_path))["taskId"])["cached"] is False
    assert len(calls) == 3


def test_same_request_joins_the_running_task(media: Path, tmp_path: Path) -> None:
    rec, gate = Recorder(), threading.Event()

    def slow(ctx: TaskContext, _path: Path, _params: dict[str, Any]) -> AnalysisOutput:
        gate.wait(5)
        ctx.progress(1)
        return AnalysisOutput(summary={})

    runner = _runner(rec, AnalysisKind("slow", "aulve.slow/1", 1, {}, slow))
    a = runner.start("slow", str(media), str(tmp_path))
    b = runner.start("slow", str(media), str(tmp_path))
    assert a["taskId"] == b["taskId"]
    gate.set()
    rec.final(a["taskId"])
    assert len(runner.list()["tasks"]) == 1


def test_bad_requests(media: Path, tmp_path: Path) -> None:
    runner = _runner(Recorder(), _counting_kind([]))
    with pytest.raises(AulveError) as e:
        runner.start("nope", str(media), str(tmp_path))
    assert e.value.code == "E_TASK_UNKNOWN_KIND" and "count" in (e.value.hint or "")
    for params in ({"m": 1}, {"n": "3"}, {"fine": 1}, {"label": 2}, {"n": True}):
        with pytest.raises(AulveError) as e:
            runner.start("count", str(media), str(tmp_path), params)
        assert e.value.code == "E_TASK_BAD_PARAMS", params
    with pytest.raises(AulveError) as e:
        runner.start("count", str(tmp_path / "missing.webm"), str(tmp_path))
    assert e.value.code == "E_MEDIA_NOT_FOUND"
    with pytest.raises(AulveError) as e:
        runner.status("t-unknown")
    assert e.value.code == "E_TASK_NOT_FOUND"


def test_cancel_keeps_partial_work_and_the_next_run_resumes(media: Path, tmp_path: Path) -> None:
    rec = Recorder()
    runner = _runner(rec, debug.KIND)
    params = {"seconds": 2.0, "steps": 40}
    task = runner.start("debug.wait", str(media), str(tmp_path), params)
    rec.wait(task["taskId"], lambda u: (u["progress"]["fraction"] or 0) >= 0.25)
    runner.cancel(task["taskId"])
    final = rec.final(task["taskId"])
    assert final["state"] == "cancelled" and "result" not in final
    partial = next((tmp_path).glob("*/.partial/debug.wait-*/state.json"))
    done_before = json.loads(partial.read_text(encoding="utf-8"))["done"]
    assert 10 <= done_before < 40

    again = rec.final(runner.start("debug.wait", str(media), str(tmp_path), params)["taskId"])
    assert again["state"] == "done"
    assert again["result"]["summary"]["resumedFrom"] == done_before
    assert not partial.parent.exists()


def test_cancel_a_queued_task(media: Path, tmp_path: Path) -> None:
    rec, gate = Recorder(), threading.Event()

    def blocker(ctx: TaskContext, _path: Path, _params: dict[str, Any]) -> AnalysisOutput:
        gate.wait(5)
        return AnalysisOutput(summary={})

    calls: list[dict[str, Any]] = []
    runner = _runner(rec, AnalysisKind("block", "aulve.block/1", 1, {}, blocker), _counting_kind(calls), workers=1)
    first = runner.start("block", str(media), str(tmp_path))
    queued = runner.start("count", str(media), str(tmp_path))
    assert queued["state"] == "queued"
    assert runner.cancel(queued["taskId"])["state"] == "cancelled"
    gate.set()
    rec.final(first["taskId"])
    assert calls == []
    assert runner.status(queued["taskId"])["state"] == "cancelled"


def test_failures_are_reported(media: Path, tmp_path: Path) -> None:
    rec = Recorder()

    def broken(_ctx: TaskContext, _path: Path, _params: dict[str, Any]) -> AnalysisOutput:
        raise ZeroDivisionError("boom")

    runner = _runner(rec, debug.KIND, AnalysisKind("broken", "aulve.broken/1", 1, {}, broken))
    known = rec.final(
        runner.start("debug.wait", str(media), str(tmp_path), {"seconds": 0.2, "steps": 4, "fail": True})["taskId"]
    )
    assert known["state"] == "failed" and known["error"]["code"] == "E_DEBUG_FAIL"
    unknown = rec.final(runner.start("broken", str(media), str(tmp_path))["taskId"])
    assert unknown["state"] == "failed" and unknown["error"]["code"] == "E_TASK_FAILED"
    assert "boom" in unknown["error"]["message"] and unknown["error"]["hint"]
    # A failed task does not block a new attempt.
    assert runner.start("broken", str(media), str(tmp_path))["taskId"] != unknown["taskId"]


def test_progress_notifications_are_throttled(media: Path, tmp_path: Path) -> None:
    rec = Recorder()

    def chatty(ctx: TaskContext, _path: Path, _params: dict[str, Any]) -> AnalysisOutput:
        for i in range(20_000):
            ctx.progress(i / 20_000)
        return AnalysisOutput(summary={})

    runner = _runner(rec, AnalysisKind("chatty", "aulve.chatty/1", 1, {}, chatty))
    rec.final(runner.start("chatty", str(media), str(tmp_path))["taskId"])
    assert len(rec.updates) < 200


def test_through_json_rpc(media: Path, tmp_path: Path) -> None:
    """task.start answers at once; task.update notifications carry progress and the result."""
    tasks.register(debug.KIND)
    lines = [
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "task.start",
            "params": {
                "kind": "debug.wait",
                "path": str(media),
                "outDir": str(tmp_path),
                "params": {"seconds": 0.3, "steps": 3},
                "meta": {"media": "m1"},
            },
        },
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "task.start",
            "params": {"kind": "nope", "path": str(media), "outDir": str(tmp_path)},
        },
        {"jsonrpc": "2.0", "id": 3, "method": "engine.health"},
    ]
    stdin_r, stdout = _Pipe(), _Sink()
    server = RpcServer(stdin_r, stdout)  # type: ignore[arg-type]
    thread = threading.Thread(target=server.serve)
    thread.start()
    for line in lines:
        stdin_r.feed(json.dumps(line).encode() + b"\n")
    started = stdout.wait(lambda m: m.get("id") == 1)
    task_id = started["result"]["taskId"]
    assert stdout.wait(lambda m: m.get("id") == 2)["error"]["data"]["code"] == "E_TASK_UNKNOWN_KIND"
    assert stdout.wait(lambda m: m.get("id") == 2)["error"]["code"] == APP_ERROR
    assert stdout.wait(lambda m: m.get("id") == 3)["result"]["ok"] is True  # not held up by the task
    done = stdout.wait(lambda m: m.get("method") == "task.update" and m["params"]["state"] == "done")
    assert done["params"]["taskId"] == task_id and done["params"]["meta"] == {"media": "m1"}
    stdin_r.feed(
        json.dumps({"jsonrpc": "2.0", "id": 4, "method": "task.status", "params": {"taskId": task_id}}).encode() + b"\n"
    )
    assert stdout.wait(lambda m: m.get("id") == 4)["result"]["state"] == "done"
    stdin_r.feed(json.dumps({"jsonrpc": "2.0", "id": 5, "method": "engine.shutdown"}).encode() + b"\n")
    thread.join(5)
    assert not thread.is_alive()


class _Pipe(io.RawIOBase):
    """A blocking stdin the test writes lines into."""

    def __init__(self) -> None:
        self._buf = bytearray()
        self._cond = threading.Condition()

    def feed(self, data: bytes) -> None:
        with self._cond:
            self._buf.extend(data)
            self._cond.notify_all()

    def readable(self) -> bool:
        return True

    def readline(self, size: int | None = -1) -> bytes:  # type: ignore[override]
        with self._cond:
            while b"\n" not in self._buf:
                self._cond.wait()
            i = self._buf.index(b"\n") + 1
            line = bytes(self._buf[:i])
            del self._buf[:i]
            return line

    def __iter__(self):  # type: ignore[override]
        while True:
            yield self.readline()


class _Sink(io.RawIOBase):
    def __init__(self) -> None:
        self._data = bytearray()
        self._cond = threading.Condition()

    def writable(self) -> bool:
        return True

    def write(self, b: bytes) -> int:  # type: ignore[override]
        with self._cond:
            self._data.extend(b)
            self._cond.notify_all()
        return len(b)

    def messages(self) -> list[dict[str, Any]]:
        return [json.loads(x) for x in bytes(self._data).decode("utf-8").splitlines() if x.strip()]

    def wait(self, ok: Callable[[dict[str, Any]], bool], timeout: float = 10) -> dict[str, Any]:
        end = time.monotonic() + timeout
        with self._cond:
            while True:
                for m in self.messages():
                    if ok(m):
                        return m
                left = end - time.monotonic()
                if left <= 0:
                    raise AssertionError(f"no matching message: {self.messages()[-3:]}")
                self._cond.wait(left)


# -- needs: a kind that reads other kinds' results ---------------------------------------------------


def _gated_kind(name: str, gate: threading.Event, version: int = 1, fail: bool = False) -> AnalysisKind:
    def run(ctx: TaskContext, _path: Path, _params: dict[str, Any]) -> AnalysisOutput:
        while not gate.wait(0.02):
            ctx.check()
        if fail:
            raise AulveError("E_GATED", f"{name} failed", f"{name} hint")
        return AnalysisOutput(summary={"name": name}, detail={"value": name.upper()})

    return AnalysisKind(name, f"aulve.{name}/1", version, {}, run)


def _reader_kind(seen: list[dict[str, str]], needs: tuple[str, ...] = ("a", "b")) -> AnalysisKind:
    def run(ctx: TaskContext, _path: Path, _params: dict[str, Any]) -> AnalysisOutput:
        values = {n: json.loads(p.read_text(encoding="utf-8"))["value"] for n, p in ctx.inputs.items()}
        seen.append(values)
        return AnalysisOutput(summary={"read": values})

    return AnalysisKind("reader", "aulve.reader/1", 1, {}, run, needs=needs)


def test_needs_run_first_and_their_results_are_passed_on(media: Path, tmp_path: Path) -> None:
    rec, gate, seen = Recorder(), threading.Event(), []
    # One worker: the waiting task must not hold it while what it needs is queued behind it.
    runner = _runner(rec, _gated_kind("a", gate), _gated_kind("b", gate), _reader_kind(seen), workers=1)
    try:
        snap = runner.start("reader", str(media), str(tmp_path), meta={"media": "m1"})
        assert snap["state"] == "queued" and "waiting for a, b" in snap["progress"]["message"]
        needs = {u["kind"]: u for u in rec.updates if u["kind"] in ("a", "b")}
        assert set(needs) == {"a", "b"} and all(u["meta"] == {"media": "m1"} for u in needs.values())
        # The same request joins the waiting task.
        assert runner.start("reader", str(media), str(tmp_path))["taskId"] == snap["taskId"]
        gate.set()
        final = rec.final(snap["taskId"])
        assert final["state"] == "done" and final["result"]["summary"]["read"] == {"a": "A", "b": "B"}
        assert seen == [{"a": "A", "b": "B"}]
        stored = json.loads(Path(final["result"]["file"]).read_text(encoding="utf-8"))
        assert stored["needs"] == {"a": 1, "b": 1}
        # The versions it was made from are in its name too.
        assert Path(final["result"]["file"]).name == "reader.v1.a1.b1.json"
    finally:
        runner.shutdown()

    # From the cache next time, while the needs are unchanged...
    runner = _runner(rec, _gated_kind("a", gate), _gated_kind("b", gate), _reader_kind(seen))
    try:
        again = runner.start("reader", str(media), str(tmp_path))
        assert again["state"] == "done" and again["cached"]
    finally:
        runner.shutdown()
    # ... and again when one of them changes (its own result is rebuilt too).
    runner = _runner(rec, _gated_kind("a", gate, version=2), _gated_kind("b", gate), _reader_kind(seen))
    try:
        rebuilt = rec.final(runner.start("reader", str(media), str(tmp_path))["taskId"])
        assert rebuilt["state"] == "done" and not rebuilt["cached"] and len(seen) == 2, rebuilt.get("error")
        assert Path(rebuilt["result"]["file"]).name == "reader.v1.a2.b1.json"
        assert Path(final["result"]["file"]).is_file()  # the earlier one is kept
    finally:
        runner.shutdown()


def test_a_failed_need_fails_the_task(media: Path, tmp_path: Path) -> None:
    rec, gate, seen = Recorder(), threading.Event(), []
    gate.set()
    runner = _runner(rec, _gated_kind("a", gate), _gated_kind("b", gate, fail=True), _reader_kind(seen))
    try:
        final = rec.final(runner.start("reader", str(media), str(tmp_path))["taskId"])
        assert final["state"] == "failed" and seen == []
        err = final["error"]
        assert err["code"] == "E_TASK_NEEDS" and "b failed" in err["message"] and err["hint"] == "b hint"
        assert err["needs"]["kind"] == "b" and err["needs"]["error"]["code"] == "E_GATED"
    finally:
        runner.shutdown()


def test_cancelling_a_waiting_task_leaves_its_needs_running(media: Path, tmp_path: Path) -> None:
    rec, gate, seen = Recorder(), threading.Event(), []
    runner = _runner(rec, _gated_kind("a", gate), _reader_kind(seen, needs=("a",)))
    try:
        snap = runner.start("reader", str(media), str(tmp_path))
        need = next(u for u in rec.updates if u["kind"] == "a")
        assert runner.cancel(snap["taskId"])["state"] == "cancelled"
        gate.set()
        assert rec.final(need["taskId"])["state"] == "done"
        assert runner.status(snap["taskId"])["state"] == "cancelled" and seen == []
        # A cancelled need fails the tasks waiting for it.
        gate.clear()
        runner2 = _runner(rec, _gated_kind("a", gate, version=3), _reader_kind(seen, needs=("a",)))
        try:
            waiting = runner2.start("reader", str(media), str(tmp_path))
            need2 = next(u for u in reversed(rec.updates) if u["kind"] == "a" and u["state"] != "done")
            runner2.cancel(need2["taskId"])
            final = rec.final(waiting["taskId"])
            assert final["state"] == "failed" and "was cancelled" in final["error"]["message"]
        finally:
            gate.set()
            runner2.shutdown()
    finally:
        runner.shutdown()


def test_unknown_need(media: Path, tmp_path: Path) -> None:
    runner = _runner(Recorder(), _reader_kind([], needs=("missing",)))
    try:
        with pytest.raises(AulveError) as e:
            runner.start("reader", str(media), str(tmp_path))
        assert e.value.code == "E_TASK_UNKNOWN_KIND"
    finally:
        runner.shutdown()


def test_result_files_are_strict_json(media: Path, tmp_path: Path) -> None:
    """NaN and infinities are written as null: JSON has no such values and the app's parser refuses them."""
    rec = Recorder()

    def odd(_ctx: TaskContext, _path: Path, _params: dict[str, Any]) -> AnalysisOutput:
        return AnalysisOutput(summary={"x": float("nan")}, detail={"series": [1.5, float("inf"), -float("inf")]})

    runner = _runner(rec, AnalysisKind("odd", "aulve.odd/1", 1, {}, odd))
    try:
        final = rec.final(runner.start("odd", str(media), str(tmp_path))["taskId"])
        text = Path(final["result"]["file"]).read_text(encoding="utf-8")

        def refuse(name: str) -> None:
            raise AssertionError(f"{name} in the result file")

        data = json.loads(text, parse_constant=refuse)
        assert data["summary"] == {"x": None} and data["series"] == [1.5, None, None]
    finally:
        runner.shutdown()
