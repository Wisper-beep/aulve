"""track: following a region, and fitting easings to its moves (M2 step 7b)."""

from __future__ import annotations

import json
import time
from fractions import Fraction
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from aulve_engine import synth, tasks
from aulve_engine.analyses import fitting

ClipSet = tuple[Path, dict[str, dict[str, Any]]]


def _run(clip: Path, out: Path, **params: Any) -> dict[str, Any]:
    runner = tasks.TaskRunner(lambda _u: None, workers=1)
    try:
        snap = runner.start("track", str(clip), str(out), {"label": "m1@", **params}, meta={"media": "m1"})
        while snap["state"] in ("queued", "running"):
            time.sleep(0.02)
            snap = runner.status(snap["taskId"])
        return snap
    finally:
        runner.shutdown()


def _result(snap: dict[str, Any]) -> dict[str, Any]:
    assert snap["state"] == "done", snap.get("error")
    detail = json.loads(Path(snap["result"]["file"]).read_text(encoding="utf-8"))
    for name, file in snap["result"]["files"].items():
        assert Path(file).is_file(), name
    return detail


def _moves(detail: dict[str, Any], prop: str) -> list[dict[str, Any]]:
    return detail["fitted"]["properties"][prop]


def _candidate(move: dict[str, Any], kind: str) -> dict[str, Any]:
    return next(c for c in move["candidates"] if c["type"] == kind)


def _curve_gap(points: list[float], truth: list[float]) -> float:
    """Largest difference between two cubic-bezier curves (progress, over time 0-1)."""
    u = np.linspace(0, 1, 501)
    return float(np.max(np.abs(fitting.bezier(u, *points) - fitting.bezier(u, *truth))))


# -- fitting on ideal data (no video) -------------------------------------------------------------


def _ideal(
    spec: dict[str, Any], fps: int = 30, a: int = 15, b: int = 60, amp: float = 118.0
) -> tuple[np.ndarray, np.ndarray]:
    t = np.arange(3 * fps) / fps
    t0, t1 = t[a], t[b]
    v = np.array([0.0 if x < t0 else synth.ease(spec, (x - t0) / (t1 - t0), x - t0) for x in t]) * amp + 26
    return t, np.round(v)  # drawn at whole pixels, like the synthetic clips


def _fit(t: np.ndarray, v: np.ndarray) -> dict[str, Any]:
    moves = fitting.find_moves(v, eps=1.0, min_amp=3.0, min_rest=4)
    assert len(moves) == 1
    return fitting.fit_move(t, v, moves[0], noise=0.3)


def test_bezier_matches_the_reference() -> None:
    u = np.linspace(0, 1, 401)
    for p in [(0.42, 0, 0.58, 1), (0, 0, 0.58, 1), (0.68, -0.55, 0.265, 1.55), (0.42, 0, 1, 1), (1, 0, 0, 1)]:
        ref = np.array([synth.cubic_bezier(*p, x) for x in u])
        assert float(np.max(np.abs(fitting.bezier(u, *p) - ref))) < 1e-5, p


@pytest.mark.parametrize(
    ("spec", "suggested"),
    [
        ({"type": "linear"}, "linear"),
        ({"type": "cubic-bezier", "points": [0.42, 0, 0.58, 1]}, "ease-in-out"),
        ({"type": "cubic-bezier", "points": [0, 0, 0.58, 1]}, "ease-out"),
        ({"type": "cubic-bezier", "points": [0.42, 0, 1, 1]}, "ease-in"),
        ({"type": "cubic-bezier", "points": [0.68, -0.55, 0.265, 1.55]}, "cubic-bezier"),
        ({"type": "spring", "stiffness": 170, "damping": 12, "mass": 1}, "spring"),
    ],
)
def test_fits_name_the_curve(spec: dict[str, Any], suggested: str) -> None:
    res = _fit(*_ideal(spec))
    assert res["status"] == "fitted" and res["suggested"] == suggested and res["quality"] == "good"
    assert res["from"] == 26 and res["to"] == 144
    best = _candidate(res, suggested)
    assert best["rms"] < 0.4  # about the whole-pixel rounding
    if suggested not in ("spring",):
        assert abs(best["startMs"] - 500) < 70 and abs(best["durationMs"] - 1500) < 140
    if suggested == "cubic-bezier":
        assert _curve_gap(best["points"], spec["points"]) < 0.02
    if suggested == "spring":
        s = best["spring"]
        assert abs(s["stiffness"] - 170) < 170 * 0.03 and abs(s["damping"] - 12) < 12 * 0.03
        assert abs(best["startMs"] - 500) < 20


def test_spring_time_does_not_depend_on_the_frame_rate() -> None:
    spec = {"type": "spring", "stiffness": 300, "damping": 20, "mass": 1}
    res = _fit(*_ideal(spec, fps=60, a=30, b=120))
    s = _candidate(res, "spring")["spring"]
    assert res["suggested"] == "spring"
    assert abs(s["stiffness"] - 300) < 9 and abs(s["damping"] - 20) < 0.6


