"""Encoding rendered frames (docs/01-DESIGN.md section 9.1).

The desktop app draws a piece frame by frame and pipes the raw pixels here: ``encode`` reads
``width * height * 4`` bytes per frame (BGRA as Chromium hands them over, premultiplied alpha)
from a stream and writes one segment file; ``join`` puts the segments of a render together
without encoding them again and checks the frame count. Long renders are split into segments so an
interrupted render only redoes the segments it had not finished (section 9.3).

Colours: Chromium draws sRGB. Frames are converted with the BT.709 matrix to limited range YUV and
tagged BT.709, which is what players and editing software assume for HD video.
"""

from __future__ import annotations

import json
import os
from collections.abc import Callable
from dataclasses import dataclass
from fractions import Fraction
from typing import IO, Any

import av
import numpy as np

from .errors import AulveError

# codec id -> (container format, file extension, encoder, pixel format, pixel format with alpha or None)
CODECS: dict[str, tuple[str, str, str, str, str | None]] = {
    "h264": ("mp4", ".mp4", "libx264", "yuv420p", None),
    "vp9": ("webm", ".webm", "libvpx-vp9", "yuv420p", "yuva420p"),
    "av1": ("mp4", ".mp4", "libsvtav1", "yuv420p", None),
    "prores": ("mov", ".mov", "prores_ks", "yuv422p10le", "yuva444p10le"),
}
QUALITIES = ("draft", "standard", "high")


@dataclass(frozen=True)
class EncodeSpec:
    width: int
    height: int
    fps: Fraction
    codec: str = "h264"
    quality: str = "standard"
    alpha: bool = False

    def check(self) -> None:
        if self.codec not in CODECS:
            raise AulveError("E_RENDER_OPTIONS", f'Unknown codec "{self.codec}"', f"Use one of: {', '.join(CODECS)}.")
        if self.quality not in QUALITIES:
            raise AulveError(
                "E_RENDER_OPTIONS", f'Unknown quality "{self.quality}"', f"Use one of: {', '.join(QUALITIES)}."
            )
        if self.alpha and CODECS[self.codec][4] is None:
            raise AulveError(
                "E_RENDER_OPTIONS",
                f"{self.codec} cannot keep a transparent background",
                "Use prores (ProRes 4444, .mov) or vp9 (WebM) for a transparent background.",
            )
        if self.width < 16 or self.height < 16 or self.width % 2 or self.height % 2:
            size = f"{self.width}x{self.height}"
            raise AulveError("E_RENDER_OPTIONS", f"Bad size {size}", "Width and height must be even, at least 16.")
        if not 0 < self.fps <= 240:
            raise AulveError("E_RENDER_OPTIONS", f"Bad frame rate {self.fps}", "Use a frame rate between 1 and 240.")

    @property
    def extension(self) -> str:
        return CODECS[self.codec][1]

    @property
    def frame_bytes(self) -> int:
        return self.width * self.height * 4


def _codec_options(spec: EncodeSpec) -> dict[str, str]:
    q = QUALITIES.index(spec.quality)
    gop = str(max(1, round(float(spec.fps) * 2)))  # a key frame every 2 seconds: editors seek well
    if spec.codec == "h264":
        return {"preset": ("veryfast", "medium", "slow")[q], "crf": ("26", "18", "14")[q], "g": gop, "profile": "high"}
    if spec.codec == "vp9":
        return {
            "crf": ("36", "28", "20")[q],
            "b": "0",
            "deadline": "good",
            "cpu-used": ("5", "3", "1")[q],
            "row-mt": "1",
            "g": gop,
            **({"auto-alt-ref": "0"} if spec.alpha else {}),
        }
    if spec.codec == "av1":
        return {"preset": ("10", "8", "6")[q], "crf": ("38", "30", "24")[q], "g": gop}
    # ProRes: 4444 with alpha; otherwise LT / HQ / HQ.
    return {"profile": "4" if spec.alpha else ("1", "3", "3")[q], "vendor": "apl0", "bits_per_mb": "8000"}


