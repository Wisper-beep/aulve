"""Probe, frame timeline and fingerprint against synthetic clips with known truth."""

from __future__ import annotations

import json
import shutil
from fractions import Fraction
from pathlib import Path
from typing import Any

import pytest

from aulve_engine import media, synth
from aulve_engine.errors import AulveError
from aulve_engine.frameaddr import MediaContext, create_timeline, format_frame, resolve_address

SPEC = json.loads((Path(__file__).resolve().parents[2] / "spec" / "frame-address" / "cases.json").read_text("utf-8"))


@pytest.fixture(scope="module")
def clips(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, dict[str, dict[str, Any]]]:
    folder = tmp_path_factory.mktemp("clips") / "素材 测试"
    return folder, synth.make_standard_clips(folder)


def _timeline(folder: Path, name: str) -> dict[str, Any]:
    summary = media.analyze_basic(folder / name, folder / "analysis" / name)
    return json.loads(Path(summary["files"]["timeline"]).read_text("utf-8"))


def _frame_times_ms(tl: dict[str, Any]) -> list[float]:
    t = create_timeline(tl["timeline"])
    return [float(t.time_of(i) * 1000) for i in range(t.count)]


@pytest.mark.parametrize("name", list(synth.STANDARD_CLIPS))
def test_timeline_matches_truth(clips: tuple[Path, dict[str, Any]], name: str) -> None:
    folder, truths = clips
    truth = truths[name]
    tl = _timeline(folder, name)
    assert tl["frameCount"] == truth["frames"]
    # WebM stores milliseconds, so each frame time is within 1 ms of the truth.
    for got, want in zip(_frame_times_ms(tl), truth["frameTimesMs"], strict=True):
        assert abs(got - want) <= 1.0
    assert tl["origin"]["pts"] * Fraction(*tl["origin"]["timebase"]) * 1000 == truth["startMs"]


def test_cfr_detection(clips: tuple[Path, dict[str, Any]]) -> None:
    folder, _ = clips
    assert _timeline(folder, "cfr30.webm")["timeline"] == {"kind": "cfr", "fps": [30, 1], "frameCount": 90}
    assert _timeline(folder, "ntsc.webm")["timeline"] == {"kind": "cfr", "fps": [30000, 1001], "frameCount": 120}
    assert _timeline(folder, "offset.webm")["timeline"]["kind"] == "cfr"
    vfr = _timeline(folder, "vfr.webm")
    assert vfr["vfr"] is True and vfr["timeline"]["kind"] == "pts"


def test_vfr_clip_resolves_like_the_spec(clips: tuple[Path, dict[str, Any]]) -> None:
    """The real VFR clip and the hand-written spec timeline give the same frame addresses."""
    folder, _ = clips
    real = MediaContext(create_timeline(_timeline(folder, "vfr.webm")["timeline"]))
    spec = MediaContext(create_timeline(SPEC["timelines"]["vfr_gap"]))
    for addr in ["01s00f", "00s05f", "#7", "2.55s", "2.56s", "1.2s", "3.12s", "-12f"]:
        assert resolve_address(addr, real).start == resolve_address(addr, spec).start, addr
    assert [format_frame(real.timeline, i) for i in range(12)] == [format_frame(spec.timeline, i) for i in range(12)]


def test_probe_reports_streams(clips: tuple[Path, dict[str, Any]]) -> None:
    folder, _ = clips
    p = media.probe(folder / "cfr30.webm")
    assert p["format"].startswith("matroska")
    video = p["streams"][p["video"]]
    assert (video["codec"], video["width"], video["height"]) == ("vp9", 320, 180)
    audio = p["streams"][p["audio"]]
    assert (audio["codec"], audio["sample_rate"], audio["channels"]) == ("opus", 48000, 1)


def test_cache_and_fingerprint(clips: tuple[Path, dict[str, Any]], tmp_path: Path) -> None:
    folder, _ = clips
    out = tmp_path / "analysis"
    first = media.analyze_basic(folder / "ntsc.webm", out)
    assert first["cached"] is False
    assert media.analyze_basic(folder / "ntsc.webm", out)["cached"] is True

    moved = tmp_path / "renamed copy.webm"
    shutil.copy(folder / "ntsc.webm", moved)
    assert media.fingerprint(moved) == first["fingerprint"]
    assert media.fingerprint(folder / "cfr30.webm") != first["fingerprint"]

    # A cache written by an older analysis version is rebuilt.
    timeline_file = Path(first["files"]["timeline"])
    data = json.loads(timeline_file.read_text("utf-8"))
    data["analysisVersion"] = 0
    timeline_file.write_text(json.dumps(data), "utf-8")
    assert media.analyze_basic(moved, out)["cached"] is False


def test_errors(tmp_path: Path) -> None:
    with pytest.raises(AulveError) as info:
        media.probe(tmp_path / "missing.mp4")
    assert info.value.code == "E_MEDIA_NOT_FOUND"
    junk = tmp_path / "junk.mp4"
    junk.write_bytes(b"not a video" * 100)
    with pytest.raises(AulveError) as info:
        media.probe(junk)
    assert info.value.code == "E_MEDIA_UNREADABLE"


def test_peaks_find_the_clicks(clips: tuple[Path, dict[str, Any]], tmp_path: Path) -> None:
    import numpy as np

    folder, truths = clips
    result = media.analyze_peaks(folder / "cfr30.webm", tmp_path)
    assert result["cached"] is False
    assert result["count"] == 300 and result["sampleRate"] == 48000
    pairs = np.frombuffer(Path(result["files"]["data"]).read_bytes(), np.int8).reshape(-1, 2)
    loud = [int(i) for i in np.where(pairs[:, 1] > 50)[0]]
    expected = [round(c["timeMs"] / 10) for c in truths["cfr30.webm"]["clicks"]]
    assert len(loud) == len(expected)
    for got, want in zip(loud, expected, strict=True):
        assert abs(got - want) <= 1
    assert media.analyze_peaks(folder / "cfr30.webm", tmp_path)["cached"] is True
    with pytest.raises(AulveError) as info:
        media.analyze_peaks(folder / "ntsc.webm", tmp_path)
    assert info.value.code == "E_MEDIA_NO_AUDIO"
