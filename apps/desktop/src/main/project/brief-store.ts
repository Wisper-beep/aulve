/**
 * Brief files: `briefs/b-0001.brief.json` (docs/01-DESIGN.md section 6.3).
 * Sources are canonicalized and get their frame range and seconds; annotation
 * ids must exist. Same rules as the annotation store: serialized atomic
 * writes, unreadable files are never overwritten.
 *
 * Status moves only through Aulve: a person's actions (canChangeBriefStatus)
 * and the interpretation flow. Aulve keeps a copy of every brief it writes in
 * `.aulve/briefs/`; reads take `status`, `sent_at` and `skip_confirmation` from that copy, so an edit
 * made to them in the file outside Aulve (an agent rewriting the brief, say)
 * changes nothing, and syncBriefs puts them back in the file. Other edits are
 * kept, and a file without a copy (a fresh clone, an older project, a brief an
 * agent created) is taken as it is.
 *
 * Analysis results are attached by result file and pinned (summary, SHA-256) when the brief is
 * written; sending a draft pins each one again to the current version of its request, so the brief
 * refers to the results that existed when it was sent (docs/01-DESIGN.md section 6.3).
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  type AnalysisRef,
  AulveError,
  BRIEFS_DIR,
  BRIEF_OWNED_FIELDS,
  BRIEF_SCHEMA_ID,
  type Brief,
  type BriefStatus,
  BriefPatchSchema,
  BriefSchema,
  NewBriefSchema,
  briefFileName,
  briefNumber,
  canChangeBriefStatus,
  createTimeline,
  formatBriefId,
  frameEndSeconds,
  frameSeconds,
  resolveAnnotationAt,
} from '@aulve/core';
import type { OpenProject } from '../../shared/api.js';
import { type Scope, currentFileOf, pinAnalysis } from '../analysis/catalog.js';
import { type MarkerLookup, type TimelineLookup, listAnnotations } from './annotation-store.js';
import { readIdMark } from './ids.js';
import { toJsonText, writeTextAtomic } from './project-store.js';
import { describeIssues, invalid, parseJsonText, readFileOrNull, withProjectLock } from './store-utils.js';

export function briefPath(projectDir: string, id: string): string {
  return join(projectDir, BRIEFS_DIR, briefFileName(id));
}

/** Path relative to the project folder, with forward slashes (for guidance text and agents). */
export function briefRelativePath(id: string): string {
  return `${BRIEFS_DIR}/${briefFileName(id)}`;
}

const BRIEF_SUFFIX = '.brief.json';
const COPY_DIR = join('.aulve', BRIEFS_DIR);

function copyPath(projectDir: string, id: string): string {
  return join(projectDir, COPY_DIR, briefFileName(id));
}

function parseBrief(text: string, file: string): Brief {
  const parsed = BriefSchema.safeParse(parseJsonText(text, file, 'E_BAD_BRIEF'));
  if (!parsed.success) throw new AulveError('E_BAD_BRIEF', `${file}: ${describeIssues(parsed.error)}`, 'Fix or remove the file; Aulve will not overwrite it.');
  return parsed.data;
}

async function readBriefFile(file: string): Promise<Brief | null> {
  const text = await readFileOrNull(file);
  return text === null ? null : parseBrief(text, file);
}

async function readCopy(projectDir: string, id: string): Promise<Brief | null> {
  try {
    return await readBriefFile(copyPath(projectDir, id));
  } catch {
    return null; // a damaged copy is as good as none
  }
}

const sameOwnedFields = (a: Brief, b: Brief) => BRIEF_OWNED_FIELDS.every((k) => a[k] === b[k]);

/** The brief as Aulve sees it: the file, with the fields only Aulve changes taken from its copy. */
function withOwnedFields(file: Brief, copy: Brief | null): Brief {
  if (!copy || copy.id !== file.id || sameOwnedFields(file, copy)) return file;
  const out: Record<string, unknown> = { ...file };
  for (const k of BRIEF_OWNED_FIELDS) {
    if (copy[k] === undefined) delete out[k];
    else out[k] = copy[k];
  }
  return out as Brief;
}

async function readBrief(project: OpenProject, file: string): Promise<Brief | null> {
  const b = await readBriefFile(file);
  return b && withOwnedFields(b, await readCopy(project.dir, b.id));
}

