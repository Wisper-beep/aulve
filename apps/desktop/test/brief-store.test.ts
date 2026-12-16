import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TimelineSpec, briefGate } from '@aulve/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OpenProject } from '../src/shared/api.js';
import { addAnnotation } from '../src/main/project/annotation-store.js';
import { briefPath, briefRelativePath, createBrief, getBrief, listBriefs, markBriefSent, syncBriefs, updateBrief } from '../src/main/project/brief-store.js';
import { writeFeedback, writeInterpretation } from '../src/main/project/interpretation-store.js';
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

  it('only lets a person send, finish and reopen a brief', async () => {
    const b = await createBrief(project, { title: 't', goal: 'fix', sources: [{ media: 'm1', range: '0s' }] }, options);
    for (const to of ['interpreted', 'confirmed'] as const) expect(await codeOf(updateBrief(project, b.id, { status: to }, options))).toBe('E_BAD_STATUS_CHANGE');
    await markBriefSent(project, b.id, options);
    expect(await codeOf(updateBrief(project, b.id, { status: 'draft' }, options))).toBe('E_BAD_STATUS_CHANGE');
    // The interpretation flow moves it on; the person cannot take the confirmation back by hand.
    await writeInterpretation(project, b.id, { summary: '推近' }, options);
    await writeFeedback(project, b.id, { revision: 1, decision: 'confirmed' }, options);
    expect(await codeOf(updateBrief(project, b.id, { status: 'sent' }, options))).toBe('E_BAD_STATUS_CHANGE');
    expect((await updateBrief(project, b.id, { status: 'done' }, options)).status).toBe('done');
    expect(await codeOf(updateBrief(project, b.id, { status: 'confirmed' }, options))).toBe('E_BAD_STATUS_CHANGE');
    expect((await updateBrief(project, b.id, { status: 'sent' }, options)).status).toBe('sent'); // reopened
  });
});

