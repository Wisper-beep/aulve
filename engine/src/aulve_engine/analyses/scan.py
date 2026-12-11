"""``scan``: shots, cuts, dissolves, fades, flashes and motion energy (docs/01-DESIGN.md section 7).

Two passes:

1. Decode every frame once at a small size and record, per frame: PySceneDetect's content score
   (``ContentDetector``: mean HSV change from the previous frame), motion energy (mean grey-level
   change from the previous frame, 0-1, scaled to a change per 1/30 s), mean brightness, and a
   tiny colour thumbnail. These go to files in the task's work folder, so a cancelled scan resumes
   where it stopped.
2. Find the events in those arrays (``detect``):

   - fades: a run of near-black frames, with the brightness ramps into and out of it (also fades
     from black at the start and to black at the end; a black run without ramps is "black");
   - flashes: a short burst of change after which the picture comes back to what it was (or a short
     uniform burst followed by a new shot: a flash, then a cut);
   - hard cuts: PySceneDetect AdaptiveDetector's rule (the score is at least ``minScore`` and at
     least ``ratio`` times its neighbours'), using the median of the neighbours within 3 frames
     instead of their mean, so a cut a few frames from another one or from a flash still counts;
     or, for cuts in fast action where every frame scores high, the same rule on the colour
     histogram distance (``histMin``, ``histRatio``): motion moves things around but keeps the
     colours, a new shot changes them;
   - dissolves: a large change spread over several frames where every frame in between is a blend
     of the frames on either side (camera moves fail that test); a cut found within two frames of a
     dissolve's ends is the dissolve's first or last step (a blend that starts or ends with a jump);
   - motion peaks: local maxima of the motion energy with enough prominence, away from cuts.

Frame numbers follow the media's frame timeline (``media.frame_timeline``); times are milliseconds
from the first frame, and every event also carries its frame address.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any

import numpy as np

from .. import media
from ..errors import AulveError
from ..frameaddr import Timeline, create_timeline, format_frame
from ..tasks import AnalysisKind, AnalysisOutput, TaskContext, register

SCHEMA = "aulve.scan/1"
#: Width frames are decoded at for scoring (PySceneDetect downscales to about this too).
WORK_WIDTH = 256
#: Pixels in the tiny thumbnail used to compare frames that are not neighbours.
TINY_AREA = 576
CHECKPOINT_SECONDS = 2.0
#: HSV colour histogram for the fast-action cut rule: hue, saturation, value bins and ranges (OpenCV).
HIST_BINS = [16, 8, 8]
HIST_RANGES = [0, 180, 0, 256, 0, 256]

DEFAULTS: dict[str, Any] = {
    "minScore": 15.0,  # PySceneDetect AdaptiveDetector min_content_val
    "ratio": 3.0,  # PySceneDetect AdaptiveDetector adaptive_threshold
    "histMin": 0.3,  # colour histogram distance (Bhattacharyya, 0-1) a fast-action cut needs
    "histRatio": 2.5,  # ... and how many times its neighbours' it must be
    "minShotSeconds": 0.15,  # two cuts closer than this: keep the stronger (montages have 4-frame shots)
    "maxFlashSeconds": 0.15,  # a burst this short that returns to the same picture is a flash
    "maxTransitionSeconds": 2.0,  # longest dissolve or fade ramp looked for
    "dissolveChange": 20.0,  # mean tiny-thumbnail change (0-255) a dissolve must make
    "minDissolveSeconds": 0.15,  # shorter blends are not reported (big text changing looks like one)
    "blackLevel": 12.0,  # mean brightness (0-255) of a black frame (PySceneDetect ThresholdDetector)
}


# -- pass 2: events from per-frame arrays ---------------------------------------------------------


@dataclass
class Frames:
    """Per-frame measurements; frame 0 has no previous frame (score and motion 0)."""

    content: np.ndarray  # float32 (n,)
    motion: np.ndarray  # float32 (n,), change from the previous frame per 1/30 s (0-1 scale)
    luma: np.ndarray  # float32 (n,), 0-255
    tiny: np.ndarray  # uint8 (n, th, tw, 3)
    times: np.ndarray  # float64 (n,), seconds from the first frame
    #: float32 (n,), HSV histogram distance from the previous frame (Bhattacharyya, 0-1); None: not measured
    hist: np.ndarray | None = None


def _diff(tiny: np.ndarray, a: int, b: int) -> float:
    return float(np.abs(tiny[a].astype(np.float32) - tiny[b].astype(np.float32)).mean())


def _fades(luma: np.ndarray, black: float, max_len: int) -> list[dict[str, Any]]:
    """Black runs with the brightness ramps into and out of them."""
    n = len(luma)
    is_black = luma <= black
    out: list[dict[str, Any]] = []
    i = 0
    while i < n:
        if not is_black[i]:
            i += 1
            continue
        bs = i
        while i < n and is_black[i]:
            i += 1
        be = i - 1
        # A step counts as part of a ramp when it is at least this steep (relative to the steepest
        # step next to the black run, so slow and fast fades both work, and frame noise does not).
        steps = [luma[k - 1] - luma[k] for k in range(max(1, bs - 2), bs + 1)]
        steps += [luma[k + 1] - luma[k] for k in range(be, min(n - 1, be + 3))]
        delta = max(1.0, 0.15 * float(max(steps, default=0.0)))
        start = bs
        while start > 0 and bs - start < max_len and luma[start - 1] - luma[start] >= delta:
            start -= 1
        if bs > start > 0 and bs - start < max_len:
            start += 1  # the ramp began after this frame: it is the last normal one
        end = be
        while end < n - 1 and end - be < max_len and luma[end + 1] - luma[end] >= delta:
            end += 1
        if be < end < n - 1 and end - be < max_len:
            end -= 1
        kind = "fade" if start < bs or end > be or bs == 0 or be == n - 1 else "black"
        out.append({"kind": kind, "start": start, "end": end, "black": {"start": bs, "end": be}})
    return out


#: A cut must also change the tiny thumbnail by at least this much (0-255): hue is meaningless on
#: near-white and near-black pixels, so the content score alone jumps between two white frames.
MIN_VISIBLE_CHANGE = 3.0


def _cut_candidates(
    content: np.ndarray,
    tiny: np.ndarray,
    min_score: float,
    ratio: float,
    hist: np.ndarray | None = None,
    hist_min: float = 0.3,
    hist_ratio: float = 2.5,
) -> list[int]:
    n = len(content)

    def stands_out(values: np.ndarray, i: int, times: float, floor: float) -> bool:
        neighbours = [float(values[k]) for k in range(max(1, i - 3), min(n, i + 4)) if k != i]
        base = float(np.median(neighbours)) if neighbours else 0.0
        return bool(values[i] >= times * max(base, floor))

    out = []
    for i in np.flatnonzero(content >= min_score):
        i = int(i)
        if i == 0 or _diff(tiny, i - 1, i) < MIN_VISIBLE_CHANGE:
            continue
        if stands_out(content, i, ratio, 1.0) or (
            hist is not None and hist[i] >= hist_min and stands_out(hist, i, hist_ratio, 0.02)
        ):
            out.append(i)
    return out


def _flashes(
    cands: list[int], tiny: np.ndarray, times: np.ndarray, max_seconds: float
) -> tuple[list[dict[str, int]], set[int], set[int]]:
    """Short bursts. Returns the flashes, the candidates they explain, and new cuts right after a
    burst that leads into a different picture (a flash, then a cut)."""
    n = len(tiny)
    cand_set = set(cands)
    flashes: list[dict[str, int]] = []
    used: set[int] = set()
    cut_after: set[int] = set()
    for i in cands:
        if i in used:
            continue
        jump = _diff(tiny, i - 1, i)
        for j in range(i + 1, n):  # j: first frame after the burst
            if times[j] - times[i] > max_seconds + 1e-6:
                break
            if _diff(tiny, i - 1, j) <= 0.3 * jump:  # back to the picture before it
                flashes.append({"start": i, "end": j - 1})
                used.update(range(i, j + 1))
                break
            if j in cand_set and _diff(tiny, j - 1, j) > 0.3 * jump:  # the burst ends in a new picture
                if all(_diff(tiny, i, k) <= 0.3 * jump for k in range(i + 1, j)):  # a uniform burst
                    flashes.append({"start": i, "end": j - 1})
                    used.update(range(i, j + 1))
                    cut_after.add(j)
                break
    flashes.sort(key=lambda f: f["start"])
    return flashes, used, cut_after


def _dissolves(
    tiny: np.ndarray, blocked: np.ndarray, max_len: int, min_len: int, min_change: float
) -> list[dict[str, int]]:
    """Gradual changes where every frame between two ends is a blend of them."""
    n = len(tiny)
    flat = tiny.reshape(n, -1)
    blocked_sum = np.concatenate([[0], np.cumsum(blocked)])
    taken = np.zeros(n + 1, bool)
    found: list[dict[str, int]] = []
    for lag in sorted({max_len + 2, (max_len + 2) // 2, (max_len + 2) // 4, 6, 4}, reverse=True):
        if lag < 4 or lag >= n:
            continue
        change = np.empty(n - lag, np.float32)
        for c0 in range(0, n - lag, 4096):  # mean change between frames `lag` apart, in chunks
            c1 = min(n - lag, c0 + 4096)
            a = flat[c0:c1].astype(np.float32)
            b = flat[c0 + lag : c1 + lag].astype(np.float32)
            change[c0:c1] = np.abs(b - a).mean(axis=1)
        q_min = 0
        for p in np.flatnonzero(change >= min_change):
            p = int(p)
            q = p + lag
            if q < q_min or blocked_sum[q + 1] - blocked_sum[p + 1] > 0 or taken[p : q + 1].any():
                continue
            fit = _fit_blend(flat, p, q, min_change)
            if fit is None:
                continue
            # Fit again between the frames right next to the blend: frames further out add their own
            # movement to the fit, which blurs where the dissolve starts and ends.
            for _ in range(2):
                tighter = _fit_blend(flat, fit[0] - 1, fit[1] + 1, min_change)
                if tighter is None or tighter == fit:
                    break
                fit = tighter
            start, end = fit
            if end - start + 1 < min_len or blocked_sum[end + 2] - blocked_sum[start] > 0:
                continue
            found.append({"start": start, "end": end})
            taken[start - 1 : end + 2] = True
            q_min = end + 2
    found.sort(key=lambda t: t["start"])
    return found


#: A dissolve changes most of the picture: at least this share of the tiny thumbnail's pixels must
#: change by half the mean change or more (an object moving across a still shot changes few).
MIN_COVERAGE = 0.35
#: Largest mean distance of a frame from the blend of the two ends, relative to their difference.
MAX_BLEND_ERROR = 0.35


def _fit_blend(flat: np.ndarray, p: int, q: int, min_change: float) -> tuple[int, int] | None:
    """Frames strictly between p and q that blend from frame p to frame q: (first, last) or None."""
    if q - p < 3 or p < 0 or q >= len(flat):
        return None
    a = flat[p].astype(np.float32)
    d = flat[q].astype(np.float32) - a
    per_pixel = np.abs(d).reshape(-1, 3).mean(axis=1)
    change = float(per_pixel.mean())
    if change < min_change or float(np.mean(per_pixel >= 0.5 * change)) < MIN_COVERAGE:
        return None
    mid = flat[p + 1 : q].astype(np.float32)
    # How far each clearly changing pixel has gone from frame p to frame q; the median ignores an
    # object moving in either shot, which only touches a few pixels.
    strong = np.abs(d) >= max(8.0, 0.5 * change)
    alpha = np.median((mid[:, strong] - a[strong]) / d[strong], axis=1)
    error = np.abs(mid - (a + alpha[:, None] * d)).mean(axis=1) / float(np.abs(d).mean())
    span = _blend_span(alpha)
    if span is None or float(error[span[0] : span[1] + 1].max()) >= MAX_BLEND_ERROR:
        return None
    return p + 1 + span[0], p + 1 + span[1]


#: Largest mean distance of the blend weights from the fitted ramp.
MAX_RAMP_ERROR = 0.08


def _blend_span(alpha: np.ndarray) -> tuple[int, int] | None:
    """Fit "0, then a straight ramp, then 1" to the blend weights of the frames between two ends
    and return the ramp's first and last frame (indexes into `alpha`), or None when the weights do
    not look like that. A frame in a dissolve of N frames starting at s has weight (k - s + 1) / (N + 1)."""
    m = len(alpha)
    if m < 2:
        return None
    k = np.arange(m)
    best: tuple[float, int, int] | None = None
    for s in range(m - 1):
        ends = np.arange(s + 1, m)  # e for each row
        length = (ends - s + 2)[:, None].astype(np.float64)  # N + 1
        model = np.clip((k[None, :] - s + 1) / length, 0.0, 1.0)
        model[:, :s] = 0.0
        err = np.abs(model - alpha[None, :]).mean(axis=1)
        j = int(np.argmin(err))
        if best is None or err[j] < best[0]:
            best = (float(err[j]), s, int(ends[j]))
    if best is None or best[0] > MAX_RAMP_ERROR:
        return None
    _, s, e = best
    if np.any(np.diff(alpha[s : e + 1]) < -0.15):  # a dissolve does not go back
        return None
    return s, e


def _smooth(x: np.ndarray, width: int) -> np.ndarray:
    if width <= 1 or len(x) < width:
        return x.astype(np.float32)
    padded = np.pad(x, (width // 2, width - 1 - width // 2), mode="edge")
    return np.convolve(padded, np.ones(width) / width, mode="valid").astype(np.float32)


def _peaks(curve: np.ndarray, excluded: np.ndarray, min_gap: int, window: int) -> list[tuple[int, float, float]]:
    """(frame, value, prominence) of local maxima with enough prominence, at least min_gap apart."""
    n = len(curve)
    if n < 3:
        return []
    usable = curve[~excluded] if (~excluded).any() else curve
    lo, hi, typical = (float(np.percentile(usable, q)) for q in (5, 95, 50))
    # Enough to stand out from this media's own ups and downs, and at least half its usual level
    # (frame-to-frame noise in a busy picture makes many small bumps).
    need = max(0.004, 0.25 * (hi - lo), 0.5 * typical)
    is_max = np.zeros(n, bool)
    is_max[1:-1] = (curve[1:-1] >= curve[:-2]) & (curve[1:-1] > curve[2:])
    cands = []
    for i in np.flatnonzero(is_max & ~excluded):
        i = int(i)
        v = float(curve[i])
        bases = []
        for direction in (-1, 1):  # lowest point before the curve rises above the peak again
            k, low = i, v
            while 0 < k < n - 1 and abs(k - i) < window and curve[k + direction] <= v:
                k += direction
                low = min(low, float(curve[k]))
            bases.append(low)
        prominence = v - max(bases)
        if prominence >= need:
            cands.append((i, v, prominence))
    chosen: list[tuple[int, float, float]] = []
    for c in sorted(cands, key=lambda c: -c[2]):
        if all(abs(c[0] - k[0]) >= min_gap for k in chosen):
            chosen.append(c)
    return sorted(chosen)


def detect(frames: Frames, params: dict[str, Any]) -> dict[str, Any]:
    """Events from per-frame measurements, as frame indexes (the caller adds times and addresses).

    Durations are checked against the frames' own times; search windows are sized for the fastest
    part of the media (variable frame rate media can be 60 fps in places and 30 in others)."""
    n = len(frames.content)
    times = frames.times
    intervals = np.diff(times)
    fast_fps = 1.0 / float(np.percentile(intervals, 5)) if len(intervals) and np.percentile(intervals, 5) > 0 else 30.0

    def frames_for(seconds: float, least: int = 1) -> int:
        return max(least, round(seconds * fast_fps))

    def seconds(a: int, b: int) -> float:
        """Time from the start of frame a to the end of frame b."""
        end = times[b + 1] if b + 1 < n else times[b] + (float(np.median(intervals)) if len(intervals) else 1 / 30)
        return float(end - times[a])

    max_transition = frames_for(params["maxTransitionSeconds"], 2)
    fades = _fades(frames.luma, params["blackLevel"], max_transition)
    near_fade = np.zeros(n, bool)
    for f in fades:
        near_fade[f["start"] : f["end"] + 2] = True

    cands = _cut_candidates(
        frames.content,
        frames.tiny,
        params["minScore"],
        params["ratio"],
        frames.hist,
        params["histMin"],
        params["histRatio"],
    )
    cands = [i for i in cands if not near_fade[i]]
    # Found by the content rule itself, not only by the colour histogram fallback.
    primary = set(_cut_candidates(frames.content, frames.tiny, params["minScore"], params["ratio"]))

    def strength(i: int) -> tuple[bool, float]:
        return i in primary, float(frames.content[i])

    flashes, used, cut_after = _flashes(cands, frames.tiny, times, params["maxFlashSeconds"])
    cuts: list[int] = []
    for c in sorted((set(cands) - used) | cut_after):  # cuts closer than minShotSeconds: keep the stronger
        if cuts and times[c] - times[cuts[-1]] < params["minShotSeconds"] - 1e-6:
            if strength(c) > strength(cuts[-1]):
                cuts[-1] = c
            continue
        cuts.append(c)

    blocked = near_fade.copy()
    blocked[cuts] = True
    for f in flashes:
        blocked[f["start"] : f["end"] + 2] = True
    dissolves = _dissolves(frames.tiny, blocked, max_transition, 2, params["dissolveChange"])
    dissolves = [d for d in dissolves if seconds(d["start"], d["end"]) >= params["minDissolveSeconds"] - 1e-6]
    kept: list[int] = []
    for c in cuts:  # a cut at a dissolve's edge is its first or last step ...
        d = next((d for d in dissolves if d["start"] - 2 <= c <= d["end"] + 2), None)
        if d is None:
            kept.append(c)
        elif c <= d["start"]:
            whole = _diff(frames.tiny, c - 1, min(d["end"] + 1, n - 1))
            if _diff(frames.tiny, c - 1, c) >= 0.5 * whole:
                # ... unless it makes most of the change: a cut, then the new shot settling (dust
                # clearing, a light coming up); what is left is a dissolve only if it still changes enough.
                kept.append(c)
                d["start"] = max(d["start"], c + 1)
                if d["start"] > d["end"] or _diff(frames.tiny, c, min(d["end"] + 1, n - 1)) < params["dissolveChange"]:
                    d["drop"] = True
            else:
                d["start"] = c
        elif c > d["end"] + 1:
            d["end"] = c - 1
    dissolves = [d for d in dissolves if not d.pop("drop", False)]
    cuts = kept
    transitions = sorted([{"kind": "dissolve", **d} for d in dissolves] + fades, key=lambda t: t["start"])

    # Shots: what is left between cuts and transitions (a flash stays inside its shot).
    gap = np.zeros(n, bool)
    for t in transitions:
        gap[t["start"] : t["end"] + 1] = True
    cut_set = set(cuts)
    shots: list[dict[str, int]] = []
    for i in range(n):
        if gap[i]:
            continue
        if shots and shots[-1]["end"] == i - 1 and i not in cut_set:
            shots[-1]["end"] = i
        else:
            shots.append({"start": i, "end": i})

    # Motion: a cut or flash is a change of picture, not motion; fill those frames from neighbours.
    motion = frames.motion.astype(np.float32).copy()
    spike = np.zeros(n, bool)
    spike[0] = True
    spike[cuts] = True
    for f in flashes:
        spike[f["start"] : f["end"] + 2] = True
    good = np.flatnonzero(~spike)
    if len(good):
        motion[spike] = np.interp(np.flatnonzero(spike), good, motion[good])
    peaks = _peaks(_smooth(motion, frames_for(0.1)), gap | spike, frames_for(0.5), frames_for(2.0))
    return {
        "cuts": cuts,
        "transitions": transitions,
        "flashes": flashes,
        "shots": shots,
        "motion": motion,
        "peaks": peaks,
    }


# -- pass 1: decode -------------------------------------------------------------------------------


def _tiny_size(width: int, height: int) -> tuple[int, int]:
    aspect = width / max(height, 1)
    th = max(4, round((TINY_AREA / aspect) ** 0.5))
    return max(4, round(TINY_AREA / th)), th


_ARRAYS = (
    ("content", np.float32),
    ("motion", np.float32),
    ("luma", np.float32),
    ("hist", np.float32),
    ("seen", np.uint8),
)


class _Store:
    """Per-frame arrays as files in the task's work folder, plus how many leading frames are done."""

    def __init__(self, folder: Path, n: int, size: tuple[int, int], tiny: tuple[int, int]) -> None:
        self.state_file = folder / "state.json"
        self.layout = {"version": 2, "frames": n, "size": list(size), "tiny": list(tiny)}
        try:
            state = json.loads(self.state_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            state = {}
        resume = state.get("layout") == self.layout
        tw, th = tiny
        shapes = {name: (n,) for name, _ in _ARRAYS} | {"tiny": (n, th, tw, 3)}
        types = dict(_ARRAYS) | {"tiny": np.uint8}
        self.arrays: dict[str, np.memmap] = {}
        for name in shapes:
            file = folder / f"{name}.bin"
            mode = "r+" if resume and file.exists() else "w+"
            resume = resume and mode == "r+"
            self.arrays[name] = np.memmap(file, types[name], mode, shape=shapes[name])
        self.done = int(state.get("done", 0)) if resume else 0

    def __getitem__(self, name: str) -> np.memmap:
        return self.arrays[name]

    def checkpoint(self, done: int) -> None:
        for a in self.arrays.values():
            a.flush()
        self.done = done
        tmp = self.state_file.with_name("state.json.tmp")
        tmp.write_text(json.dumps({"layout": self.layout, "done": done}), encoding="utf-8")
        tmp.replace(self.state_file)

    def close(self) -> None:
        """Release the files (Windows cannot delete a mapped file)."""
        for a in self.arrays.values():
            a.flush()
            mm = getattr(a, "_mmap", None)
            if mm is not None:
                mm.close()
        self.arrays = {}


def _decode(ctx: TaskContext, path: Path, tl: dict[str, Any], store: _Store, size: tuple[int, int]) -> None:
    """Record frames store.done.. (frame store.done - 1 is decoded again to restore the previous-frame state)."""
    import av
    import cv2
    from scenedetect.common import FrameTimecode
    from scenedetect.detectors import ContentDetector

    n = int(tl["frameCount"])
    index_of, pts_of = media.index_mapper(tl)
    nominal = tl.get("nominalFps")
    fps = float(Fraction(*nominal)) if nominal else 30.0
    w, h = size
    tw, th = store.layout["tiny"]
    content, motion, luma, hist, seen, tiny = (store[k] for k in ("content", "motion", "luma", "hist", "seen", "tiny"))
    # No stats manager: with one, ContentDetector also computes edge maps it does not use.
    detector = ContentDetector(min_scene_len=0)
    warm = store.done - 1  # frame to restore state from, -1 when starting fresh
    prev_grey: np.ndarray | None = None
    prev_hist: np.ndarray | None = None
    highest = warm
    next_index = 0  # for frames without timestamps
    last_checkpoint = time.monotonic()
    ctx.progress(store.done / n, f"frame {store.done}/{n}")
    with av.open(str(path)) as container:
        stream = next((s for s in container.streams.video if s.index == tl.get("stream")), container.streams.video[0])
        stream.thread_type = "AUTO"
        if warm > 0:
            container.seek(pts_of(warm), stream=stream, backward=True, any_frame=False)
        try:
            for frame in container.decode(stream):
                i = index_of(int(frame.pts)) if frame.pts is not None else next_index
                if i is None:
                    continue
                next_index = i + 1
                if i < max(warm, 0) or (i <= highest and not (i == warm and prev_grey is None)):
                    continue  # before the resume point, or a duplicate
                bgr = frame.to_ndarray(width=w, height=h, format="bgr24")
                detector.process_frame(FrameTimecode(i, fps=fps), bgr)
                grey = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
                colours = cv2.calcHist([cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)], [0, 1, 2], None, HIST_BINS, HIST_RANGES)
                cv2.normalize(colours, colours)
                if i == warm:
                    prev_grey, prev_hist = grey, colours  # recorded before the pause; this only restores state
                    continue
                content[i] = float(detector._frame_score or 0.0) if prev_grey is not None else 0.0
                motion[i] = 0.0 if prev_grey is None else float(np.abs(grey - prev_grey).mean() / 255.0)
                luma[i] = float(grey.mean())
                hist[i] = (
                    0.0 if prev_hist is None else float(cv2.compareHist(prev_hist, colours, cv2.HISTCMP_BHATTACHARYYA))
                )
                tiny[i] = cv2.resize(bgr[:, :, ::-1], (tw, th), interpolation=cv2.INTER_AREA)
                seen[i] = 1
                prev_grey, prev_hist = grey, colours
                highest = i
                if i % 8 == 0:
                    ctx.progress((i + 1) / n, f"frame {i + 1}/{n}")
                if time.monotonic() - last_checkpoint >= CHECKPOINT_SECONDS:
                    store.checkpoint(i + 1)
                    last_checkpoint = time.monotonic()
        except av.FFmpegError as e:
            raise AulveError(
                "E_SCAN_DECODE", f"Decoding failed after frame {highest}: {e}", "The file may be damaged."
            ) from e
    store.checkpoint(n)


