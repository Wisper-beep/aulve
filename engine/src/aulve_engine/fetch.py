"""Download a video from a web page link into one local file.

yt-dlp (Unlicense) finds and downloads the streams for 1000+ sites. Many sites
serve video and audio as separate streams; yt-dlp would merge them with an
FFmpeg executable, which Aulve does not ship (docs/02-REFERENCES.md section 4),
so each stream is downloaded on its own and PyAV, already used for analysis,
copies the packets into one file without re-encoding.

YouTube needs a JavaScript runtime to solve its player challenges; the desktop
app passes its own executable (Electron run as Node) with ``node``.

Progress goes to ``emit`` as small dicts; the CLI prints them as JSON lines.
"""

from __future__ import annotations

import heapq
import re
import sys
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import av

from .errors import AulveError

Emit = Callable[[dict[str, Any]], None]

# Windows refuses these as file names, with or without an extension.
_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}


def format_spec(max_height: int | None) -> str:
    """yt-dlp format selection: H.264 + AAC first (plays everywhere), then VP9/AV1 + Opus, then anything."""
    h = f"[height<={max_height}]" if max_height else ""
    no_drc = "[format_id!$=-drc]"  # YouTube's dynamic-range-compressed audio copies
    return "/".join(
        [
            f"bv{h}[vcodec^=avc1]+ba{no_drc}[acodec^=mp4a]",
            f"bv{h}[vcodec~='^(vp0?9|av01)']+ba{no_drc}[acodec=opus]",
            f"bv{h}+ba",
            f"b{h}",
            "bv+ba",
            "b",
        ]
    )


def safe_name(title: str | None, fallback: str) -> str:
    """A file name (without extension) that works on Windows, macOS and Linux."""
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f\x7f]', " ", title or "")
    name = re.sub(r"\s+", " ", name).strip(" .")
    if len(name) > 80:
        name = name[:80].rstrip(" .")
    if name.split(".")[0].upper() in _RESERVED:
        name = f"{name}_"
    return name or fallback


def map_error(message: str) -> AulveError:
    """Turn a yt-dlp error message into an Aulve error with a hint the person can act on."""
    text = re.sub(r"\x1b\[[0-9;]*m", "", message).strip()
    text = re.sub(r"^ERROR:\s*", "", text)
    low = text.lower()

    def has(*words: str) -> bool:
        return any(w in low for w in words)

    if has("unsupported url"):
        return AulveError(
            "E_FETCH_UNSUPPORTED", f"This link is not supported: {text}", "Paste the link of a single video page."
        )
    if has("drm"):
        return AulveError(
            "E_FETCH_DRM", f"The video is DRM protected: {text}", "DRM-protected videos cannot be downloaded."
        )
    if has("private video", "video unavailable", "has been removed", "does not exist", "http error 404", "not found"):
        return AulveError(
            "E_FETCH_UNAVAILABLE",
            f"The video is not available: {text}",
            "Check that the video can be played in a browser.",
        )
    # Douyin: the video is public, yet yt-dlp's request for its details is blocked. yt-dlp words this
    # as "fresh cookies needed", but cookies alone do not help: the site wants a request signature
    # its own web page computes (see docs/03-TODO-DOUYIN.md). Saying "needs an account" would be wrong.
    if has("fresh cookies", "not necessarily logged in"):
        return AulveError(
            "E_FETCH_BLOCKED",
            f"The site blocked the request for the video (no sign-in needed): {text}",
            "Aulve cannot download from this site yet; save the video another way for now.",
        )
    if has("sign in", "log in", "login", "cookies", "authentication", "members-only", "premium"):
        return AulveError(
            "E_FETCH_LOGIN",
            f"The site needs a signed-in account: {text}",
            "Videos that need an account cannot be downloaded yet.",
        )
    if has("geo", "your country", "your region", "not available in"):
        return AulveError(
            "E_FETCH_GEO", f"The video is blocked in this region: {text}", "Try a proxy in another region."
        )
    if has("http error 403", "http error 412", "http error 567"):
        return AulveError(
            "E_FETCH_FORBIDDEN",
            f"The site refused the download: {text}",
            "Some sites only serve viewers in certain regions or block downloaders; try another network or proxy.",
        )
    if has(
        "timed out",
        "urlopen error",
        "getaddrinfo",
        "name or service not known",
        "nodename nor servname",
        "temporary failure in name resolution",
        "connection",
        "network",
        "ssl",
        "proxy",
        "unable to download webpage",
        "errno 11001",
    ):
        return AulveError(
            "E_FETCH_NETWORK", f"Could not reach the site: {text}", "Check the network connection, or set a proxy."
        )
    return AulveError("E_FETCH_FAILED", f"The download failed: {text}", "The site may have changed; try again later.")


