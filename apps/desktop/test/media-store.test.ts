/** Media import against the real engine and synthetic clips. Skipped when uv is not installed. */
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EngineManager, locateUv } from '../src/main/engine/manager.js';
import { importMedia, listMedia, loadPeaks, loadTimeline, nextMediaId, storedPath } from '../src/main/project/media-store.js';
import { createProject } from '../src/main/project/project-store.js';
import type { OpenProject } from '../src/shared/api.js';

const engineDir = resolve(__dirname, '..', '..', '..', 'engine');
const uv = locateUv([process.env.AULVE_UV ?? '']);

describe('media store helpers', () => {
  it('stores project-relative paths with "/" and absolute paths outside', () => {
    const project = resolve('/work/proj');
    expect(storedPath(project, join(project, 'media', 'a b.mp4'))).toBe('media/a b.mp4');
    expect(storedPath(project, resolve('/elsewhere/c.mp4'))).toBe(resolve('/elsewhere/c.mp4'));
  });

  it('allocates the next free media id', () => {
    expect(nextMediaId([])).toBe('m1');
    expect(nextMediaId([{ id: 'm1', path: 'a' }, { id: 'm7', path: 'b' }, { id: 'intro', path: 'c' }])).toBe('m8');
  });
});

describe.skipIf(!uv)('media import (needs uv)', () => {
  let root: string;
  let clips: string;
  let project: OpenProject;
  let engine: EngineManager;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'aulve media 测试 '));
    clips = join(root, '素材');
    execFileSync(uv!, ['run', '--project', engineDir, 'aulve-engine', 'synth', clips], { stdio: 'pipe' });
    project = await createProject(join(root, '项目'));
    engine = new EngineManager({ engineDir, envDir: join(root, 'venv'), uvCandidates: [uv!], pythonPreference: 'managed' });
    const state = await engine.start();
    if (state.phase !== 'ready') throw new Error(`engine not ready: ${JSON.stringify(state.error)}`);
  }, 600_000);

  afterAll(async () => {
    await engine?.stop();
    await rm(root, { recursive: true, force: true });
  });

  const request = <T,>(method: string, params: Record<string, unknown>, timeoutMs?: number) => engine.request<T>(method, params, timeoutMs);

  it('links, copies, skips duplicates and reports failures', { timeout: 120_000 }, async () => {
    const linked = await importMedia(project, [join(clips, 'cfr30.webm'), join(clips, 'vfr.webm')], 'link', request);
    expect(linked.failed).toEqual([]);
    expect(linked.added.map((m) => [m.ref.id, m.ref.path, m.status])).toEqual([
      ['m1', join(clips, 'cfr30.webm'), 'ok'],
      ['m2', join(clips, 'vfr.webm'), 'ok'],
    ]);
    expect(linked.added[0]!.summary).toMatchObject({ hasVideo: true, hasAudio: true, frameCount: 90, nominalFps: [30, 1], vfr: false, width: 320 });

    const second = await importMedia(project, [join(clips, 'cfr30.webm'), join(clips, 'offset.webm'), join(clips, 'nope.webm')], 'copy', request);
    expect(second.duplicates).toEqual([{ file: join(clips, 'cfr30.webm'), existingId: 'm1' }]);
    expect(second.added.map((m) => [m.ref.id, m.ref.path])).toEqual([['m3', 'media/offset.webm']]);
    expect(second.failed.map((f) => f.error.code)).toEqual(['E_MEDIA_NOT_FOUND']);
    expect(await readdir(join(project.dir, 'media'))).toEqual(['offset.webm']); // the duplicate copy was removed
    expect(await readdir(join(project.dir, 'analysis'))).toEqual(['m1', 'm2', 'm3']);

    const manifest = JSON.parse(await readFile(join(project.dir, 'aulve.json'), 'utf8'));
    expect(manifest.media.map((m: { id: string }) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(manifest.media[0].fingerprint).toMatch(/^fp1-[0-9a-f]{32}$/);
  });

  it('lists media and loads timelines', async () => {
    const items = await listMedia(project);
    expect(items.map((m) => m.status)).toEqual(['ok', 'ok', 'ok']);
    const vfr = await loadTimeline(project, 'm2');
    expect(vfr.timeline.kind).toBe('pts');
    expect(vfr.vfr).toBe(true);
    const offset = await loadTimeline(project, 'm3');
    expect(offset.origin).toEqual({ pts: 1400, timebase: [1, 1000] });
    await expect(loadTimeline(project, 'm9')).rejects.toMatchObject({ code: 'E_UNKNOWN_MEDIA' });
  });

  it('computes waveform peaks on first use and caches them', async () => {
    const peaks = await loadPeaks(project, 'm1', request);
    expect(peaks?.header).toMatchObject({ sampleRate: 48000, samplesPerPeak: 480, count: 300, start: [0, 1] });
    expect(peaks?.data.length).toBe(600);
    const again = await loadPeaks(project, 'm1', () => Promise.reject(new Error('should be cached')));
    expect(again?.data).toEqual(peaks?.data);
    expect(await loadPeaks(project, 'm3', request)).toBeNull(); // offset.webm has no audio
  });

  it('marks moved files as missing', async () => {
    await rename(join(clips, 'vfr.webm'), join(clips, 'vfr-moved.webm'));
    const items = await listMedia(project);
    expect(items.find((m) => m.ref.id === 'm2')?.status).toBe('missing');
  });
});
