/**
 * Frame address parser, resolver and formatter.
 *
 * Grammar and semantics: docs/01-DESIGN.md section 6.1.
 * Conformance cases shared with the Python engine: spec/frame-address/cases.json.
 */
import { AulveError } from '../errors.js';
import { type Rational, ZERO, add, cmp, mulInt, parseDecimal, rat } from './rational.js';
import { type Timeline, type TimelineSpec, createTimeline, isTimeline, wholeSecondOf } from './timeline.js';

// ---------------------------------------------------------------------------
// AST

/** A signed or unsigned span: whole frames, or exact seconds. */
export type Span = { unit: 'frames'; value: number } | { unit: 'seconds'; value: Rational };

export type Point =
  | { type: 'index'; index: number }
  /** `01h02m03s04f`, `8s`, `10f`: whole seconds plus frames counted from the first frame of that second. */
  | { type: 'clock'; seconds: bigint; frames: number }
  /** `8.33s`, `500ms`: nearest frame to an exact time. */
  | { type: 'time'; seconds: Rational }
  /** `-1f` is the last frame. */
  | { type: 'fromEnd'; n: number }
  | { type: 'marker'; name: string; offset?: Span };

export type Address =
  | { kind: 'point'; media?: string; point: Point }
  | { kind: 'range'; media?: string; start: Point; end: Point; endExclusive: boolean; step?: Span };

// ---------------------------------------------------------------------------
// Parsing

const EXAMPLES = 'Examples: 08s10f, #250, 8.33s, 500ms, -1f, @cut3+2f, 2s..<4s:2f, m1@08s10f';
const MAX_DIGITS = 15;

function syntaxError(input: string, detail: string): AulveError {
  return new AulveError('E_SYNTAX', `Invalid frame address "${input}": ${detail}`, EXAMPLES);
}

function toSafeInt(digits: string, input: string): number {
  if (digits.length > MAX_DIGITS) throw syntaxError(input, 'number is too large');
  return Number(digits);
}

const DURATION_RE = /^(\d+(?:\.\d{1,6})?)(ms|s)$/;
const CLOCK_RE = /^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+)s)?(?:(\d+)f)?$/;
const MEDIA_RE = /^([A-Za-z][A-Za-z0-9_-]*)@(.*)$/;
const MARKER_RE = /^@([A-Za-z_][A-Za-z0-9_]*)(?:([+-])(.+))?$/;

function parseDurationSeconds(text: string): Rational | undefined {
  const m = DURATION_RE.exec(text);
  if (!m) return undefined;
  const value = parseDecimal(m[1] as string);
  return m[2] === 'ms' ? rat(value.n, value.d * 1000n) : value;
}

/** `2f`, `0.5s`, `500ms` (unsigned). */
function parseSpan(text: string, input: string): Span {
  const frames = /^(\d+)f$/.exec(text);
  if (frames) return { unit: 'frames', value: toSafeInt(frames[1] as string, input) };
  const seconds = parseDurationSeconds(text);
  if (seconds) return { unit: 'seconds', value: seconds };
  throw syntaxError(input, `"${text}" is not a frame count (2f) or a duration (0.5s, 500ms)`);
}

