/**
 * Cached analysis results of a project's media (written by the engine's task runner): the default
 * parameter result of a kind is `analysis/<media>/<fingerprint>/<kind>.json`. The scan result also
 * names the media's markers (@cut3, @shot2, @peak1...) for frame addresses.
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { OpenProject } from '../../shared/api.js';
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

/** Marker names for frame addresses, from the media's scan; undefined before a scan. */
export async function loadMarkers(project: OpenProject, mediaId: string): Promise<MarkerTable | undefined> {
  const scan = await loadAnalysisResult(project, mediaId, 'scan');
  const markers = scan?.markers;
  if (!markers || typeof markers !== 'object') return undefined;
  const out: Record<string, number> = {};
  for (const [name, frame] of Object.entries(markers as Record<string, unknown>)) {
    if (typeof frame === 'number' && Number.isInteger(frame) && frame >= 0 && /^[A-Za-z_]\w*$/.test(name)) out[name] = frame;
  }
  return out;
}
