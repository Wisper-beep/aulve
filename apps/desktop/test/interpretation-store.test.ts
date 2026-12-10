import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TimelineSpec } from '@aulve/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OpenProject } from '../src/shared/api.js';
import { createBrief, getBrief, markBriefSent, updateBrief } from '../src/main/project/brief-store.js';
import {
  getInterpretation,
  interpretationErrorPath,
  interpretationPath,
  readInterpretation,
  syncInterpretations,
  writeFeedback,
  writeInterpretation,
} from '../src/main/project/interpretation-store.js';
import { createProject, writeManifest } from '../src/main/project/project-store.js';

let base: string;
let project: OpenProject;
const timelines: Record<string, TimelineSpec> = {
  m1: { kind: 'cfr', fps: [30, 1], frameCount: 90 },
  m2: { kind: 'cfr', fps: [30000, 1001], frameCount: 300 },
};
let clock = 0;
const options = {
  timeline: async (id: string) => timelines[id] as TimelineSpec,
  now: () => new Date(Date.UTC(2026, 11, 6, 12, 0, clock++)).toISOString(),
};
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'aulve 理解 '));
  const created = await createProject(join(base, 'p'));
  const manifest = { ...created.manifest, media: [{ id: 'm1', path: 'media/a.webm' }, { id: 'm2', path: 'media/b.webm' }] };
  await writeManifest(created.dir, manifest);
  project = { ...created, manifest };
  clock = 0;
  await createBrief(project, { title: '推镜头', goal: 'replicate', sources: [{ media: 'm1', range: '1s..2s' }] }, options);
  await markBriefSent(project, 'b-0001', options);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const first = {
  summary: '0.8 s 推近到 1.2×，缓出',
  elements: [
    { kind: 'camera_path', at: '1s..1s24f', from: { scale: 1 }, to: { scale: 1.2 }, easing: 'ease-out' },
    { kind: 'marker', at: 'm2@1.5s', label: '落定' },
    { kind: 'color', color: '#ff8800', label: '强调色' },
  ],
  questions: ['标题要逐字出现吗？', '保留原片配色吗？'],
  assumptions: ['沿用模板字体'],
  plan: ['改 camera 参数', '渲染 0–3 s 预览'],
};

