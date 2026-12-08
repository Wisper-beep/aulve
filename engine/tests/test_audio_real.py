"""``audio`` on excerpts of real recordings (CC0, tests/data/real-music, rebuilt by make_fixtures.py)
against librosa 1.0.1's results on the same excerpts and, where a recording states it, its true tempo.

Agreement with librosa uses the usual tolerances of beat and onset evaluation (MIREX): a beat
matches within 70 ms, an onset within 50 ms. Our times are attacks, librosa's are frame times that
lag them by 5-28 ms, so the tolerances also absorb that. Hard cases must give the true tempo or none.
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from aulve_engine import tasks
from aulve_engine.analyses import audio  # noqa: F401 - registers audio

DATA = Path(__file__).parent / "data" / "real-music"
FIXTURES = {f["file"]: f for f in json.loads((DATA / "music.json").read_text("utf-8"))["fixtures"]}


def f_measure(est: list[float], ref: list[float], tol: float) -> float:
    """One-to-one matches within tol (greedy, nearest first)."""
    if not est or not ref:
        return 1.0 if not est and not ref else 0.0
    e = np.array(est)
    used: set[int] = set()
    hits = 0
    for r in ref:
        for j in np.argsort(np.abs(e - r)):
            if abs(e[j] - r) > tol:
                break
            if int(j) not in used:
                used.add(int(j))
                hits += 1
                break
    p, q = hits / len(est), hits / len(ref)
    return 2 * p * q / (p + q) if hits else 0.0


@pytest.fixture(scope="module")
def results(tmp_path_factory: pytest.TempPathFactory) -> dict[str, dict[str, Any]]:
    out_dir = tmp_path_factory.mktemp("real-music")
    runner = tasks.TaskRunner(lambda _s: None, workers=2)
    try:
        snaps = {name: runner.start("audio", str(DATA / name), str(out_dir / name)) for name in FIXTURES}
        out: dict[str, dict[str, Any]] = {}
        for name, snap in snaps.items():
            while snap["state"] in ("queued", "running"):
                time.sleep(0.02)
                snap = runner.status(snap["taskId"])
            assert snap["state"] == "done", (name, snap.get("error"))
            out[name] = json.loads(Path(snap["result"]["file"]).read_text("utf-8"))
        return out
    finally:
        runner.shutdown()


def test_fixtures_are_cc0_with_sources() -> None:
    for fixture in FIXTURES.values():
        assert fixture["source"]["license"] == "CC0"
        assert fixture["source"]["page"].startswith("https://commons.wikimedia.org/")
        assert len(fixture["source"]["sha1"]) == 40
        assert (DATA / fixture["file"]).is_file()


@pytest.mark.parametrize("name", [n for n, f in FIXTURES.items() if f["expect"] == "beat"])
def test_steady_beat_agrees_with_librosa(results: dict[str, Any], name: str) -> None:
    res, ref = results[name], FIXTURES[name]["reference"]
    beats = [b["ms"] / 1000 for b in res["beats"]]
    assert res["tempo"]["bpm"] is not None, res["tempo"]
    assert f_measure(beats, ref["beatsS"], 0.07) >= 0.9
    assert res["tempo"]["bpm"] == pytest.approx(ref["beatFitBpm"], rel=0.02)


@pytest.mark.parametrize("name", list(FIXTURES))
def test_onsets_agree_with_librosa(results: dict[str, Any], name: str) -> None:
    res, ref = results[name], FIXTURES[name]["reference"]
    assert f_measure([o["ms"] / 1000 for o in res["onsets"]], ref["onsetsS"], 0.05) >= 0.85


@pytest.mark.parametrize("name", [n for n, f in FIXTURES.items() if f["expect"] == "unknown-or-truth"])
def test_hard_cases_give_the_truth_or_nothing(results: dict[str, Any], name: str) -> None:
    res, truth = results[name], FIXTURES[name]["truth"]["bpm"]
    if res["tempo"]["bpm"] is not None:
        assert res["tempo"]["bpm"] == pytest.approx(truth, rel=0.02), res["tempo"]
    else:
        assert res["beats"] == [] and res["bars"] == [] and res["tempo"]["reason"]


@pytest.mark.parametrize("name", [n for n, f in FIXTURES.items() if f["expect"] == "rubato"])
def test_free_tempo_is_not_confident(results: dict[str, Any], name: str) -> None:
    tempo = results[name]["tempo"]
    assert tempo["bpm"] is None or tempo["confidence"] < 0.6, tempo
