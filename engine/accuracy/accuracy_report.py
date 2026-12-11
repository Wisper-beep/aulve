"""Accuracy report for the analyses (docs/01-DESIGN.md section 7.1): a development tool, not part of the app.

    npm run accuracy        (synthetic: accuracy_report.py synthetic accuracy-output/synthetic)
    npm run accuracy:real   (real: accuracy_report.py real accuracy-output/real --cache accuracy-output/cache)

``synthetic`` writes the M2 synthetic set (``aulve_engine.synth``), runs every analysis on it and
measures each result against the truth the clips were made with. ``real`` downloads the clips listed
in ``real-video.json`` (checked by sha256), runs scan and the edit style analysis, and measures cuts,
transitions and shot lengths against the labelled truth; it also reads the CC0 music in
``engine/tests/data/real-music``. Both write ``report.json`` and ``report.md`` to the output folder.

The targets are those of section 7.1. They are reported, not enforced: the engine tests enforce the
synthetic ones, and the real ones are what the analyses are calibrated against.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import statistics
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

from aulve_engine import __version__, media, synth, tasks
from aulve_engine import analyses as _analyses  # noqa: F401 - registers the analyses
from aulve_engine.frameaddr import MediaContext, create_timeline, format_frame, resolve_address

HERE = Path(__file__).resolve().parent
MANIFEST = HERE / "real-video.json"
MUSIC = HERE.parent / "tests" / "data" / "real-music"
USER_AGENT = "aulve-accuracy-check/0.1 (generic dev client)"
#: A measured event this many frames from a truth event matches it (section 7.1: real cuts +-1 frame).
CUT_TOLERANCE = 1
#: A measured transition overlapping a truth transition widened by this many frames matches it.
TRANSITION_SLACK = 2


# -- scoring (pure functions; tested in engine/tests/test_accuracy_scoring.py) --------------------


def match_events(
    measured: list[int], truth: list[int], tolerance: int
) -> tuple[list[tuple[int, int]], list[int], list[int]]:
    """One-to-one matches of measured to truth frames within ``tolerance``, nearest pairs first.
    Returns (pairs as (truth, measured), unmatched truth, unmatched measured)."""
    pairs = sorted(
        ((abs(m - t), t, m) for t in truth for m in measured if abs(m - t) <= tolerance), key=lambda p: (p[0], p[1])
    )
    used_t: set[int] = set()
    used_m: set[int] = set()
    out = []
    for _, t, m in pairs:
        if t not in used_t and m not in used_m:
            used_t.add(t)
            used_m.add(m)
            out.append((t, m))
    return sorted(out), [t for t in truth if t not in used_t], [m for m in measured if m not in used_m]


def _overlaps(a: dict[str, int], b: dict[str, int], slack: int = 0) -> bool:
    return a["start"] <= b["end"] + slack and b["start"] <= a["end"] + slack


def score_cuts(measured: list[int], truth: dict[str, Any]) -> dict[str, Any]:
    """Cut recall and precision against the certain cuts. A measured cut matching an uncertain cut
    counts neither way; one at a truth transition is a false cut, listed apart."""
    certain = list(truth["cuts"])
    pairs, missed, extra = match_events(measured, certain, CUT_TOLERANCE)
    uncertain = [u["frame"] for u in truth.get("uncertainCuts", [])]
    _, _, extra = match_events(extra, uncertain, CUT_TOLERANCE)
    transitions = list(truth.get("transitions", [])) + list(truth.get("uncertainTransitions", []))
    at_transition = [
        m for m in extra if any(_overlaps({"start": m, "end": m}, t, TRANSITION_SLACK) for t in transitions)
    ]
    false = [m for m in extra if m not in at_transition]
    judged = len(pairs) + len(extra)
    return {
        "truth": len(certain),
        "found": len(pairs),
        "recall": len(pairs) / len(certain) if certain else None,
        "precision": len(pairs) / judged if judged else None,
        "missed": missed,
        "falseAtTransition": at_transition,
        "false": false,
        "offsets": [m - t for t, m in pairs],
    }


def score_transitions(measured: list[dict[str, Any]], truth: dict[str, Any]) -> dict[str, Any]:
    """Transitions between shots (not the ``edge`` ones) found by an overlapping measured one."""
    scored = [t for t in truth.get("transitions", []) if not t.get("edge")]
    every = list(truth.get("transitions", [])) + list(truth.get("uncertainTransitions", []))
    found, kind_wrong, fragments = [], [], 0
    for t in scored:
        hits = [m for m in measured if _overlaps(m, t, TRANSITION_SLACK)]
        if hits:
            found.append(t)
            fragments += len(hits) - 1
            if not any(m["kind"] == t["kind"] or (m["kind"] == "black" and t["kind"] == "fade") for m in hits):
                kind_wrong.append(
                    {"start": t["start"], "end": t["end"], "truth": t["kind"], "measured": hits[0]["kind"]}
                )
    false = [
        {"kind": m["kind"], "start": m["start"], "end": m["end"]}
        for m in measured
        if not any(_overlaps(m, t, TRANSITION_SLACK) for t in every)
    ]
    return {
        "truth": len(scored),
        "found": len(found),
        "recall": len(found) / len(scored) if scored else None,
        "missed": [{"kind": t["kind"], "start": t["start"], "end": t["end"]} for t in scored if t not in found],
        "kindWrong": kind_wrong,
        "fragments": fragments,
        "false": false,
    }


def truth_shots(truth: dict[str, Any]) -> tuple[int, int]:
    """Shot count from the truth: certain boundaries + 1, and the most with every uncertain boundary."""
    boundaries = len(truth["cuts"]) + sum(1 for t in truth.get("transitions", []) if not t.get("edge"))
    unsure = len(truth.get("uncertainCuts", [])) + len(truth.get("uncertainTransitions", []))
    return boundaries + 1, boundaries + 1 + unsure


# -- running analyses -----------------------------------------------------------------------------


class Runner:
    """One task runner for a whole report, so results are cached across kinds (sync reuses scan)."""

    def __init__(self) -> None:
        self.runner = tasks.TaskRunner(lambda _u: None, workers=2)

    def run(self, kind: str, clip: Path, out: Path, params: dict[str, Any] | None = None) -> dict[str, Any]:
        snap = self.runner.start(kind, str(clip), str(out), params, meta={"media": "m1"})
        while snap["state"] in ("queued", "running"):
            time.sleep(0.02)
            snap = self.runner.status(snap["taskId"])
        if snap["state"] != "done":
            raise RuntimeError(f"{kind} on {clip.name}: {snap.get('error')}")
        return json.loads(Path(snap["result"]["file"]).read_text(encoding="utf-8"))

    def close(self) -> None:
        self.runner.shutdown()


def _metric(name: str, target: str, value: str, ok: bool | None, detail: Any = None) -> dict[str, Any]:
    return {"name": name, "target": target, "value": value, "meetsTarget": ok, "detail": detail}


def _fmt(x: float | None, digits: int = 2) -> str:
    return "—" if x is None else f"{x:.{digits}f}"


# -- synthetic ------------------------------------------------------------------------------------


def run_synthetic(out: Path) -> dict[str, Any]:
    clips = out / "clips"
    if (clips / "index.json").is_file():
        truths = {n: json.loads((clips / f"{n}.truth.json").read_text("utf-8")) for n in synth.analysis_clips()}
    else:
        truths = synth.make_analysis_clips(clips)
    analysis = clips / "analysis"
    r = Runner()
    metrics: list[dict[str, Any]] = []
    try:
        scan_names = sorted(n for n in truths if n.startswith("scan-"))
        sync_names = sorted(n for n in truths if n.startswith("sync-"))
        beat_names = sorted(n for n in truths if n.startswith("beat-"))

        # Hard cuts, flashes, transitions.
        exact, ends, rows = 0, [], []
        for n in scan_names:
            t, res = truths[n], r.run("scan", clips / n, analysis)
            cuts = [c["frame"] for c in res["cuts"]]
            flashes = [(f["start"], f["end"]) for f in res["flashes"]]
            ok = cuts == t["cuts"] and flashes == [(f["start"], f["end"]) for f in t["flashes"]]
            exact += ok
            for kind, key in (("dissolve", "dissolves"), ("fade", "fades")):
                got = [x for x in res["transitions"] if x["kind"] == kind]
                for g, w in zip(got, t[key], strict=False):
                    ends += [abs(g["start"] - w["start"]), abs(g["end"] - w["end"])]
            rows.append({"clip": n, "cuts": cuts, "truthCuts": t["cuts"], "exact": ok})
        metrics.append(
            _metric(
                "Hard cuts and flashes",
                "frame-exact",
                f"{exact}/{len(scan_names)} clips exact",
                exact == len(scan_names),
                rows,
            )
        )
        metrics.append(
            _metric(
                "Dissolve and fade ends",
                "reported (not in the table)",
                f"largest error {max(ends, default=0)} frames",
                None,
            )
        )

        # Frame addresses and frame times.
        worst_ms, bad_addr, checked = 0.0, 0, 0
        for n in scan_names + sync_names:
            t = truths[n]
            summary = media.analyze_basic(clips / n, analysis)
            tl = create_timeline(json.loads(Path(summary["files"]["timeline"]).read_text("utf-8"))["timeline"])
            ctx = MediaContext(tl)
            for i in range(tl.count):
                worst_ms = max(worst_ms, abs(float(tl.time_of(i)) * 1000 - t["frameTimesMs"][i]))
                bad_addr += resolve_address(format_frame(tl, i), ctx).start != i
                checked += 1
        metrics.append(
            _metric(
                "Frame addresses and times",
                "exact",
                f"{checked} frames: {bad_addr} addresses off, largest time error {worst_ms:.4f} ms",
                bad_addr == 0 and worst_ms < 1e-3,
            )
        )

        # Onsets: the onsets clip and the impacts of the sync clips.
        errors: list[float] = []
        counts_ok = True
        for n in ["onsets.webm", *sync_names]:
            t, res = truths[n], r.run("audio", clips / n, analysis)
            want = sorted(o["ms"] for o in t["onsets"])
            got = sorted(o["ms"] for o in res["onsets"])
            counts_ok &= len(got) == len(want)
            pairs, _, _ = match_events([round(g * 1000) for g in got], [round(w * 1000) for w in want], 10_000)
            errors += [abs(m - w) / 1000 for w, m in pairs]
        worst = max(errors, default=0.0)
        metrics.append(
            _metric(
                "Audio onsets",
                "±1 frame or ±10 ms, whichever is stricter",
                f"{len(errors)} onsets, largest error {worst:.2f} ms, median {statistics.median(errors):.2f} ms",
                counts_ok and worst <= 10.0,
            )
        )

        # Tempo and beats.
        bpm_rows, beat_err = [], []
        for n in beat_names:
            t, res = truths[n], r.run("audio", clips / n, analysis)
            want = t["beat"]["bpm"]
            got = res["tempo"]["bpm"]
            bpm_rows.append(
                {
                    "clip": n,
                    "truth": want,
                    "measured": got,
                    "errorPct": None if got is None else abs(got - want) / want * 100,
                }
            )
            pairs, _, _ = match_events(
                [round(b["ms"]) for b in res["beats"]], [round(b) for b in t["beat"]["beatsMs"]], 60
            )
            beat_err += [abs(m - w) for w, m in pairs]
        worst_pct = max((b["errorPct"] if b["errorPct"] is not None else 100.0) for b in bpm_rows)
        metrics.append(_metric("BPM", "error ≤ 1%", f"largest error {worst_pct:.2f}%", worst_pct <= 1.0, bpm_rows))
        metrics.append(
            _metric("Beat times", "reported", f"largest error {max(beat_err, default=0)} ms (rounded)", None)
        )

        # Sync offsets.
        worst_frames, unmeasured = 0.0, 0
        for n in sync_names:
            t, res = truths[n], r.run("sync", clips / n, analysis)
            events = {e["frame"]: e for e in res["events"]}
            for imp in t["impacts"]:
                e = events.get(imp["frame"])
                if e is None or not e.get("sound"):
                    unmeasured += 1
                    continue
                worst_frames = max(
                    worst_frames, abs(e["sound"]["offsetMs"] - (imp["audioMs"] - imp["visualMs"])) / e["frameMs"]
                )
        metrics.append(
            _metric(
                "Sync offsets",
                "within 0.5 frame of the offset made",
                f"largest error {worst_frames:.3f} frames"
                + (f", {unmeasured} impacts not measured" if unmeasured else ""),
                worst_frames <= 0.5 and unmeasured == 0,
            )
        )

        # Edit style: shot count and average shot length.
        style_rows = []
        for n in scan_names:
            t, res = truths[n], r.run("style", clips / n, analysis, {"music": False})
            s = res["summary"]
            truth_asl = s["durationS"] / len(t["shots"])
            style_rows.append(
                {
                    "clip": n,
                    "shots": s["shots"],
                    "truthShots": len(t["shots"]),
                    "aslErrorS": abs(s["averageShotS"] - truth_asl),
                }
            )
        shots_ok = all(x["shots"] == x["truthShots"] for x in style_rows)
        metrics.append(
            _metric(
                "Edit style: shots and average shot length",
                "reported",
                f"shot counts {'all right' if shots_ok else 'differ'}, "
                f"largest ASL error {max(x['aslErrorS'] for x in style_rows):.3f} s",
                None,
                style_rows,
            )
        )

        # Region tracking.
        track_rows = []
        for n in ("motion-30.webm", "motion-60.webm"):
            t = truths[n]
            w, h = t["size"]
            for k, block in enumerate(t["blocks"]):
                res = r.run("track", clips / n, out / "track", {"label": "m1@", "box": block["boxes"][0]})
                centre = [
                    max(abs(f["cx"] - (b[0] + b[2] / 2) * w), abs(f["cy"] - (b[1] + b[3] / 2) * h))
                    for f in res["measured"]["frames"]
                    for b in [block["boxes"][f["frame"]]]
                ]
                x = res["fitted"]["properties"]["x"]
                track_rows.append(
                    {
                        "clip": n,
                        "block": k,
                        "easing": block["easing"]["type"],
                        "medianPx": statistics.median(centre),
                        "maxPx": max(centre),
                        "suggestedX": x[0].get("suggested") if x else None,
                    }
                )
        metrics.append(
            _metric(
                "Region tracking (centre)",
                "reported",
                f"median ≤ {max(x['medianPx'] for x in track_rows):.2f} px, "
                f"largest {max(x['maxPx'] for x in track_rows):.2f} px",
                None,
                track_rows,
            )
        )
    finally:
        r.close()
    return {"kind": "synthetic", "clips": sorted(truths), "metrics": metrics}


# -- real -----------------------------------------------------------------------------------------


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def fetch(clip: dict[str, Any], cache: Path, offline: bool) -> tuple[Path | None, str | None]:
    """The clip's file in the cache, downloaded if missing. Returns (path, problem)."""
    src = clip["source"]
    path = cache / clip["file"]
    if not path.is_file():
        if offline:
            return None, "not in the cache (offline)"
        cache.mkdir(parents=True, exist_ok=True)
        part = path.with_name(path.name + ".part")
        req = urllib.request.Request(src["url"], headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=60) as resp, part.open("wb") as f:
                shutil.copyfileobj(resp, f)
        except OSError as e:
            part.unlink(missing_ok=True)
            return None, f"download failed: {e}"
        part.replace(path)
    digest = _sha256(path)
    if digest != src["sha256"]:
        return (
            None,
            f"sha256 is {digest}, not {src['sha256']}: "
            "the file changed upstream, so the truth's frame numbers may not apply",
        )
    return path, None


