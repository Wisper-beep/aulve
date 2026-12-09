"""``compare``: an original against its replica (docs/01-DESIGN.md section 7)."""

from __future__ import annotations

import json
import time
from fractions import Fraction
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from aulve_engine import media, synth, tasks
from aulve_engine.analyses import compare
from aulve_engine.errors import AulveError
from aulve_engine.frameaddr import create_timeline
from aulve_engine.synth import Block, ClipSpec

SRC, DST = (0.05, 0.3, 0.2, 0.3), (0.7, 0.3, 0.2, 0.3)


def _spec(fps: int, start: int, end: int, frames: int) -> ClipSpec:
    return ClipSpec(
        frames=frames,
        fps=Fraction(fps),
        blocks=[Block(start, end, SRC, DST, color=(250, 230, 90))],
        texture_speed=0,
        index_marks=False,  # frame digits would differ between the clips
        seed=7,
    )


@pytest.fixture(scope="module")
def built(tmp_path_factory: pytest.TempPathFactory) -> Path:
    folder = tmp_path_factory.mktemp("compare clips 对比")
    synth.make_clip(folder / "orig.webm", _spec(30, 10, 40, 60))  # slides over frames 10-40
    synth.make_clip(folder / "same60.webm", _spec(60, 20, 80, 120))  # the same movement at 60 fps
    synth.make_clip(folder / "late.webm", _spec(30, 16, 46, 60))  # 6 frames (200 ms) later
    return folder


def _run(original: Path, replica: Path, out: Path, **params: Any) -> dict[str, Any]:
    updates: list[dict[str, Any]] = []
    runner = tasks.TaskRunner(updates.append, workers=2)
    try:
        given = {
            "other": str(replica),
            "otherFp": media.fingerprint(replica),
            "label": "m1@",
            "otherLabel": "m2@",
            **params,
        }
        snap = runner.start("compare", str(original), str(out), given, meta={"media": "m1"})
        while snap["state"] in ("queued", "running"):
            time.sleep(0.02)
            snap = runner.status(snap["taskId"])
        return snap
    finally:
        runner.shutdown()


def _result(snap: dict[str, Any]) -> dict[str, Any]:
    assert snap["state"] == "done", snap.get("error")
    return json.loads(Path(snap["result"]["file"]).read_text("utf-8"))


def test_ssim() -> None:
    rng = np.random.default_rng(3)
    img = (rng.random((90, 160, 3)) * 255).astype(np.uint8)
    assert compare.ssim(img, img.copy()) == pytest.approx(1.0)
    noisy = np.clip(img.astype(np.int16) + rng.normal(0, 40, img.shape), 0, 255).astype(np.uint8)
    assert compare.ssim(img, noisy) < 0.9
    assert compare.ssim(img, 255 - img) < 0.1


def test_frame_on_screen() -> None:
    tl = create_timeline({"kind": "cfr", "fps": [30, 1], "frameCount": 30})
    assert compare.frame_on_screen(tl, Fraction(0)) == 0
    assert compare.frame_on_screen(tl, Fraction(1, 30)) == 1
    assert compare.frame_on_screen(tl, Fraction(1, 30) - Fraction(1, 1000)) == 0
    assert compare.frame_on_screen(tl, Fraction(-1, 100)) is None
    assert compare.frame_on_screen(tl, Fraction(1)) is None


def test_segments() -> None:
    values = [(0, 1.0, 0.0), (1, 0.8, 0.0), (2, 0.85, 0.0), (3, 0.95, 0.0), (4, 0.5, 0.0), (5, 0.99, 0.0)]
    assert compare.segments(values, 0.9, 0.01) == [(4, 4, 0.5, 0.0), (1, 2, 0.8, 0.0)]
    # A small part of the picture differing counts, though SSIM stays high.
    assert compare.segments([(0, 0.99, 0.0), (1, 0.97, 0.05), (2, 0.99, 0.0)], 0.9, 0.01) == [(1, 1, 0.97, 0.05)]


def test_identical(built: Path, tmp_path: Path) -> None:
    res = _result(_run(built / "orig.webm", built / "orig.webm", tmp_path))
    s = res["summary"]
    assert s["compared"] == 60 and s["ssimMean"] >= 0.999 and s["segments"] == 0 and s["regions"] == 0
    assert s["unmatched"] == 0 and not s.get("shapeMismatch")


def test_frame_rates_line_up_by_time(built: Path, tmp_path: Path) -> None:
    res = _result(_run(built / "orig.webm", built / "same60.webm", tmp_path))
    s = res["summary"]
    assert s["compared"] == 60 and s["segments"] == 0
    assert s["ssimMin"] > 0.95 and s["differing"] == 0
    assert all(r["otherFrame"] == 2 * r["frame"] for r in res["rows"])


def test_a_late_replica_shows_where_and_when(built: Path, tmp_path: Path) -> None:
    res = _result(_run(built / "orig.webm", built / "late.webm", tmp_path))
    assert res["summary"]["segments"] >= 1
    worst = res["segments"][0]
    assert 10 <= worst["start"] <= worst["end"] <= 46
    assert worst["at"].startswith("m1@") and worst["otherAt"].startswith("m2@")
    # Where: the band the block slides along.
    x, y, w, h = res["regions"][0]["box"]
    assert abs(y - SRC[1] * 180) <= 4 and abs(h - SRC[3] * 180) <= 4
    assert x < 0.3 * 320 and x + w > 0.7 * 320
    # The pictures show the worst moments with their SSIM.
    assert any(r["reason"] == "worst" for r in res["rows"])
    assert res["summary"]["images"] == 2 and sorted(res["files"]) == ["compare1", "compare2"]


def test_offset_aligns_a_late_replica(built: Path, tmp_path: Path) -> None:
    res = _result(_run(built / "orig.webm", built / "late.webm", tmp_path, offsetMs=200))
    s = res["summary"]
    assert s["segments"] == 0 and s["ssimMin"] > 0.95
    assert s["unmatched"] == 6  # the replica ends 6 frames into the original's last 200 ms
    assert all(r["otherFrame"] == r["frame"] + 6 for r in res["rows"])


def test_range_and_rows(built: Path, tmp_path: Path) -> None:
    res = _result(_run(built / "orig.webm", built / "same60.webm", tmp_path, start=10, end=19, count=3))
    assert res["summary"]["compared"] == 10 and res["summary"]["images"] == 1
    assert len(res["rows"]) == 3 and res["range"]["at"] == "00s10f..00s19f"
    image = res["images"][0]
    assert image["width"] <= 1568 and image["width"] * image["height"] <= 1_150_000


def test_changed_replica_is_refused(built: Path, tmp_path: Path) -> None:
    snap = _run(built / "orig.webm", built / "late.webm", tmp_path, otherFp="fp1-0000")
    assert snap["state"] == "failed" and snap["error"]["code"] == "E_COMPARE_CHANGED"
    snap = _run(built / "orig.webm", built / "late.webm", tmp_path, offsetMs=10_000)
    assert snap["state"] == "failed" and snap["error"]["code"] == "E_COMPARE_NO_OVERLAP"


@pytest.mark.parametrize(
    "params",
    [{}, {"other": "x"}, {"other": "x", "otherFp": "f", "count": 0}, {"other": "x", "otherFp": "f", "threshold": 0}],
)
def test_bad_params(params: dict[str, Any]) -> None:
    with pytest.raises(AulveError) as e:
        tasks.normalize_params(tasks.REGISTRY["compare"], params)
    assert e.value.code == "E_TASK_BAD_PARAMS"
