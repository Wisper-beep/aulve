/**
 * Rendering pieces to video files (docs/01-DESIGN.md sections 9.1 and 9.3). A render draws the
 * piece frame by frame (a FrameSource: the offscreen window in the app, a fake in tests) and pipes
 * the pixels to the engine's encoder, in segments of about ten seconds. Finished segments stay in
 * renders/.parts/ until the render is done, so a render that was cancelled, crashed or lost power
 * goes on from the last finished segment when it is started again with the same inputs (same
 * template files, values, format and options: the render key). Renders run one at a time and
 * appear in the task list like analyses.
 *
 * Then the piece's sounds are mixed and muxed with the picture (section 9.4; the sound is not part
 * of the render key, so an interrupted render goes on from its segments after a sound changed), and the finished file is
 * checked: black or empty frames, loudness and where the sound starts, and, when it has sound, the
 * sync report. The checks never fail a render: what they find goes into the record.
 *
 * Plain Node (no Electron imports) so it can be tested with fakes.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import {
  AulveError,
  type FrameRun,
  PARAMS_FILE,
  RENDER_CHECKS_DIR,
  RENDER_EXTENSIONS,
  RENDER_PARTS_DIR,
  RENDER_PREVIEWS_DIR,
  RENDER_RECORD_SUFFIX,
  RENDER_SCHEMA_ID,
  RENDERS_DIR,
  type RenderOptions,
  type RenderOptionsInput,
  RenderOptionsSchema,
  type RenderAudio,
  type RenderChecks,
  type RenderRecord,
  RENDER_STAGES,
  formatFrame,
  parseFps,
  renderWarnings,
} from '@aulve/core';
import type { AnalysisTask, OpenProject, PieceView } from '../../shared/api.js';
import type { BridgeParams } from '../../shared/template-bridge.js';
import type { TaskLink } from '../analysis/tasks.js';
import { absoluteMediaPath } from '../project/media-store.js';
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

/** The engine's answer to `mix`. */
export interface MixReport {
  sounds: RenderAudio['sounds'];
  loudness: RenderAudio['normalized'];
  seconds: number;
}

/** The engine's answer to `check`: `black` for opaque renders, `empty` for transparent ones. */
export interface CheckReport {
  frames: number;
  fps: string | null;
  black?: FrameRun[];
  empty?: FrameRun[];
  sound: RenderChecks['sound'];
}

export interface Encoder {
  segment(args: { out: string; width: number; height: number; fps: string; frames: number; codec: string; quality: string; alpha: boolean }): SegmentWriter;
  join(args: { out: string; fps: string; parts: string[]; frames: number[] }): Promise<void>;
  /** Mix the sounds of `spec` (a JSON file) and mux them with `video` into `out`. */
  mix(args: { spec: string; video: string; out: string }, signal: AbortSignal): Promise<MixReport>;
  check(args: { path: string; alpha: boolean }, signal: AbortSignal): Promise<CheckReport>;
  /** Stills and a labelled sheet of raw frames (`spec`: a JSON file, engine stills.py). */
  stills(args: { spec: string }, signal: AbortSignal): Promise<StillsReport>;
}

export interface StillsReport {
  stills: Array<{ frame: number; file: string; width: number; height: number; tile: [number, number, number, number] }>;
  sheet: { file: string; width: number; height: number };
}

/** At most this many frames in one preview. */
export const MAX_PREVIEW_FRAMES = 24;

export interface PreviewResult {
  piece: string;
  /** The frames shown, with their addresses on the piece's timeline. */
  frames: Array<{ frame: number; at: string; file: string }>;
  /** The labelled contact sheet (JPEG), absolute path. */
  sheet: { file: string; width: number; height: number };
  /** The size the piece is drawn at, and the stills' size. */
  format: { width: number; height: number };
  still: { width: number; height: number };
  ms: number;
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
  /** Run an analysis (the sync report) on a finished render and wait for it; left out, it is skipped. */
  analyzeFile?: (args: { project: OpenProject; kind: 'sync'; path: string; outDir: string; meta: Record<string, unknown> }, signal: AbortSignal) => Promise<AnalysisTask>;
}

