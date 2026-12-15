/**
 * Frame-accurate motion helpers shared by the template runtime, the window and
 * (in their Python form) the engine's easing fits (docs/01-DESIGN.md section 9.2).
 *
 * Every function is pure: the same input gives the same output on every machine,
 * which is what makes a template's frame N the same in the preview and the render.
 */

/** CSS easing keywords as cubic-bezier control points (CSS Easing Functions Level 1). */
export type BezierPoints = readonly [x1: number, y1: number, x2: number, y2: number];

export const CSS_EASINGS: Readonly<Record<'ease' | 'ease-in' | 'ease-out' | 'ease-in-out', BezierPoints>> = {
  ease: [0.25, 0.1, 0.25, 1],
  'ease-in': [0.42, 0, 1, 1],
  'ease-out': [0, 0, 0.58, 1],
  'ease-in-out': [0.42, 0, 0.58, 1],
};

export type EasingFn = (progress: number) => number;

export const linear: EasingFn = (u) => u;

/**
 * CSS cubic-bezier(x1, y1, x2, y2): progress for a time fraction u (clamped to 0..1).
 * The result may leave 0..1 when y1 or y2 do (overshoot). x1 and x2 must be in 0..1.
 * Solves x(s) = u with Newton steps and falls back to bisection, as WebKit's UnitBezier does
 * (the same method as aulve_engine.analyses.fitting.bezier).
 */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): EasingFn {
  if (![x1, y1, x2, y2].every(Number.isFinite) || x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) {
    throw new RangeError(`cubic-bezier(${x1}, ${y1}, ${x2}, ${y2}): x1 and x2 must be between 0 and 1`);
  }
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const xAt = (s: number) => ((ax * s + bx) * s + cx) * s;
  return (input) => {
    const u = Math.min(1, Math.max(0, input));
    if (u === 0 || u === 1) return u; // exact ends
    let s = u;
    for (let i = 0; i < 6; i++) {
      const x = xAt(s) - u;
      const d = (3 * ax * s + 2 * bx) * s + cx;
      s = Math.min(1, Math.max(0, s - x / (Math.abs(d) > 1e-6 ? d : 1e-6)));
    }
    if (Math.abs(xAt(s) - u) > 1e-7) {
      let lo = 0;
      let hi = 1;
      for (let i = 0; i < 40; i++) {
        const mid = (lo + hi) / 2;
        if (xAt(mid) < u) lo = mid;
        else hi = mid;
      }
      s = (lo + hi) / 2;
    }
    return ((ay * s + by) * s + cy) * s;
  };
}

const BEZIER_RE = /^cubic-bezier\(\s*([^,\s]+)\s*,\s*([^,\s]+)\s*,\s*([^,\s]+)\s*,\s*([^,\s)]+)\s*\)$/i;

/**
 * An easing from its CSS text: `linear`, `ease`, `ease-in`, `ease-out`, `ease-in-out` or
 * `cubic-bezier(x1, y1, x2, y2)`. Throws RangeError on anything else.
 */
export function parseEasing(text: string): EasingFn {
  const s = text.trim().toLowerCase();
  if (s === 'linear') return linear;
  if (s in CSS_EASINGS) return cubicBezier(...CSS_EASINGS[s as keyof typeof CSS_EASINGS]);
  const m = BEZIER_RE.exec(s);
  if (m) {
    const [x1, y1, x2, y2] = m.slice(1, 5).map(Number) as [number, number, number, number];
    return cubicBezier(x1, y1, x2, y2);
  }
  throw new RangeError(`unknown easing "${text}": use linear, ease, ease-in, ease-out, ease-in-out or cubic-bezier(x1, y1, x2, y2)`);
}

/** Whether `text` is an easing parseEasing accepts. */
export function isEasing(text: string): boolean {
  try {
    parseEasing(text);
    return true;
  } catch {
    return false;
  }
}

export interface SpringConfig {
  /** Spring constant k (default 100). */
  stiffness?: number;
  /** Damping coefficient c (default 10). */
  damping?: number;
  /** Mass m (default 1). */
  mass?: number;
}

