"""Sound for renders: mixing, loudness, muxing and the checks of a finished render."""

from __future__ import annotations

import io
import wave
from fractions import Fraction
from pathlib import Path

import numpy as np
import pytest

from aulve_engine.encode import EncodeSpec, encode_segment
from aulve_engine.errors import AulveError
from aulve_engine.mix import SR, Sound, check_render, decode_stereo, measure, mix, mix_render, normalize

W = H = 64


def _video(path: Path, codec: str, frames: int, black_first: int = 0, alpha: bool = False) -> None:
    """A small clip: `black_first` black frames, then grey (or, with alpha, clear then opaque grey)."""
    data = b"".join(
        ((bytes([0, 0, 0, 0]) if alpha else bytes([0, 0, 0, 255])) if i < black_first else bytes([90, 90, 90, 255]))
        * (W * H)
        for i in range(frames)
    )
    spec = EncodeSpec(W, H, Fraction(30), codec, "draft", alpha)
    encode_segment(spec, frames, io.BytesIO(data), str(path), lambda e: None)


def _clicks(path: Path, seconds: float, clicks: list[float], bed: float = 0.05) -> None:
    """A mono WAV: a quiet tone with short loud clicks at the given times."""
    n = round(seconds * SR)
    x = bed * np.sin(2 * np.pi * 330 * np.arange(n) / SR)
    for c in clicks:
        p = round(c * SR)
        x[p : p + 48] = 0.9
    with wave.open(str(path), "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(SR)
        f.writeframes((x * 32767).astype("<i2").tobytes())


def _click_at(samples: np.ndarray) -> float:
    return int(np.argmax(np.abs(samples[:, 0]))) / SR


def test_mix_places_sounds_with_gain_fades_and_the_piece_end() -> None:
    ones = np.ones((SR * 2, 2), np.float32)  # 2 s of a constant
    out, placed = mix(
        [
            Sound("a", at=0.5, gain_db=-6.0206, fade_in=0.1),
            Sound("a", at=1.5, start=1.0, fade_out=0.2),  # 1 s left in the media, 0.5 s left in the piece
            Sound("a", at=3.0),  # after the piece's end
            Sound("a", at=0.0, start=2.5),  # after the media's end
        ],
        seconds=2.0,
        decode=lambda p: ones,
    )
    assert out.shape == (SR * 2, 2)
    assert np.all(out[: SR // 2] == 0)
    assert out[round(0.5 * SR), 0] < 0.01  # the fade-in starts at 0
    assert out[round(0.65 * SR), 0] == pytest.approx(0.5, abs=1e-3)  # -6 dB once faded in
    assert out[round(1.6 * SR), 0] == pytest.approx(1.5, abs=1e-3)  # both sounds
    assert out[-1, 0] == pytest.approx(0.5, abs=0.02)  # the fade-out ends where the piece ends
    assert placed[0]["plays"] == [0.5, 2.0] and placed[0]["cutByPieceEnd"] is True  # 2 s of media from 0.5 s
    assert placed[1]["plays"] == [1.5, 2.0] and placed[1]["cutByPieceEnd"] is True
    assert placed[2]["plays"] is None and "piece" in placed[2]["why"]
    assert placed[3]["plays"] is None and "media" in placed[3]["why"]


def test_loudness_meets_the_target_with_peaks_under_the_ceiling() -> None:
    t = np.arange(SR * 6) / SR
    rng = np.random.default_rng(1)
    loud = np.clip(
        0.9 * np.sin(2 * np.pi * 110 * t) * (0.6 + 0.4 * np.sin(2 * np.pi * 2 * t))
        + 0.05 * rng.standard_normal(len(t)),
        -1,
        1,
    )
    quiet = 0.03 * np.sin(2 * np.pi * 200 * t) * (np.sin(2 * np.pi * 3 * t) > 0) + np.where(
        (np.arange(len(t)) % SR) < 200, 0.6, 0.0
    )
    for x, limited in ((loud, False), (quiet, True)):
        out, report = normalize(np.stack([x, x], axis=1).astype(np.float32), -14.0)
        assert report["limited"] is limited
        assert report["reached"] is True
        assert report["after"]["integrated"] == pytest.approx(-14.0, abs=0.5)
        assert report["after"]["truePeakDb"] <= -1.0
        assert measure(out)["integrated"] == report["after"]["integrated"]
    # A few hits over near silence cannot get there: said so, and the gain is capped.
    hit = np.where(np.arange(len(t)) == SR, 0.9, 0.0) + 0.001 * np.sin(2 * np.pi * 330 * t)
    _, report = normalize(np.stack([hit, hit], axis=1).astype(np.float32), -14.0)
    assert report["reached"] is False and report["gainDb"] <= 24.0
    # Silence is left alone.
    silent, report = normalize(np.zeros((SR, 2), np.float32), -14.0)
    assert report["gainDb"] == 0.0 and not silent.any()


@pytest.mark.parametrize(("codec", "ext"), [("h264", ".mp4"), ("vp9", ".webm"), ("prores", ".mov")])
def test_mixed_sound_is_muxed_in_step_with_the_picture(tmp_path: Path, codec: str, ext: str) -> None:
    video = tmp_path / f"v{ext}"
    _video(video, codec, 60, black_first=5)
    sound = tmp_path / "clicks.wav"
    _clicks(sound, 3.0, [0.25])
    out = tmp_path / f"out{ext}"
    # The media's click at 0.25 s, placed at 0.75 s on the piece: heard at 1.0 s.
    spec = {
        "tracks": [{"path": str(sound), "at": 0.75}],
        "pieceSeconds": 2.0,
        "window": [0, 2.0],
        "loudness": {"normalize": True, "target": -14},
    }
    result = mix_render(spec, str(video), str(out))
    assert result["seconds"] == 2.0
    assert result["loudness"]["reached"] is True
    assert _click_at(decode_stereo(str(out))) == pytest.approx(1.0, abs=0.0015)
    report = check_render(str(out), alpha=False)
    assert report["frames"] == 60 and report["fps"] == "30/1"
    assert report["black"] == [{"start": 0, "end": 4, "frames": 5, "edge": True}]
    sound_report = report["sound"]
    assert sound_report["startOffsetMs"] == pytest.approx(0.0, abs=1.0)
    assert sound_report["seconds"] == pytest.approx(sound_report["videoSeconds"], abs=0.025)
    assert sound_report["integrated"] == pytest.approx(-14.0, abs=0.7)
    assert sound_report["truePeakDb"] <= -0.5  # AAC and Opus move peaks a little


def test_a_range_render_hears_its_part_of_the_piece(tmp_path: Path) -> None:
    video = tmp_path / "v.mp4"
    _video(video, "h264", 30)  # frames 15..44 of a 60-frame piece
    sound = tmp_path / "clicks.wav"
    _clicks(sound, 3.0, [1.0])
    out = tmp_path / "out.mp4"
    spec = {
        "tracks": [{"path": str(sound), "at": 0}],
        "pieceSeconds": 2.0,
        "window": [0.5, 1.5],
        "loudness": {"normalize": False},
    }
    result = mix_render(spec, str(video), str(out))
    assert result["loudness"] is None and result["seconds"] == 1.0
    assert _click_at(decode_stereo(str(out))) == pytest.approx(0.5, abs=0.0015)


def test_empty_frames_of_a_transparent_render(tmp_path: Path) -> None:
    video = tmp_path / "v.mov"
    _video(video, "prores", 20, black_first=3, alpha=True)
    report = check_render(str(video), alpha=True)
    assert report["empty"] == [{"start": 0, "end": 2, "frames": 3, "edge": True}]
    assert report["sound"] is None


def test_media_without_sound_is_named(tmp_path: Path) -> None:
    video = tmp_path / "v.mp4"
    _video(video, "h264", 5)
    with pytest.raises(AulveError) as e:
        decode_stereo(str(video))
    assert e.value.code == "E_MEDIA_NO_AUDIO"
    with pytest.raises(AulveError) as e:
        mix_render({"tracks": [], "pieceSeconds": 1.0, "window": [0.5, 2.0]}, str(video), str(tmp_path / "o.mp4"))
    assert e.value.code == "E_RENDER_OPTIONS"
