"""Stills of a piece and a contact sheet of them, for aulve_render_preview (docs/01-DESIGN.md section 9.6).

The desktop app draws the frames (the same page and capture as a render) and writes each as raw
BGRA bytes; this writes each frame as a PNG no wider than ``maxWidth`` and lays them out in one
labelled JPEG sheet, with the layout and lettering of the frames analysis. The raw files are the
app's to remove.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np

from .analyses.frames import BG, DIM_TEXT, GAP, LABEL_H, TEXT, _encode, _text, _text_width, fit, sheet_layout
from .errors import AulveError

MAX_STILLS = 24
SHEET_EDGE = 1600


def _read_raw(path: str, width: int, height: int) -> np.ndarray:
    """RGB pixels of a raw BGRA frame (opaque: premultiplied or not is the same)."""
    data = np.fromfile(path, np.uint8)
    if data.size != width * height * 4:
        raise AulveError("E_STILLS_INPUT", f"{Path(path).name} has {data.size} bytes, not {width}x{height}x4")
    bgra = data.reshape(height, width, 4)
    return np.ascontiguousarray(bgra[:, :, 2::-1])


def _write_png(path: Path, rgb: np.ndarray) -> None:
    import cv2

    ok, buf = cv2.imencode(".png", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
    if not ok:
        raise AulveError("E_STILLS_ENCODE", "Could not encode a still")
    path.write_bytes(bytes(buf))  # not cv2.imwrite: it cannot write to non-ASCII paths on Windows


def make_stills(spec: dict[str, Any]) -> dict[str, Any]:
    """Write ``f<frame>.png`` for each frame and ``sheet.jpg`` into ``spec['outDir']``."""
    import cv2

    width, height = int(spec["width"]), int(spec["height"])
    frames = spec.get("frames") or []
    if not frames:
        raise AulveError("E_STILLS_INPUT", "No frames")
    if len(frames) > MAX_STILLS:
        raise AulveError("E_STILLS_INPUT", f"At most {MAX_STILLS} frames")
    out = Path(spec["outDir"])
    out.mkdir(parents=True, exist_ok=True)
    max_w = max(16, int(spec.get("maxWidth", 480)))
    tw, th = fit(width, height, max_w, max_w * 4)
    pictures: list[np.ndarray] = []
    stills: list[dict[str, Any]] = []
    for f in frames:
        rgb = _read_raw(str(f["raw"]), width, height)
        small = cv2.resize(rgb, (tw, th), interpolation=cv2.INTER_AREA) if (tw, th) != (width, height) else rgb
        name = f"f{int(f['frame'])}.png"
        _write_png(out / name, small)
        pictures.append(small)
        stills.append({"frame": int(f["frame"]), "file": str(out / name), "width": tw, "height": th})

    lay = sheet_layout(len(pictures), tw, th, int(spec.get("maxEdge", SHEET_EDGE)))
    img = np.full((lay["height"], lay["width"], 3), BG, np.uint8)
    sw, sh = lay["tileW"], lay["tileH"]
    for k, (f, pic) in enumerate(zip(frames, pictures, strict=True)):
        r, c = divmod(k, lay["cols"])
        x, y = GAP + c * (sw + GAP), GAP + r * (sh + LABEL_H + GAP)
        img[y : y + sh, x : x + sw] = (
            pic if (sw, sh) == (tw, th) else cv2.resize(pic, (sw, sh), interpolation=cv2.INTER_AREA)
        )
        label = str(f.get("label", f"#{f['frame']}"))
        note = str(f.get("note", ""))
        base = y + sh + 19
        used = (
            _text(img, label, x + 3, base, TEXT)
            if _text_width(label) <= sw - 6
            else _text(img, label, x + 3, base, TEXT, 0.45)
        )
        if note and _text_width(note, 0.45) <= sw - used - 14:
            _text(img, note, x + sw - 3 - _text_width(note, 0.45), base, DIM_TEXT, 0.45)
        stills[k]["tile"] = [x, y, sw, sh]
    sheet = out / "sheet.jpg"
    sheet.write_bytes(_encode(img))
    return {"stills": stills, "sheet": {"file": str(sheet), "width": lay["width"], "height": lay["height"]}}


def cli_stills(args: Any, print_line: Callable[[str], None]) -> int:
    try:
        with open(args.spec, encoding="utf-8") as f:
            spec = json.load(f)
        print_line(json.dumps({"event": "done", **make_stills(spec)}))
        return 0
    except AulveError as e:
        print_line(json.dumps({"event": "error", "error": e.to_json()}))
        return 2
