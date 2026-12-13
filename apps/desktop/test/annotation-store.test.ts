import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TimelineSpec } from '@aulve/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OpenProject } from '../src/shared/api.js';
import {
  addAnnotation,
  annotationsPath,
  listAnnotations,
  removeAnnotation,
  restoreAnnotation,
  updateAnnotation,
} from '../src/main/project/annotation-store.js';
import { createProject, writeManifest } from '../src/main/project/project-store.js';

let base: string;
let project: OpenProject;

const timelines: Record<string, TimelineSpec> = {
  m1: { kind: 'cfr', fps: [30, 1], frameCount: 90 },
  m2: { kind: 'cfr', fps: [30000, 1001], frameCount: 120 },
};
let clock = 0;
const options = {
  timeline: async (id: string) => {
    const t = timelines[id];
    if (!t) throw new Error(`no timeline for ${id}`);
    return t;
  },
  now: () => new Date(Date.UTC(2026, 11, 6, 10, 0, clock++)).toISOString(),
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
  base = await mkdtemp(join(tmpdir(), 'aulve 标注 '));
  const created = await createProject(join(base, 'p'), { appVersion: '0.0.1' });
  const manifest = {
    ...created.manifest,
    media: [
      { id: 'm1', path: 'media/a.webm' },
      { id: 'm2', path: 'media/b.webm' },
    ],
  };
  await writeManifest(created.dir, manifest);
  project = { ...created, manifest };
  clock = 0;
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('annotation store', () => {
  it('adds annotations with project-wide ids and canonical addresses', async () => {
    const a = await addAnnotation(project, { media: 'm1', kind: 'region', at: '#40', geometry: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, tags: ['camera', 'camera'] }, options);
    const b = await addAnnotation(project, { media: 'm2', kind: 'range', at: '1s..<2s', mark: 'keep' }, options);
    const c = await addAnnotation(project, { media: 'm1', kind: 'comment', at: 'm1@0.5s', text: '慢一点', created_by: 'agent' }, options);
    expect([a.id, b.id, c.id]).toEqual(['a-0001', 'a-0002', 'a-0003']);
    expect(a).toMatchObject({ at: '01s10f', tags: ['camera'], created_by: 'human' });
    expect(b.at).toBe('01s00f..01s29f'); // 30000/1001: the first frame at or after 2 s is #60, so ..<2s ends at #59
    expect(c).toMatchObject({ at: '00s15f', text: '慢一点', created_by: 'agent' });

    const file = JSON.parse(await readFile(annotationsPath(project.dir, 'm1'), 'utf8'));
    expect(file).toMatchObject({ schema: 'aulve.annotations/1', media: 'm1' });
    expect(file.annotations.map((x: { id: string }) => x.id)).toEqual(['a-0001', 'a-0003']);
    expect((await listAnnotations(project)).map((x) => x.id)).toEqual(['a-0001', 'a-0003', 'a-0002']);
    expect((await listAnnotations(project, 'm2')).map((x) => x.id)).toEqual(['a-0002']);
  });

  it('rejects bad input without writing anything', async () => {
    const bad = [
      { media: 'm9', kind: 'comment', at: '0s' },
      { media: 'm1', kind: 'comment', at: '10s' },
      { media: 'm1', kind: 'comment', at: 'm2@0s' },
      { media: 'm1', kind: 'region', at: '0s', geometry: { x: 0.5, y: 0.5, w: 0.6, h: 0.1 } },
      { media: 'm1', kind: 'comment', at: '0s', id: 'a-0042' },
    ];
    const codes = [];
    for (const input of bad) codes.push(await codeOf(addAnnotation(project, input, options)));
    expect(codes).toEqual(['E_UNKNOWN_MEDIA', 'E_OUT_OF_RANGE', 'E_UNKNOWN_MEDIA', 'E_BAD_ANNOTATION', 'E_BAD_ANNOTATION']);
    expect(await listAnnotations(project)).toEqual([]);
  });

  it('updates text, tags, mark, time and geometry', async () => {
    const a = await addAnnotation(project, { media: 'm1', kind: 'point', at: '0s', geometry: { x: 0.5, y: 0.5 }, mark: 'change' }, options);
    const u = await updateAnnotation(project, a.id, { text: 'here', tags: ['timing'], mark: null, at: '00s10f..00s20f', geometry: { x: 0.25, y: 0.75 } }, options);
    expect(u).toMatchObject({ id: a.id, text: 'here', tags: ['timing'], at: '00s10f..00s20f', geometry: { x: 0.25, y: 0.75 } });
    expect(u.mark).toBeUndefined();
    expect(u.updated_at).toBeDefined();
    expect(await codeOf(updateAnnotation(project, a.id, { geometry: { x: 0.5 } }, options))).toBe('E_BAD_ANNOTATION');
    expect(await codeOf(updateAnnotation(project, a.id, { kind: 'region' }, options))).toBe('E_BAD_ANNOTATION');
    expect(await codeOf(updateAnnotation(project, 'a-0099', { text: 'x' }, options))).toBe('E_UNKNOWN_ANNOTATION');
  });

  it('removes and restores with the same id; ids are never reused while the file keeps a higher one', async () => {
    const a = await addAnnotation(project, { media: 'm1', kind: 'comment', at: '0s' }, options);
    const b = await addAnnotation(project, { media: 'm1', kind: 'comment', at: '1s' }, options);
    const removed = await removeAnnotation(project, a.id);
    expect(removed.id).toBe('a-0001');
    expect((await addAnnotation(project, { media: 'm1', kind: 'comment', at: '2s' }, options)).id).toBe('a-0003');
    await restoreAnnotation(project, removed);
    expect((await listAnnotations(project, 'm1')).map((x) => x.id)).toEqual([b.id, 'a-0003', 'a-0001']);
    expect(await codeOf(restoreAnnotation(project, removed))).toBe('E_ANNOTATION_EXISTS');
  });

  it('links annotations across media; checks new links; keeps links to a deleted one so undo restores them', async () => {
    const ref = await addAnnotation(project, { media: 'm2', kind: 'region', at: '0s', geometry: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } }, options);
    const mine = await addAnnotation(project, { media: 'm1', kind: 'comment', at: '1s', links: [{ to: { media: 'm2', id: ref.id }, rel: 'like' }] }, options);
    expect(mine.links).toEqual([{ to: { media: 'm2', id: ref.id }, rel: 'like' }]);

    // Unknown target, wrong media, itself.
    expect(await codeOf(addAnnotation(project, { media: 'm1', kind: 'comment', at: '0s', links: [{ to: { media: 'm2', id: 'a-0099' }, rel: 'see' }] }, options))).toBe('E_UNKNOWN_ANNOTATION');
    expect(await codeOf(updateAnnotation(project, mine.id, { links: [{ to: { media: 'm1', id: ref.id }, rel: 'see' }] }, options))).toBe('E_BAD_LINK');
    expect(await codeOf(updateAnnotation(project, mine.id, { links: [{ to: { media: 'm1', id: mine.id }, rel: 'see' }] }, options))).toBe('E_BAD_LINK');

    // Two relations to one target; the same one twice is kept once.
    const both = await updateAnnotation(project, mine.id, { links: [...(mine.links ?? []), { to: { media: 'm2', id: ref.id }, rel: 'same', note: '同一个镜头' }, { to: { media: 'm2', id: ref.id }, rel: 'like' }] }, options);
    expect(both.links?.map((l) => l.rel)).toEqual(['like', 'same']);

    // The target is deleted: the link stays, a patch that keeps it still works, undo needs nothing more.
    const removed = await removeAnnotation(project, ref.id);
    const edited = await updateAnnotation(project, mine.id, { text: '还在', links: both.links }, options);
    expect(edited.links).toHaveLength(2);
    await restoreAnnotation(project, removed);
    expect((await updateAnnotation(project, mine.id, { links: [] }, options)).links).toBeUndefined();
  });

  it('serializes concurrent writes', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => addAnnotation(project, { media: i % 2 ? 'm1' : 'm2', kind: 'comment', at: `${i}f` }, options)));
    expect(new Set(results.map((r) => r.id)).size).toBe(12);
    expect((await listAnnotations(project)).length).toBe(12);
  });

  it('never overwrites a file it cannot read', async () => {
    await writeFile(annotationsPath(project.dir, 'm1'), '{ "schema": "aulve.annotations/1", "media": "m1", "annotations": [ { "id": "oops" } ] }');
    expect(await codeOf(listAnnotations(project, 'm1'))).toBe('E_BAD_ANNOTATIONS');
    expect(await codeOf(addAnnotation(project, { media: 'm1', kind: 'comment', at: '0s' }, options))).toBe('E_BAD_ANNOTATIONS');
    expect(await readFile(annotationsPath(project.dir, 'm1'), 'utf8')).toContain('"oops"');
    // Other media are unaffected.
    expect((await addAnnotation(project, { media: 'm2', kind: 'comment', at: '0s' }, options)).id).toBe('a-0001');
  });

  it('reads files written by hand (BOM, unknown fields)', async () => {
    const text = JSON.stringify({
      schema: 'aulve.annotations/1',
      media: 'm1',
      future: 1,
      annotations: [{ id: 'a-0007', media: 'm1', kind: 'comment', at: '00s05f', created_by: 'agent', created_at: '2026-12-06T09:00:00Z', extra: true }],
    });
    await writeFile(annotationsPath(project.dir, 'm1'), `﻿${text}`);
    const list = await listAnnotations(project, 'm1');
    expect(list[0]).toMatchObject({ id: 'a-0007', extra: true, tags: [] });
    expect((await addAnnotation(project, { media: 'm2', kind: 'comment', at: '0s' }, options)).id).toBe('a-0008');
    await updateAnnotation(project, 'a-0007', { text: 'kept' }, options);
    const file = JSON.parse(await readFile(annotationsPath(project.dir, 'm1'), 'utf8'));
    expect(file.future).toBe(1);
    expect(file.annotations[0]).toMatchObject({ extra: true, text: 'kept' });
  });
});
