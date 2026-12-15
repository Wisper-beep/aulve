/**
 * Rendering pieces to video files (docs/01-DESIGN.md sections 9.1 and 9.3). A render draws the
 * piece frame by frame (a FrameSource: the offscreen window in the app, a fake in tests) and pipes
 * the pixels to the engine's encoder, in segments of about ten seconds. Finished segments stay in
 * renders/.parts/ until the render is done, so a render that was cancelled, crashed or lost power
 * goes on from the last finished segment when it is started again with the same inputs (same
 * template files, values, format and options: the render key). Renders run one at a time and
 * appear in the task list like analyses.
 *
 * Plain Node (no Electron imports) so it can be tested with fakes.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import {
  AulveError,
  PARAMS_FILE,
  RENDER_EXTENSIONS,
  RENDER_PARTS_DIR,
  RENDER_RECORD_SUFFIX,
  RENDER_SCHEMA_ID,
  RENDERS_DIR,
  type RenderOptions,
  type RenderOptionsInput,
  RenderOptionsSchema,
  type RenderRecord,
  parseFps,
} from '@aulve/core';
import type { AnalysisTask, OpenProject, PieceView } from '../../shared/api.js';
import type { BridgeParams } from '../../shared/template-bridge.js';
import type { TaskLink } from '../analysis/tasks.js';
import { writeTextAtomic } from '../project/project-store.js';
import { pieceDir, requirePiece } from '../templates/piece-store.js';

/** Draws frames of one piece. */
export interface FrameSource {
  /** The pixels of frame n: width * height * 4 bytes, BGRA, premultiplied alpha. */
  frame(n: number): Promise<Buffer>;
  close(): Promise<void>;
}

export interface CaptureRequest {
  pieceId: string;
  entry: string;
  width: number;
  height: number;
  fps: [number, number];
  durationInFrames: number;
  values: BridgeParams;
  alpha: boolean;
}

export interface SegmentWriter {
  /** Resolves when the encoder has taken the frame (back pressure). */
  write(frame: Buffer): Promise<void>;
  /** All frames written: resolves once the segment file is complete. */
  finish(): Promise<void>;
  /** Stop now; the partial file is removed by the encoder. */
  abort(): void;
}

export interface Encoder {
  segment(args: { out: string; width: number; height: number; fps: string; frames: number; codec: string; quality: string; alpha: boolean }): SegmentWriter;
  join(args: { out: string; fps: string; parts: string[]; frames: number[] }): Promise<void>;
}

/** What the renders need from the task list (AnalysisTasks). */
export interface RenderTaskList {
  addLocal(task: AnalysisTask, cancel: () => void, link?: TaskLink): void;
  updateLocal(task: AnalysisTask): void;
}

export interface RenderDeps {
  tasks: RenderTaskList;
  /** The engine's encoder; throws when the engine is not ready. */
  encoder: () => Encoder;
  openFrames: (req: CaptureRequest, signal: AbortSignal) => Promise<FrameSource>;
  /** The template runtime's source: part of the render key. */
  runtime: string;
  /** Keep the computer awake while rendering; returns the release. */
  keepAwake?: () => () => void;
  now?: () => Date;
  /** Seconds per segment (default 10). */
  segmentSeconds?: number;
}

interface Job {
  task: AnalysisTask;
  project: OpenProject;
  piece: PieceView;
  options: RenderOptions;
  controller: AbortController;
}

const cancelled = () => new AulveError('E_CANCELLED', 'The render was cancelled', 'Start it again to go on: finished segments are kept.');

export class RenderService {
  private readonly queue: Job[] = [];
  private running: Job | null = null;
  private counter = 0;

  constructor(private readonly deps: RenderDeps) {}

  /** Queue a render of a piece; the task is returned at once and runs in turn. */
  async start(project: OpenProject, pieceId: string, input: RenderOptionsInput, source: 'app' | 'agent', link?: TaskLink): Promise<AnalysisTask> {
    const parsed = RenderOptionsSchema.safeParse(input ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new AulveError('E_RENDER_OPTIONS', `${issue.path.join('.') || 'options'}: ${issue.message}`, 'codec: h264, vp9, av1 or prores; quality: draft, standard or high; alpha only with prores or vp9.');
    }
    const options = parsed.data;
    const piece = await requirePiece(project, pieceId);
    const format = piece.format!;
    if (options.range && options.range.end >= format.durationInFrames) {
      throw new AulveError('E_RENDER_OPTIONS', `range ends at frame ${options.range.end}, but the piece has ${format.durationInFrames} frames (0..${format.durationInFrames - 1})`);
    }
    const now = Date.now();
    const task: AnalysisTask = {
      taskId: `render-${++this.counter}-${randomBytes(3).toString('hex')}`,
      kind: 'render',
      title: 'Render',
      params: { piece: pieceId, ...options },
      meta: { project: project.dir, piece: pieceId, source },
      state: 'queued',
      progress: { fraction: null, message: null },
      cached: false,
      createdAt: now,
      startedAt: null,
      finishedAt: null,
    };
    const job: Job = { task, project, piece, options, controller: new AbortController() };
    this.queue.push(job);
    this.deps.tasks.addLocal(task, () => this.cancel(job), link);
    void this.pump();
    return task;
  }

