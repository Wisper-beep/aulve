"""``frames``: pictures for an agent to look at (docs/01-DESIGN.md section 7).

Three views, each a few JPEG images plus the numbers behind them, so an agent can read the numbers
first and look at a picture only when it needs to:

- ``sheet`` (contact sheet): picked frames in a grid, at most 12 per image, each labelled with its
  frame address under the frame. Frames are picked by motion (the frame budget goes where the
  picture changes, from scan's motion curve; cuts and motion peaks always get a frame), evenly, or
  at given frames. Near-duplicates of the frame before (a 64-bit dHash at most 3 bits apart) are
  dropped instead of spending a tile on them. Sizes follow Claude's image limits: the longest side
  at most ``maxEdge`` (1568 px) and about 1.15 megapixels, so an image costs at most about 1,600
  tokens; frames are never enlarged.
- ``onion``: several frames of a range laid over one picture, each moving part tinted by its time
  (blue early, red late) and outlined, over the parts that stay still. It shows the path and the
  spacing of a movement (bunched frames: slow; spread: fast). Per frame it also gives the box and
  centre of what differs from the still background, in source pixels.
- ``diff``: where the picture changes over a range (or between two frames), as a heat map over the
  first frame, with the largest changing regions as boxes (source pixels and 0-1) and their share
  of all the change.

Everything here is measured from decoded frames; nothing is guessed by a model. Frame numbers
follow the media's frame timeline, and every frame carries its frame address.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import numpy as np

from .. import media
from ..errors import AulveError
from ..frameaddr import Timeline, create_timeline, format_frame
from ..tasks import AnalysisKind, AnalysisOutput, TaskContext, register

SCHEMA = "aulve.frames/1"
VIEWS = ("sheet", "onion", "diff")
PICKS = ("auto", "motion", "even", "at")

DEFAULTS: dict[str, Any] = {
    "view": "sheet",
    "pick": "auto",  # sheet: motion; onion: even; diff: every frame of the range (or the two "at" frames)
    "start": -1,  # first frame of the range (-1: the first frame)
    "end": -1,  # last frame of the range, inclusive (-1: the last frame)
    "frames": [],  # pick "at": these frames
    "count": 0,  # frames to pick (0: 12 for a sheet, 6 for an onion)
    "maxEdge": 1568,  # longest side of an image, px
    "label": "",  # put before every address in the pictures, e.g. "m1@"
}

#: Claude's image limits: a longer side is scaled down, and so is a picture over about 1.15 MP.
MAX_AREA = 1_150_000
#: Approximate tokens of an image: width x height / 750.
TOKEN_PIXELS = 750
MAX_JPEG_BYTES = 3_750_000  # base64 of this stays under the API's 5 MB per image
SHEET_TILES = 12
MAX_FRAMES = 48
MAX_ONION = 12
#: diff decodes at most this many frames of a range (a longer range is sampled).
MAX_DIFF_FRAMES = 600
#: Frames picked closer than this to each other are decoded in one run instead of seeking.
SEEK_GAP = 48
LABEL_H = 28
GAP = 4
DUPLICATE_BITS = 3
#: onion: a pixel belongs to a frame's moving part when it differs from the still picture this much (0-255).
ONION_THRESHOLD = 28
#: diff: a pixel changes when it differs by at least this much (0-1) between two frames compared.
CHANGE_LEVEL = 0.15  # above the bleed of video compression around a moving edge (about 0.13)
#: onion: moving parts smaller than this share of the picture are left out of "parts".
PART_MIN_AREA = 0.0005
MAX_REGIONS = 8

BG = (24, 24, 24)
TEXT = (235, 235, 235)
DIM_TEXT = (160, 160, 160)


# -- picking --------------------------------------------------------------------------------------


def pick_even(start: int, end: int, count: int) -> list[int]:
    n = end - start + 1
    if count >= n:
        return list(range(start, end + 1))
    if count == 1:
        return [start + (n - 1) // 2]
    return sorted({start + round(k * (n - 1) / (count - 1)) for k in range(count)})


def pick_motion(
    start: int, end: int, count: int, motion: np.ndarray, firsts: list[tuple[int, str]]
) -> list[tuple[int, str]]:
    """Frames of start..end spread by motion: farthest-point sampling on the cumulative motion.

    ``firsts`` (frame, reason) are taken first, in that order, as long as the budget lasts. The rest
    go where the cumulative motion (plus a floor, so a still stretch still gets a frame now and then)
    is farthest from every frame already taken.
    """
    n = end - start + 1
    if count >= n:
        return [(i, "all") for i in range(start, end + 1)]
    m = np.asarray(motion[start : end + 1], np.float64)
    floor = max(0.2 * float(m.mean()), 1e-6)
    cum = np.cumsum(m + floor)
    cum -= cum[0]
    chosen: list[tuple[int, str]] = []
    taken: set[int] = set()
    for frame, reason in firsts:
        if len(chosen) >= count:
            break
        if start <= frame <= end and frame not in taken:
            chosen.append((frame, reason))
            taken.add(frame)
    dist = np.full(n, np.inf)
    for frame in taken:
        dist = np.minimum(dist, np.abs(cum - cum[frame - start]))
    while len(chosen) < count:
        k = int(np.argmax(dist))
        if not np.isfinite(dist[k]) and taken:
            break
        if dist[k] <= 0 and taken:
            break  # every frame is taken or sits where one is
        chosen.append((start + k, "motion"))
        taken.add(start + k)
        dist = np.minimum(dist, np.abs(cum - cum[k]))
    return sorted(chosen)


def dhash(rgb: np.ndarray) -> int:
    import cv2

    grey = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    small = cv2.resize(grey, (9, 8), interpolation=cv2.INTER_AREA).astype(np.int16)
    bits = (small[:, 1:] > small[:, :-1]).flatten()
    return int(sum(1 << k for k, b in enumerate(bits) if b))


def hamming(a: int, b: int) -> int:
    return bin(a ^ b).count("1")


# -- decoding -------------------------------------------------------------------------------------


def grab(
    ctx: TaskContext,
    path: Path,
    tl: dict[str, Any],
    wanted: list[int],
    size: tuple[int, int],
    share: float = 1.0,
    base: float = 0.0,
) -> dict[int, np.ndarray]:
    """RGB frames at ``size`` (w, h) for the wanted frame numbers: one seek per run of nearby frames."""
    import av

    index_of, pts_of = media.index_mapper(tl)
    wanted = sorted(set(wanted))
    runs: list[list[int]] = []
    for i in wanted:
        if runs and i - runs[-1][-1] <= SEEK_GAP:
            runs[-1].append(i)
        else:
            runs.append([i])
    out: dict[int, np.ndarray] = {}
    w, h = size
    total = max(1, len(wanted))
    try:
        with av.open(str(path)) as container:
            stream = next(
                (s for s in container.streams.video if s.index == tl.get("stream")), container.streams.video[0]
            )
            stream.thread_type = "AUTO"
            for run in runs:
                want = set(run)
                container.seek(pts_of(run[0]), stream=stream, backward=True, any_frame=False)
                for frame in container.decode(stream):
                    if frame.pts is None:
                        continue
                    i = index_of(int(frame.pts))
                    if i is None:
                        continue
                    if i in want and i not in out:
                        out[i] = frame.to_ndarray(width=w, height=h, format="rgb24")
                        ctx.progress(base + share * len(out) / total, f"frame {len(out)}/{total}")
                    if i >= run[-1]:
                        break
    except av.FFmpegError as e:
        raise AulveError("E_FRAMES_DECODE", f"Decoding failed: {e}", "The file may be damaged.") from e
    return out


# -- drawing --------------------------------------------------------------------------------------


def fit(src_w: int, src_h: int, max_w: int, max_h: int) -> tuple[int, int]:
    """The largest size of the source's shape within max_w x max_h, never larger than the source."""
    scale = min(1.0, max_w / src_w, max_h / src_h)
    return max(1, int(src_w * scale)), max(1, int(src_h * scale))


