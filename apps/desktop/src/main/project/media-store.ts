/**
 * Media import and lookup for a project (docs/01-DESIGN.md section 5).
 * Plain Node. The engine is passed in as a request function so tests can use a real or fake engine.
 */
import { constants } from 'node:fs';
import { copyFile, cp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  AulveError,
  type MediaRef,
  type PeaksFile,
  PeaksFileSchema,
  type ProbeFile,
  ProbeFileSchema,
  RENDER_CHECKS_DIR,
  RENDERS_DIR,
  type TimelineFile,
  TimelineFileSchema,
  isAulveError,
} from '@aulve/core';
import type { ImportMode, ImportReport, MediaItem, MediaSummary, OpenProject } from '../../shared/api.js';
import { readIdMark } from './ids.js';
import { writeManifest } from './project-store.js';
import { withProjectLock } from './store-utils.js';

export type EngineRequest = <T>(method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<T>;

interface AnalyzeResult {
  fingerprint: string;
  files: { probe: string; timeline: string | null };
}

export const MEDIA_EXTENSIONS = ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'mxf', 'ts', 'mts', 'm2ts', 'wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus'];

/** Path as stored in aulve.json: project-relative with "/" when inside the project, else absolute. */
export function storedPath(projectDir: string, file: string): string {
  const rel = relative(projectDir, file);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/');
  return resolve(file);
}

export function absoluteMediaPath(projectDir: string, ref: MediaRef): string {
  return isAbsolute(ref.path) ? ref.path : resolve(projectDir, ...ref.path.split('/'));
}

/** `m7` -> 7; `null` for ids Aulve did not give. */
export function mediaNumber(id: string): number | null {
  const m = /^m(\d+)$/.exec(id);
  return m ? Number(m[1]) : null;
}

/** One past the highest of `refs` and `floor` (the highest number the project ever gave, ids.ts). */
export function nextMediaId(refs: readonly MediaRef[], floor = 0): string {
  let max = floor;
  for (const r of refs) max = Math.max(max, mediaNumber(r.id) ?? 0);
  return `m${max + 1}`;
}

/** Ids being imported right now, per project (two imports at once get different ones). */
const importing = new Map<string, Set<string>>();

/**
 * A new media id: never one a removed media had (deletion.ts keeps those in ids.ts), nor one
 * another import holds. Held until `releaseMediaIds`; one whose import fails is given again.
 */
async function reserveMediaId(project: OpenProject, pending: readonly MediaRef[]): Promise<string> {
  return withProjectLock(project.dir, async () => {
    const held = importing.get(project.dir) ?? new Set<string>();
    const busy = [...held].map((id) => ({ id, path: '' }));
    const id = nextMediaId([...project.manifest.media, ...pending, ...busy], await readIdMark(project.dir, 'media'));
    held.add(id);
    importing.set(project.dir, held);
    return id;
  });
}

