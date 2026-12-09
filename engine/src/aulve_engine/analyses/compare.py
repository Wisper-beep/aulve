"""``compare``: an original against its replica (docs/01-DESIGN.md section 7).

The task's media is the original (A); ``other`` is the replica (B). Frames are matched by time: the
frame of B on screen at A's time plus ``offsetMs`` (so media at different frame rates line up, and a
replica that starts later can be shifted into place). For every compared pair (all frames of the range,
sampled when there are more than ``MAX_COMPARED``):

- SSIM (Wang et al. 2004: 11 x 11 Gaussian window, sigma 1.5, on luma), 1 for identical pictures;
- the share of the picture that differs (largest RGB channel difference at least ``DIFF_LEVEL``).

A frame differs when SSIM is below ``threshold`` or at least ``minArea`` of the picture differs (SSIM is a
whole-picture mean that a clearly misplaced element barely moves). Runs of differing frames are listed
worst first, with the frame addresses of both media, and the regions that differ in at least a fifth of
the differing frames as boxes.
The pictures: rows of [original | replica | difference heat map], each labelled with both frame
addresses and the SSIM, at the worst moments and evenly between them. B is scaled to A's size; a
different shape is reported, not cropped.

Everything is measured; nothing says whether a difference matters (that is for the person and the
agent to decide, docs/01-DESIGN.md section 2: metrics are shown, not enforced).
"""

from __future__ import annotations

import json
import math
from fractions import Fraction
from pathlib import Path
from typing import Any

import numpy as np

from .. import media
from ..errors import AulveError
from ..frameaddr import Timeline, create_timeline, format_frame
from ..tasks import AnalysisKind, AnalysisOutput, TaskContext, register
from . import frames as fr

SCHEMA = "aulve.compare/1"

DEFAULTS: dict[str, Any] = {
    "other": "",  # the replica's file
    "otherFp": "",  # its content fingerprint (the cache follows its content, not its path)
    "otherDir": "",  # cache folder for the replica's probe (default: next to the original's)
    "offsetMs": 0.0,  # replica time minus original time
    "start": -1,  # original frames to compare (-1: first / last)
    "end": -1,
    "count": 6,  # rows of pictures (worst moments first, then evenly)
    "threshold": 0.9,  # SSIM below this makes a frame "different"
    "minArea": 0.005,  # ... and so does this share of the picture differing (SSIM is a whole-picture mean)
    "maxEdge": 1568,
    "label": "",  # before the original's addresses, e.g. "m1@"
    "otherLabel": "",  # before the replica's addresses, e.g. "m2@"
}

MAX_COMPARED = 300
#: Frames are measured at most this wide.
WORK_WIDTH = 256
#: A pixel differs when the pictures differ there by at least this much (0-1; above compression noise).
DIFF_LEVEL = fr.CHANGE_LEVEL
MAX_ROWS = 12
ROWS_PER_IMAGE = 4
MAX_SEGMENTS = 8
C1 = (0.01 * 255) ** 2
C2 = (0.03 * 255) ** 2


def ssim(a: np.ndarray, b: np.ndarray) -> float:
    """Mean SSIM of two RGB pictures of the same size, on luma."""
    import cv2

    x = cv2.cvtColor(a, cv2.COLOR_RGB2GRAY).astype(np.float64)
    y = cv2.cvtColor(b, cv2.COLOR_RGB2GRAY).astype(np.float64)

    def blur(img: np.ndarray) -> np.ndarray:
        return cv2.GaussianBlur(img, (11, 11), 1.5)

    mx, my = blur(x), blur(y)
    sxx = blur(x * x) - mx * mx
    syy = blur(y * y) - my * my
    sxy = blur(x * y) - mx * my
    num = (2 * mx * my + C1) * (2 * sxy + C2)
    den = (mx * mx + my * my + C1) * (sxx + syy + C2)
    return float((num / den).mean())