def sheet_layout(
    n: int, src_w: int, src_h: int, max_edge: int, max_tile_w: int | None = None, fixed_cols: int | None = None
) -> dict[str, int]:
    """Columns, rows and tile size for n tiles: the largest tiles within the edge and area limits.

    Tiles are never wider than the source (or ``max_tile_w``): frames are not enlarged. ``fixed_cols``
    fixes the number of columns.
    """
    best: dict[str, int] | None = None
    for cols in [fixed_cols] if fixed_cols else range(1, n + 1):
        rows = math.ceil(n / cols)
        if best is not None and rows * cols - n >= cols:
            continue  # an empty row
        tw = min(src_w, max_tile_w or src_w, (max_edge - GAP * (cols + 1)) // cols)
        th_room = (max_edge - GAP - rows * (LABEL_H + GAP)) / rows
        tw = min(tw, int(th_room * src_w / src_h))

        def area(t: int, cols: int = cols, rows: int = rows) -> int:
            th = max(1, int(t * src_h / src_w))
            return (cols * t + GAP * (cols + 1)) * (rows * (th + LABEL_H + GAP) + GAP)

        if area(tw) > MAX_AREA:  # the widest tile that keeps the picture within the area
            lo, hi = 0, tw
            while hi - lo > 1:
                mid = (lo + hi) // 2
                lo, hi = (mid, hi) if area(mid) <= MAX_AREA else (lo, mid)
            tw = lo
        if tw <= 16:
            continue
        th = max(1, int(tw * src_h / src_w))
        layout = {
            "cols": cols,
            "rows": rows,
            "tileW": tw,
            "tileH": th,
            "width": cols * tw + GAP * (cols + 1),
            "height": rows * (th + LABEL_H + GAP) + GAP,
        }
        if best is None or _better(layout, best):
            best = layout
    if best is None:
        raise AulveError("E_FRAMES_SIZE", "The pictures would be too small", "Use a larger maxEdge or fewer frames.")
    return best


def _better(a: dict[str, int], b: dict[str, int]) -> bool:
    """Larger tiles; with tiles about as large, the picture closer to square."""
    ta, tb = a["tileW"] * a["tileH"], b["tileW"] * b["tileH"]
    if abs(ta - tb) > 0.05 * max(ta, tb):
        return ta > tb
    return abs(math.log(a["width"] / a["height"])) < abs(math.log(b["width"] / b["height"]))


def _text(img: np.ndarray, text: str, x: int, y: int, color: tuple[int, int, int], scale: float = 0.55) -> int:
    """Draw text with its baseline at y; returns its width."""
    import cv2

    cv2.putText(img, text, (x, y), cv2.FONT_HERSHEY_SIMPLEX, scale, color, 1, cv2.LINE_AA)
    return cv2.getTextSize(text, cv2.FONT_HERSHEY_SIMPLEX, scale, 1)[0][0]


def _text_width(text: str, scale: float = 0.55) -> int:
    import cv2

    return cv2.getTextSize(text, cv2.FONT_HERSHEY_SIMPLEX, scale, 1)[0][0]


def _encode(img_rgb: np.ndarray) -> bytes:
    import cv2

    bgr = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2BGR)
    for quality in (88, 80, 70, 60):
        ok, buf = cv2.imencode(".jpg", bgr, [cv2.IMWRITE_JPEG_QUALITY, quality])
        if not ok:
            raise AulveError("E_FRAMES_ENCODE", "Could not encode the picture")
        if len(buf) <= MAX_JPEG_BYTES:
            break
    return bytes(buf)


