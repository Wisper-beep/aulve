/**
 * The analysis results of a project, for the analysis panel, the brief composer, briefs and the MCP
 * server (docs/01-DESIGN.md sections 6.3 and 7): the current result of each request, a one-line
 * summary of it, and references pinned to the file a brief was sent with.
 *
 * Summary first, then where the result is, then the detail on demand: a brief carries the one line and
 * the file; the file starts with its own summary; the detail follows in the same file.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { AulveError, type AnalysisRef } from '@aulve/core';
import type { AnalysisResultInfo, OpenProject } from '../../shared/api.js';
import { type ResultEntry, RESULT_NAME, listResultFiles, newestPerStem, readResultFile, resultFolder } from './results.js';

/** Kinds that are analyses of their own (not the probe files, not test kinds). */
const SHOWN_KINDS = new Set(['scan', 'audio', 'sync', 'style', 'frames', 'compare', 'track']);

/** Frames a result is about, to scope summaries: the brief's range. */
export interface Scope {
  media: string;
  start: number;
  end: number;
  at: string;
}

const posix = (p: string) => p.split(sep).join('/');

export function analysisUri(media: string, fingerprint: string, name: string): string {
  return `aulve://analysis/${media}/${fingerprint}/${name}`;
}

type Data = Record<string, unknown>;
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const list = (v: unknown): Data[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === 'object') as Data[]) : []);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function rangeOf(data: Data): AnalysisResultInfo['range'] {
  const r = data.range as Data | undefined;
  const start = num(r?.start);
  const end = num(r?.end);
  return r && start !== undefined && end !== undefined && typeof r.at === 'string' ? { start, end, at: r.at } : null;
}

function inScope(frame: unknown, scope?: Scope): boolean {
  const f = num(frame);
  return scope === undefined || (f !== undefined && f >= scope.start && f <= scope.end);
}

/** Marker names (with their addresses) inside the scope whose names match `names`, at most `max`. */
function markersIn(data: Data, names: RegExp, scope: Scope, max = 4): string[] {
  const markers = (data.markers ?? {}) as Record<string, unknown>;
  const at = new Map<number, string>();
  for (const key of ['cuts', 'transitions', 'flashes', 'shots', 'beats', 'bars', 'onsets', 'events', 'motionPeaks']) {
    for (const item of list(data[key])) {
      const f = num(item.frame) ?? num(item.start);
      if (f !== undefined && typeof item.at === 'string') at.set(f, item.at.split('..')[0]!);
    }
  }
  return Object.entries(markers)
    .filter(([name, f]) => names.test(name) && inScope(f, scope))
    .sort((a, b) => Number(a[1]) - Number(b[1]))
    .slice(0, max)
    .map(([name, f]) => `@${name}${at.has(Number(f)) ? ` ${at.get(Number(f))}` : ''}`);
}