describe('interpretation store', () => {
  it('writes the first revision with resolved elements and marks the brief interpreted', async () => {
    const { interpretation, brief } = await writeInterpretation(project, 'b-0001', first, { ...options, agent: 'claude-code' });
    expect(interpretation).toMatchObject({ schema: 'aulve.interp/1', brief: 'b-0001', revision: 1, agent: 'claude-code', history: [] });
    expect(interpretation.elements[0]).toMatchObject({ media: 'm1', at: '01s00f..01s24f', frames: [30, 54], time: [1, 1.833333] });
    // A media prefix picks the media; the stored address drops it.
    expect(interpretation.elements[1]).toMatchObject({ media: 'm2', at: '01s15f', frames: [45, 45] });
    // Elements without a time keep no media.
    expect(interpretation.elements[2]).toEqual({ kind: 'color', color: '#ff8800', label: '强调色' });
    expect(brief.status).toBe('interpreted');
    expect((await getBrief(project, 'b-0001')).status).toBe('interpreted');
    const onDisk = JSON.parse(await readFile(interpretationPath(project.dir, 'b-0001'), 'utf8'));
    expect(onDisk.summary).toBe(first.summary);
  });

  it('confirms with answers; the agent sees the decision and the brief is confirmed', async () => {
    await writeInterpretation(project, 'b-0001', first, options);
    const { interpretation, brief } = await writeFeedback(project, 'b-0001', { revision: 1, decision: 'confirmed', answers: [{ question: 1, text: '不保留' }, { question: 0, text: '要' }] }, options);
    expect(interpretation.feedback).toMatchObject({ revision: 1, decision: 'confirmed', note: '', edits: [], answers: [{ question: 0, text: '要' }, { question: 1, text: '不保留' }] });
    expect(brief.status).toBe('confirmed');
    expect((await getInterpretation(project, 'b-0001', options))?.feedback?.decision).toBe('confirmed');
  });

  it('asking for changes hands the brief back; the next revision keeps the history', async () => {
    await writeInterpretation(project, 'b-0001', first, options);
    const sentBefore = (await getBrief(project, 'b-0001')).sent_at;
    const asked = await writeFeedback(project, 'b-0001', { revision: 1, decision: 'revise', note: '推近再慢一点' }, options);
    expect(asked.brief.status).toBe('sent');
    expect(asked.brief.sent_at).not.toBe(sentBefore);

    const second = await writeInterpretation(project, 'b-0001', { summary: '1.2 s 推近到 1.15×' }, options);
    expect(second.interpretation.revision).toBe(2);
    expect(second.interpretation.feedback).toBeUndefined();
    expect(second.interpretation.history).toEqual([
      { revision: 1, summary: first.summary, written_at: expect.any(String), feedback: expect.objectContaining({ decision: 'revise', note: '推近再慢一点' }) },
    ]);
    expect(second.brief.status).toBe('interpreted');
    // Feedback for the old revision is refused once a new one exists.
    expect(await codeOf(writeFeedback(project, 'b-0001', { revision: 1, decision: 'confirmed' }, options))).toBe('E_STALE_INTERPRETATION');
  });

  it('rejects bad input without touching the files', async () => {
    expect(await codeOf(writeFeedback(project, 'b-0001', { revision: 1, decision: 'confirmed' }, options))).toBe('E_NO_INTERPRETATION');
    expect(await codeOf(writeInterpretation(project, 'b-0009', first, options))).toBe('E_UNKNOWN_BRIEF');
    expect(await codeOf(writeInterpretation(project, 'b-0001', { summary: '' }, options))).toBe('E_BAD_INTERPRETATION');
    expect(await codeOf(writeInterpretation(project, 'b-0001', { summary: 'x', elements: [{ kind: 'marker', at: '9s' }] }, options))).toBe('E_BAD_INTERPRETATION');
    expect(await codeOf(writeInterpretation(project, 'b-0001', { summary: 'x', elements: [{ kind: 'marker', at: 'm9@1s' }] }, options))).toBe('E_BAD_INTERPRETATION');
    expect(await codeOf(writeInterpretation(project, 'b-0001', { summary: 'x', elements: [{ kind: 'marker', media: 'm1', at: 'm2@1s' }] }, options))).toBe('E_BAD_INTERPRETATION');
    expect(await getInterpretation(project, 'b-0001', options)).toBeNull();
    expect((await getBrief(project, 'b-0001')).status).toBe('sent');

    await writeInterpretation(project, 'b-0001', first, options);
    expect(await codeOf(writeFeedback(project, 'b-0001', { revision: 1, decision: 'revise' }, options))).toBe('E_BAD_FEEDBACK');
    expect(await codeOf(writeFeedback(project, 'b-0001', { revision: 1, decision: 'confirmed', answers: [{ question: 5, text: 'x' }] }, options))).toBe('E_BAD_FEEDBACK');
  });

  it('explains which element is wrong', async () => {
    try {
      await writeInterpretation(project, 'b-0001', { summary: 'x', elements: [{ kind: 'range', at: '1s' }, { kind: 'marker', at: '@beat8' }] }, options);
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).toMatch(/^elements\[1\]: /);
    }
  });

  it('needs a media for timed elements when the brief has no source', async () => {
    await createBrief(project, { title: '无来源', goal: 'generate' }, options);
    expect(await codeOf(writeInterpretation(project, 'b-0002', { summary: 'x', elements: [{ kind: 'marker', at: '1s' }] }, options))).toBe('E_BAD_INTERPRETATION');
    const ok = await writeInterpretation(project, 'b-0002', { summary: 'x', elements: [{ kind: 'marker', at: 'm1@1s' }] }, options);
    expect(ok.interpretation.elements[0]).toMatchObject({ media: 'm1', at: '01s00f' });
  });

  it('refuses briefs marked done', async () => {
    await writeInterpretation(project, 'b-0001', first, options);
    await updateBrief(project, 'b-0001', { status: 'done' }, options);
    expect(await codeOf(writeInterpretation(project, 'b-0001', first, options))).toBe('E_BRIEF_DONE');
    expect(await codeOf(writeFeedback(project, 'b-0001', { revision: 1, decision: 'confirmed' }, options))).toBe('E_BRIEF_DONE');
  });

  it('reads files an agent wrote by hand, with defaults', async () => {
    await direct('b-0001', `﻿${JSON.stringify({ schema: 'aulve.interp/1', brief: 'b-0001', summary: '手写的理解', questions: ['要配乐吗？'] })}`);
    const i = await getInterpretation(project, 'b-0001', options);
    expect(i).toMatchObject({ revision: 1, via: 'file', elements: [], questions: ['要配乐吗？'], history: [] });
    expect((await getBrief(project, 'b-0001')).status).toBe('interpreted');
    const { interpretation } = await writeFeedback(project, 'b-0001', { revision: 1, decision: 'revise', answers: [{ question: 0, text: '要' }] }, options);
    expect(interpretation.feedback?.answers).toEqual([{ question: 0, text: '要' }]);
  });
});

