"""Sound for renders and checks of the result (docs/01-DESIGN.md section 9.4).

``mix`` puts a piece's sounds together and muxes them with its rendered video:

- Each sound is decoded to 48 kHz stereo and placed on the piece's timeline (seconds), with its
  gain and raised-cosine fades, and the sounds are summed. "Seconds into the media" count from the
  first sample of the media's audio. The whole piece is mixed even when only a range is rendered,
  so a range sounds as it does in the full render.
- Loudness (on by default): FFmpeg's ebur128 measures the mix's integrated loudness, the mix is
  raised or lowered to the target, and FFmpeg's alimiter (lookahead, its delay compensated) keeps
  the peaks down; ebur128 then measures the true peak, and the limit is lowered until the true peak
  is under the ceiling (-1 dBTP).
- The video packets are copied as they are; the sound is encoded: AAC in MP4, Opus in WebM, 24-bit
  PCM in MOV.

``check`` looks at a finished render: runs of black frames (of empty frames, for a render with a
transparent background), the loudness and true peak of its sound, and where its sound starts and
ends against its picture.
"""

from __future__ import annotations

import json
import math
import os
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from fractions import Fraction
from typing import Any

import av
import numpy as np

from .errors import AulveError

SR = 48000
CEILING_DB = -1.0
LIMIT_MARGIN_DB = 0.5  # the limiter works on samples; true peaks between samples run a little higher
LIMIT_TRIES = 6
SILENCE_LUFS = -70.0
LOUDNESS_TOLERANCE = 0.5  # LU
MAX_GAIN_DB = 24.0  # louder than this is near silence or noise: do not blow it up
# container format -> (encoder, bit rate)
AUDIO_FOR = {"mp4": ("aac", 192_000), "webm": ("libopus", 160_000), "mov": ("pcm_s24le", None)}
FORMATS = {".mp4": "mp4", ".webm": "webm", ".mov": "mov"}

Emit = Callable[[dict[str, Any]], None]


@dataclass(frozen=True)
class Sound:
    path: str
    at: float  # seconds on the piece's timeline
    start: float = 0.0  # seconds into the media
    end: float | None = None
    gain_db: float = 0.0
    fade_in: float = 0.0
    fade_out: float = 0.0


def _format_of(path: str) -> str:
    fmt = FORMATS.get(os.path.splitext(path)[1].lower())
    if fmt is None:
        raise AulveError("E_RENDER_OPTIONS", f"Unknown container for {os.path.basename(path)}")
    return fmt


def decode_stereo(path: str) -> np.ndarray:
    """A media file's sound as 48 kHz stereo float32, shape (samples, 2), from its first sample."""
    try:
        container = av.open(path)
    except (av.FFmpegError, OSError) as e:
        raise AulveError("E_MEDIA_UNREADABLE", f"Could not open {os.path.basename(path)}: {e}") from e
    with container:
        if not container.streams.audio:
            raise AulveError(
                "E_MEDIA_NO_AUDIO",
                f"{os.path.basename(path)} has no sound",
                "Pick an audio file or a video with sound.",
            )
        resampler = av.AudioResampler(format="flt", layout="stereo", rate=SR)
        chunks: list[np.ndarray] = []
        try:
            for frame in container.decode(container.streams.audio[0]):
                chunks += [o.to_ndarray().reshape(-1, 2) for o in resampler.resample(frame)]
            chunks += [o.to_ndarray().reshape(-1, 2) for o in resampler.resample(None)]
        except av.FFmpegError as e:
            raise AulveError(
                "E_AUDIO_DECODE", f"Decoding {os.path.basename(path)} failed: {e}", "The file may be damaged."
            ) from e
    return np.concatenate(chunks).astype(np.float32) if chunks else np.zeros((0, 2), np.float32)


def _ramp(n: int) -> np.ndarray:
    """Raised cosine from 0 to 1 over n samples."""
    return (0.5 - 0.5 * np.cos(np.pi * (np.arange(n) + 0.5) / n)).astype(np.float32)


