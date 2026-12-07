/**
 * Interpretation files: `interpretations/b-0001.interp.json`, one per brief
 * (docs/01-DESIGN.md section 6.4). The agent writes a revision; the person's
 * feedback is written into the same file. Each write also moves the brief:
 * a new revision makes it `interpreted`; confirming makes it `confirmed`;
 * asking for changes hands it back to the agent (`sent`).
 *
 * Same rules as the other stores: serialized atomic writes, unreadable files
 * are never overwritten.
 */
import { join } from 'node:path';
import {
  AulveError,
  type Brief,
  INTERPRETATIONS_DIR,
  INTERP_SCHEMA_ID,
  type InterpElement,
  type Interpretation,
  InterpretationSchema,
  NewFeedbackSchema,
  NewInterpretationSchema,
  briefNumber,
  createTimeline,
  frameEndSeconds,
  frameSeconds,
  interpretationFileName,
  isAulveError,
  resolveAnnotationAt,
} from '@aulve/core';
import type { OpenProject } from '../../shared/api.js';
import type { TimelineLookup } from './annotation-store.js';
import { getBrief, writeBriefStatusLocked } from './brief-store.js';
import { toJsonText, writeTextAtomic } from './project-store.js';
import { describeIssues, invalid, parseJsonText, readFileOrNull, withProjectLock } from './store-utils.js';

export function interpretationPath(projectDir: string, briefId: string): string {
  return join(projectDir, INTERPRETATIONS_DIR, interpretationFileName(briefId));
}

/** Path relative to the project folder, with forward slashes. */
export function interpretationRelativePath(briefId: string): string {
  return `${INTERPRETATIONS_DIR}/${interpretationFileName(briefId)}`;
}

/** The interpretation of a brief, or `null` when the agent has not written one. */
export async function getInterpretation(project: OpenProject, briefId: string): Promise<Interpretation | null> {
  if (briefNumber(briefId) === null) throw new AulveError('E_UNKNOWN_BRIEF', `Unknown brief "${briefId}"`, 'Brief ids look like b-0001.');
  const file = interpretationPath(project.dir, briefId);
  const text = await readFileOrNull(file);
  if (text === null) return null;
  const parsed = InterpretationSchema.safeParse(parseJsonText(text, file, 'E_BAD_INTERPRETATION'));
  if (!parsed.success) throw new AulveError('E_BAD_INTERPRETATION', `${file}: ${describeIssues(parsed.error)}`, 'Fix or remove the file; Aulve will not overwrite it.');
  if (parsed.data.brief !== briefId) throw new AulveError('E_BAD_INTERPRETATION', `${file} belongs to ${parsed.data.brief}, not ${briefId}`, 'Fix or remove the file; Aulve will not overwrite it.');
  return parsed.data;
}

export interface InterpretationStoreOptions {
  timeline: TimelineLookup;
  now?: () => string;
}

export interface InterpretationWrite {
  interpretation: Interpretation;
  brief: Brief;
}

const nowIso = () => new Date().toISOString();
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

function refuseDone(brief: Brief): void {
  if (brief.status === 'done') throw new AulveError('E_BRIEF_DONE', `${brief.id} is marked done`, 'Ask the person to reopen it (set it back to sent) first.');
}

/** Canonical `at`, media, frames and seconds for each element that has a time. */
async function resolveElements(project: OpenProject, brief: Brief, elements: InterpElement[], timelineOf: TimelineLookup): Promise<InterpElement[]> {
  const out: InterpElement[] = [];
  for (const [i, el] of elements.entries()) {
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
      const span = resolveAnnotationAt(el.at, media, tl);
      out.push({ ...el, media, at: span.canonical, frames: [span.start, span.end], time: [round6(frameSeconds(tl, span.start)), round6(frameEndSeconds(tl, span.end))] });
    } catch (e) {
      if (isAulveError(e)) fail(`${e.message}`, e.hint);
      throw e;
    }
  }
  return out;
}

/** Write a new revision of the agent's interpretation; the brief becomes `interpreted`. */
export function writeInterpretation(project: OpenProject, briefId: string, input: unknown, options: InterpretationStoreOptions & { agent?: string }): Promise<InterpretationWrite> {
  return withProjectLock(project.dir, async () => {
    const brief = await getBrief(project, briefId);
    refuseDone(brief);
    const parsed = NewInterpretationSchema.safeParse(input);
    if (!parsed.success) throw invalid('E_BAD_INTERPRETATION', parsed.error);
    const n = parsed.data;
    const elements = await resolveElements(project, brief, n.elements, options.timeline);
    const current = await getInterpretation(project, briefId);
    const now = (options.now ?? nowIso)();
    const history = current
      ? [...current.history, { revision: current.revision, summary: current.summary, ...(current.written_at && { written_at: current.written_at }), ...(current.feedback && { feedback: current.feedback }) }].slice(-100)
      : [];
    const interpretation = InterpretationSchema.parse({
      schema: INTERP_SCHEMA_ID,
      brief: briefId,
      revision: (current?.revision ?? 0) + 1,
      ...(options.agent && { agent: options.agent.slice(0, 200) }),
      ...n,
      elements,
      written_at: now,
      history,
    });
    await writeTextAtomic(interpretationPath(project.dir, briefId), toJsonText(interpretation));
    return { interpretation, brief: await writeBriefStatusLocked(project, briefId, 'interpreted', now) };
  });
}

/**
 * Record the person's response to the current revision. Confirming makes the
 * brief `confirmed`; asking for changes or rejecting hands it back (`sent`).
 */
export function writeFeedback(project: OpenProject, briefId: string, input: unknown, options: { now?: () => string } = {}): Promise<InterpretationWrite> {
  return withProjectLock(project.dir, async () => {
    const brief = await getBrief(project, briefId);
    refuseDone(brief);
    const parsed = NewFeedbackSchema.safeParse(input);
    if (!parsed.success) throw invalid('E_BAD_FEEDBACK', parsed.error);
    const f = parsed.data;
    const current = await getInterpretation(project, briefId);
    if (!current) throw new AulveError('E_NO_INTERPRETATION', `The agent has not written an interpretation of ${briefId} yet`);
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
    await writeTextAtomic(interpretationPath(project.dir, briefId), toJsonText(interpretation));
    return { interpretation, brief: await writeBriefStatusLocked(project, briefId, f.decision === 'confirmed' ? 'confirmed' : 'sent', now) };
  });
}
