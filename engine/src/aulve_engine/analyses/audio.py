"""Audio analysis: onsets, tempo, beats, downbeats, loudness and a spectrogram (docs/01-DESIGN.md §7).

Decoding uses PyAV: the first audio stream is mixed to mono and resampled to 22050 Hz (libswresample
keeps timing: an impulse stays on its sample). The onset envelope, onset picking, tempo and beat
tracking are librosa's algorithms ported to numpy (analyses/rhythm.py, ISC). Added here:

- Precise times: librosa's frame times are quantized to 23.2 ms frames and land 5-28 ms after the
  attack. Each onset is refined in the waveform: the first sample, scanning back from the attack's
  peak, where a 1 ms trailing-max envelope is above floor + 20 % of the rise (50 % when the rise is
  slower than SLOW_ATTACK_S: a soft attack, a bowed or blown note, is heard later than it starts).
- Beat times: the tracker's frame times are smoothed with a line through the 9 beats around each
  (where the tempo is steady there), which removes the frame quantization, then moved by one offset
  for the whole media: the median distance from the grid to the nearest refined onset (the attacks).
  Beats snap to onsets within GRID_ONSET_S when the onsets sit on the grid with little scatter (clean
  percussion: the onsets are the beats), otherwise only within SNAP_S: in a dense mix the refined
  attack of whatever sound is nearest scatters by about 10 ms, more than the grid's error. BPM is the
  slope of a line fitted to the beat times (a median interval is biased by the frame quantization:
  128 BPM reads 129.2).
- Beat completion: the beat tracker can drop the first or last beat (librosa does too); beats are
  extended one period at a time while an onset sits there.
- Confidence: a steady beat needs a clear autocorrelation peak (clarity) and beats that land on
  sound (support: the share of beats where the onset envelope peaks above its median over the
  surrounding 4 s; the beat tracker always lays a grid, over random clicks too, but most of its beats
  then fall between them). confidence = clarity * support ** 2. Below BPM_CONFIDENCE_MIN the tempo is
  reported as unknown (bpm null, no beats), never as a guess.
- Downbeats, separate from beats: accents per beat (low-band onset strength and loudness), scored
  for 3 and 4 beats per bar at every phase. A winner that does not clearly beat the runner-up
  (e.g. a kick on 1 and 3) leaves the downbeats unknown.
- Loudness: FFmpeg's ebur128 filter through PyAV (EBU R128 / ITU-R BS.1770: momentary and
  short-term every 100 ms, integrated, range, true peak).

Times in the result are media time (seconds from the first video frame, as frame addresses use);
the audio may start before or after it (``audioStartMs``).
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import av
import cv2
import numpy as np

from .. import media
from ..errors import AulveError
from ..frameaddr import Timeline, create_timeline, format_frame
from ..tasks import AnalysisKind, AnalysisOutput, TaskContext, register
from . import rhythm

SCHEMA = "aulve.audio/1"
SR = rhythm.SR
HOP_S = rhythm.HOP / rhythm.SR

DEFAULTS: dict[str, Any] = {
    "startBpm": 120.0,  # prior centre of the tempo estimate (librosa's default)
    "tightness": 100.0,  # how strictly beats keep the tempo (librosa's default)
    "onsetDelta": 0.07,  # onset peak threshold above the local mean, envelope scaled to 0-1 (librosa's)
    "beatsPerBar": 0,  # 0: find 3 or 4; 2-12: assume that many
}

#: Below this the tempo is reported as unknown.
BPM_CONFIDENCE_MIN = 0.3
#: Fewer tracked beats than this are no steady beat.
MIN_BEATS = 6
#: Below this the downbeats are reported as unknown.
DOWNBEAT_CONFIDENCE_MIN = 0.35
#: A beat snaps to a refined onset this close to its grid time.
SNAP_S = 0.004
#: Onsets this close to a grid time count when measuring the grid's offset, and when extending it.
GRID_ONSET_S = 0.04
#: When onsets scatter around the grid by at most this (median absolute deviation), beats snap to
#: onsets up to GRID_ONSET_S away; otherwise only up to SNAP_S.
CLEAN_SPREAD_S = 0.003
#: Frame times lag attacks by about this much (used when there are too few onsets to measure it).
FRAME_LAG_S = 0.015
#: An onset's peak is searched from this long before its envelope frame (see refine_onset).
PEAK_BEFORE_S = 0.025
#: A rise from 20 % to the peak slower than this is a slow attack (see refine_onset).
SLOW_ATTACK_S = 0.02
#: Onsets refined to within this of each other are one onset.
MERGE_S = 0.012
#: Silence put before the samples, so a sound at the very first sample is an onset too (spectral flux
#: needs a quiet frame before the attack; librosa misses such onsets).
LEAD_S = 0.1
#: Mel bands centred below this feed the downbeat accent (kick drum, bass).
LOW_BAND_HZ = 200.0
#: See _shown_at.
FRAME_EPSILON_S = 0.00025
LOUDNESS_FLOOR = -70.0  # LUFS; BS.1770's absolute gate, quieter values are shown as this


# -- signal analysis (pure: arrays in, seconds from the first sample out) --------------------------


@dataclass
class Rhythm:
    onsets: list[tuple[float, float]]  # (seconds, strength 0-1)
    tempo: dict[str, Any]
    beats: list[tuple[float, float, bool]]  # (seconds, strength 0-1, snapped to an onset)
    downbeats: dict[str, Any]
    bar_beats: list[int]  # indices into beats
    envelope: np.ndarray  # onset strength per frame (librosa's mean envelope), frame t at t * HOP_S
    mel_db: np.ndarray = field(repr=False)
    #: Per onset: level of the sound that starts there (attack_db), dBFS.
    onset_db: list[float] = field(default_factory=list)


def _trailing_max(x: np.ndarray, width: int) -> np.ndarray:
    """out[i] = max(x[i - width + 1 .. i])."""
    if len(x) == 0:
        return x
    padded = np.concatenate([np.zeros(width - 1, x.dtype), x])
    return np.lib.stride_tricks.sliding_window_view(padded, width).max(axis=1)


def refine_onset(y: np.ndarray, approx: float, lo: float, hi: float, sr: int = SR) -> float:
    """The attack of the onset whose envelope frame is at ``approx`` seconds: its peak is searched in
    [approx - PEAK_BEFORE_S, hi] (frame times lag attacks by up to 28 ms; further back is an earlier
    sound), its start back to ``lo``."""
    a = max(0, int(lo * sr))
    b = min(len(y), int(hi * sr) + 1)
    if b - a < 8:
        return approx
    env = _trailing_max(np.abs(y[a:b]).astype(np.float32), max(2, sr // 1000))
    first = min(len(env) - 1, max(0, int((approx - PEAK_BEFORE_S) * sr) - a))
    p = first + int(np.argmax(env[first:]))
    peak = float(env[p])
    if peak <= 1e-6:
        return approx
    before = env[: max(1, p - int(0.004 * sr))]
    floor = float(np.median(before)) if len(before) else 0.0
    i = _crossing(env, p, floor + 0.2 * (peak - floor))
    if (p - i) / sr > SLOW_ATTACK_S:  # a slow attack is heard later than it starts to rise
        i = _crossing(env, p, floor + 0.5 * (peak - floor))
    return (a + i) / sr


def _crossing(env: np.ndarray, p: int, threshold: float) -> int:
    i = p
    while i > 0 and env[i - 1] >= threshold:
        i -= 1
    return i


def _refine_all(y: np.ndarray, frames: np.ndarray) -> list[float]:
    approx = rhythm.frames_to_seconds(frames)
    out: list[float] = []
    for k, t in enumerate(approx):
        lo = t - 0.06
        hi = t + 0.015
        if k > 0:
            lo = max(lo, (approx[k - 1] + t) / 2)
        if k + 1 < len(approx):
            hi = min(hi, (t + approx[k + 1]) / 2)
        out.append(refine_onset(y, float(t), lo, hi))
    return out


def _confidence(tg: np.ndarray, bpms: np.ndarray, bpm: float) -> float:
    """How clearly the mean tempogram peaks at the chosen tempo: its value there above the median
    over 30-320 BPM, scaled to 0-1."""
    usable = (bpms >= 30) & (bpms <= 320)
    if not usable.any() or not np.isfinite(tg).all():
        return 0.0
    lag = int(np.argmin(np.abs(np.where(usable, bpms, np.inf) - bpm)))
    base = float(np.median(tg[usable]))
    top = float(tg[lag])
    return float(np.clip((top - base) / max(1.0 - base, 1e-6) * 2.0, 0.0, 1.0))


def _candidates(tg: np.ndarray, bpms: np.ndarray, start_bpm: float) -> list[dict[str, float]]:
    """The strongest tempo peaks (the chosen one and its octave relatives, usually)."""
    usable = (bpms >= 30) & (bpms <= 320)
    with np.errstate(divide="ignore"):
        score = np.log1p(1e6 * np.maximum(tg, 0)) - 0.5 * (np.log2(bpms) - np.log2(start_bpm)) ** 2
    score = np.where(usable, score, -np.inf)
    peaks = np.flatnonzero(rhythm.localmax(score) & usable)
    best = sorted(peaks, key=lambda i: -score[i])[:3]
    return [{"bpm": round(float(bpms[i]), 2), "strength": round(float(tg[i]), 3)} for i in best]


def _support(env: np.ndarray, frames: np.ndarray) -> float:
    """Share of beat frames where the envelope peaks (within 2 frames) above its median over +-2 s."""
    w = int(2.0 / HOP_S)
    hits = 0
    for f in frames:
        peak = env[max(0, f - 2) : f + 3].max(initial=0.0)
        hits += peak > float(np.median(env[max(0, f - w) : f + w])) + 1e-6
    return hits / len(frames) if len(frames) else 0.0


def _smooth(times: np.ndarray, half: int = 4) -> np.ndarray:
    """Each time replaced by a line fitted through the times of the beats around it, where their
    intervals agree within 12 % (a steady tempo); elsewhere kept."""
    out = times.astype(np.float64).copy()
    n = len(times)
    for k in range(n):
        a, b = max(0, k - half), min(n, k + half + 1)
        seg = times[a:b]
        if len(seg) < 3:
            continue
        iv = np.diff(seg)
        med = float(np.median(iv))
        if med > 0 and np.all(np.abs(iv - med) <= 0.12 * med):
            slope, icept = np.polyfit(np.arange(a, b), seg, 1)
            out[k] = slope * k + icept
    return out


def _nearest(on: np.ndarray, t: float, tol: float) -> float | None:
    if not len(on):
        return None
    j = int(np.argmin(np.abs(on - t)))
    return float(on[j]) if abs(on[j] - t) <= tol else None


def beat_times(frames: np.ndarray, onsets: list[float], duration: float) -> tuple[list[float], set[float]]:
    """Beat times from the tracker's beat frames (see the module docstring), and the ones that are onsets."""
    on = np.array(onsets)
    grid = _smooth(rhythm.frames_to_seconds(frames))
    gaps = [n - t for t in grid if (n := _nearest(on, t - FRAME_LAG_S, GRID_ONSET_S)) is not None]
    offset = float(np.median(gaps)) if len(gaps) >= max(3, len(grid) // 4) else -FRAME_LAG_S
    times = [float(t + offset) for t in grid]
    if len(times) >= 4:  # extend at both ends while an onset sits a period away
        period = float(np.median(np.diff(times)))
        tol = min(GRID_ONSET_S, 0.1 * period)
        while times[0] - period > -tol and _nearest(on, times[0] - period, tol) is not None:
            times.insert(0, max(0.0, times[0] - period))
        while times[-1] + period < duration + tol and _nearest(on, times[-1] + period, tol) is not None:
            times.append(times[-1] + period)
    # Onsets that sit on the grid with little scatter (clean percussion) are the beats; scattered ones
    # (the attacks of whatever sounds nearest in a dense mix) are less exact than the grid.
    residuals = [n - t for t in times if (n := _nearest(on, t, GRID_ONSET_S)) is not None]
    spread = float(np.median(np.abs(np.array(residuals) - np.median(residuals)))) if residuals else 1.0
    clean = len(residuals) >= max(4, len(times) // 2) and spread <= CLEAN_SPREAD_S
    tol = GRID_ONSET_S if clean else SNAP_S
    snapped: set[float] = set()
    for k, t in enumerate(times):
        if (n := _nearest(on, t, tol)) is not None:
            times[k] = n
            snapped.add(n)
    return sorted(set(times)), snapped


def _accents(beats: list[float], y: np.ndarray, mel_db: np.ndarray) -> np.ndarray:
    """Per beat: z-scored low-band onset strength plus z-scored loudness of the next 80 ms."""
    centers = rhythm._mel_to_hz(
        np.linspace(rhythm._hz_to_mel(np.array(0.0)), rhythm._hz_to_mel(np.array(SR / 2.0)), rhythm.N_MELS + 2)
    )[1:-1]
    low = centers < LOW_BAND_HZ
    low_env = rhythm.onset_strength(mel_db[low] if low.any() else mel_db[:4])
    n = len(low_env)
    flux = np.empty(len(beats))
    level = np.empty(len(beats))
    for k, t in enumerate(beats):
        f = int(t / HOP_S)
        flux[k] = float(low_env[max(0, f) : min(n, f + 4)].max(initial=0.0))
        seg = y[int(t * SR) : int((t + 0.08) * SR)]
        level[k] = 10 * math.log10(float(np.mean(seg.astype(np.float64) ** 2)) + 1e-12) if len(seg) else -120.0

    def z(v: np.ndarray) -> np.ndarray:
        s = float(v.std())
        return (v - v.mean()) / s if s > 1e-9 else np.zeros_like(v)

    return z(flux) + z(level)


def _downbeats(
    beats: list[float], y: np.ndarray, mel_db: np.ndarray, beats_per_bar: int
) -> tuple[dict[str, Any], list[int]]:
    meters = [beats_per_bar] if beats_per_bar else [3, 4]
    if len(beats) < 3 * max(meters):
        return {"beatsPerBar": None, "confidence": 0.0, "reason": "too few beats to find bars"}, []
    acc = _accents(beats, y, mel_db)
    scores: dict[tuple[int, int], float] = {}
    for m in meters:
        for p in range(m):
            on = np.zeros(len(acc), bool)
            on[p::m] = True
            scores[(m, p)] = float(acc[on].mean() - acc[~on].mean())
    ranked = sorted(scores.items(), key=lambda kv: -kv[1])
    (m, p), best = ranked[0]
    second = ranked[1][1] if len(ranked) > 1 else 0.0
    confidence = float(np.clip((best - second) / 1.5, 0.0, 1.0))
    info: dict[str, Any] = {
        "beatsPerBar": m,
        "confidence": round(confidence, 3),
        "firstDownbeat": p,
        "scores": {f"{mm}/{pp}": round(s, 3) for (mm, pp), s in ranked[:4]},
    }
    if confidence < DOWNBEAT_CONFIDENCE_MIN:
        info.update(beatsPerBar=None, firstDownbeat=None, reason="no clear accent pattern; bars are unknown")
        return info, []
    return info, list(range(p, len(beats), m))


def analyze_signal(
    y: np.ndarray,
    *,
    start_bpm: float = 120.0,
    tightness: float = 100.0,
    onset_delta: float = 0.07,
    beats_per_bar: int = 0,
    check: Any = None,
) -> Rhythm:
    """Onsets, tempo, beats and downbeats of mono samples at 22050 Hz, in seconds from the first sample."""
    lead = int(LEAD_S * SR)
    found = _analyze(
        np.concatenate([np.zeros(lead, np.float32), np.asarray(y, np.float32)]),
        start_bpm,
        tightness,
        onset_delta,
        beats_per_bar,
        check,
    )
    shift = lead / SR

    def back(t: float) -> float:
        return max(0.0, t - shift)

    found.onsets = [(back(t), s) for t, s in found.onsets]
    found.onset_db = attack_db(np.asarray(y, np.float32), [t for t, _ in found.onsets])
    found.beats = [(back(t), s, snapped) for t, s, snapped in found.beats]
    found.envelope = found.envelope[lead // rhythm.HOP :]
    found.mel_db = found.mel_db[:, lead // rhythm.HOP :]
    return found


#: attack_db: the sound after an onset is measured over this long, in windows of ATTACK_WINDOW_S.
ATTACK_S = 0.06
ATTACK_WINDOW_S = 0.01
#: ... and what was already sounding over this long before it (ending ATTACK_GAP_S before it).
BEFORE_S = 0.05
ATTACK_GAP_S = 0.005
ATTACK_FLOOR_DB = -90.0


def attack_db(y: np.ndarray, times: list[float], sr: int = SR) -> list[float]:
    """How loud the sound that starts at each time is, in dBFS (a full-scale sine reads 0).

    The loudest 10 ms of power in the 60 ms after the onset, minus the mean power of the 50 ms before
    it: the sound added there, so a hi-hat over a held pad reads quiet and a kick reads loud. The onset
    strength from the envelope does not say this (a quiet click after silence can score higher than a
    loud one after another sound), and the sync report needs it to tell the hit from the notes around it.
    """
    power = np.asarray(y, np.float64) ** 2
    cum = np.concatenate([[0.0], np.cumsum(power)])
    win = max(1, int(ATTACK_WINDOW_S * sr))
    out: list[float] = []
    for t in times:
        a = int(round(t * sr))
        b = min(len(power), a + int(ATTACK_S * sr))
        if b - a < win:
            out.append(ATTACK_FLOOR_DB)
            continue
        sums = cum[a + win : b + 1] - cum[a : b + 1 - win]
        after = float(sums.max()) / win
        lo, hi = max(0, a - int(BEFORE_S * sr)), max(0, a - int(ATTACK_GAP_S * sr))
        before = float((cum[hi] - cum[lo]) / (hi - lo)) if hi > lo else 0.0
        added = after - before
        out.append(round(max(ATTACK_FLOOR_DB, 10 * np.log10(added * 2)) if added > 0 else ATTACK_FLOOR_DB, 1))
    return out


def _cap_start(env: np.ndarray) -> np.ndarray:
    """Audio that starts mid-sound jumps from the lead's silence: cap the frames around that start at
    the envelope's maximum elsewhere, so it stays an onset but does not dwarf the rest (onset picking
    and beat tracking both normalize the envelope)."""
    k = (int(LEAD_S * SR) + rhythm.N_FFT) // rhythm.HOP + rhythm.ENVELOPE_DELAY
    if len(env) <= k:
        return env
    out = env.copy()
    out[:k] = np.minimum(out[:k], float(env[k:].max()))
    return out


def _analyze(
    y: np.ndarray, start_bpm: float, tightness: float, onset_delta: float, beats_per_bar: int, check: Any
) -> Rhythm:
    duration = len(y) / SR
    mel_db = rhythm.power_to_db(rhythm.mel_power(y, check=check))
    env = _cap_start(rhythm.onset_strength(mel_db))
    env_beat = _cap_start(rhythm.onset_strength(mel_db, aggregate=np.median))

    frames = rhythm.onset_detect(env, delta=onset_delta)
    peak = float(env.max()) if len(env) else 0.0
    refined: list[tuple[float, float]] = []
    for f, t in zip(frames, _refine_all(y, frames), strict=True):
        strength = float(env[f] / peak) if peak > 0 else 0.0
        if refined and t - refined[-1][0] < MERGE_S:
            if strength > refined[-1][1]:
                refined[-1] = (refined[-1][0], strength)
            continue
        refined.append((t, strength))
    onset_times = [t for t, _ in refined]

    tempo: dict[str, Any] = {
        "bpm": None,
        "coarseBpm": None,
        "confidence": 0.0,
        "clarity": 0.0,
        "support": 0.0,
        "candidates": [],
    }
    beats: list[tuple[float, float, bool]] = []
    downbeats: dict[str, Any] = {"beatsPerBar": None, "confidence": 0.0, "reason": "no steady beat"}
    bar_beats: list[int] = []
    if env_beat.any() and duration >= 2.0:
        coarse, tg, bpms = rhythm.tempo(env_beat, start_bpm=start_bpm, check=check)
        clarity = _confidence(tg, bpms, coarse)
        tempo.update(coarseBpm=round(coarse, 2), clarity=round(clarity, 3), candidates=_candidates(tg, bpms, start_bpm))
        beat_frames = rhythm.beat_track(env_beat, coarse, tightness=tightness) if clarity >= BPM_CONFIDENCE_MIN else []
        times, snapped = (
            beat_times(np.asarray(beat_frames, dtype=int), onset_times, duration) if len(beat_frames) else ([], set())
        )
        support = _support(env_beat, np.asarray(beat_frames, dtype=int)) if len(beat_frames) >= MIN_BEATS else 0.0
        confidence = clarity * support**2
        tempo.update(confidence=round(confidence, 3), support=round(support, 3))
        if confidence < BPM_CONFIDENCE_MIN:
            tempo["reason"] = (
                "no steady beat: "
                + ("no clear periodicity" if clarity < BPM_CONFIDENCE_MIN else "too few beats land on onsets")
                + "; tempo and beats are unknown"
            )
        else:
            beat_peak = float(env_beat.max())
            for t in times:
                f = min(len(env_beat) - 1, max(0, int(t / HOP_S)))
                strength = float(env_beat[f : f + 3].max() / beat_peak) if beat_peak > 0 else 0.0
                beats.append((t, strength, t in snapped))
            if len(times) >= 2:
                tempo["bpm"] = round(60.0 / float(np.polyfit(np.arange(len(times)), times, 1)[0]), 2)
            downbeats, bar_beats = _downbeats(times, y, mel_db, beats_per_bar)
    return Rhythm(refined, tempo, beats, downbeats, bar_beats, env, mel_db)


# -- decoding and loudness ------------------------------------------------------------------------


@dataclass
class Decoded:
    y: np.ndarray  # mono float32 at SR
    start: float  # container time of the first sample, seconds
    loudness: dict[str, Any] | None
    loudness_error: str | None


def _r128(frame: av.AudioFrame) -> dict[str, float]:
    md = frame.metadata
    out: dict[str, float] = {}
    for key, name in (
        ("lavfi.r128.M", "M"),
        ("lavfi.r128.S", "S"),
        ("lavfi.r128.I", "I"),
        ("lavfi.r128.LRA", "LRA"),
        ("lavfi.r128.true_peak", "TP"),
    ):
        if key in md:
            try:
                value = float(md[key])
            except ValueError:
                continue
            if math.isnan(value):  # the filter says "nan" for blocks of silence
                if name not in ("M", "S"):
                    continue
                value = -math.inf  # shown at the floor, and the series keeps one value per step
            out[name] = value
    return out


def _decode(ctx: TaskContext, path: Path) -> Decoded:
    try:
        container = av.open(str(path))
    except av.FFmpegError as e:
        raise AulveError("E_MEDIA_UNREADABLE", f"Could not open the file: {e}", "The file may be damaged.") from e
    with container:
        if not container.streams.audio:
            raise AulveError("E_MEDIA_NO_AUDIO", "The file has no audio stream", "audio needs an audio stream.")
        stream = container.streams.audio[0]
        duration = float(stream.duration * stream.time_base) if stream.duration and stream.time_base else None
        if duration is None and container.duration:
            duration = container.duration / av.time_base
        resampler = av.AudioResampler(format="flt", layout="mono", rate=SR)
        chunks: list[np.ndarray] = []
        start: float | None = None
        graph = sink = None
        loudness_error: str | None = None
        steps: list[dict[str, float]] = []
        try:
            graph = av.filter.Graph()
            src = graph.add_abuffer(template=stream)
            meter = graph.add("ebur128", "metadata=1:peak=true")
            sink = graph.add("abuffersink")
            src.link_to(meter)
            meter.link_to(sink)
            graph.configure()
        except (av.FFmpegError, ValueError, KeyError) as e:  # an FFmpeg build without ebur128
            graph = None
            loudness_error = f"loudness unavailable: {e}"

        def pull() -> None:
            while graph is not None:
                try:
                    out = graph.pull()
                except (av.BlockingIOError, av.EOFError):
                    return
                steps.append(_r128(out))

        try:
            for frame in container.decode(stream):
                if start is None and frame.pts is not None and frame.time_base is not None:
                    start = float(frame.pts * frame.time_base)
                if graph is not None:
                    try:
                        graph.push(frame)
                        pull()
                    except av.FFmpegError as e:  # e.g. the layout changes mid-stream
                        graph, loudness_error = None, f"loudness stopped: {e}"
                chunks += [o.to_ndarray().reshape(-1) for o in resampler.resample(frame)]
                if duration and frame.pts is not None and frame.time_base is not None:
                    ctx.progress(
                        0.6 * min(1.0, float(frame.pts * frame.time_base - (start or 0)) / duration), "decoding audio"
                    )
                else:
                    ctx.check()
            chunks += [o.to_ndarray().reshape(-1) for o in resampler.resample(None)]
            if graph is not None:
                try:
                    graph.push(None)
                    pull()
                except av.FFmpegError:
                    pass
        except av.FFmpegError as e:
            raise AulveError("E_AUDIO_DECODE", f"Decoding the audio failed: {e}", "The file may be damaged.") from e
    y = np.concatenate(chunks).astype(np.float32) if chunks else np.zeros(0, np.float32)
    loudness = _loudness(steps) if steps and loudness_error is None else None
    if steps and loudness is None and loudness_error is None:
        loudness_error = "loudness unavailable"
    return Decoded(y, start or 0.0, loudness, loudness_error)


def _loudness(steps: list[dict[str, float]]) -> dict[str, Any]:
    full = [s for s in steps if "M" in s]  # the filter's last, partial frame after the flush has no values

    def series(key: str) -> list[float]:
        return [round(max(s.get(key, LOUDNESS_FLOOR), LOUDNESS_FLOOR), 1) for s in full]

    def last(key: str) -> float | None:
        return next((s[key] for s in reversed(steps) if key in s), None)

    peaks = [s["TP"] for s in steps if "TP" in s]
    true_peak = max(peaks) if peaks else None
    integrated = last("I")
    lra = last("LRA")
    return {
        "integrated": round(integrated, 1) if integrated is not None and integrated > LOUDNESS_FLOOR else None,
        "range": round(lra, 1) if lra is not None else None,
        "truePeakDb": round(20 * math.log10(true_peak), 1) if true_peak else None,
        "about": "EBU R128 (ITU-R BS.1770) by FFmpeg's ebur128 filter: LUFS, LU, dBTP; series every 100 ms, "
        f"quieter than {LOUDNESS_FLOOR:g} LUFS shown as {LOUDNESS_FLOOR:g}",
        "momentary": series("M"),
        "shortTerm": series("S"),
    }


# -- spectrogram ----------------------------------------------------------------------------------


def _spectrogram(mel_db: np.ndarray, label: Any, duration: float) -> bytes:
    """Mel spectrogram (low frequencies at the bottom) with a time axis, as PNG bytes."""
    if mel_db.size == 0:
        mel_db = np.full((rhythm.N_MELS, 1), -80.0, np.float32)
    top = float(mel_db.max())
    img = np.clip((mel_db - (top - 80.0)) / 80.0, 0, 1)[::-1]
    width = int(min(4000, max(200, round(duration * 50))))
    img = cv2.resize((img * 255).astype(np.uint8), (width, 256), interpolation=cv2.INTER_AREA)
    color = cv2.applyColorMap(img, cv2.COLORMAP_MAGMA)
    axis = np.full((22, width, 3), 32, np.uint8)
    steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
    px_per_s = width / max(duration, 1e-6)
    step = next((s for s in steps if s * px_per_s >= 110), 600)
    t = 0.0
    while t <= duration:
        x = int(t * px_per_s)
        cv2.line(axis, (x, 0), (x, 5), (200, 200, 200), 1)
        cv2.line(color, (x, 250), (x, 255), (255, 255, 255), 1)
        cv2.putText(axis, label(t), (x + 3, 16), cv2.FONT_HERSHEY_SIMPLEX, 0.38, (220, 220, 220), 1, cv2.LINE_AA)
        t += step
    ok, png = cv2.imencode(".png", np.vstack([color, axis]))
    if not ok:
        raise AulveError("E_TASK_FAILED", "Could not write the spectrogram")
    return png.tobytes()


# -- run ------------------------------------------------------------------------------------------


def _shown_at(tl: Timeline, t: float) -> int | None:
    """The frame on screen at media time t (None before the first frame or after the last). Times up
    to FRAME_EPSILON_S before a frame count as that frame: onset times are on the 22050 Hz sample grid
    and an onset on a frame boundary can land a sample early."""
    from fractions import Fraction

    ft = Fraction(t + FRAME_EPSILON_S)
    if ft < 0:
        return None
    if ft >= tl.end:
        return None
    i = tl.first_at_or_after(ft)
    if i >= tl.count or tl.time_of(i) > ft:
        i -= 1
    return i if i >= 0 else None


def _run(ctx: TaskContext, path: Path, params: dict[str, Any]) -> AnalysisOutput:
    basic = media.analyze_basic(path, ctx.folder.parent)
    if not basic.get("hasAudio"):
        raise AulveError("E_MEDIA_NO_AUDIO", "The file has no audio stream", "audio needs an audio stream.")
    timeline: Timeline | None = None
    origin: float | None = None
    if basic.get("hasVideo") and basic["files"].get("timeline"):
        tl = json.loads(Path(basic["files"]["timeline"]).read_text(encoding="utf-8"))
        timeline = create_timeline(tl["timeline"])
        o = tl["origin"]
        origin = o["pts"] * o["timebase"][0] / o["timebase"][1]

    decoded = _decode(ctx, path)
    offset = decoded.start - (origin if origin is not None else decoded.start)  # media time of the first sample
    ctx.progress(0.65, "finding onsets and beats")
    found = analyze_signal(
        decoded.y,
        start_bpm=float(params["startBpm"]),
        tightness=float(params["tightness"]),
        onset_delta=float(params["onsetDelta"]),
        beats_per_bar=int(params["beatsPerBar"]),
        check=ctx.check,
    )
    ctx.progress(0.9, "drawing the spectrogram")
    duration = len(decoded.y) / SR

    def place(t: float) -> dict[str, Any]:
        mt = t + offset
        frame = _shown_at(timeline, mt) if timeline is not None else None
        out: dict[str, Any] = {"ms": round(mt * 1000, 2)}
        if frame is not None and timeline is not None:
            out.update(frame=frame, at=format_frame(timeline, frame))
        return out

    onsets = [
        {**place(t), "strength": round(s, 3), "attackDb": db}
        for (t, s), db in zip(found.onsets, found.onset_db, strict=True)
    ]
    beats = [
        {"index": k + 1, **place(t), "strength": round(s, 3), "snapped": snapped}
        for k, (t, s, snapped) in enumerate(found.beats)
    ]
    bars = [{"index": k + 1, "beat": b + 1, **place(found.beats[b][0])} for k, b in enumerate(found.bar_beats)]

    markers: dict[str, int] = {}
    for prefix, items in (("beat", beats), ("bar", bars), ("onset", onsets)):
        for k, item in enumerate(items, start=1):
            if "frame" in item:
                markers[f"{prefix}{k}"] = int(item["frame"])

    def label(t: float) -> str:
        if timeline is not None:
            f = _shown_at(timeline, t + offset)
            if f is not None:
                return format_frame(timeline, f)
        return f"{t + offset:.0f}s"

    name = f"{ctx.work_dir.name}.spectrogram.png"
    png = _spectrogram(found.mel_db, label, duration)
    target = ctx.folder / name
    tmp = target.with_suffix(".tmp")
    tmp.write_bytes(png)
    tmp.replace(target)

    loud = decoded.loudness
    summary: dict[str, Any] = {
        "durationMs": round(duration * 1000, 1),
        "bpm": found.tempo["bpm"],
        "bpmConfidence": found.tempo["confidence"],
        "beats": len(beats),
        "beatsPerBar": found.downbeats.get("beatsPerBar"),
        "downbeatConfidence": found.downbeats.get("confidence"),
        "bars": len(bars),
        "onsets": len(onsets),
        "loudness": loud["integrated"] if loud else None,
        "loudnessRange": loud["range"] if loud else None,
        "truePeakDb": loud["truePeakDb"] if loud else None,
    }
    loudness: dict[str, Any] | None = None
    if loud:
        loudness = {
            **{k: v for k, v in loud.items() if k not in ("momentary", "shortTerm")},
            "stepMs": 100,
            "startMs": round(offset * 1000, 2),
            "momentary": loud["momentary"],
            "shortTerm": loud["shortTerm"],
        }
    detail: dict[str, Any] = {
        "durationMs": summary["durationMs"],
        "audioStartMs": round(offset * 1000, 2),
        "analysis": {
            "sampleRate": SR,
            "hop": rhythm.HOP,
            "frameMs": round(HOP_S * 1000, 3),
            "about": "onset envelope, onset picking, tempo and beat tracking ported from librosa 1.0.1 (ISC); "
            "onset and beat times refined in the waveform; BPM from a line fitted to the beat times; "
            "onset strength is the envelope at the onset (0-1), attackDb the level of the sound added there "
            "(dBFS: loudest 10 ms of the 60 ms after it, minus what sounded before)",
        },
        "tempo": found.tempo,
        "beats": beats,
        "downbeats": found.downbeats,
        "bars": bars,
        "onsets": onsets,
        "loudness": loudness if loudness else {"error": decoded.loudness_error or "no audio"},
        "onsetEnvelope": {
            "about": "librosa onset strength (mean spectral flux of the log-mel spectrogram), scaled to 0-1",
            "stepMs": round(HOP_S * 1000, 4),
            "startMs": round(offset * 1000, 2),
            "values": [round(float(v), 3) for v in (found.envelope / (found.envelope.max() or 1.0))],
        },
        "markers": markers,
    }
    return AnalysisOutput(summary=summary, detail=detail, files={"spectrogram": name})


def _validate(params: dict[str, Any]) -> None:
    def bad(message: str) -> AulveError:
        return AulveError("E_TASK_BAD_PARAMS", message, f"Defaults: {DEFAULTS}")

    if not 30 <= float(params["startBpm"]) <= 300:
        raise bad("startBpm must be between 30 and 300")
    if float(params["tightness"]) <= 0:
        raise bad("tightness must be positive")
    if not 0 <= float(params["onsetDelta"]) <= 1:
        raise bad("onsetDelta must be between 0 and 1")
    bpb = params["beatsPerBar"]
    if not isinstance(bpb, int) or isinstance(bpb, bool) or not (bpb == 0 or 2 <= bpb <= 12):
        raise bad("beatsPerBar must be 0 (find 3 or 4) or 2-12")


KIND = register(
    AnalysisKind(
        name="audio",
        schema=SCHEMA,
        version=3,
        defaults=DEFAULTS,
        run=_run,
        validate=_validate,
        title="Onsets, beats and loudness",
    )
)