def mix(
    sounds: list[Sound], seconds: float, decode: Callable[[str], np.ndarray] = decode_stereo
) -> tuple[np.ndarray, list[dict[str, Any]]]:
    """The piece's sounds summed over `seconds`; and what became of each (where it plays, cut or not)."""
    n = round(seconds * SR)
    out = np.zeros((n, 2), np.float32)
    decoded: dict[str, np.ndarray] = {}
    placed: list[dict[str, Any]] = []
    for s in sounds:
        if s.path not in decoded:
            decoded[s.path] = decode(s.path)
        src = decoded[s.path]
        a = round(s.start * SR)
        b = len(src) if s.end is None else min(len(src), round(s.end * SR))
        at = round(s.at * SR)
        if b <= a or at >= n:
            placed.append(
                {"plays": None, "why": "starts after the media ends" if b <= a else "starts after the piece ends"}
            )
            continue
        length = min(b - a, n - at)
        seg = src[a : a + length] * np.float32(10 ** (s.gain_db / 20))
        fi, fo = min(round(s.fade_in * SR), length), min(round(s.fade_out * SR), length)
        if fi + fo > length:  # fades longer than the sound share it
            fi = round(length * fi / (fi + fo))
            fo = length - fi
        if fi:
            seg[:fi] *= _ramp(fi)[:, None]
        if fo:
            seg[length - fo :] *= _ramp(fo)[::-1, None]
        out[at : at + length] += seg
        placed.append(
            {
                "plays": [round(at / SR, 4), round((at + length) / SR, 4)],
                "cutByPieceEnd": at + length == n and b - a > length,
            }
        )
    return out, placed


def _frames_of(samples: np.ndarray, size: int = 4800) -> Iterator[av.AudioFrame]:
    for i in range(0, len(samples), size):
        frame = av.AudioFrame.from_ndarray(
            np.ascontiguousarray(samples[i : i + size].reshape(1, -1)), format="flt", layout="stereo"
        )
        frame.sample_rate = SR
        frame.pts = i
        frame.time_base = Fraction(1, SR)
        yield frame


def _run_graph(
    samples: np.ndarray, chain: list[tuple[str, str]], keep: bool
) -> tuple[np.ndarray | None, list[dict[str, str]]]:
    """Push samples through a filter chain; the output samples (if `keep`) and each output frame's metadata."""
    graph = av.filter.Graph()
    prev = graph.add_abuffer(format="flt", sample_rate=SR, layout="stereo", time_base=Fraction(1, SR))
    for name, args in [*chain, ("aformat", "sample_fmts=flt:channel_layouts=stereo")]:
        node = graph.add(name, args)
        prev.link_to(node)
        prev = node
    sink = graph.add("abuffersink")
    prev.link_to(sink)
    graph.configure()
    out: list[np.ndarray] = []
    meta: list[dict[str, str]] = []

    def pull() -> None:
        while True:
            try:
                frame = graph.pull()
            except (av.BlockingIOError, av.EOFError):
                return
            meta.append(dict(frame.metadata))
            if keep:
                out.append(frame.to_ndarray().reshape(-1, 2))

    for frame in _frames_of(samples):
        graph.push(frame)
        pull()
    graph.push(None)
    pull()
    return (np.concatenate(out) if out else np.zeros((0, 2), np.float32)) if keep else None, meta


def measure(samples: np.ndarray) -> dict[str, float | None]:
    """Integrated loudness (LUFS) and true peak (dBTP) by FFmpeg's ebur128 (EBU R128 / ITU-R BS.1770)."""
    if len(samples) == 0:
        return {"integrated": None, "truePeakDb": None}
    _, meta = _run_graph(samples, [("ebur128", "metadata=1:peak=true")], keep=False)
    integrated: float | None = None
    peak = 0.0
    for m in meta:
        try:
            if "lavfi.r128.I" in m:
                integrated = float(m["lavfi.r128.I"])
            if "lavfi.r128.true_peak" in m:
                peak = max(peak, float(m["lavfi.r128.true_peak"]))
        except ValueError:
            continue
    if integrated is not None and (math.isnan(integrated) or integrated <= SILENCE_LUFS):
        integrated = None
    return {
        "integrated": round(integrated, 2) if integrated is not None else None,
        "truePeakDb": round(20 * math.log10(peak), 2) if peak > 0 else None,
    }


def normalize(samples: np.ndarray, target: float, ceiling: float = CEILING_DB) -> tuple[np.ndarray, dict[str, Any]]:
    """Bring the mix to `target` LUFS with true peaks under `ceiling` dBTP (a limiter where needed).

    Limiting lowers the loudness a little; the gain is raised by what is missing and the mix limited
    again, a few times at most. A mix made of a few loud hits over near silence cannot reach the
    target without crushing the hits: the report then says how far it got (``reached``).
    """
    before = measure(samples)
    if before["integrated"] is None:
        return samples, {
            "before": before,
            "after": before,
            "gainDb": 0.0,
            "limited": False,
            "reached": False,
            "note": "silent: left as it is",
        }
    gain = min(target - before["integrated"], MAX_GAIN_DB)
    if before["truePeakDb"] is not None and before["truePeakDb"] + gain <= ceiling:
        out = samples * np.float32(10 ** (gain / 20))
        after = measure(out)
        return out, {
            "before": before,
            "after": after,
            "gainDb": round(gain, 2),
            "limited": False,
            "reached": _near(after, target),
        }
    limit = ceiling - LIMIT_MARGIN_DB
    out, after = samples, before
    for _ in range(LIMIT_TRIES):
        chain = [
            ("volume", f"volume={gain:.4f}dB:precision=float"),
            ("alimiter", f"limit={10 ** (limit / 20):.6f}:attack=5:release=50:level=false:latency=true:asc=false"),
        ]
        processed, _ = _run_graph(samples, chain, keep=True)
        out = _fit(processed, len(samples))
        after = measure(out)
        if after["truePeakDb"] is not None and after["truePeakDb"] > ceiling:
            limit -= after["truePeakDb"] - ceiling + 0.1
            continue
        short = target - after["integrated"] if after["integrated"] is not None else 0.0
        if short > LOUDNESS_TOLERANCE and gain < MAX_GAIN_DB:
            gain = min(gain + short, MAX_GAIN_DB)
            continue
        break
    return out, {
        "before": before,
        "after": after,
        "gainDb": round(gain, 2),
        "limited": True,
        "limitDb": round(limit, 2),
        "reached": _near(after, target),
    }