/** One line about a result, for people and agents; scoped to the brief's frames where that helps. */
export function describeResult(kind: string, data: Data, scope?: Scope): string {
  const s = (data.summary ?? {}) as Data;
  const whole = (text: string) => (scope ? `whole media: ${text}` : text);
  switch (kind) {
    case 'scan': {
      const parts = [plural(num(s.shots) ?? 0, 'shot'), plural(num(s.cuts) ?? 0, 'cut')];
      if (num(s.dissolves)) parts.push(plural(num(s.dissolves)!, 'dissolve'));
      if (num(s.fades)) parts.push(plural(num(s.fades)!, 'fade'));
      if (num(s.flashes)) parts.push(plural(num(s.flashes)!, 'flash', 'flashes'));
      if (num(s.motionPeaks)) parts.push(plural(num(s.motionPeaks)!, 'motion peak'));
      if (!scope) return parts.join(', ');
      const cuts = list(data.cuts).filter((c) => inScope(c.frame, scope)).length;
      const trans = list(data.transitions).filter((t) => inScope(t.start, scope) || inScope(t.end, scope)).length;
      const flashes = list(data.flashes).filter((f) => inScope(f.start, scope)).length;
      const names = markersIn(data, /^(cut|dissolve|fade|flash)\d+$/, scope);
      const local = [plural(cuts, 'cut'), plural(trans, 'transition'), plural(flashes, 'flash', 'flashes')].join(', ');
      return `in ${scope.media}@${scope.at}: ${local}${names.length ? ` (${names.join(', ')})` : ''}; ${whole(parts.join(', '))}`;
    }
    case 'audio': {
      const bpm = num(s.bpm);
      const tempo = bpm ? `${bpm} BPM (confidence ${(num(s.bpmConfidence) ?? 0).toFixed(2)})` : `tempo unknown (confidence ${(num(s.bpmConfidence) ?? 0).toFixed(2)})`;
      const parts = [tempo];
      if (num(s.beatsPerBar)) parts.push(`${s.beatsPerBar} beats per bar`);
      parts.push(plural(num(s.beats) ?? 0, 'beat'), plural(num(s.bars) ?? 0, 'bar'), plural(num(s.onsets) ?? 0, 'onset'));
      if (num(s.loudness) !== undefined) parts.push(`${s.loudness} LUFS`);
      if (!scope) return parts.join(', ');
      const beats = list(data.beats).filter((b) => inScope(b.frame, scope)).length;
      const bars = list(data.bars).filter((b) => inScope(b.frame, scope));
      const onsets = list(data.onsets).filter((o) => inScope(o.frame, scope)).length;
      const first = markersIn(data, /^bar\d+$/, scope, 1);
      return `in ${scope.media}@${scope.at}: ${plural(beats, 'beat')}, ${plural(bars.length, 'bar')}${first.length ? ` (from ${first[0]})` : ''}, ${plural(onsets, 'onset')}; ${whole(parts.join(', '))}`;
    }
    case 'sync': {
      const measured = num(s.measured) ?? 0;
      const flagged = num(s.flagged) ?? 0;
      const parts = [`${plural(measured, 'picture event')} measured against their sounds`, flagged ? `${flagged} out of sync (worst ${s.worst ?? '?'}, up to ${num(s.maxAbsOffsetFrames) ?? '?'} frames)` : 'all in sync'];
      const sys = num(s.systematicOffsetMs);
      if (sys !== undefined) parts.push(`sound ${sys > 0 ? 'late' : 'early'} by ${Math.abs(Math.round(sys))} ms throughout`);
      if (!scope) return parts.join('; ');
      const events = list(data.events).filter((e) => inScope(e.frame, scope));
      const bad = events.filter((e) => e.flagged === true);
      const named = bad.slice(0, 4).map((e) => {
        const off = num((e.sound as Data | undefined)?.offsetFrames);
        return `@${e.name ?? '?'} ${e.at ?? ''}${off !== undefined ? ` ${off > 0 ? '+' : ''}${off}f` : ''}`.trim();
      });
      return `in ${scope.media}@${scope.at}: ${plural(events.length, 'event')}, ${bad.length} out of sync${named.length ? ` (${named.join(', ')})` : ''}; ${whole(parts.join('; '))}`;
    }
    case 'style': {
      const shots = num(s.shots) ?? 0;
      const parts = [`edit style: ${plural(shots, 'shot')}, average ${num(s.averageShotS) ?? '?'} s (median ${num(s.medianShotS) ?? '?'} s), ${num(s.cutsPerMinute) ?? '?'} cuts a minute${s.pace ? `, pace ${String(s.pace)}` : ''}`];
      const kinds = [plural(num(s.hardCuts) ?? 0, 'hard cut')];
      if (num(s.dissolves)) kinds.push(plural(num(s.dissolves)!, 'dissolve'));
      if (num(s.fades)) kinds.push(plural(num(s.fades)!, 'fade'));
      parts.push(kinds.join(', '));
      const share = num(s.cutsOnBeatShare);
      const chance = num(s.chanceShare);
      if (num(s.bpm) !== undefined && share !== undefined && chance !== undefined) parts.push(`${s.bpm} BPM, ${Math.round(share * 100)}% of cuts on a beat (chance ${Math.round(chance * 100)}%)`);
      else parts.push('cuts not measured against a beat');
      if (!scope) return parts.join('; ');
      const inside = list(data.shots).filter((x) => inScope(x.start, scope));
      const lengths = inside.map((x) => num(x.lengthS)).filter((x): x is number => x !== undefined);
      const avg = lengths.length ? Math.round((lengths.reduce((a, b) => a + b, 0) / lengths.length) * 100) / 100 : null;
      return `in ${scope.media}@${scope.at}: ${plural(inside.length, 'shot')} starting${avg !== null ? `, average ${avg} s` : ''}; ${whole(parts.join('; '))}`;
    }
    case 'frames': {
      const view = String(s.view ?? 'sheet');
      const name = view === 'onion' ? 'onion view' : view === 'diff' ? 'change map' : 'contact sheet';
      const extra = view === 'diff' ? `, ${plural(num(s.regions) ?? 0, 'region')} that change` : '';
      return `${name} of ${s.range ?? '?'}: ${plural(num(s.frames) ?? 0, 'frame')} in ${plural(num(s.images) ?? 0, 'image')}${extra}`;
    }
    case 'compare': {
      const other = typeof (data.params as Data | undefined)?.otherLabel === 'string' ? String((data.params as Data).otherLabel).replace(/@$/, '') : 'the replica';
      const parts = [`compared with ${other}: ${plural(num(s.compared) ?? 0, 'frame')}, SSIM mean ${(num(s.ssimMean) ?? 0).toFixed(3)}, lowest ${(num(s.ssimMin) ?? 0).toFixed(3)}`];
      parts.push(num(s.segments) ? `${plural(num(s.segments)!, 'stretch', 'stretches')} differ${s.worst ? ` (worst ${s.worst})` : ''}` : 'no stretch differs');
      if (num(s.unmatched)) parts.push(`${s.unmatched} frames without a replica frame`);
      return parts.join('; ');
    }
    case 'track': {
      const fits = Array.isArray(s.fits) ? (s.fits as unknown[]).map(String) : [];
      const parts = [`track of ${s.range ?? '?'}: followed ${num(s.tracked) ?? 0}/${num(s.frames) ?? 0} frames, lowest confidence ${(num(s.lowestScore) ?? 0).toFixed(2)}`];
      if (s.lost) parts.push(`lost at ${s.lost}`);
      parts.push(fits.length ? `fitted (models): ${fits.slice(0, 3).join('; ')}${fits.length > 3 ? '; ...' : ''}` : 'no move');
      return parts.join('; ');
    }
    default:
      return kind;
  }
}

