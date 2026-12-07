import { z } from 'zod';
import { GeometrySchema } from './annotation.js';
import { BriefIdSchema } from './brief.js';
import { IdSchema } from './project.js';

/**
 * Interpretations (docs/01-DESIGN.md section 6.4):
 * `interpretations/b-0001.interp.json`, one per brief. The agent writes what it
 * understood before acting; the person confirms, answers its questions or asks
 * for changes, and that feedback is written back into the same file.
 */
export const INTERP_SCHEMA_ID = 'aulve.interp/1';
export const INTERPRETATIONS_DIR = 'interpretations';

/**
 * A small fixed set so the interface can draw every element. `range` is a
 * plain time span; the others carry the parameters of one kind of change.
 */
export const INTERP_ELEMENT_KINDS = ['range', 'marker', 'camera_path', 'easing', 'region', 'text', 'color', 'beat_align'] as const;
export type InterpElementKind = (typeof INTERP_ELEMENT_KINDS)[number];

export const INTERP_SOURCES = ['mcp', 'file'] as const;
export type InterpSource = (typeof INTERP_SOURCES)[number];

/** confirmed: go ahead. revise: adjust as the note says and write a new revision. rejected: start over. */
export const FEEDBACK_DECISIONS = ['confirmed', 'revise', 'rejected'] as const;
export type FeedbackDecision = (typeof FEEDBACK_DECISIONS)[number];

const isoTime = z.iso.datetime({ offset: true });
const lines = z.array(z.string().trim().min(1).max(2000)).max(50);
const frames = z.tuple([z.number().int().min(0), z.number().int().min(0)]);
const seconds = z.tuple([z.number().min(0), z.number().min(0)]);

export const InterpElementSchema = z.looseObject({
  kind: z.enum(INTERP_ELEMENT_KINDS),
  /** Media the element is on; defaults to the brief's first source. */
  media: IdSchema.optional(),
  /** Frame address or range on that media (canonicalized by Aulve). */
  at: z.string().min(1).optional(),
  /** First and last frame, inclusive (filled in by Aulve). */
  frames: frames.optional(),
  /** Start and end in seconds; the end is exclusive (filled in by Aulve). */
  time: seconds.optional(),
  label: z.string().max(500).optional(),
  /** Parameters at the start and end, e.g. {scale: 1} -> {scale: 1.2}. */
  from: z.looseObject({}).optional(),
  to: z.looseObject({}).optional(),
  /** CSS-style easing such as cubic-bezier(0.22,1,0.36,1) or ease-out. */
  easing: z.string().max(200).optional(),
  geometry: GeometrySchema.optional(),
  /** CSS color. */
  color: z.string().max(64).optional(),
  text: z.string().max(4000).optional(),
  /** Beat or grid this element snaps to, e.g. "@beat8". */
  beat: z.string().max(100).optional(),
});
export type InterpElement = z.infer<typeof InterpElementSchema>;

export const FeedbackAnswerSchema = z.looseObject({
  /** Index into `questions`. */
  question: z.number().int().min(0),
  text: z.string().trim().min(1).max(4000),
});

/** A change the person made to an element (dragging lands in M4; the shape is fixed now). */
export const FeedbackEditSchema = z.looseObject({
  element: z.number().int().min(0),
  field: z.string().min(1).max(200),
  from: z.unknown().optional(),
  to: z.unknown().optional(),
});

export const FeedbackSchema = z.looseObject({
  /** The revision this feedback answers. */
  revision: z.number().int().min(1),
  decision: z.enum(FEEDBACK_DECISIONS),
  answers: z.array(FeedbackAnswerSchema).max(50).default([]),
  edits: z.array(FeedbackEditSchema).max(200).default([]),
  note: z.string().max(4000).default(''),
  at: isoTime,
});
export type Feedback = z.infer<typeof FeedbackSchema>;

/** An earlier revision, kept so the person and the agent can see how it evolved. */
export const InterpHistoryEntrySchema = z.looseObject({
  revision: z.number().int().min(1),
  summary: z.string(),
  written_at: isoTime.optional(),
  feedback: FeedbackSchema.optional(),
});

export const InterpretationSchema = z.looseObject({
  schema: z.literal(INTERP_SCHEMA_ID),
  brief: BriefIdSchema,
  /** 1 for the first interpretation of a brief, then +1 each time the agent rewrites it. */
  revision: z.number().int().min(1).default(1),
  /** Who wrote it, e.g. the MCP client name. */
  agent: z.string().max(200).optional(),
  /** How this revision arrived: over MCP, or as a file the agent wrote directly. */
  via: z.enum(INTERP_SOURCES).optional(),
  summary: z.string().trim().min(1).max(4000),
  elements: z.array(InterpElementSchema).max(200).default([]),
  assumptions: lines.default([]),
  questions: lines.default([]),
  plan: lines.default([]),
  written_at: isoTime.optional(),
  /** Written by the interface; agents only read it. */
  feedback: FeedbackSchema.optional(),
  history: z.array(InterpHistoryEntrySchema).max(100).default([]),
});
export type Interpretation = z.infer<typeof InterpretationSchema>;

const newElement = InterpElementSchema.omit({ frames: true, time: true });

/** What an agent supplies; the store adds revision, times and resolved frames. */
export const NewInterpretationSchema = z.strictObject({
  summary: z.string().trim().min(1).max(4000),
  elements: z.array(newElement).max(200).default([]),
  assumptions: lines.default([]),
  questions: lines.default([]),
  plan: lines.default([]),
});
export type NewInterpretation = z.input<typeof NewInterpretationSchema>;

/** What the interface supplies when the person responds. */
export const NewFeedbackSchema = z
  .strictObject({
    revision: z.number().int().min(1),
    decision: z.enum(FEEDBACK_DECISIONS),
    answers: z.array(z.strictObject({ question: z.number().int().min(0), text: z.string().trim().min(1).max(4000) })).max(50).default([]),
    note: z.string().trim().max(4000).default(''),
  })
  .superRefine((f, ctx) => {
    if (f.decision !== 'confirmed' && f.note === '' && f.answers.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'asking for changes needs a note or an answer', path: ['note'] });
    }
    const seen = new Set<number>();
    for (const a of f.answers) {
      if (seen.has(a.question)) ctx.addIssue({ code: 'custom', message: `question ${a.question} is answered twice`, path: ['answers'] });
      seen.add(a.question);
    }
  });
export type NewFeedback = z.input<typeof NewFeedbackSchema>;

export function interpretationFileName(briefId: string): string {
  return `${briefId}.interp.json`;
}

/**
 * Fill in `kind` for elements that leave it out but give a time: a range
 * (`A..B`) is a `range`, a single address a `marker`. Applied to what an agent
 * writes, over MCP or to the file, before validation. Other values pass through.
 */
export function withElementKinds(doc: unknown): unknown {
  const list = doc && typeof doc === 'object' ? (doc as { elements?: unknown }).elements : undefined;
  if (!Array.isArray(list)) return doc;
  const elements = list.map((e: unknown) => {
    if (!e || typeof e !== 'object' || 'kind' in e) return e;
    const at = (e as { at?: unknown }).at;
    return typeof at === 'string' && at.trim() ? { kind: at.includes('..') ? 'range' : 'marker', ...e } : e;
  });
  return { ...(doc as object), elements };
}

/** Written next to an interpretation file an agent wrote directly when Aulve could not take it. */
export function interpretationErrorFileName(briefId: string): string {
  return `${briefId}.interp.error.json`;
}

export function interpretationJsonSchema(): unknown {
  return z.toJSONSchema(InterpretationSchema, { io: 'input' });
}
