/**
 * Interpretation files: `interpretations/b-0001.interp.json`, one per brief
 * (docs/01-DESIGN.md section 6.4). The agent writes a revision; the person's
 * feedback is written into the same file. Each write also moves the brief:
 * a new revision makes it `interpreted`; confirming makes it `confirmed`;
 * asking for changes hands it back to the agent (`sent`).
 *
 * An agent can write a revision over MCP or by writing the file directly; both
 * mean the same. Aulve keeps a copy of what it last wrote in
 * `.aulve/interpretations/`; whenever the file differs from that copy (the
 * watcher noticed, or before any read or write), the file is taken in as if it
 * had come over MCP:
 * - new content (summary, elements, assumptions, questions, plan) is the next
 *   revision: numbered after the last one, the last one moved to history,
 *   element times resolved, the brief `interpreted`;
 * - fields only Aulve writes (revision, history, feedback, ...) are put back,
 *   so a file cannot confirm itself;
 * - content Aulve cannot take is left untouched; the reason goes to
 *   `<id>.interp.error.json` next to it and the last good revision stays
 *   current, with responses paused until the agent writes a good one.
 *
 * Same rules as the other stores: serialized atomic writes, unreadable files
 * are never overwritten.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  AulveError,
  type AulveErrorInfo,
  type Brief,
  INTERPRETATIONS_DIR,
  INTERP_SCHEMA_ID,
  type InterpElement,
  type InterpSource,
  type Interpretation,
  InterpretationSchema,
  NewFeedbackSchema,
  NewInterpretationSchema,
  briefNumber,
  createTimeline,
  frameEndSeconds,
  frameSeconds,
  interpretationErrorFileName,
  interpretationFileName,
  isAulveError,
  resolveAnnotationAt,
  withElementKinds,
} from '@aulve/core';
import type { OpenProject } from '../../shared/api.js';
import type { MarkerLookup, TimelineLookup } from './annotation-store.js';
import { getBrief, writeBriefStatusLocked } from './brief-store.js';
import { toJsonText, writeTextAtomic } from './project-store.js';
import { describeIssues, invalid, parseJsonText, readFileOrNull, withProjectLock } from './store-utils.js';

const CACHE_DIR = join('.aulve', INTERPRETATIONS_DIR);

/** Atomic write that creates the folder first (.aulve/interpretations/ appears on first use). */
async function writeFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeTextAtomic(path, text);
}

export function interpretationPath(projectDir: string, briefId: string): string {
  return join(projectDir, INTERPRETATIONS_DIR, interpretationFileName(briefId));
}

export function interpretationErrorPath(projectDir: string, briefId: string): string {
  return join(projectDir, INTERPRETATIONS_DIR, interpretationErrorFileName(briefId));
}

function cachePath(projectDir: string, briefId: string): string {
  return join(projectDir, CACHE_DIR, interpretationFileName(briefId));
}

/** Path relative to the project folder, with forward slashes. */
export function interpretationRelativePath(briefId: string): string {
  return `${INTERPRETATIONS_DIR}/${interpretationFileName(briefId)}`;
}

/** What a direct write to an interpretation file did (for the activity history). */
export type InterpretationObservation = 'revision' | 'restored' | 'removed' | 'rejected';

export interface InterpretationStoreOptions {
  timeline: TimelineLookup;
  markers?: MarkerLookup;
  now?: () => string;
  /**
   * Told when a direct write was taken in (a new revision), had Aulve's own fields put back, was
   * removed, or was not taken (with the error code). `key` is the same for the same file content.
   */
  observe?: (briefId: string, what: InterpretationObservation, key: string, code?: string) => void;
}

export interface InterpretationWrite {
  interpretation: Interpretation;
  brief: Brief;
}

/** The current interpretation, and why the agent's latest direct write was not taken, if it was not. */
export interface InterpretationState {
  interpretation: Interpretation | null;
  rejected?: AulveErrorInfo;
}

const nowIso = () => new Date().toISOString();
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
const KEEP_HINT = 'Fix or remove the file; Aulve will not overwrite it.';

function checkBriefId(briefId: string): void {
  if (briefNumber(briefId) === null) throw new AulveError('E_UNKNOWN_BRIEF', `Unknown brief "${briefId}"`, 'Brief ids look like b-0001.');
}

function refuseDone(brief: Brief): void {
  if (brief.status === 'done') throw new AulveError('E_BRIEF_DONE', `${brief.id} is marked done`, 'Ask the person to reopen it in Aulve (Reopen in the brief view) first.');
}

