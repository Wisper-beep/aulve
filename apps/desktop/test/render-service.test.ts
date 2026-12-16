import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RenderRecord } from '@aulve/core';
import { createProject } from '../src/main/project/project-store.js';
import type { CaptureRequest, Encoder, FrameSource, RenderTaskList } from '../src/main/render/render-service.js';
import { RenderService } from '../src/main/render/render-service.js';
import { createPiece, setPieceParams } from '../src/main/templates/piece-store.js';
import type { AnalysisTask, OpenProject } from '../src/shared/api.js';

const BUILTIN = resolve(__dirname, '..', 'resources', 'templates');
let base: string;
let project: OpenProject;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'aulve 渲染 '));
  project = await createProject(join(base, '我的 项目'));
  await createPiece(project, BUILTIN, 'starter'); // 1920x1080, 30 fps, 90 frames
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/** A task list that keeps the latest snapshot of each task. */
function taskList() {
  const tasks = new Map<string, AnalysisTask>();
  const cancels = new Map<string, () => void>();
  const list: RenderTaskList & { tasks: Map<string, AnalysisTask>; cancel(id: string): void; until(id: string, ok: (t: AnalysisTask) => boolean): Promise<AnalysisTask> } = {
    tasks,
    addLocal(task, cancel) {
      tasks.set(task.taskId, task);
      cancels.set(task.taskId, cancel);
    },
    updateLocal(task) {
      tasks.set(task.taskId, task);
    },
    cancel(id) {
      cancels.get(id)!();
    },
    async until(id, ok) {
      const end = Date.now() + 5000;
      while (!ok(tasks.get(id)!)) {
        if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(tasks.get(id))}`);
        await new Promise((r) => setTimeout(r, 5));
      }
      return tasks.get(id)!;
    },
  };
  return list;
}

/** Frames are "<n>;" strings; a segment file is its frames in order; join concatenates. */
/** `holdAt(n)` makes the page wait at frame n until `release()`: a cancel can land mid-render without timers. */
function fakes() {
  const opened: CaptureRequest[] = [];
  const drawn: number[] = [];
  const mixes: Array<Record<string, unknown>> = [];
  const checked: Array<{ path: string; alpha: boolean }> = [];
  const stillSpecs: Array<{ frames: Array<{ frame: number; label: string }>; outDir: string; maxWidth: number }> = [];
  let mixLoudness = -14;
  let hold: { at: number; reached: () => void; gate: Promise<void> } | null = null;
  let open: () => void = () => undefined;
  const holdAt = (at: number) =>
    new Promise<void>((reached) => {
      const gate = new Promise<void>((r) => (open = r));
      hold = { at, reached, gate };
    });
  const release = () => open();
  const encoder: Encoder = {
    segment(args) {
      const frames: Buffer[] = [];
      let aborted = false;
      return {
        async write(frame) {
          frames.push(frame);
        },
        async finish() {
          if (aborted) throw new Error('aborted');
          expect(frames.length).toBe(args.frames);
          await writeFile(args.out, Buffer.concat(frames));
        },
        abort() {
          aborted = true;
        },
      };
    },
    async join(args) {
      const parts = await Promise.all(args.parts.map((p) => readFile(p)));
      await writeFile(args.out, Buffer.concat(parts));
    },
    // The mixed file is the picture, "#", and the spec it was mixed from.
    async mix(args) {
      const spec = JSON.parse(await readFile(args.spec, 'utf8')) as { tracks: unknown[]; window: [number, number]; loudness: { normalize: boolean } };
      mixes.push(spec);
      await writeFile(args.out, Buffer.concat([await readFile(args.video), Buffer.from(`#${JSON.stringify(spec)}`)]));
      const after = { integrated: mixLoudness, truePeakDb: -1.2 };
      return {
        sounds: spec.tracks.map(() => ({ plays: [0, 1] as [number, number], cutByPieceEnd: false })),
        loudness: spec.loudness.normalize ? { before: { integrated: -20, truePeakDb: -6 }, after, gainDb: 6, limited: false, reached: mixLoudness === -14 } : null,
        seconds: spec.window[1] - spec.window[0],
      };
    },
    async check(args) {
      checked.push(args);
      const hasSound = (await readFile(args.path, 'utf8')).includes('#');
      return {
        frames: 0,
        fps: '30/1',
        [args.alpha ? 'empty' : 'black']: [],
        sound: hasSound ? { integrated: mixLoudness, truePeakDb: -1.2, startOffsetMs: 0, seconds: 3, videoSeconds: 3 } : null,
      };
    },
    // Writes one file per still with the frame's bytes, and a sheet listing the labels.
    async stills(args) {
      const spec = JSON.parse(await readFile(args.spec, 'utf8')) as { frames: Array<{ raw: string; frame: number; label: string }>; outDir: string; maxWidth: number };
      stillSpecs.push(spec);
      const stills = [];
      for (const fr of spec.frames) {
        const file = join(spec.outDir, `f${fr.frame}.png`);
        await writeFile(file, await readFile(fr.raw));
        stills.push({ frame: fr.frame, file, width: spec.maxWidth, height: 270, tile: [0, 0, 1, 1] as [number, number, number, number] });
      }
      const sheet = join(spec.outDir, 'sheet.jpg');
      await writeFile(sheet, spec.frames.map((x) => x.label).join(' '));
      return { stills, sheet: { file: sheet, width: 100, height: 100 } };
    },
  };
  const openFrames = async (req: CaptureRequest): Promise<FrameSource> => {
    opened.push(req);
    return {
      async frame(n) {
        if (hold && n === hold.at) {
          const h = hold;
          hold = null;
          h.reached();
          await h.gate;
        }
        drawn.push(n);
        return Buffer.from(`${n};`);
      },
      async close() {},
    };
  };
  return { encoder, openFrames, opened, drawn, holdAt, release, mixes, checked, stillSpecs, quietMix: () => (mixLoudness = -30) };
}