def frame_on_screen(tl: Timeline, t: Fraction) -> int | None:
    """The frame shown at time t (the last one starting at or before it), or None outside the media."""
    if t < 0 or t >= tl.end:
        return None
    j = tl.first_at_or_after(t)
    if j >= tl.count or tl.time_of(j) > t:
        j -= 1
    return j if j >= 0 else None


def segments(
    values: list[tuple[int, float, float]], threshold: float, min_area: float
) -> list[tuple[int, int, float, float]]:
    """Runs of compared frames that differ: SSIM below ``threshold`` or at least ``min_area`` of the
    picture different. (first, last, lowest SSIM, largest area), the most different first."""
    runs: list[tuple[int, int, float, float]] = []
    current: list[tuple[int, float, float]] = []
    for i, v, area in [*values, (-1, math.inf, 0.0)]:
        if v < threshold or area >= min_area:
            current.append((i, v, area))
        elif current:
            runs.append((current[0][0], current[-1][0], min(x[1] for x in current), max(x[2] for x in current)))
            current = []
    return sorted(runs, key=lambda r: r[2] - r[3])


class _Side:
    def __init__(self, path: Path, cache: Path, what: str) -> None:
        basic = media.analyze_basic(path, cache)
        if not basic.get("hasVideo") or not basic["files"].get("timeline"):
            raise AulveError("E_MEDIA_NO_VIDEO", f"The {what} has no video stream", "compare needs pictures.")
        self.path = path
        self.tl: dict[str, Any] = json.loads(Path(basic["files"]["timeline"]).read_text(encoding="utf-8"))
        self.timeline = create_timeline(self.tl["timeline"])
        self.width, self.height = int(basic["width"]), int(basic["height"])

    def at(self, i: int) -> str:
        return format_frame(self.timeline, i)

    def ms(self, i: int) -> float:
        return round(float(self.timeline.time_of(i) * 1000), 3)