def time_colors(k: int) -> list[tuple[int, int, int]]:
    """k colours from blue (early) to red (late), RGB."""
    import cv2

    if k == 1:
        return [(255, 80, 60)]
    ramp = np.linspace(30, 225, k).astype(np.uint8).reshape(-1, 1)
    bgr = cv2.applyColorMap(ramp, cv2.COLORMAP_JET).reshape(-1, 3)
    return [(int(c[2]), int(c[1]), int(c[0])) for c in bgr]


# -- views ----------------------------------------------------------------------------------------


class _Media:
    def __init__(self, ctx: TaskContext, path: Path) -> None:
        self.path = path
        basic = media.analyze_basic(path, ctx.folder.parent)
        if not basic.get("hasVideo") or not basic["files"].get("timeline"):
            raise AulveError("E_MEDIA_NO_VIDEO", "The file has no video stream", "frames needs a video stream.")
        self.tl: dict[str, Any] = json.loads(Path(basic["files"]["timeline"]).read_text(encoding="utf-8"))
        self.timeline: Timeline = create_timeline(self.tl["timeline"])
        self.width, self.height = int(basic["width"]), int(basic["height"])

    def ms(self, i: int) -> float:
        return round(float(self.timeline.time_of(i) * 1000), 3)

    def at(self, i: int) -> str:
        return format_frame(self.timeline, i)