function releaseMediaIds(project: OpenProject, ids: readonly string[]): void {
  const held = importing.get(project.dir);
  for (const id of ids) held?.delete(id);
  if (held?.size === 0) importing.delete(project.dir);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Copy into media/ without overwriting: clip.mp4, clip-1.mp4, clip-2.mp4 ... */
async function copyIntoProject(projectDir: string, file: string): Promise<string> {
  const dir = join(projectDir, 'media');
  await mkdir(dir, { recursive: true });
  const ext = extname(file);
  const stem = basename(file, ext);
  for (let n = 0; n < 1000; n++) {
    const target = join(dir, n === 0 ? `${stem}${ext}` : `${stem}-${n}${ext}`);
    try {
      await copyFile(file, target, constants.COPYFILE_EXCL);
      return target;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new AulveError('E_COPY_FAILED', `Could not find a free file name for ${basename(file)} in media/`);
}

export function analysisDir(projectDir: string, id: string): string {
  return join(projectDir, 'analysis', id);
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function loadAnalysis(projectDir: string, ref: MediaRef): Promise<{ probe: ProbeFile; timeline: TimelineFile | null } | null> {
  if (!ref.fingerprint) return null;
  const folder = join(analysisDir(projectDir, ref.id), ref.fingerprint);
  try {
    const probe = ProbeFileSchema.parse(await readJson(join(folder, 'probe.json')));
    const timeline = probe.video === null ? null : TimelineFileSchema.parse(await readJson(join(folder, 'timeline.json')));
    return { probe, timeline };
  } catch {
    return null;
  }
}

function summarize(probe: ProbeFile, timeline: TimelineFile | null): MediaSummary {
  const video = probe.streams.find((s) => s.index === probe.video);
  const summary: MediaSummary = {
    fingerprint: probe.fingerprint,
    format: probe.format,
    duration: probe.duration,
    hasVideo: probe.video !== null,
    hasAudio: probe.audio !== null,
  };
  if (video) {
    if (video.width !== undefined) summary.width = video.width;
    if (video.height !== undefined) summary.height = video.height;
    if (video.codec) summary.codec = video.codec;
  }
  if (timeline) {
    summary.frameCount = timeline.frameCount;
    summary.nominalFps = timeline.nominalFps;
    summary.vfr = timeline.vfr;
  }
  return summary;
}

async function describe(projectDir: string, ref: MediaRef): Promise<MediaItem> {
  const absPath = absoluteMediaPath(projectDir, ref);
  if (!(await exists(absPath))) return { ref, absPath, status: 'missing' };
  const analysis = await loadAnalysis(projectDir, ref);
  if (!analysis) return { ref, absPath, status: 'unanalyzed' };
  return { ref, absPath, status: 'ok', summary: summarize(analysis.probe, analysis.timeline) };
}

/**
 * A render added to the media brings the analyses its checks made (renders/.checks/<file>/: the
 * sync report and the scan and audio analyses it needed), so they are not run again. The engine
 * still checks each result against the file's fingerprint before using it.
 */
async function adoptRenderChecks(projectDir: string, file: string, id: string): Promise<void> {
  const rendersDir = join(projectDir, RENDERS_DIR);
  const rel = relative(rendersDir, file);
  if (rel.startsWith('..') || isAbsolute(rel) || rel.includes(sep)) return;
  const checks = join(rendersDir, RENDER_CHECKS_DIR, basename(file));
  if (!(await exists(checks))) return;
  // Results sit in a folder per file fingerprint, with the files they point to; never over what the import wrote.
  await cp(checks, analysisDir(projectDir, id), { recursive: true, force: false, errorOnExist: false }).catch(() => undefined);
}

export async function listMedia(project: OpenProject): Promise<MediaItem[]> {
  return Promise.all(project.manifest.media.map((ref) => describe(project.dir, ref)));
}

export async function loadTimeline(project: OpenProject, id: string): Promise<TimelineFile> {
  const ref = project.manifest.media.find((m) => m.id === id);
  if (!ref) throw new AulveError('E_UNKNOWN_MEDIA', `Unknown media "${id}"`, `Known media: ${project.manifest.media.map((m) => m.id).join(', ') || '(none)'}`);
  const analysis = await loadAnalysis(project.dir, ref);
  if (!analysis?.timeline) {
    throw new AulveError('E_NO_TIMELINE', `No frame timeline for ${id}`, 'Re-import the media, or wait for its analysis to finish.');
  }
  return analysis.timeline;
}

/**
 * Import files: analyze each with the engine, skip files already in the project
 * (same fingerprint), then write aulve.json once. Mutates and returns `project`.
 */
export async function importMedia(
  project: OpenProject,
  files: readonly string[],
  mode: ImportMode,
  engine: EngineRequest,
): Promise<ImportReport> {
  const report: ImportReport = { added: [], duplicates: [], failed: [] };
  const refs = [...project.manifest.media];
  const reserved: string[] = [];
  try {
    for (const original of files) {
      let target = resolve(original);
      let copied = false;
      let id: string | undefined;
      try {
        if (!(await exists(target))) throw new AulveError('E_MEDIA_NOT_FOUND', `File not found: ${target}`);
        if (mode === 'copy' && storedPath(project.dir, target) === target) {
          target = await copyIntoProject(project.dir, target);
          copied = true;
        }
        id = await reserveMediaId(project, refs);
        reserved.push(id);
        const result = await engine<AnalyzeResult>('media.analyze_basic', { path: target, outDir: analysisDir(project.dir, id) }, 10 * 60_000);
        const existing = refs.find((r) => r.fingerprint === result.fingerprint);
        if (existing) {
          report.duplicates.push({ file: original, existingId: existing.id });
          if (copied) await rm(target, { force: true });
          await rm(analysisDir(project.dir, id), { recursive: true, force: true });
          releaseMediaIds(project, [id]); // free for the next file
          continue;
        }
        const ref: MediaRef = { id, path: storedPath(project.dir, target), fingerprint: result.fingerprint, label: basename(original) };
        refs.push(ref);
        await adoptRenderChecks(project.dir, target, id);
        report.added.push(await describe(project.dir, ref));
      } catch (e) {
        if (id) releaseMediaIds(project, [id]);
        if (copied) await rm(target, { force: true });
        report.failed.push({
          file: original,
          error: isAulveError(e) ? e.toJSON() : { code: 'E_IMPORT_FAILED', message: e instanceof Error ? e.message : String(e) },
        });
      }
    }

    if (report.added.length > 0) {
      const added = refs.filter((r) => report.added.some((a) => a.ref.id === r.id));
      await withProjectLock(project.dir, async () => {
        // Onto the list as it is now (media may have been removed meanwhile); on disk first, so the
        // list in memory never shows media the manifest does not have.
        const next = { ...project.manifest, media: [...project.manifest.media.filter((r) => !added.some((a) => a.id === r.id)), ...added] };
        await writeManifest(project.dir, next);
        project.manifest = next;
      });
    }
  } finally {
    releaseMediaIds(project, reserved);
  }
  return report;
}

export interface PeaksData {
  header: PeaksFile;
  /** int8 [min, max] pairs. */
  data: Uint8Array;
}

/** Waveform peaks of a media's audio, computed by the engine on first use. `null` when it has no audio. */
export async function loadPeaks(project: OpenProject, id: string, engine: EngineRequest): Promise<PeaksData | null> {
  const ref = project.manifest.media.find((m) => m.id === id);
  if (!ref) throw new AulveError('E_UNKNOWN_MEDIA', `Unknown media "${id}"`);
  const analysis = await loadAnalysis(project.dir, ref);
  if (!analysis) throw new AulveError('E_NO_TIMELINE', `${id} has not been analyzed`, 'Re-import the media.');
  if (analysis.probe.audio === null) return null;
  const folder = join(analysisDir(project.dir, id), analysis.probe.fingerprint);
  const read = async (): Promise<PeaksData | null> => {
    try {
      const header = PeaksFileSchema.parse(await readJson(join(folder, 'peaks.json')));
      const data = new Uint8Array(await readFile(join(folder, header.file)));
      return data.length === header.count * 2 ? { header, data } : null;
    } catch {
      return null;
    }
  };
  const cached = await read();
  if (cached) return cached;
  await engine('media.analyze_peaks', { path: absoluteMediaPath(project.dir, ref), outDir: analysisDir(project.dir, id) }, 10 * 60_000);
  const fresh = await read();
  if (!fresh) throw new AulveError('E_PEAKS_FAILED', `Could not read the waveform of ${id}`);
  return fresh;
}

/** Everything the probe knows about one media (aulve_probe): summary, streams and the analysis files. */
export async function probeMedia(project: OpenProject, id: string, engine: EngineRequest) {
  const ref = project.manifest.media.find((m) => m.id === id);
  if (!ref) throw new AulveError('E_UNKNOWN_MEDIA', `No media "${id}" in this project`, 'aulve_list_media lists the media ids.');
  const path = absoluteMediaPath(project.dir, ref);
  if (!(await exists(path))) throw new AulveError('E_MEDIA_NOT_FOUND', `The file of ${id} is missing: ${path}`, 'Relink or re-import the media.');
  // Cached since import: answers in milliseconds unless the file changed.
  const result = await engine<AnalyzeResult>('media.analyze_basic', { path, outDir: analysisDir(project.dir, id) }, 10 * 60_000);
  const probe = ProbeFileSchema.parse(await readJson(result.files.probe));
  const timeline = result.files.timeline ? TimelineFileSchema.parse(await readJson(result.files.timeline)) : null;
  return {
    media: id,
    path,
    ...summarize(probe, timeline),
    size: probe.size,
    streams: probe.streams,
    origin: timeline?.origin ?? null,
    files: result.files,
  };
}
