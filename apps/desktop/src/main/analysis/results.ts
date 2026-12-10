/**
 * Cached analysis results of a project's media (written by the engine's task runner, tasks.py
 * `result_name`): `analysis/<media>/<fingerprint>/<stem>.v<version>[.<need><version>...].json`, where
 * the stem is the kind for the default parameters (`scan.v1.json`) or the kind and a parameter hash
 * (`frames-3f2a9c01de.v1.scan1.json`). A new version writes a new file next to the old one; the newest
 * file of a stem is the current result. The scan, audio and sync results also name the media's
 * markers (@cut3, @shot2, @beat8, @bar2, @jump1...) for frame addresses.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative } from 'node:path';
import type { AnalysisTask, OpenProject } from '../../shared/api.js';
import { analysisDir } from '../project/media-store.js';

export type MarkerTable = Readonly<Record<string, number>>;

/** Parsed result files, kept while the file does not change (scan results run to megabytes). */
const cache = new Map<string, { mtimeMs: number; size: number; data: Record<string, unknown> }>();

/** A result file name: stem (kind and optional parameter hash), version, versions of what it was made from. */
export const RESULT_NAME = /^(?<stem>(?<kind>[a-z][a-z0-9.]*?)(?:-(?<hash>[0-9a-f]{10}))?)\.v(?<version>\d+)(?<needs>(?:\.[a-z][a-z0-9]*?\d+)*)\.json$/;

export interface ResultEntry {
  name: string;
  /** Absolute path. */
  file: string;
  stem: string;
  kind: string;
  version: number;
  mtimeMs: number;
  size: number;
}

/** The media's current content fingerprint folder, or null before it was probed. */
export function resultFolder(project: OpenProject, mediaId: string): string | null {
  const ref = project.manifest.media.find((m) => m.id === mediaId);
  return ref?.fingerprint ? join(analysisDir(project.dir, mediaId), ref.fingerprint) : null;
}

/** Every result file for the media's current content (all versions). */
export async function listResultFiles(project: OpenProject, mediaId: string): Promise<ResultEntry[]> {
  const folder = resultFolder(project, mediaId);
  if (!folder) return [];
  let names: string[];
  try {
    names = await readdir(folder);
  } catch {
    return [];
  }
  const out: ResultEntry[] = [];
  for (const name of names) {
    const m = RESULT_NAME.exec(name);
    if (!m?.groups) continue;
    try {
      const info = await stat(join(folder, name));
      if (info.isFile()) out.push({ name, file: join(folder, name), stem: m.groups.stem!, kind: m.groups.kind!, version: Number(m.groups.version), mtimeMs: info.mtimeMs, size: info.size });
    } catch {
      // removed meanwhile
    }
  }
  return out;
}

/** The newest file of each stem: the current results (older versions stay for briefs that refer to them). */
export function newestPerStem(entries: readonly ResultEntry[]): ResultEntry[] {
  const best = new Map<string, ResultEntry>();
  for (const e of entries) {
    const b = best.get(e.stem);
    if (!b || e.mtimeMs > b.mtimeMs || (e.mtimeMs === b.mtimeMs && e.version > b.version)) best.set(e.stem, e);
  }
  return [...best.values()];
}

/** A result file, parsed (cached while it does not change), or null when unreadable. */
export async function readResultFile(file: string): Promise<Record<string, unknown> | null> {
  let info;
  try {
    info = await stat(file);
  } catch {
    return null;
  }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit.data;
  let data: unknown;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  cache.set(file, { mtimeMs: info.mtimeMs, size: info.size, data: data as Record<string, unknown> });
  return data as Record<string, unknown>;
}

/** The result of `kind` with its default parameters for the media's current content, or null. */
export async function loadAnalysisResult(project: OpenProject, mediaId: string, kind: string): Promise<Record<string, unknown> | null> {
  if (!/^[a-z][a-z0-9.]*$/.test(kind)) return null;
  const current = newestPerStem(await listResultFiles(project, mediaId)).find((e) => e.stem === kind);
  if (!current) return null;
  const data = await readResultFile(current.file);
  const ref = project.manifest.media.find((m) => m.id === mediaId);
  return data && data.fingerprint === ref?.fingerprint ? data : null;
}

/** Kinds whose results name markers, and the names each may use (they never overlap). */
const MARKER_KINDS: ReadonlyArray<[kind: string, names: RegExp]> = [
  ['scan', /^(cut|shot|dissolve|fade|flash|peak)\d+$/],
  ['audio', /^(beat|bar|onset)\d+$/],
  ['sync', /^jump\d+$/],
];

/** Marker names for frame addresses, from the media's scan (@cut3, @shot2...), audio analysis
 * (@beat8, @bar2, @onset5) and sync report (@jump1); undefined before any of them has run. */
export async function loadMarkers(project: OpenProject, mediaId: string): Promise<MarkerTable | undefined> {
  let out: Record<string, number> | undefined;
  for (const [kind, names] of MARKER_KINDS) {
    const markers = (await loadAnalysisResult(project, mediaId, kind))?.markers;
    if (!markers || typeof markers !== 'object') continue;
    out ??= {};
    for (const [name, frame] of Object.entries(markers as Record<string, unknown>)) {
      if (typeof frame === 'number' && Number.isInteger(frame) && frame >= 0 && names.test(name)) out[name] = frame;
    }
  }
  return out;
}

const IMAGE_TYPES: Readonly<Record<string, string>> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' };

/**
 * An image a task wrote (a contact sheet, a spectrogram), as a data URL for the window; null unless
 * the task belongs to `project`, has finished with that file, and the file is an image inside the project.
 */
export async function loadTaskImage(project: OpenProject, task: AnalysisTask, name: string): Promise<string | null> {
  const file = task.meta.project === project.dir ? task.result?.files[name] : undefined;
  if (!file) return null;
  const type = IMAGE_TYPES[extname(file).toLowerCase()];
  const rel = relative(project.dir, file);
  if (!type || rel.startsWith('..') || isAbsolute(rel)) return null;
  try {
    return `data:${type};base64,${(await readFile(file)).toString('base64')}`;
  } catch {
    return null;
  }
}