  /** Cancel every render of another project (one was opened instead). */
  cancelOthers(projectDir: string | null): void {
    for (const job of [...this.queue, ...(this.running ? [this.running] : [])]) if (job.project.dir !== projectDir) this.cancel(job);
  }

  private cancel(job: Job): void {
    job.controller.abort();
    const i = this.queue.indexOf(job);
    if (i >= 0) {
      this.queue.splice(i, 1);
      this.finish(job, 'cancelled');
    }
  }

  private update(job: Job, patch: Partial<AnalysisTask>): void {
    job.task = { ...job.task, ...patch };
    this.deps.tasks.updateLocal(job.task);
  }

  private finish(job: Job, state: 'done' | 'failed' | 'cancelled', extra: Partial<AnalysisTask> = {}): void {
    this.update(job, { state, finishedAt: Date.now(), ...extra });
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    const job = this.queue.shift();
    if (!job) return;
    this.running = job;
    try {
      await this.run(job);
    } catch (e) {
      if (job.controller.signal.aborted) this.finish(job, 'cancelled');
      else {
        const err = e instanceof AulveError ? e : new AulveError('E_RENDER_FAILED', e instanceof Error ? e.message : String(e));
        this.finish(job, 'failed', { error: err.toJSON() });
      }
    } finally {
      this.running = null;
      void this.pump();
    }
  }