/**
 * Progress of a damped spring released at rest from 0 towards 1, `t` seconds after release
 * (0 before). Natural frequency sqrt(k/m), damping ratio c / (2 sqrt(k m)): the same model as the
 * engine's spring fit, whose stiffness and damping can be pasted here.
 */
export function springProgress(t: number, { stiffness = 100, damping = 10, mass = 1 }: SpringConfig = {}): number {
  if (!(stiffness > 0) || !(mass > 0) || !(damping >= 0)) throw new RangeError('spring: stiffness and mass must be > 0, damping >= 0');
  if (!(t > 0)) return 0;
  const w0 = Math.sqrt(stiffness / mass);
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));
  if (zeta < 1 - 1e-9) {
    const wd = w0 * Math.sqrt(1 - zeta * zeta);
    return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t));
  }
  if (zeta <= 1 + 1e-9) return 1 - Math.exp(-w0 * t) * (1 + w0 * t);
  const root = Math.sqrt(zeta * zeta - 1);
  const r1 = -w0 * (zeta - root);
  const r2 = -w0 * (zeta + root);
  const a = r2 / (r1 - r2);
  return 1 + a * Math.exp(r1 * t) + (-1 - a) * Math.exp(r2 * t);
}

export interface SpringOptions extends SpringConfig {
  frame: number;
  fps: number;
  /** Frames before the spring is released (default 0). */
  delay?: number;
  from?: number;
  to?: number;
}

/** A spring's value at a frame: `from` until `delay`, then on its way to `to`. */
export function spring({ frame, fps, delay = 0, from = 0, to = 1, ...config }: SpringOptions): number {
  if (!(fps > 0)) throw new RangeError('spring: fps must be > 0');
  return from + (to - from) * springProgress((frame - delay) / fps, config);
}

export type Extrapolate = 'clamp' | 'extend' | 'identity';

export interface InterpolateOptions {
  /** Easing applied inside each segment of the input range (an easing function or its CSS text). */
  easing?: EasingFn | string;
  /** Below the first input value (default 'clamp'). */
  extrapolateLeft?: Extrapolate;
  /** Above the last input value (default 'clamp'). */
  extrapolateRight?: Extrapolate;
}

/**
 * Map `value` from `input` to `output` (same length, at least 2; input strictly increasing),
 * piecewise and eased. Outside the input range values are clamped unless told otherwise.
 */
export function interpolate(value: number, input: readonly number[], output: readonly number[], options: InterpolateOptions = {}): number {
  if (input.length < 2 || input.length !== output.length) throw new RangeError('interpolate: input and output need the same length, at least 2');
  for (let i = 1; i < input.length; i++) {
    if (!(input[i]! > input[i - 1]!)) throw new RangeError('interpolate: input must be strictly increasing');
  }
  const ease = typeof options.easing === 'string' ? parseEasing(options.easing) : (options.easing ?? linear);
  const last = input.length - 1;
  const outside = (side: Extrapolate, edge: number): number | null => {
    if (side === 'clamp') return output[edge]!;
    if (side === 'identity') return value;
    return null; // extend: use the nearest segment's line
  };
  if (value < input[0]!) {
    const v = outside(options.extrapolateLeft ?? 'clamp', 0);
    if (v !== null) return v;
  } else if (value > input[last]!) {
    const v = outside(options.extrapolateRight ?? 'clamp', last);
    if (v !== null) return v;
  }
  let i = 0;
  while (i < last - 1 && value > input[i + 1]!) i++;
  const a = input[i]!;
  const b = input[i + 1]!;
  const u = (value - a) / (b - a);
  // Easing applies inside the segment; extending outside it is linear (an easing is only defined on 0..1).
  const p = u < 0 || u > 1 ? u : ease(u);
  return output[i]! + (output[i + 1]! - output[i]!) * p;
}

/**
 * Deterministic pseudo-random numbers in [0, 1) from a seed (number or text): the same seed gives
 * the same sequence everywhere. Mulberry32 seeded with a 32-bit FNV-1a hash of the seed.
 */
export function seededRandom(seed: number | string): () => number {
  let h = 0x811c9dc5;
  const text = String(seed);
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
