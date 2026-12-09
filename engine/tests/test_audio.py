"""``audio`` against the synthetic set's truth (docs/01-DESIGN.md section 7.1) and against signals
built here: onsets within the set's audio tolerance (1.5 ms: WebM keeps milliseconds), every beat and
downbeat of the beat clips, no tempo where there is no steady beat, EBU R128 loudness of a known tone.
"""

from __future__ import annotations

import json
import time
from fractions import Fraction
from pathlib import Path
from typing import Any

import av
import numpy as np
import pytest

from aulve_engine import media, synth, tasks
from aulve_engine.analyses import audio
from aulve_engine.errors import AulveError
from aulve_engine.frameaddr import create_timeline

SR = audio.SR
SYNC_CLIPS = [f"sync-{r}.webm" for r in [*synth.RATES, "vfr"]] + ["sync-25-offset.webm"]
BEAT_CLIPS = ["beat-90.webm", "beat-120.webm", "beat-128.webm", "beat-150.webm"]


def _run(clip: Path, out: Path, params: dict[str, Any] | None = None) -> dict[str, Any]:
    runner = tasks.TaskRunner(lambda _s: None, workers=1)
    try:
        snap = runner.start("audio", str(clip), str(out), params)
        while snap["state"] in ("queued", "running"):
            time.sleep(0.02)
            snap = runner.status(snap["taskId"])
        return snap
    finally:
        runner.shutdown()


def _result(snap: dict[str, Any]) -> dict[str, Any]:
    assert snap["state"] == "done", snap.get("error")
    return json.loads(Path(snap["result"]["file"]).read_text("utf-8"))


@pytest.fixture(scope="module")
def results(clip_set: tuple[Path, dict[str, dict[str, Any]]]) -> dict[str, dict[str, Any]]:
    folder, truths = clip_set
    names = [*SYNC_CLIPS, *BEAT_CLIPS, "onsets.webm"]
    return {n: _result(_run(folder / n, folder / "analysis" / n)) for n in names}


def _match(got: list[float], want: list[float], tol: float) -> list[float]:
    """Errors of a one-to-one match of got to want; fails on missing or extra items."""
    assert len(got) == len(want), (got, want)
    errors = [g - w for g, w in zip(sorted(got), sorted(want), strict=True)]
    assert max(map(abs, errors), default=0) <= tol, errors
    return errors


@pytest.mark.parametrize("name", SYNC_CLIPS)
def test_onsets_of_impacts(
    clip_set: tuple[Path, dict[str, dict[str, Any]]], results: dict[str, Any], name: str
) -> None:
    truth, res = clip_set[1][name], results[name]
    _match([o["ms"] for o in res["onsets"]], [i["audioMs"] for i in truth["impacts"]], truth["audioToleranceMs"])


@pytest.mark.parametrize("name", SYNC_CLIPS)
def test_onsets_carry_the_frame_on_screen(
    clip_set: tuple[Path, dict[str, dict[str, Any]]], results: dict[str, Any], name: str
) -> None:
    folder, truths = clip_set
    res = results[name]
    summary = media.analyze_basic(folder / name, folder / "analysis" / name)
    tl = create_timeline(json.loads(Path(summary["files"]["timeline"]).read_text("utf-8"))["timeline"])
    by_ms = sorted(truths[name]["impacts"], key=lambda i: i["audioMs"])
    for k, (onset, impact) in enumerate(zip(res["onsets"], by_ms, strict=True), start=1):
        frame = impact["frame"] + impact["offsetFrames"]
        assert onset["frame"] == frame, (onset, impact)
        assert tl.time_of(frame) <= Fraction(onset["ms"] + 0.25) / 1000
        assert res["markers"][f"onset{k}"] == frame


def test_onsets_of_quiet_clicks(clip_set: tuple[Path, dict[str, dict[str, Any]]], results: dict[str, Any]) -> None:
    """Ten clicks from 0 to -20 dB at times between milliseconds."""
    truth, res = clip_set[1]["onsets.webm"], results["onsets.webm"]
    _match([o["ms"] for o in res["onsets"]], [o["ms"] for o in truth["onsets"]], truth["audioToleranceMs"])