def _image(ctx: TaskContext, name: str, img: np.ndarray) -> dict[str, Any]:
    data = _encode(img)
    file = f"{ctx.work_dir.name}.{name}.jpg"
    target = ctx.folder / file
    tmp = target.with_name(target.name + ".tmp")
    tmp.write_bytes(data)
    tmp.replace(target)
    h, w = img.shape[:2]
    return {
        "name": name,
        "file": file,
        "width": w,
        "height": h,
        "bytes": len(data),
        "tokens": round(w * h / TOKEN_PIXELS),
    }


def _sheet(ctx: TaskContext, m: _Media, picks: list[tuple[int, str]], params: dict[str, Any]) -> dict[str, Any]:
    label = params["label"]
    chunks = max(1, math.ceil(len(picks) / SHEET_TILES))
    per = math.ceil(len(picks) / chunks)
    groups = [picks[k : k + per] for k in range(0, len(picks), per)]
    # Frames are decoded once, at the smallest tile size of the sheets; no layout goes beyond it.
    tile_w = min(sheet_layout(len(g), m.width, m.height, params["maxEdge"])["tileW"] for g in groups)
    layouts = [sheet_layout(len(g), m.width, m.height, params["maxEdge"], tile_w) for g in groups]
    tile = (layouts[0]["tileW"], layouts[0]["tileH"])
    frames = grab(ctx, m.path, m.tl, [i for i, _ in picks], tile, share=0.9)
    hashes: dict[int, int] = {i: dhash(img) for i, img in frames.items()}

    kept: list[tuple[int, str]] = []
    dropped: list[dict[str, Any]] = []
    for i, reason in picks:
        prev = kept[-1][0] if kept else None
        if (
            reason in ("motion", "even")
            and prev is not None
            and i in hashes
            and prev in hashes
            and hamming(hashes[i], hashes[prev]) <= DUPLICATE_BITS
        ):
            dropped.append({"frame": i, "at": m.at(i), "sameAs": prev})
            continue
        kept.append((i, reason))
    if len(kept) != len(picks):  # lay out again for what is left
        chunks = max(1, math.ceil(len(kept) / SHEET_TILES))
        per = math.ceil(len(kept) / chunks)
        groups = [kept[k : k + per] for k in range(0, len(kept), per)]
        layouts = [sheet_layout(len(g), m.width, m.height, params["maxEdge"], tile[0]) for g in groups]

    import cv2

    images: list[dict[str, Any]] = []
    listed: list[dict[str, Any]] = []
    for s, (group, lay) in enumerate(zip(groups, layouts, strict=True), start=1):
        img = np.full((lay["height"], lay["width"], 3), BG, np.uint8)
        tw, th = lay["tileW"], lay["tileH"]
        for k, (i, reason) in enumerate(group):
            r, c = divmod(k, lay["cols"])
            x, y = GAP + c * (tw + GAP), GAP + r * (th + LABEL_H + GAP)
            pic = frames.get(i)
            if pic is None:
                _text(img, "(not decoded)", x + 6, y + th // 2, DIM_TEXT)
            else:
                if pic.shape[1] != tw or pic.shape[0] != th:
                    pic = cv2.resize(pic, (tw, th), interpolation=cv2.INTER_AREA)
                img[y : y + th, x : x + tw] = pic
            address = f"{label}{m.at(i)}"
            extra = f"#{i} {reason}"
            base = y + th + 19
            used = _text(img, address, x + 3, base, TEXT) if _text_width(address) <= tw - 6 else 0
            if not used:  # too narrow: the address without the label, smaller
                used = _text(img, m.at(i), x + 3, base, TEXT, 0.45)
            if _text_width(extra, 0.45) <= tw - used - 14:
                _text(img, extra, x + tw - 3 - _text_width(extra, 0.45), base, DIM_TEXT, 0.45)
            listed.append(
                {
                    "frame": i,
                    "at": m.at(i),
                    "ms": m.ms(i),
                    "reason": reason,
                    "image": f"sheet{s}",
                    "tile": [x, y, tw, th],
                }
            )
        ctx.check()
        images.append({**_image(ctx, f"sheet{s}", img), "frames": [i for i, _ in group]})
    return {"images": images, "frames": listed, "dropped": dropped}


def _onion(ctx: TaskContext, m: _Media, picks: list[int], params: dict[str, Any]) -> dict[str, Any]:
    import cv2

    label = params["label"]
    legend_rows = 1
    size = fit(m.width, m.height, params["maxEdge"], params["maxEdge"] - LABEL_H * 3)
    while size[0] * (size[1] + LABEL_H * 3) > MAX_AREA:
        size = (int(size[0] * 0.97), int(size[1] * 0.97))
    w, h = size
    frames = grab(ctx, m.path, m.tl, picks, size, share=0.9)
    order = [i for i in picks if i in frames]
    if len(order) < 2:
        raise AulveError("E_FRAMES_DECODE", "Fewer than two frames could be decoded", "The file may be damaged.")
    stack = np.stack([frames[i] for i in order]).astype(np.int16)
    still = np.median(stack, axis=0).astype(np.int16)
    colors = time_colors(len(order))
    canvas = (still * 0.5).astype(np.uint8)
    kernel = np.ones((3, 3), np.uint8)
    sx, sy = m.width / w, m.height / h
    listed: list[dict[str, Any]] = []
    masks = []
    for i in order:
        diff = np.abs(stack[order.index(i)] - still).max(axis=2)
        mask = cv2.morphologyEx((diff > ONION_THRESHOLD).astype(np.uint8), cv2.MORPH_OPEN, kernel)
        masks.append(mask)
    for k, (i, mask) in enumerate(zip(order, masks, strict=True)):
        color = np.array(colors[k], np.float32)
        on = mask.astype(bool)
        pic = frames[i].astype(np.float32)
        canvas[on] = (pic[on] * 0.55 + color * 0.45).astype(np.uint8)
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        cv2.drawContours(canvas, contours, -1, colors[k], 1, cv2.LINE_AA)
        entry: dict[str, Any] = {
            "frame": i,
            "at": m.at(i),
            "ms": m.ms(i),
            "color": "#{:02x}{:02x}{:02x}".format(*colors[k]),
        }
        entry["moving"] = round(float(on.mean()), 5)
        entry["parts"] = _parts(mask, sx, sy)
        listed.append(entry)
    # Legend: a swatch and the address of each frame, wrapping into rows.
    items = [(colors[k], f"{k + 1} {label}{e['at']}") for k, e in enumerate(listed)]
    rows: list[list[tuple[tuple[int, int, int], str]]] = [[]]
    x = GAP
    for color, text in items:
        need = 18 + _text_width(text, 0.5) + 14
        if rows[-1] and x + need > w:
            rows.append([])
            x = GAP
        rows[-1].append((color, text))
        x += need
    legend_rows = len(rows)
    img = np.full((h + LABEL_H * legend_rows + GAP, w, 3), BG, np.uint8)
    img[:h] = canvas
    for r, row in enumerate(rows):
        x = GAP
        base = h + r * LABEL_H + 19
        for color, text in row:
            cv2.rectangle(img, (x, base - 11), (x + 12, base + 1), color, -1)
            x += 18
            x += _text(img, text, x, base, TEXT, 0.5) + 14
    image = _image(ctx, "onion", img)
    return {
        "images": [{**image, "frames": order}],
        "frames": listed,
        "about": "moving parts of each frame (what differs from the per-pixel median of the frames by more than "
        f"{ONION_THRESHOLD}/255) tinted by time, blue early to red late, over the still picture. Per frame: "
        "moving (share of the picture that moves) and parts (the largest separate moving parts, box and centre "
        "in source pixels). A moving camera makes everything differ: use it on still shots.",
    }


def _parts(mask: np.ndarray, sx: float, sy: float) -> list[dict[str, Any]]:
    """The largest separate moving parts of a mask: box and centre in source pixels, area as 0-1."""
    import cv2

    h, w = mask.shape
    count, labels, stats, centroids = cv2.connectedComponentsWithStats(mask, connectivity=8)
    smallest = max(12, int(PART_MIN_AREA * w * h))
    parts = []
    for k in range(1, count):
        x, y, bw, bh, area = (int(v) for v in stats[k])
        if area < smallest:
            continue
        cx, cy = centroids[k]
        parts.append(
            {
                "box": [round(x * sx), round(y * sy), round(bw * sx), round(bh * sy)],
                "centre": [round(float(cx) * sx, 1), round(float(cy) * sy, 1)],
                "area": round(area / (w * h), 5),
            }
        )
    parts.sort(key=lambda part: -part["area"])
    return parts[:MAX_REGIONS]


def _regions(heat: np.ndarray, strongest: np.ndarray, sx: float, sy: float) -> list[dict[str, Any]]:
    """Where the picture changes: connected areas whose strongest change reaches CHANGE_LEVEL."""
    import cv2

    h, w = heat.shape
    if float(heat.max()) <= 0:
        return []
    mask = (strongest >= CHANGE_LEVEL).astype(np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))  # specks of noise
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))  # gaps inside one area
    count, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    total = float(heat.sum())
    out: list[dict[str, Any]] = []
    for k in range(1, count):
        x, y, bw, bh, _area = (int(v) for v in stats[k])
        share = float(heat[labels == k].sum()) / total if total > 0 else 0.0
        out.append(
            {
                "box": [round(x * sx), round(y * sy), round(bw * sx), round(bh * sy)],
                "boxNorm": [round(x / w, 4), round(y / h, 4), round(bw / w, 4), round(bh / h, 4)],
                "share": round(share, 4),
                "peak": round(float(heat[labels == k].max()), 4),
            }
        )
    out.sort(key=lambda r: -r["share"])
    return out


