"""``track``: follow one region through a range of frames and fit easings to how it moves
(docs/01-DESIGN.md section 7: lightweight region tracking, M2 step 7b).

The region is given on the first frame of the range (``box``: x, y, w, h as 0-1 of the picture, like
annotations); nothing is detected automatically. It is followed frame by frame with template matching
(OpenCV ``matchTemplate``, normalized cross-correlation, on colour): the first frame's patch (the box and
a margin around it, so a plain element's edges are in it) is searched for near where the motion so far
predicts, over position and over width and height separately, with sub-pixel peaks. The classic
trackers (CSRT, KCF) are only in opencv-contrib, and the ones in opencv (MIL, Nano, Vit, GOTURN) either
do not follow size or need network files, so this small tracker is ours.

Measured (objective, kept as is): per frame the box in the picture's pixels, its centre, the timestamp,
and the match score (0-1) as the tracking confidence: ``ok`` from ``LOW_SCORE``, ``low`` below it.
Below ``LOST_SCORE`` the region is lost and tracking stops (no recovery after occlusion, MVP).

Fitted (models, not the animation's real parameters): each property (centre x, centre y, width,
height) is split into moves from rest to rest, and each move tracked confidently is fitted with linear,
the CSS presets, a free cubic-bezier and a damped spring (``fitting``); candidates with their errors in
pixels, and the simplest one about as good as the best as the suggestion.

Pictures for agents: the path (start and last frame blended, the centre's path coloured by time, the
box at a few frames) and the curves (each property over time, measured points and the suggested fit,
plus the confidence).
"""

from __future__ import annotations

import math
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import numpy as np

from .. import media
from ..errors import AulveError
from ..tasks import AnalysisKind, AnalysisOutput, TaskContext, register
from . import fitting
from . import frames as fr

SCHEMA = "aulve.track/1"

DEFAULTS: dict[str, Any] = {
    "start": -1,  # range (-1: first / last frame); the box is on the first frame of the range
    "end": -1,
    "box": [],  # [x, y, w, h], 0-1 of the picture
    "fit": True,  # fit easings to the moves
    "maxEdge": 1568,
    "label": "",  # before frame addresses in the pictures, e.g. "m1@"
}

MAX_FRAMES = 1800
#: Frames are tracked at most this large (longest side), unless the box would get too small.
WORK_EDGE = 960
#: The box must be at least this many pixels on its shorter side where it is tracked.
MIN_BOX = 8
LOW_SCORE = 0.8
LOST_SCORE = 0.5
#: Below this share of the box inside the picture, a frame counts as low confidence (partly outside).
MIN_INSIDE = 0.6
#: Width and height factors tried around the predicted size each frame.
SCALE_STEPS = (0.94, 0.97, 1.0, 1.03, 1.06)
PROPERTIES = ("x", "y", "width", "height")
CURVES_W = 1200
PATH_MIN_W = 640
PANEL_H = 150


# -- decoding -------------------------------------------------------------------------------------


def _decode(
    path: Path, tl: dict[str, Any], start: int, end: int, size: tuple[int, int]
) -> Iterator[tuple[int, np.ndarray]]:
    """RGB frames start..end at ``size``, in order."""
    import av

    index_of, pts_of = media.index_mapper(tl)
    w, h = size
    try:
        with av.open(str(path)) as container:
            stream = next(
                (s for s in container.streams.video if s.index == tl.get("stream")), container.streams.video[0]
            )
            stream.thread_type = "AUTO"
            container.seek(pts_of(start), stream=stream, backward=True, any_frame=False)
            last = start - 1
            for frame in container.decode(stream):
                if frame.pts is None:
                    continue
                i = index_of(int(frame.pts))
                if i is None or i <= last:
                    continue
                if i > end:
                    break
                last = i
                yield i, frame.to_ndarray(width=w, height=h, format="rgb24")
    except av.FFmpegError as e:
        raise AulveError("E_TRACK_DECODE", f"Decoding failed: {e}", "The file may be damaged.") from e


