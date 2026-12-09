"""``frames``: contact sheets, onion views and change heat maps (docs/01-DESIGN.md section 7)."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import pytest

from aulve_engine import synth, tasks
from aulve_engine.analyses import frames
from aulve_engine.errors import AulveError
from aulve_engine.synth import Block, ClipSpec

SLIDE = Block(20, 70, (0.05, 0.4, 0.1, 0.2), (0.75, 0.4, 0.1, 0.2), color=(250, 230, 90))


def _run(clip: Path, out: Path, params: dict[str, Any] | None = None) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    updates: list[dict[str, Any]] = []
    runner = tasks.TaskRunner(updates.append, workers=2)
    try:
        snap = runner.start("frames", str(clip), str(out), params, meta={"media": "m1"})
        while snap["state"] in ("queued", "running"):
            time.sleep(0.02)
            snap = runner.status(snap["taskId"])
        return snap, updates
    finally:
        runner.shutdown()


def _result(snap: dict[str, Any]) -> dict[str, Any]:
    assert snap["state"] == "done", snap.get("error")
    return json.loads(Path(snap["result"]["file"]).read_text("utf-8"))


def _image(res_file: Path, res: dict[str, Any], name: str) -> np.ndarray:
    path = res_file.parent / res["files"][name]
    img = cv2.imdecode(np.frombuffer(path.read_bytes(), np.uint8), cv2.IMREAD_COLOR)
    assert img is not None
    return img


def _kinds(updates: list[dict[str, Any]]) -> set[str]:
    return {u["kind"] for u in updates}


@pytest.fixture(scope="module")
def built(tmp_path_factory: pytest.TempPathFactory) -> Path:
    folder = tmp_path_factory.mktemp("frames clips 联系表")
    # One block slides right between frames 20 and 70 over a still background.
    synth.make_clip(
        folder / "slide.webm",
        ClipSpec(frames=90, blocks=[SLIDE], texture_speed=0, small_digits=True, seed=4),
    )
    # Nothing moves but the small frame digits in the corner.
    synth.make_clip(
        folder / "still.webm",
        ClipSpec(
            frames=60,
            blocks=[Block(0, 0, (0.4, 0.4, 0.2, 0.2), (0.4, 0.4, 0.2, 0.2))],
            texture_speed=0,
            small_digits=True,
            seed=5,
        ),
    )
    return folder


def _truth_px(folder: Path, name: str, frame: int) -> list[float]:
    truth = json.loads((folder / f"{name}.truth.json").read_text("utf-8"))
    w, h = truth["size"]
    x, y, bw, bh = truth["blocks"][0]["boxes"][frame]
    return [x * w, y * h, bw * w, bh * h]


# -- picking and layout ---------------------------------------------------------------------------


def test_pick_even() -> None:
    assert frames.pick_even(0, 99, 5) == [0, 25, 50, 74, 99]
    assert frames.pick_even(10, 13, 8) == [10, 11, 12, 13]
    assert frames.pick_even(0, 99, 1) == [49]


def test_pick_motion_spends_frames_where_the_picture_changes() -> None:
    motion = np.zeros(200)
    motion[100:120] = 1.0
    picks = frames.pick_motion(0, 199, 10, motion, [(0, "start"), (199, "end"), (50, "cut")])
    got = dict(picks)
    assert got[0] == "start" and got[199] == "end" and got[50] == "cut"
    assert sum(100 <= i < 120 for i in got) >= 5
    # The first frames come first when the budget is short.
    assert frames.pick_motion(0, 199, 2, motion, [(0, "start"), (199, "end"), (50, "cut")]) == [
        (0, "start"),
        (199, "end"),
    ]


@pytest.mark.parametrize("size", [(1920, 1080), (1080, 1920), (320, 180), (4000, 500)])
def test_sheet_layout_stays_within_the_image_limits(size: tuple[int, int]) -> None:
    w, h = size
    for n in range(1, 13):
        lay = frames.sheet_layout(n, w, h, 1568)
        assert lay["width"] <= 1568 and lay["height"] <= 1568
        assert lay["width"] * lay["height"] <= frames.MAX_AREA
        assert lay["tileW"] <= w  # never enlarged
        assert abs(lay["tileH"] / lay["tileW"] - h / w) < 0.02
        assert lay["cols"] * lay["rows"] >= n and lay["cols"] * (lay["rows"] - 1) < n


def test_twelve_hd_frames_fit_one_image_of_about_1500_tokens() -> None:
    lay = frames.sheet_layout(12, 1920, 1080, 1568)
    assert (lay["cols"], lay["rows"]) in ((3, 4), (4, 3))
    assert lay["width"] * lay["height"] / frames.TOKEN_PIXELS <= 1540


def test_dhash() -> None:
    rng = np.random.default_rng(1)
    img = (rng.random((90, 160, 3)) * 255).astype(np.uint8)
    assert frames.hamming(frames.dhash(img), frames.dhash(img.copy())) == 0
    assert frames.hamming(frames.dhash(img), frames.dhash(255 - img)) > 40


def test_only_a_sheet_picked_by_motion_needs_scan() -> None:
    kind = tasks.REGISTRY["frames"]
    need = kind.needs_for
    assert need({**frames.DEFAULTS}) == ("scan",)
    assert need({**frames.DEFAULTS, "pick": "motion"}) == ("scan",)
    assert need({**frames.DEFAULTS, "pick": "even"}) == ()
    assert need({**frames.DEFAULTS, "view": "onion"}) == ()
    assert need({**frames.DEFAULTS, "view": "diff"}) == ()


# -- sheets ---------------------------------------------------------------------------------------


def test_sheet_by_motion_has_every_cut(clip_set: tuple[Path, dict[str, dict[str, Any]]], tmp_path: Path) -> None:
    folder, truth = clip_set
    t = truth["scan-30.webm"]
    snap, updates = _run(folder / "scan-30.webm", tmp_path, {"label": "m1@"})
    res = _result(snap)
    assert "scan" in _kinds(updates)  # it ran scan first, as a task of its own
    got = {f["frame"]: f["reason"] for f in res["frames"]}
    assert got[0] == "start" and got[t["frames"] - 1] == "end"
    for cut in t["cuts"]:
        assert got.get(cut) == "cut", (cut, got)
    assert res["summary"]["images"] == 1 and res["summary"]["frames"] == 12
    assert res["summary"]["tokens"] <= 1600
    image = res["images"][0]
    img = _image(Path(snap["result"]["file"]), res, "sheet1")
    assert img.shape[1] == image["width"] and img.shape[0] == image["height"]
    for f in res["frames"]:
        x, y, w, h = f["tile"]
        assert x + w <= image["width"] and y + h <= image["height"]
        assert f["at"] and f["ms"] == pytest.approx(t["frameTimesMs"][f["frame"]], abs=1)


def test_tiles_show_their_frames(built: Path, tmp_path: Path) -> None:
    """Each tile is the frame it is labelled with: the block is where the truth says, in that tile."""
    snap, _ = _run(built / "slide.webm", tmp_path, {"pick": "at", "frames": [10, 45, 80]})
    res = _result(snap)
    img = _image(Path(snap["result"]["file"]), res, "sheet1")
    for f in res["frames"]:
        x, y, w, h = f["tile"]
        bx, by, bw, bh = _truth_px(built, "slide.webm", f["frame"])
        scale = w / 320
        cx, cy = round(x + (bx + bw / 2) * scale), round(y + (by + bh / 2) * scale)
        b, g, r = (int(v) for v in img[cy, cx])
        assert r > 200 and g > 190 and b < 140, (f["frame"], (r, g, b))  # the yellow block


def test_even_sheet_needs_no_scan_and_splits_into_sheets(
    clip_set: tuple[Path, dict[str, dict[str, Any]]], tmp_path: Path
) -> None:
    folder, _ = clip_set
    snap, updates = _run(folder / "scan-30.webm", tmp_path, {"pick": "even", "count": 30})
    res = _result(snap)
    assert _kinds(updates) == {"frames"}
    # At most 12 frames per sheet, the sheets about equally full.
    kept = res["summary"]["frames"]
    assert kept + res["summary"].get("dropped", 0) == 30 and kept > 24
    assert res["summary"]["images"] == 3
    assert sorted(res["files"]) == ["sheet1", "sheet2", "sheet3"]
    per = [len(i["frames"]) for i in res["images"]]
    assert sum(per) == kept and max(per) <= 12 and max(per) - min(per) <= 1


def test_near_duplicates_are_dropped(built: Path, tmp_path: Path) -> None:
    snap, _ = _run(built / "still.webm", tmp_path, {"pick": "even", "count": 8})
    res = _result(snap)
    assert res["summary"]["frames"] == 1 and res["summary"]["dropped"] == 7
    assert all(d["sameAs"] == 0 for d in res["dropped"])


# -- onion and diff -------------------------------------------------------------------------------


def test_onion_finds_the_block_in_each_frame(built: Path, tmp_path: Path) -> None:
    picked = [20, 35, 50, 65]
    snap, _ = _run(built / "slide.webm", tmp_path, {"view": "onion", "pick": "at", "frames": picked})
    res = _result(snap)
    assert [f["frame"] for f in res["frames"]] == picked
    for f in res["frames"]:
        want = _truth_px(built, "slide.webm", f["frame"])
        boxes = [p["box"] for p in f["parts"]]
        assert any(all(abs(a - b) <= 3 for a, b in zip(box, want, strict=True)) for box in boxes), (want, boxes)
    colors = [f["color"] for f in res["frames"]]
    assert len(set(colors)) == len(colors)


def test_diff_over_a_range_finds_the_path(built: Path, tmp_path: Path) -> None:
    snap, _ = _run(built / "slide.webm", tmp_path, {"view": "diff", "start": 10, "end": 80})
    res = _result(snap)
    top = res["regions"][0]
    first, last = _truth_px(built, "slide.webm", 20), _truth_px(built, "slide.webm", 70)
    x, y, w, h = top["box"]
    assert abs(x - first[0]) <= 3 and abs(x + w - (last[0] + last[2])) <= 3
    assert abs(y - first[1]) <= 3 and abs(h - first[3]) <= 3
    # Next: the clip's time marker sliding along the bottom, and the frame digits; faint noise over the
    # still picture also counts as change.
    assert top["share"] > 0.4 and all(top["share"] > 2 * r["share"] for r in res["regions"][1:])
    assert res["summary"]["frames"] == 71 and res["step"] == 1


def test_diff_of_two_frames(built: Path, tmp_path: Path) -> None:
    snap, _ = _run(built / "slide.webm", tmp_path, {"view": "diff", "pick": "at", "frames": [70, 20]})
    res = _result(snap)
    assert [f["frame"] for f in res["frames"]] == [20, 70]
    boxes = [r["box"] for r in res["regions"]]
    for frame in (20, 70):  # where the block was and where it is now
        want = _truth_px(built, "slide.webm", frame)
        assert any(all(abs(a - b) <= 3 for a, b in zip(box, want, strict=True)) for box in boxes), (want, boxes)


def test_long_range_diff_is_sampled(clip_set: tuple[Path, dict[str, dict[str, Any]]], tmp_path: Path) -> None:
    folder, _ = clip_set
    original = frames.MAX_DIFF_FRAMES
    frames.MAX_DIFF_FRAMES = 50
    try:
        snap, _ = _run(folder / "scan-30.webm", tmp_path, {"view": "diff"})
    finally:
        frames.MAX_DIFF_FRAMES = original
    res = _result(snap)
    assert res["step"] == 5 and res["frames"][-1]["frame"] == 239


# -- parameters -----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "params",
    [
        {"view": "film"},
        {"pick": "best"},
        {"pick": "at"},
        {"frames": [-2]},
        {"frames": [True]},
        {"count": 49},
        {"view": "onion", "count": 13},
        {"view": "onion", "pick": "at", "frames": [3]},
        {"maxEdge": 100},
        {"label": "媒体@"},
        {"start": -5},
    ],
)
def test_bad_params(params: dict[str, Any]) -> None:
    with pytest.raises(AulveError) as e:
        tasks.normalize_params(tasks.REGISTRY["frames"], params)
    assert e.value.code == "E_TASK_BAD_PARAMS"


def test_frames_past_the_end(built: Path, tmp_path: Path) -> None:
    snap, _ = _run(built / "slide.webm", tmp_path, {"pick": "at", "frames": [5, 90]})
    assert snap["state"] == "failed" and snap["error"]["code"] == "E_FRAMES_RANGE"
    snap, _ = _run(built / "slide.webm", tmp_path, {"view": "diff", "pick": "at", "frames": [5, 6, 7]})
    assert snap["state"] == "failed" and snap["error"]["code"] == "E_TASK_BAD_PARAMS"
