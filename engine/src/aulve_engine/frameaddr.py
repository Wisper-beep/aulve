"""Frame address parser, resolver and formatter.

Python twin of ``packages/core/src/frame-address``. Grammar and semantics:
docs/01-DESIGN.md section 6.1. Both implementations must pass
spec/frame-address/cases.json.
"""

from __future__ import annotations

import re
from bisect import bisect_left
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from fractions import Fraction
from math import ceil, floor
from typing import Any, Literal

from .errors import AulveError

EXAMPLES = "Examples: 08s10f, #250, 8.33s, 500ms, -1f, @cut3+2f, 2s..<4s:2f, m1@08s10f"
MAX_DIGITS = 15

# ---------------------------------------------------------------------------
# Timelines


def _bad_timeline(message: str) -> AulveError:
    return AulveError("E_BAD_TIMELINE", message, "Check the probe output for this media.")


def _positive_int(value: Any, what: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
        raise _bad_timeline(f"{what} must be a positive integer, got {value!r}")
    return value


class Timeline:
    """Frame times in exact seconds from frame 0."""

    count: int
    frame_digits: int
    end: Fraction

    def time_of(self, i: int) -> Fraction:
        raise NotImplementedError

    def first_at_or_after(self, t: Fraction) -> int:
        """Index of the first frame whose time is >= t, or ``count`` if none."""
        raise NotImplementedError

    def nearest(self, t: Fraction) -> int:
        """Frame closest to t; ties pick the earlier frame. Caller ensures 0 <= t < end."""
        raise NotImplementedError


class CfrTimeline(Timeline):
    def __init__(self, fps: Sequence[int], frame_count: int) -> None:
        if len(fps) != 2:
            raise _bad_timeline("fps must be [numerator, denominator]")
        self.fps = Fraction(_positive_int(fps[0], "fps numerator"), _positive_int(fps[1], "fps denominator"))
        self.count = _positive_int(frame_count, "frameCount")
        self.frame_digits = 3 if self.fps >= 100 else 2
        self.end = Fraction(self.count) / self.fps

    def time_of(self, i: int) -> Fraction:
        return Fraction(i) / self.fps

    def first_at_or_after(self, t: Fraction) -> int:
        return min(max(ceil(t * self.fps), 0), self.count)

    def nearest(self, t: Fraction) -> int:
        x = t * self.fps
        q = floor(x)
        i = q + 1 if x - q > Fraction(1, 2) else q
        return min(max(i, 0), self.count - 1)


class PtsTimeline(Timeline):
    frame_digits = 2

    def __init__(self, timebase: Sequence[int], pts: Sequence[int], end: int | None = None) -> None:
        if len(timebase) != 2:
            raise _bad_timeline("timebase must be [numerator, denominator]")
        tb = Fraction(
            _positive_int(timebase[0], "timebase numerator"), _positive_int(timebase[1], "timebase denominator")
        )
        if len(pts) == 0:
            raise _bad_timeline("pts list is empty")
        for i, p in enumerate(pts):
            if not isinstance(p, int) or isinstance(p, bool):
                raise _bad_timeline(f"pts[{i}] is not an integer")
            if i > 0 and p <= pts[i - 1]:
                raise _bad_timeline(f"pts must be strictly increasing (index {i})")
        first = pts[0]
        self.times = [(p - first) * tb for p in pts]
        self.count = len(pts)
        last = pts[-1]
        if end is not None:
            if not isinstance(end, int) or end <= last:
                raise _bad_timeline("end must be an integer after the last pts")
            end_pts = end
        elif len(pts) >= 2:
            end_pts = last + (last - pts[-2])
        else:
            end_pts = last + 1
        self.end = (end_pts - first) * tb

    def time_of(self, i: int) -> Fraction:
        return self.times[i]

    def first_at_or_after(self, t: Fraction) -> int:
        return bisect_left(self.times, t)

    def nearest(self, t: Fraction) -> int:
        j = self.first_at_or_after(t)
        if j <= 0:
            return 0
        if j >= self.count:
            return self.count - 1
        return j if self.times[j] - t < t - self.times[j - 1] else j - 1


def create_timeline(spec: Mapping[str, Any]) -> Timeline:
    kind = spec.get("kind")
    if kind == "cfr":
        return CfrTimeline(spec["fps"], spec["frameCount"])
    if kind == "pts":
        return PtsTimeline(spec["timebase"], spec["pts"], spec.get("end"))
    raise _bad_timeline(f"unknown timeline kind {kind!r}")


# ---------------------------------------------------------------------------
# AST


@dataclass(frozen=True)
class Frames:
    value: int


@dataclass(frozen=True)
class Seconds:
    value: Fraction


Span = Frames | Seconds


@dataclass(frozen=True)
class IndexPoint:
    index: int


@dataclass(frozen=True)
class ClockPoint:
    seconds: int
    frames: int


@dataclass(frozen=True)
class TimePoint:
    seconds: Fraction


@dataclass(frozen=True)
class FromEndPoint:
    n: int


@dataclass(frozen=True)
class MarkerPoint:
    name: str
    offset: Span | None = None


Point = IndexPoint | ClockPoint | TimePoint | FromEndPoint | MarkerPoint


@dataclass(frozen=True)
class PointAddress:
    point: Point
    media: str | None = None


@dataclass(frozen=True)
class RangeAddress:
    start: Point
    end: Point
    end_exclusive: bool
    step: Span | None = None
    media: str | None = None


Address = PointAddress | RangeAddress

# ---------------------------------------------------------------------------
# Parsing

# re.ASCII: \d must match only 0-9, as in the TypeScript parser.
_DURATION_RE = re.compile(r"(\d+(?:\.\d{1,6})?)(ms|s)", re.ASCII)
_CLOCK_RE = re.compile(r"(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+)s)?(?:(\d+)f)?", re.ASCII)
_MEDIA_RE = re.compile(r"([A-Za-z][A-Za-z0-9_-]*)@(.*)", re.ASCII | re.DOTALL)
_MARKER_RE = re.compile(r"@([A-Za-z_][A-Za-z0-9_]*)(?:([+-])(.+))?", re.ASCII | re.DOTALL)
_INDEX_RE = re.compile(r"#(\d+)", re.ASCII)
_FROM_END_RE = re.compile(r"-(\d+)f", re.ASCII)
_FRAMES_RE = re.compile(r"(\d+)f", re.ASCII)


def _syntax_error(text: str, detail: str) -> AulveError:
    return AulveError("E_SYNTAX", f'Invalid frame address "{text}": {detail}', EXAMPLES)


def _to_int(digits: str, text: str) -> int:
    if len(digits) > MAX_DIGITS:
        raise _syntax_error(text, "number is too large")
    return int(digits)


def _parse_duration(part: str, text: str) -> Fraction | None:
    m = _DURATION_RE.fullmatch(part)
    if not m:
        return None
    value = Fraction(m.group(1))
    return value / 1000 if m.group(2) == "ms" else value


def _parse_span(part: str, text: str) -> Span:
    m = _FRAMES_RE.fullmatch(part)
    if m:
        return Frames(_to_int(m.group(1), text))
    seconds = _parse_duration(part, text)
    if seconds is not None:
        return Seconds(seconds)
    raise _syntax_error(text, f'"{part}" is not a frame count (2f) or a duration (0.5s, 500ms)')


def _parse_point(part: str, text: str) -> Point:
    if part == "":
        raise _syntax_error(text, "missing address")

    if part.startswith("#"):
        m = _INDEX_RE.fullmatch(part)
        if not m:
            raise _syntax_error(text, '"#" must be followed by a frame number, e.g. #250')
        return IndexPoint(_to_int(m.group(1), text))

    if part.startswith("-"):
        m = _FROM_END_RE.fullmatch(part)
        if not m:
            raise _syntax_error(text, 'a leading "-" counts frames from the end, e.g. -1f')
        n = _to_int(m.group(1), text)
        if n == 0:
            raise _syntax_error(text, "-0f does not exist; -1f is the last frame")
        return FromEndPoint(n)

    if part.startswith("@"):
        m = _MARKER_RE.fullmatch(part)
        if not m:
            raise _syntax_error(text, "a marker is written @name or @name+2f / @name-0.5s")
        name = m.group(1)
        if m.group(2) is None:
            return MarkerPoint(name)
        span = _parse_span(m.group(3), text)
        if m.group(2) == "-":
            span = Frames(-span.value) if isinstance(span, Frames) else Seconds(-span.value)
        return MarkerPoint(name, span)

    m = _CLOCK_RE.fullmatch(part)
    if m and any(g is not None for g in m.groups()):
        h, mi, s, f = (0 if g is None else _to_int(g, text) for g in m.groups())
        return ClockPoint(h * 3600 + mi * 60 + s, f)

    seconds = _parse_duration(part, text)
    if seconds is not None:
        return TimePoint(seconds)

    raise _syntax_error(text, f'"{part}" is not a recognized address')


def parse_address(text: str) -> Address:
    body = text.strip()
    media: str | None = None
    m = _MEDIA_RE.fullmatch(body)
    if m:
        media, body = m.group(1), m.group(2)

    sep = body.find("..")
    if sep < 0:
        if ":" in body:
            raise _syntax_error(text, 'a step (":2f") is only allowed on a range')
        return PointAddress(_parse_point(body, text), media)

    start_text = body[:sep]
    rest = body[sep + 2 :]
    end_exclusive = rest.startswith("<")
    if end_exclusive:
        rest = rest[1:]
    step: Span | None = None
    colon = rest.find(":")
    if colon >= 0:
        step = _parse_span(rest[colon + 1 :], text)
        rest = rest[:colon]
    if ":" in start_text:
        raise _syntax_error(text, "the step goes after the end of the range: A..B:2f")
    return RangeAddress(_parse_point(start_text, text), _parse_point(rest, text), end_exclusive, step, media)


# ---------------------------------------------------------------------------
# Resolution


@dataclass
class MediaContext:
    timeline: Timeline
    markers: Mapping[str, int] | None = None


@dataclass
class Resolved:
    kind: Literal["point", "range"]
    start: int
    end: int
    timeline: Timeline
    media_id: str | None = None
    frames: list[int] | None = field(default=None)

    def canonical(self) -> str:
        return format_resolved(self)

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"kind": self.kind, "start": self.start, "end": self.end, "canonical": self.canonical()}
        if self.media_id is not None:
            out["mediaId"] = self.media_id
        if self.frames is not None:
            out["frames"] = self.frames
        return out


