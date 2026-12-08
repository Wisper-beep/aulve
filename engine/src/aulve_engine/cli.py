"""Command line entry point. Stdout is always JSON; logs go to stderr."""

from __future__ import annotations

import argparse
import json
import sys
from fractions import Fraction
from typing import Any

from . import __version__
from .errors import AulveError
from .frameaddr import CfrTimeline, MediaContext, resolve_address
from .health import health


def _print_json(data: Any) -> None:
    sys.stdout.write(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    sys.stdout.flush()


def _parse_fps(text: str) -> tuple[int, int]:
    value = Fraction(text)  # accepts "30", "30000/1001", "29.97" (exact decimal)
    if value <= 0:
        raise argparse.ArgumentTypeError("fps must be positive")
    return value.numerator, value.denominator


def _fetch(args: argparse.Namespace) -> int:
    """One JSON object per line: progress events, then {"event": "done"} or {"event": "error"}."""
    import contextlib

    from .fetch import fetch_url

    out = sys.stdout

    def emit(event: dict[str, Any]) -> None:
        out.write(json.dumps(event, ensure_ascii=False) + "\n")
        out.flush()

    try:
        # Anything yt-dlp prints goes to stderr, so stdout stays JSON.
        with contextlib.redirect_stdout(sys.stderr):
            result = fetch_url(
                args.url, args.out, emit=emit, max_height=args.max_height or None, node=args.node, proxy=args.proxy
            )
        emit({"event": "done", "result": result})
        return 0
    except AulveError as e:
        emit({"event": "error", "error": e.to_json()})
        return 2


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8")

    parser = argparse.ArgumentParser(prog="aulve-engine", description="Aulve analysis engine")
    parser.add_argument("--version", action="version", version=__version__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("health", help="print a health report")
    sub.add_parser("serve", help="serve JSON-RPC 2.0 over stdio (used by the desktop app)")
    resolve = sub.add_parser("resolve", help="resolve a frame address on a constant frame rate timeline")
    resolve.add_argument("address")
    resolve.add_argument("--fps", type=_parse_fps, required=True, help="e.g. 30 or 30000/1001")
    resolve.add_argument("--frames", type=int, required=True, help="frame count")
    analyze = sub.add_parser("analyze", help="probe a media file and build its frame timeline")
    analyze.add_argument("path")
    analyze.add_argument("--out", required=True, help="analysis folder (results go to <out>/<fingerprint>/)")
    synth_cmd = sub.add_parser("synth", help="write synthetic test clips with truth files (VP9/Opus WebM)")
    synth_cmd.add_argument("folder")
    synth_cmd.add_argument(
        "--set",
        choices=["standard", "analysis"],
        default="standard",
        help="standard: the M1 clips the app tests use; analysis: the M2 set the analyses are measured against",
    )
    synth_cmd.add_argument("--only", nargs="+", metavar="NAME", help="with --set analysis: just these clips")
    fetch = sub.add_parser("fetch", help="download a video from a web page link (prints JSON lines)")
    fetch.add_argument("url")
    fetch.add_argument("--out", required=True, help="folder for the download")
    fetch.add_argument("--max-height", type=int, default=1080, help="highest video height; 0 for no limit")
    fetch.add_argument("--node", help="JavaScript runtime for YouTube (a Node 22+ executable)")
    fetch.add_argument("--proxy", help="e.g. http://127.0.0.1:7890 (default: the system proxy)")

    args = parser.parse_args(argv)

    if args.command == "health":
        _print_json(health())
        return 0
    if args.command == "serve":
        from .rpc import RpcServer

        return RpcServer().serve()
    if args.command == "resolve":
        try:
            timeline = CfrTimeline(args.fps, args.frames)
            _print_json(resolve_address(args.address, MediaContext(timeline)).to_json())
            return 0
        except AulveError as e:
            _print_json({"error": e.to_json()})
            return 2
    if args.command == "analyze":
        from .media import analyze_basic

        try:
            _print_json(analyze_basic(args.path, args.out))
            return 0
        except AulveError as e:
            _print_json({"error": e.to_json()})
            return 2
    if args.command == "fetch":
        return _fetch(args)
    if args.command == "synth":
        from . import synth

        if args.set == "analysis":
            known = synth.analysis_clips()
            unknown = [n for n in args.only or [] if n not in known]
            if unknown:
                parser.error(f"unknown clip {unknown[0]}; the set has: {', '.join(known)}")
            truths = synth.make_analysis_clips(args.folder, args.only)
            _print_json({name: {"frames": t["frames"], "truth": f"{name}.truth.json"} for name, t in truths.items()})
        else:
            _print_json(synth.make_standard_clips(args.folder))
        return 0
    parser.error(f"unknown command {args.command}")
    return 2
