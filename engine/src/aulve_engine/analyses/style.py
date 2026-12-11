"""style: the edit style of a piece, from its shots and, when asked, its music (docs/01-DESIGN.md
section 7, edit style).

The numbers an agent needs to borrow how a reference is cut, read from the scan result (and the
audio result when ``music`` is on; both run first when missing):

1. Shots and their lengths. Shot boundaries are the hard cuts and the middle of each dissolve or
   fade, so the lengths add up to the whole duration and the average shot length is duration over
   shots (the usual film-studies measure, as in Cinemetrics). The first and the last shot may be
   cut short when the media is an excerpt; they are marked.
2. The distribution: median (less pulled by a few long shots than the average), percentiles,
   buckets (under 0.5 s ... 8 s and more) and the coefficient of variation (low: an even,
   metronomic cut; high: quick runs between long holds).
3. Pace over time: cut rate per quarter, whether the cutting gets faster or slower (second half
   against the first), and the fastest and slowest runs of a few shots, with their frame addresses.
4. Transitions: hard cuts, dissolves and fades through black, with their typical lengths; white
   flashes are counted as accents, not boundaries.
5. With music (a steady beat found by the audio analysis): how many cuts land on a beat or on the
   first beat of a bar, beside the share that random cuts would get (so a high share means
   something only when it is well above chance), and shot lengths in beats.

Everything here is measured from the analyses; nothing is fitted or guessed. When the audio has no
steady beat, the music part says so with the audio analysis's reason; media without an audio stream
get the rest without it.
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
    "music": True,  # read the audio analysis's beats (media without an audio stream go without)
    "beatToleranceMs": 50.0,  # a cut this close to a beat is on the beat
}

#: Shot-length buckets in seconds (lower bounds); the last one is open.
BUCKETS_S = (0.0, 0.5, 1.0, 2.0, 4.0, 8.0)
#: Shots in a run for the fastest and slowest stretch.
RUN = 5
#: Fewer shots than this: no pace trend.
TREND_MIN_SHOTS = 6
#: Cut rate of the second half over the first: above FASTER is faster, below SLOWER is slower.
FASTER, SLOWER = 1.33, 0.75


def _load(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _r(x: float, digits: int = 3) -> float:
    return round(float(x), digits)


def shot_spans(
    shots: list[dict[str, Any]], transitions: list[dict[str, Any]], times: np.ndarray, duration_s: float
) -> list[dict[str, Any]]:
    """Each shot from its start boundary to the next, in seconds. A boundary is the shot's first frame
    after a hard cut, the middle of the dissolve or fade before it otherwise; the first shot starts at
    0 and the last ends at the end of the media."""
    out: list[dict[str, Any]] = []
    for k, s in enumerate(shots):
        if k == 0:
            start, into = 0.0, "start"
        else:
            prev = shots[k - 1]
            if s["start"] == prev["end"] + 1:
                start, into = float(times[s["start"]]), "cut"
            else:
                gap_start, gap_end = prev["end"] + 1, s["start"] - 1
                start = (float(times[gap_start]) + float(times[s["start"]])) / 2
                into = next(
                    (t["kind"] for t in transitions if t["start"] <= gap_end and t["end"] >= gap_start), "transition"
                )
                into = "dissolve" if into == "dissolve" else "fade"
        out.append({"shot": s, "startS": start, "in": into})
    for k, item in enumerate(out):
        end = out[k + 1]["startS"] if k + 1 < len(out) else duration_s
        item["lengthS"] = max(0.0, end - item["startS"])
    return out


def _runs(lengths: np.ndarray, size: int) -> tuple[int, int] | None:
    """Start index of the run of ``size`` shots with the shortest and the longest mean length."""
    if len(lengths) < size or size < 2:
        return None
    means = np.convolve(lengths, np.ones(size) / size, mode="valid")
    return int(np.argmin(means)), int(np.argmax(means))


def _run(ctx: TaskContext, path: Path, params: dict[str, Any]) -> AnalysisOutput:
    scan = _load(ctx.inputs["scan"])
    audio = _load(ctx.inputs["audio"]) if "audio" in ctx.inputs else None
    basic = media.analyze_basic(path, ctx.folder.parent)
    tl = json.loads(Path(basic["files"]["timeline"]).read_text(encoding="utf-8"))
    timeline: Timeline = create_timeline(tl["timeline"])
    n = timeline.count
    times = np.array([float(timeline.time_of(i)) for i in range(n)], np.float64)
    duration_s = float(scan.get("durationMs") or 0) / 1000 or (float(times[-1]) if n else 0.0)
    ctx.progress(0.3, "measuring shots")

    shots_in = scan.get("shots", [])
    transitions = scan.get("transitions", [])
    spans = shot_spans(shots_in, transitions, times, duration_s) if shots_in else []
    lengths = np.array([s["lengthS"] for s in spans], np.float64)
    frame_s = float(np.median(np.diff(times))) if n > 1 else 1 / 30

    def at(i: int) -> str:
        return format_frame(timeline, max(0, min(n - 1, i)))

    def frame_at(t_s: float) -> int:
        return max(0, min(n - 1, int(np.searchsorted(times, t_s + 1e-6, side="right")) - 1))

    shots: list[dict[str, Any]] = []
    for k, s in enumerate(spans, 1):
        first = frame_at(s["startS"])
        shots.append(
            {
                "index": k,
                "name": f"shot{k}",
                "start": s["shot"]["start"],
                "end": s["shot"]["end"],
                "at": at(s["shot"]["start"]),
                "startS": _r(s["startS"]),
                "lengthS": _r(s["lengthS"]),
                "lengthFrames": _r(s["lengthS"] / frame_s, 1),
                "in": s["in"],
                "motion": s["shot"].get("motion"),
                **({"edge": True} if k in (1, len(spans)) and len(spans) > 1 else {}),
                **({"boundary": at(first)} if s["in"] in ("dissolve", "fade") else {}),
            }
        )

    count = len(shots)
    summary: dict[str, Any] = {
        "durationS": _r(duration_s, 2),
        "shots": count,
        "averageShotS": _r(duration_s / count, 2) if count else None,
        "medianShotS": _r(float(np.median(lengths)), 2) if count else None,
        "cutsPerMinute": _r((count - 1) / duration_s * 60, 1) if count and duration_s > 0 else None,
        "variation": _r(float(lengths.std() / lengths.mean()), 2) if count > 1 and lengths.mean() > 0 else None,
        "pace": None,
        "hardCuts": len(scan.get("cuts", [])),
        "dissolves": sum(t["kind"] == "dissolve" for t in transitions),
        "fades": sum(t["kind"] != "dissolve" for t in transitions),
        "flashes": len(scan.get("flashes", [])),
        "bpm": None,
        "cutsOnBeat": None,
        "cutsOnBeatShare": None,
        "chanceShare": None,
    }

    distribution: dict[str, Any] | None = None
    if count:
        pct = {f"p{p}": _r(float(np.percentile(lengths, p)), 2) for p in (10, 25, 50, 75, 90)}
        buckets = []
        for i, low in enumerate(BUCKETS_S):
            high = BUCKETS_S[i + 1] if i + 1 < len(BUCKETS_S) else None
            inside = (lengths >= low) & ((lengths < high) if high is not None else True)
            buckets.append({"fromS": low, "toS": high, "shots": int(inside.sum())})
        distribution = {
            "minS": _r(lengths.min(), 2),
            "maxS": _r(lengths.max(), 2),
            **pct,
            "buckets": buckets,
            "inner": None,
        }
        if count > 2:
            inner = lengths[1:-1]
            distribution["inner"] = {
                "about": "the same without the first and last shot (an excerpt may cut them short)",
                "averageShotS": _r(float(inner.mean()), 2),
                "medianShotS": _r(float(np.median(inner)), 2),
            }
    ctx.progress(0.5, "pace")

    pace: dict[str, Any] = {"quarters": [], "trend": None, "fastest": None, "slowest": None}
    if count and duration_s > 0:
        starts = np.array([s["startS"] for s in spans[1:]], np.float64)  # boundaries (cuts and transitions)
        for q in range(4):
            lo, hi = duration_s * q / 4, duration_s * (q + 1) / 4
            inside = int(((starts >= lo) & (starts < hi)).sum())
            mid = [s["lengthS"] for s in spans if lo <= s["startS"] + s["lengthS"] / 2 < hi]
            pace["quarters"].append(
                {
                    "fromS": _r(lo, 2),
                    "toS": _r(hi, 2),
                    "boundaries": inside,
                    "perMinute": _r(inside / (hi - lo) * 60, 1),
                    "averageShotS": _r(float(np.mean(mid)), 2) if mid else None,
                }
            )
        if count >= TREND_MIN_SHOTS:
            half = duration_s / 2
            first, second = int((starts < half).sum()), int((starts >= half).sum())
            ratio = (second + 0.5) / (first + 0.5)
            trend = "faster" if ratio >= FASTER else "slower" if ratio <= SLOWER else "steady"
            pace["trend"] = trend
            pace["halfRatio"] = _r(ratio, 2)
            summary["pace"] = trend
        size = min(RUN, count)
        found = _runs(lengths, size)
        if found:
            for key, i in zip(("fastest", "slowest"), found, strict=True):
                last = shots[i + size - 1]
                pace[key] = {
                    "shots": [shots[i]["index"], last["index"]],
                    "range": f"{shots[i]['at']}..{at(last['end'])}",
                    "averageShotS": _r(float(lengths[i : i + size].mean()), 2),
                }

    def lengths_of(kind: str) -> list[float]:
        def length(t: dict[str, Any]) -> float:
            end = float(times[t["end"] + 1]) if t["end"] + 1 < n else float(times[t["end"]]) + frame_s
            return end - float(times[t["start"]])

        return [length(t) for t in transitions if (t["kind"] == "dissolve") == (kind == "dissolve")]

    trans: dict[str, Any] = {
        "boundaries": max(0, count - 1),
        "hardCuts": summary["hardCuts"],
        "dissolves": summary["dissolves"],
        "fades": summary["fades"],
        "hardCutShare": _r(summary["hardCuts"] / (count - 1), 3) if count > 1 else None,
        "dissolveMedianS": _r(float(np.median(lengths_of("dissolve"))), 2) if summary["dissolves"] else None,
        "fadeMedianS": _r(float(np.median(lengths_of("fade"))), 2) if summary["fades"] else None,
        "flashes": summary["flashes"],
    }
    ctx.progress(0.7, "music")

    music: dict[str, Any]
    if not params["music"]:
        music = {"bpm": None, "reason": "not asked (music off)"}
    elif audio is None:
        music = {"bpm": None, "reason": "the media has no audio stream"}
    else:
        tempo = audio.get("tempo") or {}
        beats = audio.get("beats", [])
        bpm = tempo.get("bpm")
        if not bpm or len(beats) < 2:
            music = {"bpm": None, "reason": tempo.get("reason") or "no steady beat"}
        else:
            beat_ms = np.array([b["ms"] for b in beats], np.float64)
            bar_ms = np.array([b["ms"] for b in audio.get("bars", [])], np.float64)
            period_ms = 60000.0 / float(bpm)
            tol = float(params["beatToleranceMs"])
            cut_ms = np.array([float(times[c["frame"]]) * 1000 for c in scan.get("cuts", [])], np.float64)
            # Only cuts while the music plays count (a beat track that starts late does not judge earlier cuts).
            lo, hi = beat_ms[0] - period_ms / 2, beat_ms[-1] + period_ms / 2
            judged = cut_ms[(cut_ms >= lo) & (cut_ms <= hi)]
            near = np.array([np.min(np.abs(beat_ms - c)) for c in judged]) if len(judged) else np.array([])
            on_beat = int((near <= tol).sum())
            chance = min(1.0, 2 * tol / period_ms)
            beats_per_bar = (audio.get("downbeats") or {}).get("beatsPerBar")
            on_bar = None
            if len(bar_ms) and len(judged):
                on_bar = int(sum(np.min(np.abs(bar_ms - c)) <= tol for c in judged))
            in_beats = lengths / (period_ms / 1000)
            halves = np.round(in_beats * 2) / 2
            values, counts = np.unique(halves[halves > 0], return_counts=True)
            common = sorted(zip(values.tolist(), counts.tolist(), strict=True), key=lambda x: (-x[1], x[0]))[:3]
            music = {
                "bpm": bpm,
                "beatS": _r(period_ms / 1000, 3),
                "toleranceMs": tol,
                "cutsJudged": len(judged),
                "cutsOnBeat": on_beat,
                "cutsOnBeatShare": _r(on_beat / len(judged), 3) if len(judged) else None,
                "chanceShare": _r(chance, 3),
                "beatsPerBar": beats_per_bar,
                "cutsOnBar": on_bar,
                "cutsOnBarShare": _r(on_bar / len(judged), 3) if on_bar is not None and len(judged) else None,
                "barChanceShare": _r(chance / beats_per_bar, 3) if beats_per_bar else None,
                "medianShotBeats": _r(float(np.median(in_beats)), 2) if count else None,
                "commonShotBeats": [{"beats": v, "shots": c} for v, c in common],
            }
            for s, b in zip(shots, in_beats, strict=True):
                s["beats"] = _r(float(b), 2)
            summary.update(
                bpm=bpm,
                cutsOnBeat=on_beat,
                cutsOnBeatShare=music["cutsOnBeatShare"],
                chanceShare=music["chanceShare"],
            )

    detail = {
        "frames": n,
        "about": {
            "shots": "a shot runs from its boundary to the next: the first frame after a hard cut, the middle of "
            "a dissolve or fade otherwise; lengths add up to the duration. The first and last shot are marked edge: "
            "an excerpt may cut them short",
            "variation": "standard deviation of the shot lengths over their mean",
            "pace": "boundaries per quarter of the duration; trend compares the second half with the first "
            f"(faster at {FASTER}x the cut rate or more, slower at {SLOWER}x or less); fastest and slowest are the "
            f"runs of {RUN} shots with the shortest and longest mean length",
            "music": "a hard cut is on the beat when it is within toleranceMs of a beat of the audio analysis; "
            "chanceShare is the share random cuts would get (2 x tolerance / beat length)",
            "measured": "all numbers are measured from the scan and audio results, nothing is fitted",
        },
        "distribution": distribution,
        "pace": pace,
        "transitions": trans,
        "music": music,
        "shots": shots,
    }
    ctx.progress(1.0, None)
    return AnalysisOutput(summary=summary, detail=detail)


def _validate(params: dict[str, Any]) -> None:
    tol = params["beatToleranceMs"]
    if isinstance(tol, bool) or not isinstance(tol, (int, float)) or not 0 < tol <= 200:
        raise AulveError("E_TASK_BAD_PARAMS", "style beatToleranceMs must be more than 0 and at most 200")


def _needs(params: Any, path: Path | None = None) -> tuple[str, ...]:
    """scan always; audio when music is on and the media has an audio stream."""
    if not params.get("music", True) or (path is not None and not media.has_audio(path)):
        return ("scan",)
    return ("scan", "audio")


KIND = register(
    AnalysisKind(
        name="style",
        schema="aulve.style/1",
        version=1,
        defaults=DEFAULTS,
        run=_run,
        validate=_validate,
        title="Edit style",
        needs=_needs,
    )
)
