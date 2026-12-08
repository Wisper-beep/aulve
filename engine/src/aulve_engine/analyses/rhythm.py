"""Onset strength, onset picking, tempo and beat tracking on numpy alone.

Ported from librosa 1.0.1 (https://librosa.org, ISC License, notice below) so the engine does not
need librosa's runtime dependencies (numba, llvmlite, scipy, scikit-learn, soxr: about 90 MB more to
download and a 15 s JIT compile on first use). Each function names the librosa function it follows;
defaults and frame conventions are librosa's, so results can be compared with it directly
(engine/tests/test_audio_reference.py does, when the optional "reference" dependency group is
installed). What is not librosa's lives in analyses/audio.py: decoding, precise onset times,
downbeats, confidence, loudness.

Ported (librosa 1.0.1 module: function):
- core/spectrum.py: stft (centered, zero-padded, periodic Hann), power_to_db
- filters.py: mel (Slaney scale and normalization), core/convert.py: mel_frequencies, hz_to_mel, mel_to_hz
- feature/spectral.py: melspectrogram (power 2)
- onset.py: onset_strength (via onset_strength_multi), onset_detect (normalize, peak_pick defaults)
- util/utils.py: peak_pick (greedy), localmax
- feature/rhythm.py: tempogram (autocorrelation, centered, linear-ramp padding), tempo
- core/convert.py: tempo_frequencies, core/audio.py: autocorrelate
- beat.py: beat_track, __beat_tracker, __normalize_onsets, __beat_local_score (static tempo),
  __beat_track_dp, __trim_beats, __last_beat, __dp_backtrack

librosa license:

    ISC License

    Copyright (c) 2013--2026, librosa development team.

    Permission to use, copy, modify, and/or distribute this software for any
    purpose with or without fee is hereby granted, provided that the above
    copyright notice and this permission notice appear in all copies.

    THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
    WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
    MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
    ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
    WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
    ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
    OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
"""

from __future__ import annotations

from collections.abc import Callable

import numpy as np

#: librosa's defaults: 22050 Hz, 2048-point FFT, hop 512 (23.2 ms frames), 128 mel bands.
SR = 22050
N_FFT = 2048
HOP = 512
N_MELS = 128
#: Frames are centered: frame t covers [t * HOP - N_FFT / 2, t * HOP + N_FFT / 2), so its time is t * HOP / SR.
ENVELOPE_DELAY = 1 + N_FFT // (2 * HOP)  # onset_strength pads lag + n_fft // (2 * hop) frames in front

_TINY = np.finfo(np.float32).tiny


def frames_to_seconds(frames: np.ndarray | float, sr: int = SR, hop: int = HOP) -> np.ndarray:
    """librosa.frames_to_time: frame t is at t * hop / sr (centered frames)."""
    return np.asarray(frames, dtype=np.float64) * hop / sr


# -- spectrogram ------------------------------------------------------------------------------------


def _hz_to_mel(f: np.ndarray) -> np.ndarray:
    """librosa.hz_to_mel (Slaney): linear below 1 kHz, logarithmic above."""
    f = np.asarray(f, dtype=np.float64)
    f_sp = 200.0 / 3
    mels = f / f_sp
    min_log_hz = 1000.0
    min_log_mel = min_log_hz / f_sp
    logstep = np.log(6.4) / 27.0
    return np.where(f >= min_log_hz, min_log_mel + np.log(np.maximum(f, min_log_hz) / min_log_hz) / logstep, mels)


def _mel_to_hz(m: np.ndarray) -> np.ndarray:
    """librosa.mel_to_hz (Slaney)."""
    m = np.asarray(m, dtype=np.float64)
    f_sp = 200.0 / 3
    freqs = f_sp * m
    min_log_hz = 1000.0
    min_log_mel = min_log_hz / f_sp
    logstep = np.log(6.4) / 27.0
    return np.where(m >= min_log_mel, min_log_hz * np.exp(logstep * (m - min_log_mel)), freqs)


def mel_filters(sr: int = SR, n_fft: int = N_FFT, n_mels: int = N_MELS) -> np.ndarray:
    """librosa.filters.mel(sr, n_fft, n_mels, fmin=0, fmax=sr/2, htk=False, norm="slaney")."""
    fftfreqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    mel_f = _mel_to_hz(np.linspace(_hz_to_mel(np.array(0.0)), _hz_to_mel(np.array(sr / 2.0)), n_mels + 2))
    fdiff = np.diff(mel_f)
    ramps = mel_f[:, None] - fftfreqs[None, :]
    lower = -ramps[:-2] / fdiff[:-1, None]
    upper = ramps[2:] / fdiff[1:, None]
    weights = np.maximum(0.0, np.minimum(lower, upper))
    enorm = 2.0 / (mel_f[2 : n_mels + 2] - mel_f[:n_mels])
    return (weights * enorm[:, None]).astype(np.float32)


