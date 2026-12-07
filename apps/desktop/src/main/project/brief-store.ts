/**
 * Brief files: `briefs/b-0001.brief.json` (docs/01-DESIGN.md section 6.3).
 * Sources are canonicalized and get their frame range and seconds; annotation
 * ids must exist. Same rules as the annotation store: serialized atomic
 * writes, unreadable files are never overwritten.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AulveError,
  BRIEFS_DIR,
  BRIEF_SCHEMA_ID,
  type Brief,
  type BriefStatus,
  BriefPatchSchema,
  BriefSchema,
  NewBriefSchema,
  briefFileName,
  briefNumber,
  createTimeline,
  formatBriefId,
  frameEndSeconds,
  frameSeconds,
  resolveAnnotationAt,
} from '@aulve/core';
import type { OpenProject } from '../../shared/api.js';
import { type TimelineLookup, listAnnotations } from './annotation-store.js';
import { toJsonText, writeTextAtomic } from './project-store.js';
import { describeIssues, invalid, parseJsonText, readFileOrNull, withProjectLock } from './store-utils.js';

export function briefPath(projectDir: string, id: string): string {
  return join(projectDir, BRIEFS_DIR, briefFileName(id));
}

/** Path relative to the project folder, with forward slashes (for guidance text and agents). */
export function briefRelativePath(id: string): string {
  return `${BRIEFS_DIR}/${briefFileName(id)}`;
}

async function readBriefFile(file: string): Promise<Brief | null> {
  const text = await readFileOrNull(file);
  if (text === null) return null;
  const parsed = BriefSchema.safeParse(parseJsonText(text, file, 'E_BAD_BRIEF'));
  if (!parsed.success) throw new AulveError('E_BAD_BRIEF', `${file}: ${describeIssues(parsed.error)}`, 'Fix or remove the file; Aulve will not overwrite it.');
  return parsed.data;
}

async function briefFileNames(projectDir: string): Promise<string[]> {
  try {
    return (await readdir(join(projectDir, BRIEFS_DIR))).filter((n) => n.endsWith('.brief.json'));
  } catch {
    return [];
  }
}

export interface BriefListing {
  briefs: Brief[];
  /** Files that could not be read, with the reason; they are left untouched. */
  problems: Array<{ file: string; message: string }>;
}

/** Every readable brief, by id. One broken file does not hide the others. */
export async function listBriefs(project: OpenProject): Promise<BriefListing> {
  const briefs: Brief[] = [];
  const problems: BriefListing['problems'] = [];
  for (const name of await briefFileNames(project.dir)) {
    const file = join(project.dir, BRIEFS_DIR, name);
    try {
      const b = await readBriefFile(file);
      if (b && briefFileName(b.id) === name) briefs.push(b);
      else if (b) problems.push({ file, message: `the file name does not match its id ${b.id}` });
    } catch (e) {
      problems.push({ file, message: e instanceof Error ? e.message : String(e) });
    }
  }
  briefs.sort((a, b) => (briefNumber(a.id) ?? 0) - (briefNumber(b.id) ?? 0));
  return { briefs, problems };
}

