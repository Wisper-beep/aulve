"""Easing fits for measured motion (docs/01-DESIGN.md section 7, used by ``track``).

Everything here is a model fitted to measurements, not the animation's real parameters: several curves
can fit the same frames about equally well (an ease-in that starts a frame earlier looks like a stronger
ease-in that starts later), so every fit comes with its error and the candidates are listed side by side.

- ``find_moves``: split one measured property (a centre coordinate, a width) into moves from rest to rest.
- ``fit_move``: fit a move with linear, the CSS presets, a free cubic-bezier and a damped spring
  (mass 1, released at rest), with the move's start (and end) as free parameters too, because rest is
  only seen to frame accuracy.

numpy only (no scipy): a small Nelder-Mead with bounded parameters is enough for 2-6 parameters and a
few hundred points.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from typing import Any

import numpy as np

#: CSS easing keywords (CSS Easing Functions Level 1).
PRESETS: dict[str, tuple[float, float, float, float]] = {
    "ease": (0.25, 0.1, 0.25, 1.0),
    "ease-in": (0.42, 0.0, 1.0, 1.0),
    "ease-out": (0.0, 0.0, 0.58, 1.0),
    "ease-in-out": (0.42, 0.0, 0.58, 1.0),
}
#: Extra starting points for the free cubic-bezier (an overshooting "back" curve among them).
BEZIER_SEEDS: tuple[tuple[float, float, float, float], ...] = (
    *PRESETS.values(),
    (0.33, 0.33, 0.67, 0.67),
    (0.68, -0.55, 0.265, 1.55),
    (0.34, 1.56, 0.64, 1.0),
    (0.36, 0.0, 0.66, -0.56),
)
#: Simpler candidates first: the suggestion is the simplest one that fits about as well as the best.
COMPLEXITY = {"linear": 2, "ease": 2, "ease-in": 2, "ease-out": 2, "ease-in-out": 2, "spring": 3, "cubic-bezier": 6}


# -- curves ---------------------------------------------------------------------------------------


def bezier(u: np.ndarray, x1: float, y1: float, x2: float, y2: float) -> np.ndarray:
    """CSS cubic-bezier progress at time fractions u (clipped to 0-1); may leave 0-1 (overshoot).

    Solves x(s) = u with Newton steps and falls back to bisection where they have not converged (as
    WebKit's UnitBezier does); x(s) is monotonic for x1, x2 in [0, 1]."""
    u = np.clip(np.asarray(u, np.float64), 0.0, 1.0)
    cx = 3 * x1
    bx = 3 * (x2 - x1) - cx
    ax = 1 - cx - bx
    s = u.copy()
    for _ in range(6):
        x = ((ax * s + bx) * s + cx) * s - u
        d = (3 * ax * s + 2 * bx) * s + cx
        s = np.clip(s - x / np.where(np.abs(d) > 1e-6, d, 1e-6), 0.0, 1.0)
    bad = np.abs(((ax * s + bx) * s + cx) * s - u) > 1e-7
    if bad.any():
        ub = u[bad]
        lo = np.zeros_like(ub)
        hi = np.ones_like(ub)
        for _ in range(40):
            mid = (lo + hi) / 2
            below = ((ax * mid + bx) * mid + cx) * mid < ub
            lo = np.where(below, mid, lo)
            hi = np.where(below, hi, mid)
        s[bad] = (lo + hi) / 2
    cy = 3 * y1
    by = 3 * (y2 - y1) - cy
    ay = 1 - cy - by
    return ((ay * s + by) * s + cy) * s


def spring(t: np.ndarray, w0: float, zeta: float) -> np.ndarray:
    """Progress of a damped spring (natural frequency w0 rad/s, damping ratio zeta) released at rest
    from 0 towards 1, t seconds after release (0 before)."""
    t = np.maximum(np.asarray(t, np.float64), 0.0)
    if zeta < 1 - 1e-9:
        wd = w0 * math.sqrt(1 - zeta * zeta)
        return 1 - np.exp(-zeta * w0 * t) * (np.cos(wd * t) + zeta * w0 / wd * np.sin(wd * t))
    if zeta <= 1 + 1e-9:
        return 1 - np.exp(-w0 * t) * (1 + w0 * t)
    root = math.sqrt(zeta * zeta - 1)
    r1, r2 = -w0 * (zeta - root), -w0 * (zeta + root)
    a = r2 / (r1 - r2)
    return 1 + a * np.exp(r1 * t) + (-1 - a) * np.exp(r2 * t)


def spring_settle_ms(w0: float, zeta: float, within: float = 0.01) -> float:
    """Time until the spring stays within ``within`` of its target, in ms."""
    if zeta < 1:
        return round(float(math.log(1 / within) / (zeta * w0) * 1000), 1)
    t = np.linspace(0, 40 / w0, 4000)
    off = np.abs(1 - spring(t, w0, zeta)) > within
    last = int(np.nonzero(off)[0][-1]) if off.any() else 0
    return round(float(t[min(last + 1, len(t) - 1)]) * 1000, 1)


# -- optimiser ------------------------------------------------------------------------------------


def nelder_mead(
    f: Callable[[np.ndarray], float], x0: Sequence[float], step: float = 0.3, iters: int = 600
) -> np.ndarray:
    """Minimise f from x0 (unbounded; see ``_Bounded`` for bounds)."""
    n = len(x0)
    pts = [np.asarray(x0, np.float64)]
    for i in range(n):
        p = pts[0].copy()
        p[i] += step
        pts.append(p)
    vals = [f(p) for p in pts]
    for _ in range(iters):
        order = np.argsort(vals)
        pts = [pts[i] for i in order]
        vals = [vals[i] for i in order]
        if vals[-1] - vals[0] <= 1e-6 * abs(vals[0]) + 1e-15:  # the simplex agrees to 6 digits
            break
        centre = np.mean(pts[:-1], axis=0)
        refl = centre + (centre - pts[-1])
        fr = f(refl)
        if fr < vals[0]:
            exp = centre + 2 * (centre - pts[-1])
            fe = f(exp)
            pts[-1], vals[-1] = (exp, fe) if fe < fr else (refl, fr)
        elif fr < vals[-2]:
            pts[-1], vals[-1] = refl, fr
        else:
            con = centre + 0.5 * (pts[-1] - centre)
            fc = f(con)
            if fc < vals[-1]:
                pts[-1], vals[-1] = con, fc
            else:
                for i in range(1, n + 1):
                    pts[i] = pts[0] + 0.5 * (pts[i] - pts[0])
                    vals[i] = f(pts[i])
    return pts[int(np.argmin(vals))]


class _Bounded:
    """Maps unbounded optimiser coordinates to parameters within [lo, hi] (and back)."""

    def __init__(self, lo: Sequence[float], hi: Sequence[float]) -> None:
        self.lo = np.asarray(lo, np.float64)
        self.hi = np.asarray(hi, np.float64)

    def to_params(self, q: np.ndarray) -> np.ndarray:
        return self.lo + (self.hi - self.lo) * (np.sin(q) + 1) / 2

    def to_q(self, p: Sequence[float]) -> np.ndarray:
        x = (np.asarray(p, np.float64) - self.lo) / (self.hi - self.lo)
        return np.arcsin(np.clip(2 * x - 1, -1 + 1e-9, 1 - 1e-9))


# -- moves ----------------------------------------------------------------------------------------


def find_moves(values: Sequence[float], eps: float, min_amp: float, min_rest: int) -> list[dict[str, Any]]:
    """Moves of one property: runs of frames that are not at rest, between rests.

    A frame is at rest when the values within two frames of it span less than ``eps``; rests shorter
    than ``min_rest`` frames inside a move (a spring's turning points, a slow tail) do not end it, and
    runs that never get ``min_amp`` away from where they started are noise. Each move: ``run`` (first,
    last moving index), ``before`` / ``after`` (the rest runs around it, or None at the range's edge).
    """
    v = np.asarray(values, np.float64)
    n = len(v)
    if n < 3:
        return []
    rest = np.zeros(n, bool)
    for i in range(n):
        lo, hi = max(0, i - 2), min(n, i + 3)
        rest[i] = float(np.ptp(v[lo:hi])) < eps
    runs: list[list[int]] = []
    i = 0
    while i < n:
        if rest[i]:
            i += 1
            continue
        j = i
        while j + 1 < n and not rest[j + 1]:
            j += 1
        if runs and i - runs[-1][1] - 1 < min_rest:
            runs[-1][1] = j
        else:
            runs.append([i, j])
        i = j + 1
    moves: list[dict[str, Any]] = []
    for a, b in runs:
        ref = v[a - 1] if a > 0 else v[a]
        if float(np.max(np.abs(v[a : b + 1] - ref))) < min_amp and abs(float(v[min(b + 1, n - 1)] - ref)) < min_amp:
            continue
        moves.append({"run": (a, b)})
    for k, mv in enumerate(moves):
        a, b = mv["run"]
        prev_end = moves[k - 1]["run"][1] + 1 if k > 0 else 0
        next_start = moves[k + 1]["run"][0] - 1 if k + 1 < len(moves) else n - 1
        mv["before"] = (prev_end, a - 1) if a > 0 else None
        mv["after"] = (b + 1, next_start) if b + 1 < n else None
    return moves


def _level(v: np.ndarray, lo: int, hi: int, near_end: bool) -> float:
    """The resting value of v[lo..hi]: median of the half farther from the move (up to 30 frames)."""
    seg = v[lo : hi + 1]
    seg = seg[-30:] if near_end else seg[:30]
    half = seg[: max(1, (len(seg) + 1) // 2)] if near_end else seg[len(seg) // 2 :]
    return float(np.median(half))


# -- fitting --------------------------------------------------------------------------------------


def _css(points: Sequence[float]) -> str:
    return "cubic-bezier({:.3f}, {:.3f}, {:.3f}, {:.3f})".format(*points)


def fit_move(times_s: Sequence[float], values: Sequence[float], move: dict[str, Any], noise: float) -> dict[str, Any]:
    """Fit one move (from ``find_moves``) of a property sampled at ``times_s``.

    Returns ``from`` / ``to`` (the rest values), ``status`` (``fitted``, or why not: ``startsBefore``,
    ``unfinished``, ``returns``) and, when fitted, ``candidates`` (best first: type, css or spring
    params, startMs, durationMs, rms and max error in the property's units) and ``suggested``: the
    simplest candidate within 15% (plus ``noise``) of the best error, with ``quality`` good / rough /
    poor.
    """
    t = np.asarray(times_s, np.float64)
    v = np.asarray(values, np.float64)
    a, b = move["run"]
    out: dict[str, Any] = {"run": [a, b]}
    if move["before"] is None:
        out.update(status="startsBefore", note="the move is already under way at the start of the range")
        return out
    if move["after"] is None:
        out.update(status="unfinished", note="the move has not come to rest by the end of the tracked frames")
        return out
    v0 = _level(v, *move["before"], near_end=True)
    v1 = _level(v, *move["after"], near_end=False)
    out.update({"from": round(v0, 2), "to": round(v1, 2)})
    amp = v1 - v0
    if abs(amp) < noise * 4 or abs(amp) < 0.25 * float(np.max(np.abs(v[a : b + 1] - v0))):
        out.update(status="returns", note="the property moves and comes back about where it started; not fitted")
        return out
    lo = max(move["before"][0], a - 3)
    hi = min(move["after"][1], b + 30)
    ts, obs = t[lo : hi + 1], (v[lo : hi + 1] - v0) / amp
    dt = float(np.median(np.diff(t))) if len(t) > 1 else 1 / 30
    ta, tb = float(t[a - 1]), float(t[b + 1])
    t0_lo, t0_hi = ta - 6 * dt, ta + 2 * dt
    t1_lo, t1_hi = tb - 2 * dt, tb + 8 * dt

    def loss_of(model: Callable[[np.ndarray], np.ndarray]) -> float:
        r = model(ts) - obs
        return float(np.mean(r * r))

    def timed(t0: float, t1: float, curve: Callable[[np.ndarray], np.ndarray]) -> Callable[[np.ndarray], np.ndarray]:
        d = max(t1 - t0, 1e-6)
        return lambda x: curve((x - t0) / d)

    candidates: list[dict[str, Any]] = []

    def add(kind: str, model: Callable[[np.ndarray], np.ndarray], extra: dict[str, Any]) -> None:
        r = (model(ts) - obs) * abs(amp)
        candidates.append(
            {
                "type": kind,
                **extra,
                "rms": round(float(np.sqrt(np.mean(r * r))), 3),
                "max": round(float(np.max(np.abs(r))), 3),
            }
        )

    def penalty(t0: float, t1: float) -> float:
        return 0.0 if t1 - t0 >= dt else 1e3 * (dt - (t1 - t0)) ** 2 + 1.0

    # Linear and the presets: start and end free.
    timing = _Bounded([t0_lo, t1_lo], [t0_hi, t1_hi])
    fixed: list[tuple[str, Callable[[np.ndarray], np.ndarray]]] = [("linear", lambda u: np.clip(u, 0.0, 1.0))]
    fixed += [(name, lambda u, p=p: bezier(u, *p)) for name, p in PRESETS.items()]
    best_timing: dict[str, tuple[float, float]] = {}
    for name, curve in fixed:

        def f(q: np.ndarray, curve: Callable[[np.ndarray], np.ndarray] = curve) -> float:
            t0, t1 = timing.to_params(q)
            return loss_of(timed(t0, t1, curve)) + penalty(t0, t1)

        t0, t1 = timing.to_params(nelder_mead(f, timing.to_q([ta, tb]), iters=300))
        best_timing[name] = (t0, t1)
        add(
            name,
            timed(t0, t1, curve),
            {"css": name, "startMs": round(t0 * 1000, 1), "durationMs": round((t1 - t0) * 1000, 1)},
        )

    # Free cubic-bezier.
    bz = _Bounded([t0_lo, t1_lo, 0.0, -1.0, 0.0, -1.0], [t0_hi, t1_hi, 1.0, 2.0, 1.0, 2.0])

    def fb(q: np.ndarray) -> float:
        t0, t1, x1, y1, x2, y2 = bz.to_params(q)
        return loss_of(timed(t0, t1, lambda u: bezier(u, x1, y1, x2, y2))) + penalty(t0, t1)

    seeds = []
    for p in BEZIER_SEEDS:
        t0, t1 = best_timing.get(next((k for k, v in PRESETS.items() if v == p), ""), (ta, tb))
        seeds.append([t0, t1, *p])
    seeds.sort(key=lambda s: fb(bz.to_q(s)))
    best_q = min((nelder_mead(fb, bz.to_q(s), step=0.25, iters=900) for s in seeds[:4]), key=fb)
    t0, t1, x1, y1, x2, y2 = bz.to_params(best_q)
    add(
        "cubic-bezier",
        timed(t0, t1, lambda u: bezier(u, x1, y1, x2, y2)),
        {
            "css": _css((x1, y1, x2, y2)),
            "points": [round(float(x), 4) for x in (x1, y1, x2, y2)],
            "startMs": round(t0 * 1000, 1),
            "durationMs": round((t1 - t0) * 1000, 1),
        },
    )

    # Damped spring (mass 1): start, natural frequency (log), damping ratio.
    sp = _Bounded([t0_lo, math.log(0.5), 0.05], [t0_hi, math.log(300.0), 3.0])

    def fs(q: np.ndarray) -> float:
        t0, lw, z = sp.to_params(q)
        return loss_of(lambda x: spring(x - t0, math.exp(lw), z))

    span = max(tb - ta, 2 * dt)
    seeds_s = [
        [ta, math.log(min(250.0, max(0.6, (4 / z if z < 1 else 6) / span))), z] for z in (0.2, 0.4, 0.7, 1.0, 1.5)
    ]
    seeds_s.sort(key=lambda s: fs(sp.to_q(s)))
    best_q = min((nelder_mead(fs, sp.to_q(s), step=0.25, iters=700) for s in seeds_s[:3]), key=fs)
    t0, lw, z = sp.to_params(best_q)
    w0 = math.exp(lw)
    add(
        "spring",
        lambda x: spring(x - t0, w0, z),
        {
            "spring": {
                "stiffness": round(float(w0 * w0), 2),
                "damping": round(float(2 * z * w0), 3),
                "mass": 1,
                "dampingRatio": round(float(z), 4),
                "settleMs": spring_settle_ms(w0, z),
            },
            "startMs": round(float(t0) * 1000, 1),
        },
    )

    candidates.sort(key=lambda c: c["rms"])
    best = candidates[0]["rms"]
    limit = best * 1.15 + noise
    suggested = None
    for level in sorted(set(COMPLEXITY.values())):
        group = [c for c in candidates if COMPLEXITY[c["type"]] == level]
        if group and group[0]["rms"] <= limit:
            suggested = group[0]
            break
    assert suggested is not None
    rms = suggested["rms"]
    quality = "good" if rms <= max(0.6, 0.01 * abs(amp)) else "rough" if rms <= max(1.5, 0.04 * abs(amp)) else "poor"
    out.update(status="fitted", candidates=candidates, suggested=suggested["type"], quality=quality)
    return out


__all__ = ["PRESETS", "bezier", "find_moves", "fit_move", "nelder_mead", "spring", "spring_settle_ms"]