def _near(m: dict[str, float | None], target: float) -> bool:
    return m["integrated"] is not None and abs(m["integrated"] - target) <= LOUDNESS_TOLERANCE


def _fit(samples: np.ndarray, n: int) -> np.ndarray:
    """Exactly n samples (a filter can hand back a few more or fewer at the end)."""
    if len(samples) >= n:
        return samples[:n]
    return np.concatenate([samples, np.zeros((n - len(samples), 2), np.float32)])


def mux(video_path: str, samples: np.ndarray, out_path: str, emit: Emit | None = None) -> None:
    """The video's packets as they are, with `samples` encoded as its sound, into out_path."""
    fmt = _format_of(out_path)
    codec, bit_rate = AUDIO_FOR[fmt]
    tmp = out_path + ".partial"
    out = av.open(tmp, "w", format=fmt, options={"movflags": "+faststart"} if fmt in ("mp4", "mov") else {})
    try:
        with av.open(video_path) as vin:
            vstream = vin.streams.video[0]
            vout = out.add_stream_from_template(vstream, opaque=True)
            for key, value in vstream.metadata.items():
                vout.metadata[key] = value
            aout = out.add_stream(codec, rate=SR)
            aout.codec_context.layout = "stereo"
            if bit_rate:
                aout.bit_rate = bit_rate
            aout.codec_context.open()
            frame_size = aout.codec_context.frame_size or 1024
            resampler = av.AudioResampler(
                format=aout.codec_context.format.name, layout="stereo", rate=SR, frame_size=frame_size
            )
            frames = _frames_of(samples, frame_size)
            sent = 0
            total = len(samples)
            v_start = float(vstream.start_time * vstream.time_base) if vstream.start_time is not None else 0.0

            def feed(until: int) -> None:
                nonlocal sent
                while sent < until:
                    frame = next(frames, None)
                    if frame is None:
                        sent = total
                        return
                    sent += frame.samples
                    for f in resampler.resample(frame):
                        for p in aout.encode(f):
                            out.mux(p)

            duration = float(vstream.duration * vstream.time_base) if vstream.duration else None
            for packet in vin.demux(vstream):
                if packet.dts is None and packet.pts is None:
                    continue
                t = float(packet.dts * packet.time_base) - v_start if packet.dts is not None else 0.0
                feed(min(total, round((t + 0.25) * SR)))
                packet.stream = vout
                out.mux(packet)
                if emit and duration:
                    emit({"event": "progress", "fraction": min(1.0, t / duration), "message": "muxing"})
            feed(total)
            for f in resampler.resample(None):
                for p in aout.encode(f):
                    out.mux(p)
            for p in aout.encode(None):
                out.mux(p)
    except BaseException:
        out.close()
        _remove(tmp)
        raise
    out.close()
    os.replace(tmp, out_path)


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass


def mix_render(spec: dict[str, Any], video_path: str, out_path: str, emit: Emit | None = None) -> dict[str, Any]:
    """Mix the spec's sounds over the piece, cut the render's window, mux it with the video."""
    sounds = [
        Sound(
            path=t["path"],
            at=float(t["at"]),
            start=float(t.get("from", 0.0)),
            end=None if t.get("to") is None else float(t["to"]),
            gain_db=float(t.get("gainDb", 0.0)),
            fade_in=float(t.get("fadeIn", 0.0)),
            fade_out=float(t.get("fadeOut", 0.0)),
        )
        for t in spec["tracks"]
    ]
    piece_seconds = float(spec["pieceSeconds"])
    w0, w1 = (float(x) for x in spec["window"])
    if not (0 <= w0 < w1 <= piece_seconds + 1e-6):
        raise AulveError("E_RENDER_OPTIONS", f"Bad window {w0}..{w1} s for a piece of {piece_seconds} s")
    if emit:
        emit({"event": "progress", "fraction": 0.0, "message": "mixing"})
    samples, placed = mix(sounds, piece_seconds)
    loudness: dict[str, Any] | None = None
    target = spec.get("loudness") or {}
    if target.get("normalize", True):
        if emit:
            emit({"event": "progress", "fraction": 0.0, "message": "loudness"})
        samples, loudness = normalize(samples, float(target.get("target", -14.0)))
    window = samples[round(w0 * SR) : round(w1 * SR)]
    mux(video_path, window, out_path, emit)
    return {"sounds": placed, "loudness": loudness, "seconds": round(len(window) / SR, 4)}


