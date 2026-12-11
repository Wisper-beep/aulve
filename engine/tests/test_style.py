"""``style`` (edit style) against the synthetic set's truth and against clips built here: shot
boundaries and lengths from cuts, dissolves and fades; pace over time; cuts on and off the beat.
"""

from __future__ import annotations

import json
import time
from fractions import Fraction
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from aulve_engine import synth, tasks
from aulve_engine.analyses import style
from aulve_engine.errors import AulveError
from aulve_engine.synth import Beat, ClipSpec, Transition

SCAN_CLIPS = [f"scan-{r}.webm" for r in [*synth.RATES, "vfr"]]


def _run(clip: Path, out: Path, params: dict[str, Any] | None = None) -> dict[str, Any]:
    runner = tasks.TaskRunner(lambda _u: None, workers=2)
    try:
        snap = runner.start("style", str(clip), str(out), params, meta={"media": "m1"})
        while snap["state"] in ("queued", "running"):
            time.sleep(0.02)
            snap = runner.status(snap["taskId"])
        return snap
    finally:
        runner.shutdown()


def _result(snap: dict[str, Any]) -> dict[str, Any]:
    assert snap["state"] == "done", snap.get("error")
    return json.loads(Path(snap["result"]["file"]).read_text("utf-8"))


def _truth_boundaries(truth: dict[str, Any]) -> list[float]:
    """Shot starts in seconds from the truth: the cut frame, or the middle of a dissolve or fade."""
    times = truth["frameTimesMs"]
    out = [0.0]
    for prev, shot in zip(truth["shots"], truth["shots"][1:], strict=False):
        if shot["start"] == prev["end"] + 1:
            out.append(times[shot["start"]] / 1000)
        else:
            out.append((times[prev["end"] + 1] + times[shot["start"]]) / 2000)
    return out


@pytest.mark.parametrize("name", SCAN_CLIPS)
def test_shots_and_transitions_of_the_scan_clips(clip_set: tuple[Path, dict[str, dict[str, Any]]], name: str) -> None:
    folder, truths = clip_set
    truth = truths[name]
    res = _result(_run(folder / name, folder / "analysis-style" / name, {"music": False}))
    s = res["summary"]
    times = truth["frameTimesMs"]
    duration = (times[-1] + (times[-1] - times[-2])) / 1000
    assert s["shots"] == 6
    assert s["durationS"] == pytest.approx(duration, abs=0.02)
    assert s["averageShotS"] == pytest.approx(duration / 6, abs=0.01)
    assert (s["hardCuts"], s["dissolves"], s["fades"], s["flashes"]) == (3, 1, 1, 2)
    shots = res["shots"]
    assert [x["in"] for x in shots] == ["start", "cut", "dissolve", "cut", "fade", "cut"]
    assert shots[0].get("edge") and shots[-1].get("edge") and "edge" not in shots[2]
    frame_s = float(np.median(np.diff(times))) / 1000
    # Within 1.5 frames of the truth's boundary (scan finds dissolve ends within 1-2 frames at 60 fps).
    for got, want in zip([x["startS"] for x in shots], _truth_boundaries(truth), strict=True):
        assert got == pytest.approx(want, abs=1.5 * frame_s + 0.002), (name, got, want)
    assert sum(x["lengthS"] for x in shots) == pytest.approx(s["durationS"], abs=0.01)
    assert res["music"] == {"bpm": None, "reason": "not asked (music off)"}
    assert s["bpm"] is None and s["cutsOnBeatShare"] is None
    assert res["transitions"]["hardCutShare"] == pytest.approx(3 / 5)
    # Transition lengths as made (scan may place each end of a dissolve 1-2 frames off at 60 fps and in
    # the variable-rate version, where the dissolve falls in the 60 fps stretch).
    for key, made in (("dissolveMedianS", truth["dissolves"][0]), ("fadeMedianS", truth["fades"][0])):
        want = (times[made["end"] + 1] - times[made["start"]]) / 1000
        assert res["transitions"][key] == pytest.approx(want, abs=4 * frame_s + 0.002), (name, key)


def test_media_without_sound_goes_without_music(clip_set: tuple[Path, dict[str, dict[str, Any]]]) -> None:
    folder, _ = clip_set
    res = _result(_run(folder / "scan-30.webm", folder / "analysis-style-noaudio"))
    assert res["summary"]["shots"] == 6
    assert res["music"] == {"bpm": None, "reason": "the media has no audio stream"}
    # No audio analysis was started (it would only fail).
    assert res["needs"] == {"scan": tasks.REGISTRY["scan"].version}
    kind = tasks.REGISTRY["style"]
    assert kind.needs_for(tasks.normalize_params(kind, {}), folder / "scan-30.webm") == ("scan",)
    assert kind.needs_for(tasks.normalize_params(kind, {}), folder / "sync-30.webm") == ("scan", "audio")


