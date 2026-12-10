import { describe, expect, it } from 'vitest';
import {
  BRIEF_SCHEMA_ID,
  BriefPatchSchema,
  BriefSchema,
  NewBriefSchema,
  briefGuidance,
  briefJsonSchema,
  briefNumber,
  createTimeline,
  formatBriefId,
  frameEndSeconds,
} from '../src/index.js';

const base = {
  schema: BRIEF_SCHEMA_ID,
  id: 'b-0001',
  title: '复刻 0:12–0:15 的推镜头入场',
  goal: 'replicate',
  status: 'draft',
  created_at: '2026-12-06T10:00:00Z',
} as const;

describe('brief schema', () => {
  it('fills defaults and keeps unknown fields', () => {
    const b = BriefSchema.parse({ ...base, sources: [{ media: 'm1', range: '12s00f..15s00f', frames: [360, 450], time: [12, 15.0333], extra: 1 }], future: true });
    expect(b).toMatchObject({ intent: '', focus: [], avoid: [], annotations: [], keep: [], acceptance: [], future: true });
    expect(b.sources[0]).toMatchObject({ extra: 1 });
  });

  it('rejects contradictions and bad values', () => {
    expect(BriefSchema.safeParse({ ...base, focus: ['color'], avoid: ['color'] }).success).toBe(false);
    expect(BriefSchema.safeParse({ ...base, annotations: ['a-0001'], keep: ['a-0001'] }).success).toBe(false);
    expect(BriefSchema.safeParse({ ...base, goal: 'surprise' }).success).toBe(false);
    expect(BriefSchema.safeParse({ ...base, status: 'shipped' }).success).toBe(false);
    expect(BriefSchema.safeParse({ ...base, id: 'b1' }).success).toBe(false);
    expect(BriefSchema.safeParse({ ...base, title: '   ' }).success).toBe(false);
    expect(BriefSchema.safeParse({ ...base, acceptance: [''] }).success).toBe(false);
  });

  it('parses new briefs strictly and patches', () => {
    const n = NewBriefSchema.parse({ title: 't', goal: 'fix', sources: [{ media: 'm1', range: '1s' }] });
    expect(n.annotations).toEqual([]);
    expect(NewBriefSchema.safeParse({ title: 't', goal: 'fix', status: 'done' }).success).toBe(false);
    expect(NewBriefSchema.safeParse({ title: 't', goal: 'fix', sources: [{ media: 'm1', range: '1s', frames: [1, 2] }] }).success).toBe(false);
    expect(BriefPatchSchema.safeParse({ status: 'done' }).success).toBe(true);
    expect(BriefPatchSchema.safeParse({ id: 'b-0002' }).success).toBe(false);
  });

  it('carries analysis references pinned by Aulve; new briefs and patches pick result files', () => {
    const ref = { kind: 'sync', media: 'm1', stem: 'sync', summary: '3 picture events; 1 out of sync', file: 'analysis/m1/fp1/sync.v1.audio3.scan1.json', uri: 'aulve://analysis/m1/fp1/sync.v1.audio3.scan1.json', fingerprint: 'fp1', version: 1, sha256: 'a'.repeat(64) };
    const b = BriefSchema.parse({ ...base, analysis: [ref] });
    expect(b.analysis).toEqual([{ ...ref, images: [] }]);
    expect(BriefSchema.parse({ ...base, analysis: { scan: 'old placeholder' } }).analysis).toEqual([]);
    expect(BriefSchema.safeParse({ ...base, analysis: [{ ...ref, sha256: 'nope' }] }).success).toBe(false);
    expect(NewBriefSchema.parse({ title: 't', goal: 'fix', analysis: ['analysis/m1/fp1/scan.v1.json'] }).analysis).toEqual(['analysis/m1/fp1/scan.v1.json']);
    expect(NewBriefSchema.parse({ title: 't', goal: 'fix' }).analysis).toEqual([]);
    expect(BriefPatchSchema.safeParse({ analysis: [] }).success).toBe(true);
  });

  it('formats ids and exports a JSON Schema', () => {
    expect(formatBriefId(3)).toBe('b-0003');
    expect(briefNumber('b-0042')).toBe(42);
    expect(briefNumber('a-0042')).toBeNull();
    const s = briefJsonSchema() as { properties?: Record<string, unknown> };
    expect(Object.keys(s.properties ?? {})).toEqual(expect.arrayContaining(['schema', 'id', 'goal', 'sources', 'status']));
  });
});