def _runs(flags: list[bool]) -> list[tuple[int, int]]:
    runs: list[tuple[int, int]] = []
    start: int | None = None
    for i, f in enumerate([*flags, False]):
        if f and start is None:
            start = i
        elif not f and start is not None:
            runs.append((start, i - 1))
            start = None
    return runs


def check_render(path: str, alpha: bool) -> dict[str, Any]:
    """Black (or, with alpha, empty) frame runs, the sound's loudness and its start against the picture."""
    flags: list[bool] = []
    first_video: float | None = None
    last_video: float | None = None
    with av.open(path) as c:
        v = c.streams.video[0]
        v.thread_type = "AUTO"
        for frame in c.decode(v):
            t = float(frame.pts * frame.time_base) if frame.pts is not None else None
            if t is not None:
                first_video = t if first_video is None else min(first_video, t)
                last_video = t if last_video is None else max(last_video, t)
            w = 64
            h = max(2, round(frame.height * w / frame.width / 2) * 2)
            if alpha:
                a = frame.reformat(width=w, height=h, format="rgba").to_ndarray()[..., 3]
                flags.append(bool((a < 5).mean() >= 0.98))
            else:
                y = frame.reformat(
                    width=w,
                    height=h,
                    format="gray",
                    src_colorspace="itu709",
                    src_color_range="MPEG",
                    dst_color_range="JPEG",
                ).to_ndarray()
                flags.append(bool((y < 26).mean() >= 0.98))
        rate = v.average_rate
    n = len(flags)
    runs = [{"start": a, "end": b, "frames": b - a + 1, "edge": a == 0 or b == n - 1} for a, b in _runs(flags)]
    sound: dict[str, Any] | None = None
    with av.open(path) as c:
        if c.streams.audio:
            first_audio: float | None = None
            samples: list[np.ndarray] = []
            resampler = av.AudioResampler(format="flt", layout="stereo", rate=SR)
            for frame in c.decode(c.streams.audio[0]):
                if first_audio is None and frame.pts is not None:
                    first_audio = float(frame.pts * frame.time_base)
                samples += [o.to_ndarray().reshape(-1, 2) for o in resampler.resample(frame)]
            samples += [o.to_ndarray().reshape(-1, 2) for o in resampler.resample(None)]
            audio = np.concatenate(samples) if samples else np.zeros((0, 2), np.float32)
            frame_s = float(1 / rate) if rate else 0.0
            video_s = (
                (last_video - first_video + frame_s) if first_video is not None and last_video is not None else None
            )
            sound = {
                **measure(audio),
                "startOffsetMs": round((first_audio - (first_video or 0.0)) * 1000, 2)
                if first_audio is not None
                else None,
                "seconds": round(len(audio) / SR, 4),
                "videoSeconds": round(video_s, 4) if video_s is not None else None,
            }
    return {
        "frames": n,
        "fps": f"{rate.numerator}/{rate.denominator}" if rate else None,
        "empty" if alpha else "black": runs,
        "sound": sound,
    }


def cli_mix(args: Any, print_line: Callable[[str], None]) -> int:
    def emit(event: dict[str, Any]) -> None:
        print_line(json.dumps(event))

    try:
        with open(args.spec, encoding="utf-8") as f:
            spec = json.load(f)
        result = mix_render(spec, args.video, args.out, emit)
        emit({"event": "done", **result})
        return 0
    except AulveError as e:
        emit({"event": "error", "error": e.to_json()})
        return 2


def cli_check(args: Any, print_line: Callable[[str], None]) -> int:
    try:
        print_line(json.dumps({"event": "done", **check_render(args.path, args.alpha)}))
        return 0
    except AulveError as e:
        print_line(json.dumps({"event": "error", "error": e.to_json()}))
        return 2
    except av.FFmpegError as e:
        print_line(json.dumps({"event": "error", "error": {"code": "E_MEDIA_UNREADABLE", "message": str(e)}}))
        return 2