function infoOf(project: OpenProject, media: string, entry: ResultEntry, data: Data): AnalysisResultInfo {
  const folder = resultFolder(project, media)!;
  const files = (data.files ?? {}) as Record<string, unknown>;
  const images: Record<string, string> = {};
  for (const [name, rel] of Object.entries(files)) {
    if (typeof rel === 'string' && /\.(jpe?g|png)$/i.test(rel)) images[name] = posix(relative(project.dir, join(folder, rel)));
  }
  const params = (data.params ?? {}) as Data;
  const fingerprint = String(data.fingerprint);
  return {
    media,
    kind: entry.kind,
    stem: entry.stem,
    file: posix(relative(project.dir, entry.file)),
    uri: analysisUri(media, fingerprint, entry.name),
    version: num(data.kindVersion) ?? entry.version,
    fingerprint,
    params,
    summary: (data.summary ?? {}) as Data,
    images,
    range: rangeOf(data),
    ...(entry.kind === 'compare' && typeof params.otherLabel === 'string' && { other: params.otherLabel.replace(/@$/, '') }),
    line: describeResult(entry.kind, data),
    writtenAt: entry.mtimeMs,
  };
}

/** The current result of each request for the media (or every media), newest first. */
export async function listAnalysisResults(project: OpenProject, mediaId?: string): Promise<AnalysisResultInfo[]> {
  const ids = mediaId === undefined ? project.manifest.media.map((m) => m.id) : [mediaId];
  const out: AnalysisResultInfo[] = [];
  for (const id of ids) {
    const ref = project.manifest.media.find((m) => m.id === id);
    if (!ref?.fingerprint) continue;
    for (const entry of newestPerStem(await listResultFiles(project, id))) {
      if (!SHOWN_KINDS.has(entry.kind)) continue;
      const data = await readResultFile(entry.file);
      if (!data || data.fingerprint !== ref.fingerprint) continue;
      out.push(infoOf(project, id, entry, data));
    }
  }
  return out.sort((a, b) => b.writtenAt - a.writtenAt);
}

/** A result file of the project (relative path), parsed, or null when it is not one or cannot be read. */
export async function readResultByFile(project: OpenProject, rel: string): Promise<Record<string, unknown> | null> {
  try {
    const { entry } = await resolveResultFile(project, rel);
    return await readResultFile(entry.file);
  } catch {
    return null;
  }
}

/** An image a result file names (`files[name]`), as a data URL, or null. */
export async function loadResultImage(project: OpenProject, rel: string, name: string): Promise<string | null> {
  try {
    const { entry } = await resolveResultFile(project, rel);
    const data = await readResultFile(entry.file);
    const image = (data?.files as Record<string, unknown> | undefined)?.[name];
    if (typeof image !== 'string' || !/^[^/\\]+\.(jpe?g|png)$/i.test(image)) return null;
    const file = join(dirname(entry.file), image);
    return `data:image/${/\.png$/i.test(image) ? 'png' : 'jpeg'};base64,${(await readFile(file)).toString('base64')}`;
  } catch {
    return null;
  }
}