function parsePoint(text: string, input: string): Point {
  if (text === '') throw syntaxError(input, 'missing address');

  if (text.startsWith('#')) {
    const m = /^#(\d+)$/.exec(text);
    if (!m) throw syntaxError(input, '"#" must be followed by a frame number, e.g. #250');
    return { type: 'index', index: toSafeInt(m[1] as string, input) };
  }

  if (text.startsWith('-')) {
    const m = /^-(\d+)f$/.exec(text);
    if (!m) throw syntaxError(input, 'a leading "-" counts frames from the end, e.g. -1f');
    const n = toSafeInt(m[1] as string, input);
    if (n === 0) throw syntaxError(input, '-0f does not exist; -1f is the last frame');
    return { type: 'fromEnd', n };
  }

  if (text.startsWith('@')) {
    const m = MARKER_RE.exec(text);
    if (!m) throw syntaxError(input, 'a marker is written @name or @name+2f / @name-0.5s');
    const name = m[1] as string;
    if (m[2] === undefined) return { type: 'marker', name };
    const span = parseSpan(m[3] as string, input);
    const offset: Span =
      m[2] === '+'
        ? span
        : span.unit === 'frames'
          ? { unit: 'frames', value: -span.value }
          : { unit: 'seconds', value: rat(-span.value.n, span.value.d) };
    return { type: 'marker', name, offset };
  }

  const clock = CLOCK_RE.exec(text);
  if (clock && (clock[1] ?? clock[2] ?? clock[3] ?? clock[4]) !== undefined) {
    const h = clock[1] === undefined ? 0n : BigInt(toSafeInt(clock[1], input));
    const m = clock[2] === undefined ? 0n : BigInt(toSafeInt(clock[2], input));
    const s = clock[3] === undefined ? 0n : BigInt(toSafeInt(clock[3], input));
    const f = clock[4] === undefined ? 0 : toSafeInt(clock[4], input);
    return { type: 'clock', seconds: h * 3600n + m * 60n + s, frames: f };
  }

  const seconds = parseDurationSeconds(text);
  if (seconds) return { type: 'time', seconds };

  throw syntaxError(input, `"${text}" is not a recognized address`);
}

export function parseAddress(input: string): Address {
  let body = input.trim();
  let media: string | undefined;

  const mediaMatch = MEDIA_RE.exec(body);
  if (mediaMatch) {
    media = mediaMatch[1] as string;
    body = mediaMatch[2] as string;
  }

  const sep = body.indexOf('..');
  if (sep < 0) {
    if (body.includes(':')) throw syntaxError(input, 'a step (":2f") is only allowed on a range');
    const point = parsePoint(body, input);
    return media === undefined ? { kind: 'point', point } : { kind: 'point', media, point };
  }

  const startText = body.slice(0, sep);
  let rest = body.slice(sep + 2);
  const endExclusive = rest.startsWith('<');
  if (endExclusive) rest = rest.slice(1);

  let step: Span | undefined;
  const colon = rest.indexOf(':');
  if (colon >= 0) {
    step = parseSpan(rest.slice(colon + 1), input);
    rest = rest.slice(0, colon);
  }
  if (startText.includes(':')) throw syntaxError(input, 'the step goes after the end of the range: A..B:2f');

  const start = parsePoint(startText, input);
  const end = parsePoint(rest, input);
  const range: Address = { kind: 'range', start, end, endExclusive };
  if (media !== undefined) range.media = media;
  if (step !== undefined) range.step = step;
  return range;
}

// ---------------------------------------------------------------------------
// Resolution

export interface MediaContext {
  timeline: Timeline | TimelineSpec;
  /** Marker name -> frame index. */
  markers?: Readonly<Record<string, number>>;
}

export interface ResolveContext {
  /** Media used when the address has no `m1@` prefix. */
  media?: MediaContext;
  /** Media addressable with a prefix. */
  mediaById?: Readonly<Record<string, MediaContext>>;
}

export interface ResolvedAddress {
  kind: 'point' | 'range';
  mediaId?: string;
  /** First frame index (inclusive). */
  start: number;
  /** Last frame index (inclusive). Equal to start for a point. */
  end: number;
  /** Sampled frames when the range has a step. */
  frames?: number[];
  timeline: Timeline;
}

interface Resolver {
  timeline: Timeline;
  markers: Readonly<Record<string, number>> | undefined;
}

function lastAddress(timeline: Timeline): string {
  return `#${timeline.count - 1} (${formatFrame(timeline, timeline.count - 1)})`;
}

function outOfRange(timeline: Timeline, what: string): AulveError {
  return new AulveError(
    'E_OUT_OF_RANGE',
    `${what} is outside the media`,
    `Valid frames are #0..#${timeline.count - 1}; the last frame is ${lastAddress(timeline)}.`,
  );
}

function checkIndex(timeline: Timeline, index: number, what: string): number {
  if (!Number.isSafeInteger(index) || index < 0 || index >= timeline.count) throw outOfRange(timeline, what);
  return index;
}

function frameAtTime(timeline: Timeline, t: Rational, what: string): number {
  if (cmp(t, ZERO) < 0 || cmp(t, timeline.end) >= 0) throw outOfRange(timeline, what);
  return timeline.nearest(t);
}

