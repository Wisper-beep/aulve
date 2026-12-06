"""Synthetic test clips with known ground truth (docs/01-DESIGN.md section 7.1).

Each frame shows its own index in large seven-segment digits and a bar whose
position also encodes the index, so a screenshot tells which frame is on
screen. Optional audio clicks sit at known frames. Encoded with VP9 + Opus in
WebM (libvpx and libopus are BSD-licensed), never with x264/x265.

M1 needs: constant and non-integer frame rates, variable frame rate, a
non-zero start time, and audio. Cuts, fades and motion come in M2.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import Any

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


def frame_image(index: int, width: int, height: int, total: int) -> np.ndarray:
    """RGB image for frame `index`: index digits plus a position bar."""
    img = np.zeros((height, width, 3), np.uint8)
    img[:] = (24, 28, 36)
    text = f"{index:04d}"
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
    return img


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


def make_clip(path: str | Path, spec: ClipSpec) -> dict[str, Any]:
    """Write a WebM clip and return its ground truth (also written next to it as .truth.json)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    out = av.open(str(path), "w", format="webm")
    vs = out.add_stream("libvpx-vp9", rate=spec.fps)
    vs.width, vs.height, vs.pix_fmt = spec.width, spec.height, "yuv420p"
    vs.codec_context.options = {"deadline": "realtime", "cpu-used": "8", "lag-in-frames": "0"}
    if spec.vfr_ms is not None:
        vs.codec_context.time_base = Fraction(1, 1000)
    # Every stream must exist before the first packet is muxed.
    aus = None
    if spec.audio or spec.clicks:
        aus = out.add_stream("libopus", rate=AUDIO_RATE)
        aus.layout = "mono"

    frame_ms: list[Fraction] = []
    for i in range(spec.frames):
        if spec.vfr_ms is not None:
            t_ms = Fraction(spec.vfr_ms[i])
        else:
            t_ms = Fraction(i * 1000) / spec.fps
        frame_ms.append(t_ms + spec.start_ms)

    for i in range(spec.frames):
        frame = av.VideoFrame.from_ndarray(frame_image(i, spec.width, spec.height, spec.frames), format="rgb24")
        if spec.vfr_ms is not None:
            frame.pts = int(frame_ms[i])
        else:
            frame.pts = i + int(Fraction(spec.start_ms, 1000) * spec.fps)
        for packet in vs.encode(frame):
            out.mux(packet)
    for packet in vs.encode():
        out.mux(packet)

    if aus is not None:
        last_ms = frame_ms[-1] + (frame_ms[-1] - frame_ms[-2] if len(frame_ms) > 1 else 33)
        total = int((last_ms - spec.start_ms) * AUDIO_RATE / 1000)
        samples = np.zeros(total, np.float32)
        tone = (0.8 * np.sin(2 * np.pi * 1000 * np.arange(AUDIO_RATE // 100) / AUDIO_RATE)).astype(np.float32)
        for f in spec.clicks:
            start = int((frame_ms[f] - spec.start_ms) * AUDIO_RATE / 1000)
            samples[start : start + len(tone)] += tone[: max(0, total - start)]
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

    truth = {
        "schema": "aulve.synth-truth/1",
        "file": path.name,
        "frames": spec.frames,
        "fps": None if spec.vfr_ms is not None else [spec.fps.numerator, spec.fps.denominator],
        "frameTimesMs": [float(t - spec.start_ms) for t in frame_ms],
        "startMs": spec.start_ms,
        "clicks": [{"frame": f, "timeMs": float(frame_ms[f] - spec.start_ms)} for f in spec.clicks],
        "size": [spec.width, spec.height],
    }
    path.with_name(path.name + ".truth.json").write_text(json.dumps(truth, indent=1) + "\n", encoding="utf-8")
    return truth


#: The standard set used by tests and for manual checks in the app.
STANDARD_CLIPS: dict[str, ClipSpec] = {
    "cfr30.webm": ClipSpec(frames=90, fps=Fraction(30), clicks=[0, 30, 60], audio=True),
    "ntsc.webm": ClipSpec(frames=120, fps=Fraction(30000, 1001)),
    "vfr.webm": ClipSpec(frames=12, vfr_ms=[0, 50, 100, 150, 200, 2500, 2540, 2580, 3000, 3033, 3067, 3100]),
    "offset.webm": ClipSpec(frames=50, fps=Fraction(25), start_ms=1400),
}


def make_standard_clips(folder: str | Path) -> dict[str, dict[str, Any]]:
    return {name: make_clip(Path(folder) / name, spec) for name, spec in STANDARD_CLIPS.items()}