def run_real(out: Path, cache: Path, offline: bool) -> dict[str, Any]:
    manifest = json.loads(MANIFEST.read_text("utf-8"))
    r = Runner()
    clips: list[dict[str, Any]] = []
    try:
        for clip in manifest["clips"]:
            row: dict[str, Any] = {
                "id": clip["id"],
                "file": clip["file"],
                "kind": clip["kind"],
                "heldOut": clip["heldOut"],
                "source": clip["source"],
            }
            path, problem = fetch(clip, cache, offline)
            if path is None:
                row["skipped"] = problem
                clips.append(row)
                continue
            truth = clip["truth"]
            scan = r.run("scan", path, out / "analysis")
            style = r.run("style", path, out / "analysis")
            low, high = truth_shots(truth)
            s = style["summary"]
            row.update(
                frames=len(scan["motion"]["values"]),
                truthFrames=clip["frames"],
                reviewed=truth["reviewed"],
                labelledBy=truth["labelledBy"],
                cuts=score_cuts([c["frame"] for c in scan["cuts"]], truth),
                transitions=score_transitions(scan["transitions"], truth),
                shots={
                    "measured": s["shots"],
                    "truth": [low, high],
                    "measuredAverageS": s["averageShotS"],
                    "truthAverageS": [s["durationS"] / high, s["durationS"] / low],
                },
                music={"bpm": s["bpm"], "cutsOnBeatShare": s["cutsOnBeatShare"], "chanceShare": s["chanceShare"]},
            )
            clips.append(row)

        music = []
        about = json.loads((MUSIC / "music.json").read_text("utf-8"))
        for fx in about["fixtures"]:
            res = r.run("audio", MUSIC / fx["file"], out / "analysis-music")
            got = res["tempo"]["bpm"]
            truth_bpm = (fx.get("truth") or {}).get("bpm")
            entry: dict[str, Any] = {
                "file": fx["file"],
                "bpm": got,
                "reason": res["tempo"].get("reason"),
                "truthBpm": truth_bpm,
            }
            ref = (fx.get("reference") or {}).get("tempo")
            entry["librosaBpm"] = ref
            if truth_bpm and got:
                ratio = got / truth_bpm
                entry["errorPct"] = abs(got - truth_bpm) / truth_bpm * 100
                entry["octave"] = next(
                    (name for name, k in (("double", 2), ("half", 0.5)) if abs(ratio - k) < 0.04), None
                )
            music.append(entry)
    finally:
        r.close()

    metrics: list[dict[str, Any]] = []
    for label, held in (("calibration clips", False), ("held-out clips", True)):
        scored = [c for c in clips if "cuts" in c and c["heldOut"] == held]
        if not scored:
            continue
        found = sum(c["cuts"]["found"] for c in scored)
        total = sum(c["cuts"]["truth"] for c in scored)
        judged = sum(c["cuts"]["found"] + len(c["cuts"]["false"]) + len(c["cuts"]["falseAtTransition"]) for c in scored)
        t_found = sum(c["transitions"]["found"] for c in scored)
        t_total = sum(c["transitions"]["truth"] for c in scored)
        t_false = sum(len(c["transitions"]["false"]) for c in scored)
        metrics += [
            _metric(
                f"Hard cuts: recall ({label})",
                "≥ 95%, ±1 frame",
                f"{found}/{total} = {found / total:.0%}" if total else "—",
                found / total >= 0.95 if total else None,
            ),
            _metric(
                f"Hard cuts: precision ({label})",
                "reported",
                f"{found}/{judged} = {found / judged:.0%}" if judged else "—",
                None,
            ),
            _metric(
                f"Transitions found ({label})",
                "reported",
                f"{t_found}/{t_total}, {t_false} false" if t_total else f"none to find, {t_false} false",
                None,
            ),
        ]
    with_truth = [m for m in music if m["truthBpm"]]
    for m in with_truth:
        metrics.append(
            _metric(
                f"BPM: {m['file']}",
                "error ≤ 2%; double and half tempo marked",
                "unknown (no steady beat claimed)"
                if m["bpm"] is None
                else f"{m['bpm']:.1f} vs {m['truthBpm']:g} ({m['errorPct']:.1f}%)",
                None if m["bpm"] is None else m["errorPct"] <= 2.0,
            )
        )
    return {
        "kind": "real",
        "truthStatus": "labelled by Claude from a frame-by-frame review; not yet checked by a person",
        "clips": clips,
        "music": music,
        "metrics": metrics,
    }


