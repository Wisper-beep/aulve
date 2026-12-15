import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TimelineSpec } from '@aulve/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OpenProject } from '../src/shared/api.js';
import { addAnnotation, listAnnotations, removeAnnotation } from '../src/main/project/annotation-store.js';
import { createBrief, listBriefs } from '../src/main/project/brief-store.js';
import { planDelete, runDelete, undoDelete } from '../src/main/project/deletion.js';
import { createProject, writeManifest } from '../src/main/project/project-store.js';
import { emptyTrash } from '../src/main/project/trash.js';

let base: string;
let project: OpenProject;

const timeline: TimelineSpec = { kind: 'cfr', fps: [30, 1], frameCount: 90 };
const options = { timeline: async () => timeline };

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return (e as { code?: string }).code;
  }
};
const at = (...parts: string[]) => join(project.dir, ...parts);
const exists = (...parts: string[]) =>
  stat(at(...parts)).then(
    () => true,
    () => false,
  );
const put = async (rel: string, text = 'x') => {
  await mkdir(join(at(...rel.split('/')), '..'), { recursive: true });
  await writeFile(at(...rel.split('/')), text);
};
const trashOps = () => readdir(at('.aulve', 'trash')).catch(() => [] as string[]);

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'aulve 删除 '));
  const created = await createProject(join(base, '我的 项目'), { appVersion: '0.0.1' });
  const manifest = {
    ...created.manifest,
    media: [
      { id: 'm1', path: 'media/片段 一.mp4', label: '片段 一.mp4' },
      { id: 'm2', path: 'clips/b.mp4' },
      { id: 'm3', path: 'renders/成品.mp4' },
    ],
  };
  await writeManifest(created.dir, manifest);
  project = { ...created, manifest };
  for (const f of ['media/片段 一.mp4', 'clips/b.mp4', 'renders/成品.mp4', 'analysis/m1/fp1-x/scan.v2.json']) await put(f);
  await put('renders/成品.mp4.render.json', JSON.stringify({ piece: 'starter' }));
  await put('renders/.checks/成品.mp4/fp1-y/sync.v1.json');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('deleting media', () => {
  it('plans, removes with annotations, analyses and links, and undoes it all', async () => {
    const a1 = await addAnnotation(project, { media: 'm1', kind: 'range', at: '#1..#5' }, options);
    await addAnnotation(project, { media: 'm1', kind: 'comment', at: '#2', text: '这里' }, options);
    const b1 = await addAnnotation(project, { media: 'm2', kind: 'range', at: '#3', links: [{ to: { media: 'm1', id: a1.id }, rel: 'like' }] }, options);
    await createBrief(project, { title: '用到 m1', goal: 'analyze', sources: [{ media: 'm1', range: '#1..#4' }] }, options);

    const plan = await planDelete(project, { kind: 'media', id: 'm1' });
    expect(plan).toMatchObject({ target: { kind: 'media', id: 'm1' }, name: '片段 一.mp4', annotations: 2, links: 1, briefs: ['b-0001'], pieces: [] });
    expect(plan.file).toMatchObject({ inside: true, byDefault: true }); // a copy in media/
    expect((await planDelete(project, { kind: 'media', id: 'm2' })).file).toMatchObject({ inside: true, byDefault: false });

    const done = await runDelete(project, { kind: 'media', id: 'm1' }, { deleteFile: true });
    expect(done.media).toEqual(['m1']);
    expect(project.manifest.media.map((m) => m.id)).toEqual(['m2', 'm3']);
    expect(JSON.parse(await readFile(at('aulve.json'), 'utf8')).media.map((m: { id: string }) => m.id)).toEqual(['m2', 'm3']);
    expect(await exists('media', '片段 一.mp4')).toBe(false);
    expect(await exists('analysis', 'm1')).toBe(false);
    expect(await exists('annotations', 'm1.annotations.json')).toBe(false);
    expect((await listAnnotations(project, 'm2'))[0]!.links).toBeUndefined();
    expect((await listBriefs(project)).briefs).toHaveLength(1); // kept as it is
    expect(await trashOps()).toEqual([done.op]);

    const back = await undoDelete(project, done.op);
    expect(back).toMatchObject({ target: { kind: 'media', id: 'm1' }, media: ['m1'] });
    expect(project.manifest.media.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(await exists('media', '片段 一.mp4')).toBe(true);
    expect(await exists('analysis', 'm1', 'fp1-x', 'scan.v2.json')).toBe(true);
    expect((await listAnnotations(project, 'm1')).map((a) => a.id)).toEqual(['a-0001', 'a-0002']);
    expect((await listAnnotations(project, 'm2'))[0]!.links).toEqual([{ to: { media: 'm1', id: a1.id }, rel: 'like' }]);
    expect(b1.id).toBe('a-0003');
    expect(await trashOps()).toEqual([]);
    expect(await codeOf(undoDelete(project, done.op))).toBe('E_UNDO_GONE');

    // Without its file: the file stays where it is.
    await runDelete(project, { kind: 'media', id: 'm1' });
    expect(await exists('media', '片段 一.mp4')).toBe(true);
  });

  it('never gives a removed id again (media, annotations, briefs)', async () => {
    const a = await addAnnotation(project, { media: 'm3', kind: 'range', at: '#1' }, options);
    await runDelete(project, { kind: 'media', id: 'm3' });
    await runDelete(project, { kind: 'media', id: 'm2' });
    const { nextMediaId } = await import('../src/main/project/media-store.js');
    const { readIdMark } = await import('../src/main/project/ids.js');
    expect(nextMediaId(project.manifest.media, await readIdMark(project.dir, 'media'))).toBe('m4');
    expect((await addAnnotation(project, { media: 'm1', kind: 'range', at: '#2' }, options)).id).toBe(`a-000${Number(a.id.slice(-1)) + 1}`);

    const last = await addAnnotation(project, { media: 'm1', kind: 'range', at: '#3' }, options);
    await removeAnnotation(project, last.id);
    expect((await addAnnotation(project, { media: 'm1', kind: 'range', at: '#4' }, options)).id).not.toBe(last.id);

    const b = await createBrief(project, { title: 'x', goal: 'analyze', sources: [{ media: 'm1', range: '#1' }] }, options);
    await runDelete(project, { kind: 'brief', id: b.id });
    expect((await createBrief(project, { title: 'y', goal: 'analyze', sources: [{ media: 'm1', range: '#1' }] }, options)).id).toBe('b-0002');
  });
});

describe('deleting briefs, pieces, renders and files', () => {
  it('takes a brief with its interpretation and copies, and brings them back', async () => {
    const b = await createBrief(project, { title: '片头', goal: 'analyze', sources: [{ media: 'm1', range: '#1' }] }, options);
    await put(`interpretations/${b.id}.interp.json`, '{}');
    await put(`.aulve/interpretations/${b.id}.interp.json`, '{}');
    expect(await planDelete(project, { kind: 'brief', id: b.id })).toMatchObject({ name: '片头', status: 'draft', interpretation: true });

    const done = await runDelete(project, { kind: 'brief', id: b.id });
    for (const f of [`briefs/${b.id}.brief.json`, `.aulve/briefs/${b.id}.brief.json`, `interpretations/${b.id}.interp.json`, `.aulve/interpretations/${b.id}.interp.json`]) {
      expect(await exists(...f.split('/'))).toBe(false);
    }
    expect(await codeOf(planDelete(project, { kind: 'brief', id: b.id }))).toBe('E_UNKNOWN_BRIEF');
    await undoDelete(project, done.op);
    expect((await listBriefs(project)).briefs.map((x) => x.id)).toEqual([b.id]);
    expect(await exists('.aulve', 'briefs', `${b.id}.brief.json`)).toBe(true);
    expect(await exists('interpretations', `${b.id}.interp.json`)).toBe(true);
  });

  it('takes a piece folder, keeps its renders, and refuses while it renders', async () => {
    await put('templates/starter/index.html', '<p>');
    await put('templates/starter/params.json', '{}');
    expect(await planDelete(project, { kind: 'piece', id: 'starter' })).toMatchObject({ name: 'starter', renders: 1 });
    expect((await planDelete(project, { kind: 'piece', id: 'starter' }, { rendering: () => true })).blocked).toEqual({ code: 'rendering' });
    expect(await codeOf(runDelete(project, { kind: 'piece', id: 'starter' }, {}, { rendering: () => true }))).toBe('E_PIECE_RENDERING');
    await runDelete(project, { kind: 'piece', id: 'starter' });
    expect(await exists('templates', 'starter')).toBe(false);
    expect(await exists('renders', '成品.mp4')).toBe(true);
    expect(await codeOf(planDelete(project, { kind: 'piece', id: '../media' }))).toBe('E_PIECE_NOT_FOUND');
  });

  it('takes a render with its record and checks, and the media it was added as', async () => {
    expect(await planDelete(project, { kind: 'render', file: 'renders/成品.mp4' })).toMatchObject({ name: '成品.mp4', media: 'm3', annotations: 0 });
    const done = await runDelete(project, { kind: 'render', file: 'renders/成品.mp4' });
    expect(done.media).toEqual(['m3']);
    expect(project.manifest.media.map((m) => m.id)).toEqual(['m1', 'm2']);
    for (const f of ['renders/成品.mp4', 'renders/成品.mp4.render.json', 'renders/.checks/成品.mp4']) expect(await exists(...f.split('/'))).toBe(false);
    await undoDelete(project, done.op);
    expect(project.manifest.media.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(await exists('renders', '.checks', '成品.mp4', 'fp1-y', 'sync.v1.json')).toBe(true);
    expect(await codeOf(planDelete(project, { kind: 'render', file: 'media/片段 一.mp4' }))).toBe('E_NOT_A_RENDER');
  });

  it('resolves file tree paths, and protects what Aulve manages', async () => {
    await put('notes/想法.txt', 'a');
    await put('notes/草图/1.png', 'b');
    await put('templates/starter/index.html', '<p>');
    const b = await createBrief(project, { title: 'x', goal: 'analyze', sources: [{ media: 'm1', range: '#1' }] }, options);
    const kindOf = async (path: string) => {
      const p = await planDelete(project, { kind: 'path', path });
      return p.blocked ? `blocked:${p.blocked.code}` : p.target.kind;
    };
    expect(await kindOf('media/片段 一.mp4')).toBe('media');
    expect((await planDelete(project, { kind: 'path', path: 'clips\\b.mp4' })).file?.byDefault).toBe(true); // asked from the tree
    expect(await kindOf(`briefs/${b.id}.brief.json`)).toBe('brief');
    expect(await kindOf('templates/starter')).toBe('piece');
    expect(await kindOf('templates/starter/index.html')).toBe('path');
    expect(await kindOf('renders/成品.mp4.render.json')).toBe('render');
    expect(await kindOf('notes')).toBe('path');
    expect((await planDelete(project, { kind: 'path', path: 'notes' })).files).toBe(2);
    for (const p of ['aulve.json', 'briefs', 'media', 'annotations', 'analysis/m1/fp1-x/scan.v2.json', 'interpretations/x', '.aulve/ids.json', '']) expect(await kindOf(p)).toBe('blocked:protected');
    expect(await planDelete(project, { kind: 'path', path: 'clips' })).toMatchObject({ blocked: { code: 'media-inside', media: ['m2'] } });
    expect(await codeOf(planDelete(project, { kind: 'path', path: '../外面.txt' }))).toBe('E_OUTSIDE_PROJECT');
    expect(await codeOf(planDelete(project, { kind: 'path', path: 'notes/没有.txt' }))).toBe('E_NOT_FOUND');
    expect(await codeOf(runDelete(project, { kind: 'path', path: 'aulve.json' }))).toBe('E_PROTECTED');

    const done = await runDelete(project, { kind: 'path', path: 'notes' });
    expect(await exists('notes')).toBe(false);
    await put('notes/新的.txt');
    expect(await codeOf(undoDelete(project, done.op))).toBe('E_RESTORE_CONFLICT'); // something new is in the way
    expect(await exists('notes', '新的.txt')).toBe(true);
  });
});

describe('the trash', () => {
  it('sends every op but the kept one on, and keeps what the bin refuses', async () => {
    const a = await runDelete(project, { kind: 'media', id: 'm2' });
    const b = await runDelete(project, { kind: 'render', file: 'renders/成品.mp4' });
    expect((await trashOps()).sort()).toEqual([a.op, b.op].sort());
    const sent: string[] = [];
    expect(await emptyTrash(project.dir, async (p) => void sent.push(p), b.op)).toEqual({ sent: 1, failed: 0 });
    expect(sent.map((p) => p.split(/[\\/]/).pop())).toEqual([a.op]);
    expect(await emptyTrash(project.dir, async () => Promise.reject(new Error('no bin')))).toEqual({ sent: 0, failed: 2 });
    expect((await trashOps()).length).toBe(2); // the fake bin took nothing away, and nothing is erased outright
  });
});
