"""``sync`` against the synthetic set's truth (docs/01-DESIGN.md section 7.1: the reported offset is
within half a frame of the offset the clip was made with) and against clips built here: cuts, jumps,
a busy track with quieter notes between the hits, a systematic offset, ambiguous sounds, beats.
"""

from __future__ import annotations

import json
import time
from dataclasses import replace
from fractions import Fraction
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from aulve_engine import synth, tasks
from aulve_engine.analyses import sync
from aulve_engine.errors import AulveError
from aulve_engine.synth import Beat, Block, ClipSpec, Impact

SYNC_CLIPS = [f"sync-{r}.webm" for r in [*synth.RATES, "vfr"]] + ["sync-25-offset.webm"]
FPS = Fraction(30)


def _ms(frame: float) -> float:
    return frame * 1000 / 30


def _run(clip: Path, out: Path, params: dict[str, Any] | None = None) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    updates: list[dict[str, Any]] = []
    runner = tasks.TaskRunner(updates.append, workers=2)
    try:
        snap = runner.start("sync", str(clip), str(out), params, meta={"media": "m1"})
        while snap["state"] in ("queued", "running"):
            time.sleep(0.02)
            snap = runner.status(snap["taskId"])
        return snap, updates
    finally:
        runner.shutdown()


def _result(snap: dict[str, Any]) -> dict[str, Any]:
    assert snap["state"] == "done", snap.get("error")
    return json.loads(Path(snap["result"]["file"]).read_text("utf-8"))


def _events(res: dict[str, Any], kind: str | None = None) -> list[dict[str, Any]]:
    return [e for e in res["events"] if kind is None or e["kind"] == kind]


@pytest.mark.parametrize("name", SYNC_CLIPS)
def test_offsets_of_impacts(clip_set: tuple[Path, dict[str, dict[str, Any]]], name: str) -> None:
    folder, truths = clip_set
    truth = truths[name]
    res = _result(_run(folder / name, folder / "analysis-sync" / name)[0])
    events = {e["frame"]: e for e in res["events"]}
    assert sorted(events) == [imp["frame"] for imp in truth["impacts"]]  # nothing else is an event
    for imp in truth["impacts"]:
        e = events[imp["frame"]]
        assert e["kind"] == "flash" and e["sound"] and not e["ambiguous"]
        want = imp["audioMs"] - imp["visualMs"]
        # The design target is half a frame; the clips reach a few hundredths.
        assert abs(e["sound"]["offsetMs"] - want) / e["frameMs"] <= 0.1, (e, imp)
        off = e["sound"]["offsetMs"]
        assert e["flagged"] == (off < -sync.DEFAULTS["earlyMs"] or off > sync.DEFAULTS["lateMs"])
    s = res["summary"]
    assert s["measured"] == 8 and s["unmatched"] == 0 and s["ambiguous"] == 0
    assert s["medianOffsetFrames"] == pytest.approx(0, abs=0.1) and s["maxAbsOffsetFrames"] == pytest.approx(5, abs=0.1)
    assert s["systematicOffsetMs"] is None  # the offsets differ: nothing one shift would fix


