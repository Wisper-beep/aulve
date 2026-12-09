/**
 * Cached analysis results of a project's media (written by the engine's task runner): the default
 * parameter result of a kind is `analysis/<media>/<fingerprint>/<kind>.json`. The scan, audio and
 * sync results also name the media's markers (@cut3, @shot2, @beat8, @bar2, @jump1...) for frame addresses.
 */
import { readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative } from 'node:path';
import type { AnalysisTask, OpenProject } from '../../shared/api.js';
import { analysisDir } from '../project/media-store.js';

export type MarkerTable = Readonly<Record<string, number>>;

/** Parsed result files, kept while the file does not change (scan results run to megabytes). */
const cache = new Map<string, { mtimeMs: number; size: number; data: Record<string, unknown> }>();

function resultFile(project: OpenProject, mediaId: string, kind: string): string | null {
  const ref = project.manifest.media.find((m) => m.id === mediaId);
  if (!ref?.fingerprint || !/^[a-z][a-z0-9.]*$/.test(kind)) return null;
  return join(analysisDir(project.dir, mediaId), ref.fingerprint, `${kind}.json`);
}

/** The result of `kind` with its default parameters for the media's current content, or null. */
export async function loadAnalysisResult(project: OpenProject, mediaId: string, kind: string): Promise<Record<string, unknown> | null> {
  const file = resultFile(project, mediaId, kind);
  if (!file) return null;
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
  const ref = project.manifest.media.find((m) => m.id === mediaId);
  if (!data || typeof data !== 'object' || (data as { fingerprint?: unknown }).fingerprint !== ref?.fingerprint) return null;
  cache.set(file, { mtimeMs: info.mtimeMs, size: info.size, data: data as Record<string, unknown> });
  return data as Record<string, unknown>;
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