class _Logger:
    """yt-dlp messages go to stderr (the app's engine log); stdout carries JSON only."""

    def debug(self, msg: str) -> None:
        if not msg.startswith("[debug] "):
            print(msg, file=sys.stderr)

    def info(self, msg: str) -> None:
        print(msg, file=sys.stderr)

    def warning(self, msg: str) -> None:
        print(f"WARNING: {msg}", file=sys.stderr)

    def error(self, msg: str) -> None:
        print(msg, file=sys.stderr)


class _Progress:
    """Adds up the bytes of every stream into one figure, at most five reports a second."""

    def __init__(self, emit: Emit, expected: list[int | None]) -> None:
        self.emit = emit
        self.expected = expected
        self.done = [0] * len(expected)
        self.last = 0.0

    def hook(self, part: int) -> Callable[[dict[str, Any]], None]:
        def on_progress(d: dict[str, Any]) -> None:
            status = d.get("status")
            if status not in ("downloading", "finished"):
                return
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            if total:
                self.expected[part] = int(total)
            self.done[part] = int(d.get("downloaded_bytes") or total or 0)
            now = time.monotonic()
            if status == "downloading" and now - self.last < 0.2:
                return
            self.last = now
            known = all(e for e in self.expected)
            self.emit(
                {
                    "event": "progress",
                    "phase": "downloading",
                    "part": part + 1,
                    "parts": len(self.expected),
                    "downloaded": sum(self.done),
                    "total": sum(e or 0 for e in self.expected) if known else None,
                    "speed": d.get("speed"),
                    "eta": d.get("eta"),
                }
            )

        return on_progress


def _container_for(video: str | None, audio: str | None) -> str:
    """File extension that holds these codecs and that Aulve's player reads."""
    if video is None:
        return {"aac": "m4a", "mp3": "mp3", "opus": "webm", "vorbis": "webm"}.get(audio or "", "mkv")
    if video in ("h264", "hevc", "av1") and audio in (None, "aac", "mp3", "opus"):
        return "mp4"
    if video in ("vp8", "vp9", "av1") and audio in (None, "opus", "vorbis"):
        return "webm"
    return "mkv"


def remux(parts: list[Path], out_base: Path) -> Path:
    """Copy the first video and first audio stream found in ``parts`` into one file, without re-encoding."""
    inputs = [av.open(str(p)) for p in parts]
    try:
        video = next(((c, s) for c in inputs for s in c.streams.video), None)
        audio = next(((c, s) for c in inputs for s in c.streams.audio), None)
        if video is None and audio is None:
            raise AulveError(
                "E_FETCH_NO_MEDIA",
                "The download has no video or audio stream",
                "The site may have changed; try again later.",
            )
        ext = _container_for(
            video[1].codec_context.name if video else None, audio[1].codec_context.name if audio else None
        )
        out_path = Path(f"{out_base}.{ext}")
        chosen = [x for x in (video, audio) if x is not None]
        # bitexact: no random IDs or muxer version, so the same video downloaded twice is the same file
        # (and the same fingerprint, which import uses to spot duplicates).
        with av.open(str(out_path), "w", container_options={"fflags": "+bitexact"}) as out:
            targets = {id(s): out.add_stream_from_template(s) for _, s in chosen}

            def packets(container: Any) -> Iterator[tuple[float, int, Any]]:
                streams = [s for c, s in chosen if c is container]
                for n, packet in enumerate(container.demux(*streams)):
                    if packet.dts is None:  # flush packets at the end of a stream
                        continue
                    yield float(packet.dts * packet.time_base), n, packet

            # Interleave by time when the streams come from separate files.
            containers = list({id(c): c for c, _ in chosen}.values())
            for _, _, packet in heapq.merge(*(packets(c) for c in containers), key=lambda x: x[0]):
                packet.stream = targets[id(packet.stream)]
                out.mux(packet)
        return out_path
    finally:
        for c in inputs:
            c.close()