function resolvePoint(r: Resolver, point: Point, input: string): number {
  const { timeline } = r;
  switch (point.type) {
    case 'index':
      return checkIndex(timeline, point.index, `Frame #${point.index}`);
    case 'clock': {
      const first = timeline.firstAtOrAfter(rat(point.seconds));
      return checkIndex(timeline, first + point.frames, `"${input}"`);
    }
    case 'time':
      return frameAtTime(timeline, point.seconds, `"${input}"`);
    case 'fromEnd':
      return checkIndex(timeline, timeline.count - point.n, `"${input}"`);
    case 'marker': {
      const known = r.markers ?? {};
      const base = Object.prototype.hasOwnProperty.call(known, point.name) ? known[point.name] : undefined;
      if (base === undefined) {
        const names = Object.keys(known);
        throw new AulveError(
          'E_UNKNOWN_MARKER',
          `Unknown marker "@${point.name}"`,
          names.length > 0
            ? `Known markers: ${names.slice(0, 20).map((n) => '@' + n).join(', ')}${names.length > 20 ? ', ...' : ''}`
            : 'No markers are defined for this media yet; run a scan or add a marker first.',
        );
      }
      checkIndex(timeline, base, `Marker "@${point.name}"`);
      if (!point.offset) return base;
      if (point.offset.unit === 'frames') return checkIndex(timeline, base + point.offset.value, `"${input}"`);
      return frameAtTime(timeline, add(timeline.timeOf(base), point.offset.value), `"${input}"`);
    }
  }
}

function pickMedia(address: Address, ctx: ResolveContext): { mediaId?: string; media: MediaContext } {
  if (address.media !== undefined) {
    const table = ctx.mediaById ?? {};
    const media = Object.prototype.hasOwnProperty.call(table, address.media) ? table[address.media] : undefined;
    if (!media) {
      const ids = Object.keys(table);
      throw new AulveError(
        'E_UNKNOWN_MEDIA',
        `Unknown media "${address.media}"`,
        ids.length > 0 ? `Known media: ${ids.join(', ')}` : 'This project has no media with ids yet.',
      );
    }
    return { mediaId: address.media, media };
  }
  if (!ctx.media) {
    throw new AulveError(
      'E_UNKNOWN_MEDIA',
      'The address does not name a media and there is no default media',
      'Prefix the address with a media id, e.g. m1@08s10f.',
    );
  }
  return { media: ctx.media };
}

const timelineCache = new WeakMap<object, Timeline>();

function toTimeline(value: Timeline | TimelineSpec): Timeline {
  if (isTimeline(value)) return value;
  let t = timelineCache.get(value);
  if (!t) {
    t = createTimeline(value);
    timelineCache.set(value, t);
  }
  return t;
}

export function resolveAddress(input: string | Address, ctx: ResolveContext): ResolvedAddress {
  const address = typeof input === 'string' ? parseAddress(input) : input;
  const label = typeof input === 'string' ? input.trim() : formatAst(address);
  const { mediaId, media } = pickMedia(address, ctx);
  const r: Resolver = { timeline: toTimeline(media.timeline), markers: media.markers };
  const withMedia = <T extends object>(o: T): T => (mediaId === undefined ? o : { ...o, mediaId });

  if (address.kind === 'point') {
    const i = resolvePoint(r, address.point, label);
    return withMedia({ kind: 'point', start: i, end: i, timeline: r.timeline });
  }

  const start = resolvePoint(r, address.start, label);
  let end = resolvePoint(r, address.end, label);
  if (address.endExclusive) end -= 1;
  if (end < start) {
    throw new AulveError(
      'E_RANGE_ORDER',
      `Range "${label}" is empty or ends before it starts`,
      'Write the earlier frame first. A..B includes B; A..<B stops just before B.',
    );
  }

  const result: ResolvedAddress = withMedia({ kind: 'range' as const, start, end, timeline: r.timeline });
  if (address.step) result.frames = sampleRange(r.timeline, start, end, address.step);
  return result;
}

