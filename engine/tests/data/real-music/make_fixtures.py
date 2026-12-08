"""Rebuild the real-music fixtures: excerpts of CC0 recordings from Wikimedia Commons, with librosa's
results on each excerpt as the reference (docs/01-DESIGN.md section 7.1).

    uv run --project engine --with "librosa==1.0.1" python engine/tests/data/real-music/make_fixtures.py <originals>

<originals> holds the files named in SOURCES below, downloaded from their ``url`` (checked against
``sha1``). Each excerpt is decoded, mixed to mono, cut and written as Opus at 64 kbit/s; librosa then
runs on the written file (as decoded by the engine), so the reference and the engine see the same
samples. music.json lists the sources, licenses, excerpts, reference results and, where a recording
states it, the true tempo.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from typing import Any

import av
import numpy as np

HERE = Path(__file__).resolve().parent
RATE = 48000
REFERENCE = "librosa 1.0.1"

#: name -> source and excerpt. ``expect``: "beat" (a steady beat: the engine's beats must agree with
#: librosa's), "unknown-or-truth" (a hard case: the true tempo or none, never a confident wrong one),
#: "rubato" (a piano recording with free tempo: no tempo, or one with low confidence).
SOURCES: dict[str, dict[str, Any]] = {
    "flute-loop-104bpm": {
        "file": "pack-3-flute-mood-1-loop-1-104bpm.wav",
        "title": "File:Pack-3 Flute Mood 1 Loop 1 104BPM.wav",
        "start": 0.0,
        "length": None,  # the whole loop: 9.2308 s, 16 beats at 104 BPM
        "expect": "unknown-or-truth",
        "truth": {"bpm": 104.0, "source": "the file's title; its length is exactly 16 beats at 104 BPM"},
    },
    "techno-funk": {
        "file": "sonatema-the-techno-funk-man.wav",
        "title": "File:Sonatema - The Techno Funk Man.wav",
        "start": 60.0,
        "length": 20.0,
        "expect": "beat",
    },
    "drop-beat": {
        "file": "drop-makani-beat-supersaax-on-the-beat.wav",
        "title": "File:DROP MAKANI BEAT ( SUPERSAAX ON THE BEAT).wav",
        "start": 150.0,
        "length": 20.0,
        "expect": "beat",
    },
    "drum-machine": {
        "file": "marsel-minga-03-drum-machine-battle.mp3",
        "title": "File:Marsel Minga - 03 - Drum Machine Battle.mp3",
        "start": 250.0,
        "length": 20.0,
        "expect": "beat",
    },
    "techno": {
        "file": "techno-music-001.wav",
        "title": "File:Techno music 001.wav",
        "start": 60.0,
        "length": 20.0,
        "expect": "beat",
    },
    "waltz-rubato": {
        "file": "waltz-op-64-no-1-in-d-flat-major.mp3",
        "title": "File:Waltz Op. 64 no. 1 in D flat major.mp3",
        "start": 10.0,
        "length": 20.0,
        "expect": "rubato",
    },
}


def decode_mono(path: Path, rate: int) -> np.ndarray:
    with av.open(str(path)) as c:
        stream = c.streams.audio[0]
        rs = av.AudioResampler(format="flt", layout="mono", rate=rate)
        out: list[np.ndarray] = []
        for frame in c.decode(stream):
            out += [o.to_ndarray().reshape(-1) for o in rs.resample(frame)]
        out += [o.to_ndarray().reshape(-1) for o in rs.resample(None)]
    return np.concatenate(out)


def write_opus(path: Path, y: np.ndarray) -> None:
    pcm = (np.clip(y, -1, 1) * 32767).astype(np.int16)
    with av.open(str(path), "w", format="ogg") as out:
        stream = out.add_stream("libopus", rate=RATE)
        stream.layout = "mono"
        stream.bit_rate = 64000
        hop = 960
        for k in range(0, len(pcm), hop):
            chunk = pcm[k : k + hop]
            if len(chunk) < hop:
                chunk = np.pad(chunk, (0, hop - len(chunk)))
            frame = av.AudioFrame.from_ndarray(chunk.reshape(1, -1), format="s16", layout="mono")
            frame.sample_rate = RATE
            frame.pts = k
            for packet in stream.encode(frame):
                out.mux(packet)
        for packet in stream.encode(None):
            out.mux(packet)


def reference(path: Path) -> dict[str, Any]:
    import librosa  # only here: the engine does not depend on it

    from aulve_engine.analyses import rhythm

    y = decode_mono(path, rhythm.SR)
    env = librosa.onset.onset_strength(y=y, sr=rhythm.SR)
    onsets = librosa.frames_to_time(librosa.onset.onset_detect(onset_envelope=env, sr=rhythm.SR), sr=rhythm.SR)
    tempo, beats = librosa.beat.beat_track(y=y, sr=rhythm.SR)
    beat_s = librosa.frames_to_time(beats, sr=rhythm.SR)
    return {
        "tool": f"librosa {librosa.__version__}",
        "about": "librosa defaults (sr 22050, hop 512); times are frame times, which lag attacks by 5-28 ms",
        "tempo": round(float(np.atleast_1d(tempo)[0]), 3),
        "beatFitBpm": round(60.0 / float(np.polyfit(np.arange(len(beat_s)), beat_s, 1)[0]), 3)
        if len(beat_s) > 2
        else None,
        "beatsS": [round(float(t), 4) for t in beat_s],
        "onsetsS": [round(float(t), 4) for t in onsets],
    }


def main(originals: Path) -> None:
    sources = json.loads((originals / "sources.json").read_text("utf-8"))
    by_file = {s["file"]: s for s in sources}
    entries: list[dict[str, Any]] = []
    for name, spec in SOURCES.items():
        src = by_file[spec["file"]]
        original = originals / spec["file"]
        sha1 = hashlib.sha1(original.read_bytes()).hexdigest()
        if sha1 != src["sha1"]:
            raise SystemExit(f"{spec['file']}: sha1 {sha1} is not the Commons file's {src['sha1']}")
        if src["license"] != "CC0":
            raise SystemExit(f"{spec['file']}: license {src['license']!r}, the fixtures take CC0 only")
        y = decode_mono(original, RATE)
        a = int(spec["start"] * RATE)
        b = len(y) if spec["length"] is None else a + int(spec["length"] * RATE)
        out = HERE / f"{name}.opus"
        write_opus(out, y[a:b])
        entry = {
            "file": out.name,
            "expect": spec["expect"],
            "source": {k: src[k] for k in ("title", "page", "url", "sha1", "artist", "license")},
            "excerpt": {"startS": spec["start"], "lengthS": round((b - a) / RATE, 4)},
            "reference": reference(out),
        }
        if "truth" in spec:
            entry["truth"] = spec["truth"]
        entries.append(entry)
        print(name, entry["reference"]["tempo"], len(entry["reference"]["beatsS"]), "beats")
    doc = {
        "about": "CC0 recordings from Wikimedia Commons, cut by make_fixtures.py; reference results by "
        f"{REFERENCE}. Tempos without a 'truth' are librosa's and have not been checked by a person.",
        "fixtures": entries,
    }
    (HERE / "music.json").write_bytes((json.dumps(doc, ensure_ascii=False, indent=1) + "\n").encode())


if __name__ == "__main__":
    main(Path(sys.argv[1]))
