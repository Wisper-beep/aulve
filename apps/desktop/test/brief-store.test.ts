import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TimelineSpec } from '@aulve/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OpenProject } from '../src/shared/api.js';
import { addAnnotation } from '../src/main/project/annotation-store.js';
import { briefPath, briefRelativePath, createBrief, getBrief, listBriefs, markBriefSent, updateBrief } from '../src/main/project/brief-store.js';
import { createProject, writeManifest } from '../src/main/project/project-store.js';

let base: string;
let project: OpenProject;
const timelines: Record<string, TimelineSpec> = {
  m1: { kind: 'cfr', fps: [30, 1], frameCount: 90 },
  m2: { kind: 'pts', timebase: [1, 1000], pts: [0, 50, 100, 2500, 2540], end: 2580 },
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
  base = await mkdtemp(join(tmpdir(), 'aulve 需求包 '));
  const created = await createProject(join(base, 'p'));
  const manifest = { ...created.manifest, media: [{ id: 'm1', path: 'media/a.webm' }, { id: 'm2', path: 'media/b.webm' }] };
  await writeManifest(created.dir, manifest);
  project = { ...created, manifest };
  clock = 0;
  await addAnnotation(project, { media: 'm1', kind: 'region', at: '1s', geometry: { x: 0, y: 0, w: 0.5, h: 0.5 }, tags: ['camera'] }, options);
  await addAnnotation(project, { media: 'm1', kind: 'range', at: '1s..2s', mark: 'keep' }, options);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('brief store', () => {
  it('creates briefs with resolved sources and sequential ids', async () => {
    const b = await createBrief(
      project,
      { title: '复刻推镜头', goal: 'replicate', sources: [{ media: 'm1', range: '1s..<2s' }], intent: '推近要慢', focus: ['camera', 'camera'], avoid: ['color'], annotations: ['a-0001'], keep: ['a-0002'] },
      options,
    );
    expect(b).toMatchObject({ schema: 'aulve.brief/1', id: 'b-0001', status: 'draft', focus: ['camera'], annotations: ['a-0001'], keep: ['a-0002'] });
    expect(b.sources).toEqual([{ media: 'm1', range: '01s00f..01s29f', frames: [30, 59], time: [1, 2] }]);
    const vfr = await createBrief(project, { title: 'vfr', goal: 'analyze', sources: [{ media: 'm2', range: '#2..#3' }] }, options);
    expect(vfr.id).toBe('b-0002');
    expect(vfr.sources[0]).toMatchObject({ range: '00s02f..02s00f', frames: [2, 3], time: [0.1, 2.54] });

    const onDisk = JSON.parse(await readFile(briefPath(project.dir, 'b-0001'), 'utf8'));
    expect(onDisk.title).toBe('复刻推镜头');
    expect(briefRelativePath('b-0001')).toBe('briefs/b-0001.brief.json');
    expect((await listBriefs(project)).briefs.map((x) => x.id)).toEqual(['b-0001', 'b-0002']);
  });

  it('rejects unknown media, annotations and contradictions', async () => {
    const bad = [
      { title: 't', goal: 'fix', sources: [{ media: 'm9', range: '0s' }] },
      { title: 't', goal: 'fix', annotations: ['a-0099'] },
      { title: 't', goal: 'fix', focus: ['color'], avoid: ['color'] },
      { title: 't', goal: 'fix', sources: [{ media: 'm1', range: '10s' }] },
      { title: '', goal: 'fix' },
    ];
    const codes = [];
    for (const input of bad) codes.push(await codeOf(createBrief(project, input, options)));
    expect(codes).toEqual(['E_UNKNOWN_MEDIA', 'E_UNKNOWN_ANNOTATION', 'E_BAD_BRIEF', 'E_OUT_OF_RANGE', 'E_BAD_BRIEF']);
    expect((await listBriefs(project)).briefs).toEqual([]);
  });

  it('updates fields and records when a brief is sent', async () => {
    const b = await createBrief(project, { title: 't', goal: 'fix', sources: [{ media: 'm1', range: '0s' }] }, options);
    const u = await updateBrief(project, b.id, { title: 'new', sources: [{ media: 'm1', range: '#10..#20' }], acceptance: ['落在 @beat8 ±2f'] }, options);
    expect(u).toMatchObject({ title: 'new', acceptance: ['落在 @beat8 ±2f'], sources: [{ range: '00s10f..00s20f', frames: [10, 20] }] });
    expect(u.updated_at).toBeDefined();
    const sent = await markBriefSent(project, b.id, options);
    expect(sent.status).toBe('sent');
    expect(sent.sent_at).toBeDefined();
    const again = await markBriefSent(project, b.id, options);
    expect(again.sent_at).toBe(sent.sent_at);
    await updateBrief(project, b.id, { status: 'done' }, options);
    expect((await markBriefSent(project, b.id, options)).status).toBe('done');
    expect(await codeOf(updateBrief(project, b.id, { id: 'b-0009' }, options))).toBe('E_BAD_BRIEF');
    expect(await codeOf(getBrief(project, 'b-0042'))).toBe('E_UNKNOWN_BRIEF');
  });

  it('lists the readable briefs and reports broken files without touching them', async () => {
    await createBrief(project, { title: 'ok', goal: 'fix' }, options);
    await writeFile(join(project.dir, 'briefs', 'b-0002.brief.json'), '{ not json');
    await writeFile(join(project.dir, 'briefs', 'b-0003.brief.json'), JSON.stringify({ schema: 'aulve.brief/1', id: 'b-0007', title: 'x', goal: 'fix', status: 'draft', created_at: '2026-12-06T10:00:00Z' }));
    const listing = await listBriefs(project);
    expect(listing.briefs.map((b) => b.id)).toEqual(['b-0001']);
    expect(listing.problems.map((p) => p.file.split(/[\\/]/).pop())).toEqual(['b-0002.brief.json', 'b-0003.brief.json']);
    expect(await readFile(join(project.dir, 'briefs', 'b-0002.brief.json'), 'utf8')).toBe('{ not json');
    // New ids skip past every existing file name.
    expect((await createBrief(project, { title: 'next', goal: 'fix' }, options)).id).toBe('b-0004');
  });
});