def _out_of_range(timeline: Timeline, what: str) -> AulveError:
    last = timeline.count - 1
    return AulveError(
        "E_OUT_OF_RANGE",
        f"{what} is outside the media",
        f"Valid frames are #0..#{last}; the last frame is #{last} ({format_frame(timeline, last)}).",
    )


def _check_index(timeline: Timeline, index: int, what: str) -> int:
    if index < 0 or index >= timeline.count:
        raise _out_of_range(timeline, what)
    return index


def _frame_at_time(timeline: Timeline, t: Fraction, what: str) -> int:
    if t < 0 or t >= timeline.end:
        raise _out_of_range(timeline, what)
    return timeline.nearest(t)


def _resolve_point(media: MediaContext, point: Point, label: str) -> int:
    tl = media.timeline
    if isinstance(point, IndexPoint):
        return _check_index(tl, point.index, f"Frame #{point.index}")
    if isinstance(point, ClockPoint):
        return _check_index(tl, tl.first_at_or_after(Fraction(point.seconds)) + point.frames, f'"{label}"')
    if isinstance(point, TimePoint):
        return _frame_at_time(tl, point.seconds, f'"{label}"')
    if isinstance(point, FromEndPoint):
        return _check_index(tl, tl.count - point.n, f'"{label}"')
    known = media.markers or {}
    if point.name not in known:
        names = list(known)
        hint = (
            "Known markers: " + ", ".join("@" + n for n in names[:20]) + (", ..." if len(names) > 20 else "")
            if names
            else "No markers are defined for this media yet; run a scan or add a marker first."
        )
        raise AulveError("E_UNKNOWN_MARKER", f'Unknown marker "@{point.name}"', hint)
    base = _check_index(tl, known[point.name], f'Marker "@{point.name}"')
    if point.offset is None:
        return base
    if isinstance(point.offset, Frames):
        return _check_index(tl, base + point.offset.value, f'"{label}"')
    return _frame_at_time(tl, tl.time_of(base) + point.offset.value, f'"{label}"')


