import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
  return { encoder, openFrames, opened, drawn, holdAt, release };
}

const framesIn = async (file: string) =>
  (await readFile(file, 'utf8'))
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
});