/** Parse an interpretation file's text; any problem is an E_BAD_INTERPRETATION naming the file. */
function parseInterpretation(text: string, file: string, briefId: string): Interpretation {
  const parsed = InterpretationSchema.safeParse(withElementKinds(parseJsonText(text, file, 'E_BAD_INTERPRETATION')));
  if (!parsed.success) throw new AulveError('E_BAD_INTERPRETATION', `${file}: ${describeIssues(parsed.error)}`, KEEP_HINT);
  if (parsed.data.brief !== briefId) throw new AulveError('E_BAD_INTERPRETATION', `${file} belongs to ${parsed.data.brief}, not ${briefId}`, KEEP_HINT);
  return parsed.data;
}

/** Canonical `at`, media, frames and seconds for each element that has a time. */
async function resolveElements(
  project: OpenProject,
  brief: Brief,
  elements: InterpElement[],
  timelineOf: TimelineLookup,
  markersOf?: MarkerLookup,
): Promise<InterpElement[]> {
  const out: InterpElement[] = [];
  for (const [i, raw] of elements.entries()) {
    const { frames: _f, time: _t, ...el } = raw;
    const fail = (message: string, hint?: string): never => {
      throw new AulveError('E_BAD_INTERPRETATION', `elements[${i}]: ${message}`, hint);
    };
    const prefix = el.at ? /^([A-Za-z]\w*)@/.exec(el.at.trim())?.[1] : undefined;
    if (prefix && el.media && prefix !== el.media) fail(`"${el.at}" points into ${prefix}, but media is ${el.media}`);
    const media = el.media ?? prefix ?? (el.at ? brief.sources[0]?.media : undefined);
    if (media !== undefined && !project.manifest.media.some((m) => m.id === media)) {
      fail(`unknown media "${media}"`, `Known media: ${project.manifest.media.map((m) => m.id).join(', ') || '(none)'}`);
    }
    if (!el.at) {
      out.push(media ? { ...el, media } : el);
      continue;
    }
    if (!media) return fail(`"${el.at}" has no media`, 'The brief has no source; give "media" or an address such as m1@01s00f.');
    try {
      const tl = createTimeline(await timelineOf(media));
      const span = resolveAnnotationAt(el.at, media, tl, await markersOf?.(media));
      out.push({ ...el, media, at: span.canonical, frames: [span.start, span.end], time: [round6(frameSeconds(tl, span.start)), round6(frameEndSeconds(tl, span.end))] });
    } catch (e) {
      if (isAulveError(e)) fail(`${e.message}`, e.hint);
      throw e;
    }
  }
  return out;
}

/** What the agent says in a revision; everything else in the file is Aulve's. */
function agentContent(i: Pick<Interpretation, 'summary' | 'elements' | 'assumptions' | 'questions' | 'plan'>) {
  return { summary: i.summary, elements: i.elements, assumptions: i.assumptions, questions: i.questions, plan: i.plan };
}

/** Key-order-insensitive comparison of JSON values. */
function sameJson(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(norm)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>)
              .filter(([, x]) => x !== undefined)
              .sort(([x], [y]) => x.localeCompare(y))
              .map(([k, x]) => [k, norm(x)]),
          )
        : v;
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/** The next revision after `previous` (or the first), with the agent's content already resolved. */
function nextRevision(
  briefId: string,
  previous: Interpretation | null,
  content: ReturnType<typeof agentContent>,
  meta: { now: string; via: InterpSource; agent?: string | undefined; revision?: number; history?: Interpretation['history'] },
): Interpretation {
  const history = previous
    ? [...previous.history, { revision: previous.revision, summary: previous.summary, ...(previous.written_at && { written_at: previous.written_at }), ...(previous.feedback && { feedback: previous.feedback }) }].slice(-100)
    : (meta.history ?? []);
  return InterpretationSchema.parse({
    schema: INTERP_SCHEMA_ID,
    brief: briefId,
    revision: previous ? previous.revision + 1 : (meta.revision ?? 1),
    ...(meta.agent && { agent: meta.agent.slice(0, 200) }),
    via: meta.via,
    ...content,
    written_at: meta.now,
    history,
  });
}

/** Write the file and Aulve's copy of it (the copy is how a direct write is told apart). */
async function store(project: OpenProject, interpretation: Interpretation): Promise<void> {
  const text = toJsonText(interpretation);
  await writeFile(interpretationPath(project.dir, interpretation.brief), text);
  await writeFile(cachePath(project.dir, interpretation.brief), text);
  await rm(interpretationErrorPath(project.dir, interpretation.brief), { force: true });
}

