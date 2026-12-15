"""Encoding rendered frames: frame-exact segments, lossless joins, BT.709 colours, transparency."""

from __future__ import annotations

import io
from fractions import Fraction
from pathlib import Path

import av
import numpy as np
import pytest

from aulve_engine.encode import EncodeSpec, count_frames, encode_segment, join_segments, unpremultiply
from aulve_engine.errors import AulveError


def _to_rgb(fmt: str) -> dict:
    """Decode as the renderer encodes: BT.709, limited range in the file, full range out."""
    return {"format": fmt, "src_colorspace": "itu709", "src_color_range": "MPEG", "dst_color_range": "JPEG"}


W, H = 320, 192
BLUE = (0x33, 0x66, 0xCC)  # RGB
BITS = 10
CELL = 32


def make_frame(index: int, alpha: bool = False) -> bytes:
    """BGRA: blue background, the frame index as black/white cells on the top row; with alpha a
    half-transparent red square (premultiplied, as Chromium hands it over) and a clear corner."""
    img = np.zeros((H, W, 4), np.uint8)
    img[..., 0], img[..., 1], img[..., 2], img[..., 3] = BLUE[2], BLUE[1], BLUE[0], 255
    for b in range(BITS):
        v = 255 if (index >> b) & 1 else 0
        img[0:CELL, b * CELL : (b + 1) * CELL, :3] = v
    if alpha:
        img[100:160, 40:100] = (0, 0, 128, 128)  # red at 50%, premultiplied
        img[100:160, 200:260] = 0  # fully clear
    return img.tobytes()


def read_index(rgb: np.ndarray) -> int:
    index = 0
    for b in range(BITS):
        cell = rgb[4 : CELL - 4, b * CELL + 4 : (b + 1) * CELL - 4]
        if cell.mean() > 128:
            index |= 1 << b
    return index


def frames_of(spec: EncodeSpec, start: int, n: int) -> io.BytesIO:
    return io.BytesIO(b"".join(make_frame(start + i, spec.alpha) for i in range(n)))


def decode(path: Path, fmt: str = "rgb24", codec: str | None = None) -> list[tuple[np.ndarray, float]]:
    out = []
    with av.open(str(path)) as c:
        s = c.streams.video[0]
        if codec:
            ctx = av.CodecContext.create(codec, "r")
            ctx.extradata = s.codec_context.extradata
            frames = (f for p in c.demux(s) for f in ctx.decode(p))
        else:
            frames = c.decode(s)
        for f in frames:
            arr = f.reformat(**_to_rgb(fmt)).to_ndarray()
            out.append((arr, float(f.pts * s.time_base) if f.pts is not None else -1.0))
        if codec:
            try:
                flushed = list(ctx.decode(None))
            except av.error.EOFError:  # already flushed by the demuxer's end packet
                flushed = []
            for f in flushed:
                arr = f.reformat(**_to_rgb(fmt)).to_ndarray()
                out.append((arr, float(f.pts * s.time_base) if f.pts is not None else -1.0))
    return out


@pytest.mark.parametrize("codec", ["h264", "vp9", "av1", "prores"])
def test_segments_join_frame_exact(tmp_path: Path, codec: str) -> None:
    spec = EncodeSpec(W, H, Fraction(30000, 1001), codec, "draft")
    sizes = [25, 25, 7]
    parts, start = [], 0
    for k, n in enumerate(sizes):
        part = tmp_path / f"seg-{k}{spec.extension}"
        encode_segment(spec, n, frames_of(spec, start, n), str(part))
        assert count_frames(str(part))[0] == n
        parts.append(str(part))
        start += n
    out = tmp_path / f"out{spec.extension}"
    result = join_segments(parts, sizes, spec.fps, str(out))
    assert result["frames"] == 57

    frames = decode(out)
    assert [read_index(f) for f, _ in frames] == list(range(57))
    # Timestamps: frame i at i * 1001/30000 s (WebM stores milliseconds).
    tol = 0.0011 if codec == "vp9" else 1e-6
    for i, (_f, t) in enumerate(frames):
        assert abs(t - i * 1001 / 30000) <= tol, (i, t)
    # Colour: BT.709 both ways keeps the blue within a few levels (draft quality, chroma subsampling).
    mid = frames[30][0][120:180, 120:300].reshape(-1, 3).mean(axis=0)
    assert np.abs(mid - np.array(BLUE)).max() <= 4, mid


