"""Synthetic test clips with known ground truth (docs/01-DESIGN.md section 7.1).

Each frame shows its own index in seven-segment digits and a bar whose position also encodes the
index, so a screenshot tells which frame is on screen. Encoded with VP9 + Opus in WebM (libvpx and
libopus are BSD-licensed), never with x264/x265. Every clip is written with ``<name>.truth.json``.

Two sets:

- ``STANDARD_CLIPS`` (M1): constant and non-integer frame rates, variable frame rate, a non-zero
  start time, audio clicks on frames. Used by the app's tests; their output must not change.
- ``analysis_clips()`` (M2): what the analyses are measured against. Shots with hard cuts,
  dissolves, fades through black and white flashes at known frames; visual impacts with audio
  clicks a known number of frames off (0, ±1, ±2, ±5); beat tracks at known tempos; clicks at
  arbitrary sample positions and levels; blocks moving and scaling along known easing curves and
  springs. Timing-sensitive families come at 24, 25, 30, 30000/1001 and 60 fps, plus variable
  frame rate and non-zero start versions.

Truth times are milliseconds from the first frame (media time 0), like frame addresses. Decoded
audio lines up with the truth within ``AUDIO_TOLERANCE_MS`` (WebM stores millisecond timestamps).
"""

from __future__ import annotations

import colorsys
import json
import math
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import Any, Literal

import av
import numpy as np

# Seven-segment layout: segment -> (row, col, horizontal?) on a 2x1 digit grid.
_SEGMENTS = {
    "a": (0, 0, True),
    "b": (0, 1, False),
    "c": (1, 1, False),
    "d": (2, 0, True),
    "e": (1, 0, False),
    "f": (0, 0, False),
    "g": (1, 0, True),
}
_DIGITS = {
    "0": "abcdef",
    "1": "bc",
    "2": "abdeg",
    "3": "abcdg",
    "4": "bcfg",
    "5": "acdfg",
    "6": "acdefg",
    "7": "abc",
    "8": "abcdefg",
    "9": "abcdfg",
}

AUDIO_RATE = 48_000
TRUTH_SCHEMA = "aulve.synth-truth/1"
#: Decoded audio events land within this much of their truth times.
AUDIO_TOLERANCE_MS = 1.5
_BACKGROUND = (24, 28, 36)


