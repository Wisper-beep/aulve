"""sync: how far each picture event is from its sound (docs/01-DESIGN.md section 7, sync report).

Reads the scan and audio results of the same media (``needs``; they run first when missing):

1. Picture events: hard cuts and the first frame of white flashes from scan, plus *jumps*: frames
   where the motion energy spikes and falls back within a quarter of a second (an element popping in,
   a slam, a jump cut that the cut detector does not count), found here on scan's motion curve.
2. For each event, the sound that goes with it: the nearest audio onset within ``windowMs`` among
   the loud ones (``attackDb`` within 6 dB of the loudest in the window), so a hi-hat next to the
   kick does not take its place. An event is *ambiguous* when another onset about as loud is about
   as near, and *unmatched* when nothing is in the window; both are listed but left out of the
   statistics.
3. Offsets are sound time minus picture time (positive: the sound comes later), in milliseconds and
   in frames of that moment (variable frame rate included). Events with the sound more than
   ``earlyMs`` early or ``lateMs`` late are flagged (defaults from EBU R37, which allows sound
   40 ms early and 60 ms late: sound before the picture is noticed sooner). When most offsets
   agree (spread at most half a frame), the median is reported as a systematic offset: the whole
   audio track is early or late, which a shift of the audio fixes.
4. When the audio has a steady beat, each event also gets its nearest beat (and whether it is the
   first beat of a bar), for cutting to music.

The method: picture onsets from the frame data, audio onsets from the file's own track, offsets in
frames, median and maximum.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np

from .. import media
from ..errors import AulveError
from ..frameaddr import Timeline, create_timeline, format_frame
from ..tasks import AnalysisKind, AnalysisOutput, TaskContext, register

DEFAULTS: dict[str, Any] = {
    "windowMs": 250.0,  # how far from a picture event its sound may be
    "earlyMs": 40.0,  # sound more than this before the picture is flagged
    "lateMs": 60.0,  # sound more than this after the picture is flagged
    "jumpRatio": 4.0,  # a jump's motion is at least this many times the motion just before it
    "jumpMin": 0.015,  # ... and at least this much above it (scan's motion units: 0-1 per 1/30 s)
}

#: Motion before a jump is measured over this long.
BASELINE_S = 0.5
#: A jump falls back to half its rise within this long (a step up that stays is a movement starting).
SPIKE_S = 0.25
#: Picture events closer than this are one event.
MERGE_S = 0.15
#: A loud onset is at most this much quieter than the loudest one in the window (attackDb).
LOUD_DB = 6.0
#: Another strong onset this much further than the chosen one (or nearer) makes the match ambiguous.
AMBIGUOUS_MS = 15.0
#: A systematic offset needs this many measured events, with a spread of at most half a frame.
SYSTEMATIC_MIN = 3


def _excluded(n: int, scan: dict[str, Any]) -> np.ndarray:
    """Frames where the motion curve says nothing about jumps: around cuts and flashes, in transitions."""
    mask = np.zeros(n, bool)
    for c in scan.get("cuts", []):
        mask[max(0, c["frame"] - 2) : c["frame"] + 3] = True
    for f in scan.get("flashes", []):
        mask[max(0, f["start"] - 1) : f["end"] + 5] = True  # the burst fades over a few frames
    for t in scan.get("transitions", []):
        mask[max(0, t["start"] - 1) : t["end"] + 2] = True
    return mask


def find_jumps(
    motion: np.ndarray, times: np.ndarray, excluded: np.ndarray, ratio: float, minimum: float
) -> list[tuple[int, float]]:
    """(first changed frame, rise) of each spike in the motion curve."""
    n = len(motion)
    found: list[tuple[int, float]] = []
    for p in range(1, n):
        if excluded[p]:
            continue
        t = times[p]
        before = (times >= t - BASELINE_S) & (times < t) & ~excluded
        if before.sum() < 3:
            continue
        base = float(np.median(motion[before]))
        rise = float(motion[p]) - base
        if rise < minimum or motion[p] < ratio * max(base, 1e-4):
            continue
        near = (times >= t - MERGE_S) & (times <= t + MERGE_S)
        if motion[p] < motion[near].max():
            continue  # not the peak
        after = (times > t) & (times <= t + SPIKE_S)
        if not after.any() or motion[after].min() > base + rise / 2:
            continue  # a step up that stays: a movement starting, not a jump
        first = p  # the first frame that shows the change: rises of 2 frames happen at 60 fps
        while first - 1 >= max(1, p - 2) and not excluded[first - 1] and motion[first - 1] - base >= rise / 2:
            first -= 1
        if found and times[first] - times[found[-1][0]] < MERGE_S:
            continue
        found.append((first, rise))
    return found


def match(
    t_ms: float, onset_ms: np.ndarray, level_db: np.ndarray, window_ms: float, frame_ms: float
) -> tuple[int | None, bool, list[int]]:
    """(index of the onset that goes with a picture event at `t_ms`, ambiguous, other close candidates)."""
    near = np.flatnonzero(np.abs(onset_ms - t_ms) <= window_ms)
    if not len(near):
        return None, False, []
    loud = near[level_db[near] >= level_db[near].max() - LOUD_DB]
    pick = int(loud[np.argmin(np.abs(onset_ms[loud] - t_ms))])
    d = abs(onset_ms[pick] - t_ms)
    margin = max(frame_ms / 2, AMBIGUOUS_MS)
    rivals = [
        int(k)
        for k in near
        if k != pick and level_db[k] >= level_db[pick] - LOUD_DB and abs(onset_ms[k] - t_ms) < d + margin
    ]
    return pick, bool(rivals), rivals


def _frame_ms(times: np.ndarray, i: int) -> float:
    if len(times) < 2:
        return 1000 / 30
    j = min(i, len(times) - 2)
    return float(times[j + 1] - times[j]) * 1000


def _median_abs(x: np.ndarray) -> float:
    return float(np.median(np.abs(x - np.median(x))))


def _load(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _run(ctx: TaskContext, path: Path, params: dict[str, Any]) -> AnalysisOutput:
    scan = _load(ctx.inputs["scan"])
    audio = _load(ctx.inputs["audio"])
    basic = media.analyze_basic(path, ctx.folder.parent)
    tl = json.loads(Path(basic["files"]["timeline"]).read_text(encoding="utf-8"))
    timeline: Timeline = create_timeline(tl["timeline"])
    n = timeline.count
    times = np.array([float(timeline.time_of(i)) for i in range(n)], np.float64)
    ctx.progress(0.2, "finding picture events")

    motion = np.asarray(scan["motion"]["values"], np.float64)
    jumps = find_jumps(motion, times, _excluded(n, scan), float(params["jumpRatio"]), float(params["jumpMin"]))
    events: list[dict[str, Any]] = (
        [{"kind": "cut", "frame": c["frame"], "name": f"cut{k}"} for k, c in enumerate(scan["cuts"], 1)]
        + [{"kind": "flash", "frame": f["start"], "name": f"flash{k}"} for k, f in enumerate(scan["flashes"], 1)]
        + [{"kind": "jump", "frame": f, "name": f"jump{k}", "rise": round(r, 5)} for k, (f, r) in enumerate(jumps, 1)]
    )
    events.sort(key=lambda e: (e["frame"], e["kind"]))
    ctx.progress(0.5, "matching sounds")

    onsets = audio.get("onsets", [])
    onset_ms = np.array([o["ms"] for o in onsets], np.float64)
    level_db = np.array([o.get("attackDb", -90.0) for o in onsets], np.float64)
    beats = audio.get("beats", [])
    beat_ms = np.array([b["ms"] for b in beats], np.float64)
    bar_beats = {b["beat"]: b["index"] for b in audio.get("bars", [])}
    window, early, late = float(params["windowMs"]), float(params["earlyMs"]), float(params["lateMs"])

    def in_time(off: float) -> bool:
        return -early <= off <= late

    def address(ms: float) -> dict[str, Any]:
        out: dict[str, Any] = {"ms": round(ms, 2)}
        i = int(np.searchsorted(times * 1000, ms + 0.25, side="right")) - 1
        if 0 <= i < n:
            out.update(frame=i, at=format_frame(timeline, i))
        return out

    for k, e in enumerate(events, 1):
        f = e["frame"]
        t_ms = float(times[f] * 1000)
        fm = _frame_ms(times, f)
        e.update(index=k, ms=round(t_ms, 3), at=format_frame(timeline, f), frameMs=round(fm, 3))
        pick, ambiguous, rivals = match(t_ms, onset_ms, level_db, window, fm) if len(onsets) else (None, False, [])
        if pick is None:
            e.update(sound=None, ambiguous=False, flagged=False)
        else:
            off = float(onset_ms[pick] - t_ms)
            e["sound"] = {
                **address(float(onset_ms[pick])),
                "onset": pick + 1,
                "attackDb": round(float(level_db[pick]), 1),
                "offsetMs": round(off, 2),
                "offsetFrames": round(off / fm, 2),
            }
            e["ambiguous"] = ambiguous
            e["flagged"] = not ambiguous and not in_time(off)
            if rivals:
                e["alternatives"] = [
                    {
                        "ms": round(float(onset_ms[r]), 2),
                        "offsetMs": round(float(onset_ms[r] - t_ms), 2),
                        "attackDb": round(float(level_db[r]), 1),
                    }
                    for r in rivals
                ]
        if len(beat_ms):
            b = int(np.argmin(np.abs(beat_ms - t_ms)))
            off = float(beat_ms[b] - t_ms)
            e["beat"] = {
                "index": beats[b]["index"],
                "ms": round(float(beat_ms[b]), 2),
                "offsetMs": round(off, 2),
                "offsetFrames": round(off / fm, 2),
                "onBeat": in_time(off),
                **({"bar": bar_beats[beats[b]["index"]]} if beats[b]["index"] in bar_beats else {}),
            }

    measured = [e for e in events if e["sound"] is not None and not e["ambiguous"]]
    offs = np.array([e["sound"]["offsetMs"] for e in measured], np.float64)
    offs_f = np.array([e["sound"]["offsetFrames"] for e in measured], np.float64)
    summary: dict[str, Any] = {
        "events": len(events),
        "cuts": sum(e["kind"] == "cut" for e in events),
        "flashes": sum(e["kind"] == "flash" for e in events),
        "jumps": len(jumps),
        "measured": len(measured),
        "ambiguous": sum(e["ambiguous"] for e in events),
        "unmatched": sum(e["sound"] is None for e in events),
        "flagged": sum(e["flagged"] for e in events),
        "medianOffsetMs": None,
        "medianOffsetFrames": None,
        "medianAbsOffsetFrames": None,
        "maxAbsOffsetFrames": None,
        "worst": None,
        "systematicOffsetMs": None,
    }
    if len(measured):
        worst = measured[int(np.argmax(np.abs(offs)))]
        summary.update(
            medianOffsetMs=round(float(np.median(offs)), 2),
            medianOffsetFrames=round(float(np.median(offs_f)), 2),
            medianAbsOffsetFrames=round(float(np.median(np.abs(offs_f))), 2),
            maxAbsOffsetFrames=round(float(np.abs(offs_f).max()), 2),
            worst=worst["at"],
        )
        frame_ms = float(np.median([e["frameMs"] for e in measured]))
        if (
            len(measured) >= SYSTEMATIC_MIN
            and abs(float(np.median(offs))) >= frame_ms / 2
            and _median_abs(offs) <= frame_ms / 2
        ):
            summary["systematicOffsetMs"] = round(float(np.median(offs)), 2)
    if len(beat_ms):
        on_beat = [e for e in events if e["kind"] == "cut"]
        summary["cutsOnBeat"] = sum(e["beat"]["onBeat"] for e in on_beat)
    else:
        summary["cutsOnBeat"] = None

    markers = {e["name"]: e["frame"] for e in events if e["kind"] == "jump"}
    detail = {
        "frames": n,
        "about": {
            "offset": "sound time minus picture time: positive means the sound comes later than the picture",
            "events": "cuts and flashes from scan, jumps (motion spikes) found here; ambiguous and unmatched "
            "events are left out of the statistics",
            "sound": "the nearest loud audio onset within windowMs (loud: attackDb within 6 dB of the loudest there)",
            "beat": "the nearest beat of the audio analysis, when it found a steady beat",
        },
        "tempo": {"bpm": (audio.get("tempo") or {}).get("bpm")},
        "events": events,
        "markers": markers,
    }
    ctx.progress(1.0, None)
    return AnalysisOutput(summary=summary, detail=detail)


def _validate(params: dict[str, Any]) -> None:
    for key in DEFAULTS:
        value = params[key]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
            raise AulveError("E_TASK_BAD_PARAMS", f"sync {key} must be a number above 0")
    if params["windowMs"] > 1000:
        raise AulveError("E_TASK_BAD_PARAMS", "sync windowMs must be at most 1000")
    if params["jumpRatio"] < 1:
        raise AulveError("E_TASK_BAD_PARAMS", "sync jumpRatio must be at least 1")


KIND = register(
    AnalysisKind(
        name="sync",
        schema="aulve.sync/1",
        version=1,
        defaults=DEFAULTS,
        run=_run,
        validate=_validate,
        title="Sync report",
        needs=("scan", "audio"),
    )
)
