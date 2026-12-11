"""Scoring rules of the accuracy report (engine/accuracy/accuracy_report.py), on small hand-made cases."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "accuracy"))

import accuracy_report as ar  # noqa: E402


def test_events_match_one_to_one_nearest_first() -> None:
    pairs, missed, extra = ar.match_events([10, 11, 30], [10, 12, 50], tolerance=1)
    assert pairs == [(10, 10), (12, 11)]
    assert missed == [50] and extra == [30]


def test_cut_scores() -> None:
    truth = {
        "cuts": [100, 200, 300],
        "uncertainCuts": [{"frame": 400, "why": ""}],
        "transitions": [{"kind": "dissolve", "start": 500, "end": 520}],
    }
    s = ar.score_cuts([101, 200, 401, 499, 700], truth)
    assert (s["found"], s["truth"]) == (2, 3)
    assert s["missed"] == [300]
    assert s["falseAtTransition"] == [499] and s["false"] == [700]
    assert s["precision"] == 2 / 4  # the cut on the uncertain one counts neither way
    assert s["offsets"] == [1, 0]


def test_transition_scores() -> None:
    truth = {
        "cuts": [],
        "transitions": [
            {"kind": "fade", "start": 10, "end": 30},
            {"kind": "dissolve", "start": 100, "end": 120},
            {"kind": "fade", "start": 0, "end": 5, "edge": True},
            {"kind": "dissolve", "start": 200, "end": 210},
        ],
        "uncertainTransitions": [{"kind": "fade", "start": 300, "end": 320}],
    }
    measured = [
        {"kind": "black", "start": 12, "end": 20},
        {"kind": "dissolve", "start": 21, "end": 31},
        {"kind": "fade", "start": 118, "end": 125},
        {"kind": "fade", "start": 0, "end": 3},
        {"kind": "dissolve", "start": 305, "end": 310},
        {"kind": "dissolve", "start": 400, "end": 410},
    ]
    s = ar.score_transitions(measured, truth)
    assert (s["found"], s["truth"]) == (2, 3)  # the edge fade is not scored
    assert s["fragments"] == 1
    assert s["missed"] == [{"kind": "dissolve", "start": 200, "end": 210}]
    assert s["kindWrong"] == [{"start": 100, "end": 120, "truth": "dissolve", "measured": "fade"}]
    assert s["false"] == [{"kind": "dissolve", "start": 400, "end": 410}]


def test_truth_shots() -> None:
    truth = {
        "cuts": [1, 2],
        "uncertainCuts": [{"frame": 3}],
        "transitions": [{"kind": "fade", "start": 5, "end": 9}, {"kind": "fade", "start": 0, "end": 1, "edge": True}],
        "uncertainTransitions": [],
    }
    assert ar.truth_shots(truth) == (4, 5)
