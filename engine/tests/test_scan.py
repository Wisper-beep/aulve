"""``scan`` against the synthetic set's truth (docs/01-DESIGN.md section 7.1).

Hard cuts must match the truth frame for frame at every frame rate; flashes too. Dissolves may be
2 frames off at either end and fades 1 (moving objects next to them blur the edges a little).
"""

from __future__ import annotations

import json
import threading
import time
from fractions import Fraction
from pathlib import Path
from typing import Any

import av
import numpy as np
import pytest

from aulve_engine import media, synth, tasks
from aulve_engine.analyses import scan
from aulve_engine.errors import AulveError
from aulve_engine.frameaddr import MediaContext, create_timeline, resolve_address

SCAN_CLIPS = [f"scan-{r}.webm" for r in [*synth.RATES, "vfr"]]


def _run(clip: Path, out: Path, params: dict[str, Any] | None = None, notify: Any = None) -> dict[str, Any]:
    runner = tasks.TaskRunner(notify or (lambda _s: None), workers=1)
    try:
        snap = runner.start("scan", str(clip), str(out), params)
        while snap["state"] in ("queued", "running"):
            time.sleep(0.02)
            snap = runner.status(snap["taskId"])
        return snap
    finally:
        runner.shutdown()


@pytest.fixture(scope="module")
def results(clip_set: tuple[Path, dict[str, dict[str, Any]]]) -> dict[str, dict[str, Any]]:
    """scan of every clip in the set, read back from its result file."""
    folder, truths = clip_set
    out: dict[str, dict[str, Any]] = {}
    for name in truths:
        snap = _run(folder / name, folder / "analysis" / name)
        assert snap["state"] == "done", (name, snap.get("error"))
        out[name] = json.loads(Path(snap["result"]["file"]).read_text("utf-8"))
    return out


@pytest.mark.parametrize("name", SCAN_CLIPS)
def test_cuts_flashes_and_transitions(
    clip_set: tuple[Path, dict[str, dict[str, Any]]], results: dict[str, dict[str, Any]], name: str
) -> None:
    truth, res = clip_set[1][name], results[name]
    assert [c["frame"] for c in res["cuts"]] == truth["cuts"]
    assert [(f["start"], f["end"]) for f in res["flashes"]] == [(f["start"], f["end"]) for f in truth["flashes"]]
    dissolves = [t for t in res["transitions"] if t["kind"] == "dissolve"]
    fades = [t for t in res["transitions"] if t["kind"] == "fade"]
    assert len(dissolves) == len(truth["dissolves"]) and len(fades) == len(truth["fades"])
    for got, want in zip(dissolves, truth["dissolves"], strict=True):
        assert abs(got["start"] - want["start"]) <= 2 and abs(got["end"] - want["end"]) <= 2, (got, want)
    for got, want in zip(fades, truth["fades"], strict=True):
        assert abs(got["start"] - want["start"]) <= 1 and abs(got["end"] - want["end"]) <= 1, (got, want)
        assert got["black"]["start"] <= want["black"] <= got["black"]["end"]
    assert len(res["shots"]) == len(truth["shots"])
    for got, want in zip(res["shots"], truth["shots"], strict=True):
        assert abs(got["start"] - want["start"]) <= 2 and abs(got["end"] - want["end"]) <= 2


@pytest.mark.parametrize("name", SCAN_CLIPS)
def test_times_and_addresses(
    clip_set: tuple[Path, dict[str, dict[str, Any]]], results: dict[str, dict[str, Any]], name: str
) -> None:
    folder, truths = clip_set
    truth, res = truths[name], results[name]
    summary = media.analyze_basic(folder / name, folder / "analysis" / name)
    tl = json.loads(Path(summary["files"]["timeline"]).read_text("utf-8"))
    ctx = MediaContext(create_timeline(tl["timeline"]), markers=res["markers"])
    for cut in res["cuts"]:
        assert cut["ms"] == pytest.approx(truth["frameTimesMs"][cut["frame"]], abs=1e-3)
        assert resolve_address(cut["at"], ctx).start == cut["frame"]
    for k, cut in enumerate(res["cuts"], start=1):
        assert resolve_address(f"@cut{k}", ctx).start == cut["frame"]
    for t in res["transitions"]:
        r = resolve_address(t["at"], ctx)
        assert (r.start, r.end) == (t["start"], t["end"])
    assert resolve_address("@shot2", ctx).start == res["shots"][1]["start"]
    assert len(res["motion"]["values"]) == len(res["scores"]["values"]) == truth["frames"]
    # The result file starts with the summary, before the per-frame detail.
    text = (Path(next(iter((folder / "analysis" / name).glob("*/scan.v*.json"))))).read_text("utf-8")
    assert text.index('"summary"') < text.index('"cuts"') < text.index('"values"')


