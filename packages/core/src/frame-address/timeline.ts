import { AulveError } from '../errors.js';
import { type Rational, ceilDiv, cmp, floorDiv, rat, sub } from './rational.js';

/**
 * Serializable description of a media timeline.
 *
 * - `cfr`: constant frame rate; frame i is at i / fps. Used for templates and renders.
 * - `pts`: decoded presentation timestamps in display order (any frame rate,
 *   including variable). Media time 0 is the first frame's pts.
 */
export type TimelineSpec =
  | {
      kind: 'cfr';
      /** Rational frames per second, e.g. [30000, 1001]. */
      fps: readonly [number, number];
      frameCount: number;
    }
  | {
      kind: 'pts';
      /** Seconds per pts tick, e.g. [1, 90000]. */
      timebase: readonly [number, number];
      /** Strictly increasing integer pts, one per frame in display order. */
      pts: readonly number[];
      /** Optional pts at which the last frame stops being shown. Defaults to last pts + previous interval. */
      end?: number;
    };

export interface Timeline {
  readonly count: number;
  /** Minimum width of the frame field in canonical addresses (2, or 3 when fps >= 100). */
  readonly frameDigits: number;
  /** Seconds from frame 0 to frame i. */
  timeOf(i: number): Rational;
  /** Time at which the last frame stops being shown. */
  readonly end: Rational;
  /** Index of the first frame whose time is >= t, or `count` if there is none. */
  firstAtOrAfter(t: Rational): number;
  /** Index of the frame closest to t (ties pick the earlier frame). Caller ensures 0 <= t < end. */
  nearest(t: Rational): number;
}

function badTimeline(message: string): AulveError {
  return new AulveError('E_BAD_TIMELINE', message, 'Check the probe output for this media.');
}

function positiveInt(value: number, what: string): bigint {
  if (!Number.isSafeInteger(value) || value <= 0) throw badTimeline(`${what} must be a positive integer, got ${value}`);
  return BigInt(value);
}

class CfrTimeline implements Timeline {
  readonly count: number;
  readonly frameDigits: number;
  readonly end: Rational;
  private readonly fn: bigint;
  private readonly fd: bigint;

  constructor(fps: readonly [number, number], frameCount: number) {
    this.fn = positiveInt(fps[0], 'fps numerator');
    this.fd = positiveInt(fps[1], 'fps denominator');
    positiveInt(frameCount, 'frameCount');
    this.count = frameCount;
    this.frameDigits = this.fn >= 100n * this.fd ? 3 : 2;
    this.end = rat(BigInt(frameCount) * this.fd, this.fn);
  }

  timeOf(i: number): Rational {
    return rat(BigInt(i) * this.fd, this.fn);
  }

  firstAtOrAfter(t: Rational): number {
    const i = ceilDiv(t.n * this.fn, t.d * this.fd);
    if (i <= 0n) return 0;
    return i >= BigInt(this.count) ? this.count : Number(i);
  }

  nearest(t: Rational): number {
    // x = t * fps; round half down.
    const num = t.n * this.fn;
    const den = t.d * this.fd;
    const q = floorDiv(num, den);
    const r = num - q * den; // 0 <= r < den
    const i = 2n * r > den ? q + 1n : q;
    return Number(i < 0n ? 0n : i >= BigInt(this.count) ? BigInt(this.count - 1) : i);
  }
}

class PtsTimeline implements Timeline {
  readonly count: number;
  readonly frameDigits = 2;
  readonly end: Rational;
  private readonly times: Rational[];