# -- tracking -------------------------------------------------------------------------------------


class Tracker:
    """Template tracker over position, width and height (work pixels)."""

    def __init__(self, first: np.ndarray, box: tuple[float, float, float, float]) -> None:
        h_img, w_img = first.shape[:2]
        x, y, w, h = box
        mx = min(max(3.0, 0.2 * w), x, w_img - (x + w))
        my = min(max(3.0, 0.2 * h), y, h_img - (y + h))
        x0, y0 = int(round(x - max(mx, 0))), int(round(y - max(my, 0)))
        x1, y1 = int(round(x + w + max(mx, 0))), int(round(y + h + max(my, 0)))
        self.template = np.ascontiguousarray(first[y0:y1, x0:x1])
        flat = self.template.size == 0 or float(self.template.reshape(-1, 3).astype(np.float32).std(axis=0).max()) < 2.0
        if flat:
            raise AulveError(
                "E_TRACK_FLAT",
                "The region has nothing to follow: it is one flat colour",
                "Draw the box a little larger than the element, so its edges are inside.",
            )
        self.tw0, self.th0 = x1 - x0, y1 - y0
        # Box centre relative to the template's centre, and the box size, at scale 1.
        self.off = ((x + w / 2) - (x0 + self.tw0 / 2), (y + h / 2) - (y0 + self.th0 / 2))
        self.w0, self.h0 = w, h
        self.cx, self.cy = x + w / 2, y + h / 2
        self.sx = self.sy = 1.0
        self.vx = self.vy = 0.0
        self.rx = self.ry = 1.0  # per-frame size change, for the prediction
        self.size = (w_img, h_img)

    def _match(
        self, img: np.ndarray, cx: float, cy: float, sx: float, sy: float, radius: float
    ) -> tuple[float, float, float, float, float] | None:
        """Best match near (cx, cy) with the template scaled by (sx, sy): (score, cx, cy, ax, ay)
        where (ax, ay) is the scale actually used (whole pixels)."""
        import cv2

        tw, th = max(4, int(round(self.tw0 * sx))), max(4, int(round(self.th0 * sy)))
        ax, ay = tw / self.tw0, th / self.th0
        tmpl = cv2.resize(self.template, (tw, th), interpolation=cv2.INTER_AREA if ax < 1 else cv2.INTER_LINEAR)
        tcx, tcy = cx - self.off[0] * ax, cy - self.off[1] * ay
        w_img, h_img = self.size
        # Where the template would reach past the picture's edge, only the part inside is matched (an
        # element partly outside still matches by what is visible).
        tlx, tly = tcx - tw / 2, tcy - th / 2
        cl, ct = max(0, math.ceil(-tlx)), max(0, math.ceil(-tly))
        cr, cb = max(0, math.ceil(tlx + tw - w_img)), max(0, math.ceil(tly + th - h_img))
        if cl or ct or cr or cb:
            if (tw - cl - cr) * (th - ct - cb) < 0.3 * tw * th or tw - cl - cr < 4 or th - ct - cb < 4:
                return None
            tmpl = tmpl[ct : th - cb, cl : tw - cr]
        vw, vh = tmpl.shape[1], tmpl.shape[0]
        wx0 = max(0, int(math.floor(tlx + cl - radius)))
        wy0 = max(0, int(math.floor(tly + ct - radius)))
        wx1 = min(w_img, int(math.ceil(tlx + tw - cr + radius)))
        wy1 = min(h_img, int(math.ceil(tly + th - cb + radius)))
        if wx1 - wx0 < vw or wy1 - wy0 < vh:
            return None
        resp = cv2.matchTemplate(img[wy0:wy1, wx0:wx1], np.ascontiguousarray(tmpl), cv2.TM_CCOEFF_NORMED)
        resp = np.nan_to_num(resp, nan=-1.0, posinf=-1.0, neginf=-1.0)
        _, score, _, (px, py) = cv2.minMaxLoc(resp)

        def sub(a: float, b: float, c: float) -> float:
            a, b, c = float(a), float(b), float(c)
            d = a - 2 * b + c
            return 0.0 if d >= 0 else max(-0.5, min(0.5, 0.5 * (a - c) / d))

        dx = sub(resp[py, px - 1], resp[py, px], resp[py, px + 1]) if 0 < px < resp.shape[1] - 1 else 0.0
        dy = sub(resp[py - 1, px], resp[py, px], resp[py + 1, px]) if 0 < py < resp.shape[0] - 1 else 0.0
        mcx = wx0 + px + dx - cl + tw / 2 + self.off[0] * ax
        mcy = wy0 + py + dy - ct + th / 2 + self.off[1] * ay
        return float(score), mcx, mcy, ax, ay

    def step(self, img: np.ndarray) -> tuple[float, float, float, float, float]:
        """Follow the region into the next frame: (score, cx, cy, w, h) in work pixels."""
        pcx, pcy = self.cx + self.vx, self.cy + self.vy
        psx, psy = self.sx * self.rx, self.sy * self.ry
        tw, th = self.tw0 * psx, self.th0 * psy
        radius = max(10.0, 0.3 * max(tw, th), 2.0 * math.hypot(self.vx, self.vy))
        best = self._match(img, pcx, pcy, psx, psy, radius)
        if best is None:
            return 0.0, self.cx, self.cy, self.w0 * self.sx, self.h0 * self.sy
        sx, sy = psx, psy

        def search(axis: int) -> None:
            nonlocal best, sx, sy
            scores: list[float] = []
            base = sx if axis == 0 else sy
            for f in SCALE_STEPS:
                trial = self._match(
                    img, best[1], best[2], base * f if axis == 0 else sx, base * f if axis == 1 else sy, radius * 0.6
                )
                scores.append(-2.0 if trial is None else trial[0])
                if trial is not None and trial[0] > best[0]:
                    best = trial
            k = int(np.argmax(scores))
            factor = SCALE_STEPS[k]
            if 0 < k < len(SCALE_STEPS) - 1 and min(scores[k - 1], scores[k + 1]) > -1.5:
                a, b, c = scores[k - 1], scores[k], scores[k + 1]
                d = a - 2 * b + c
                if d < 0:
                    step = math.log(SCALE_STEPS[k + 1] / SCALE_STEPS[k])
                    factor *= math.exp(max(-0.5, min(0.5, 0.5 * (a - c) / d)) * step)
            if axis == 0:
                sx = base * factor
            else:
                sy = base * factor

        search(0)
        search(1)
        final = self._match(img, best[1], best[2], sx, sy, max(4.0, radius * 0.4))
        if final is not None and final[0] >= best[0] - 0.02:
            best = final
        score, cx, cy = best[0], best[1], best[2]
        self.vx, self.vy = cx - self.cx, cy - self.cy
        self.rx = min(1.1, max(0.9, sx / self.sx))
        self.ry = min(1.1, max(0.9, sy / self.sy))
        self.cx, self.cy, self.sx, self.sy = cx, cy, sx, sy
        return score, cx, cy, self.w0 * sx, self.h0 * sy