def test_moves_and_why_some_are_not_fitted() -> None:
    v = np.array([10.0] * 10 + list(np.linspace(10, 50, 11))[1:] + [50.0] * 10 + [50, 52, 55, 52, 50] + [50.0] * 10)
    moves = fitting.find_moves(v, eps=1.0, min_amp=3.0, min_rest=3)
    assert [m["run"] for m in moves][0][0] in (8, 9, 10)
    assert len(moves) == 2  # the slide and the bump
    t = np.arange(len(v)) / 30
    bump = fitting.fit_move(t, v, moves[1], noise=0.3)
    assert bump["status"] == "returns"
    # Noise under min_amp is not a move.
    assert fitting.find_moves(np.array([5.0, 5.4, 4.8, 5.2] * 10), eps=1.0, min_amp=3.0, min_rest=3) == []
    # Under way at the start, or not at rest by the end.
    ramp = np.linspace(0, 40, 30)
    (m,) = fitting.find_moves(ramp, eps=1.0, min_amp=3.0, min_rest=3)
    assert fitting.fit_move(np.arange(30) / 30, ramp, m, noise=0.3)["status"] == "startsBefore"
    tail = np.concatenate([np.zeros(10), np.linspace(0, 40, 20)])
    (m,) = fitting.find_moves(tail, eps=1.0, min_amp=3.0, min_rest=3)
    assert fitting.fit_move(np.arange(30) / 30, tail, m, noise=0.3)["status"] == "unfinished"


def test_spring_settle_time() -> None:
    assert fitting.spring_settle_ms(13.04, 0.46) == pytest.approx(768, abs=5)
    assert 0 < fitting.spring_settle_ms(10.0, 1.5) < 5000


# -- tracking the synthetic motion clip -----------------------------------------------------------


def _errors(
    detail: dict[str, Any], block: dict[str, Any], w: int = 320, h: int = 180
) -> tuple[list[float], list[float]]:
    centre, size = [], []
    for r in detail["measured"]["frames"]:
        tx, ty, tw, th = block["boxes"][r["frame"]]
        centre.append(max(abs(r["cx"] - (tx + tw / 2) * w), abs(r["cy"] - (ty + th / 2) * h)))
        size.append(max(abs(r["w"] - tw * w), abs(r["h"] - th * h)))
    return centre, size