def test_one_segment_and_tags(tmp_path: Path) -> None:
    spec = EncodeSpec(W, H, Fraction(30), "h264", "standard")
    part = tmp_path / "a.mp4"
    encode_segment(spec, 12, frames_of(spec, 0, 12), str(part))
    with av.open(str(part)) as c:
        s = c.streams.video[0]
        assert (s.codec_context.width, s.codec_context.height) == (W, H)
        assert s.average_rate == 30
        assert s.codec_context.pix_fmt == "yuv420p"
        # BT.709, limited range
        assert s.codec_context.colorspace == 1
        assert s.codec_context.color_range == 1


@pytest.mark.parametrize(("codec", "decoder", "fmt"), [("prores", None, "rgba64le"), ("vp9", "libvpx-vp9", "rgba")])
def test_transparent(tmp_path: Path, codec: str, decoder: str | None, fmt: str) -> None:
    spec = EncodeSpec(W, H, Fraction(25), codec, "standard", alpha=True)
    parts = []
    for k in range(2):
        part = tmp_path / f"seg-{k}{spec.extension}"
        encode_segment(spec, 6, frames_of(spec, k * 6, 6), str(part))
        parts.append(str(part))
    out = tmp_path / f"out{spec.extension}"
    join_segments(parts, [6, 6], spec.fps, str(out))
    frames = decode(out, fmt, decoder)
    assert len(frames) == 12
    img = frames[7][0].astype(np.float64)
    if fmt == "rgba64le":
        img /= 257
    assert read_index(img[..., :3]) == 7
    red = img[110:150, 50:90].reshape(-1, 4).mean(axis=0)
    clear = img[110:150, 210:250].reshape(-1, 4).mean(axis=0)
    opaque = img[120:180, 280:310].reshape(-1, 4).mean(axis=0)
    # Straight alpha in the file: full red at half opacity, not the premultiplied dark red.
    assert red[0] > 240 and red[1] < 12 and red[2] < 12, red
    assert abs(red[3] - 128) <= 3, red
    assert clear[3] <= 2, clear
    assert opaque[3] >= 253, opaque


def test_unpremultiply() -> None:
    px = np.array([[[0, 0, 128, 128], [3, 50, 8, 64], [9, 9, 9, 255], [7, 7, 7, 0]]], np.uint8)
    out = unpremultiply(px)
    assert out[0, 0].tolist() == [0, 0, 255, 128]
    assert out[0, 1].tolist() == [12, 199, 32, 64]
    assert out[0, 2].tolist() == [9, 9, 9, 255]
    assert out[0, 3].tolist() == [0, 0, 0, 0]


def test_bad_options_and_short_input(tmp_path: Path) -> None:
    with pytest.raises(AulveError) as e:
        EncodeSpec(W, H, Fraction(30), "h264", alpha=True).check()
    assert e.value.code == "E_RENDER_OPTIONS"
    with pytest.raises(AulveError):
        EncodeSpec(W + 1, H, Fraction(30)).check()
    spec = EncodeSpec(W, H, Fraction(30))
    out = tmp_path / "short.mp4"
    with pytest.raises(AulveError) as e:
        encode_segment(spec, 10, frames_of(spec, 0, 4), str(out))
    assert e.value.code == "E_RENDER_INPUT"
    assert not out.exists() and not Path(str(out) + ".partial").exists()


def test_join_checks_counts(tmp_path: Path) -> None:
    spec = EncodeSpec(W, H, Fraction(30), "h264", "draft")
    part = tmp_path / "a.mp4"
    encode_segment(spec, 5, frames_of(spec, 0, 5), str(part))
    with pytest.raises(AulveError) as e:
        join_segments([str(part)], [6], spec.fps, str(tmp_path / "out.mp4"))
    assert e.value.code == "E_RENDER_JOIN"