def _pick_media(
    address: Address, media: MediaContext | None, media_by_id: Mapping[str, MediaContext] | None
) -> tuple[str | None, MediaContext]:
    if address.media is not None:
        table = media_by_id or {}
        if address.media not in table:
            hint = f"Known media: {', '.join(table)}" if table else "This project has no media with ids yet."
            raise AulveError("E_UNKNOWN_MEDIA", f'Unknown media "{address.media}"', hint)
        return address.media, table[address.media]
    if media is None:
        raise AulveError(
            "E_UNKNOWN_MEDIA",
            "The address does not name a media and there is no default media",
            "Prefix the address with a media id, e.g. m1@08s10f.",
        )
    return None, media


def _sample(timeline: Timeline, start: int, end: int, step: Span) -> list[int]:
    bad = AulveError("E_BAD_STEP", "The step must be greater than zero", "Use e.g. :2f or :0.5s.")
    if isinstance(step, Frames):
        if step.value <= 0:
            raise bad
        return list(range(start, end + 1, step.value))
    if step.value <= 0:
        raise bad
    t0, t_end = timeline.time_of(start), timeline.time_of(end)
    frames: list[int] = []
    k = 0
    while True:
        t = t0 + step.value * k
        if t > t_end:
            break
        i = min(max(timeline.nearest(t), start), end)
        if not frames or frames[-1] != i:
            frames.append(i)
        k += 1
    return frames