@pytest.fixture(scope="module")
def built(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """Clips made for these tests (30 fps)."""
    folder = tmp_path_factory.mktemp("sync clips 卡点")
    # Hard cuts with a click 0, +2 and -1 frames from each; the flashes get none; blocks move steadily.
    cuts = [30, 120, 195]
    synth.make_clip(
        folder / "cuts.webm",
        replace(synth.scan_spec(FPS), click_ms=[_ms(30), _ms(122), _ms(194)], click_db=[0.0] * 3),
    )
    assert json.loads((folder / "cuts.webm.truth.json").read_text("utf-8"))["cuts"] == cuts
    # A block jumps at frames 40 and 100 (clicks +0 and +3 frames); another starts moving at 130 and keeps on.
    synth.make_clip(
        folder / "jumps.webm",
        ClipSpec(
            frames=180,
            fps=FPS,
            blocks=[
                Block(39, 40, (0.1, 0.3, 0.3, 0.4), (0.55, 0.3, 0.3, 0.4), color=(250, 230, 90)),
                Block(99, 100, (0.55, 0.3, 0.3, 0.4), (0.1, 0.3, 0.3, 0.4), color=(250, 230, 90)),
                Block(130, 170, (0.05, 0.75, 0.1, 0.15), (0.8, 0.75, 0.1, 0.15), color=(90, 220, 250)),
            ],
            click_ms=[_ms(40), _ms(103)],
            click_db=[0.0, 0.0],
            texture_speed=0,
            seed=3,
        ),
    )
    # Hits every second (sound 2 frames late) with quieter notes (-14 dB) on the half beats between them.
    hats = [_ms(22.5 + 15 * k) for k in range(16)]
    synth.make_clip(
        folder / "busy.webm",
        ClipSpec(
            frames=270,
            fps=FPS,
            impacts=[Impact(15 + 30 * k, 2) for k in range(8)],
            click_ms=hats,
            click_db=[-14.0] * len(hats),
            texture_speed=0,
            seed=2,
        ),
    )
    # Hits on the beat (120 BPM, 4/4): every second beat from 0.5 s, so bars fall on some of them.
    synth.make_clip(
        folder / "on-beat.webm",
        ClipSpec(
            frames=300,
            fps=FPS,
            impacts=[Impact(15 + 30 * k, 0) for k in range(9)],
            beat=Beat(120.0, start_ms=500.0),
            texture_speed=0,
            seed=2,
        ),
    )
    return folder


def test_cuts_are_measured_and_soundless_events_are_unmatched(built: Path, tmp_path: Path) -> None:
    res = _result(_run(built / "cuts.webm", tmp_path)[0])
    cuts = _events(res, "cut")
    assert [e["frame"] for e in cuts] == [30, 120, 195]
    assert [e["sound"]["offsetFrames"] for e in cuts] == pytest.approx([0, 2, -1], abs=0.1)
    assert [e["flagged"] for e in cuts] == [False, True, False]  # 2 frames late = 67 ms; 1 early = 33 ms
    assert all(e["sound"] is None for e in _events(res, "flash"))
    assert _events(res, "jump") == []  # blocks starting and stopping are not jumps
    s = res["summary"]
    assert (s["cuts"], s["flashes"], s["measured"], s["unmatched"], s["flagged"]) == (3, 2, 3, 2, 1)
    assert s["worst"] == cuts[1]["at"] and s["maxAbsOffsetFrames"] == pytest.approx(2, abs=0.1)


def test_jumps_are_found_and_named(built: Path, tmp_path: Path) -> None:
    res = _result(_run(built / "jumps.webm", tmp_path)[0])
    jumps = _events(res, "jump")
    assert [e["frame"] for e in jumps] == [40, 100]  # not the block that starts moving at 130
    assert [e["sound"]["offsetFrames"] for e in jumps] == pytest.approx([0, 3], abs=0.1)
    assert res["markers"] == {"jump1": 40, "jump2": 100}
    assert [e["name"] for e in jumps] == ["jump1", "jump2"]


def test_quieter_notes_between_hits_do_not_take_their_place(built: Path, tmp_path: Path) -> None:
    res = _result(_run(built / "busy.webm", tmp_path)[0])
    events = res["events"]
    assert len(events) == 8 and all(not e["ambiguous"] for e in events)
    assert [e["sound"]["offsetFrames"] for e in events] == pytest.approx([2] * 8, abs=0.1)
    # Every hit is 2 frames late: one shift of the audio fixes them all.
    assert res["summary"]["systematicOffsetMs"] == pytest.approx(_ms(2), abs=1.5)


def test_two_equally_near_sounds_are_ambiguous(tmp_path: Path) -> None:
    clip = tmp_path / "two.webm"
    synth.make_clip(
        clip,
        ClipSpec(
            frames=120,
            fps=FPS,
            flashes=[30, 90],
            click_ms=[_ms(28), _ms(32)],
            click_db=[0.0, 0.0],
            texture_speed=0,
            seed=2,
        ),
    )
    res = _result(_run(clip, tmp_path / "out")[0])
    first, second = res["events"]
    assert first["ambiguous"] and not first["flagged"] and len(first["alternatives"]) == 1
    pair = sorted([first["sound"]["offsetFrames"], first["alternatives"][0]["offsetMs"] / first["frameMs"]])
    assert pair == pytest.approx([-2, 2], abs=0.1)
    assert second["sound"] is None  # nothing within the window
    s = res["summary"]
    assert (s["measured"], s["ambiguous"], s["unmatched"]) == (0, 1, 1)
    assert s["medianOffsetMs"] is None and s["worst"] is None


def test_events_get_their_nearest_beat(built: Path, tmp_path: Path) -> None:
    res = _result(_run(built / "on-beat.webm", tmp_path)[0])
    assert res["tempo"]["bpm"] == pytest.approx(120, abs=0.2)
    events = res["events"]
    assert len(events) == 9
    for e in events:
        assert e["beat"]["onBeat"] and abs(e["beat"]["offsetMs"]) <= 1.5, e
    # Beats from 0.5 s: hits every second beat land on beats 1, 3, 5, ... and every second hit on a bar.
    assert [e["beat"]["index"] for e in events] == [1 + 2 * k for k in range(9)]
    assert [e["beat"].get("bar") for e in events] == [k // 2 + 1 if k % 2 == 0 else None for k in range(9)]


def test_needs_run_first_as_their_own_tasks(clip_set: tuple[Path, dict[str, dict[str, Any]]], tmp_path: Path) -> None:
    folder, _ = clip_set
    snap, updates = _run(folder / "sync-30.webm", tmp_path)
    assert snap["state"] == "done"
    kinds = {u["kind"] for u in updates}
    assert kinds == {"sync", "scan", "audio"}
    assert all(u["meta"] == {"media": "m1"} for u in updates)
    # All three are cached now.
    again, updates = _run(folder / "sync-30.webm", tmp_path)
    assert again["cached"] and {u["kind"] for u in updates} == {"sync"}


def test_media_without_audio(clip_set: tuple[Path, dict[str, dict[str, Any]]], tmp_path: Path) -> None:
    folder, _ = clip_set
    updates: list[dict[str, Any]] = []
    runner = tasks.TaskRunner(updates.append, workers=2)
    try:
        snap = runner.start("sync", str(folder / "scan-30.webm"), str(tmp_path))
        while snap["state"] in ("queued", "running"):
            time.sleep(0.02)
            snap = runner.status(snap["taskId"])
        assert snap["state"] == "failed"
        err = snap["error"]
        assert err["code"] == "E_TASK_NEEDS" and err["needs"]["kind"] == "audio" and "no audio" in err["message"]
        assert err["needs"]["error"]["code"] == "E_MEDIA_NO_AUDIO"
        # The scan goes on by itself and is kept.
        scan = next(u for u in updates if u["kind"] == "scan")
        while runner.status(scan["taskId"])["state"] in ("queued", "running"):
            time.sleep(0.02)
        assert runner.status(scan["taskId"])["state"] == "done"
    finally:
        runner.shutdown()


def test_jump_detection_on_motion_alone() -> None:
    """A spike counts; a step up that stays (a movement starting) and excluded frames do not."""
    times = np.arange(90) / 30
    motion = np.full(90, 0.002)
    motion[20] = 0.08  # spike
    motion[21] = 0.01
    motion[50:] = 0.05  # a movement starting
    excluded = np.zeros(90, bool)
    assert [f for f, _ in sync.find_jumps(motion, times, excluded, 4.0, 0.015)] == [20]
    motion[70] = 0.3  # a spike on top of the movement
    assert [f for f, _ in sync.find_jumps(motion, times, excluded, 4.0, 0.015)] == [20, 70]
    excluded[18:23] = True
    assert [f for f, _ in sync.find_jumps(motion, times, excluded, 4.0, 0.015)] == [70]
    # Two-frame rises (60 fps) start at the first frame that shows the change.
    motion = np.full(90, 0.002)
    motion[40], motion[41], motion[42] = 0.05, 0.09, 0.01
    assert [f for f, _ in sync.find_jumps(motion, times, np.zeros(90, bool), 4.0, 0.015)] == [40]


@pytest.mark.parametrize(
    "params",
    [{"windowMs": 0}, {"windowMs": 2000}, {"earlyMs": -1}, {"lateMs": 0}, {"jumpRatio": 0.5}, {"jumpMin": True}],
)
def test_bad_params(params: dict[str, Any]) -> None:
    with pytest.raises(AulveError) as e:
        tasks.normalize_params(sync.KIND, params)
    assert e.value.code == "E_TASK_BAD_PARAMS"