def fetch_url(
    url: str,
    out_dir: str | Path,
    *,
    emit: Emit,
    max_height: int | None = 1080,
    node: str | None = None,
    proxy: str | None = None,
) -> dict[str, Any]:
    """Download the video at ``url`` into ``out_dir`` as one file; returns its path and what the site said about it."""
    url = url.strip()
    if not re.match(r"^https?://\S+$", url, re.IGNORECASE):
        raise AulveError(
            "E_FETCH_BAD_URL", f"Not a web link: {url!r}", "Paste a link that starts with http:// or https://."
        )
    from yt_dlp import YoutubeDL
    from yt_dlp.utils import DownloadError

    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    base: dict[str, Any] = {
        "quiet": True,
        "noprogress": True,
        "noplaylist": True,
        "logger": _Logger(),
        "paths": {"home": str(out), "temp": str(out)},
        "outtmpl": {"default": "%(id).60B.f%(format_id)s.%(ext)s"},
        "windowsfilenames": True,
        "socket_timeout": 30,
        "retries": 3,
        "fragment_retries": 5,
        "concurrent_fragment_downloads": 4,
        "overwrites": True,
        "continuedl": False,
        "updatetime": False,
        "fixup": "never",  # fixups need FFmpeg; remux() rewrites the container anyway
        "js_runtimes": {"node": {"path": node}} if node else {"deno": {}, "node": {}},
    }
    if proxy:
        base["proxy"] = proxy

    emit({"event": "progress", "phase": "resolving"})
    files: list[Path] = []
    current = [0]
    progress: _Progress | None = None

    def on_progress(d: dict[str, Any]) -> None:
        if progress is not None:
            progress.hook(current[0])(d)

    try:
        # One session for finding and downloading: sites like YouTube tie the stream URLs to it.
        with YoutubeDL({**base, "format": format_spec(max_height), "progress_hooks": [on_progress]}) as ydl:
            info = ydl.extract_info(url, download=False)
            if not info:
                raise AulveError(
                    "E_FETCH_FAILED", "The site returned nothing for this link", "Check the link in a browser."
                )
            if info.get("_type") == "playlist":
                raise AulveError(
                    "E_FETCH_PLAYLIST", "The link is a playlist or channel", "Paste the link of a single video."
                )
            if info.get("is_live") or info.get("live_status") in ("is_live", "is_upcoming"):
                raise AulveError("E_FETCH_LIVE", "The link is a live stream", "Download it after the stream has ended.")

            formats: list[dict[str, Any]] = info.get("requested_formats") or [info]
            title = info.get("title") or info.get("id") or "video"
            progress = _Progress(emit, [f.get("filesize") or f.get("filesize_approx") for f in formats])
            emit(
                {
                    "event": "progress",
                    "phase": "downloading",
                    "title": title,
                    "parts": len(formats),
                    "downloaded": 0,
                    "total": None,
                }
            )
            # What yt-dlp does for each selected format, minus the FFmpeg merge.
            for part, fmt in enumerate(formats):
                current[0] = part
                one = {k: v for k, v in info.items() if k != "requested_formats"}
                one.update(fmt)
                ydl.process_info(one)
                path = one.get("filepath")
                if not path or not Path(path).exists():
                    raise AulveError(
                        "E_FETCH_FAILED",
                        f"yt-dlp reported no file for format {fmt.get('format_id')}",
                        "Try again later.",
                    )
                files.append(Path(path))
    except DownloadError as e:
        raise map_error(str(e)) from e

    emit({"event": "progress", "phase": "merging"})
    final = remux(files, out / safe_name(title, str(info.get("id") or "video")))
    for f in files:
        if f != final:
            f.unlink(missing_ok=True)
    return {
        "path": str(final),
        "title": title,
        "id": info.get("id"),
        "site": info.get("extractor_key"),
        "url": info.get("webpage_url") or url,
        "duration": info.get("duration"),
        "width": info.get("width"),
        "height": info.get("height"),
    }