def _draw_digit(img: np.ndarray, ch: str, x: int, y: int, w: int, h: int, color: tuple[int, int, int]) -> None:
    t = max(2, w // 6)  # stroke thickness
    half = h // 2
    for seg in _DIGITS[ch]:
        row, col, horizontal = _SEGMENTS[seg]
        if horizontal:
            y0 = y + row * half - t // 2
            img[max(y0, 0) : y0 + t, x : x + w] = color
        else:
            x0 = x + col * (w - t)
            y0 = y + row * half
            img[y0 : y0 + half, x0 : x0 + t] = color


def _draw_index(img: np.ndarray, index: int, total: int, small: bool) -> None:
    height, width = img.shape[:2]
    text = f"{index:04d}"
    if small:  # top-right corner, out of the way of moving blocks
        dh = max(10, height // 10)
        dw = dh // 2
        gap = max(1, dw // 3)
        x = width - (len(text) * (dw + gap) - gap) - 4
        y = 4
    else:
        dh = height // 2
        dw = dh // 2
        gap = dw // 3
        x = (width - (len(text) * (dw + gap) - gap)) // 2
        y = (height - dh) // 2 - height // 10
    for ch in text:
        _draw_digit(img, ch, x, y, dw, dh, (240, 240, 240))
        x += dw + gap
    bar_w = max(2, width // max(total, 1))
    bx = int(index / max(total - 1, 1) * (width - bar_w))
    img[height - height // 8 :, bx : bx + bar_w] = (255, 170, 0)


def frame_image(index: int, width: int, height: int, total: int) -> np.ndarray:
    """RGB image for frame `index` of a plain clip: index digits plus a position bar."""
    img = np.zeros((height, width, 3), np.uint8)
    img[:] = _BACKGROUND
    _draw_index(img, index, total, small=False)
    return img


# -- easing ---------------------------------------------------------------------------------------


def cubic_bezier(x1: float, y1: float, x2: float, y2: float, t: float) -> float:
    """CSS cubic-bezier(x1, y1, x2, y2) at time t (0-1): progress, which may leave 0-1 (overshoot)."""
    if t <= 0:
        return 0.0
    if t >= 1:
        return 1.0

    def bez(a: float, b: float, s: float) -> float:
        return 3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s**3

    lo, hi = 0.0, 1.0
    for _ in range(60):  # x(s) is monotonic for x1, x2 in [0, 1]
        mid = (lo + hi) / 2
        if bez(x1, x2, mid) < t:
            lo = mid
        else:
            hi = mid
    return bez(y1, y2, (lo + hi) / 2)


def spring(stiffness: float, damping: float, mass: float, t: float) -> float:
    """Progress of a damped spring released at rest from 0 towards 1, after t seconds."""
    if t <= 0:
        return 0.0
    w0 = math.sqrt(stiffness / mass)
    zeta = damping / (2 * math.sqrt(stiffness * mass))
    if zeta < 1:
        wd = w0 * math.sqrt(1 - zeta * zeta)
        return 1 - math.exp(-zeta * w0 * t) * (math.cos(wd * t) + zeta * w0 / wd * math.sin(wd * t))
    if zeta == 1:
        return 1 - math.exp(-w0 * t) * (1 + w0 * t)
    root = math.sqrt(zeta * zeta - 1)
    r1, r2 = -w0 * (zeta - root), -w0 * (zeta + root)
    # x(t) = a e^(r1 t) + b e^(r2 t) with x(0) = -1, x'(0) = 0.
    a = r2 / (r1 - r2)
    b = -1 - a
    return 1 + a * math.exp(r1 * t) + b * math.exp(r2 * t)


def ease(easing: Mapping[str, Any], fraction: float, seconds: float) -> float:
    """Progress for an easing spec: linear and cubic-bezier use the fraction of the move's duration,
    a spring uses the seconds since the move started (it settles when it settles)."""
    kind = easing["type"]
    if kind == "linear":
        return min(1.0, max(0.0, fraction))
    if kind == "cubic-bezier":
        return cubic_bezier(*easing["points"], min(1.0, max(0.0, fraction)))
    if kind == "spring":
        return spring(easing["stiffness"], easing["damping"], easing.get("mass", 1.0), seconds)
    raise ValueError(f"unknown easing {kind!r}")


# -- clip specs -----------------------------------------------------------------------------------


@dataclass(frozen=True)
class Transition:
    """A shot change at `frame`: a hard cut, or a dissolve / fade through black over `frames` frames."""

    frame: int
    kind: Literal["cut", "dissolve", "fade"] = "cut"
    frames: int = 0


@dataclass(frozen=True)
class Impact:
    """A bright burst peaking at `frame` with an audio click `offset` frames later (negative: earlier)."""

    frame: int
    offset: int = 0


@dataclass(frozen=True)
class Beat:
    """Drum hits at a tempo, louder on the first beat of each bar."""

    bpm: float
    start_ms: float = 0.0
    beats_per_bar: int = 4


Easing = tuple[tuple[str, Any], ...]


def easing(kind: str, **params: Any) -> Easing:
    """An easing spec as a hashable tuple, e.g. easing("cubic-bezier", points=(0.42, 0, 0.58, 1))."""
    return (("type", kind), *sorted(params.items()))


@dataclass(frozen=True)
class Block:
    """A filled rectangle moving from `src` to `dst` (x, y, w, h as 0-1 of the picture, origin top-left)
    between frames `start` and `end`; it stays at `src` before and follows the easing after."""

    start: int
    end: int
    src: tuple[float, float, float, float]
    dst: tuple[float, float, float, float]
    easing: Easing = (("type", "linear"),)
    color: tuple[int, int, int] = (255, 90, 90)

    @property
    def easing_spec(self) -> dict[str, Any]:
        spec = dict(self.easing)
        if "points" in spec:
            spec["points"] = list(spec["points"])
        return spec


@dataclass
class ClipSpec:
    frames: int = 90
    fps: Fraction = Fraction(30)
    width: int = 320
    height: int = 180
    #: Explicit presentation times in milliseconds (variable frame rate). Overrides fps.
    vfr_ms: list[int] | None = None
    #: Added to every timestamp, to test media whose first frame is not at 0.
    start_ms: int = 0
    #: Frames that get an audio click (1 kHz, 10 ms) at their presentation time.
    clicks: list[int] = field(default_factory=list)
    audio: bool = False
    # ---- M2. A clip using transitions, flashes, impacts or blocks gets shot backgrounds.
    transitions: list[Transition] = field(default_factory=list)
    #: Frames shown fully white; consecutive frames make one longer flash.
    flashes: list[int] = field(default_factory=list)
    impacts: list[Impact] = field(default_factory=list)
    blocks: list[Block] = field(default_factory=list)
    #: Clicks at any time (ms from the first frame), with levels in dB (0 = the frame clicks' level).
    click_ms: list[float] = field(default_factory=list)
    click_db: list[float] | None = None
    beat: Beat | None = None
    #: Shot backgrounds get stripes over a fixed noise pattern, moving this many pixels per frame.
    texture: bool = True
    texture_speed: int = 2
    #: Small frame digits in the corner (for clips where blocks move across the middle).
    small_digits: bool = False
    #: Frame digits and position bar on shot backgrounds; off for clips compared with each other.
    index_marks: bool = True
    seed: int = 0

    @property
    def rich(self) -> bool:
        return bool(self.transitions or self.flashes or self.impacts or self.blocks)

    @property
    def has_audio(self) -> bool:
        return bool(self.audio or self.clicks or self.click_ms or self.impacts or self.beat)


def _shot_base(k: int, spec: ClipSpec) -> np.ndarray:
    """Background of shot k: its own hue, stripes and noise (fixed seed), so cuts are unambiguous."""
    hue = (k * 0.381966 + 0.08) % 1.0
    r, g, b = colorsys.hsv_to_rgb(hue, 0.55, 0.62)
    img = np.empty((spec.height, spec.width, 3), np.float32)
    img[:] = (r * 255, g * 255, b * 255)
    if spec.texture:
        rng = np.random.default_rng(spec.seed * 1000 + k)
        x = np.arange(spec.width, dtype=np.float32)
        period = 24 + 8 * (k % 3)
        stripes = 18 * np.sin(2 * np.pi * x / period)[None, :, None]
        noise = rng.normal(0, 6, (spec.height, spec.width, 1)).astype(np.float32)
        img = img + stripes + noise
    return np.clip(img, 0, 255).astype(np.float32)


def _plan(spec: ClipSpec) -> list[tuple[Any, ...]]:
    """Per frame: ("shot", k), or (kind, k_from, k_to, t) inside a dissolve or fade."""
    plan: list[tuple[Any, ...]] = [("shot", 0)] * spec.frames
    shot, pos = 0, 0
    for tr in sorted(spec.transitions, key=lambda t: t.frame):
        if tr.frame < pos or tr.frame >= spec.frames:
            raise ValueError(f"transition at frame {tr.frame} overlaps another or is outside the clip")
        for i in range(pos, tr.frame):
            plan[i] = ("shot", shot)
        if tr.kind == "cut":
            pos = tr.frame
        else:
            if tr.frames < 1 or tr.frame + tr.frames > spec.frames:
                raise ValueError(f"{tr.kind} at frame {tr.frame} needs 1+ frames inside the clip")
            for j in range(tr.frames):
                plan[tr.frame + j] = (tr.kind, shot, shot + 1, (j + 1) / (tr.frames + 1))
            pos = tr.frame + tr.frames
        shot += 1
    for i in range(pos, spec.frames):
        plan[i] = ("shot", shot)
    return plan


def _block_boxes(block: Block, frame_s: list[float]) -> list[list[float]]:
    t0, t1 = frame_s[block.start], frame_s[block.end]
    span = max(t1 - t0, 1e-9)
    boxes = []
    for t in frame_s:
        p = 0.0 if t < t0 else ease(block.easing_spec, (t - t0) / span, t - t0)
        boxes.append([round(a + (b - a) * p, 6) for a, b in zip(block.src, block.dst, strict=True)])
    return boxes


#: Burst brightness on the impact frame and the frames after it; nothing before it.
IMPACT_DECAY = (1.0, 0.55, 0.25, 0.08)


def _impact_level(i: int, impacts: list[Impact]) -> float:
    level = 0.0
    for imp in impacts:
        d = i - imp.frame
        if 0 <= d < len(IMPACT_DECAY):
            level = max(level, IMPACT_DECAY[d])
    return level


class _Renderer:
    def __init__(self, spec: ClipSpec, frame_s: list[float]) -> None:
        self.spec = spec
        self.plan = _plan(spec)
        shots = max((p[2] if p[0] != "shot" else p[1]) for p in self.plan) + 1
        self.bases = [_shot_base(k, spec) for k in range(shots)]
        self.boxes = [_block_boxes(b, frame_s) for b in spec.blocks]
        yy, xx = np.mgrid[0 : spec.height, 0 : spec.width]
        cx, cy, r = spec.width / 2, spec.height / 2, min(spec.width, spec.height) * 0.42
        self.burst = np.clip(1.3 - np.hypot(xx - cx, yy - cy) / r, 0, 1).astype(np.float32)[:, :, None]
        self.flashes = set(spec.flashes)

    def _shot(self, k: int, i: int) -> np.ndarray:
        img = self.bases[k]
        if self.spec.texture and self.spec.texture_speed:
            img = np.roll(img, i * self.spec.texture_speed, axis=1)
        img = img.copy()
        h, w = img.shape[:2]
        for block, boxes in zip(self.spec.blocks, self.boxes, strict=True):
            x, y, bw, bh = boxes[i]
            x0, y0 = round(x * w), round(y * h)
            x1, y1 = round((x + bw) * w), round((y + bh) * h)
            img[max(0, y0) : max(0, y1), max(0, x0) : max(0, x1)] = block.color
        u8 = img.astype(np.uint8)
        if self.spec.index_marks:
            _draw_index(u8, i, self.spec.frames, self.spec.small_digits)
        return u8.astype(np.float32)

    def frame(self, i: int) -> np.ndarray:
        if i in self.flashes:
            return np.full((self.spec.height, self.spec.width, 3), 255, np.uint8)
        step = self.plan[i]
        if step[0] == "shot":
            img = self._shot(step[1], i)
        elif step[0] == "dissolve":
            _, a, b, t = step
            img = self._shot(a, i) * (1 - t) + self._shot(b, i) * t
        else:  # fade through black: out over the first half, in over the second
            _, a, b, t = step
            img = self._shot(a, i) * max(0.0, 1 - 2 * t) if t < 0.5 else self._shot(b, i) * max(0.0, 2 * t - 1)
        level = _impact_level(i, self.spec.impacts)
        if level:
            img = img + (255 - img) * self.burst * level
        return np.clip(img, 0, 255).astype(np.uint8)


# -- audio ----------------------------------------------------------------------------------------


def _click() -> np.ndarray:
    return (0.8 * np.sin(2 * np.pi * 1000 * np.arange(AUDIO_RATE // 100) / AUDIO_RATE)).astype(np.float32)


def _kick(level: float) -> np.ndarray:
    """A bass drum: a falling sine with a 2 ms transient."""
    n = int(AUDIO_RATE * 0.18)
    t = np.arange(n) / AUDIO_RATE
    freq = 50 + 90 * np.exp(-t / 0.03)
    body = np.sin(2 * np.pi * np.cumsum(freq) / AUDIO_RATE) * np.exp(-t / 0.06)
    attack = np.zeros(n)
    attack[: AUDIO_RATE // 500] = np.linspace(1, 0, AUDIO_RATE // 500)
    # Fade the last 20 ms out: cutting the decay off abruptly is a click, an onset of its own.
    fade = AUDIO_RATE // 50
    body[-fade:] *= 0.5 + 0.5 * np.cos(np.linspace(0, np.pi, fade))
    return (level * (0.85 * body + 0.4 * attack)).astype(np.float32)


#: Levels of the first beat of a bar and of the others.
DOWNBEAT_LEVEL, BEAT_LEVEL = 0.9, 0.6


def _beat_times(beat: Beat, end_ms: float) -> tuple[list[float], list[float]]:
    period = 60_000 / beat.bpm
    beats: list[float] = []
    downbeats: list[float] = []
    k = 0
    while (t := beat.start_ms + k * period) < end_ms - 200:
        beats.append(round(t, 6))
        if k % beat.beats_per_bar == 0:
            downbeats.append(round(t, 6))
        k += 1
    return beats, downbeats


def _audio(
    spec: ClipSpec, rel_ms: list[float], end_ms: float
) -> tuple[np.ndarray, list[dict[str, Any]], dict[str, Any] | None]:
    """Mono samples from media time 0, the onsets in them, and the beat truth."""
    total = int(end_ms * AUDIO_RATE / 1000)
    samples = np.zeros(total, np.float32)
    onsets: list[dict[str, Any]] = []

    def put(sound: np.ndarray, ms: float, source: str, db: float) -> None:
        start = round(ms * AUDIO_RATE / 1000)
        if not 0 <= start < total:
            raise ValueError(f"audio event at {ms} ms is outside the clip")
        samples[start : start + len(sound)] += sound[: total - start]
        onsets.append({"ms": round(start * 1000 / AUDIO_RATE, 6), "sample": start, "source": source, "db": db})

    click = _click()
    for f in spec.clicks:
        put(click, rel_ms[f], "frame-click", 0.0)
    levels = spec.click_db if spec.click_db is not None else [0.0] * len(spec.click_ms)
    for ms, db in zip(spec.click_ms, levels, strict=True):
        put(click * 10 ** (db / 20), ms, "click", db)
    for imp in spec.impacts:
        put(click, rel_ms[imp.frame + imp.offset], "impact", 0.0)
    beat_truth = None
    if spec.beat is not None:
        beats, downbeats = _beat_times(spec.beat, end_ms)
        down = set(downbeats)
        quiet_db = round(20 * math.log10(BEAT_LEVEL / DOWNBEAT_LEVEL), 2)
        for t in beats:
            put(_kick(DOWNBEAT_LEVEL if t in down else BEAT_LEVEL), t, "beat", 0.0 if t in down else quiet_db)
        beat_truth = {
            "bpm": spec.beat.bpm,
            "beatsPerBar": spec.beat.beats_per_bar,
            "beatsMs": beats,
            "downbeatsMs": downbeats,
        }
    onsets.sort(key=lambda o: o["sample"])
    return samples, onsets, beat_truth


# -- writing --------------------------------------------------------------------------------------


def _groups(frames: list[int]) -> list[dict[str, int]]:
    out: list[dict[str, int]] = []
    for f in sorted(set(frames)):
        if out and out[-1]["end"] == f - 1:
            out[-1]["end"] = f
        else:
            out.append({"start": f, "end": f})
    return out


def _visual_truth(
    spec: ClipSpec, plan: list[tuple[Any, ...]], rel_ms: list[float], boxes: list[list[list[float]]]
) -> dict[str, Any]:
    shots: list[dict[str, int]] = []
    for i, step in enumerate(plan):
        if step[0] != "shot":
            continue
        if shots and shots[-1]["shot"] == step[1] and shots[-1]["end"] == i - 1:
            shots[-1]["end"] = i
        else:
            shots.append({"shot": step[1], "start": i, "end": i})
    cuts: list[int] = []
    dissolves: list[dict[str, int]] = []
    fades: list[dict[str, int | None]] = []
    for tr in sorted(spec.transitions, key=lambda t: t.frame):
        if tr.kind == "cut":
            cuts.append(tr.frame)
        elif tr.kind == "dissolve":
            dissolves.append({"start": tr.frame, "end": tr.frame + tr.frames - 1})
        else:
            black = [tr.frame + j for j in range(tr.frames) if 2 * (j + 1) == tr.frames + 1]
            fades.append({"start": tr.frame, "end": tr.frame + tr.frames - 1, "black": black[0] if black else None})
    return {
        "shots": shots,
        "cuts": cuts,
        "dissolves": dissolves,
        "fades": fades,
        "flashes": _groups(spec.flashes),
        "impacts": [
            {
                "frame": imp.frame,
                "visualMs": rel_ms[imp.frame],
                "offsetFrames": imp.offset,
                "audioMs": rel_ms[imp.frame + imp.offset],
            }
            for imp in spec.impacts
        ],
        "blocks": [
            {
                "color": list(b.color),
                "start": b.start,
                "end": b.end,
                "from": list(b.src),
                "to": list(b.dst),
                "easing": b.easing_spec,
                "boxes": bx,
            }
            for b, bx in zip(spec.blocks, boxes, strict=True)
        ],
    }


def make_clip(path: str | Path, spec: ClipSpec) -> dict[str, Any]:
    """Write a WebM clip and return its ground truth (also written next to it as .truth.json)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    out = av.open(str(path), "w", format="webm")
    vs = out.add_stream("libvpx-vp9", rate=spec.fps)
    vs.width, vs.height, vs.pix_fmt = spec.width, spec.height, "yuv420p"
    vs.codec_context.options = {"deadline": "realtime", "cpu-used": "8", "lag-in-frames": "0"}
    if spec.vfr_ms is not None:
        if spec.vfr_ms[0] != 0 or len(spec.vfr_ms) != spec.frames:
            raise ValueError("vfr_ms needs one time per frame, starting at 0 (use start_ms for an offset)")
        vs.codec_context.time_base = Fraction(1, 1000)
    # Every stream must exist before the first packet is muxed.
    aus = None
    if spec.has_audio:
        aus = out.add_stream("libopus", rate=AUDIO_RATE)
        aus.layout = "mono"

    frame_ms: list[Fraction] = []
    for i in range(spec.frames):
        t_ms = Fraction(spec.vfr_ms[i]) if spec.vfr_ms is not None else Fraction(i * 1000) / spec.fps
        frame_ms.append(t_ms + spec.start_ms)
    rel_ms = [float(t - spec.start_ms) for t in frame_ms]

    renderer = _Renderer(spec, [t / 1000 for t in rel_ms]) if spec.rich else None
    for i in range(spec.frames):
        image = renderer.frame(i) if renderer else frame_image(i, spec.width, spec.height, spec.frames)
        frame = av.VideoFrame.from_ndarray(image, format="rgb24")
        if spec.vfr_ms is not None:
            frame.pts = int(frame_ms[i])
        else:
            frame.pts = i + int(Fraction(spec.start_ms, 1000) * spec.fps)
        for packet in vs.encode(frame):
            out.mux(packet)
    for packet in vs.encode():
        out.mux(packet)

    onsets: list[dict[str, Any]] = []
    beat_truth = None
    if aus is not None:
        last_ms = frame_ms[-1] + (frame_ms[-1] - frame_ms[-2] if len(frame_ms) > 1 else 33)
        samples, onsets, beat_truth = _audio(spec, rel_ms, float(last_ms - spec.start_ms))
        pcm = (np.clip(samples, -1, 1) * 32767).astype(np.int16)
        hop = 960
        offset = int(spec.start_ms * AUDIO_RATE / 1000)
        for k in range(0, len(pcm), hop):
            chunk = pcm[k : k + hop]
            if len(chunk) < hop:
                chunk = np.pad(chunk, (0, hop - len(chunk)))
            af = av.AudioFrame.from_ndarray(chunk.reshape(1, -1), format="s16", layout="mono")
            af.sample_rate = AUDIO_RATE
            af.pts = offset + k
            for packet in aus.encode(af):
                out.mux(packet)
        for packet in aus.encode():
            out.mux(packet)
    out.close()

    truth: dict[str, Any] = {
        "schema": TRUTH_SCHEMA,
        "file": path.name,
        "frames": spec.frames,
        "fps": None if spec.vfr_ms is not None else [spec.fps.numerator, spec.fps.denominator],
        "frameTimesMs": rel_ms,
        "startMs": spec.start_ms,
        "clicks": [{"frame": f, "timeMs": rel_ms[f]} for f in spec.clicks],
        "size": [spec.width, spec.height],
    }
    if renderer is not None:
        truth.update(_visual_truth(spec, renderer.plan, rel_ms, renderer.boxes))
    if spec.click_ms or spec.impacts or spec.beat:
        truth.update(audioRate=AUDIO_RATE, audioToleranceMs=AUDIO_TOLERANCE_MS, onsets=onsets)
        if beat_truth is not None:
            truth["beat"] = beat_truth
    path.with_name(path.name + ".truth.json").write_text(json.dumps(truth, indent=1) + "\n", encoding="utf-8")
    return truth


# -- clip sets ------------------------------------------------------------------------------------

#: The M1 set used by the app's tests and for manual checks. Their output must not change.
STANDARD_CLIPS: dict[str, ClipSpec] = {
    "cfr30.webm": ClipSpec(frames=90, fps=Fraction(30), clicks=[0, 30, 60], audio=True),
    "ntsc.webm": ClipSpec(frames=120, fps=Fraction(30000, 1001)),
    "vfr.webm": ClipSpec(frames=12, vfr_ms=[0, 50, 100, 150, 200, 2500, 2540, 2580, 3000, 3033, 3067, 3100]),
    "offset.webm": ClipSpec(frames=50, fps=Fraction(25), start_ms=1400),
}

#: Frame rates every timing-sensitive family comes in.
RATES: dict[str, Fraction] = {
    "24": Fraction(24),
    "25": Fraction(25),
    "30": Fraction(30),
    "ntsc": Fraction(30000, 1001),
    "60": Fraction(60),
}

#: Sync offsets in frames (audio after the picture when positive), one per impact.
SYNC_OFFSETS = [0, 1, 2, 5, -1, -2, -5, 0]


def _odd(n: int) -> int:
    return n if n % 2 else n + 1


def _scan_events(frame: Callable[[float], int]) -> dict[str, Any]:
    """Shots and transitions over 8 s; `frame(seconds)` gives the frame index."""
    return {
        "transitions": [
            Transition(frame(1.0)),
            Transition(frame(2.5), "dissolve", max(2, frame(0.5))),
            Transition(frame(4.0)),
            Transition(frame(5.0), "fade", _odd(max(3, frame(0.6)))),
            Transition(frame(6.5)),
        ],
        "flashes": [frame(3.3), frame(7.2), frame(7.2) + 1],
        # Motion differs per shot: none, slow, fast, none, medium, slow.
        "blocks": [
            Block(frame(1.0), frame(2.4), (0.05, 0.62, 0.12, 0.2), (0.35, 0.62, 0.12, 0.2), color=(250, 90, 90)),
            Block(frame(3.0), frame(3.9), (0.02, 0.6, 0.15, 0.25), (0.83, 0.6, 0.15, 0.25), color=(90, 220, 250)),
            Block(frame(5.7), frame(6.4), (0.7, 0.1, 0.18, 0.2), (0.2, 0.15, 0.18, 0.2), color=(250, 230, 90)),
            Block(frame(6.6), frame(7.9), (0.1, 0.65, 0.1, 0.15), (0.3, 0.65, 0.1, 0.15), color=(190, 120, 250)),
        ],
    }


def scan_spec(fps: Fraction) -> ClipSpec:
    return ClipSpec(frames=round(8 * fps), fps=fps, seed=1, **_scan_events(lambda s: round(s * fps)))


def scan_vfr_spec() -> ClipSpec:
    """The scan events with irregular timing: 30 fps with ms rounding, a 60 fps stretch and a gap."""
    times: list[int] = []
    t = 0.0
    i = 0
    while t < 8000:
        times.append(round(t))
        if 70 <= i < 130:
            t += 1000 / 60
        elif i == 160:
            t += 400  # dropped frames
        else:
            t += 1000 / 30
        i += 1

    def frame(seconds: float) -> int:  # the frame nearest that time
        return min(range(len(times)), key=lambda k: abs(times[k] - seconds * 1000))

    return ClipSpec(frames=len(times), vfr_ms=times, seed=1, **_scan_events(frame))


def sync_spec(fps: Fraction, start_ms: int = 0) -> ClipSpec:
    times = [0.5, 1.2, 1.9, 2.6, 3.3, 4.0, 4.7, 5.4]
    impacts = [Impact(round(s * fps), off) for s, off in zip(times, SYNC_OFFSETS, strict=True)]
    return ClipSpec(frames=round(6 * fps), fps=fps, impacts=impacts, texture_speed=0, start_ms=start_ms, seed=2)


def sync_vfr_spec() -> ClipSpec:
    times = [round(i * 1000 / 30 + (7 if i % 5 == 4 else 0) + (300 if i > 100 else 0)) for i in range(180)]
    impacts = [Impact(f, off) for f, off in zip([15, 36, 57, 78, 110, 125, 141, 162], SYNC_OFFSETS, strict=True)]
    return ClipSpec(frames=len(times), vfr_ms=times, impacts=impacts, texture_speed=0, seed=2)


def beat_spec(bpm: float, start_ms: float = 0.0) -> ClipSpec:
    return ClipSpec(frames=12 * 30, fps=Fraction(30), beat=Beat(bpm, start_ms))


def onsets_spec() -> ClipSpec:
    return ClipSpec(
        frames=4 * 30,
        fps=Fraction(30),
        click_ms=[137.5, 503.2, 911.0, 1250.0, 1500.25, 1873.9, 2222.2, 2650.0, 3011.1, 3500.5],
        click_db=[0, -6, -12, -20, 0, -6, -12, -20, 0, -3],
    )


def motion_spec(fps: Fraction) -> ClipSpec:
    a, b = round(0.5 * fps), round(2.0 * fps)
    row = lambda y: ((0.03, y, 0.1, 0.1), (0.4, y, 0.1, 0.1))  # noqa: E731
    ease_out = easing("cubic-bezier", points=(0, 0, 0.58, 1))
    return ClipSpec(
        frames=round(3 * fps),
        fps=fps,
        texture=False,
        small_digits=True,
        blocks=[
            Block(a, b, *row(0.12), easing("linear"), (250, 90, 90)),
            Block(a, b, *row(0.3), easing("cubic-bezier", points=(0.42, 0, 0.58, 1)), (90, 230, 120)),
            Block(a, b, *row(0.48), easing("cubic-bezier", points=(0.68, -0.55, 0.265, 1.55)), (90, 160, 250)),
            Block(a, b, *row(0.66), easing("spring", stiffness=170, damping=12, mass=1), (250, 220, 80)),
            # Moves and grows at once.
            Block(a, b, (0.7, 0.4, 0.1, 0.1), (0.6, 0.25, 0.3, 0.4), ease_out, (230, 100, 230)),
        ],
    )


def analysis_clips() -> dict[str, ClipSpec]:
    """The M2 set (section 7.1): name -> spec."""
    clips: dict[str, ClipSpec] = {}
    for name, fps in RATES.items():
        clips[f"scan-{name}.webm"] = scan_spec(fps)
    clips["scan-vfr.webm"] = scan_vfr_spec()
    for name, fps in RATES.items():
        clips[f"sync-{name}.webm"] = sync_spec(fps)
    clips["sync-vfr.webm"] = sync_vfr_spec()
    clips["sync-25-offset.webm"] = sync_spec(Fraction(25), start_ms=1400)
    for bpm, start in ((90, 0.0), (120, 0.0), (128, 230.0), (150, 0.0)):
        clips[f"beat-{bpm}.webm"] = beat_spec(bpm, start)
    clips["onsets.webm"] = onsets_spec()
    clips["motion-30.webm"] = motion_spec(Fraction(30))
    clips["motion-60.webm"] = motion_spec(Fraction(60))
    return clips


def make_standard_clips(folder: str | Path) -> dict[str, dict[str, Any]]:
    return {name: make_clip(Path(folder) / name, spec) for name, spec in STANDARD_CLIPS.items()}


def make_analysis_clips(folder: str | Path, names: list[str] | None = None) -> dict[str, dict[str, Any]]:
    """Write the M2 set (or the named clips of it) and index.json, which lists them by family."""
    specs = analysis_clips()
    chosen = {n: specs[n] for n in (names or list(specs))}
    truths = {name: make_clip(Path(folder) / name, spec) for name, spec in chosen.items()}
    families: dict[str, list[str]] = {}
    for name in sorted(truths):
        families.setdefault(name.removesuffix(".webm").split("-")[0], []).append(name)
    index = {"schema": "aulve.synth-set/1", "set": "analysis", "families": families, "clips": sorted(truths)}
    (Path(folder) / "index.json").write_text(json.dumps(index, indent=1) + "\n", encoding="utf-8")
    return truths
