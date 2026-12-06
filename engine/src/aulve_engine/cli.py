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
    synth_cmd = sub.add_parser("synth", help="write the standard synthetic test clips (VP9/Opus WebM)")
    synth_cmd.add_argument("folder")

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
    if args.command == "synth":
        from .synth import make_standard_clips

        _print_json(make_standard_clips(args.folder))
        return 0
    parser.error(f"unknown command {args.command}")
    return 2