async function reportRejected(project: OpenProject, briefId: string, error: AulveError, now: string): Promise<void> {
  const report = {
    error: error.toJSON(),
    at: now,
    note: `Aulve did not take ${interpretationRelativePath(briefId)}. The last revision it took is still current; write the file again (or use aulve_write_interpretation) to replace it.`,
  };
  await writeFile(interpretationErrorPath(project.dir, briefId), toJsonText(report));
}

interface Synced extends InterpretationState {
  /** The file was taken in or restored (the window should reload; the brief may have moved). */
  changed: boolean;
}

/**
 * Bring the file and Aulve's copy into agreement (see the header). Call inside
 * the project lock.
 */
async function syncLocked(project: OpenProject, briefId: string, options: InterpretationStoreOptions): Promise<Synced> {
  const file = interpretationPath(project.dir, briefId);
  const cache = cachePath(project.dir, briefId);
  const [text, cachedText] = await Promise.all([readFileOrNull(file), readFileOrNull(cache)]);
  // Tell the observer (the activity history) what a direct write did; it never stops the sync.
  const notify = (what: InterpretationObservation, code?: string) => {
    try {
      options.observe?.(briefId, what, `${what}:${briefId}:${createHash('sha1').update(text ?? cachedText ?? '').digest('hex')}`, code);
    } catch {
      // the observer's problem
    }
  };
  if (text === null) {
    // Removed: there is no interpretation any more.
    if (cachedText !== null) {
      await rm(cache, { force: true });
      notify('removed');
    }
    await rm(interpretationErrorPath(project.dir, briefId), { force: true });
    return { interpretation: null, changed: cachedText !== null };
  }
  let previous: Interpretation | null = null;
  if (cachedText !== null) {
    try {
      previous = parseInterpretation(cachedText, cache, briefId);
    } catch {
      previous = null; // a damaged copy is as good as none
    }
  }
  if (previous && text === cachedText) return { interpretation: previous, changed: false };

  const now = (options.now ?? nowIso)();
  try {
    const written = parseInterpretation(text, file, briefId);
    const brief = await getBrief(project, briefId);
    const content = agentContent({ ...written, elements: await resolveElements(project, brief, written.elements, options.timeline, options.markers) });
    if (!previous) {
      // No copy (first direct write, a fresh clone, or the cache was cleared). A file Aulve
      // wrote is taken as it is, feedback included; anything else is a first revision.
      if (written.written_at && sameJson(content.elements, written.elements)) {
        await writeFile(cache, text);
        await rm(interpretationErrorPath(project.dir, briefId), { force: true });
        return { interpretation: written, changed: false };
      }
      refuseDone(brief);
      const first = nextRevision(briefId, null, content, { now, via: 'file', agent: written.agent, revision: written.revision, history: written.history });
      await store(project, first);
      await writeBriefStatusLocked(project, briefId, 'interpreted', now);
      notify('revision');
      return { interpretation: first, changed: true };
    }
    if (sameJson(content, agentContent(previous))) {
      // Only fields Aulve owns changed (revision, history, feedback, ...): put them back.
      await store(project, previous);
      notify('restored');
      return { interpretation: previous, changed: true };
    }
    refuseDone(brief);
    const next = nextRevision(briefId, previous, content, { now, via: 'file', agent: written.agent ?? previous.agent });
    await store(project, next);
    await writeBriefStatusLocked(project, briefId, 'interpreted', now);
    notify('revision');
    return { interpretation: next, changed: true };
  } catch (e) {
    if (!isAulveError(e)) throw e;
    await reportRejected(project, briefId, e, now);
    notify('rejected', e.code);
    return { interpretation: previous, rejected: e.toJSON(), changed: false };
  }
}

/** The interpretation of a brief (after taking in any direct write), or `null` when there is none. */
export function readInterpretation(project: OpenProject, briefId: string, options: InterpretationStoreOptions): Promise<InterpretationState> {
  checkBriefId(briefId);
  return withProjectLock(project.dir, async () => {
    const { changed: _c, ...state } = await syncLocked(project, briefId, options);
    return state;
  });
}

/**
 * The interpretation of a brief, or `null`. When the agent's latest direct
 * write was not taken, throws that reason (an agent reading over MCP must fix
 * its file first).
 */
export async function getInterpretation(project: OpenProject, briefId: string, options: InterpretationStoreOptions): Promise<Interpretation | null> {
  const state = await readInterpretation(project, briefId, options);
  if (state.rejected) {
    const { code, message, hint } = state.rejected;
    throw new AulveError(code, `${message} (your last direct write to ${interpretationRelativePath(briefId)} was not taken${state.interpretation ? `; revision ${state.interpretation.revision} is still current` : ''})`, hint);
  }
  return state.interpretation;
}