def test_no_cuts_where_there_are_none(
    clip_set: tuple[Path, dict[str, dict[str, Any]]], results: dict[str, dict[str, Any]]
) -> None:
    truths = clip_set[1]
    for name, res in results.items():
        if name.startswith("scan-"):
            continue
        assert res["cuts"] == [] and [t for t in res["transitions"]] == [], name
        assert len(res["shots"]) == 1
        if name.startswith("sync-"):  # the bright bursts are flashes, starting on the impact frame
            assert [f["start"] for f in res["flashes"]] == [i["frame"] for i in truths[name]["impacts"]]
        else:
            assert res["flashes"] == [], name


def test_motion_energy_follows_the_blocks(
    clip_set: tuple[Path, dict[str, dict[str, Any]]], results: dict[str, dict[str, Any]]
) -> None:
    truths = clip_set[1]
    peak_ms = []
    for name in ("motion-30.webm", "motion-60.webm"):
        truth, res = truths[name], results[name]
        start, end = truth["blocks"][0]["start"], truth["blocks"][0]["end"]
        values = np.array(res["motion"]["values"])
        # The easing curves cover most of the distance in the first half of the move. (The corner
        # digits change on every frame, which reads as a little motion even when nothing moves.)
        moving = values[start + 1 : (start + end) // 2].mean()
        still = np.concatenate([values[1:start], values[end + 8 :]]).mean()
        assert moving > 3 * still, (name, moving, still)
        assert res["motionPeaks"], name
        assert all(start <= p["frame"] <= end for p in res["motionPeaks"])
        peak_ms.append(res["motionPeaks"][0]["ms"])
    # Per 1/30 s, the same movement reads the same at 30 and 60 fps.
    assert abs(peak_ms[0] - peak_ms[1]) <= 50
    m30, m60 = (results[n]["summary"]["motionMean"] for n in ("motion-30.webm", "motion-60.webm"))
    assert m60 == pytest.approx(m30, rel=0.35)


def test_summary(results: dict[str, dict[str, Any]]) -> None:
    s = results["scan-30.webm"]["summary"]
    assert s == {
        "frames": 240,
        "shots": 6,
        "cuts": 3,
        "dissolves": 1,
        "fades": 1,
        "flashes": 2,
        "motionPeaks": s["motionPeaks"],
        "motionMean": s["motionMean"],
        "motionP95": s["motionP95"],
        "resumedFrom": 0,
    }


def test_cancel_then_resume_gives_the_same_result(
    clip_set: tuple[Path, dict[str, dict[str, Any]]],
    results: dict[str, dict[str, Any]],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    folder = clip_set[0]
    clip = folder / "scan-60.webm"
    monkeypatch.setattr(scan, "CHECKPOINT_SECONDS", 0.0)  # checkpoint after every frame
    runner = tasks.TaskRunner(lambda _s: None, workers=1)
    try:
        cancelled = threading.Event()

        def watch(snapshot: dict[str, Any]) -> None:
            fraction = (snapshot.get("progress") or {}).get("fraction") or 0
            if snapshot["state"] == "running" and fraction >= 0.4 and not cancelled.is_set():
                cancelled.set()
                runner.cancel(snapshot["taskId"])

        runner._notify = watch  # type: ignore[attr-defined]
        snap = runner.start("scan", str(clip), str(tmp_path / "out"))
        while snap["state"] in ("queued", "running"):
            time.sleep(0.01)
            snap = runner.status(snap["taskId"])
        assert snap["state"] == "cancelled"
    finally:
        runner.shutdown()
    resumed = _run(clip, tmp_path / "out")
    assert resumed["state"] == "done"
    res = json.loads(Path(resumed["result"]["file"]).read_text("utf-8"))
    fresh = results["scan-60.webm"]
    assert 0.3 * 480 < res["summary"]["resumedFrom"] < 480
    for key in ("cuts", "transitions", "flashes", "shots", "motionPeaks", "markers", "scores", "motion"):
        assert res[key] == fresh[key], key
    assert not any((tmp_path / "out").glob("*/.partial/*"))  # work files removed after success


def test_parameters(clip_set: tuple[Path, dict[str, dict[str, Any]]], tmp_path: Path) -> None:
    clip = clip_set[0] / "scan-30.webm"
    strict = _run(clip, tmp_path, {"minScore": 40})  # an int for a float parameter is fine
    assert strict["state"] == "done" and Path(strict["result"]["file"]).name.startswith("scan-")
    assert strict["result"]["summary"]["cuts"] == 1  # only the strongest cut scores 40 or more
    same = _run(clip, tmp_path, {"minScore": 40.0})
    assert same["cached"] and same["result"]["file"] == strict["result"]["file"]
    for bad in ({"ratio": 0.5}, {"maxTransitionSeconds": 0}, {"minScore": "high"}, {"nope": 1}):
        with pytest.raises(AulveError) as e:
            _run(clip, tmp_path, bad)
        assert e.value.code == "E_TASK_BAD_PARAMS"


def test_audio_only_file(tmp_path: Path) -> None:
    path = tmp_path / "audio.webm"
    with av.open(str(path), "w", format="webm") as out:
        stream = out.add_stream("libopus", rate=48000)
        stream.layout = "mono"
        for k in range(10):
            frame = av.AudioFrame.from_ndarray(np.zeros((1, 960), np.int16), format="s16", layout="mono")
            frame.sample_rate, frame.pts = 48000, k * 960
            for packet in stream.encode(frame):
                out.mux(packet)
        for packet in stream.encode():
            out.mux(packet)
    snap = _run(path, tmp_path / "out")
    assert snap["state"] == "failed" and snap["error"]["code"] == "E_MEDIA_NO_VIDEO"


def _frames(n: int, content: dict[int, float], fps: float = 30.0) -> scan.Frames:
    rng = np.random.default_rng(0)
    tiny = np.repeat(rng.integers(0, 255, (1, 18, 32, 3), dtype=np.uint8), n, axis=0)
    c = np.full(n, 5.0, np.float32)
    for i, v in content.items():
        c[i] = v
        tiny[i:] = rng.integers(0, 255, (18, 32, 3), dtype=np.uint8)  # a new picture from here on
    times = np.arange(n) / fps
    return scan.Frames(c, np.full(n, 0.02, np.float32), np.full(n, 120.0, np.float32), tiny, times)


def test_adaptive_rule() -> None:
    params = dict(scan.DEFAULTS)
    # Two cuts 4 frames apart both count (neighbour median, not mean); minShotSeconds is 0.25 s.
    found = scan.detect(_frames(60, {20: 40.0, 28: 40.0}), params)
    assert found["cuts"] == [20, 28]
    # In fast motion every frame scores high: a 40 among 30s is not 3x its neighbours.
    busy = _frames(60, {})
    busy.content[:] = 30.0
    busy.content[20] = 40.0
    assert scan.detect(busy, params)["cuts"] == []
    # Below minScore it is not a cut even if far above its neighbours.
    assert scan.detect(_frames(60, {20: 12.0}), params)["cuts"] == []


def test_variable_frame_rate_uses_real_durations() -> None:
    """A 5-frame blend is 83 ms at 60 fps: too short for a dissolve (minDissolveSeconds 0.15),
    but 167 ms at 30 fps."""
    fps = Fraction(60)
    assert round(0.15 * fps) > 5  # (the check is on durations, not frame counts)
    params = dict(scan.DEFAULTS)
    for rate, expect in ((60.0, 0), (30.0, 1)):
        n = 40
        a = np.full((18, 32, 3), 40, np.uint8)
        b = np.full((18, 32, 3), 200, np.uint8)
        tiny = np.stack([a] * 15 + [(a * (1 - t) + b * t).astype(np.uint8) for t in np.arange(1, 6) / 6] + [b] * 20)
        f = scan.Frames(
            np.full(n, 5.0, np.float32),
            np.full(n, 0.02, np.float32),
            np.full(n, 120.0, np.float32),
            tiny,
            np.arange(n) / rate,
        )
        dissolves = [t for t in scan.detect(f, params)["transitions"] if t["kind"] == "dissolve"]
        assert len(dissolves) == expect, rate
        if expect:
            assert (dissolves[0]["start"], dissolves[0]["end"]) == (15, 19)