  private async run(job: Job): Promise<void> {
    const { project, piece, options } = job;
    const signal = job.controller.signal;
    const format = piece.format!;
    const fps = parseFps(format.fps)!;
    const fpsText = `${fps[0]}/${fps[1]}`;
    const range = options.range ?? { start: 0, end: format.durationInFrames - 1 };
    const total = range.end - range.start + 1;
    const started = Date.now();
    this.update(job, { state: 'running', startedAt: started, progress: { fraction: 0, message: `0 / ${total}` } });

    const release = this.deps.keepAwake?.();
    let source: FrameSource | null = null;
    let writer: SegmentWriter | null = null;
    const onAbort = () => writer?.abort();
    signal.addEventListener('abort', onAbort);
    try {
      const encoder = this.deps.encoder();
      const key = await renderKey(project, piece, options, range, this.deps.runtime);
      const rendersDir = join(project.dir, RENDERS_DIR);
      const partsRoot = join(rendersDir, RENDER_PARTS_DIR);
      const partsDir = join(partsRoot, `${piece.id}-${key.slice(0, 16)}`);
      await clearStaleParts(partsRoot, piece.id, partsDir);
      await mkdir(partsDir, { recursive: true });

      const ext = RENDER_EXTENSIONS[options.codec];
      const perSegment = Math.max(1, Math.round((fps[0] / fps[1]) * (this.deps.segmentSeconds ?? 10)));
      const segments: Array<{ start: number; end: number; file: string; marker: string }> = [];
      for (let s = range.start, k = 0; s <= range.end; s += perSegment, k++) {
        const name = `seg-${String(k).padStart(5, '0')}`;
        segments.push({ start: s, end: Math.min(range.end, s + perSegment - 1), file: join(partsDir, name + ext), marker: join(partsDir, `${name}.done.json`) });
      }

      let done = 0;
      let reused = 0;
      let lastReport = 0;
      const report = (force = false) => {
        const t = Date.now();
        if (!force && t - lastReport < 200) return;
        lastReport = t;
        this.update(job, { progress: { fraction: done / total, message: `${done} / ${total}` } });
      };
      for (const seg of segments) {
        const frames = seg.end - seg.start + 1;
        if (await segmentDone(seg, frames)) {
          done += frames;
          reused++;
          report(true);
          continue;
        }
        if (signal.aborted) throw cancelled();
        source ??= await this.deps.openFrames(
          { pieceId: piece.id, entry: piece.entry!, width: format.width, height: format.height, fps, durationInFrames: format.durationInFrames, values: (piece.values ?? {}) as BridgeParams, alpha: options.alpha },
          signal,
        );
        writer = encoder.segment({ out: seg.file, width: format.width, height: format.height, fps: fpsText, frames, codec: options.codec, quality: options.quality, alpha: options.alpha });
        for (let f = seg.start; f <= seg.end; f++) {
          if (signal.aborted) throw cancelled();
          const pixels = await source.frame(f);
          await writer.write(pixels);
          done++;
          report();
        }
        await writer.finish();
        writer = null;
        await writeTextAtomic(seg.marker, `${JSON.stringify({ frames })}\n`);
      }
      await source?.close();
      source = null;
      if (signal.aborted) throw cancelled();

      const stamp = timestamp(this.deps.now?.() ?? new Date());
      const base = `${piece.id}-${stamp}${options.range ? `-f${range.start}-${range.end}` : ''}`;
      const out = await freeName(rendersDir, base, ext);
      this.update(job, { progress: { fraction: 1, message: `${total} / ${total}` } });
      if (segments.length === 1) await rename(segments[0]!.file, out);
      else await encoder.join({ out, fps: fpsText, parts: segments.map((s) => s.file), frames: segments.map((s) => s.end - s.start + 1) });
      await rm(partsDir, { recursive: true, force: true });

      const bytes = (await stat(out)).size;
      const record: RenderRecord = {
        schema: RENDER_SCHEMA_ID,
        file: toPosix(relative(project.dir, out)),
        piece: piece.id,
        ...(piece.template !== undefined && { template: piece.template }),
        format: { width: format.width, height: format.height, fps: format.fps, durationInFrames: format.durationInFrames },
        values: piece.values ?? {},
        options,
        range,
        frames: total,
        seconds: (total * fps[1]) / fps[0],
        bytes,
        createdAt: new Date().toISOString(),
        renderMs: Date.now() - started,
        reusedSegments: reused,
        key,
      };
      const recordFile = out + RENDER_RECORD_SUFFIX;
      await writeTextAtomic(recordFile, `${JSON.stringify(record, null, 2)}\n`);
      this.finish(job, 'done', {
        progress: { fraction: 1, message: null },
        result: {
          summary: { file: record.file, frames: total, seconds: record.seconds, codec: options.codec, alpha: options.alpha, bytes, renderMs: record.renderMs, reusedSegments: reused },
          file: recordFile,
          files: { video: out },
        },
      });
    } finally {
      signal.removeEventListener('abort', onAbort);
      writer?.abort();
      await source?.close().catch(() => undefined);
      release?.();
    }
  }
}

async function segmentDone(seg: { file: string; marker: string }, frames: number): Promise<boolean> {
  try {
    const marker = JSON.parse(await readFile(seg.marker, 'utf8')) as { frames?: unknown };
    return marker.frames === frames && (await stat(seg.file)).size > 0;
  } catch {
    return false;
  }
}

/** Parts of earlier renders of the same piece with other inputs can never be used again. */
async function clearStaleParts(partsRoot: string, pieceId: string, keep: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(partsRoot);
  } catch {
    return;
  }
  for (const name of names) {
    const dir = join(partsRoot, name);
    if (dir !== keep && name.startsWith(`${pieceId}-`) && /^[0-9a-f]{16}$/.test(name.slice(pieceId.length + 1))) await rm(dir, { recursive: true, force: true });
  }
}

/** Hash of everything that decides the pixels: the piece's files (not params.json: the values are hashed instead), values, format, options, range and the runtime. */
export async function renderKey(project: OpenProject, piece: PieceView, options: RenderOptions, range: { start: number; end: number }, runtime: string): Promise<string> {
  const hash = createHash('sha256');
  const root = pieceDir(project, piece.id)!;
  const files = (await listFiles(root)).filter((f) => f !== PARAMS_FILE).sort();
  for (const f of files) {
    hash.update(`file ${f}\n`);
    hash.update(await readFile(join(root, ...f.split('/'))));
  }
  hash.update(JSON.stringify({ values: piece.values ?? {}, format: piece.format, options: { ...options, range: undefined }, range }));
  hash.update(runtime);
  return hash.digest('hex');
}

async function listFiles(root: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listFiles(root, rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function timestamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function freeName(dir: string, base: string, ext: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  for (let n = 1; ; n++) {
    const file = join(dir, `${base}${n > 1 ? `-${n}` : ''}${ext}`);
    try {
      await stat(file);
    } catch {
      return file;
    }
  }
}

function toPosix(p: string): string {
  return p.split(sep).join('/');
}