# -- run ------------------------------------------------------------------------------------------


def _run(ctx: TaskContext, path: Path, params: dict[str, Any]) -> AnalysisOutput:
    basic = media.analyze_basic(path, ctx.folder.parent)
    if not basic.get("hasVideo") or not basic["files"].get("timeline"):
        raise AulveError("E_MEDIA_NO_VIDEO", "The file has no video stream", "scan needs a video stream.")
    tl = json.loads(Path(basic["files"]["timeline"]).read_text(encoding="utf-8"))
    timeline = create_timeline(tl["timeline"])
    n = timeline.count
    width, height = int(basic["width"]), int(basic["height"])
    w = max(2, min(WORK_WIDTH, width) // 2 * 2)
    h = max(2, round(height * w / max(width, 1) / 2) * 2)

    ctx.work_dir.mkdir(parents=True, exist_ok=True)
    store = _Store(ctx.work_dir, n, (w, h), _tiny_size(w, h))
    resumed_from = store.done
    try:
        if store.done < n:
            _decode(ctx, path, tl, store, (w, h))
        ctx.progress(1.0, "finding events")
        seen = np.asarray(store["seen"]).astype(bool)
        if not seen.any():
            raise AulveError("E_SCAN_DECODE", "No video frame could be decoded", "The file may be damaged.")
        content = np.where(seen, store["content"], 0.0).astype(np.float32)
        hist = np.where(seen, store["hist"], 0.0).astype(np.float32)
        motion = np.where(seen, store["motion"], 0.0).astype(np.float32)
        if seen.all():
            luma = np.array(store["luma"], np.float32)
            tiny = store["tiny"]
        else:  # frames the decoder never produced: carry the previous frame's picture
            fill = np.maximum.accumulate(np.where(seen, np.arange(n), 0))
            fill[: int(np.argmax(seen))] = int(np.argmax(seen))
            luma = np.asarray(store["luma"], np.float32)[fill]
            tiny = np.asarray(store["tiny"])[fill]
        duration_s = float(timeline.time_of(n - 1)) + (float(timeline.time_of(1)) if n > 1 else 1 / 30)
        times = np.array([float(timeline.time_of(i)) for i in range(n)], np.float64)
        # Per 1/30 s, so the same movement reads the same at any frame rate (and across a gap).
        if n > 1:
            interval = np.diff(times, prepend=times[0] - (times[1] - times[0]))
            motion = (motion / np.maximum(interval * 30.0, 1e-3)).astype(np.float32)
        found = detect(Frames(content, motion, luma, tiny, times, hist), params)
    finally:
        store.close()
    return _output(timeline, found, content, resumed_from, n - int(seen.sum()), duration_s)


def _output(
    timeline: Timeline, found: dict[str, Any], content: np.ndarray, resumed_from: int, missing: int, duration_s: float
) -> AnalysisOutput:
    def ms(i: int) -> float:
        return round(float(timeline.time_of(i) * 1000), 3)

    def at(i: int) -> str:
        return format_frame(timeline, i)

    def span(start: int, end: int) -> dict[str, Any]:
        return {"start": start, "end": end, "startMs": ms(start), "endMs": ms(end), "at": f"{at(start)}..{at(end)}"}

    motion = found["motion"]
    cuts = [{"frame": c, "ms": ms(c), "at": at(c), "score": round(float(content[c]), 2)} for c in found["cuts"]]
    transitions = []
    for t in found["transitions"]:
        item = {"kind": t["kind"], **span(t["start"], t["end"])}
        if "black" in t:
            item["black"] = span(t["black"]["start"], t["black"]["end"])
        transitions.append(item)
    flashes = [span(f["start"], f["end"]) for f in found["flashes"]]
    shots = [
        {"index": k, **span(s["start"], s["end"]), "motion": round(float(motion[s["start"] : s["end"] + 1].mean()), 5)}
        for k, s in enumerate(found["shots"])
    ]
    peaks = [
        {"frame": i, "ms": ms(i), "at": at(i), "energy": round(v, 5), "prominence": round(p, 5)}
        for i, v, p in found["peaks"]
    ]
    # Names for frame addresses (@cut3, @shot2+10f, @peak1-0.5s), numbered from 1 in time order.
    markers: dict[str, int] = {}
    for prefix, frames in (
        ("cut", [c["frame"] for c in cuts]),
        ("shot", [x["start"] for x in shots]),
        ("dissolve", [t["start"] for t in transitions if t["kind"] == "dissolve"]),
        ("fade", [t["start"] for t in transitions if t["kind"] != "dissolve"]),
        ("flash", [f["start"] for f in flashes]),
        ("peak", [x["frame"] for x in peaks]),
    ):
        markers.update({f"{prefix}{k}": int(f) for k, f in enumerate(frames, start=1)})
    stats = {
        "mean": round(float(motion.mean()), 5),
        "p95": round(float(np.percentile(motion, 95)), 5),
        "max": round(float(motion.max()), 5),
    }
    summary: dict[str, Any] = {
        "frames": timeline.count,
        "shots": len(shots),
        "cuts": len(cuts),
        "dissolves": sum(t["kind"] == "dissolve" for t in transitions),
        "fades": sum(t["kind"] in ("fade", "black") for t in transitions),
        "flashes": len(flashes),
        "motionPeaks": len(peaks),
        "motionMean": stats["mean"],
        "motionP95": stats["p95"],
        "resumedFrom": resumed_from,
    }
    if missing:
        summary["missingFrames"] = missing
    detail = {
        "frames": timeline.count,
        "durationMs": round(duration_s * 1000, 3),
        "cuts": cuts,
        "transitions": transitions,
        "flashes": flashes,
        "shots": shots,
        "motionPeaks": peaks,
        "markers": markers,
        "motion": {
            "about": "mean grey-level change from the previous frame per 1/30 s (0-1 of full scale, "
            "256 px wide); cut and flash frames are filled from their neighbours",
            **stats,
            "values": [round(float(v), 5) for v in motion],
        },
        "scores": {
            "about": "PySceneDetect ContentDetector content_val: mean HSV change from the previous frame",
            "values": [round(float(v), 2) for v in content],
        },
    }
    return AnalysisOutput(summary=summary, detail=detail)


def _validate(params: dict[str, Any]) -> None:
    for key in DEFAULTS:
        value = params[key]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
            raise AulveError("E_TASK_BAD_PARAMS", f"scan {key} must be a number of at least 0")
    if params["ratio"] < 1 or params["histRatio"] < 1:
        raise AulveError("E_TASK_BAD_PARAMS", "scan ratio and histRatio must be at least 1")
    if params["histMin"] > 1:
        raise AulveError("E_TASK_BAD_PARAMS", "scan histMin must be at most 1 (a histogram distance)")
    if not 0 < params["maxTransitionSeconds"] <= 10:
        raise AulveError("E_TASK_BAD_PARAMS", "scan maxTransitionSeconds must be more than 0 and at most 10")


KIND = register(
    AnalysisKind(
        name="scan",
        schema=SCHEMA,
        version=2,
        defaults=DEFAULTS,
        run=_run,
        validate=_validate,
        title="Cuts and motion",
    )
)