def _cut_clip(path: Path, cuts: list[int], frames: int = 240, bpm: float | None = 120.0) -> Path:
    spec = ClipSpec(
        frames=frames,
        fps=Fraction(30),
        transitions=[Transition(f) for f in cuts],
        beat=Beat(bpm) if bpm else None,
        audio=bpm is None,
        seed=5,
    )
    synth.make_clip(path, spec)
    return path


def test_cuts_on_the_beat(tmp_path: Path) -> None:
    # 120 BPM: a beat every 15 frames, a bar every 60. Cuts on beats, three of them on bars.
    cuts = [30, 60, 90, 105, 120, 150, 180, 195]
    clip = _cut_clip(tmp_path / "节拍 剪辑.webm", cuts)
    res = _result(_run(clip, tmp_path / "out"))
    s = res["summary"]
    assert s["shots"] == len(cuts) + 1
    assert s["bpm"] == pytest.approx(120, rel=0.01)
    assert s["cutsOnBeat"] == len(cuts)
    assert s["cutsOnBeatShare"] == 1.0
    assert s["chanceShare"] == pytest.approx(0.2)  # 2 x 50 ms / 500 ms
    m = res["music"]
    assert m["beatsPerBar"] == 4
    assert m["cutsOnBar"] == 3  # 60, 120, 180
    assert m["barChanceShare"] == pytest.approx(0.05)
    # Shots of 1, 2 and 4 beats; 2 beats (30 frames) is the most common.
    assert m["commonShotBeats"] == [{"beats": 2.0, "shots": 5}, {"beats": 1.0, "shots": 3}, {"beats": 3.0, "shots": 1}]
    assert {x["beats"] for x in res["shots"][1:-1]} <= {1.0, 2.0}


def test_cuts_off_the_beat(tmp_path: Path) -> None:
    cuts = [37, 67, 97, 127, 157, 187]  # 7 frames (233 ms) after each beat
    res = _result(_run(_cut_clip(tmp_path / "off.webm", cuts), tmp_path / "out"))
    s = res["summary"]
    assert s["cutsOnBeat"] == 0
    assert s["cutsOnBeatShare"] == 0.0
    assert res["music"]["cutsJudged"] == len(cuts)


def test_no_steady_beat_says_why(tmp_path: Path) -> None:
    # Sound without a beat (a single tone): the music part is unknown, with the audio analysis's reason.
    res = _result(_run(_cut_clip(tmp_path / "tone.webm", [60, 120], bpm=None), tmp_path / "out"))
    assert res["summary"]["bpm"] is None
    assert res["music"]["bpm"] is None
    assert "beat" in res["music"]["reason"]


def test_pace_gets_faster(tmp_path: Path) -> None:
    # Long shots first, then quicker and quicker cuts: 2 s, 2 s, 1.5 s, 1 s, then 0.5 s shots.
    cuts = [60, 120, 165, 195, 210, 225, 240, 255, 270, 285]
    res = _result(_run(_cut_clip(tmp_path / "faster.webm", cuts, frames=300, bpm=None), tmp_path / "out"))
    s = res["summary"]
    assert s["pace"] == "faster"
    pace = res["pace"]
    assert pace["fastest"]["shots"][0] >= 5  # the quick run is at the end
    assert pace["fastest"]["averageShotS"] == pytest.approx(0.5, abs=0.05)
    assert pace["slowest"]["shots"][0] == 1
    q = pace["quarters"]
    assert len(q) == 4 and q[0]["perMinute"] < q[3]["perMinute"]
    d = res["distribution"]
    assert sum(b["shots"] for b in d["buckets"]) == s["shots"]
    assert d["minS"] == pytest.approx(0.5, abs=0.02)


def test_shot_spans_by_hand() -> None:
    times = np.arange(100) / 25.0  # 25 fps, 4 s
    shots = [{"start": 0, "end": 24}, {"start": 25, "end": 49}, {"start": 60, "end": 99}]
    transitions = [{"kind": "dissolve", "start": 50, "end": 59}]
    spans = style.shot_spans(shots, transitions, times, 4.0)
    assert [x["in"] for x in spans] == ["start", "cut", "dissolve"]
    assert [round(x["startS"], 3) for x in spans] == [0.0, 1.0, 2.2]
    assert [round(x["lengthS"], 3) for x in spans] == [1.0, 1.2, 1.8]


def test_parameters_are_checked() -> None:
    kind = tasks.REGISTRY["style"]
    with pytest.raises(AulveError) as e:
        tasks.normalize_params(kind, {"beatToleranceMs": 0})
    assert e.value.code == "E_TASK_BAD_PARAMS"
    with pytest.raises(AulveError):
        tasks.normalize_params(kind, {"cuts": 3})
    assert kind.needs_for(tasks.normalize_params(kind, {"music": False})) == ("scan",)
    assert kind.needs_for(tasks.normalize_params(kind, {})) == ("scan", "audio")