/** Write the brief file and Aulve's copy of it. */
async function storeBrief(project: OpenProject, brief: Brief): Promise<void> {
  const text = toJsonText(brief);
  await writeTextAtomic(briefPath(project.dir, brief.id), text);
  await writeCopy(project.dir, brief.id, text);
}

async function writeCopy(projectDir: string, id: string, text: string): Promise<void> {
  const path = copyPath(projectDir, id);
  await mkdir(dirname(path), { recursive: true });
  await writeTextAtomic(path, text);
}

async function namesIn(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder)).filter((n) => n.endsWith(BRIEF_SUFFIX));
  } catch {
    return [];
  }
}

const briefFileNames = (projectDir: string) => namesIn(join(projectDir, BRIEFS_DIR));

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
      const b = await readBrief(project, file);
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
  const b = briefNumber(id) === null ? null : await readBrief(project, briefPath(project.dir, id));
  if (!b) throw new AulveError('E_UNKNOWN_BRIEF', `Unknown brief "${id}"`, 'List the briefs to see the ids that exist.');
  return b;
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** Canonical range plus frames and seconds for each source. */
async function resolveSources(
  project: OpenProject,
  sources: Array<{ media: string; range: string }>,
  timelineOf: TimelineLookup,
  markersOf?: MarkerLookup,
): Promise<Brief['sources']> {
  const out: Brief['sources'] = [];
  for (const s of sources) {
    if (!project.manifest.media.some((m) => m.id === s.media)) {
      throw new AulveError('E_UNKNOWN_MEDIA', `Unknown media "${s.media}"`, `Known media: ${project.manifest.media.map((m) => m.id).join(', ') || '(none)'}`);
    }
    const spec = await timelineOf(s.media);
    const span = resolveAnnotationAt(s.range, s.media, spec, await markersOf?.(s.media));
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
  markers?: MarkerLookup;
  now?: () => string;
}

const nowIso = () => new Date().toISOString();

export function createBrief(project: OpenProject, input: unknown, options: BriefStoreOptions): Promise<Brief> {
  return withProjectLock(project.dir, async () => {
    const parsed = NewBriefSchema.safeParse(input);
    if (!parsed.success) throw invalid('E_BAD_BRIEF', parsed.error);
    const n = parsed.data;
    await checkAnnotationIds(project, [...n.annotations, ...n.keep]);
    const sources = await resolveSources(project, n.sources, options.timeline, options.markers);
    const analysis = await pinAnalysis(project, n.analysis, scopeOf(sources));
    let highest = await readIdMark(project.dir, 'brief');
    for (const name of await briefFileNames(project.dir)) highest = Math.max(highest, briefNumber(name.slice(0, -BRIEF_SUFFIX.length)) ?? 0);
    const brief = BriefSchema.parse({
      schema: BRIEF_SCHEMA_ID,
      id: formatBriefId(highest + 1),
      ...n,
      sources,
      focus: [...new Set(n.focus)],
      avoid: [...new Set(n.avoid)],
      annotations: [...new Set(n.annotations)],
      keep: [...new Set(n.keep)],
      analysis,
      status: 'draft',
      created_at: (options.now ?? nowIso)(),
    });
    await storeBrief(project, brief);
    return brief;
  });
}

export function updateBrief(project: OpenProject, id: string, patchInput: unknown, options: BriefStoreOptions): Promise<Brief> {
  return withProjectLock(project.dir, async () => {
    const parsed = BriefPatchSchema.safeParse(patchInput);
    if (!parsed.success) throw invalid('E_BAD_BRIEF', parsed.error);
    const { sources, analysis: picks, ...rest } = parsed.data;
    const current = await getBrief(project, id);
    if (rest.status && !canChangeBriefStatus(current.status, rest.status)) {
      throw new AulveError(
        'E_BAD_STATUS_CHANGE',
        `${id} cannot go from ${current.status} to ${rest.status}`,
        'A person hands a draft to an agent, marks a brief done or reopens it; interpreted and confirmed come from the interpretation flow.',
      );
    }
    await checkAnnotationIds(project, [...(rest.annotations ?? []), ...(rest.keep ?? [])]);
    const now = (options.now ?? nowIso)();
    const nextSources = sources ? await resolveSources(project, sources, options.timeline, options.markers) : current.sources;
    // Pinned again when they or the range change, and when a draft is sent (to the current versions).
    const sending = rest.status === 'sent' && current.status === 'draft';
    let analysis: AnalysisRef[] = current.analysis;
    if (picks) analysis = await pinAnalysis(project, picks, scopeOf(nextSources));
    else if (sending) analysis = await repin(project, current.analysis, scopeOf(nextSources));
    else if (sources && current.analysis.length) analysis = await repin(project, current.analysis, scopeOf(nextSources), false);
    const next = BriefSchema.safeParse({
      ...current,
      ...rest,
      sources: nextSources,
      analysis,
      ...(rest.status === 'sent' && current.status !== 'sent' ? { sent_at: now } : {}),
      updated_at: now,
    });
    if (!next.success) throw invalid('E_BAD_BRIEF', next.error);
    await storeBrief(project, next.data);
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
  await storeBrief(project, next);
  return next;
}

/** What an outside change to a brief file did. */
export type BriefObservation = 'restored' | 'edited' | 'added' | 'removed';

/**
 * Bring brief files and Aulve's copies into agreement after edits made outside
 * Aulve (the watcher saw a change, or a project was opened): `status` and
 * `sent_at` edits are put back, other edits are kept and copied, a file
 * without a copy is taken as it is, and the copy of a removed file goes.
 * Unreadable files are left alone. Returns the briefs whose fields were put back. `observe` is told
 * what each outside change did (for the activity history); `key` is the same for the same content.
 */
export function syncBriefs(project: OpenProject, observe?: (id: string, what: BriefObservation, key: string) => void): Promise<string[]> {
  const notify = (id: string, what: BriefObservation, text: string) => {
    try {
      observe?.(id, what, `${what}:${id}:${createHash('sha1').update(text).digest('hex')}`);
    } catch {
      // the observer's problem
    }
  };
  return withProjectLock(project.dir, async () => {
    const restored: string[] = [];
    const names = new Set([...(await briefFileNames(project.dir)), ...(await namesIn(join(project.dir, COPY_DIR)))]);
    for (const name of names) {
      const id = name.slice(0, -BRIEF_SUFFIX.length);
      if (briefNumber(id) === null) continue;
      const file = briefPath(project.dir, id);
      const text = await readFileOrNull(file);
      if (text === null) {
        const copyText = await readFileOrNull(copyPath(project.dir, id));
        await rm(copyPath(project.dir, id), { force: true });
        if (copyText !== null) notify(id, 'removed', copyText);
        continue;
      }
      let brief: Brief;
      try {
        brief = parseBrief(text, file);
      } catch {
        continue; // listed as a problem; never overwritten
      }
      if (brief.id !== id) continue;
      const copy = await readCopy(project.dir, id);
      if (copy && !sameOwnedFields(brief, copy)) {
        await storeBrief(project, withOwnedFields(brief, copy));
        restored.push(id);
        notify(id, 'restored', text);
      } else if ((await readFileOrNull(copyPath(project.dir, id))) !== text) {
        await writeCopy(project.dir, id, text);
        notify(id, copy ? 'edited' : 'added', text);
      }
    }
    return restored;
  });
}

/** The brief's first source as a scope for analysis summaries. */
function scopeOf(sources: readonly Brief['sources'][number][]): Scope | undefined {
  const s = sources[0];
  return s?.frames ? { media: s.media, start: s.frames[0], end: s.frames[1], at: s.range } : undefined;
}

/**
 * Pin a brief's references again: to the current version of each request when `current`, else to
 * the same files. A result that is gone (its media was replaced, its files removed) is dropped.
 */
async function repin(project: OpenProject, refs: readonly AnalysisRef[], scope: Scope | undefined, current = true): Promise<AnalysisRef[]> {
  const out: AnalysisRef[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const file = (current ? await currentFileOf(project, ref) : null) ?? ref.file;
    if (seen.has(file)) continue;
    seen.add(file);
    try {
      out.push(...(await pinAnalysis(project, [file], scope)));
    } catch (e) {
      if (!(e instanceof AulveError)) throw e;
    }
  }
  return out;
}

/** Hand a brief to an agent: a draft becomes `sent`; later statuses are kept. */
export async function markBriefSent(project: OpenProject, id: string, options: BriefStoreOptions): Promise<Brief> {
  const current = await getBrief(project, id);
  return current.status === 'draft' ? updateBrief(project, id, { status: 'sent' }, options) : current;
}
