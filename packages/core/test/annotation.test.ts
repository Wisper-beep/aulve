import { describe, expect, it } from 'vitest';
import {
  ANNOTATIONS_SCHEMA_ID,
  AnnotationPatchSchema,
  AnnotationSchema,
  AnnotationsFileSchema,
  NewAnnotationSchema,
  annotationNumber,
  annotationsJsonSchema,
  applyAnnotationPatch,
  formatAnnotationId,
  dedupeLinks,
  isAulveError,
  normalizeTag,
  resolveAnnotationAt,
} from '../src/index.js';

const base = { id: 'a-0001', media: 'm1', at: '00s10f', created_by: 'human', created_at: '2026-12-06T10:00:00Z' } as const;
const cfr30 = { kind: 'cfr', fps: [30, 1], frameCount: 300 } as const;

describe('annotation schema', () => {
  it('normalizes typed tags and checks links', () => {
    expect(normalizeTag('#片头Logo')).toBe('片头logo');
    expect(normalizeTag('  Slow Zoom ')).toBe('slow-zoom');
    expect(normalizeTag('#')).toBeUndefined();
    expect(normalizeTag('a/b')).toBeUndefined();

    const link = { to: { media: 'm2', id: 'a-0003' }, rel: 'like', note: '照这个做' } as const;
    expect(AnnotationSchema.safeParse({ ...base, kind: 'comment', links: [link] }).success).toBe(true);
    expect(AnnotationSchema.safeParse({ ...base, kind: 'comment', links: [{ ...link, rel: 'copy' }] }).success).toBe(false);
    expect(AnnotationSchema.safeParse({ ...base, kind: 'comment', links: [{ ...link, to: { media: 'm2', id: 'x' } }] }).success).toBe(false);
    expect(NewAnnotationSchema.safeParse({ media: 'm1', kind: 'comment', at: '00s10f', links: [link] }).success).toBe(true);

    // One link per target and relation; an empty list removes them.
    expect(dedupeLinks([link, { ...link, note: 'later' }, { ...link, rel: 'same' }])).toEqual([{ ...link, note: 'later' }, { ...link, rel: 'same' }]);
    const a = AnnotationSchema.parse({ ...base, kind: 'comment', links: [link] });
    expect(applyAnnotationPatch(a, { links: [] }, '2026-12-13T00:00:00Z').links).toBeUndefined();
    expect(AnnotationPatchSchema.safeParse({ links: [link] }).success).toBe(true);
  });

  it('accepts each drawable kind with the geometry it needs', () => {
    expect(AnnotationSchema.parse({ ...base, kind: 'region', geometry: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } }).tags).toEqual([]);
    expect(AnnotationSchema.safeParse({ ...base, kind: 'point', geometry: { x: 1, y: 0 } }).success).toBe(true);
    expect(AnnotationSchema.safeParse({ ...base, kind: 'path', geometry: { points: [[0, 0], [1, 1]] } }).success).toBe(true);
    expect(AnnotationSchema.safeParse({ ...base, kind: 'stroke', geometry: { points: [[0.1, 0.1], [0.2, 0.3], [0.4, 0.2]] } }).success).toBe(true);
    expect(AnnotationSchema.safeParse({ ...base, kind: 'range', at: '00s10f..01s10f', mark: 'keep', tags: ['camera', 'easing'] }).success).toBe(true);
  });

  it('rejects geometry that does not fit the kind', () => {
    const bad = [
      { kind: 'region' },
      { kind: 'region', geometry: { x: 0.8, y: 0, w: 0.3, h: 0.1 } },
      { kind: 'region', geometry: { x: 0, y: 0, w: 0, h: 0.1 } },
      { kind: 'point', geometry: { x: 0.5 } },
      { kind: 'path', geometry: { points: [[0, 0]] } },
      { kind: 'stroke', geometry: { points: [[0, 0], [1.2, 0]] } },
      { kind: 'range', geometry: { x: 0, y: 0 } },
      { kind: 'comment', geometry: { x: 0, y: 0 } },
    ];
    for (const extra of bad) expect(AnnotationSchema.safeParse({ ...base, ...extra }).success, JSON.stringify(extra)).toBe(false);
  });

  it('checks ids, tags, marks and times', () => {
    expect(AnnotationSchema.safeParse({ ...base, id: 'a-1', kind: 'comment' }).success).toBe(false);
    expect(AnnotationSchema.safeParse({ ...base, kind: 'comment', tags: ['Camera'] }).success).toBe(false);
    expect(AnnotationSchema.safeParse({ ...base, kind: 'comment', tags: ['my-tag2'] }).success).toBe(true);
    expect(AnnotationSchema.safeParse({ ...base, kind: 'comment', tags: ['片头logo', 'logo_2'] }).success).toBe(true);
    expect(AnnotationSchema.safeParse({ ...base, kind: 'comment', tags: ['two words'] }).success).toBe(false);
    expect(AnnotationSchema.safeParse({ ...base, kind: 'comment', mark: 'maybe' }).success).toBe(false);
    expect(AnnotationSchema.safeParse({ ...base, kind: 'comment', created_at: 'yesterday' }).success).toBe(false);
  });

  it('keeps fields written by newer versions', () => {
    const a = AnnotationSchema.parse({ ...base, kind: 'choice', options: [{ id: 'v1' }], chose: 'v1' });
    expect(a).toMatchObject({ options: [{ id: 'v1' }], chose: 'v1' });
  });

  it('validates whole files: media and unique ids', () => {
    const ok = { schema: ANNOTATIONS_SCHEMA_ID, media: 'm1', annotations: [{ ...base, kind: 'comment' }] };
    expect(AnnotationsFileSchema.safeParse(ok).success).toBe(true);
    expect(AnnotationsFileSchema.safeParse({ ...ok, media: 'm2' }).success).toBe(false);
    expect(AnnotationsFileSchema.safeParse({ ...ok, annotations: [ok.annotations[0], ok.annotations[0]] }).success).toBe(false);
    expect(AnnotationsFileSchema.safeParse({ ...ok, schema: 'aulve.annotations/2' }).success).toBe(false);
  });

  it('parses new annotations strictly and defaults the author to human', () => {
    const n = NewAnnotationSchema.parse({ media: 'm1', kind: 'point', at: '1s', geometry: { x: 0.5, y: 0.5 } });
    expect(n.created_by).toBe('human');
    expect(NewAnnotationSchema.safeParse({ media: 'm1', kind: 'comment', at: '1s', id: 'a-0009' }).success).toBe(false);
  });

  it('applies patches: clear the mark, drop empty text, dedupe tags', () => {
    const a = AnnotationSchema.parse({ ...base, kind: 'comment', mark: 'change', text: 'slower' });
    const p = AnnotationPatchSchema.parse({ mark: null, text: '  ', tags: ['timing', 'timing', 'easing'] });
    const next = applyAnnotationPatch(a, p, '2026-12-06T11:00:00.000Z');
    expect(next.mark).toBeUndefined();
    expect(next.text).toBeUndefined();
    expect(next.tags).toEqual(['timing', 'easing']);
    expect(next.updated_at).toBe('2026-12-06T11:00:00.000Z');
    expect(a.mark).toBe('change'); // the original is untouched
    expect(AnnotationPatchSchema.safeParse({ kind: 'region' }).success).toBe(false);
  });

  it('formats and parses ids', () => {
    expect(formatAnnotationId(7)).toBe('a-0007');
    expect(formatAnnotationId(12345)).toBe('a-12345');
    expect(annotationNumber('a-0042')).toBe(42);
    expect(annotationNumber('b-0042')).toBeNull();
  });

  it('exports a JSON Schema', () => {
    const s = annotationsJsonSchema() as { properties?: Record<string, unknown> };
    expect(Object.keys(s.properties ?? {})).toEqual(expect.arrayContaining(['schema', 'media', 'annotations']));
  });
});

describe('resolveAnnotationAt', () => {
  it('canonicalizes points and ranges in the annotation media', () => {
    expect(resolveAnnotationAt('#40', 'm1', cfr30)).toEqual({ kind: 'point', start: 40, end: 40, canonical: '01s10f' });
    expect(resolveAnnotationAt('m1@00s10f..00s40f', 'm1', cfr30)).toEqual({ kind: 'range', start: 10, end: 40, canonical: '00s10f..01s10f' });
    expect(resolveAnnotationAt('1s..<2s', 'm1', cfr30).canonical).toBe('01s00f..01s29f');
    expect(resolveAnnotationAt('@cut3', 'm1', cfr30, { cut3: 100 }).canonical).toBe('03s10f');
  });

  it('rejects other media, steps and addresses past the end', () => {
    const codes = ['m2@1s', '0s..2s:2f', '20s'].map((at) => {
      try {
        resolveAnnotationAt(at, 'm1', cfr30);
        return 'ok';
      } catch (e) {
        return isAulveError(e) ? e.code : 'other';
      }
    });
    expect(codes).toEqual(['E_UNKNOWN_MEDIA', 'E_STEP_NOT_ALLOWED', 'E_OUT_OF_RANGE']);
  });
});