def _inside(x: float, y: float, w: float, h: float, img_w: int, img_h: int) -> float:
    """Share of the box inside the picture."""
    iw = max(0.0, min(x + w, img_w) - max(x, 0.0))
    ih = max(0.0, min(y + h, img_h) - max(y, 0.0))
    return iw * ih / max(w * h, 1e-9)


# -- pictures -------------------------------------------------------------------------------------


def _picture_size(w: int, h: int, max_edge: int) -> tuple[int, int]:
    """The path picture's size: like frames (within the image limits), but a small video is drawn up to
    twice as large so the path and boxes stay readable."""
    grow = max(1.0, min(2.0, PATH_MIN_W / w))
    pw, ph = fr.fit(int(w * grow), int(h * grow), max_edge, max_edge - fr.LABEL_H)
    if pw * (ph + fr.LABEL_H) > fr.MAX_AREA:
        k = math.sqrt(fr.MAX_AREA / (pw * (ph + fr.LABEL_H)))
        pw, ph = max(1, int(pw * k)), max(1, int(ph * k))
    return pw, ph


def _path_picture(
    ctx: TaskContext, m: fr._Media, rows: list[dict[str, Any]], label: str, max_edge: int, lost: dict[str, Any] | None
) -> dict[str, Any]:
    import cv2

    tracked = [r for r in rows if r["state"] != "lost"]
    first, last = tracked[0]["frame"], tracked[-1]["frame"]
    pw, ph = _picture_size(m.width, m.height, max_edge)
    pics = fr.grab(ctx, m.path, m.tl, [first, last], (pw, ph), share=0.02, base=0.93)
    base = pics[first].astype(np.float32)
    if last != first and last in pics:
        base = 0.5 * base + 0.5 * pics[last].astype(np.float32)
    canvas = np.full((ph + fr.LABEL_H, pw, 3), fr.BG, np.uint8)
    canvas[:ph] = (base * 0.7).astype(np.uint8)
    kx, ky = pw / m.width, ph / m.height
    colors = fr.time_colors(len(tracked))
    pts = [(int(round(r["cx"] * kx * 16)), int(round(r["cy"] * ky * 16))) for r in tracked]
    for k in range(1, len(pts)):
        cv2.line(canvas, pts[k - 1], pts[k], colors[k], 2, cv2.LINE_AA, shift=4)
    marks = sorted(set(fr.pick_even(0, len(tracked) - 1, min(6, len(tracked)))))
    for k in marks:
        r = tracked[k]
        p0 = (int(round(r["x"] * kx * 16)), int(round(r["y"] * ky * 16)))
        p1 = (int(round((r["x"] + r["w"]) * kx * 16)), int(round((r["y"] + r["h"]) * ky * 16)))
        cv2.rectangle(canvas, p0, p1, colors[k], 2, cv2.LINE_AA, shift=4)
    if lost is not None:
        x, y = int(tracked[-1]["cx"] * kx), int(tracked[-1]["cy"] * ky)
        cv2.drawMarker(canvas, (x, y), (255, 60, 60), cv2.MARKER_TILTED_CROSS, 18, 3, cv2.LINE_AA)
    text = f"{label}{m.at(first)}..{label}{m.at(last)}  centre path, blue early -> red late"
    if lost is not None:
        text += f"; lost at {label}{lost['at']}"
    while len(text) > 10 and fr._text_width(text, 0.5) > pw - 12:
        text = text[:-2]
    fr._text(canvas, text, 6, ph + 19, fr.TEXT, 0.5)
    return fr._image(ctx, "path", canvas)