# -- output ---------------------------------------------------------------------------------------


def _markdown(report: dict[str, Any]) -> str:
    lines = [f"# Aulve accuracy report: {report['kind']}", "", f"Engine {report['engine']}, {report['when']}.", ""]
    if report["kind"] == "real":
        lines += [f"Truth: {report['truthStatus']}.", ""]
    lines += ["| Item | Target | Result | Meets target |", "|---|---|---|---|"]
    for m in report["metrics"]:
        mark = {True: "yes", False: "**no**", None: "—"}[m["meetsTarget"]]
        lines.append(f"| {m['name']} | {m['target']} | {m['value']} | {mark} |")
    if report["kind"] == "real":
        for c in report["clips"]:
            role = "held out (not used to tune scan)" if c["heldOut"] else "calibration (looked at while tuning scan)"
            lines += [
                "",
                f"## {c['id']}",
                "",
                f"{c['kind']}; {role}. {c['source']['attribution']}, {c['source']['license']}.",
            ]
            if "skipped" in c:
                lines += ["", f"Skipped: {c['skipped']}."]
                continue
            cu, tr, sh = c["cuts"], c["transitions"], c["shots"]
            lines += [
                "",
                f"- Cuts: {cu['found']}/{cu['truth']} found; missed {cu['missed'] or 'none'}; "
                f"false {cu['false'] or 'none'}; false at a transition {cu['falseAtTransition'] or 'none'}.",
                f"- Transitions: {tr['found']}/{tr['truth']} found, {tr['fragments']} extra pieces; "
                f"missed {[(t['kind'], t['start'], t['end']) for t in tr['missed']] or 'none'}; "
                f"false {[(t['kind'], t['start'], t['end']) for t in tr['false']] or 'none'}; "
                f"kind wrong {[(t['truth'], t['measured'], t['start']) for t in tr['kindWrong']] or 'none'}.",
                f"- Shots: {sh['measured']} measured, truth {sh['truth'][0]}"
                + (f"–{sh['truth'][1]}" if sh["truth"][1] != sh["truth"][0] else "")
                + f"; average shot {sh['measuredAverageS']:.2f} s, "
                f"truth {_fmt(sh['truthAverageS'][0])}–{_fmt(sh['truthAverageS'][1])} s.",
                f"- Music: BPM {_fmt(c['music']['bpm'], 1)}, cuts on a beat {_fmt(c['music']['cutsOnBeatShare'])} "
                f"(chance {_fmt(c['music']['chanceShare'])}). No truth for these.",
            ]
        lines += [
            "",
            "## Music (CC0 excerpts in engine/tests/data/real-music)",
            "",
            "| File | BPM | librosa 1.0.1 | Truth |",
            "|---|---|---|---|",
        ]
        for m in report["music"]:
            got = _fmt(m["bpm"], 1) if m["bpm"] is not None else f"unknown ({m['reason']})"
            lines.append(f"| {m['file']} | {got} | {_fmt(m['librosaBpm'], 1)} | {m['truthBpm'] or '—'} |")
    else:
        for m in report["metrics"]:
            if isinstance(m["detail"], list) and m["detail"]:
                keys = list(m["detail"][0])
                lines += ["", f"### {m['name']}", "", "| " + " | ".join(keys) + " |", "|" + "---|" * len(keys)]
                for row in m["detail"]:
                    cells = [f"{v:.3f}" if isinstance(v, float) else str(v) for v in row.values()]
                    lines.append("| " + " | ".join(cells) + " |")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8")
    p = argparse.ArgumentParser(prog="accuracy_report", description=__doc__.split("\n\n")[0])
    sub = p.add_subparsers(dest="set", required=True)
    s = sub.add_parser("synthetic", help="the synthetic set against its truth")
    s.add_argument("out")
    rl = sub.add_parser("real", help="real clips against labelled truth (downloads the clips)")
    rl.add_argument("out")
    rl.add_argument("--cache", required=True, help="folder for the downloaded clips")
    rl.add_argument("--offline", action="store_true", help="use only clips already in the cache")
    args = p.parse_args(argv)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    report = run_synthetic(out) if args.set == "synthetic" else run_real(out, Path(args.cache), args.offline)
    report = {"engine": __version__, "when": time.strftime("%Y-%m-%d %H:%M:%S %z"), **report}
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1, allow_nan=False) + "\n", "utf-8")
    (out / "report.md").write_text(_markdown(report), "utf-8")
    for m in report["metrics"]:
        mark = {True: "ok", False: "MISS", None: "--"}[m["meetsTarget"]]
        print(f"[{mark:>4}] {m['name']}: {m['value']}")
    print(f"report: {out / 'report.md'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