/** An agent writing the interpretation file itself, without MCP. */
const direct = async (id: string, doc: unknown) => {
  await mkdir(join(project.dir, 'interpretations'), { recursive: true });
  await writeFile(interpretationPath(project.dir, id), typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2));
};
const onDisk = async (id: string) => JSON.parse(await readFile(interpretationPath(project.dir, id), 'utf8')) as Record<string, unknown>;
const errorReport = async (id: string) => readFile(interpretationErrorPath(project.dir, id), 'utf8').then((t) => JSON.parse(t) as { error: { code: string; message: string } }, () => null);
/** What a revision says, without who wrote it, how or when. */
const said = (i: Record<string, unknown> | null) => {
  const { brief: _b, via: _v, agent: _a, written_at: _w, ...rest } = i ?? {};
  return rest;
};

describe('direct writes mean the same as MCP writes', () => {
  it('a first revision: same content, same resolved times, same brief status', async () => {
    await createBrief(project, { title: '同一来源', goal: 'replicate', sources: [{ media: 'm1', range: '1s..2s' }] }, options);
    await markBriefSent(project, 'b-0002', options);
    const viaMcp = await writeInterpretation(project, 'b-0001', first, options);
    await direct('b-0002', { schema: 'aulve.interp/1', brief: 'b-0002', ...first });
    const viaFile = await getInterpretation(project, 'b-0002', options);
    expect(viaMcp.interpretation.via).toBe('mcp');
    expect(viaFile?.via).toBe('file');
    expect(said(viaFile as never)).toEqual(said(viaMcp.interpretation as never));
    expect((await getBrief(project, 'b-0002')).status).toBe('interpreted');
    // The file now holds what Aulve made of it, like an MCP write.
    expect(said(await onDisk('b-0002'))).toEqual(said(viaMcp.interpretation as never));
  });

  it('a rewrite is the next revision; the person\'s response goes to history', async () => {
    await writeInterpretation(project, 'b-0001', first, options);
    await writeFeedback(project, 'b-0001', { revision: 1, decision: 'revise', note: '慢一点' }, options);
    // A typical agent edit: read the file, change the summary, write it back with everything else.
    const edited = { ...(await onDisk('b-0001')), summary: '1.2 s 推近到 1.2×' };
    await direct('b-0001', edited);
    const next = await getInterpretation(project, 'b-0001', options);
    expect(next).toMatchObject({ revision: 2, via: 'file', summary: '1.2 s 推近到 1.2×' });
    expect(next?.feedback).toBeUndefined();
    expect(next?.history).toEqual([expect.objectContaining({ revision: 1, summary: first.summary, feedback: expect.objectContaining({ decision: 'revise', note: '慢一点' }) })]);
    expect((await getBrief(project, 'b-0001')).status).toBe('interpreted');
    // Reading again changes nothing.
    expect((await getInterpretation(project, 'b-0001', options))?.revision).toBe(2);
  });

  it('a file cannot confirm itself', async () => {
    await writeInterpretation(project, 'b-0001', first, options);
    const forged = { ...(await onDisk('b-0001')), revision: 7, feedback: { revision: 1, decision: 'confirmed', at: '2026-12-06T12:00:00Z' } };
    await direct('b-0001', forged);
    const same = await getInterpretation(project, 'b-0001', options);
    expect(same).toMatchObject({ revision: 1 });
    expect(same?.feedback).toBeUndefined();
    expect((await onDisk('b-0001')).feedback).toBeUndefined();
    expect((await getBrief(project, 'b-0001')).status).toBe('interpreted');
    // New content with a forged confirmation: a new revision, unconfirmed.
    await direct('b-0001', { ...forged, summary: '换个说法' });
    const next = await getInterpretation(project, 'b-0001', options);
    expect(next).toMatchObject({ revision: 2, summary: '换个说法' });
    expect(next?.feedback).toBeUndefined();
    expect((await getBrief(project, 'b-0001')).status).toBe('interpreted');
  });

  it('a write Aulve cannot take is reported next to the file and pauses responses', async () => {
    await writeInterpretation(project, 'b-0001', first, options);
    const bad = JSON.stringify({ schema: 'aulve.interp/1', brief: 'b-0001', summary: 'x', elements: [{ kind: 'marker', at: '9s' }] });
    await direct('b-0001', bad);
    const state = await readInterpretation(project, 'b-0001', options);
    expect(state.interpretation?.revision).toBe(1);
    expect(state.rejected).toMatchObject({ code: 'E_BAD_INTERPRETATION' });
    expect(await readFile(interpretationPath(project.dir, 'b-0001'), 'utf8')).toBe(bad);
    expect((await errorReport('b-0001'))?.error.message).toMatch(/^elements\[0\]/);
    expect(await codeOf(getInterpretation(project, 'b-0001', options))).toBe('E_BAD_INTERPRETATION');
    expect(await codeOf(writeFeedback(project, 'b-0001', { revision: 1, decision: 'confirmed' }, options))).toBe('E_INTERPRETATION_REJECTED');
    expect((await getBrief(project, 'b-0001')).status).toBe('interpreted');

    // Broken JSON is reported the same way.
    await direct('b-0001', '{ broken');
    expect((await readInterpretation(project, 'b-0001', options)).rejected?.code).toBe('E_BAD_INTERPRETATION');
    expect(await readFile(interpretationPath(project.dir, 'b-0001'), 'utf8')).toBe('{ broken');

    // The next good write (here over MCP) replaces it; the rejected text is kept in .aulve.
    const fixed = await writeInterpretation(project, 'b-0001', { summary: '修好了' }, options);
    expect(fixed.interpretation.revision).toBe(2);
    expect(await errorReport('b-0001')).toBeNull();
    expect(await readFile(join(project.dir, '.aulve', 'interpretations', 'b-0001.rejected.txt'), 'utf8')).toBe('{ broken');
  });

  it('a fresh clone without Aulve\'s copy keeps a file Aulve wrote as it is', async () => {
    await writeInterpretation(project, 'b-0001', first, options);
    await writeFeedback(project, 'b-0001', { revision: 1, decision: 'confirmed' }, options);
    await rm(join(project.dir, '.aulve', 'interpretations'), { recursive: true, force: true });
    const kept = await getInterpretation(project, 'b-0001', options);
    expect(kept).toMatchObject({ revision: 1, via: 'mcp', feedback: { decision: 'confirmed' } });
    expect((await getBrief(project, 'b-0001')).status).toBe('confirmed');
  });

  it('a sweep takes in files written while the app was closed', async () => {
    await direct('b-0001', { schema: 'aulve.interp/1', brief: 'b-0001', summary: '离线写的' });
    const seen: string[] = [];
    expect(await syncInterpretations(project, null, { ...options, observe: (b, what) => seen.push(`${b}:${what}`) })).toEqual(['b-0001']);
    expect(seen).toEqual(['b-0001:revision']);
    expect((await getBrief(project, 'b-0001')).status).toBe('interpreted');
    expect(await syncInterpretations(project, null, options)).toEqual([]);
  });

  it('a direct write to a brief marked done is refused like an MCP write', async () => {
    await writeInterpretation(project, 'b-0001', first, options);
    await updateBrief(project, 'b-0001', { status: 'done' }, options);
    await direct('b-0001', { ...(await onDisk('b-0001')), summary: '完成后又改' });
    expect((await readInterpretation(project, 'b-0001', options)).rejected?.code).toBe('E_BRIEF_DONE');
    expect((await getBrief(project, 'b-0001')).status).toBe('done');
  });

  it('removing the file removes the interpretation', async () => {
    await writeInterpretation(project, 'b-0001', first, options);
    await rm(interpretationPath(project.dir, 'b-0001'));
    expect(await getInterpretation(project, 'b-0001', options)).toBeNull();
  });

  it('elements that only give a time get a kind, over MCP and in the file alike', async () => {
    await createBrief(project, { title: '同一来源', goal: 'replicate', sources: [{ media: 'm1', range: '1s..2s' }] }, options);
    await markBriefSent(project, 'b-0002', options);
    const elements = [{ at: '00s00f..00s29f', label: '保持原画' }, { at: '01s00f', label: '开始推近' }];
    const viaMcp = await writeInterpretation(project, 'b-0001', { summary: '推近', elements }, options);
    await direct('b-0002', { schema: 'aulve.interp/1', brief: 'b-0002', summary: '推近', elements });
    const viaFile = await getInterpretation(project, 'b-0002', options);
    expect(viaMcp.interpretation.elements.map((e) => e.kind)).toEqual(['range', 'marker']);
    expect(said(viaFile as never)).toEqual(said(viaMcp.interpretation as never));
  });
});
