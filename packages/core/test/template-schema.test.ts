import { describe, expect, it } from 'vitest';
import {
  type ParamDef,
  ParamsFileSchema,
  TemplateManifestSchema,
  checkParamValue,
  createTimeline,
  frameSeconds,
  localize,
  parseFps,
  pieceTimelineFile,
  resolvePiece,
} from '../src/index.js';

const manifest = (params: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  schema: 'aulve.template/1',
  template: 'kinetic-title',
  name: { en: 'Kinetic title', 'zh-CN': '标题动效' },
  format: { width: 1080, height: 1920, fps: '30', durationInFrames: 150 },
  params,
  ...extra,
});

const PARAMS = [
  { key: 'title', type: 'text', default: 'Hello', maxLength: 40 },
  { key: 'size', type: 'number', default: 96, min: 12, max: 400, step: 1, unit: 'px' },
  { key: 'stagger', type: 'integer', default: 2, min: 0, max: 30 },
  { key: 'shadow', type: 'boolean', default: true },
  { key: 'accent', type: 'color', default: '#7c5cff' },
  { key: 'layout', type: 'choice', default: 'center', options: [{ value: 'center' }, { value: 'lower-third' }] },
  { key: 'background', type: 'media', default: null, accept: ['image', 'video'] },
  { key: 'easeIn', type: 'easing', default: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
];

describe('frame rates', () => {
  it('parse whole numbers and fractions, reduced', () => {
    expect(parseFps('30')).toEqual([30, 1]);
    expect(parseFps('30000/1001')).toEqual([30000, 1001]);
    expect(parseFps('60/2')).toEqual([30, 1]);
    expect(parseFps(' 24 ')).toEqual([24, 1]);
  });

  it('reject anything else', () => {
    for (const bad of ['0', '29.97', '-30', '30/0', '1000', 'thirty', '1/2']) expect(() => parseFps(bad), bad).toThrow(RangeError);
  });
});

describe('template manifest', () => {
  it('accepts every parameter type and fills defaults', () => {
    const m = TemplateManifestSchema.parse(manifest(PARAMS));
    expect(m.entry).toBe('index.html');
    expect(m.params.map((p) => p.type)).toEqual(['text', 'number', 'integer', 'boolean', 'color', 'choice', 'media', 'easing']);
  });

  it('rejects bad defaults, duplicate keys and bad formats', () => {
    const bad = (params: unknown[], extra: Record<string, unknown> = {}) => TemplateManifestSchema.safeParse(manifest(params, extra)).success;
    expect(bad([{ key: 'a', type: 'number', default: 5, min: 10 }])).toBe(false);
    expect(bad([{ key: 'a', type: 'number', default: 5, min: 10, max: 2 }])).toBe(false);
    expect(bad([{ key: 'a', type: 'choice', default: 'x', options: [{ value: 'y' }] }])).toBe(false);
    expect(bad([{ key: 'a', type: 'color', default: 'red' }])).toBe(false);
    expect(bad([{ key: 'a', type: 'easing', default: 'bounce' }])).toBe(false);
    expect(bad([{ key: 'a', type: 'text', default: '' }, { key: 'a', type: 'text', default: '' }])).toBe(false);
    expect(bad([{ key: '1a', type: 'text', default: '' }])).toBe(false);
    expect(bad([], { format: { width: 1081, height: 1920, fps: '30', durationInFrames: 150 } })).toBe(false); // odd width
    expect(bad([], { format: { width: 1080, height: 1920, fps: '29.97', durationInFrames: 150 } })).toBe(false);
    expect(bad([], { entry: '../index.html' })).toBe(false);
    expect(bad([], { entry: 'C:\\x.html' })).toBe(false);
    expect(bad([], { entry: 'pages/main.html' })).toBe(true);
  });

  it('keeps fields from newer versions', () => {
    const m = TemplateManifestSchema.parse(manifest([{ key: 'a', type: 'text', default: '', future: 1 }], { future: true }));
    expect(m).toMatchObject({ future: true, params: [{ future: 1 }] });
  });
});

describe('parameter values', () => {
  const defs = TemplateManifestSchema.parse(manifest(PARAMS)).params;
  const def = (key: string) => defs.find((d) => d.key === key) as ParamDef;

  it('are checked against their definition', () => {
    expect(checkParamValue(def('size'), 400)).toBeNull();
    expect(checkParamValue(def('size'), 401)).toMatch(/at most 400/);
    expect(checkParamValue(def('size'), Number.NaN)).toMatch(/number/);
    expect(checkParamValue(def('stagger'), 1.5)).toMatch(/whole/);
    expect(checkParamValue(def('title'), 'x'.repeat(41))).toMatch(/40/);
    expect(checkParamValue(def('accent'), '#AABBCCDD')).toBeNull();
    expect(checkParamValue(def('layout'), 'left')).toMatch(/"center"/);
    expect(checkParamValue(def('background'), 'm2')).toBeNull();
    expect(checkParamValue(def('background'), '../x')).toMatch(/media id/);
    expect(checkParamValue(def('easeIn'), 'ease-out')).toBeNull();
    expect(checkParamValue(def('shadow'), 'yes')).toMatch(/true or false/);
  });

  it('resolve over the defaults, reporting what is wrong without failing', () => {
    const m = TemplateManifestSchema.parse(manifest(PARAMS));
    const params = ParamsFileSchema.parse({
      schema: 'aulve.params/1',
      format: { durationInFrames: 90 },
      values: { title: '你好', size: 9999, unknown: 1 },
    });
    const r = resolvePiece(m, params);
    expect(r.format).toEqual({ width: 1080, height: 1920, fps: '30', durationInFrames: 90 });
    expect(r.values.title).toBe('你好');
    expect(r.values.size).toBe(96);
    expect(r.values.shadow).toBe(true);
    expect(r.issues).toEqual(['size: must be at most 400; using the default', 'unknown: the template has no such parameter']);
    expect(resolvePiece(m, null).values.title).toBe('Hello');
  });
});

describe('localize', () => {
  it('picks the language, its base, then English', () => {
    expect(localize({ en: 'Title', 'zh-CN': '标题' }, 'zh-CN')).toBe('标题');
    expect(localize({ en: 'Title', zh: '标题' }, 'zh-CN')).toBe('标题');
    expect(localize({ en: 'Title', 'zh-CN': '标题' }, 'ja')).toBe('Title');
    expect(localize('Same', 'zh-CN')).toBe('Same');
    expect(localize(undefined, 'en')).toBe('');
  });
});

describe('piece timeline', () => {
  it('is a constant-rate timeline of the piece length', () => {
    const file = pieceTimelineFile('p1', { width: 1920, height: 1080, fps: '30000/1001', durationInFrames: 300 });
    const tl = createTimeline(file.timeline);
    expect(tl.count).toBe(300);
    expect(frameSeconds(tl, 30)).toBeCloseTo(1.001, 9);
  });
});