describe('brief guidance', () => {
  const brief = BriefSchema.parse({ ...base, sources: [{ media: 'm1', range: '01s00f..02s00f' }] });
  const o = { projectDir: 'E:\\Projects\\我的 项目', briefPath: 'briefs/b-0001.brief.json' };

  it('names the project, the brief and how to read addresses (zh)', () => {
    const text = briefGuidance(brief, { ...o, language: 'zh-CN' });
    expect(text).toContain('b-0001「复刻 0:12–0:15 的推镜头入场」');
    expect(text).toContain('E:\\Projects\\我的 项目');
    expect(text).toContain('briefs/b-0001.brief.json');
    expect(text).toContain('`m1@01s00f..02s00f`');
    expect(text).toContain('等我确认');
  });

  it('has an English version', () => {
    const text = briefGuidance(brief, { ...o, language: 'en' });
    expect(text).toContain('Please work on Aulve brief b-0001');
    expect(text).toContain('wait for my confirmation');
    expect(text).not.toContain('MCP');
  });

  it('offers writing the interpretation file directly, with or without MCP', () => {
    for (const language of ['zh-CN', 'en'] as const) {
      for (const mcpUrl of [undefined, 'http://127.0.0.1:47821/mcp']) {
        const text = briefGuidance(brief, { ...o, language, ...(mcpUrl && { mcpUrl }) });
        expect(text).toContain('interpretations/b-0001.interp.json');
        expect(text).toContain('interpretations/b-0001.interp.error.json');
        expect(text).toContain('"schema": "aulve.interp/1"');
      }
    }
  });

  it('points to attached analysis results only when there are some', () => {
    const ref = { kind: 'scan', media: 'm1', stem: 'scan', summary: '3 shots', file: 'analysis/m1/fp1/scan.v1.json', uri: 'aulve://analysis/m1/fp1/scan.v1.json', fingerprint: 'fp1', version: 1, sha256: 'b'.repeat(64) };
    const withAnalysis = BriefSchema.parse({ ...base, sources: [{ media: 'm1', range: '01s00f..02s00f' }], analysis: [ref] });
    expect(briefGuidance(withAnalysis, { ...o, language: 'zh-CN' })).toContain('analysis 附了 1 项发出时已有的分析结果（scan）');
    expect(briefGuidance(withAnalysis, { ...o, language: 'en' })).toContain('analysis attaches 1 analysis result(s) that existed when the brief was sent (scan)');
    expect(briefGuidance(brief, { ...o, language: 'en' })).not.toContain('analysis attaches');
  });

  it('mentions the MCP tools only while the server runs', () => {
    const zh = briefGuidance(brief, { ...o, language: 'zh-CN', mcpUrl: 'http://127.0.0.1:47821/mcp' });
    expect(zh).toContain('http://127.0.0.1:47821/mcp');
    expect(zh).toContain('aulve_get_brief');
    expect(zh).toContain('aulve_write_interpretation');
    expect(zh).toContain('aulve_get_interpretation_feedback');
    expect(zh).toContain('没有连接时');
    const en = briefGuidance(brief, { ...o, language: 'en', mcpUrl: 'http://127.0.0.1:47821/mcp' });
    expect(en).toContain('aulve_get_selection');
    expect(en).toContain('aulve_write_interpretation');
    expect(briefGuidance(brief, { ...o, language: 'en' })).not.toContain('aulve_write_interpretation');
  });
});

describe('frameEndSeconds', () => {
  it('is the next frame time, or the end for the last frame', () => {
    const tl = createTimeline({ kind: 'pts', timebase: [1, 1000], pts: [0, 50, 2500], end: 2540 });
    expect(frameEndSeconds(tl, 0)).toBe(0.05);
    expect(frameEndSeconds(tl, 1)).toBe(2.5);
    expect(frameEndSeconds(tl, 2)).toBe(2.54);
  });
});