def _curves_picture(
    ctx: TaskContext,
    m: fr._Media,
    rows: list[dict[str, Any]],
    fitted: dict[str, list[dict[str, Any]]],
    label: str,
) -> dict[str, Any]:
    import cv2

    tracked = [r for r in rows if r["state"] != "lost"]
    keys = {"x": "cx", "y": "cy", "width": "w", "height": "h"}
    names = {"x": "centre x", "y": "centre y", "width": "width", "height": "height"}
    shown = [p for p in PROPERTIES if fitted.get(p)] or ["x", "y"]
    left, right, top = 78, 16, 24
    score_h = 70
    height = len(shown) * (PANEL_H + top) + score_h + top + 22
    canvas = np.full((height, CURVES_W, 3), fr.BG, np.uint8)
    t_first, t_last = rows[0]["ms"], rows[-1]["ms"]
    span = max(t_last - t_first, 1e-6)
    plot_w = CURVES_W - left - right

    def tx(ms: float) -> int:
        return int(round(left + (ms - t_first) / span * plot_w))

    y_off = 0
    for prop in shown:
        vals = np.array([r[keys[prop]] for r in tracked], np.float64)
        lo, hi = float(vals.min()), float(vals.max())
        for mv in fitted.get(prop, []):
            if "from" in mv:
                lo, hi = min(lo, mv["from"], mv["to"]), max(hi, mv["from"], mv["to"])
        pad = max(2.0, (hi - lo) * 0.12)
        lo, hi = lo - pad, hi + pad
        y0 = y_off + top
        y1 = y0 + PANEL_H

        def ty(v: float, y0: int = y0, y1: int = y1, lo: float = lo, hi: float = hi) -> int:
            return int(round(y1 - (v - lo) / (hi - lo) * (y1 - y0)))

        cv2.rectangle(canvas, (left, y0), (CURVES_W - right, y1), (40, 40, 40), -1)
        title = f"{names[prop]} (px)"
        moves = fitted.get(prop, [])
        for mv in moves:
            a_ms, b_ms = rows[mv["run"][0]]["ms"], rows[mv["run"][1]]["ms"]
            cv2.rectangle(canvas, (tx(a_ms), y0), (tx(b_ms), y1), (55, 50, 70), -1)
        for mv in moves[:2]:
            sug = next((c for c in mv.get("candidates", []) if c["type"] == mv.get("suggested")), None)
            title += f"   {label}{mv['at']}: " + (
                f"{sug['type']} rms {sug['rms']:.2f} px ({mv['quality']})" if sug else mv["status"]
            )
        if len(moves) > 2:
            title += f"   +{len(moves) - 2} more"
        fr._text(canvas, title[:150], left, y0 - 7, fr.TEXT, 0.48)
        fr._text(canvas, f"{hi - pad:.1f}", 6, ty(hi - pad) + 5, fr.DIM_TEXT, 0.42)
        fr._text(canvas, f"{lo + pad:.1f}", 6, ty(lo + pad) + 5, fr.DIM_TEXT, 0.42)
        # The suggested fit as a line over its move.
        for mv in moves:
            sug = next((c for c in mv.get("candidates", []) if c["type"] == mv.get("suggested")), None)
            if not sug:
                continue
            a, b = mv["run"]
            seg_lo = rows[max(0, a - 3)]["ms"]
            seg_hi = rows[min(len(tracked) - 1, b + 30)]["ms"]
            grid = np.linspace(seg_lo, seg_hi, 240)
            p = _progress(sug, grid / 1000.0)
            vline = mv["from"] + p * (mv["to"] - mv["from"])
            pts = np.array([[tx(g), ty(v)] for g, v in zip(grid, vline, strict=True)], np.int32)
            cv2.polylines(canvas, [pts], False, (255, 160, 60), 2, cv2.LINE_AA)
        for r, v in zip(tracked, vals, strict=True):
            cv2.circle(canvas, (tx(r["ms"]), ty(float(v))), 2, (120, 200, 255), -1, cv2.LINE_AA)
        y_off = y1
    # Confidence.
    y0 = y_off + top
    y1 = y0 + score_h
    cv2.rectangle(canvas, (left, y0), (CURVES_W - right, y1), (40, 40, 40), -1)
    for level, color in ((LOW_SCORE, (90, 90, 60)), (LOST_SCORE, (110, 60, 60))):
        yy = int(round(y1 - level * (y1 - y0)))
        cv2.line(canvas, (left, yy), (CURVES_W - right, yy), color, 1)
    pts = np.array([[tx(r["ms"]), int(round(y1 - max(0.0, r["score"]) * (y1 - y0)))] for r in tracked], np.int32)
    cv2.polylines(canvas, [pts], False, (140, 230, 140), 1, cv2.LINE_AA)
    fr._text(
        canvas,
        f"match score (confidence); lines at {LOW_SCORE} (low) and {LOST_SCORE} (lost)",
        left,
        y0 - 7,
        fr.TEXT,
        0.48,
    )
    fr._text(canvas, f"{label}{rows[0]['at']}", left, y1 + 18, fr.DIM_TEXT, 0.45)
    end_text = f"{label}{rows[-1]['at']}"
    fr._text(canvas, end_text, CURVES_W - right - fr._text_width(end_text, 0.45), y1 + 18, fr.DIM_TEXT, 0.45)
    fr._text(
        canvas,
        "dots: measured   orange: suggested fit (a model)   shaded: moves",
        CURVES_W // 2 - 220,
        y1 + 18,
        fr.DIM_TEXT,
        0.45,
    )
    return fr._image(ctx, "curves", canvas)


