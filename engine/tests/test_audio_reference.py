"""The ported rhythm functions (analyses/rhythm.py) against librosa 1.0.1 itself, on built signals and
the real-music fixtures. librosa is not an engine dependency: these tests run with

    npm run test:engine:reference      (uv run --with librosa==1.0.1 pytest tests/test_audio_reference.py)

and are skipped otherwise. A port that drifts from librosa fails here before it shows up in results.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

librosa = pytest.importorskip("librosa")

from aulve_engine.analyses import rhythm  # noqa: E402

DATA = Path(__file__).parent / "data" / "real-music"
SR = rhythm.SR


def _decode(path: Path) -> np.ndarray:
    import av

    with av.open(str(path)) as c:
        rs = av.AudioResampler(format="flt", layout="mono", rate=SR)
        out: list[np.ndarray] = []
        for frame in c.decode(c.streams.audio[0]):
            out += [o.to_ndarray().reshape(-1) for o in rs.resample(frame)]
        out += [o.to_ndarray().reshape(-1) for o in rs.resample(None)]
    return np.concatenate(out)


def _built() -> np.ndarray:
    rng = np.random.default_rng(3)
    y = np.zeros(10 * SR, np.float32)
    n = int(0.15 * SR)
    t = np.arange(n) / SR
    kick = (np.sin(2 * np.pi * np.cumsum(50 + 90 * np.exp(-t / 0.03)) / SR) * np.exp(-t / 0.06)).astype(np.float32)
    for k in range(19):
        s = int((0.3 + k * 0.5 + rng.normal(0, 0.005)) * SR)
        y[s : s + n] += kick * (0.9 if k % 4 == 0 else 0.6)
    return y + (0.01 * rng.standard_normal(len(y))).astype(np.float32)


SIGNALS = {"built": _built} | {p.stem: (lambda p=p: _decode(p)) for p in sorted(DATA.glob("*.opus"))}


def test_reference_version() -> None:
    assert librosa.__version__ == "1.0.1", "the port follows librosa 1.0.1; check rhythm.py against the new version"


@pytest.mark.parametrize("name", list(SIGNALS))
def test_port_matches_librosa(name: str) -> None:
    y = SIGNALS[name]()
    mel = rhythm.mel_power(y)
    ref_mel = librosa.feature.melspectrogram(y=y, sr=SR)
    assert mel.shape == ref_mel.shape
    np.testing.assert_allclose(mel, ref_mel, rtol=1e-3, atol=1e-6 * float(ref_mel.max()))

    db = rhythm.power_to_db(mel)
    env = rhythm.onset_strength(db)
    ref_env = librosa.onset.onset_strength(y=y, sr=SR)
    np.testing.assert_allclose(env, ref_env, atol=1e-3 * float(ref_env.max()))
    assert rhythm.onset_detect(env).tolist() == librosa.onset.onset_detect(onset_envelope=ref_env, sr=SR).tolist()

    env_beat = rhythm.onset_strength(db, aggregate=np.median)
    ref_beat_env = librosa.onset.onset_strength(y=y, sr=SR, aggregate=np.median)
    bpm = rhythm.tempo(env_beat)[0]
    ref_bpm = float(np.atleast_1d(librosa.feature.tempo(onset_envelope=ref_beat_env, sr=SR))[0])
    assert bpm == pytest.approx(ref_bpm, rel=1e-9)
    _, ref_beats = librosa.beat.beat_track(onset_envelope=ref_beat_env, sr=SR, bpm=ref_bpm)
    assert rhythm.beat_track(env_beat, bpm).tolist() == ref_beats.tolist()
