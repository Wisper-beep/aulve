"""Conformance with spec/frame-address/cases.json (shared with the TypeScript parser)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from aulve_engine.errors import AulveError
from aulve_engine.frameaddr import (
    MediaContext,
    create_timeline,
    format_frame,
    format_resolved,
    resolve_address,
)

SPEC_PATH = Path(__file__).resolve().parents[2] / "spec" / "frame-address" / "cases.json"
SPEC: dict[str, Any] = json.loads(SPEC_PATH.read_text(encoding="utf-8"))


def _media(timeline: str, markers: str | None = None) -> MediaContext:
    tl = create_timeline(SPEC["timelines"][timeline])
    return MediaContext(tl, SPEC["markerSets"][markers] if markers else None)


def _case_id(case: dict[str, Any]) -> str:
    return f"{case['input']!r}@{case.get('timeline', '-')}"


@pytest.mark.parametrize("case", SPEC["cases"], ids=_case_id)
def test_case(case: dict[str, Any]) -> None:
    media = _media(case["timeline"], case.get("markers")) if "timeline" in case else None
    by_id = {k: _media(v["timeline"], v.get("markers")) for k, v in case.get("media", {}).items()}

    if "error" in case:
        with pytest.raises(AulveError) as info:
            resolve_address(case["input"], media, by_id)
        assert info.value.code == case["error"]
        assert info.value.hint, "errors carry a hint"
        return

    r = resolve_address(case["input"], media, by_id)
    assert (r.start, r.end) == (case["start"], case["end"])
    assert r.frames == case.get("frames")
    assert r.media_id == case.get("mediaId")
    assert format_resolved(r) == case["canonical"]
    again = resolve_address(format_resolved(r), media, by_id)
    assert (again.start, again.end) == (r.start, r.end)


@pytest.mark.parametrize("case", SPEC["format"], ids=lambda c: f"#{c['frame']}@{c['timeline']}")
def test_format(case: dict[str, Any]) -> None:
    assert format_frame(create_timeline(SPEC["timelines"][case["timeline"]]), case["frame"]) == case["expect"]


def test_ntsc_round_trip() -> None:
    tl = create_timeline({"kind": "cfr", "fps": [30000, 1001], "frameCount": 5000})
    media = MediaContext(tl)
    for i in range(5000):
        assert resolve_address(format_frame(tl, i), media).start == i


def test_non_ascii_digits_are_rejected() -> None:
    tl = create_timeline({"kind": "cfr", "fps": [30, 1], "frameCount": 300})
    with pytest.raises(AulveError) as info:
        resolve_address("#١٢", MediaContext(tl))  # Arabic-Indic digits
    assert info.value.code == "E_SYNTAX"