/**
 * Take in direct writes for one brief, or for every interpretation file when
 * `briefId` is null (the watcher could not say which, or a project was opened).
 * Returns the briefs whose interpretation changed.
 */
export function syncInterpretations(project: OpenProject, briefId: string | null, options: InterpretationStoreOptions): Promise<string[]> {
  return withProjectLock(project.dir, async () => {
    let ids: string[];
    if (briefId !== null) ids = briefNumber(briefId) === null ? [] : [briefId];
    else {
      const names = new Set<string>();
      for (const dir of [join(project.dir, INTERPRETATIONS_DIR), join(project.dir, CACHE_DIR)]) {
        try {
          for (const n of await readdir(dir)) if (n.endsWith('.interp.json')) names.add(n.slice(0, -'.interp.json'.length));
        } catch {
          // folder not there yet
        }
      }
      ids = [...names].filter((id) => briefNumber(id) !== null);
    }
    const changed: string[] = [];
    for (const id of ids) if ((await syncLocked(project, id, options)).changed) changed.push(id);
    return changed;
  });
}

/** Write a new revision of the agent's interpretation over MCP; the brief becomes `interpreted`. */
export function writeInterpretation(project: OpenProject, briefId: string, input: unknown, options: InterpretationStoreOptions & { agent?: string }): Promise<InterpretationWrite> {
  checkBriefId(briefId);
  return withProjectLock(project.dir, async () => {
    const brief = await getBrief(project, briefId);
    refuseDone(brief);
    const parsed = NewInterpretationSchema.safeParse(withElementKinds(input));
    if (!parsed.success) throw invalid('E_BAD_INTERPRETATION', parsed.error);
    const n = parsed.data;
    const elements = await resolveElements(project, brief, n.elements, options.timeline);
    // A direct write that was not taken is replaced (a copy is kept); one that was is the previous revision.
    const { interpretation: current, rejected } = await syncLocked(project, briefId, options);
    if (rejected) {
      const text = await readFileOrNull(interpretationPath(project.dir, briefId));
      if (text !== null) await writeFile(join(project.dir, CACHE_DIR, `${briefId}.rejected.txt`), text);
    }
    const now = (options.now ?? nowIso)();
    const interpretation = nextRevision(briefId, current, agentContent({ ...n, elements }), { now, via: 'mcp', agent: options.agent });
    await store(project, interpretation);
    return { interpretation, brief: await writeBriefStatusLocked(project, briefId, 'interpreted', now) };
  });
}

/**
 * Record the person's response to the current revision. Confirming makes the
 * brief `confirmed`; asking for changes or rejecting hands it back (`sent`).
 */
export function writeFeedback(project: OpenProject, briefId: string, input: unknown, options: InterpretationStoreOptions): Promise<InterpretationWrite> {
  checkBriefId(briefId);
  return withProjectLock(project.dir, async () => {
    const brief = await getBrief(project, briefId);
    refuseDone(brief);
    const parsed = NewFeedbackSchema.safeParse(input);
    if (!parsed.success) throw invalid('E_BAD_FEEDBACK', parsed.error);
    const f = parsed.data;
    const { interpretation: current, rejected } = await syncLocked(project, briefId, options);
    if (!current) throw new AulveError('E_NO_INTERPRETATION', `The agent has not written an interpretation of ${briefId} yet`);
    if (rejected) {
      throw new AulveError('E_INTERPRETATION_REJECTED', `The agent's latest write to ${interpretationRelativePath(briefId)} was not taken: ${rejected.message}`, 'Wait until the agent writes a revision Aulve can take.');
    }
    if (f.revision !== current.revision) {
      throw new AulveError('E_STALE_INTERPRETATION', `Revision ${f.revision} was answered, but the agent has written revision ${current.revision} since`, 'Review the new revision first.');
    }
    for (const a of f.answers) {
      if (a.question >= current.questions.length) throw new AulveError('E_BAD_FEEDBACK', `There is no question ${a.question}; revision ${current.revision} asks ${current.questions.length}`);
    }
    const now = (options.now ?? nowIso)();
    const interpretation = InterpretationSchema.parse({
      ...current,
      feedback: { revision: f.revision, decision: f.decision, answers: [...f.answers].sort((x, y) => x.question - y.question), edits: [], note: f.note, at: now },
    });
    await store(project, interpretation);
    return { interpretation, brief: await writeBriefStatusLocked(project, briefId, f.decision === 'confirmed' ? 'confirmed' : 'sent', now) };
  });
}