def _progress(candidate: dict[str, Any], t: np.ndarray) -> np.ndarray:
    """Progress (0 at rest before, 1 at rest after) of a fitted candidate at times t (s)."""
    t0 = candidate["startMs"] / 1000
    if candidate["type"] == "spring":
        s = candidate["spring"]
        w0 = math.sqrt(s["stiffness"])
        return fitting.spring(t - t0, w0, s["damping"] / (2 * w0))
    u = (t - t0) / max(candidate["durationMs"] / 1000, 1e-6)
    if candidate["type"] == "linear":
        return np.clip(u, 0.0, 1.0)
    points = candidate.get("points") or fitting.PRESETS[candidate["type"]]
    return fitting.bezier(u, *points)


# -- run ------------------------------------------------------------------------------------------


def _run(ctx: TaskContext, path: Path, params: dict[str, Any]) -> AnalysisOutput:
    try:
        m = fr._Media(ctx, path)
    except AulveError as e:
        if e.code == "E_MEDIA_NO_VIDEO":
            raise AulveError("E_MEDIA_NO_VIDEO", "The file has no video stream", "track needs a video stream.") from e
        raise
    n = m.timeline.count
    start = 0 if params["start"] < 0 else params["start"]
    end = n - 1 if params["end"] < 0 else params["end"]
    if start >= n or end >= n:
        raise AulveError(
            "E_TRACK_RANGE",
            f"Frame {max(start, end)} is past the last frame ({n - 1})",
            f"The media has {n} frames (0-{n - 1}).",
        )
    if end <= start:
        raise AulveError("E_TRACK_RANGE", "The range needs at least two frames")
    if end - start + 1 > MAX_FRAMES:
        raise AulveError(
            "E_TRACK_RANGE",
            f"The range has {end - start + 1} frames; track follows at most {MAX_FRAMES}",
            "Track a shorter range.",
        )
    bx, by, bw, bh = (float(v) for v in params["box"])
    box_px = (bx * m.width, by * m.height, bw * m.width, bh * m.height)
    k = min(1.0, WORK_EDGE / max(m.width, m.height))
    if min(box_px[2], box_px[3]) * k < MIN_BOX * 2:
        k = min(1.0, MIN_BOX * 2 / max(1e-6, min(box_px[2], box_px[3])))
    if min(box_px[2], box_px[3]) * k < MIN_BOX:
        raise AulveError(
            "E_TRACK_BOX",
            f"The box is too small to follow ({box_px[2]:.0f} x {box_px[3]:.0f} px)",
            f"Make it at least {MIN_BOX} px on each side.",
        )
    ww, wh = max(16, int(round(m.width * k))), max(16, int(round(m.height * k)))
    kx, ky = ww / m.width, wh / m.height

    rows: list[dict[str, Any]] = []
    lost: dict[str, Any] | None = None
    tracker: Tracker | None = None
    total = end - start + 1
    ctx.progress(0.0, "tracking")
    for i, img in _decode(path, m.tl, start, end, (ww, wh)):
        if tracker is None:
            tracker = Tracker(img, (box_px[0] * kx, box_px[1] * ky, box_px[2] * kx, box_px[3] * ky))
            score, cx, cy, w, h = 1.0, tracker.cx, tracker.cy, tracker.w0, tracker.h0
        else:
            score, cx, cy, w, h = tracker.step(img)
        state = "ok" if score >= LOW_SCORE else "low" if score >= LOST_SCORE else "lost"
        inside = _inside(cx - w / 2, cy - h / 2, w, h, ww, wh)
        if state == "ok" and inside < MIN_INSIDE:
            state = "low"
        if state == "lost":
            lost = {"frame": i, "at": m.at(i), "ms": m.ms(i), "score": round(score, 3)}
            break
        cxs, cys, ws, hs = cx / kx, cy / ky, w / kx, h / ky
        rows.append(
            {
                "frame": i,
                "at": m.at(i),
                "ms": m.ms(i),
                "x": round(cxs - ws / 2, 2),
                "y": round(cys - hs / 2, 2),
                "w": round(ws, 2),
                "h": round(hs, 2),
                "cx": round(cxs, 2),
                "cy": round(cys, 2),
                "score": round(score, 3),
                "inside": round(inside, 3),
                "state": state,
            }
        )
        ctx.progress(0.85 * (i - start + 1) / total, f"frame {i - start + 1}/{total}")
    if tracker is None or not rows:
        raise AulveError("E_TRACK_DECODE", "No frames could be decoded in the range")

    # Fits.
    fitted: dict[str, list[dict[str, Any]]] = {p: [] for p in PROPERTIES}
    if params["fit"] and len(rows) >= 6:
        ctx.progress(0.86, "fitting")
        times = [r["ms"] / 1000 for r in rows]
        unit = 1.0 / min(kx, ky)  # one work pixel in the picture's pixels
        size = max(box_px[2], box_px[3])
        eps = max(1.0, 1.2 * unit, 0.01 * size)
        keys = {"x": "cx", "y": "cy", "width": "w", "height": "h"}
        min_rest = max(3, round(0.1 / max(1e-3, float(np.median(np.diff(times))))))
        for prop in PROPERTIES:
            vals = [r[keys[prop]] for r in rows]
            for mv in fitting.find_moves(vals, eps=eps, min_amp=3 * eps, min_rest=min_rest)[:8]:
                a, b = mv["run"]
                lo, hi = max(0, a - 1), min(len(rows) - 1, b + 1)
                if any(rows[j]["state"] != "ok" for j in range(lo, hi + 1)):
                    res = {
                        "run": [a, b],
                        "status": "unreliable",
                        "note": "tracking was not confident during this move; not fitted",
                    }
                else:
                    res = fitting.fit_move(times, vals, mv, noise=0.3 * unit)
                res["start"], res["end"] = rows[a]["frame"], rows[b]["frame"]
                res["at"] = f"{rows[a]['at']}..{rows[b]['at']}"
                fitted[prop].append(res)
                ctx.check()

    label = params["label"]
    images = [_path_picture(ctx, m, rows, label, params["maxEdge"], lost)]
    images.append(_curves_picture(ctx, m, rows, fitted, label))
    ctx.progress(0.99, "writing")

    scores = [r["score"] for r in rows]
    suggestions: list[str] = []
    for prop in PROPERTIES:
        for mv in fitted[prop]:
            if mv["status"] == "fitted":
                sug = next(c for c in mv["candidates"] if c["type"] == mv["suggested"])
                suggestions.append(
                    f"{prop} {label}{mv['at']}: {sug['type']} (rms {sug['rms']:.2f} px, {mv['quality']})"
                )
            else:
                suggestions.append(f"{prop} {label}{mv['at']}: {mv['status']}")
    summary: dict[str, Any] = {
        "frames": total,
        "tracked": len(rows),
        "low": sum(1 for r in rows if r["state"] == "low"),
        "lowestScore": round(min(scores), 3),
        "lost": lost["at"] if lost else None,
        "range": f"{m.at(start)}..{m.at(end)}",
        "moves": sum(len(v) for v in fitted.values()),
        "fitted": sum(1 for v in fitted.values() for mv in v if mv["status"] == "fitted"),
        "fits": suggestions[:12],
        "images": len(images),
        "tokens": sum(i["tokens"] for i in images),
    }
    detail: dict[str, Any] = {
        "range": {"start": start, "end": end, "startMs": m.ms(start), "endMs": m.ms(end), "at": summary["range"]},
        "picture": {"width": m.width, "height": m.height},
        "box": {
            "normalized": [bx, by, bw, bh],
            "px": [round(v, 2) for v in box_px],
            "frame": start,
        },
        "measured": {
            "frames": rows,
            "lost": lost,
            "about": (
                "Measured, frame by frame (template matching on colour): the box [x, y, w, h] and its centre "
                "(cx, cy) in the picture's pixels (it may reach past the edge), ms from the first frame, the match "
                f"score as the tracking confidence (ok >= {LOW_SCORE}, low below; below {LOST_SCORE} the region is "
                f"lost and tracking stops), and inside: the share of the box inside the picture (low below "
                f"{MIN_INSIDE}); a box partly outside is matched by its visible part."
            ),
        },
        "fitted": {
            "properties": fitted,
            "about": (
                "Fitted models, not the animation's real parameters: each property (x, y: the centre; width, "
                "height) split into moves from rest to rest; each move tracked confidently is fitted with linear, "
                "the CSS presets, a free cubic-bezier and a damped spring (mass 1), with the start (and duration) "
                "free. candidates: best first, rms and max error in px; suggested: the simplest one within 15% of "
                "the best; quality: good / rough / poor. Several curves can fit about equally well: check them "
                "against the pictures and the brief."
            ),
        },
        "images": images,
        "about": (
            "path: the centre's path (blue early, red late) and the box at a few frames, over the first and last "
            "frame blended; curves: each moving property over time with the suggested fit, and the confidence"
        ),
    }
    return AnalysisOutput(summary=summary, detail=detail, files={i["name"]: i["file"] for i in images})