/** A sound ready to mix: the track and its media file. */
interface MixTrack {
  track: RenderAudio['tracks'][number];
  path: string;
}

interface Job {
  task: AnalysisTask;
  project: OpenProject;
  piece: PieceView;
  options: RenderOptions;
  controller: AbortController;
  /** The brief an agent rendered it for. */
  brief?: string;
}

const cancelled = () => new AulveError('E_CANCELLED', 'The render was cancelled', 'Start it again to go on: finished segments are kept.');

export class RenderService {
  private readonly queue: Job[] = [];
  private running: Job | null = null;
  private counter = 0;
  private readonly previews = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: RenderDeps) {}

  /** Queue a render of a piece; the task is returned at once and runs in turn. */
  async start(project: OpenProject, pieceId: string, input: RenderOptionsInput, source: 'app' | 'agent', link?: TaskLink, brief?: string): Promise<AnalysisTask> {
    const parsed = RenderOptionsSchema.safeParse(input ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new AulveError('E_RENDER_OPTIONS', `${issue.path.join('.') || 'options'}: ${issue.message}`, 'codec: h264, vp9, av1 or prores; quality: draft, standard or high; alpha only with prores or vp9.');
    }
    const options = parsed.data;
    const piece = await requirePiece(project, pieceId);
    soundsOf(project, piece); // a sound whose media is gone fails now, not after drawing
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
      meta: { project: project.dir, piece: pieceId, source, ...(brief !== undefined && { brief }) },
      state: 'queued',
      progress: { fraction: null, message: null },
      cached: false,
      createdAt: now,
      startedAt: null,
      finishedAt: null,
    };
    const job: Job = { task, project, piece, options, controller: new AbortController(), ...(brief !== undefined && { brief }) };
    this.queue.push(job);
    this.deps.tasks.addLocal(task, () => this.cancel(job), link);
    void this.pump();
    return task;
  }

  /**
   * Stills of chosen frames of a piece and a labelled sheet of them (aulve_render_preview), drawn by
   * the same page and capture as a render, written to renders/.previews/<piece>/ (replacing the
   * last preview of the piece). Nothing is encoded; previews of one piece run one at a time.
   */
  async preview(project: OpenProject, pieceId: string, frames: number[], opts: { maxWidth?: number }, signal: AbortSignal): Promise<PreviewResult> {
    const piece = await requirePiece(project, pieceId);
    const format = piece.format!;
    const wanted = [...new Set(frames)].sort((a, b) => a - b);
    if (wanted.length === 0) throw new AulveError('E_PREVIEW_FRAMES', 'No frames to show', 'Give frames, or a range and a step.');
    if (wanted.length > MAX_PREVIEW_FRAMES) throw new AulveError('E_PREVIEW_FRAMES', `${wanted.length} frames; a preview shows at most ${MAX_PREVIEW_FRAMES}`, 'Use a larger step or fewer frames.');
    const bad = wanted.find((f) => !Number.isSafeInteger(f) || f < 0 || f >= format.durationInFrames);
    if (bad !== undefined) throw new AulveError('E_PREVIEW_FRAMES', `Frame ${bad} is not in the piece (0..${format.durationInFrames - 1})`);
    const fps = parseFps(format.fps)!;
    const timeline = { kind: 'cfr' as const, fps, frameCount: format.durationInFrames };
    const run = async (): Promise<PreviewResult> => {
      const started = Date.now();
      const dir = join(project.dir, RENDERS_DIR, RENDER_PREVIEWS_DIR, piece.id);
      const rawDir = join(dir, '.raw');
      await rm(dir, { recursive: true, force: true });
      await mkdir(rawDir, { recursive: true });
      let source: FrameSource | null = null;
      try {
        source = await this.deps.openFrames(
          { pieceId: piece.id, entry: piece.entry!, width: format.width, height: format.height, fps, durationInFrames: format.durationInFrames, values: (piece.values ?? {}) as BridgeParams, alpha: false },
          signal,
        );
        const listed: Array<{ raw: string; frame: number; label: string; note: string }> = [];
        for (const f of wanted) {
          if (signal.aborted) throw new AulveError('E_CANCELLED', 'The preview was cancelled');
          const raw = join(rawDir, `f${f}.bgra`);
          await writeFile(raw, await source.frame(f));
          listed.push({ raw, frame: f, label: formatFrame(timeline, f), note: `#${f}` });
        }
        await source.close();
        source = null;
        const spec = join(rawDir, 'spec.json');
        await writeFile(spec, JSON.stringify({ width: format.width, height: format.height, frames: listed, outDir: dir, maxWidth: opts.maxWidth ?? 480 }));
        const report = await this.deps.encoder().stills({ spec }, signal);
        const first = report.stills[0]!;
        return {
          piece: piece.id,
          frames: report.stills.map((s) => ({ frame: s.frame, at: formatFrame(timeline, s.frame), file: s.file })),
          sheet: report.sheet,
          format: { width: format.width, height: format.height },
          still: { width: first.width, height: first.height },
          ms: Date.now() - started,
        };
      } finally {
        await source?.close().catch(() => undefined);
        await rm(rawDir, { recursive: true, force: true }).catch(() => undefined);
      }
    };
    const key = `${project.dir}\0${piece.id}`;
    const next = (this.previews.get(key) ?? Promise.resolve()).catch(() => undefined).then(run);
    this.previews.set(key, next);
    try {
      return await next;
    } finally {
      if (this.previews.get(key) === next) this.previews.delete(key);
    }
  }

  /** A render of the piece is queued or running (it cannot be deleted meanwhile). */
  rendering(projectDir: string, pieceId: string): boolean {
    return [...this.queue, ...(this.running ? [this.running] : [])].some((j) => j.project.dir === projectDir && j.piece.id === pieceId);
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
      const sounds = soundsOf(project, piece);
      // Without sound the picture is the file; with it, the picture goes to the parts folder and the mix makes the file.
      const picture = sounds.length > 0 ? join(partsDir, `picture${ext}`) : out;
      if (segments.length === 1) await rename(segments[0]!.file, picture);
      else await encoder.join({ out: picture, fps: fpsText, parts: segments.map((s) => s.file), frames: segments.map((s) => s.end - s.start + 1) });
      let audio: RenderAudio | undefined;
      if (sounds.length > 0) {
        this.update(job, { progress: { fraction: null, message: RENDER_STAGES.mix } });
        const seconds = (frame: number) => (frame * fps[1]) / fps[0];
        const loudness = piece.audio!.loudness;
        const spec = {
          tracks: sounds.map(({ track: t, path }) => ({ path, at: seconds(t.at), from: t.from, ...(t.to !== undefined && { to: t.to }), gainDb: t.gainDb, fadeIn: t.fadeIn, fadeOut: t.fadeOut })),
          pieceSeconds: seconds(format.durationInFrames),
          window: [seconds(range.start), seconds(range.end + 1)],
          loudness,
        };
        const specFile = join(partsDir, 'mix.json');
        await writeTextAtomic(specFile, `${JSON.stringify(spec)}\n`);
        const mixed = await encoder.mix({ spec: specFile, video: picture, out }, signal).catch(async (e: unknown) => {
          await rm(`${out}.partial`, { force: true }); // a stopped mix leaves its unfinished file
          throw e;
        });
        audio = { tracks: sounds.map((s) => s.track), loudness, sounds: mixed.sounds, normalized: mixed.loudness };
      }
      await rm(partsDir, { recursive: true, force: true });
      // The file is made: a cancel from here on stops the checks only (recorded in them).
      const checks = await this.check(job, out, { fps, frames: total, expectSound: sounds.length > 0, audio });

      const bytes = (await stat(out)).size;
      const record: RenderRecord = {
        schema: RENDER_SCHEMA_ID,
        file: toPosix(relative(project.dir, out)),
        piece: piece.id,
        ...(job.brief !== undefined && { brief: job.brief }),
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
        ...(audio && { audio }),
        checks,
      };
      const recordFile = out + RENDER_RECORD_SUFFIX;
      await writeTextAtomic(recordFile, `${JSON.stringify(record, null, 2)}\n`);
      this.finish(job, 'done', {
        progress: { fraction: 1, message: null },
        result: {
          summary: {
            file: record.file,
            frames: total,
            seconds: record.seconds,
            codec: options.codec,
            alpha: options.alpha,
            bytes,
            renderMs: record.renderMs,
            reusedSegments: reused,
            sound: audio !== undefined,
            loudness: checks.sound?.integrated ?? null,
            warnings: checks.warnings.map((w) => w.code),
            checks,
          },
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

  /** Check a finished file; what goes wrong here is recorded, never thrown (the file is made). */
  private async check(job: Job, file: string, ctx: { fps: [number, number]; frames: number; expectSound: boolean; audio?: RenderAudio }): Promise<RenderChecks> {
    const { project, options } = job;
    const signal = job.controller.signal;
    this.update(job, { progress: { fraction: null, message: RENDER_STAGES.check } });
    const checks: RenderChecks = { frameRuns: [], sound: null, warnings: [] };
    try {
      const report = await this.deps.encoder().check({ path: file, alpha: options.alpha }, signal);
      checks.frameRuns = (options.alpha ? report.empty : report.black) ?? [];
      checks.sound = report.sound;
      if (report.sound && this.deps.analyzeFile) {
        const outDir = join(project.dir, RENDERS_DIR, RENDER_CHECKS_DIR, basename(file));
        const task = await this.deps.analyzeFile({ project, kind: 'sync', path: file, outDir, meta: { project: project.dir, piece: job.piece.id, render: toPosix(relative(project.dir, file)) } }, signal);
        if (task.state === 'done' && task.result) checks.sync = { result: toPosix(relative(project.dir, task.result.file)), summary: task.result.summary };
        else if (task.error) checks.sync = { error: task.error };
        else checks.sync = { error: { code: task.state === 'cancelled' ? 'E_CANCELLED' : 'E_TASK_UNFINISHED', message: `The sync report ended ${task.state}` } };
      }
    } catch (e) {
      checks.error = e instanceof AulveError ? e.toJSON() : { code: 'E_CHECK_FAILED', message: e instanceof Error ? e.message : String(e) };
    }
    checks.warnings = renderWarnings({
      frameRuns: checks.frameRuns,
      frames: ctx.frames,
      alpha: options.alpha,
      fps: ctx.fps,
      sound: checks.sound,
      expectSound: ctx.expectSound && !checks.error,
      ...(ctx.audio && { normalized: ctx.audio.normalized, target: ctx.audio.loudness.target }),
      ...(checks.sync && 'summary' in checks.sync && { syncSummary: checks.sync.summary }),
    });
    return checks;
  }
}

/** The sounds of a piece that play (not muted), each with its media file; throws for media not in the project. */
function soundsOf(project: OpenProject, piece: PieceView): MixTrack[] {
  const tracks = piece.audio?.tracks ?? [];
  return tracks.flatMap((track, i) => {
    if (track.muted) return [];
    const ref = project.manifest.media.find((m) => m.id === track.media);
    if (!ref) throw new AulveError('E_RENDER_OPTIONS', `Sound ${i + 1} of ${piece.id} uses media "${track.media}", which is not in this project`, 'Pick another file for it or remove it.');
    return [{ track: { ...track, file: ref.path }, path: absoluteMediaPath(project.dir, ref) }];
  });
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