def _diff(
    ctx: TaskContext, m: _Media, start: int, end: int, pair: list[int] | None, params: dict[str, Any]
) -> dict[str, Any]:
    import cv2

    label = params["label"]
    size = fit(m.width, m.height, params["maxEdge"], params["maxEdge"] - LABEL_H)
    while size[0] * (size[1] + LABEL_H) > MAX_AREA:
        size = (int(size[0] * 0.97), int(size[1] * 0.97))
    w, h = size
    if pair:
        wanted, step = pair, None
    else:
        step = max(1, math.ceil((end - start + 1) / MAX_DIFF_FRAMES))
        wanted = list(range(start, end + 1, step))
        if wanted[-1] != end:
            wanted.append(end)
    frames = grab(ctx, m.path, m.tl, wanted, size, share=0.9)
    order = [i for i in wanted if i in frames]
    if len(order) < 2:
        raise AulveError("E_FRAMES_DECODE", "Fewer than two frames could be decoded", "The file may be damaged.")
    heat = np.zeros((h, w), np.float32)
    strongest = np.zeros((h, w), np.float32)
    for a, b in zip(order, order[1:], strict=False):
        d = np.abs(frames[b].astype(np.int16) - frames[a].astype(np.int16)).max(axis=2).astype(np.float32) / 255.0
        heat += d
        np.maximum(strongest, d, out=strongest)
    if not pair:
        heat /= max(1, len(order) - 1)
    found = _regions(heat, strongest, m.width / w, m.height / h)
    regions = found[:MAX_REGIONS]
    scale = float(np.percentile(heat, 99.7)) or float(heat.max()) or 1.0
    norm = np.sqrt(np.clip(heat / scale, 0, 1))  # square root: faint movement stays visible
    colored = cv2.applyColorMap((norm * 255).astype(np.uint8), cv2.COLORMAP_INFERNO)[:, :, ::-1].astype(np.float32)
    base = frames[order[0]].astype(np.float32) * 0.35
    alpha = np.clip(norm * 1.6, 0, 1)[:, :, None]
    canvas = (base * (1 - alpha) + colored * alpha).astype(np.uint8)
    for k, r in enumerate(regions, start=1):
        x, y, bw, bh = (round(v * s) for v, s in zip(r["boxNorm"], (w, h, w, h), strict=True))
        cv2.rectangle(canvas, (x, y), (x + bw - 1, y + bh - 1), (90, 220, 255), 1, cv2.LINE_AA)
        _text(canvas, str(k), x + 3, y + 14, (90, 220, 255), 0.5)
    img = np.full((h + LABEL_H + GAP, w, 3), BG, np.uint8)
    img[:h] = canvas
    what = (
        f"diff {label}{m.at(order[0])} -> {label}{m.at(order[-1])}"
        if pair
        else f"change {label}{m.at(order[0])}..{label}{m.at(order[-1])}"
        + (f" every {step}f" if step and step > 1 else "")
    )
    bar_w = min(120, w // 4)
    room = w - bar_w - 3 * GAP
    _text(img, what if _text_width(what, 0.5) <= room else what.replace(label, ""), GAP, h + 19, TEXT, 0.5)
    ramp = cv2.applyColorMap(np.linspace(0, 255, bar_w).astype(np.uint8).reshape(1, -1), cv2.COLORMAP_INFERNO)
    img[h + 9 : h + 21, w - bar_w - GAP : w - GAP] = np.repeat(ramp[:, :, ::-1], 12, axis=0)
    image = _image(ctx, "diff", img)
    changed = float((strongest >= CHANGE_LEVEL).mean())
    return {
        "images": [{**image, "frames": order}],
        "frames": [{"frame": i, "at": m.at(i), "ms": m.ms(i)} for i in order],
        "step": step,
        "regions": regions,
        "regionsFound": len(found),
        "changed": round(changed, 5),
        "meanChange": round(float(heat.mean()), 5),
        "about": (
            "per-pixel change between the two frames"
            if pair
            else "mean per-pixel change between consecutive frames of the range"
        )
        + " (largest RGB channel difference, 0-1), shown as a heat map (square root) over the first frame. "
        f"changed: share of the picture that changes by at least {CHANGE_LEVEL:g} at some point; regions: the "
        "connected areas of it, largest share of all the change first, boxes in source pixels and as 0-1 of "
        "the picture",
    }


# -- run ------------------------------------------------------------------------------------------


def _range(m: _Media, params: dict[str, Any]) -> tuple[int, int]:
    n = m.timeline.count
    start = 0 if params["start"] < 0 else params["start"]
    end = n - 1 if params["end"] < 0 else params["end"]
    bad = [f for f in (start, end, *params["frames"]) if f >= n]
    if bad:
        raise AulveError(
            "E_FRAMES_RANGE",
            f"Frame {bad[0]} is past the last frame ({n - 1})",
            f"The media has {n} frames (0-{n - 1}).",
        )
    if end < start:
        raise AulveError("E_FRAMES_RANGE", f"The range ends ({end}) before it starts ({start})")
    return start, end


def _scan_firsts(scan_file: Path, start: int, end: int) -> tuple[np.ndarray, list[tuple[int, str]]]:
    data = json.loads(scan_file.read_text(encoding="utf-8"))
    motion = np.asarray(data["motion"]["values"], np.float64)
    firsts: list[tuple[int, str]] = [(start, "start"), (end, "end")]
    cuts = sorted(data.get("cuts", []), key=lambda c: -c.get("score", 0))
    firsts += [(int(c["frame"]), "cut") for c in cuts if start < int(c["frame"]) <= end]
    ends = [int(t["end"]) + 1 for t in data.get("transitions", [])]  # the first frame after a dissolve or fade
    firsts += [(f, "transition") for f in ends if start < f <= end]
    peaks = sorted(data.get("motionPeaks", []), key=lambda p: -p.get("prominence", 0))
    firsts += [(int(p["frame"]), "peak") for p in peaks if start <= int(p["frame"]) <= end]
    return motion, firsts


def _run(ctx: TaskContext, path: Path, params: dict[str, Any]) -> AnalysisOutput:
    m = _Media(ctx, path)
    start, end = _range(m, params)
    view, pick = params["view"], params["pick"]
    if pick == "auto":
        pick = {"sheet": "motion", "onion": "even", "diff": "range"}[view]
    count = params["count"] or {"sheet": SHEET_TILES, "onion": 6, "diff": 0}[view]
    at = sorted(set(params["frames"]))
    ctx.progress(0.0, "picking frames")

    if view == "diff":
        if pick == "at" and len(at) != 2:
            raise AulveError("E_TASK_BAD_PARAMS", "frames diff with pick 'at' needs exactly two frames")
        out = _diff(ctx, m, start, end, at if pick == "at" else None, params)
        detail = {"view": view, "pick": pick, "range": _span(m, start, end), **out}
    else:
        if pick == "at":
            picks = [(i, "at") for i in at]
        elif pick == "even":
            picks = [(i, "even") for i in pick_even(start, end, count)]
        else:
            motion, firsts = _scan_firsts(ctx.inputs["scan"], start, end)
            picks = pick_motion(start, end, count, motion, firsts)
        if view == "sheet":
            out = _sheet(ctx, m, picks, params)
        else:
            if len(picks) < 2:
                raise AulveError("E_TASK_BAD_PARAMS", "frames onion needs at least two frames")
            out = _onion(ctx, m, [i for i, _ in picks], params)
        detail = {"view": view, "pick": pick, "range": _span(m, start, end), **out}

    images = detail["images"]
    summary: dict[str, Any] = {
        "view": view,
        "pick": pick,
        "frames": len(detail["frames"]),
        "images": len(images),
        "tokens": sum(i["tokens"] for i in images),
        "range": detail["range"]["at"],
    }
    if detail.get("dropped"):
        summary["dropped"] = len(detail["dropped"])
    if view == "diff":
        summary["regions"] = detail["regionsFound"]
        summary["changed"] = detail["changed"]
    detail.setdefault(
        "about",
        "picked frames in a grid, each labelled with its frame address, frame number and why it was picked "
        "(start, end, cut, transition, peak, motion: where the picture changes most, even, at, all); tiles are "
        "[x, y, w, h] in the image; near-duplicates of the frame before were dropped",
    )
    return AnalysisOutput(summary=summary, detail=detail, files={i["name"]: i["file"] for i in images})


def _span(m: _Media, start: int, end: int) -> dict[str, Any]:
    return {"start": start, "end": end, "startMs": m.ms(start), "endMs": m.ms(end), "at": f"{m.at(start)}..{m.at(end)}"}


def _validate(params: dict[str, Any]) -> None:
    def bad(message: str) -> AulveError:
        return AulveError("E_TASK_BAD_PARAMS", f"frames {message}")

    if params["view"] not in VIEWS:
        raise bad(f"view must be one of {', '.join(VIEWS)}")
    if params["pick"] not in PICKS:
        raise bad(f"pick must be one of {', '.join(PICKS)}")
    for key in ("start", "end"):
        if not isinstance(params[key], int) or params[key] < -1:
            raise bad(f"{key} must be a frame number (or -1)")
    frames = params["frames"]
    if any(isinstance(f, bool) or not isinstance(f, int) or f < 0 for f in frames):
        raise bad("frames must be frame numbers")
    if len(frames) > MAX_FRAMES:
        raise bad(f"frames takes at most {MAX_FRAMES} frames")
    if params["pick"] == "at" and not frames:
        raise bad("pick 'at' needs frames")
    count = params["count"]
    if not isinstance(count, int) or not 0 <= count <= MAX_FRAMES:
        raise bad(f"count must be 0-{MAX_FRAMES}")
    if params["view"] == "onion" and count > MAX_ONION:
        raise bad(f"onion takes at most {MAX_ONION} frames")
    if params["view"] == "onion" and params["pick"] == "at" and not 2 <= len(set(frames)) <= MAX_ONION:
        raise bad(f"onion needs 2-{MAX_ONION} frames")
    if not isinstance(params["maxEdge"], int) or not 256 <= params["maxEdge"] <= 4096:
        raise bad("maxEdge must be 256-4096")
    label = params["label"]
    if len(label) > 16 or not all(32 <= ord(c) < 127 for c in label):
        raise bad("label must be at most 16 plain ASCII characters")


def _needs(params: Any, path: Path | None = None) -> tuple[str, ...]:
    """Only a sheet picked by motion reads scan."""
    return ("scan",) if params["view"] == "sheet" and params["pick"] in ("auto", "motion") else ()


KIND = register(
    AnalysisKind(
        name="frames",
        schema=SCHEMA,
        version=1,
        defaults=DEFAULTS,
        run=_run,
        validate=_validate,
        title="Frames",
        needs=_needs,
    )
)

__all__ = ["KIND", "dhash", "pick_even", "pick_motion", "sheet_layout"]