  constructor(timebase: readonly [number, number], pts: readonly number[], end?: number) {
    const tn = positiveInt(timebase[0], 'timebase numerator');
    const td = positiveInt(timebase[1], 'timebase denominator');
    if (pts.length === 0) throw badTimeline('pts list is empty');
    const first = pts[0] as number;
    this.times = pts.map((p, i) => {
      if (!Number.isSafeInteger(p)) throw badTimeline(`pts[${i}] is not an integer`);
      if (i > 0 && p <= (pts[i - 1] as number)) throw badTimeline(`pts must be strictly increasing (index ${i})`);
      return rat(BigInt(p - first) * tn, td);
    });
    this.count = pts.length;
    const lastPts = pts[pts.length - 1] as number;
    let endPts: number;
    if (end !== undefined) {
      if (!Number.isSafeInteger(end) || end <= lastPts) throw badTimeline('end must be an integer after the last pts');
      endPts = end;
    } else if (pts.length >= 2) {
      endPts = lastPts + (lastPts - (pts[pts.length - 2] as number));
    } else {
      endPts = lastPts + 1;
    }
    this.end = rat(BigInt(endPts - first) * tn, td);
  }

  timeOf(i: number): Rational {
    const t = this.times[i];
    if (t === undefined) throw new RangeError(`frame ${i} out of range`);
    return t;
  }

  firstAtOrAfter(t: Rational): number {
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cmp(this.times[mid] as Rational, t) >= 0) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  nearest(t: Rational): number {
    const j = this.firstAtOrAfter(t);
    if (j <= 0) return 0;
    if (j >= this.count) return this.count - 1;
    const before = sub(t, this.times[j - 1] as Rational);
    const after = sub(this.times[j] as Rational, t);
    return cmp(after, before) < 0 ? j : j - 1;
  }
}

export function createTimeline(spec: TimelineSpec): Timeline {
  switch (spec.kind) {
    case 'cfr':
      return new CfrTimeline(spec.fps, spec.frameCount);
    case 'pts':
      return new PtsTimeline(spec.timebase, spec.pts, spec.end);
    default:
      throw badTimeline(`unknown timeline kind ${(spec as { kind: unknown }).kind}`);
  }
}

export function isTimeline(value: Timeline | TimelineSpec): value is Timeline {
  return typeof (value as Timeline).timeOf === 'function';
}

/** Seconds of frame i as a float, for display and media APIs (not for comparisons). */
export function frameSeconds(timeline: Timeline, i: number): number {
  const t = timeline.timeOf(i);
  return Number(t.n) / Number(t.d);
}

/** End of frame i's display interval (the next frame's time; the timeline end for the last frame), in float seconds. */
export function frameEndSeconds(timeline: Timeline, i: number): number {
  const next = i + 1 < timeline.count ? timeline.timeOf(i + 1) : timeline.end;
  return Number(next.n) / Number(next.d);
}

/**
 * Middle of frame i's display interval, in float seconds. Media APIs that return
 * "the frame shown at time t" are queried here, so timestamps rounded by the
 * container (WebM stores milliseconds) still land on the right frame.
 */
export function frameMidSeconds(timeline: Timeline, i: number): number {
  const start = timeline.timeOf(i);
  const next = i + 1 < timeline.count ? timeline.timeOf(i + 1) : timeline.end;
  return (Number(start.n) / Number(start.d) + Number(next.n) / Number(next.d)) / 2;
}

/** Frame nearest to a float time in seconds (microsecond precision), clamped to the timeline. */
export function frameAtSeconds(timeline: Timeline, seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return timeline.nearest(rat(BigInt(Math.round(seconds * 1e6)), 1_000_000n));
}

/** Frame on screen at a float time: the last frame whose time is <= t (clamped). */
export function frameShownAt(timeline: Timeline, seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  const t = rat(BigInt(Math.round(seconds * 1e6)), 1_000_000n);
  const j = timeline.firstAtOrAfter(t);
  if (j < timeline.count && cmp(timeline.timeOf(j), t) === 0) return j;
  return Math.min(Math.max(j - 1, 0), timeline.count - 1);
}

/** Whole seconds of frame i, i.e. floor(time). */
export function wholeSecondOf(timeline: Timeline, i: number): bigint {
  const t = timeline.timeOf(i);
  return floorDiv(t.n, t.d);
}

