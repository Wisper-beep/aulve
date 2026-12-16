"""Stills of a piece and their contact sheet (aulve_render_preview)."""

from __future__ import annotations

import json
from pathlib import Path

import cv2
import numpy as np
import pytest

from aulve_engine import cli
from aulve_engine.errors import AulveError
from aulve_engine.stills import make_stills

W, H = 320, 180


def _raw(folder: Path, frame: int, color: tuple[int, int, int]) -> str:
    """A raw BGRA frame of one colour (given as RGB), as the desktop app writes it."""
    px = np.zeros((H, W, 4), np.uint8)
    px[:, :, 0], px[:, :, 1], px[:, :, 2], px[:, :, 3] = color[2], color[1], color[0], 255
    path = folder / f"f{frame}.bgra"
    px.tofile(path)
    return str(path)


def _decode(path: str) -> np.ndarray:
    img = cv2.imdecode(np.frombuffer(Path(path).read_bytes(), np.uint8), cv2.IMREAD_COLOR)
    assert img is not None
    return cv2.cvtColor(img, cv2.COLOR_BGR2RGB)


def test_stills_are_scaled_pngs_and_the_sheet_labels_each(tmp_path: Path) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    out = tmp_path / "预览 out"  # non-ASCII folder: cv2.imwrite cannot write there on Windows
    colors = {0: (255, 0, 0), 45: (0, 255, 0), 89: (0, 0, 255)}
    frames = [{"raw": _raw(raw, f, c), "frame": f, "label": f"label{f}", "note": f"#{f}"} for f, c in colors.items()]
    result = make_stills({"width": W, "height": H, "frames": frames, "outDir": str(out), "maxWidth": 160})

    assert [s["frame"] for s in result["stills"]] == [0, 45, 89]
    for s in result["stills"]:
        assert (s["width"], s["height"]) == (160, 90)
        pic = _decode(s["file"])
        assert pic.shape == (90, 160, 3)
        assert np.abs(pic[45, 80].astype(int) - np.array(colors[s["frame"]])).max() <= 2
    sheet = _decode(result["sheet"]["file"])
    assert sheet.shape[:2] == (result["sheet"]["height"], result["sheet"]["width"])
    # Each tile shows its frame's colour where the layout put it.
    for s in result["stills"]:
        x, y, w, h = s["tile"]
        assert np.abs(sheet[y + h // 2, x + w // 2].astype(int) - np.array(colors[s["frame"]])).max() <= 12
    assert sorted(p.name for p in out.iterdir()) == ["f0.png", "f45.png", "f89.png", "sheet.jpg"]


def test_stills_are_never_enlarged(tmp_path: Path) -> None:
    frames = [{"raw": _raw(tmp_path, 3, (9, 9, 9)), "frame": 3}]
    result = make_stills({"width": W, "height": H, "frames": frames, "outDir": str(tmp_path / "o"), "maxWidth": 1000})
    assert (result["stills"][0]["width"], result["stills"][0]["height"]) == (W, H)


def test_stills_reject_wrong_input(tmp_path: Path) -> None:
    with pytest.raises(AulveError, match="No frames"):
        make_stills({"width": W, "height": H, "frames": [], "outDir": str(tmp_path)})
    short = tmp_path / "short.bgra"
    short.write_bytes(b"\0" * 10)
    with pytest.raises(AulveError) as e:
        make_stills({"width": W, "height": H, "frames": [{"raw": str(short), "frame": 0}], "outDir": str(tmp_path)})
    assert e.value.code == "E_STILLS_INPUT"


def test_stills_command_prints_one_done_line(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    spec = tmp_path / "spec.json"
    frames = [{"raw": _raw(tmp_path, 0, (1, 2, 3)), "frame": 0, "label": "00s00f"}]
    spec.write_text(
        json.dumps({"width": W, "height": H, "frames": frames, "outDir": str(tmp_path / "o")}), encoding="utf-8"
    )
    assert cli.main(["stills", "--spec", str(spec)]) == 0
    line = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert line["event"] == "done"
    assert Path(line["sheet"]["file"]).is_file()

    spec.write_text(
        json.dumps({"width": W, "height": H, "frames": [], "outDir": str(tmp_path / "o")}), encoding="utf-8"
    )
    assert cli.main(["stills", "--spec", str(spec)]) == 2
    assert json.loads(capsys.readouterr().out.strip())["error"]["code"] == "E_STILLS_INPUT"
