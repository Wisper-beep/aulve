"""The M2 synthetic set (docs/01-DESIGN.md section 7.1): what is encoded matches the truth written with it.

The analyses are measured against these truth files, so the files themselves are checked here by
decoding every clip: frame times, cuts, flashes, fades, impacts, audio onsets, beats and block
positions. The clips go to a folder whose path has Chinese characters and spaces.
"""

from __future__ import annotations

import json
import math
from functools import cache
from pathlib import Path
from typing import Any

import av
import numpy as np
import pytest

from aulve_engine import media, synth
from aulve_engine.frameaddr import create_timeline


@pytest.fixture(scope="module")
def clip_set(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, dict[str, dict[str, Any]]]:
    folder = tmp_path_factory.mktemp("synth") / "合成 素材"
    return folder, synth.make_analysis_clips(folder)


@cache
def _frames(path: str) -> list[np.ndarray]:
    with av.open(path) as c:
        return [f.to_ndarray(format="rgb24").astype(np.int16) for f in c.decode(c.streams.video[0])]


def _onsets_ms(path: Path, truth: dict[str, Any], threshold: float) -> list[float]:
    """Decoded audio: where the signal first rises above `threshold` after 80 ms of quiet."""
    with av.open(str(path)) as c:
        stream = c.streams.audio[0]
        rate = stream.codec_context.sample_rate
        chunks, first = [], None
        for f in c.decode(stream):
            if first is None:
                first = float(f.pts * f.time_base)
            chunks.append(f.to_ndarray().reshape(-1))
    x = np.concatenate(chunks)
    loud = np.flatnonzero(np.abs(x) > threshold)
    starts = [loud[0]] + [loud[g + 1] for g in np.flatnonzero(np.diff(loud) > rate * 0.08)]
    zero = (first or 0.0) - truth["startMs"] / 1000  # media time of the first decoded sample
    return [(s / rate + zero) * 1000 for s in starts]


def _diffs(frames: list[np.ndarray]) -> list[float]:
    return [0.0] + [float(np.abs(frames[i] - frames[i - 1]).mean()) for i in range(1, len(frames))]


def test_set_covers_section_7_1(clip_set: tuple[Path, dict[str, dict[str, Any]]]) -> None:
    folder, truths = clip_set
    index = json.loads((folder / "index.json").read_text("utf-8"))
    assert index["schema"] == "aulve.synth-set/1"
    assert set(index["families"]) == {"scan", "sync", "beat", "onsets", "motion"}
    for family in ("scan", "sync"):
        assert {f"{family}-{r}.webm" for r in [*synth.RATES, "vfr"]} <= set(index["families"][family])
    assert truths["sync-25-offset.webm"]["startMs"] == 1400
    for name, truth in truths.items():
        on_disk = json.loads((folder / f"{name}.truth.json").read_text("utf-8"))
        assert on_disk == json.loads(json.dumps(truth))
        assert truth["schema"] == synth.TRUTH_SCHEMA
    offsets = {i["offsetFrames"] for i in truths["sync-30.webm"]["impacts"]}
    assert {0, 1, 2, 5, -1, -2, -5} <= offsets


def test_frame_times_match_the_timeline(clip_set: tuple[Path, dict[str, dict[str, Any]]]) -> None:
    folder, truths = clip_set
    for name, truth in truths.items():
        summary = media.analyze_basic(folder / name, folder / "analysis" / name)
        tl = json.loads(Path(summary["files"]["timeline"]).read_text("utf-8"))
        timeline = create_timeline(tl["timeline"])
        assert timeline.count == truth["frames"], name
        got = [float(timeline.time_of(i) * 1000) for i in range(timeline.count)]
        assert got == pytest.approx(truth["frameTimesMs"], abs=1e-6), name
    vfr = truths["scan-vfr.webm"]["frameTimesMs"]
    assert max(b - a for a, b in zip(vfr, vfr[1:], strict=False)) >= 400  # the dropped-frames gap


@pytest.mark.parametrize("name", [f"scan-{r}.webm" for r in [*synth.RATES, "vfr"]])
def test_cuts_flashes_and_fades(clip_set: tuple[Path, dict[str, dict[str, Any]]], name: str) -> None:
    folder, truths = clip_set
    truth = truths[name]
    frames = _frames(str(folder / name))
    assert len(frames) == truth["frames"]
    diffs = _diffs(frames)
    near_flash = {f for g in truth["flashes"] for f in range(g["start"], g["end"] + 2)}
    in_transition = {f for t in truth["dissolves"] + truth["fades"] for f in range(t["start"], t["end"] + 2)}
    calm = [d for i, d in enumerate(diffs) if i and i not in truth["cuts"] and i not in near_flash | in_transition]
    assert min(diffs[c] for c in truth["cuts"]) > 3 * max(calm)
    for t in truth["dissolves"]:  # gradual: no step inside a dissolve looks like a cut
        assert max(diffs[t["start"] : t["end"] + 2]) < min(diffs[c] for c in truth["cuts"]) / 2
    for g in truth["flashes"]:
        assert all(frames[f].mean() > 245 for f in range(g["start"], g["end"] + 1))
        assert frames[g["start"] - 1].mean() < 200
    for t in truth["fades"]:
        assert frames[t["black"]].mean() < 3
        assert frames[t["start"] - 1].mean() > 40 and frames[t["end"] + 1].mean() > 40
    shots = truth["shots"]
    assert [s["start"] for s in shots[1:]] == sorted(
        truth["cuts"] + [t["end"] + 1 for t in truth["dissolves"] + truth["fades"]]
    )


