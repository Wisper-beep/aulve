import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TimelineSpec } from '@aulve/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OpenProject } from '../src/shared/api.js';
import { createBrief, getBrief, markBriefSent, updateBrief } from '../src/main/project/brief-store.js';
import { getInterpretation, interpretationPath, writeFeedback, writeInterpretation } from '../src/main/project/interpretation-store.js';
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
    expect((await getInterpretation(project, 'b-0001'))?.feedback?.decision).toBe('confirmed');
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
    expect(await getInterpretation(project, 'b-0001')).toBeNull();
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

  it('never overwrites an unreadable file', async () => {
    await mkdir(join(project.dir, 'interpretations'), { recursive: true });
    await writeFile(interpretationPath(project.dir, 'b-0001'), '{ broken');
    expect(await codeOf(writeInterpretation(project, 'b-0001', first, options))).toBe('E_BAD_INTERPRETATION');
    expect(await readFile(interpretationPath(project.dir, 'b-0001'), 'utf8')).toBe('{ broken');
    await writeFile(interpretationPath(project.dir, 'b-0001'), JSON.stringify({ schema: 'aulve.interp/1', brief: 'b-0002', summary: 'x' }));
    expect(await codeOf(getInterpretation(project, 'b-0001'))).toBe('E_BAD_INTERPRETATION');
  });

  it('reads files an agent wrote by hand, with defaults', async () => {
    await mkdir(join(project.dir, 'interpretations'), { recursive: true });
    await writeFile(interpretationPath(project.dir, 'b-0001'), `﻿${JSON.stringify({ schema: 'aulve.interp/1', brief: 'b-0001', summary: '手写的理解', questions: ['要配乐吗？'] })}`);
    const i = await getInterpretation(project, 'b-0001');
    expect(i).toMatchObject({ revision: 1, elements: [], questions: ['要配乐吗？'], history: [] });
    const { interpretation } = await writeFeedback(project, 'b-0001', { revision: 1, decision: 'revise', answers: [{ question: 0, text: '要' }] }, options);
    expect(interpretation.feedback?.answers).toEqual([{ question: 0, text: '要' }]);
  });
});