const framesIn = async (file: string) =>
  (await readFile(file, 'utf8'))
    .split('#')[0]!
    .split(';')
    .filter(Boolean)
    .map(Number);

describe('render service', () => {
  it('renders a piece in segments and writes a record beside the video', async () => {
    const tasks = taskList();
    const f = fakes();
    let awake = 0;
    const service = new RenderService({ tasks, encoder: () => f.encoder, openFrames: f.openFrames, runtime: 'rt', segmentSeconds: 1, keepAwake: () => (awake++, () => awake--), now: () => new Date(2026, 11, 14, 9, 5, 7) });
    const task = await service.start(project, 'starter', {}, 'app');
    expect(task).toMatchObject({ kind: 'render', meta: { piece: 'starter', source: 'app' } });
    const done = await tasks.until(task.taskId, (t) => t.state === 'done');

    expect(f.opened).toHaveLength(1);
    expect(f.opened[0]).toMatchObject({ pieceId: 'starter', entry: 'index.html', width: 1920, height: 1080, fps: [30, 1], durationInFrames: 90, alpha: false });
    expect(f.opened[0]!.values.title).toBe('Hello, Aulve');
    const video = done.result!.files.video!;
    expect(video).toBe(join(project.dir, 'renders', 'starter-20261214-090507.mp4'));
    expect(await framesIn(video)).toEqual([...Array(90).keys()]);
    const record = JSON.parse(await readFile(done.result!.file, 'utf8')) as RenderRecord;
    expect(record).toMatchObject({ schema: 'aulve.render/1', file: 'renders/starter-20261214-090507.mp4', piece: 'starter', template: 'starter', frames: 90, seconds: 3, range: { start: 0, end: 89 }, reusedSegments: 0 });
    expect(record.options).toEqual({ codec: 'h264', quality: 'standard', alpha: false });
    expect(record.values.title).toBe('Hello, Aulve');
    expect(await readdir(join(project.dir, 'renders', '.parts'))).toEqual([]);
    expect(awake).toBe(0);

    // A second render at the same second gets its own name.
    const again = await service.start(project, 'starter', { codec: 'prores', alpha: true, range: { start: 10, end: 19 } }, 'agent');
    const done2 = await tasks.until(again.taskId, (t) => t.state === 'done');
    expect(done2.result!.files.video).toBe(join(project.dir, 'renders', 'starter-20261214-090507-f10-19.mov'));
    expect(await framesIn(done2.result!.files.video!)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });

  it('records the brief an agent rendered for', async () => {
    const tasks = taskList();
    const f = fakes();
    const service = new RenderService({ tasks, encoder: () => f.encoder, openFrames: f.openFrames, runtime: 'rt' });
    const task = await service.start(project, 'starter', { range: { start: 0, end: 2 } }, 'agent', undefined, 'b-0003');
    expect(task.meta).toMatchObject({ source: 'agent', brief: 'b-0003' });
    const done = await tasks.until(task.taskId, (t) => t.state === 'done');
    const record = JSON.parse(await readFile(done.result!.file, 'utf8')) as RenderRecord;
    expect(record.brief).toBe('b-0003');
  });

  it('draws stills of chosen frames and a sheet, replacing the last preview', async () => {
    const tasks = taskList();
    const f = fakes();
    const service = new RenderService({ tasks, encoder: () => f.encoder, openFrames: f.openFrames, runtime: 'rt' });
    const dir = join(project.dir, 'renders', '.previews', 'starter');
    const first = await service.preview(project, 'starter', [45, 0, 45, 89], { maxWidth: 320 }, new AbortController().signal);
    expect(first.frames.map((x) => [x.frame, x.at])).toEqual([
      [0, '00s00f'],
      [45, '01s15f'],
      [89, '02s29f'],
    ]);
    expect(f.opened.at(-1)).toMatchObject({ pieceId: 'starter', width: 1920, height: 1080, alpha: false });
    expect(f.stillSpecs.at(-1)).toMatchObject({ maxWidth: 320, outDir: dir });
    expect(await readFile(first.sheet.file, 'utf8')).toBe('00s00f 01s15f 02s29f');
    expect(await readFile(join(dir, 'f45.png'), 'utf8')).toBe('45;');
    expect((await readdir(dir)).sort()).toEqual(['f0.png', 'f45.png', 'f89.png', 'sheet.jpg']); // the raw frames are gone

    await service.preview(project, 'starter', [10], {}, new AbortController().signal);
    expect((await readdir(dir)).sort()).toEqual(['f10.png', 'sheet.jpg']);

    const signal = new AbortController().signal;
    await expect(service.preview(project, 'starter', [90], {}, signal)).rejects.toMatchObject({ code: 'E_PREVIEW_FRAMES' });
    await expect(service.preview(project, 'starter', [], {}, signal)).rejects.toMatchObject({ code: 'E_PREVIEW_FRAMES' });
    await expect(service.preview(project, 'starter', [...Array(25).keys()], {}, signal)).rejects.toMatchObject({ code: 'E_PREVIEW_FRAMES' });
    await expect(service.preview(project, 'nope', [0], {}, signal)).rejects.toMatchObject({ code: 'E_PIECE_NOT_FOUND' });
  });

  it('goes on from the finished segments after a cancel, and starts over when the inputs change', async () => {
    const tasks = taskList();
    const f = fakes();
    const service = new RenderService({ tasks, encoder: () => f.encoder, openFrames: f.openFrames, runtime: 'rt', segmentSeconds: 1 });
    let reached = f.holdAt(45); // in the second segment
    const first = await service.start(project, 'starter', {}, 'app');
    await reached;
    tasks.cancel(first.taskId);
    f.release();
    const stopped = await tasks.until(first.taskId, (t) => t.state === 'cancelled');
    expect(stopped.progress.fraction).toBeLessThan(1);
    const parts = await readdir(join(project.dir, 'renders', '.parts'));
    expect(parts).toHaveLength(1);
    expect((await readdir(join(project.dir, 'renders', '.parts', parts[0]!))).filter((n) => n.endsWith('.done.json'))).toEqual(['seg-00000.done.json']);

    f.drawn.length = 0;
    const second = await service.start(project, 'starter', {}, 'app');
    const done = await tasks.until(second.taskId, (t) => t.state === 'done');
    expect(f.drawn[0]).toBe(30); // the first segment was not drawn again
    expect(await framesIn(done.result!.files.video!)).toEqual([...Array(90).keys()]);
    expect(done.result!.summary.reusedSegments).toBe(1);

    // Cancel again, change a value: the old parts are of no use and go.
    f.drawn.length = 0;
    reached = f.holdAt(40);
    const third = await service.start(project, 'starter', { quality: 'high' }, 'app');
    await reached;
    tasks.cancel(third.taskId);
    f.release();
    await tasks.until(third.taskId, (t) => t.state === 'cancelled');
    const oldParts = await readdir(join(project.dir, 'renders', '.parts'));
    await setPieceParams(project, 'starter', { values: { title: 'Changed' } });
    f.drawn.length = 0;
    const fourth = await service.start(project, 'starter', { quality: 'high' }, 'app');
    await tasks.until(fourth.taskId, (t) => t.state === 'done');
    expect(f.drawn[0]).toBe(0);
    const left = await readdir(join(project.dir, 'renders', '.parts'));
    expect(left.filter((n) => oldParts.includes(n))).toEqual([]);
  });

  it('rejects bad options and broken pieces, and queues renders', async () => {
    const tasks = taskList();
    const f = fakes();
    const service = new RenderService({ tasks, encoder: () => f.encoder, openFrames: f.openFrames, runtime: 'rt' });
    const codeOf = (p: Promise<unknown>) => p.then(() => 'resolved', (e: { code?: string }) => e.code);
    expect(await codeOf(service.start(project, 'starter', { codec: 'h264', alpha: true }, 'app'))).toBe('E_RENDER_OPTIONS');
    expect(await codeOf(service.start(project, 'starter', { codec: 'gif' as never }, 'app'))).toBe('E_RENDER_OPTIONS');
    expect(await codeOf(service.start(project, 'starter', { range: { start: 10, end: 90 } }, 'app'))).toBe('E_RENDER_OPTIONS');
    expect(await codeOf(service.start(project, 'nothing', {}, 'app'))).toBe('E_PIECE_NOT_FOUND');

    const reached = f.holdAt(10);
    const a = await service.start(project, 'starter', { range: { start: 0, end: 29 } }, 'app');
    const b = await service.start(project, 'starter', { range: { start: 30, end: 59 } }, 'app');
    await reached;
    expect(tasks.tasks.get(b.taskId)!.state).toBe('queued');
    f.release();
    await tasks.until(b.taskId, (t) => t.state === 'done');
    expect(tasks.tasks.get(a.taskId)!.finishedAt!).toBeLessThanOrEqual(tasks.tasks.get(b.taskId)!.startedAt!);

    // A frame that fails fails the render, with its message.
    const failing = new RenderService({
      tasks,
      encoder: () => f.encoder,
      openFrames: async () => ({
        frame: async (n) => {
          if (n === 5) throw Object.assign(new Error('broken at five'), { code: 'E_TEMPLATE_RENDER' });
          return Buffer.from(`${n};`);
        },
        close: async () => {},
      }),
      runtime: 'rt',
    });
    const c = await failing.start(project, 'starter', {}, 'app');
    const failed = await tasks.until(c.taskId, (t) => t.state === 'failed');
    expect(failed.error?.message).toContain('broken at five');
  });

  it('mixes the sounds over the piece, checks the file and records both', async () => {
    project.manifest.media.push({ id: 'm1', path: 'media/song.wav' }, { id: 'm2', path: 'media/voice.wav' });
    await setPieceParams(project, 'starter', {
      audio: { tracks: [{ media: 'm1', at: 15, from: 2, gainDb: -3, fadeIn: 0.5 }, { media: 'm2', muted: true }] },
    });
    const tasks = taskList();
    const f = fakes();
    const analyzed: Array<{ path: string; outDir: string }> = [];
    const service = new RenderService({
      tasks,
      encoder: () => f.encoder,
      openFrames: f.openFrames,
      runtime: 'rt',
      segmentSeconds: 1,
      analyzeFile: async (args) => {
        analyzed.push({ path: args.path, outDir: args.outDir });
        return { taskId: 't', kind: 'sync', state: 'done', result: { file: join(args.outDir, 'sync.v1.json'), summary: { cuts: 0, systematicOffsetMs: 40 }, files: {} } } as unknown as AnalysisTask;
      },
    });
    const task = await service.start(project, 'starter', { range: { start: 30, end: 59 } }, 'app');
    const done = await tasks.until(task.taskId, (t) => t.state === 'done');
    const video = done.result!.files.video!;
    expect(await framesIn(video)).toEqual([...Array(30).keys()].map((i) => i + 30));

    // The muted sound is left out; times are seconds; the window is the range's part of the whole piece.
    expect(f.mixes).toHaveLength(1);
    expect(f.mixes[0]).toEqual({
      tracks: [{ path: join(project.dir, 'media', 'song.wav'), at: 0.5, from: 2, gainDb: -3, fadeIn: 0.5, fadeOut: 0 }],
      pieceSeconds: 3,
      window: [1, 2],
      loudness: { normalize: true, target: -14 },
    });
    const record = JSON.parse(await readFile(done.result!.file, 'utf8')) as RenderRecord;
    expect(record.audio).toMatchObject({ tracks: [{ media: 'm1', file: 'media/song.wav', at: 15 }], loudness: { normalize: true, target: -14 }, normalized: { reached: true } });
    expect(record.checks).toMatchObject({ frameRuns: [], sound: { integrated: -14 }, sync: { result: `renders/.checks/${basename(video)}/sync.v1.json`, summary: { systematicOffsetMs: 40 } } });
    expect(record.checks!.warnings.map((w) => w.code)).toEqual(['sync-offset']);
    expect(analyzed).toEqual([{ path: video, outDir: join(project.dir, 'renders', '.checks', basename(video)) }]);
    expect(done.result!.summary).toMatchObject({ sound: true, loudness: -14, warnings: ['sync-offset'] });

    // A quieter mix that misses the target is reported.
    f.quietMix();
    await setPieceParams(project, 'starter', { audio: { tracks: [{ media: 'm1', gainDb: -20 }] } });
    const drawnBefore = f.drawn.length;
    const again = await service.start(project, 'starter', { range: { start: 30, end: 59 } }, 'app');
    const done2 = await tasks.until(again.taskId, (t) => t.state === 'done');
    const record2 = JSON.parse(await readFile(done2.result!.file, 'utf8')) as RenderRecord;
    expect(record2.checks!.warnings.map((w) => w.code)).toContain('loudness-missed');
    expect(f.drawn.length - drawnBefore).toBe(30); // a finished render keeps no parts: the picture is drawn again

    // Without sound: no mix, no sync report, the file is the picture.
    await setPieceParams(project, 'starter', { audio: { tracks: [] } });
    const silent = await service.start(project, 'starter', { range: { start: 0, end: 9 } }, 'app');
    const done3 = await tasks.until(silent.taskId, (t) => t.state === 'done');
    expect(f.mixes).toHaveLength(2);
    expect(analyzed).toHaveLength(2);
    const record3 = JSON.parse(await readFile(done3.result!.file, 'utf8')) as RenderRecord;
    expect(record3.audio).toBeUndefined();
    expect(record3.checks).toEqual({ frameRuns: [], sound: null, warnings: [] });

    // A sound whose media is gone fails at once.
    await setPieceParams(project, 'starter', { audio: { tracks: [{ media: 'm1' }] } });
    project.manifest.media.splice(0, 2);
    await expect(service.start(project, 'starter', {}, 'app')).rejects.toMatchObject({ code: 'E_RENDER_OPTIONS' });
  });
});