@pytest.mark.parametrize("name", [*(f"sync-{r}.webm" for r in [*synth.RATES, "vfr"]), "sync-25-offset.webm"])
def test_impacts_and_their_clicks(clip_set: tuple[Path, dict[str, dict[str, Any]]], name: str) -> None:
    folder, truths = clip_set
    truth = truths[name]
    frames = _frames(str(folder / name))
    h, w = frames[0].shape[:2]

    def centre(i: int) -> float:
        return float(frames[i][h // 2 - 20 : h // 2 + 20, w // 2 - 20 : w // 2 + 20].mean())

    times = truth["frameTimesMs"]
    for imp in truth["impacts"]:
        f = imp["frame"]
        assert centre(f) > 245 and centre(f - 1) < 200 and centre(f + 1) < centre(f) - 30, (name, f)
        assert imp["visualMs"] == times[f] and imp["audioMs"] == times[f + imp["offsetFrames"]]
    got = _onsets_ms(folder / name, truth, 0.05)
    want = [i["audioMs"] for i in truth["impacts"]]
    assert got == pytest.approx(want, abs=synth.AUDIO_TOLERANCE_MS), name


def test_onsets_at_any_sample_and_level(clip_set: tuple[Path, dict[str, dict[str, Any]]]) -> None:
    folder, truths = clip_set
    truth = truths["onsets.webm"]
    assert {o["db"] for o in truth["onsets"]} == {0, -3, -6, -12, -20}
    got = _onsets_ms(folder / "onsets.webm", truth, 0.02)
    assert got == pytest.approx([o["ms"] for o in truth["onsets"]], abs=synth.AUDIO_TOLERANCE_MS)


@pytest.mark.parametrize("bpm", [90, 120, 128, 150])
def test_beat_tracks(clip_set: tuple[Path, dict[str, dict[str, Any]]], bpm: int) -> None:
    folder, truths = clip_set
    name = f"beat-{bpm}.webm"
    beat = truths[name]["beat"]
    assert beat["bpm"] == bpm
    gaps = np.diff(beat["beatsMs"])
    assert gaps == pytest.approx(60_000 / bpm, abs=1e-5)
    assert beat["downbeatsMs"] == beat["beatsMs"][:: beat["beatsPerBar"]]
    assert len(beat["beatsMs"]) * 60 / bpm > 10  # at least 10 s of beats
    got = _onsets_ms(folder / name, truths[name], 0.05)
    assert got == pytest.approx(beat["beatsMs"], abs=synth.AUDIO_TOLERANCE_MS)


@pytest.mark.parametrize("name", ["motion-30.webm", "motion-60.webm"])
def test_blocks_follow_their_curves(clip_set: tuple[Path, dict[str, dict[str, Any]]], name: str) -> None:
    folder, truths = clip_set
    truth = truths[name]
    frames = _frames(str(folder / name))
    h, w = frames[0].shape[:2]
    kinds = []
    for block in truth["blocks"]:
        colour = np.array(block["color"])
        for i in range(truth["frames"]):
            ys, xs = np.nonzero(np.abs(frames[i] - colour).sum(axis=2) < 60)
            x, y, bw, bh = block["boxes"][i]
            want = np.clip([x * w, y * h, (x + bw) * w, (y + bh) * h], 0, [w, h, w, h])
            got = np.array([xs.min(), ys.min(), xs.max() + 1, ys.max() + 1])
            assert np.abs(got - want).max() <= 2, (name, block["easing"], i)
        kinds.append(block["easing"]["type"])
        assert block["boxes"][block["start"]] == block["from"]
        assert block["boxes"][-1] == pytest.approx(block["to"], abs=1e-3)  # springs settle too
        # Progress along the move, from any coordinate that changes: past 1 or below 0 is overshoot.
        k = next(k for k in range(4) if block["to"][k] != block["from"][k])
        progress = [(b[k] - block["from"][k]) / (block["to"][k] - block["from"][k]) for b in block["boxes"]]
        overshoots = max(progress) > 1.01 or min(progress) < -0.01
        bouncy = block["easing"]["type"] == "spring" or block["easing"].get("points", [0, 0, 0, 1])[3] > 1
        assert overshoots == bouncy, block["easing"]
    assert set(kinds) == {"linear", "cubic-bezier", "spring"}
    assert any(b["to"][2] != b["from"][2] for b in truth["blocks"])  # one block also scales


def test_easing_functions() -> None:
    ease_in_out = (0.42, 0.0, 0.58, 1.0)
    assert synth.cubic_bezier(*ease_in_out, 0.5) == pytest.approx(0.5)
    for t in (0.1, 0.25, 0.4):
        assert synth.cubic_bezier(*ease_in_out, t) + synth.cubic_bezier(*ease_in_out, 1 - t) == pytest.approx(1)
    assert synth.cubic_bezier(0, 0, 1, 1, 0.3) == pytest.approx(0.3)  # the linear curve
    assert synth.cubic_bezier(0.68, -0.55, 0.265, 1.55, 0.15) < 0  # back-in-out dips below 0
    # Under-, critically and over-damped springs start at rest at 0 and settle at 1.
    for damping in (8.0, 2 * math.sqrt(170), 60.0):
        assert synth.spring(170, damping, 1, 0) == 0
        assert synth.spring(170, damping, 1, 1e-4) == pytest.approx(0, abs=1e-4)
        assert synth.spring(170, damping, 1, 5) == pytest.approx(1, abs=1e-3)
    assert max(synth.spring(170, 12, 1, k / 100) for k in range(100)) > 1.1  # bouncy one overshoots
    assert max(synth.spring(170, 60, 1, k / 100) for k in range(300)) <= 1  # overdamped never does