/** A result file named relative to the project: its media, entry and absolute path; throws when it is not one. */
async function resolveResultFile(project: OpenProject, rel: string): Promise<{ media: string; entry: ResultEntry }> {
  const parts = rel.replace(/\\/g, '/').split('/');
  const bad = () => new AulveError('E_ANALYSIS_NOT_FOUND', `No analysis result ${rel}`, 'Use a file from the analysis list (aulve_list_analysis), relative to the project folder.');
  if (parts.length !== 4 || parts[0] !== 'analysis' || parts.some((p) => !p || p === '..' || p === '.')) throw bad();
  const [, media, fingerprint, name] = parts as [string, string, string, string];
  const ref = project.manifest.media.find((m) => m.id === media);
  if (!ref) throw bad();
  if (ref.fingerprint !== fingerprint) {
    throw new AulveError('E_ANALYSIS_STALE', `${rel} is for an earlier version of ${media}'s file`, 'Run the analysis again for the media as it is now.');
  }
  const entry = (await listResultFiles(project, media)).find((e) => e.name === name);
  if (!entry || !RESULT_NAME.test(name)) throw bad();
  return { media, entry };
}

/**
 * References to attach to a brief: each file is read now, its SHA-256 taken, and its summary written
 * (scoped to the brief's frames). Duplicate files are attached once.
 */
export async function pinAnalysis(project: OpenProject, files: readonly string[], scope?: Scope): Promise<AnalysisRef[]> {
  const out: AnalysisRef[] = [];
  const seen = new Set<string>();
  for (const rel of files) {
    const { media, entry } = await resolveResultFile(project, rel);
    if (seen.has(entry.file)) continue;
    seen.add(entry.file);
    const bytes = await readFile(entry.file);
    let data: Data;
    try {
      data = JSON.parse(bytes.toString('utf8')) as Data;
    } catch {
      throw new AulveError('E_ANALYSIS_NOT_FOUND', `${rel} cannot be read`, 'Run the analysis again.');
    }
    const info = infoOf(project, media, entry, data);
    out.push({
      kind: info.kind,
      media,
      stem: info.stem,
      summary: describeResult(info.kind, data, scope && scope.media === media && info.range === null ? scope : undefined),
      ...(info.range && { range: info.range.at }),
      file: info.file,
      uri: info.uri,
      images: Object.values(info.images),
      fingerprint: info.fingerprint,
      version: info.version,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }
  return out;
}

/** The current result file of a reference's request (relative to the project), or null when gone. */
export async function currentFileOf(project: OpenProject, ref: Pick<AnalysisRef, 'media' | 'stem'>): Promise<string | null> {
  const ids = project.manifest.media.map((m) => m.id);
  if (!ids.includes(ref.media)) return null;
  const entry = newestPerStem(await listResultFiles(project, ref.media)).find((e) => e.stem === ref.stem);
  return entry ? posix(relative(project.dir, entry.file)) : null;
}

/** Whether a brief's reference still points at the file it was sent with. */
export async function refStatus(project: OpenProject, ref: AnalysisRef): Promise<'ok' | 'changed' | 'missing'> {
  const file = join(project.dir, ...ref.file.split('/'));
  const rel = relative(project.dir, file);
  if (rel.startsWith('..') || isAbsolute(rel)) return 'missing';
  try {
    return createHash('sha256').update(await readFile(file)).digest('hex') === ref.sha256 ? 'ok' : 'changed';
  } catch {
    return 'missing';
  }
}

/** The file behind `aulve://analysis/{media}/{fingerprint}/{name}` (a result or one of its images); throws when there is none. */
export function analysisResourceFile(project: OpenProject, media: string, fingerprint: string, name: string): string {
  const bad = () => new AulveError('E_ANALYSIS_NOT_FOUND', `No analysis file ${media}/${fingerprint}/${name}`, 'aulve_list_analysis lists the results and their uris.');
  if (!project.manifest.media.some((m) => m.id === media)) throw bad();
  if (!/^[A-Za-z0-9_-]+$/.test(fingerprint) || !/^[a-z][a-z0-9.-]*\.(json|jpe?g|png)$/.test(name) || name.includes('..')) throw bad();
  return join(project.dir, 'analysis', media, fingerprint, name);
}