def test_result_files_are_strict_json_with_silence(results: dict[str, Any]) -> None:
    """The sync clips are mostly silence: the filter's "nan" blocks read as the floor, not NaN."""
    for name in SYNC_CLIPS:
        loud = results[name]["loudness"]
        for key in ("momentary", "shortTerm"):
            assert all(isinstance(v, float) and v >= audio.LOUDNESS_FLOOR for v in loud[key]), (name, key)


def test_attack_levels_follow_the_click_levels(
    clip_set: tuple[Path, dict[str, dict[str, Any]]], results: dict[str, Any]
) -> None:
    """attackDb tells loud from quiet (the onset strength does not): same click, 0 to -20 dB."""
    truth, res = clip_set[1]["onsets.webm"], results["onsets.webm"]
    want = [o["db"] for o in sorted(truth["onsets"], key=lambda o: o["ms"])]
    got = [o["attackDb"] for o in res["onsets"]]
    loudest = got[int(np.argmax(want))]
    assert all(abs((g - loudest) - w) <= 1.0 for g, w in zip(got, want, strict=True)), (got, want)


def test_attack_level_is_what_is_added() -> None:
    """A click over a held tone reads by the click; the same tone starting reads by the tone."""
    y = np.zeros(SR, np.float32)
    t = np.arange(SR) / SR
    y += (0.25 * np.sin(2 * np.pi * 220 * t)).astype(np.float32) * (t >= 0.2)  # -12 dBFS tone from 0.2 s
    _click(y, 0.6, -6.0)
    tone, click = audio.attack_db(y, [0.2, 0.6])
    assert abs(tone - (-12.0)) <= 1.0, tone
    assert click > tone + 3, (click, tone)
    assert audio.attack_db(np.zeros(SR, np.float32), [0.5]) == [audio.ATTACK_FLOOR_DB]


@pytest.mark.parametrize("name", BEAT_CLIPS)
def test_tempo_beats_and_bars(
    clip_set: tuple[Path, dict[str, dict[str, Any]]], results: dict[str, Any], name: str
) -> None:
    truth, res = clip_set[1][name], results[name]
    beat = truth["beat"]
    assert res["tempo"]["bpm"] == pytest.approx(beat["bpm"], abs=0.1)
    assert res["tempo"]["confidence"] >= 0.8
    tol = truth["audioToleranceMs"]
    _match([b["ms"] for b in res["beats"]], beat["beatsMs"], tol)
    assert all(b["snapped"] for b in res["beats"])
    assert res["downbeats"]["beatsPerBar"] == beat["beatsPerBar"]
    _match([b["ms"] for b in res["bars"]], beat["downbeatsMs"], tol)
    assert res["summary"]["bpm"] == res["tempo"]["bpm"]
    assert res["markers"]["beat1"] == res["beats"][0]["frame"]
    assert res["markers"][f"bar{len(res['bars'])}"] == res["bars"][-1]["frame"]


def test_silence_has_no_tempo(tmp_path: Path) -> None:
    res = _result(_run(_write_wav(tmp_path / "silence.wav", np.zeros(5 * 48000, np.float32)), tmp_path / "analysis"))
    assert res["onsets"] == []
    assert res["tempo"]["bpm"] is None and res["beats"] == [] and res["bars"] == []
    assert res["downbeats"]["beatsPerBar"] is None
    assert res["summary"]["loudness"] is None  # below the absolute gate


def test_result_layout(clip_set: tuple[Path, dict[str, dict[str, Any]]], results: dict[str, Any]) -> None:
    folder, _ = clip_set
    res = results["beat-128.webm"]
    assert res["schema"] == "aulve.audio/1"
    assert set(res["summary"]) >= {"bpm", "bpmConfidence", "beats", "beatsPerBar", "bars", "onsets", "loudness"}
    png = folder / "analysis" / "beat-128.webm" / res["fingerprint"] / res["files"]["spectrogram"]
    data = png.read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    env = res["onsetEnvelope"]
    assert env["stepMs"] == pytest.approx(512 / 22.05, abs=1e-3) and max(env["values"]) == 1.0
    loud = res["loudness"]
    assert len(loud["momentary"]) == pytest.approx(res["durationMs"] / 100, abs=2)
    assert loud["integrated"] == res["summary"]["loudness"]


# -- signals built here ---------------------------------------------------------------------------