function sampleRange(timeline: Timeline, start: number, end: number, step: Span): number[] {
  const badStep = () => new AulveError('E_BAD_STEP', 'The step must be greater than zero', 'Use e.g. :2f or :0.5s.');
  if (step.unit === 'frames') {
    if (step.value <= 0) throw badStep();
    const frames: number[] = [];
    for (let i = start; i <= end; i += step.value) frames.push(i);
    return frames;
  }
  if (cmp(step.value, ZERO) <= 0) throw badStep();
  const t0 = timeline.timeOf(start);
  const tEnd = timeline.timeOf(end);
  const frames: number[] = [];
  for (let k = 0n; ; k++) {
    const t = add(t0, mulInt(step.value, k));
    if (cmp(t, tEnd) > 0) break;
    const i = Math.min(Math.max(timeline.nearest(t), start), end);
    if (frames[frames.length - 1] !== i) frames.push(i);
  }
  return frames;
}

// ---------------------------------------------------------------------------
// Formatting

const pad = (value: bigint | number, width: number) => value.toString().padStart(width, '0');

/** Canonical `[hh h][mm m]ss s ff f` address of frame i. */
export function formatFrame(timeline: Timeline | TimelineSpec, i: number): string {
  const tl = toTimeline(timeline);
  if (!Number.isSafeInteger(i) || i < 0 || i >= tl.count) throw outOfRange(tl, `Frame #${i}`);
  const second = wholeSecondOf(tl, i);
  const f = i - tl.firstAtOrAfter(rat(second));
  const h = second / 3600n;
  const m = (second % 3600n) / 60n;
  const s = second % 60n;
  const frames = `${pad(s, 2)}s${pad(f, tl.frameDigits)}f`;
  if (h > 0n) return `${pad(h, 2)}h${pad(m, 2)}m${frames}`;
  if (m > 0n) return `${pad(m, 2)}m${frames}`;
  return frames;
}

/** Canonical address of a resolved point or range (ranges are written closed: A..B). */
export function formatResolved(r: ResolvedAddress): string {
  const prefix = r.mediaId === undefined ? '' : `${r.mediaId}@`;
  const start = formatFrame(r.timeline, r.start);
  return r.kind === 'point' ? prefix + start : `${prefix}${start}..${formatFrame(r.timeline, r.end)}`;
}

/** Parse, resolve and rewrite an address in canonical form. */
export function canonicalizeAddress(input: string, ctx: ResolveContext): string {
  return formatResolved(resolveAddress(input, ctx));
}

function formatSpan(span: Span, signed: boolean): string {
  if (span.unit === 'frames') return `${signed && span.value >= 0 ? '+' : ''}${span.value}f`;
  const v = span.value;
  const sign = v.n < 0n ? '-' : signed ? '+' : '';
  const abs = rat(v.n < 0n ? -v.n : v.n, v.d);
  return `${sign}${formatSeconds(abs)}`;
}

function formatSeconds(v: Rational): string {
  // Durations come from decimal input, so the denominator divides a power of ten.
  let scaled = v;
  let digits = 0;
  while (scaled.d !== 1n && digits < 12) {
    scaled = rat(scaled.n * 10n, scaled.d);
    digits++;
  }
  const text = scaled.n.toString().padStart(digits + 1, '0');
  return digits === 0 ? `${text}s` : `${text.slice(0, -digits)}.${text.slice(-digits)}s`;
}

function formatPoint(p: Point): string {
  switch (p.type) {
    case 'index':
      return `#${p.index}`;
    case 'clock':
      return `${p.seconds}s${p.frames}f`;
    case 'time':
      return formatSeconds(p.seconds);
    case 'fromEnd':
      return `-${p.n}f`;
    case 'marker':
      return `@${p.name}${p.offset ? formatSpan(p.offset, true) : ''}`;
  }
}

/** Write an AST back as text (not canonical: markers and times are kept as written). */
export function formatAst(a: Address): string {
  const prefix = a.media === undefined ? '' : `${a.media}@`;
  if (a.kind === 'point') return prefix + formatPoint(a.point);
  const step = a.step ? `:${formatSpan(a.step, false)}` : '';
  return `${prefix}${formatPoint(a.start)}..${a.endExclusive ? '<' : ''}${formatPoint(a.end)}${step}`;
}