@pytest.fixture(scope="module")
def motion(clip_set: ClipSet, tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    """motion-30: every block tracked from its box on frame 0."""
    folder, truth = clip_set
    blocks = truth["motion-30.webm"]["blocks"]
    out = tmp_path_factory.mktemp("track out")
    return {
        "blocks": blocks,
        "details": [_result(_run(folder / "motion-30.webm", out, box=b["boxes"][0])) for b in blocks],
    }


def test_follows_each_block(motion: dict[str, Any]) -> None:
    for k, (block, detail) in enumerate(zip(motion["blocks"], motion["details"], strict=True)):
        rows = detail["measured"]["frames"]
        assert len(rows) == 90 and detail["measured"]["lost"] is None, k
        assert all(r["state"] == "ok" and r["score"] >= 0.9 for r in rows), k
        centre, size = _errors(detail, block)
        # The truth is not rounded; the clip draws whole pixels (up to 0.5 px off by itself).
        assert np.median(centre) <= 0.6 and max(centre) <= 2.5, (k, np.median(centre), max(centre))
        assert np.median(size) <= 0.5 and max(size) <= 3.5, (k, np.median(size), max(size))
        assert [r["frame"] for r in rows] == list(range(90))
        assert rows[45]["at"] == "01s15f" and rows[45]["ms"] == 1500.0


def test_names_each_blocks_easing(motion: dict[str, Any]) -> None:
    d = motion["details"]
    for k, kind in enumerate(["linear", "ease-in-out", "cubic-bezier", "spring"]):
        (x,) = _moves(d[k], "x")
        assert x["status"] == "fitted" and x["suggested"] == kind and x["quality"] == "good", (k, x.get("suggested"))
        assert _moves(d[k], "y") == [] and _moves(d[k], "width") == [] and _moves(d[k], "height") == []
        assert abs(x["from"] - 25.6) < 0.8 and abs(x["to"] - 144.0) < 0.8, (k, x["from"], x["to"])
    back = _candidate(_moves(d[2], "x")[0], "cubic-bezier")
    assert _curve_gap(back["points"], [0.68, -0.55, 0.265, 1.55]) < 0.03
    sp = _candidate(_moves(d[3], "x")[0], "spring")["spring"]
    assert abs(sp["stiffness"] - 170) < 170 * 0.05 and abs(sp["damping"] - 12) < 12 * 0.05
    # The last block grows in place: its centre stays, width and height ease out.
    assert _moves(d[4], "x") == [] and _moves(d[4], "y") == []
    for prop in ("width", "height"):
        (mv,) = _moves(d[4], prop)
        assert mv["suggested"] == "ease-out" and mv["quality"] == "good", prop
    summary_fits = [f for f in d[4]["fitted"]["properties"]["width"]]
    assert summary_fits[0]["at"].startswith("00s1")


def test_pictures_and_summary(motion: dict[str, Any], clip_set: ClipSet, tmp_path: Path) -> None:
    folder, _ = clip_set
    snap = _run(folder / "motion-30.webm", tmp_path, box=motion["blocks"][3]["boxes"][0])
    s = snap["result"]["summary"]
    assert s["tracked"] == 90 and s["lost"] is None and s["images"] == 2 and s["fitted"] == 1
    assert s["fits"][0].startswith("x m1@00s1") and "spring" in s["fits"][0]
    detail = _result(snap)
    path, curves = detail["images"]
    assert path["name"] == "path" and path["width"] == 640  # a 320 px video is drawn twice as large
    assert curves["name"] == "curves" and curves["width"] * curves["height"] <= 1_150_000
    assert "not the animation's real parameters" in detail["fitted"]["about"]


def test_sixty_fps(clip_set: ClipSet, tmp_path: Path) -> None:
    folder, truth = clip_set
    block = truth["motion-60.webm"]["blocks"][3]
    detail = _result(_run(folder / "motion-60.webm", tmp_path, box=block["boxes"][0]))
    centre, _ = _errors(detail, block)
    assert max(centre) <= 2.5
    (x,) = _moves(detail, "x")
    sp = _candidate(x, "spring")["spring"]
    assert x["suggested"] == "spring" and abs(sp["stiffness"] - 170) < 9 and abs(sp["damping"] - 12) < 0.6


# -- leaving the picture, bad boxes ---------------------------------------------------------------


@pytest.fixture(scope="module")
def exits(tmp_path_factory: pytest.TempPathFactory) -> Path:
    clip = tmp_path_factory.mktemp("track exit 出画") / "exit.webm"
    synth.make_clip(
        clip,
        synth.ClipSpec(
            frames=60,
            fps=Fraction(30),
            texture=False,
            index_marks=False,
            blocks=[synth.Block(10, 40, (0.5, 0.4, 0.15, 0.2), (1.1, 0.4, 0.15, 0.2), color=(90, 200, 250))],
        ),
    )
    return clip


def test_a_region_leaving_the_picture_is_lost(exits: Path, tmp_path: Path) -> None:
    detail = _result(_run(exits, tmp_path, box=[0.5, 0.4, 0.15, 0.2]))
    rows = detail["measured"]["frames"]
    lost = detail["measured"]["lost"]
    assert lost is not None and 25 <= lost["frame"] <= 40
    assert rows[-1]["frame"] == lost["frame"] - 1  # nothing reported after
    assert any(r["state"] == "low" and r["inside"] < 0.6 for r in rows)  # partly outside before it is lost
    assert all(r["state"] == "ok" for r in rows if r["inside"] >= 0.99)
    (x,) = _moves(detail, "x")
    assert x["status"] in ("unfinished", "unreliable")


def test_a_flat_box_is_refused(exits: Path, tmp_path: Path) -> None:
    snap = _run(exits, tmp_path, box=[0.05, 0.05, 0.1, 0.1])  # plain background
    assert snap["state"] == "failed" and snap["error"]["code"] == "E_TRACK_FLAT"


@pytest.mark.parametrize(
    ("params", "code"),
    [
        ({}, "E_TASK_BAD_PARAMS"),
        ({"box": [0.5, 0.5, 0.6, 0.1]}, "E_TASK_BAD_PARAMS"),
        ({"box": [0.1, 0.1, 0, 0.1]}, "E_TASK_BAD_PARAMS"),
        ({"box": [0.1, 0.1, 0.2, 0.2], "fit": "yes"}, "E_TASK_BAD_PARAMS"),
        ({"box": [0.1, 0.1, 0.2, 0.2], "start": 10, "end": 10}, "E_TRACK_RANGE"),
        ({"box": [0.1, 0.1, 0.2, 0.2], "end": 99}, "E_TRACK_RANGE"),
        ({"box": [0.4, 0.4, 0.01, 0.01]}, "E_TRACK_BOX"),
    ],
)
def test_bad_params(exits: Path, tmp_path: Path, params: dict[str, Any], code: str) -> None:
    runner = tasks.TaskRunner(lambda _u: None, workers=1)
    try:
        try:
            snap = runner.start("track", str(exits), str(tmp_path), params)
        except Exception as e:  # refused before it starts
            assert getattr(e, "code", None) == code
            return
        while snap["state"] in ("queued", "running"):
            time.sleep(0.02)
            snap = runner.status(snap["taskId"])
        assert snap["state"] == "failed" and snap["error"]["code"] == code
    finally:
        runner.shutdown()