def _click(y: np.ndarray, t: float, db: float = 0.0) -> None:
    n = SR // 100
    s = int(t * SR)
    part = y[s : s + n]
    part += (0.8 * 10 ** (db / 20) * np.sin(2 * np.pi * 1000 * np.arange(n) / SR))[: len(part)]


def _kick(y: np.ndarray, t: float, level: float) -> None:
    n = int(SR * 0.18)
    tt = np.arange(n) / SR
    body = np.sin(2 * np.pi * np.cumsum(50 + 90 * np.exp(-tt / 0.03)) / SR) * np.exp(-tt / 0.06)
    body[-441:] *= np.linspace(1, 0, 441)
    s = int(t * SR)
    part = y[s : s + n]
    part += (level * body)[: len(part)]


@pytest.mark.parametrize("seed", range(6))
def test_random_clicks_have_no_tempo(seed: int) -> None:
    rng = np.random.default_rng(seed)
    y = np.zeros(12 * SR, np.float32)
    times = np.sort(rng.uniform(0.2, 11.5, 14 + 2 * seed))
    for t in times:
        _click(y, float(t), float(rng.uniform(-12, 0)))
    found = audio.analyze_signal(y)
    assert found.tempo["bpm"] is None and found.beats == [], found.tempo
    assert "reason" in found.tempo
    assert found.downbeats["beatsPerBar"] is None
    # Onset picking (librosa's: 30 ms wait, 100 ms mean) merges clicks closer than about 40 ms; every
    # click 100 ms from its neighbours is found.
    gaps = np.diff(np.concatenate([[-1.0], times, [99.0]]))
    alone = times[(gaps[:-1] >= 0.1) & (gaps[1:] >= 0.1)]
    got = np.array([t for t, _ in found.onsets])
    assert all(np.min(np.abs(got - t)) <= 0.0015 for t in alone)


@pytest.mark.parametrize(
    "signal",
    [lambda r: 0.1 * r.standard_normal(10 * SR), lambda r: 0.3 * np.sin(2 * np.pi * 440 * np.arange(10 * SR) / SR)],
)
def test_noise_and_tone_have_no_tempo(signal: Any) -> None:
    found = audio.analyze_signal(signal(np.random.default_rng(0)).astype(np.float32))
    assert found.tempo["bpm"] is None and found.beats == []


def test_three_four_time() -> None:
    y = np.zeros(12 * SR, np.float32)
    for k in range(30):
        _kick(y, 0.2 + k * 0.4, 0.9 if k % 3 == 0 else 0.55)
    found = audio.analyze_signal(y)
    assert found.tempo["bpm"] == pytest.approx(150, abs=0.1)
    assert found.downbeats["beatsPerBar"] == 3
    assert [found.beats[b][0] for b in found.bar_beats][:3] == pytest.approx([0.2, 1.4, 2.6], abs=0.001)


@pytest.mark.parametrize("accents", [[0.7, 0.7, 0.7, 0.7], [0.9, 0.6, 0.9, 0.6]], ids=["flat", "on-1-and-3"])
def test_ambiguous_bars_are_unknown(accents: list[float]) -> None:
    """Beats without a bar-length accent pattern: the tempo is found, the bars are not guessed."""
    y = np.zeros(12 * SR, np.float32)
    for k in range(24):
        _kick(y, 0.25 + k * 0.5, accents[k % 4])
    found = audio.analyze_signal(y)
    assert found.tempo["bpm"] == pytest.approx(120, abs=0.1)
    assert found.downbeats["beatsPerBar"] is None and found.bar_beats == []
    assert "reason" in found.downbeats


def test_given_beats_per_bar() -> None:
    y = np.zeros(12 * SR, np.float32)
    for k in range(24):
        _kick(y, 0.25 + k * 0.5, 0.9 if k % 2 == 0 else 0.6)
    found = audio.analyze_signal(y, beats_per_bar=2)
    assert found.downbeats["beatsPerBar"] == 2
    assert found.beats[found.bar_beats[0]][0] == pytest.approx(0.25, abs=0.001)


def test_onset_at_the_first_sample() -> None:
    y = np.zeros(4 * SR, np.float32)
    for t in (0.0, 1.0, 2.0):
        _click(y, t)
    assert [round(t, 4) for t, _ in audio.analyze_signal(y).onsets] == [0.0, 1.0, 2.0]