def _heat(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    return np.abs(a.astype(np.int16) - b.astype(np.int16)).max(axis=2).astype(np.float32) / 255.0


def _heat_picture(base: np.ndarray, heat: np.ndarray) -> np.ndarray:
    import cv2

    norm = np.sqrt(np.clip(heat, 0, 1))
    colored = cv2.applyColorMap((norm * 255).astype(np.uint8), cv2.COLORMAP_INFERNO)[:, :, ::-1].astype(np.float32)
    alpha = np.clip(norm * 1.6, 0, 1)[:, :, None]
    return (base.astype(np.float32) * 0.35 * (1 - alpha) + colored * alpha).astype(np.uint8)


def _pick_rows(values: list[tuple[int, float]], count: int, differing: set[int]) -> list[tuple[int, str]]:
    """Rows to show: the worst differing moments (spread out) for up to half of them, evenly spaced moments
    for the rest. ``values`` are (frame, score) in time order, lower is worse."""
    if len(values) <= count:
        return [(i, "all") for i, _ in values]
    gap = max(1, len(values) // (2 * count))
    worst: list[int] = []
    for k in sorted(range(len(values)), key=lambda k: values[k][1]):
        if values[k][0] not in differing:
            continue
        if all(abs(k - w) > gap for w in worst):
            worst.append(k)
        if len(worst) >= count // 2:
            break
    chosen = {k: "worst" for k in worst}
    spread = count - len(worst)
    while len(chosen) < count and spread <= len(values):
        for k in [round(j * (len(values) - 1) / max(1, spread - 1)) for j in range(spread)]:
            if len(chosen) < count:
                chosen.setdefault(k, "even")
        spread += 1
    return [(values[k][0], chosen[k]) for k in sorted(chosen)]


def _run(ctx: TaskContext, path: Path, params: dict[str, Any]) -> AnalysisOutput:
    import cv2

    other = Path(params["other"])
    if not other.is_file():
        raise AulveError("E_MEDIA_NOT_FOUND", f"Replica not found: {other}", "Check the path, or relink the media.")
    fp = media.fingerprint(other)
    if fp != params["otherFp"]:
        raise AulveError(
            "E_COMPARE_CHANGED",
            "The replica's content is not the one asked for (its fingerprint differs)",
            "Ask again: the app passes the current fingerprint.",
        )
    a = _Side(path, ctx.folder.parent, "original")
    b = _Side(other, Path(params["otherDir"]) if params["otherDir"] else ctx.folder.parent, "replica")
    n = a.timeline.count
    start = 0 if params["start"] < 0 else params["start"]
    end = n - 1 if params["end"] < 0 else params["end"]
    if end >= n or start > end:
        raise AulveError("E_FRAMES_RANGE", f"Frames {start}-{end} are not a range of the original (0-{n - 1})")

    offset = Fraction(params["offsetMs"]).limit_denominator(1000) / 1000
    step = max(1, math.ceil((end - start + 1) / MAX_COMPARED))
    pairs: list[tuple[int, int]] = []
    unmatched: list[int] = []
    for i in range(start, end + 1, step):
        j = frame_on_screen(b.timeline, a.timeline.time_of(i) + offset)
        if j is None:
            unmatched.append(i)
        else:
            pairs.append((i, j))
    if not pairs:
        raise AulveError(
            "E_COMPARE_NO_OVERLAP",
            "No frame of the range has a replica frame at the same time",
            "Check offsetMs (replica time minus original time) and the range.",
        )

    # Measured at a small working size (both at the original's shape); only the rows shown are decoded
    # again at the size of the picture.
    work = fr.fit(a.width, a.height, WORK_WIDTH, WORK_WIDTH)
    work_a = fr.grab(ctx, a.path, a.tl, [i for i, _ in pairs], work, share=0.4)
    work_b = fr.grab(ctx, b.path, b.tl, [j for _, j in pairs], work, share=0.4, base=0.4)
    kernel = np.ones((2, 2), np.uint8)

    measured: list[tuple[int, float, float]] = []  # (original frame, SSIM, share of the picture that differs)
    masks: dict[int, np.ndarray] = {}
    heats: dict[int, np.ndarray] = {}
    diffs: list[float] = []
    match_of = dict(pairs)
    for k, (i, j) in enumerate(pairs):
        if i not in work_a or j not in work_b:
            continue
        h = _heat(work_a[i], work_b[j])
        mask = cv2.morphologyEx((h >= DIFF_LEVEL).astype(np.uint8), cv2.MORPH_OPEN, kernel)
        measured.append((i, round(ssim(work_a[i], work_b[j]), 4), round(float(mask.mean()), 5)))
        masks[i], heats[i] = mask, h
        diffs.append(float(h.mean()))
        if k % 16 == 0:
            ctx.progress(0.8 + 0.1 * k / len(pairs), f"compared {k}/{len(pairs)}")
    if not measured:
        raise AulveError("E_FRAMES_DECODE", "No frame pair could be decoded", "The files may be damaged.")

    runs = segments(measured, params["threshold"], params["minArea"])
    # Where: over the frames that differ, the areas that differ in at least a fifth of them.
    differing = [i for i, sv, area in measured if sv < params["threshold"] or area >= params["minArea"]]
    found: list[dict[str, Any]] = []
    if differing:
        often = np.mean([masks[i] for i in differing], axis=0)
        heat = np.mean([heats[i] for i in differing], axis=0).astype(np.float32)
        found = fr._regions(heat, (often >= 0.2).astype(np.float32), a.width / work[0], a.height / work[1])
    del masks, heats

    def span(first: int, last: int) -> dict[str, Any]:
        return {
            "start": first,
            "end": last,
            "at": f"{params['label']}{a.at(first)}..{params['label']}{a.at(last)}",
            "otherAt": f"{params['otherLabel']}{b.at(match_of[first])}..{params['otherLabel']}{b.at(match_of[last])}",
        }

    listed_runs = [{**span(f, last), "ssimMin": sv, "areaMax": area} for f, last, sv, area in runs[:MAX_SEGMENTS]]

    rows_n = min(params["count"], len(measured))
    lay = fr.sheet_layout(3 * min(rows_n, ROWS_PER_IMAGE), a.width, a.height, params["maxEdge"], fixed_cols=3)
    size = (lay["tileW"], lay["tileH"])
    rows = _pick_rows([(i, sv - area) for i, sv, area in measured], rows_n, set(differing))
    pics_a = fr.grab(ctx, a.path, a.tl, [i for i, _ in rows], size, share=0.05, base=0.9)
    pics_b_raw = fr.grab(ctx, b.path, b.tl, [match_of[i] for i, _ in rows], size, share=0.05, base=0.95)
    values = [(i, sv) for i, sv, _ in measured]

    # Pictures: rows of original | replica | difference.
    images: list[dict[str, Any]] = []
    listed_rows: list[dict[str, Any]] = []
    by_frame = dict(values)
    for s_no, chunk_start in enumerate(range(0, len(rows), ROWS_PER_IMAGE), start=1):
        chunk = rows[chunk_start : chunk_start + ROWS_PER_IMAGE]
        lay_k = fr.sheet_layout(3 * len(chunk), a.width, a.height, params["maxEdge"], size[0], fixed_cols=3)
        tw, th = lay_k["tileW"], lay_k["tileH"]
        img = np.full((lay_k["height"], lay_k["width"], 3), fr.BG, np.uint8)
        for r, (i, reason) in enumerate(chunk):
            j = match_of[i]
            y = fr.GAP + r * (th + fr.LABEL_H + fr.GAP)
            pa, pb = pics_a.get(i), pics_b_raw.get(j)
            cells = [pa, pb, _heat_picture(pa, _heat(pa, pb)) if pa is not None and pb is not None else None]
            texts = [
                f"{params['label']}{a.at(i)}",
                f"{params['otherLabel']}{b.at(j)}",
                f"SSIM {by_frame.get(i, 0):.3f}",
            ]
            extras = [f"#{i} {reason}", f"#{j}", "diff"]
            for c, (cell, text, extra) in enumerate(zip(cells, texts, extras, strict=True)):
                x = fr.GAP + c * (tw + fr.GAP)
                if cell is not None:
                    if cell.shape[1] != tw or cell.shape[0] != th:
                        cell = cv2.resize(cell, (tw, th), interpolation=cv2.INTER_AREA)
                    img[y : y + th, x : x + tw] = cell
                base = y + th + 19
                used_w = fr._text(img, text, x + 3, base, fr.TEXT)
                if fr._text_width(extra, 0.45) <= tw - used_w - 14:
                    fr._text(img, extra, x + tw - 3 - fr._text_width(extra, 0.45), base, fr.DIM_TEXT, 0.45)
            listed_rows.append(
                {
                    "frame": i,
                    "at": a.at(i),
                    "otherFrame": j,
                    "otherAt": b.at(j),
                    "ssim": by_frame.get(i),
                    "reason": reason,
                    "image": f"compare{s_no}",
                }
            )
        ctx.check()
        images.append({**fr._image(ctx, f"compare{s_no}", img), "frames": [i for i, _ in chunk]})

    ssims = [v for _, v in values]
    worst_i, worst_v = min(values, key=lambda x: x[1])
    a_shape, b_shape = a.width / a.height, b.width / b.height
    summary: dict[str, Any] = {
        "compared": len(values),
        "step": step,
        "ssimMean": round(float(np.mean(ssims)), 4),
        "ssimMin": worst_v,
        "worst": f"{params['label']}{a.at(worst_i)}",
        "worstOther": f"{params['otherLabel']}{b.at(match_of[worst_i])}",
        "below": sum(v < params["threshold"] for v in ssims),
        "differing": len(differing),
        "areaMax": max(area for _, _, area in measured),
        "segments": len(runs),
        "meanDiff": round(float(np.mean(diffs)), 5),
        "regions": len(found),
        "unmatched": len(unmatched),
        "images": len(images),
        "tokens": sum(i["tokens"] for i in images),
    }
    if abs(a_shape - b_shape) > 0.01:
        summary["shapeMismatch"] = True
    detail = {
        "original": {"width": a.width, "height": a.height, "frames": n},
        "replica": {"file": str(other), "width": b.width, "height": b.height, "frames": b.timeline.count},
        "offsetMs": params["offsetMs"],
        "range": {"start": start, "end": end, "at": f"{a.at(start)}..{a.at(end)}"},
        "segments": listed_runs,
        "regions": found[: fr.MAX_REGIONS],
        "rows": listed_rows,
        "images": images,
        "unmatched": unmatched[:50],
        "ssim": {
            "about": "per compared original frame: SSIM against the replica frame on screen at the same time "
            "(11 x 11 Gaussian window, sigma 1.5, luma, at the working size); 1 is identical",
            "frames": [i for i, _ in values],
            "values": ssims,
        },
        "area": {
            "about": f"per compared original frame: share of the picture that differs by at least {DIFF_LEVEL:g} "
            "(largest RGB channel difference, specks removed)",
            "values": [area for _, _, area in measured],
        },
        "about": "original (left) and replica (middle) matched by time (replica time = original time + offsetMs), "
        "with the difference (right; largest RGB channel difference, square root, over the original). A frame "
        f"differs when its SSIM is below {params['threshold']:g} or at least {params['minArea']:g} of the picture "
        "differs; segments: runs of such frames, most different first. regions: the areas that differ in at least "
        "a fifth of the differing frames, largest share of the difference first, boxes in the original's pixels. "
        "The replica is scaled to the original's size"
        + ("; their shapes differ (shapeMismatch)" if summary.get("shapeMismatch") else ""),
    }
    return AnalysisOutput(summary=summary, detail=detail, files={i["name"]: i["file"] for i in images})


def _validate(params: dict[str, Any]) -> None:
    def bad(message: str) -> AulveError:
        return AulveError("E_TASK_BAD_PARAMS", f"compare {message}")

    if not params["other"]:
        raise bad("needs other (the replica's file)")
    if not params["otherFp"]:
        raise bad("needs otherFp (the replica's fingerprint)")
    for key in ("start", "end"):
        if not isinstance(params[key], int) or params[key] < -1:
            raise bad(f"{key} must be a frame number (or -1)")
    if not isinstance(params["count"], int) or not 1 <= params["count"] <= MAX_ROWS:
        raise bad(f"count must be 1-{MAX_ROWS}")
    if not 0 < params["threshold"] <= 1:
        raise bad("threshold must be more than 0 and at most 1")
    if not 0 < params["minArea"] <= 1:
        raise bad("minArea must be more than 0 and at most 1")
    if abs(params["offsetMs"]) > 24 * 3600 * 1000:
        raise bad("offsetMs is out of range")
    if not isinstance(params["maxEdge"], int) or not 256 <= params["maxEdge"] <= 4096:
        raise bad("maxEdge must be 256-4096")
    for key in ("label", "otherLabel"):
        if len(params[key]) > 16 or not all(32 <= ord(c) < 127 for c in params[key]):
            raise bad(f"{key} must be at most 16 plain ASCII characters")


KIND = register(
    AnalysisKind(
        name="compare",
        schema=SCHEMA,
        version=1,
        defaults=DEFAULTS,
        run=_run,
        validate=_validate,
        title="Compare",
    )
)

__all__ = ["KIND", "frame_on_screen", "segments", "ssim"]
