"""Link downloads: names, error mapping, the PyAV merge, and a whole download from a local web server (no internet)."""

from __future__ import annotations

import functools
import http.server
import importlib.metadata
import threading
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import av
import pytest

from aulve_engine import fetch, synth
from aulve_engine.errors import AulveError


@pytest.fixture(scope="module")
def clip(tmp_path_factory: pytest.TempPathFactory) -> Path:
    folder = tmp_path_factory.mktemp("fetch-clips")
    path = folder / "cfr30.webm"
    synth.make_clip(path, synth.STANDARD_CLIPS["cfr30.webm"])
    return path


def _streams(path: Path) -> list[tuple[str, str, int]]:
    """(type, codec, packets) per stream."""
    with av.open(str(path)) as c:
        counts = {s.index: 0 for s in c.streams}
        for packet in c.demux():
            if packet.dts is not None:
                counts[packet.stream.index] += 1
        return [(s.type, s.codec_context.name, counts[s.index]) for s in c.streams]


def _split(source: Path, kind: str, target: Path) -> Path:
    """Copy one stream type out of ``source``, like a site serving video and audio separately."""
    with av.open(str(source)) as src, av.open(str(target), "w") as out:
        stream = next(s for s in src.streams if s.type == kind)
        dst = out.add_stream_from_template(stream)
        for packet in src.demux(stream):
            if packet.dts is None:
                continue
            packet.stream = dst
            out.mux(packet)
    return target


def test_ejs_matches_the_version_yt_dlp_expects() -> None:
    # yt-dlp pins its YouTube challenge scripts exactly; a mismatch breaks YouTube quietly.
    wanted = next(
        r.split(";")[0].split("==")[1].strip()
        for r in importlib.metadata.requires("yt-dlp") or []
        if r.startswith("yt-dlp-ejs==") and "default" in r
    )
    assert importlib.metadata.version("yt-dlp-ejs") == wanted


def test_format_spec_limits_height_and_prefers_h264() -> None:
    spec = fetch.format_spec(720)
    assert spec.startswith("bv[height<=720][vcodec^=avc1]+ba")
    assert spec.endswith("/bv+ba/b")
    assert "height" not in fetch.format_spec(None)


@pytest.mark.parametrize(
    ("title", "expected"),
    [
        ("Me at the zoo", "Me at the zoo"),
        ('a/b\\c:d*e?f"g<h>i|j', "a b c d e f g h i j"),
        ("  trailing dots... ", "trailing dots"),
        ("CON", "CON_"),
        ("", "fallback"),
        ("中文 标题：测试", "中文 标题：测试"),
        ("x" * 120, "x" * 80),
    ],
)
def test_safe_name(title: str, expected: str) -> None:
    assert fetch.safe_name(title, "fallback") == expected


@pytest.mark.parametrize(
    ("message", "code"),
    [
        ("ERROR: Unsupported URL: https://example.com/", "E_FETCH_UNSUPPORTED"),
        ("ERROR: [youtube] x: Private video. Sign in if you've been granted access", "E_FETCH_UNAVAILABLE"),
        ("ERROR: [vimeo] 1: The web client only works when logged-in. Use --cookies", "E_FETCH_LOGIN"),
        ("ERROR: [Douyin] 77149: Fresh cookies (not necessarily logged in) are needed", "E_FETCH_BLOCKED"),
        ("ERROR: [BiliBili] 1: This video may be deleted or geo-restricted.", "E_FETCH_GEO"),
        ("ERROR: Unable to download webpage: <urlopen error [Errno 11001] getaddrinfo failed>", "E_FETCH_NETWORK"),
        ("ERROR: unable to download video data: HTTP Error 403: Forbidden", "E_FETCH_FORBIDDEN"),
        ("ERROR: This video is DRM protected", "E_FETCH_DRM"),
        ("ERROR: something new", "E_FETCH_FAILED"),
    ],
)
def test_map_error(message: str, code: str) -> None:
    error = fetch.map_error(message)
    assert error.code == code
    assert not error.message.startswith("ERROR")
    assert error.hint


@pytest.mark.parametrize(
    ("video", "audio", "ext"),
    [
        ("h264", "aac", "mp4"),
        ("av1", "opus", "mp4"),
        ("vp9", "opus", "webm"),
        ("vp9", "aac", "mkv"),
        ("hevc", None, "mp4"),
        (None, "aac", "m4a"),
        (None, "opus", "webm"),
    ],
)
def test_container_for(video: str | None, audio: str | None, ext: str) -> None:
    assert fetch._container_for(video, audio) == ext


def test_remux_joins_separate_video_and_audio(clip: Path, tmp_path: Path) -> None:
    video = _split(clip, "video", tmp_path / "v.f1.webm")
    audio = _split(clip, "audio", tmp_path / "a.f2.webm")
    out = fetch.remux([video, audio], tmp_path / "joined")
    assert out.name == "joined.webm"
    assert _streams(out) == _streams(clip)


def test_remux_is_repeatable(clip: Path, tmp_path: Path) -> None:
    first = fetch.remux([clip], tmp_path / "one")
    second = fetch.remux([clip], tmp_path / "two")
    assert first.read_bytes() == second.read_bytes()


def test_remux_keeps_a_single_file_with_both_streams(clip: Path, tmp_path: Path) -> None:
    out = fetch.remux([clip], tmp_path / "copy")
    assert _streams(out) == _streams(clip)


def test_rejects_non_web_links(tmp_path: Path) -> None:
    with pytest.raises(AulveError) as info:
        fetch.fetch_url("file:///etc/passwd", tmp_path, emit=lambda _e: None)
    assert info.value.code == "E_FETCH_BAD_URL"


@pytest.fixture()
def server(clip: Path) -> Iterator[str]:
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(clip.parent))
    handler.log_message = lambda *_a: None  # type: ignore[attr-defined]
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}"
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_downloads_a_direct_link(server: str, clip: Path, tmp_path: Path) -> None:
    events: list[dict[str, Any]] = []
    result = fetch.fetch_url(f"{server}/{clip.name}", tmp_path / "job", emit=events.append)
    out = Path(result["path"])
    assert out.parent == tmp_path / "job"
    assert out.suffix == ".webm"
    assert _streams(out) == _streams(clip)
    assert [p.name for p in out.parent.iterdir()] == [out.name]  # parts are removed
    phases = [e["phase"] for e in events]
    assert phases[0] == "resolving"
    assert "downloading" in phases
    assert phases[-1] == "merging"
    assert result["site"] == "Generic"


def test_missing_page_is_reported(server: str, tmp_path: Path) -> None:
    with pytest.raises(AulveError) as info:
        fetch.fetch_url(f"{server}/missing.webm", tmp_path / "job", emit=lambda _e: None)
    assert info.value.code in ("E_FETCH_UNAVAILABLE", "E_FETCH_FAILED")
