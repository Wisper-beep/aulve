"""Media probe, frame timeline and content fingerprint.

The frame timeline is the basis of frame addresses (docs/01-DESIGN.md section
6.1): one entry per video frame in display order, with times taken from the
container's presentation timestamps.
"""

from __future__ import annotations

import hashlib
import json
import os
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from fractions import Fraction
from pathlib import Path
from typing import Any

import av
import numpy as np

from . import __version__
from .errors import AulveError

PROBE_SCHEMA = "aulve.probe/1"
TIMELINE_SCHEMA = "aulve.timeline/1"
# Bump when probe or timeline output changes, so cached files are rebuilt.
ANALYSIS_VERSION = 1

_CHUNK = 4 * 1024 * 1024


def _rat(value: Fraction | None) -> list[int] | None:
    return None if value is None else [value.numerator, value.denominator]


def fingerprint(path: str | os.PathLike[str]) -> str:
    """Content fingerprint: BLAKE2b over the size and three 4 MiB samples (start, middle, end).

    Fast on large files and stable when a file is moved or renamed. Not a full
    hash: two files that differ only outside the sampled ranges collide.
    """
    p = Path(path)
    size = p.stat().st_size
    h = hashlib.blake2b(digest_size=16)
    h.update(f"aulve-fp1:{size}:".encode())
    with p.open("rb") as f:
        for offset in sorted({0, max(0, size // 2 - _CHUNK // 2), max(0, size - _CHUNK)}):
            f.seek(offset)
            h.update(f.read(_CHUNK))
    return f"fp1-{h.hexdigest()}"


def _open(path: str | os.PathLike[str]) -> av.container.InputContainer:
    p = Path(path)
    if not p.is_file():
        raise AulveError("E_MEDIA_NOT_FOUND", f"Media file not found: {p}", "Check the path, or relink the media.")
    try:
        return av.open(str(p))
    except (av.error.InvalidDataError, av.error.FFmpegError) as e:
        raise AulveError(
            "E_MEDIA_UNREADABLE",
            f"Cannot read {p.name}: {e}",
            "Make sure the file is a video or audio file and is not still being written.",
        ) from e


def probe(path: str | os.PathLike[str]) -> dict[str, Any]:
    """Container and stream facts. Times are exact rationals [num, den]."""
    with _open(path) as c:
        streams: list[dict[str, Any]] = []
        for s in c.streams:
            cc = s.codec_context
            info: dict[str, Any] = {
                "index": s.index,
                "type": s.type,
                "codec": cc.name if cc else None,
                "time_base": _rat(s.time_base),
                "frames": s.frames or None,
                "duration": _rat(s.duration * s.time_base) if s.duration and s.time_base else None,
                "start": _rat(s.start_time * s.time_base) if s.start_time is not None and s.time_base else None,
            }
            if s.type == "video":
                info.update(
                    width=cc.width,
                    height=cc.height,
                    pix_fmt=cc.pix_fmt,
                    average_rate=_rat(s.average_rate),
                    guessed_rate=_rat(s.guessed_rate),
                )
            elif s.type == "audio":
                info.update(sample_rate=cc.sample_rate, channels=cc.layout.nb_channels, layout=cc.layout.name)
            streams.append(info)
        video = [s for s in streams if s["type"] == "video"]
        audio = [s for s in streams if s["type"] == "audio"]
        if not video and not audio:
            raise AulveError(
                "E_MEDIA_NO_STREAMS", "The file has no video or audio stream", "Import a video or audio file."
            )
        return {
            "format": c.format.name,
            "duration": _rat(Fraction(c.duration, av.time_base)) if c.duration else None,
            "size": Path(path).stat().st_size,
            "streams": streams,
            "video": video[0]["index"] if video else None,
            "audio": audio[0]["index"] if audio else None,
        }


def _cfr_fit(pts: list[int], tb: Fraction, fps: Fraction | None) -> bool:
    """True if every pts is within one tick of pts[0] + i / fps (containers round timestamps)."""
    if fps is None or fps <= 0 or len(pts) < 2:
        return False
    step = 1 / (fps * tb)  # ticks per frame
    if step < 2:  # a one-tick tolerance would be half a frame or more
        return False
    return all(abs(p - pts[0] - i * step) <= 1 for i, p in enumerate(pts))


def index_mapper(tl: dict[str, Any]) -> tuple[Callable[[int], int | None], Callable[[int], int]]:
    """index_of(pts) and pts_of(index) on a frame timeline (the dict ``frame_timeline`` returns)."""
    spec = tl["timeline"]
    if spec["kind"] == "pts":
        pts_list = [int(p) for p in spec["pts"]]
        lookup = {p: i for i, p in enumerate(pts_list)}
        return lookup.get, pts_list.__getitem__
    origin = int(tl["origin"]["pts"])
    tb = Fraction(*tl["origin"]["timebase"])
    fps = Fraction(*spec["fps"])
    count = int(spec["frameCount"])

    def index_of(p: int) -> int | None:
        i = round((p - origin) * tb * fps)
        return i if 0 <= i < count else None

    return index_of, (lambda i: origin + round(Fraction(i) / fps / tb))


def frame_timeline(path: str | os.PathLike[str]) -> dict[str, Any]:
    """Presentation timestamps of every video frame, in display order.

    Reads packets only (no decoding) unless the container lacks timestamps.
    Returns a TimelineSpec (cfr when the frames are evenly spaced, else pts),
    plus the origin: the first frame's pts, which is media time 0.
    """
    with _open(path) as c:
        if not c.streams.video:
            raise AulveError("E_MEDIA_NO_VIDEO", "The file has no video stream", "Frame timelines need a video stream.")
        vs = c.streams.video[0]
        tb = vs.time_base
        pts: list[int] = []
        last_duration = 0
        max_pts: int | None = None
        missing = False
        for packet in c.demux(vs):
            if packet.size == 0 or packet.is_discard:
                continue
            if packet.pts is None:
                missing = True
                break
            pts.append(packet.pts)
            if max_pts is None or packet.pts > max_pts:
                max_pts = packet.pts
                last_duration = packet.duration or 0
        method = "packets"
        if missing or len(set(pts)) != len(pts):
            c.seek(0)
            pts = [f.pts for f in c.decode(vs) if f.pts is not None]
            last_duration = 0
            method = "decode"
        if not pts:
            raise AulveError(
                "E_MEDIA_NO_FRAMES", "No video frames with timestamps were found", "The file may be damaged."
            )
        pts.sort()
        nominal = vs.guessed_rate or vs.average_rate
        frame_count = len(pts)

        timeline: dict[str, Any]
        if _cfr_fit(pts, tb, nominal):
            timeline = {"kind": "cfr", "fps": _rat(nominal), "frameCount": frame_count}
            vfr = False
        else:
            timeline = {"kind": "pts", "timebase": _rat(tb), "pts": pts}
            if last_duration > 0:
                timeline["end"] = pts[-1] + last_duration
            vfr = True
        return {
            "timeline": timeline,
            "origin": {"pts": pts[0], "timebase": _rat(tb)},
            "stream": vs.index,
            "frameCount": frame_count,
            "vfr": vfr,
            "nominalFps": _rat(nominal),
            "method": method,
        }


def _write_json(path: Path, data: Any) -> None:
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    os.replace(tmp, path)


_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


@contextmanager
def _folder_lock(folder: Path) -> Iterator[None]:
    """One writer per cache folder at a time: analyses of the same media run in parallel (scan and
    audio both need the probe), and on Windows a file cannot be replaced while another thread has it open."""
    key = os.path.normcase(os.path.abspath(folder))
    with _locks_guard:
        lock = _locks.setdefault(key, threading.Lock())
    with lock:
        yield


def _read_cached(path: Path, schema: str, fp: str) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if (
        data.get("schema") == schema
        and data.get("fingerprint") == fp
        and data.get("analysisVersion") == ANALYSIS_VERSION
    ):
        return data
    return None


def analyze_basic(path: str | os.PathLike[str], out_dir: str | os.PathLike[str]) -> dict[str, Any]:
    """Probe + frame timeline, cached in ``out_dir/<fingerprint>/``. Returns a summary and file paths."""
    fp = fingerprint(path)
    folder = Path(out_dir) / fp
    with _folder_lock(folder):
        return _analyze_basic(path, fp, folder)


def _analyze_basic(path: str | os.PathLike[str], fp: str, folder: Path) -> dict[str, Any]:
    probe_file = folder / "probe.json"
    timeline_file = folder / "timeline.json"

    probe_data = _read_cached(probe_file, PROBE_SCHEMA, fp)
    cached = probe_data is not None
    if probe_data is None:
        probe_data = {
            "schema": PROBE_SCHEMA,
            "fingerprint": fp,
            "analysisVersion": ANALYSIS_VERSION,
            "engine": __version__,
            **probe(path),
        }
        folder.mkdir(parents=True, exist_ok=True)
        _write_json(probe_file, probe_data)

    timeline_data: dict[str, Any] | None = None
    if probe_data["video"] is not None:
        timeline_data = _read_cached(timeline_file, TIMELINE_SCHEMA, fp)
        if timeline_data is None:
            cached = False
            timeline_data = {
                "schema": TIMELINE_SCHEMA,
                "fingerprint": fp,
                "analysisVersion": ANALYSIS_VERSION,
                "engine": __version__,
                **frame_timeline(path),
            }
            folder.mkdir(parents=True, exist_ok=True)
            _write_json(timeline_file, timeline_data)

    video = next((s for s in probe_data["streams"] if s["index"] == probe_data["video"]), None)
    summary: dict[str, Any] = {
        "fingerprint": fp,
        "cached": cached,
        "format": probe_data["format"],
        "duration": probe_data["duration"],
        "hasVideo": video is not None,
        "hasAudio": probe_data["audio"] is not None,
        "files": {"probe": str(probe_file), "timeline": str(timeline_file) if timeline_data else None},
    }
    if video is not None and timeline_data is not None:
        summary.update(
            width=video["width"],
            height=video["height"],
            codec=video["codec"],
            frameCount=timeline_data["frameCount"],
            nominalFps=timeline_data["nominalFps"],
            vfr=timeline_data["vfr"],
        )
    return summary


PEAKS_SCHEMA = "aulve.peaks/1"
#: Peak pairs per second of audio (10 ms buckets).
PEAKS_PER_SECOND = 100


def has_audio(path: str | os.PathLike[str]) -> bool:
    """Whether the file has an audio stream (reads the container header only)."""
    with _open(path) as c:
        return bool(c.streams.audio)


def audio_peaks(path: str | os.PathLike[str], per_second: int = PEAKS_PER_SECOND) -> tuple[dict[str, Any], bytes]:
    """Min/max of the first audio stream (mixed to mono) per bucket, as interleaved int8 pairs.

    One hour of audio is about 720 KB. The header's ``start`` is the time of the
    first audio sample on the container clock, so callers can line peaks up with
    video frames (whose time 0 is the first video frame).
    """
    with _open(path) as c:
        if not c.streams.audio:
            raise AulveError("E_MEDIA_NO_AUDIO", "The file has no audio stream", "Waveforms need an audio stream.")
        stream = c.streams.audio[0]
        rate = stream.codec_context.sample_rate
        if not rate:
            raise AulveError("E_MEDIA_UNREADABLE", "The audio stream has no sample rate", "The file may be damaged.")
        bucket = max(1, round(rate / per_second))
        resampler = av.AudioResampler(format="flt", layout="mono", rate=rate)
        out = bytearray()
        carry = np.zeros(0, np.float32)
        start: Fraction | None = None
        samples = 0

        def emit(block: np.ndarray) -> None:
            usable = len(block) - len(block) % bucket
            if usable == 0:
                return
            view = block[:usable].reshape(-1, bucket)
            pairs = np.empty((view.shape[0], 2), np.int8)
            pairs[:, 0] = np.clip(np.round(view.min(axis=1) * 127), -127, 127)
            pairs[:, 1] = np.clip(np.round(view.max(axis=1) * 127), -127, 127)
            out.extend(pairs.tobytes())

        def consume(frames: list[av.AudioFrame]) -> None:
            nonlocal carry, samples
            for rf in frames:
                data = rf.to_ndarray().reshape(-1).astype(np.float32, copy=False)
                samples += len(data)
                block = np.concatenate([carry, data]) if len(carry) else data
                usable = len(block) - len(block) % bucket
                emit(block[:usable])
                carry = block[usable:].copy()

        for frame in c.decode(stream):
            if start is None and frame.pts is not None and frame.time_base is not None:
                start = frame.pts * frame.time_base
            consume(resampler.resample(frame))
        consume(resampler.resample(None))
        if len(carry):
            emit(np.pad(carry, (0, bucket - len(carry))))

        header = {
            "schema": PEAKS_SCHEMA,
            "format": "int8-minmax",
            "sampleRate": rate,
            "samplesPerPeak": bucket,
            "count": len(out) // 2,
            "samples": samples,
            "start": _rat(start if start is not None else Fraction(0)),
            "stream": stream.index,
        }
        return header, bytes(out)


def analyze_peaks(path: str | os.PathLike[str], out_dir: str | os.PathLike[str]) -> dict[str, Any]:
    """Waveform peaks cached in ``out_dir/<fingerprint>/peaks.json`` + ``peaks.bin``."""
    fp = fingerprint(path)
    folder = Path(out_dir) / fp
    with _folder_lock(folder):
        return _analyze_peaks(path, fp, folder)


def _analyze_peaks(path: str | os.PathLike[str], fp: str, folder: Path) -> dict[str, Any]:
    header_file = folder / "peaks.json"
    data_file = folder / "peaks.bin"
    cached = _read_cached(header_file, PEAKS_SCHEMA, fp)
    if cached is not None and data_file.is_file() and data_file.stat().st_size == cached["count"] * 2:
        return {**cached, "cached": True, "files": {"header": str(header_file), "data": str(data_file)}}
    header, data = audio_peaks(path)
    header = {
        **header,
        "fingerprint": fp,
        "analysisVersion": ANALYSIS_VERSION,
        "engine": __version__,
        "file": data_file.name,
    }
    folder.mkdir(parents=True, exist_ok=True)
    tmp = data_file.with_name(f"{data_file.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, data_file)
    _write_json(header_file, header)
    return {**header, "cached": False, "files": {"header": str(header_file), "data": str(data_file)}}
