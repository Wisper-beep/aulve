import { describe, expect, it } from 'vitest';
import {
  INTERP_SCHEMA_ID,
  InterpretationSchema,
  NewFeedbackSchema,
  NewInterpretationSchema,
  interpretationFileName,
  interpretationJsonSchema,
  withElementKinds,
} from '../src/index.js';

describe('interpretation schema', () => {
  it('parses the design example and keeps unknown fields', () => {
    const i = InterpretationSchema.parse({
      schema: INTERP_SCHEMA_ID,
      brief: 'b-0001',
      summary: '0.8 s 推近到 1.2×，缓出，在 @beat8 落定',
      elements: [
        { kind: 'camera_path', at: '00s..00s48f', from: { scale: 1 }, to: { scale: 1.2 }, easing: 'cubic-bezier(0.22,1,0.36,1)' },
        { kind: 'marker', at: '@beat8', label: '落定' },
        { kind: 'region', at: '00s30f', geometry: { x: 0.1, y: 0.2, w: 0.5, h: 0.3 }, label: '标题出现位置', future: 1 },
      ],
      assumptions: ['原片配色不复刻'],
      questions: ['标题文字是否保持原片的逐字出现？'],
      plan: ['修改 camera 参数'],
      feedback: { revision: 1, decision: 'confirmed', at: '2026-12-05T10:05:00Z' },
      extra: true,
    });
    expect(i).toMatchObject({ revision: 1, history: [], extra: true });
    expect(i.elements[2]).toMatchObject({ future: 1 });
    expect(i.feedback).toMatchObject({ answers: [], edits: [], note: '' });
  });

  it('rejects unknown element kinds, decisions and a missing summary', () => {
    const base = { schema: INTERP_SCHEMA_ID, brief: 'b-0001', summary: 'x' };
    expect(InterpretationSchema.safeParse({ ...base, elements: [{ kind: 'sparkle' }] }).success).toBe(false);
    expect(InterpretationSchema.safeParse({ ...base, feedback: { revision: 1, decision: 'maybe', at: '2026-12-05T10:05:00Z' } }).success).toBe(false);
    expect(InterpretationSchema.safeParse({ ...base, summary: '  ' }).success).toBe(false);
    expect(InterpretationSchema.safeParse({ ...base, brief: 'brief-1' }).success).toBe(false);
  });

  it('takes new interpretations without store-owned fields', () => {
    expect(NewInterpretationSchema.parse({ summary: 'x' })).toEqual({ summary: 'x', elements: [], assumptions: [], questions: [], plan: [] });
    expect(NewInterpretationSchema.safeParse({ summary: 'x', revision: 3 }).success).toBe(false);
  });

  it('requires a note or an answer when asking for changes', () => {
    expect(NewFeedbackSchema.safeParse({ revision: 1, decision: 'confirmed' }).success).toBe(true);
    expect(NewFeedbackSchema.safeParse({ revision: 1, decision: 'revise' }).success).toBe(false);
    expect(NewFeedbackSchema.safeParse({ revision: 1, decision: 'revise', note: '   ' }).success).toBe(false);
    expect(NewFeedbackSchema.safeParse({ revision: 1, decision: 'revise', note: '慢一点' }).success).toBe(true);
    expect(NewFeedbackSchema.safeParse({ revision: 1, decision: 'rejected', answers: [{ question: 0, text: '是' }] }).success).toBe(true);
    expect(NewFeedbackSchema.safeParse({ revision: 1, decision: 'confirmed', answers: [{ question: 0, text: 'a' }, { question: 0, text: 'b' }] }).success).toBe(false);
  });

  it('names files after the brief and exports a JSON schema', () => {
    expect(interpretationFileName('b-0007')).toBe('b-0007.interp.json');
    expect(JSON.stringify(interpretationJsonSchema())).toContain('camera_path');
  });

  it('infers the kind of elements that only give a time', () => {
    const doc = withElementKinds({ summary: 'x', elements: [{ at: '01s00f..01s29f', label: '推近' }, { at: 'm1@02s00f' }, { label: '没有时间' }, { kind: 'color', at: '00s00f..00s01f' }] });
    expect((doc as { elements: unknown[] }).elements).toEqual([
      { kind: 'range', at: '01s00f..01s29f', label: '推近' },
      { kind: 'marker', at: 'm1@02s00f' },
      { label: '没有时间' },
      { kind: 'color', at: '00s00f..00s01f' },
    ]);
    expect(NewInterpretationSchema.safeParse(doc).success).toBe(false);
    expect(withElementKinds('not an object')).toBe('not an object');
  });
});