def _unpremultiply_table() -> np.ndarray:
    """table[a, c]: the straight colour of premultiplied value c at alpha a."""
    a = np.arange(256, dtype=np.uint32)[:, None]
    c = np.arange(256, dtype=np.uint32)[None, :]
    out = np.where(a > 0, np.minimum(255, (c * 255 + a // 2) // np.maximum(a, 1)), 0)
    return out.astype(np.uint8)


_UNPREMULTIPLY = _unpremultiply_table()


def unpremultiply(bgra: np.ndarray) -> np.ndarray:
    """Straight alpha from Chromium's premultiplied pixels (a new array)."""
    out = bgra.copy()
    a = bgra[..., 3]
    partial = (a > 0) & (a < 255)
    if partial.any():
        ap = a[partial]
        for ch in range(3):
            out[..., ch][partial] = _UNPREMULTIPLY[ap, bgra[..., ch][partial]]
    out[..., :3][a == 0] = 0
    return out


def _tag_bt709(ctx: Any) -> None:
    # Players read these from the stream; without them HD video is often shown with BT.601 colours.
    for name, value in (("color_primaries", 1), ("color_trc", 1), ("colorspace", 1), ("color_range", 1)):
        try:
            setattr(ctx, name, value)
        except (AttributeError, TypeError, ValueError):
            pass


def _read_exact(stream: IO[bytes], view: memoryview) -> int:
    got = 0
    while got < len(view):
        n = stream.readinto(view[got:])  # type: ignore[attr-defined]
        if not n:
            break
        got += n
    return got


def encode_segment(
    spec: EncodeSpec,
    frames: int,
    source: IO[bytes],
    out_path: str,
    emit: Callable[[dict[str, Any]], None] = lambda _e: None,
) -> dict[str, Any]:
    """Read `frames` raw frames from `source` and write them to `out_path` (pts from 0)."""
    spec.check()
    if frames < 1:
        raise AulveError("E_RENDER_OPTIONS", "A segment needs at least one frame")
    fmt, _ext, encoder, pix_fmt, alpha_fmt = CODECS[spec.codec]
    target_fmt = alpha_fmt if spec.alpha else pix_fmt
    tmp = out_path + ".partial"
    buf = bytearray(spec.frame_bytes)
    view = memoryview(buf)
    container = av.open(tmp, "w", format=fmt, options={"movflags": "+faststart"} if fmt in ("mp4", "mov") else {})
    try:
        stream = container.add_stream(encoder, rate=spec.fps, options=_codec_options(spec))
        stream.width = spec.width
        stream.height = spec.height
        stream.pix_fmt = target_fmt
        _tag_bt709(stream.codec_context)
        if spec.codec == "vp9" and spec.alpha:
            stream.metadata["alpha_mode"] = "1"
        for i in range(frames):
            got = _read_exact(source, view)
            if got != spec.frame_bytes:
                raise AulveError(
                    "E_RENDER_INPUT",
                    f"The frame stream ended after {i} of {frames} frames",
                    "The render was cancelled or the window drawing it stopped.",
                )
            bgra = np.frombuffer(buf, dtype=np.uint8).reshape(spec.height, spec.width, 4)
            if spec.alpha:
                bgra = unpremultiply(bgra)
            frame = av.VideoFrame.from_ndarray(bgra, format="bgra")
            frame = frame.reformat(
                format=target_fmt,
                dst_colorspace="itu709",
                src_color_range="JPEG",
                dst_color_range="MPEG",
                interpolation="BILINEAR",
            )
            frame.pts = i  # in the codec's time base, 1 / fps
            for packet in stream.encode(frame):
                container.mux(packet)
            if (i + 1) % 10 == 0 or i + 1 == frames:
                emit({"event": "progress", "frames": i + 1})
        for packet in stream.encode(None):
            container.mux(packet)
    except BaseException:
        container.close()
        _remove(tmp)
        raise
    container.close()
    os.replace(tmp, out_path)
    return {"frames": frames, "file": out_path, "bytes": os.path.getsize(out_path)}


def count_frames(path: str) -> tuple[int, Fraction | None]:
    """Video packets in a file (one per frame for the codecs above) and the stream's frame rate."""
    with av.open(path) as c:
        v = c.streams.video[0]
        n = sum(1 for p in c.demux(v) if p.size > 0)
        return n, v.average_rate


def join_segments(parts: list[str], frames: list[int], fps: Fraction, out_path: str) -> dict[str, Any]:
    """Put segments together without encoding them again; check every frame arrived."""
    if not parts or len(parts) != len(frames):
        raise AulveError("E_RENDER_JOIN", "Nothing to join")
    fmt = {".mp4": "mp4", ".webm": "webm", ".mov": "mov"}[os.path.splitext(out_path)[1].lower()]
    tmp = out_path + ".partial"
    out = av.open(tmp, "w", format=fmt, options={"movflags": "+faststart"} if fmt in ("mp4", "mov") else {})
    try:
        ostream = None
        done = 0
        last_dts: int | None = None
        for part, expected in zip(parts, frames, strict=True):
            with av.open(part) as src:
                istream = src.streams.video[0]
                if ostream is None:
                    # opaque: copied as is (no encoder needed: AV1 files are read with the dav1d decoder)
                    ostream = out.add_stream_from_template(istream, opaque=True)
                    for key, value in istream.metadata.items():
                        ostream.metadata[key] = value
                tb = istream.time_base
                offset = round(Fraction(done) / fps / tb)
                n = 0
                for packet in src.demux(istream):
                    if packet.dts is None and packet.pts is None:
                        continue  # the demuxer's end marker
                    if packet.pts is not None:
                        packet.pts += offset
                    if packet.dts is not None:
                        packet.dts += offset
                        if last_dts is not None and packet.dts <= last_dts:
                            raise AulveError("E_RENDER_JOIN", f"Segment {part} overlaps the one before it")
                        last_dts = packet.dts
                    packet.stream = ostream
                    out.mux(packet)
                    n += 1
                if n != expected:
                    name = os.path.basename(part)
                    raise AulveError("E_RENDER_JOIN", f"Segment {name} has {n} frames, expected {expected}")
                done += n
    except BaseException:
        out.close()
        _remove(tmp)
        raise
    out.close()
    os.replace(tmp, out_path)
    total, rate = count_frames(out_path)
    if total != sum(frames):
        raise AulveError("E_RENDER_JOIN", f"The joined file has {total} frames, expected {sum(frames)}")
    fps_text = f"{rate.numerator}/{rate.denominator}" if rate else None
    return {"frames": total, "fps": fps_text, "file": out_path, "bytes": os.path.getsize(out_path)}


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass


def cli_encode(args: Any, stdin: IO[bytes], print_line: Callable[[str], None]) -> int:
    def emit(event: dict[str, Any]) -> None:
        print_line(json.dumps(event))

    try:
        n, d = (args.fps.split("/") + ["1"])[:2]
        spec = EncodeSpec(args.width, args.height, Fraction(int(n), int(d)), args.codec, args.quality, args.alpha)
        result = encode_segment(spec, args.frames, stdin, args.out, emit)
        emit({"event": "done", **result})
        return 0
    except AulveError as e:
        emit({"event": "error", "error": e.to_json()})
        return 2


def cli_join(args: Any, print_line: Callable[[str], None]) -> int:
    try:
        n, d = (args.fps.split("/") + ["1"])[:2]
        result = join_segments(args.parts, args.frames, Fraction(int(n), int(d)), args.out)
        print_line(json.dumps({"event": "done", **result}))
        return 0
    except AulveError as e:
        print_line(json.dumps({"event": "error", "error": e.to_json()}))
        return 2
