import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AnalysisTask, OpenProject } from '../src/shared/api.js';
import { loadAnalysisResult, loadMarkers, loadTaskImage } from '../src/main/analysis/results.js';
import { addAnnotation } from '../src/main/project/annotation-store.js';
import { createProject, writeManifest } from '../src/main/project/project-store.js';

let base: string;
let project: OpenProject;

async function writeResult(kind: string, content: unknown, fingerprint = 'fp1'): Promise<void> {
  const dir = join(project.dir, 'analysis', 'm1', fingerprint);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${kind}.v1.json`), typeof content === 'string' ? content : JSON.stringify(content));
}
const writeScan = (content: unknown, fingerprint = 'fp1') => writeResult('scan', content, fingerprint);

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'aulve results 测试 '));
  const created = await createProject(join(base, 'p'));
  const manifest = { ...created.manifest, media: [{ id: 'm1', path: 'media/a.webm', fingerprint: 'fp1' }, { id: 'm2', path: 'media/b.webm' }] };
  await writeManifest(created.dir, manifest);
  project = { ...created, manifest };
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('analysis results', () => {
  it('reads the scan of the media content and its markers', async () => {
    expect(await loadAnalysisResult(project, 'm1', 'scan')).toBeNull();
    expect(await loadMarkers(project, 'm1')).toBeUndefined();
    await writeScan({ schema: 'aulve.scan/1', fingerprint: 'fp1', summary: { cuts: 1 }, markers: { cut1: 30, shot1: 0, shot2: 30, 'bad name': 3, peak1: -2, peak2: 1.5 } });
    expect(await loadAnalysisResult(project, 'm1', 'scan')).toMatchObject({ summary: { cuts: 1 } });
    expect(await loadMarkers(project, 'm1')).toEqual({ cut1: 30, shot1: 0, shot2: 30 });
  });

  it('ignores results of other content, broken files, unknown media and odd kind names', async () => {
    await writeScan({ fingerprint: 'old', markers: { cut1: 3 } });
    expect(await loadMarkers(project, 'm1')).toBeUndefined();
    await writeScan('{ not json');
    expect(await loadAnalysisResult(project, 'm1', 'scan')).toBeNull();
    expect(await loadAnalysisResult(project, 'm2', 'scan')).toBeNull(); // no fingerprint yet
    expect(await loadAnalysisResult(project, 'm9', 'scan')).toBeNull();
    expect(await loadAnalysisResult(project, 'm1', '../scan')).toBeNull();
  });

  it('notices a new result in place of a cached one', async () => {
    await writeScan({ fingerprint: 'fp1', markers: { cut1: 3 } });
    expect(await loadMarkers(project, 'm1')).toEqual({ cut1: 3 });
    await writeScan({ fingerprint: 'fp1', markers: { cut1: 4, cut2: 50 } });
    expect(await loadMarkers(project, 'm1')).toEqual({ cut1: 4, cut2: 50 });
  });

  it('merges the markers of the scan and the audio analysis, each with its own names', async () => {
    await writeResult('audio', { fingerprint: 'fp1', markers: { beat1: 0, beat2: 15, bar1: 0, onset1: 2, cut9: 99 } });
    expect(await loadMarkers(project, 'm1')).toEqual({ beat1: 0, beat2: 15, bar1: 0, onset1: 2 });
    await writeScan({ fingerprint: 'fp1', markers: { cut1: 30, shot1: 0, beat7: 3 } });
    expect(await loadMarkers(project, 'm1')).toEqual({ cut1: 30, shot1: 0, beat1: 0, beat2: 15, bar1: 0, onset1: 2 });
    await writeResult('sync', { fingerprint: 'fp1', markers: { jump1: 40, cut1: 1 } });
    expect(await loadMarkers(project, 'm1')).toEqual({ cut1: 30, shot1: 0, beat1: 0, beat2: 15, bar1: 0, onset1: 2, jump1: 40 });
  });

  it('lets the stores resolve marker addresses', async () => {
    await writeScan({ fingerprint: 'fp1', markers: { cut1: 30 } });
    const options = { timeline: async () => ({ kind: 'cfr' as const, fps: [30, 1] as [number, number], frameCount: 90 }), markers: (id: string) => loadMarkers(project, id) };
    const a = await addAnnotation(project, { media: 'm1', at: '@cut1..@cut1+5f', kind: 'comment', text: 'x' }, options);
    expect(a.at).toBe('01s00f..01s05f');
  });

  it('gives a task image as a data URL only from a finished task of this project, inside it', async () => {
    const dir = join(project.dir, 'analysis', 'm1', 'fp1');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'frames.sheet1.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await writeFile(join(dir, 'frames.json'), '{}');
    await writeFile(join(base, 'outside.jpg'), Buffer.from([0xff, 0xd8]));
    const task = (files: Record<string, string>, projectDir = project.dir): AnalysisTask => ({
      taskId: 't-1',
      kind: 'frames',
      title: 'Frames',
      params: {},
      meta: { project: projectDir, media: 'm1' },
      state: 'done',
      progress: { fraction: 1, message: null },
      cached: false,
      createdAt: 0,
      startedAt: 0,
      finishedAt: 0,
      result: { summary: {}, file: join(dir, 'frames.json'), files },
    });
    const sheet = join(dir, 'frames.sheet1.jpg');
    expect(await loadTaskImage(project, task({ sheet1: sheet }), 'sheet1')).toBe('data:image/jpeg;base64,/9j/2Q==');
    expect(await loadTaskImage(project, task({ sheet1: sheet }), 'sheet2')).toBeNull();
    expect(await loadTaskImage(project, task({ sheet1: sheet }, join(base, 'other')), 'sheet1')).toBeNull(); // another project's task
    expect(await loadTaskImage(project, task({ sheet1: join(base, 'outside.jpg') }), 'sheet1')).toBeNull(); // outside the project
    expect(await loadTaskImage(project, task({ data: join(dir, 'frames.json') }), 'data')).toBeNull(); // not an image
    expect(await loadTaskImage(project, task({ sheet1: join(dir, 'gone.jpg') }), 'sheet1')).toBeNull();
  });
});