def resolve_address(
    address: str | Address,
    media: MediaContext | None = None,
    media_by_id: Mapping[str, MediaContext] | None = None,
) -> Resolved:
    ast = parse_address(address) if isinstance(address, str) else address
    label = address.strip() if isinstance(address, str) else repr(address)
    media_id, ctx = _pick_media(ast, media, media_by_id)
    tl = ctx.timeline

    if isinstance(ast, PointAddress):
        i = _resolve_point(ctx, ast.point, label)
        return Resolved("point", i, i, tl, media_id)

    start = _resolve_point(ctx, ast.start, label)
    end = _resolve_point(ctx, ast.end, label)
    if ast.end_exclusive:
        end -= 1
    if end < start:
        raise AulveError(
            "E_RANGE_ORDER",
            f'Range "{label}" is empty or ends before it starts',
            "Write the earlier frame first. A..B includes B; A..<B stops just before B.",
        )
    frames = _sample(tl, start, end, ast.step) if ast.step is not None else None
    return Resolved("range", start, end, tl, media_id, frames)


# ---------------------------------------------------------------------------
# Formatting


def format_frame(timeline: Timeline, i: int) -> str:
    """Canonical ``[hh h][mm m]ss s ff f`` address of frame i."""
    if i < 0 or i >= timeline.count:
        raise _out_of_range(timeline, f"Frame #{i}")
    second = floor(timeline.time_of(i))
    f = i - timeline.first_at_or_after(Fraction(second))
    h, rem = divmod(second, 3600)
    m, s = divmod(rem, 60)
    frames = f"{s:02d}s{f:0{timeline.frame_digits}d}f"
    if h > 0:
        return f"{h:02d}h{m:02d}m{frames}"
    if m > 0:
        return f"{m:02d}m{frames}"
    return frames


def format_resolved(r: Resolved) -> str:
    prefix = "" if r.media_id is None else f"{r.media_id}@"
    start = format_frame(r.timeline, r.start)
    if r.kind == "point":
        return prefix + start
    return f"{prefix}{start}..{format_frame(r.timeline, r.end)}"


def canonicalize_address(
    address: str, media: MediaContext | None = None, media_by_id: Mapping[str, MediaContext] | None = None
) -> str:
    return format_resolved(resolve_address(address, media, media_by_id))