describe('brief files edited outside Aulve', () => {
  const file = (id: string) => briefPath(project.dir, id);
  const onDisk = async (id: string) => JSON.parse(await readFile(file(id), 'utf8')) as Record<string, unknown>;
  /** Rewrite a brief file the way an agent or an editor would. */
  const edit = async (id: string, change: Record<string, unknown>) => writeFile(file(id), JSON.stringify({ ...(await onDisk(id)), ...change }, null, 2));

  async function confirmedBrief(): Promise<string> {
    const b = await createBrief(project, { title: '推镜头', goal: 'replicate', sources: [{ media: 'm1', range: '1s..2s' }] }, options);
    await markBriefSent(project, b.id, options);
    await writeInterpretation(project, b.id, { summary: '推近' }, options);
    await writeFeedback(project, b.id, { revision: 1, decision: 'confirmed' }, options);
    return b.id;
  }

  it('keeps the confirmation when an agent rewrites the brief with another status, and keeps its other edits', async () => {
    const id = await confirmedBrief();
    const sentAt = (await getBrief(project, id)).sent_at;
    await edit(id, { status: 'sent', sent_at: '2027-01-01T00:00:00.000Z', intent: '再快一点' });
    // Reads already see Aulve's status, before the watcher has run.
    expect(await getBrief(project, id)).toMatchObject({ status: 'confirmed', sent_at: sentAt, intent: '再快一点' });
    expect((await listBriefs(project)).briefs[0]).toMatchObject({ status: 'confirmed' });
    // The sync puts the status back into the file, and says so (for the activity history).
    const seen: string[] = [];
    expect(await syncBriefs(project, (b, what, key) => seen.push(`${b}:${what}:${key.length > 0}`))).toEqual([id]);
    expect(seen).toEqual([`${id}:restored:true`]);
    expect(await onDisk(id)).toMatchObject({ status: 'confirmed', sent_at: sentAt, intent: '再快一点' });
    expect(await syncBriefs(project, (b, what) => seen.push(`${b}:${what}`))).toEqual([]);
    expect(seen).toHaveLength(1);
  });

  it('goes on when the observer of outside changes fails', async () => {
    const id = await confirmedBrief();
    await edit(id, { status: 'sent' });
    const broken = () => {
      throw new Error('history unwritable');
    };
    expect(await syncBriefs(project, broken)).toEqual([id]);
    expect((await onDisk(id)).status).toBe('confirmed');
  });

  it('does not let a file confirm or finish a brief', async () => {
    const b = await createBrief(project, { title: 't', goal: 'fix', sources: [{ media: 'm1', range: '0s' }] }, options);
    await markBriefSent(project, b.id, options);
    for (const status of ['confirmed', 'done', 'interpreted', 'draft']) {
      await edit(b.id, { status });
      expect((await getBrief(project, b.id)).status).toBe('sent');
    }
    await syncBriefs(project);
    expect((await onDisk(b.id)).status).toBe('sent');
  });

  it('lets only the person mark a brief as not needing confirmation', async () => {
    const b = await createBrief(project, { title: 't', goal: 'fix', sources: [{ media: 'm1', range: '0s' }] }, options);
    await markBriefSent(project, b.id, options);
    expect(briefGate(await getBrief(project, b.id))).toBe('not-confirmed');
    // An agent rewriting the file cannot let itself through.
    await edit(b.id, { skip_confirmation: true });
    expect((await getBrief(project, b.id)).skip_confirmation).toBeUndefined();
    await syncBriefs(project);
    expect((await onDisk(b.id)).skip_confirmation).toBeUndefined();
    // The person can, in the composer.
    await updateBrief(project, b.id, { skip_confirmation: true }, options);
    expect(briefGate(await getBrief(project, b.id))).toBeNull();
    await edit(b.id, { skip_confirmation: false });
    expect((await getBrief(project, b.id)).skip_confirmation).toBe(true);
    await updateBrief(project, b.id, { status: 'done' }, options);
    expect(briefGate(await getBrief(project, b.id))).toBe('done');
  });

  it('keeps a brief marked done when its file is rewritten', async () => {
    const id = await confirmedBrief();
    await updateBrief(project, id, { status: 'done' }, options);
    await edit(id, { status: 'confirmed' });
    expect((await getBrief(project, id)).status).toBe('done');
    // A direct interpretation write is still refused because the brief is done.
    await expect(writeInterpretation(project, id, { summary: '又改了' }, options)).rejects.toMatchObject({ code: 'E_BRIEF_DONE' });
  });

  it('takes other edits as they are and follows them in its copy', async () => {
    const id = await confirmedBrief();
    await edit(id, { title: '改过的标题' });
    const seen: string[] = [];
    expect(await syncBriefs(project, (b, what) => seen.push(`${b}:${what}`))).toEqual([]);
    expect(seen).toEqual([`${id}:edited`]);
    expect(await onDisk(id)).toMatchObject({ title: '改过的标题', status: 'confirmed' });
    const copy = JSON.parse(await readFile(join(project.dir, '.aulve', 'briefs', `${id}.brief.json`), 'utf8'));
    expect(copy.title).toBe('改过的标题');
  });

  it('takes files without a copy as they are (a fresh clone, an older project, a brief an agent created)', async () => {
    const id = await confirmedBrief();
    await updateBrief(project, id, { status: 'done' }, options);
    await rm(join(project.dir, '.aulve'), { recursive: true, force: true }); // as after git clone
    expect((await getBrief(project, id)).status).toBe('done');
    await writeFile(file('b-0002'), JSON.stringify({ schema: 'aulve.brief/1', id: 'b-0002', title: '外部写入', goal: 'analyze', status: 'sent', created_at: '2026-12-06T10:00:00Z' }));
    expect(await syncBriefs(project)).toEqual([]);
    expect((await getBrief(project, 'b-0002')).status).toBe('sent');
    // From now on the copies protect them.
    await edit(id, { status: 'sent' });
    expect((await getBrief(project, id)).status).toBe('done');
  });

  it('forgets the copy of a removed brief and leaves unreadable files alone', async () => {
    const id = await confirmedBrief();
    await rm(file(id));
    await syncBriefs(project);
    await writeFile(file(id), '{ broken');
    expect(await syncBriefs(project)).toEqual([]);
    expect(await readFile(file(id), 'utf8')).toBe('{ broken');
    // A new file under the same id is taken as it is: the old copy is gone.
    await writeFile(file(id), JSON.stringify({ schema: 'aulve.brief/1', id, title: '新的', goal: 'fix', status: 'draft', created_at: '2026-12-06T10:00:00Z' }));
    expect((await getBrief(project, id)).status).toBe('draft');
  });
});