def _validate(params: dict[str, Any]) -> None:
    def bad(message: str) -> AulveError:
        return AulveError("E_TASK_BAD_PARAMS", f"track {message}")

    for key in ("start", "end"):
        if isinstance(params[key], bool) or not isinstance(params[key], int) or params[key] < -1:
            raise bad(f"{key} must be a frame number (or -1)")
    box = params["box"]
    if (
        not isinstance(box, list | tuple)
        or len(box) != 4
        or any(isinstance(v, bool) or not isinstance(v, int | float) for v in box)
    ):
        raise bad("box must be [x, y, w, h] (0-1 of the picture)")
    x, y, w, h = (float(v) for v in box)
    if not (0 <= x < 1 and 0 <= y < 1 and w > 0 and h > 0 and x + w <= 1 + 1e-6 and y + h <= 1 + 1e-6):
        raise bad("box must lie inside the picture: 0 <= x, y; w, h > 0; x + w <= 1; y + h <= 1")
    if not isinstance(params["fit"], bool):
        raise bad("fit must be true or false")
    if not isinstance(params["maxEdge"], int) or not 256 <= params["maxEdge"] <= 4096:
        raise bad("maxEdge must be 256-4096")
    label = params["label"]
    if not isinstance(label, str) or len(label) > 16 or not all(32 <= ord(c) < 127 for c in label):
        raise bad("label must be at most 16 plain ASCII characters")


KIND = register(
    AnalysisKind(
        name="track",
        schema=SCHEMA,
        version=1,
        defaults=DEFAULTS,
        run=_run,
        validate=_validate,
        title="Track",
    )
)

__all__ = ["KIND", "Tracker"]