export async function getBrief(project: OpenProject, id: string): Promise<Brief> {
  const b = briefNumber(id) === null ? null : await readBriefFile(briefPath(project.dir, id));
  if (!b) throw new AulveError('E_UNKNOWN_BRIEF', `Unknown brief "${id}"`, 'List the briefs to see the ids that exist.');
  return b;
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** Canonical range plus frames and seconds for each source. */
async function resolveSources(project: OpenProject, sources: Array<{ media: string; range: string }>, timelineOf: TimelineLookup): Promise<Brief['sources']> {
  const out: Brief['sources'] = [];
  for (const s of sources) {
    if (!project.manifest.media.some((m) => m.id === s.media)) {
      throw new AulveError('E_UNKNOWN_MEDIA', `Unknown media "${s.media}"`, `Known media: ${project.manifest.media.map((m) => m.id).join(', ') || '(none)'}`);
    }
    const spec = await timelineOf(s.media);
    const span = resolveAnnotationAt(s.range, s.media, spec);
    const tl = createTimeline(spec);
    out.push({ media: s.media, range: span.canonical, frames: [span.start, span.end], time: [round6(frameSeconds(tl, span.start)), round6(frameEndSeconds(tl, span.end))] });
  }
  return out;
}

async function checkAnnotationIds(project: OpenProject, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const known = new Set((await listAnnotations(project)).map((a) => a.id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) throw new AulveError('E_UNKNOWN_ANNOTATION', `Unknown annotation ${missing.join(', ')}`, 'List the annotations to see the ids that exist.');
}

export interface BriefStoreOptions {
  timeline: TimelineLookup;
  now?: () => string;
}

const nowIso = () => new Date().toISOString();

export function createBrief(project: OpenProject, input: unknown, options: BriefStoreOptions): Promise<Brief> {
  return withProjectLock(project.dir, async () => {
    const parsed = NewBriefSchema.safeParse(input);
    if (!parsed.success) throw invalid('E_BAD_BRIEF', parsed.error);
    const n = parsed.data;
    await checkAnnotationIds(project, [...n.annotations, ...n.keep]);
    const sources = await resolveSources(project, n.sources, options.timeline);
    let highest = 0;
    for (const name of await briefFileNames(project.dir)) highest = Math.max(highest, briefNumber(name.replace(/\.brief\.json$/, '')) ?? 0);
    const brief = BriefSchema.parse({
      schema: BRIEF_SCHEMA_ID,
      id: formatBriefId(highest + 1),
      ...n,
      sources,
      focus: [...new Set(n.focus)],
      avoid: [...new Set(n.avoid)],
      annotations: [...new Set(n.annotations)],
      keep: [...new Set(n.keep)],
      status: 'draft',
      created_at: (options.now ?? nowIso)(),
    });
    await writeTextAtomic(briefPath(project.dir, brief.id), toJsonText(brief));
    return brief;
  });
}

export function updateBrief(project: OpenProject, id: string, patchInput: unknown, options: BriefStoreOptions): Promise<Brief> {
  return withProjectLock(project.dir, async () => {
    const parsed = BriefPatchSchema.safeParse(patchInput);
    if (!parsed.success) throw invalid('E_BAD_BRIEF', parsed.error);
    const { sources, ...rest } = parsed.data;
    const current = await getBrief(project, id);
    await checkAnnotationIds(project, [...(rest.annotations ?? []), ...(rest.keep ?? [])]);
    const now = (options.now ?? nowIso)();
    const next = BriefSchema.safeParse({
      ...current,
      ...rest,
      ...(sources ? { sources: await resolveSources(project, sources, options.timeline) } : {}),
      ...(rest.status === 'sent' && current.status !== 'sent' ? { sent_at: now } : {}),
      updated_at: now,
    });
    if (!next.success) throw invalid('E_BAD_BRIEF', next.error);
    await writeTextAtomic(briefPath(project.dir, id), toJsonText(next.data));
    return next.data;
  });
}

/**
 * Set a brief's status from another store that already holds the project lock
 * (the interpretation store); taking the lock again would wait forever.
 */
export async function writeBriefStatusLocked(project: OpenProject, id: string, status: BriefStatus, now: string): Promise<Brief> {
  const current = await getBrief(project, id);
  if (current.status === status) return current;
  const next = BriefSchema.parse({ ...current, status, ...(status === 'sent' ? { sent_at: now } : {}), updated_at: now });
  await writeTextAtomic(briefPath(project.dir, id), toJsonText(next));
  return next;
}

/** Hand a brief to an agent: a draft becomes `sent`; later statuses are kept. */
export async function markBriefSent(project: OpenProject, id: string, options: BriefStoreOptions): Promise<Brief> {
  const current = await getBrief(project, id);
  return current.status === 'draft' ? updateBrief(project, id, { status: 'sent' }, options) : current;
}
