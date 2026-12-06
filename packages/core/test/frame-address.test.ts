import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AulveError,
  type MediaContext,
  type ResolveContext,
  type TimelineSpec,
  formatAst,
  formatFrame,
  formatResolved,
  parseAddress,
  resolveAddress,
} from '../src/index.js';

interface CaseMedia {
  timeline: string;
  markers?: string;
}

interface Case {
  note?: string;
  timeline?: string;
  markers?: string;
  media?: Record<string, CaseMedia>;
  input: string;
  error?: string;
  mediaId?: string;
  start?: number;
  end?: number;
  frames?: number[];
  canonical?: string;
}

interface Spec {
  timelines: Record<string, TimelineSpec>;
  markerSets: Record<string, Record<string, number>>;
  cases: Case[];
  format: { timeline: string; frame: number; expect: string }[];
}

const spec = JSON.parse(
  readFileSync(new URL('../../../spec/frame-address/cases.json', import.meta.url), 'utf8'),
) as Spec;

function mediaContext(timeline: string, markers?: string): MediaContext {
  const tl = spec.timelines[timeline];
  if (!tl) throw new Error(`unknown timeline ${timeline} in cases.json`);
  const ctx: MediaContext = { timeline: tl };
  if (markers !== undefined) {
    const set = spec.markerSets[markers];
    if (!set) throw new Error(`unknown marker set ${markers} in cases.json`);
    ctx.markers = set;
  }
  return ctx;
}

function contextFor(c: Case): ResolveContext {
  const ctx: ResolveContext = {};
  if (c.timeline !== undefined) ctx.media = mediaContext(c.timeline, c.markers);
  if (c.media) {
    ctx.mediaById = Object.fromEntries(
      Object.entries(c.media).map(([id, m]) => [id, mediaContext(m.timeline, m.markers)]),
    );
  }
  return ctx;
}

describe('frame address conformance (spec/frame-address/cases.json)', () => {
  for (const c of spec.cases) {
    const title = `${JSON.stringify(c.input)} on ${c.timeline ?? 'no default media'}${c.note ? ` (${c.note})` : ''}`;
    it(title, () => {
      const ctx = contextFor(c);
      if (c.error) {
        let caught: unknown;
        try {
          resolveAddress(c.input, ctx);
        } catch (e) {
          caught = e;
        }
        expect(caught, 'expected an error').toBeInstanceOf(AulveError);
        expect((caught as AulveError).code).toBe(c.error);
        expect((caught as AulveError).hint, 'errors carry a hint').toBeTruthy();
        return;
      }
      const r = resolveAddress(c.input, ctx);
      expect(r.start).toBe(c.start);
      expect(r.end).toBe(c.end);
      expect(r.frames).toEqual(c.frames);
      expect(r.mediaId).toBe(c.mediaId);
      expect(formatResolved(r)).toBe(c.canonical);
      // The canonical form must resolve to the same frames (round trip).
      const again = resolveAddress(formatResolved(r), ctx);
      expect([again.start, again.end]).toEqual([r.start, r.end]);
    });
  }

  for (const f of spec.format) {
    it(`formats #${f.frame} on ${f.timeline} as ${f.expect}`, () => {
      expect(formatFrame(spec.timelines[f.timeline]!, f.frame)).toBe(f.expect);
    });
  }
});

describe('frame address AST', () => {
  it('writes an AST back as text', () => {
    for (const text of ['m1@@beat12-0.5s..<-1f:0.25s', '#0..#9:3f', '@cut3+2f', '0.5s']) {
      expect(formatAst(parseAddress(text))).toBe(text);
    }
    expect(formatAst(parseAddress('500ms'))).toBe('0.5s');
  });

  it('every frame of a long ntsc timeline round-trips through its canonical form', () => {
    const timeline: TimelineSpec = { kind: 'cfr', fps: [30000, 1001], frameCount: 5000 };
    const ctx: ResolveContext = { media: { timeline } };
    for (let i = 0; i < 5000; i++) {
      const text = formatFrame(timeline, i);
      expect(resolveAddress(text, ctx).start).toBe(i);
    }
  });
});