# -- files ----------------------------------------------------------------------------------------


def _write_wav(path: Path, y: np.ndarray, rate: int = 48000, layout: str = "mono") -> Path:
    with av.open(str(path), "w") as out:
        stream = out.add_stream("pcm_s16le", rate=rate, layout=layout)
        channels = 2 if layout == "stereo" else 1
        data = np.clip(y * 32767, -32768, 32767).astype(np.int16)
        data = np.repeat(data[None, :], channels, axis=0).T.reshape(1, -1) if channels == 2 else data[None, :]
        frame = av.AudioFrame.from_ndarray(data, format="s16", layout=layout)
        frame.sample_rate = rate
        frame.pts = 0
        for packet in stream.encode(frame):
            out.mux(packet)
        for packet in stream.encode(None):
            out.mux(packet)
    return path


def test_loudness_of_a_known_tone(tmp_path: Path) -> None:
    """A 1 kHz tone at -20 dBFS: -23.0 LUFS (BS.1770: 0 dBFS at 1 kHz reads -3.01), -20 dBTP, range 0."""
    rate = 48000
    y = (0.1 * np.sin(2 * np.pi * 1000 * np.arange(10 * rate) / rate)).astype(np.float32)
    res = _result(_run(_write_wav(tmp_path / "tone.wav", y, rate), tmp_path / "analysis"))
    loud = res["loudness"]
    assert loud["integrated"] == pytest.approx(-23.0, abs=0.3)
    assert loud["truePeakDb"] == pytest.approx(-20.0, abs=0.3)
    assert loud["range"] == pytest.approx(0.0, abs=0.5)
    assert max(loud["momentary"][5:]) == pytest.approx(-23.0, abs=0.3)


def test_ebur128_is_available() -> None:
    """The loudness meter is FFmpeg's ebur128 filter in PyAV's bundled FFmpeg (checked on every CI platform)."""
    graph = av.filter.Graph()
    assert graph.add("ebur128", "metadata=1:peak=true") is not None


def test_audio_only_file(tmp_path: Path) -> None:
    rate = 44100
    y = np.zeros(6 * rate, np.float32)
    beats = [0.5 + k * 0.5 for k in range(11)]
    for t in beats:
        s = int(t * rate)
        y[s : s + 441] += 0.8 * np.sin(2 * np.pi * 1000 * np.arange(441) / rate)
    res = _result(_run(_write_wav(tmp_path / "beat.wav", y, rate, "stereo"), tmp_path / "analysis"))
    assert res["audioStartMs"] == 0
    assert [o["ms"] for o in res["onsets"]] == pytest.approx([t * 1000 for t in beats], abs=0.5)
    assert all("frame" not in o for o in res["onsets"])
    assert res["markers"] == {}
    assert res["tempo"]["bpm"] == pytest.approx(120, abs=0.1)


def test_media_without_audio(tmp_path: Path) -> None:
    path = tmp_path / "silent.webm"
    with av.open(str(path), "w") as out:
        stream = out.add_stream("libvpx-vp9", rate=25)
        stream.width, stream.height, stream.pix_fmt = 64, 64, "yuv420p"
        for i in range(10):
            frame = av.VideoFrame.from_ndarray(np.zeros((64, 64, 3), np.uint8), format="rgb24")
            frame.pts = i
            for packet in stream.encode(frame):
                out.mux(packet)
        for packet in stream.encode(None):
            out.mux(packet)
    snap = _run(path, tmp_path / "analysis")
    assert snap["state"] == "failed" and snap["error"]["code"] == "E_MEDIA_NO_AUDIO"


@pytest.mark.parametrize(
    "params",
    [
        {"startBpm": 10},
        {"tightness": 0},
        {"onsetDelta": 2},
        {"beatsPerBar": 1},
        {"beatsPerBar": 3.5},
        {"beatsPerBar": True},
    ],
)
def test_bad_params(params: dict[str, Any]) -> None:
    with pytest.raises(AulveError) as e:
        audio.KIND.validate({**audio.DEFAULTS, **params})  # type: ignore[misc]
    assert e.value.code == "E_TASK_BAD_PARAMS"