def mel_power(
    y: np.ndarray,
    sr: int = SR,
    n_fft: int = N_FFT,
    hop: int = HOP,
    n_mels: int = N_MELS,
    check: Callable[[], None] | None = None,
) -> np.ndarray:
    """librosa.feature.melspectrogram(y, sr) with its defaults: centered STFT, zero padding, periodic
    Hann window, power 2, Slaney mel filters. Shape (n_mels, frames). Computed in blocks of frames."""
    window = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(n_fft) / n_fft)).astype(np.float32)
    padded = np.pad(np.asarray(y, dtype=np.float32), (n_fft // 2, n_fft // 2))
    count = 1 + (len(padded) - n_fft) // hop if len(padded) >= n_fft else 0
    basis = mel_filters(sr, n_fft, n_mels)
    out = np.empty((n_mels, count), np.float32)
    block = 2048
    for start in range(0, count, block):
        if check:
            check()
        stop = min(count, start + block)
        idx = (np.arange(start, stop) * hop)[:, None] + np.arange(n_fft)[None, :]
        spectrum = np.fft.rfft(padded[idx] * window, axis=1)
        power = (spectrum.real**2 + spectrum.imag**2).astype(np.float32)
        out[:, start:stop] = basis @ power.T
    return out


def power_to_db(power: np.ndarray, amin: float = 1e-10, top_db: float | None = 80.0) -> np.ndarray:
    """librosa.power_to_db(S, ref=1.0, amin=1e-10, top_db=80)."""
    db = 10.0 * np.log10(np.maximum(amin, power))
    if top_db is not None and db.size:
        db = np.maximum(db, db.max() - top_db)
    return db.astype(np.float32)


# -- onsets ---------------------------------------------------------------------------------------


def onset_strength(mel_db: np.ndarray, aggregate: Callable[..., np.ndarray] = np.mean, lag: int = 1) -> np.ndarray:
    """librosa.onset.onset_strength(S=mel_db, lag=1, max_size=1, center=True): spectral flux of the
    log-power mel spectrogram, averaged over bands (``aggregate``), delayed by ``lag + n_fft // (2 * hop)``
    frames to counter the framing, trimmed to the spectrogram's length."""
    n = mel_db.shape[-1]
    if n <= lag:
        return np.zeros(n, np.float32)
    flux = np.maximum(0.0, mel_db[:, lag:] - mel_db[:, :-lag])
    env = aggregate(flux, axis=0)
    pad = lag + N_FFT // (2 * HOP)
    return np.concatenate([np.zeros(pad, np.float32), env.astype(np.float32)])[:n]


def peak_pick(
    x: np.ndarray, pre_max: int, post_max: int, pre_avg: int, post_avg: int, delta: float, wait: int
) -> np.ndarray:
    """librosa.util.peak_pick (greedy): x[n] is a peak if it is the maximum of
    x[n - pre_max : n + post_max], at least delta above the mean of x[n - pre_avg : n + post_avg],
    and at least ``wait`` frames after the previous peak."""
    n_x = len(x)
    peaks: list[int] = []
    if n_x == 0:
        return np.array([], dtype=int)
    first = x[0] >= np.max(x[: min(post_max, n_x)]) and x[0] >= np.mean(x[: min(post_avg, n_x)]) + delta
    n = wait + 1 if first else 1
    if first:
        peaks.append(0)
    while n < n_x:
        if x[n] != np.max(x[max(0, n - pre_max) : min(n + post_max, n_x)]):
            n += 1
            continue
        if x[n] < np.mean(x[max(0, n - pre_avg) : min(n + post_avg, n_x)]) + delta:
            n += 1
            continue
        peaks.append(n)
        n += wait + 1
    return np.array(peaks, dtype=int)


def onset_detect(envelope: np.ndarray, sr: int = SR, hop: int = HOP, delta: float = 0.07) -> np.ndarray:
    """librosa.onset.onset_detect(onset_envelope=envelope) with its defaults: normalize to [0, 1],
    then peak_pick(pre_max=30 ms, post_max=1, pre_avg=100 ms, post_avg=100 ms + 1, wait=30 ms, delta=0.07).
    Returns frame indices."""
    env = envelope - np.min(envelope) if len(envelope) else envelope
    if len(env):
        env = env / (np.max(env) + _TINY)
    if not env.any() or not np.all(np.isfinite(env)):
        return np.array([], dtype=int)
    ceil = lambda v: int(np.ceil(v))  # noqa: E731 - librosa casts with ceil
    return peak_pick(
        env,
        pre_max=ceil(0.03 * sr // hop),
        post_max=ceil(0.00 * sr // hop + 1),
        pre_avg=ceil(0.10 * sr // hop),
        post_avg=ceil(0.10 * sr // hop + 1),
        delta=delta,
        wait=ceil(0.03 * sr // hop),
    )


def localmax(x: np.ndarray) -> np.ndarray:
    """librosa.util.localmax: x[i] > x[i - 1] and x[i] >= x[i + 1] (the first element compares with itself)."""
    padded = np.concatenate([x[:1], x, x[-1:]])
    return (x > padded[:-2]) & (x >= padded[2:])


# -- tempo ----------------------------------------------------------------------------------------


def tempo_frequencies(n_bins: int, sr: int = SR, hop: int = HOP) -> np.ndarray:
    """librosa.tempo_frequencies: BPM of each autocorrelation lag (lag 0 is infinite)."""
    bpms = np.zeros(n_bins, dtype=np.float64)
    bpms[0] = np.inf
    bpms[1:] = 60.0 * sr / (hop * np.arange(1.0, n_bins))
    return bpms


def mean_tempogram(envelope: np.ndarray, win_length: int, check: Callable[[], None] | None = None) -> np.ndarray:
    """librosa.feature.tempogram(onset_envelope, win_length) averaged over time (librosa.feature.tempo
    with aggregate=np.mean): windowed (periodic Hann), centered, linear-ramp padded, autocorrelated and
    max-normalized per window. Computed in blocks so long media stay small in memory."""
    n = len(envelope)
    window = 0.5 - 0.5 * np.cos(2 * np.pi * np.arange(win_length) / win_length)
    half = win_length // 2
    padded = np.pad(envelope.astype(np.float64), (half, half), mode="linear_ramp", end_values=(0, 0))
    n_fft = 1 << int(np.ceil(np.log2(2 * win_length - 1)))
    total = np.zeros(win_length, dtype=np.float64)
    block = 1024
    for start in range(0, n, block):
        if check:
            check()
        stop = min(n, start + block)
        idx = np.arange(start, stop)[:, None] + np.arange(win_length)[None, :]
        frames = padded[idx] * window
        power = np.abs(np.fft.rfft(frames, n=n_fft, axis=1)) ** 2
        ac = np.fft.irfft(power, n=n_fft, axis=1)[:, :win_length]
        norm = np.max(np.abs(ac), axis=1, keepdims=True)
        ac = np.where(norm > _TINY, ac / np.where(norm > _TINY, norm, 1.0), ac)
        total += ac.sum(axis=0)
    return total / max(n, 1)


def tempo(
    envelope: np.ndarray,
    sr: int = SR,
    hop: int = HOP,
    start_bpm: float = 120.0,
    std_bpm: float = 1.0,
    ac_size: float = 8.0,
    max_tempo: float = 320.0,
    check: Callable[[], None] | None = None,
) -> tuple[float, np.ndarray, np.ndarray]:
    """librosa.feature.tempo(onset_envelope) with its defaults: the autocorrelation lag with the
    highest ``log1p(1e6 * ac) + log-normal prior around start_bpm``. Also returns the mean tempogram
    and the BPM of each lag, for confidence and alternatives."""
    win_length = int(np.floor(ac_size * sr / hop))
    tg = mean_tempogram(envelope, win_length, check)
    bpms = tempo_frequencies(win_length, sr, hop)
    with np.errstate(divide="ignore"):
        logprior = -0.5 * ((np.log2(bpms) - np.log2(start_bpm)) / std_bpm) ** 2
    max_idx = int(np.argmax(bpms < max_tempo))
    logprior[:max_idx] = -np.inf
    best = int(np.argmax(np.log1p(1e6 * tg) + logprior))
    return float(bpms[best]), tg, bpms


# -- beats ----------------------------------------------------------------------------------------


def _local_score(normalized: np.ndarray, frames_per_beat: float) -> np.ndarray:
    """librosa.beat.__beat_local_score (static tempo): a same-mode convolution with a Gaussian of
    width frames_per_beat / 32."""
    fpb = frames_per_beat
    window = np.exp(-0.5 * (np.arange(-fpb, fpb + 1) * 32.0 / fpb) ** 2)
    k = len(window)
    full = np.convolve(normalized, window)
    # librosa's loop sums window[k'] * x[i + K//2 - k'] for k' < min(i + K//2, K): the term with
    # k' = i + K//2 (x[0]) is left out, so subtract it where it falls inside the window.
    out = full[k // 2 : k // 2 + len(normalized)].copy()
    i = np.arange(len(normalized))
    edge = i + k // 2
    inside = edge < k
    out[inside] -= window[edge[inside]] * normalized[0]
    return out


def _track_dp(localscore: np.ndarray, frames_per_beat: float, tightness: float) -> tuple[np.ndarray, np.ndarray]:
    """librosa.beat.__beat_track_dp: best predecessor in [i - 2 * fpb, i - fpb / 2] by cumulative
    score minus ``tightness * log(interval / fpb) ** 2``."""
    n = len(localscore)
    backlink = np.full(n, -1, dtype=np.int64)
    cumscore = np.zeros(n, dtype=np.float64)
    score_thresh = 0.01 * localscore.max()
    first_beat = True
    hi_off = round(frames_per_beat / 2)
    lo_off = int(2 * frames_per_beat + 1)
    max_lag = lo_off
    lags = np.arange(hi_off, max_lag)  # candidate distances i - loc, nearest first
    penalty = tightness * (np.log(np.maximum(lags, 1)) - np.log(frames_per_beat)) ** 2 if len(lags) else lags
    for i in range(n):
        score_i = localscore[i]
        best_score = -np.inf
        loc = -1
        if len(lags):
            # loc runs from i - hi_off down to i - lo_off + 1 (exclusive of i - lo_off), stopping at 0.
            valid = lags[lags <= i]
            if len(valid):
                cand = cumscore[i - valid] - penalty[: len(valid)]
                j = int(np.argmax(cand))  # first maximum = nearest predecessor, as librosa's strict ">"
                best_score = float(cand[j])
                loc = int(i - valid[j])
        cumscore[i] = score_i + best_score if loc >= 0 else score_i
        if first_beat and score_i < score_thresh:
            backlink[i] = -1
        else:
            backlink[i] = loc
            first_beat = False
    return backlink, cumscore


def _last_beat(cumscore: np.ndarray) -> int:
    """librosa.beat.__last_beat: the last local maximum of the cumulative score above half the
    median of its local maxima."""
    peaks = localmax(cumscore)
    threshold = 0.5 * float(np.median(cumscore[peaks])) if peaks.any() else 0.0
    for n in range(len(cumscore) - 1, -1, -1):
        if peaks[n] and cumscore[n] >= threshold:
            return n
    return len(cumscore) - 1


def _trim(localscore: np.ndarray, beats: np.ndarray, trim: bool) -> np.ndarray:
    """librosa.beat.__trim_beats: drop leading and trailing frames whose local score is at most half
    the RMS of the (Hann-smoothed) local score at the beats."""
    out = beats.copy()
    w = np.hanning(5)
    smooth = np.convolve(localscore[beats], w)[len(w) // 2 : len(localscore) + len(w) // 2]
    threshold = 0.5 * float(np.sqrt((smooth**2).mean())) if trim and len(smooth) else 0.0
    n = 0
    while n < len(localscore) and localscore[n] <= threshold:
        out[n] = False
        n += 1
    n = len(localscore) - 1
    while n >= 0 and localscore[n] <= threshold:
        out[n] = False
        n -= 1
    return out


def beat_track(
    envelope: np.ndarray, bpm: float, sr: int = SR, hop: int = HOP, tightness: float = 100.0, trim: bool = True
) -> np.ndarray:
    """librosa.beat.beat_track(onset_envelope=envelope, bpm=bpm) beat frames (Ellis 2007 dynamic
    programming). The envelope is librosa's beat envelope: onset_strength(..., aggregate=np.median)."""
    if not envelope.any() or bpm <= 0:
        return np.array([], dtype=int)
    frames_per_beat = float(np.round(sr / hop * 60.0 / bpm))
    normalized = envelope / (envelope.std(ddof=1) + _TINY)
    localscore = _local_score(normalized, frames_per_beat)
    backlink, cumscore = _track_dp(localscore, frames_per_beat, tightness)
    beats = np.zeros(len(envelope), dtype=bool)
    n = _last_beat(cumscore)
    while n >= 0:
        beats[n] = True
        n = int(backlink[n])
    return np.flatnonzero(_trim(localscore, beats, trim))
