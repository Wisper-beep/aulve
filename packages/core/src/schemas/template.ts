import { z } from 'zod';
import { isEasing } from '../motion.js';
import { IdSchema } from './project.js';
import type { TimelineFile } from './media.js';

/**
 * Templates and pieces (docs/01-DESIGN.md section 9.2). A piece is a template folder inside the
 * project, `templates/<piece-id>/`: `template.json` describes the template (its parameters and
 * default format), `params.json` holds this piece's format and values, and the web page draws
 * frames through the template runtime. People change values in the window, agents through
 * aulve_set_params or by editing params.json: the same data.
 */
export const TEMPLATE_SCHEMA_ID = 'aulve.template/1';
export const PARAMS_SCHEMA_ID = 'aulve.params/1';
export const TEMPLATES_DIR = 'templates';
export const TEMPLATE_FILE = 'template.json';
export const PARAMS_FILE = 'params.json';
/** Path prefix the template protocol keeps for Aulve itself: the runtime and project media. */
export const TEMPLATE_RESERVED_PREFIX = '__aulve';

/**
 * A piece's id is its folder name under templates/, and the host name of its pages
 * (aulve-template://<id>/), so it is lower case: letters, digits and "-", starting with a letter.
 */
export const PieceIdSchema = z
  .string()
  .max(63)
  .regex(/^[a-z][a-z0-9-]*$/, 'piece ids are lower case: letters, digits and "-", starting with a letter');

/** Text in one language, or per language (`en`, `zh-CN`, ...). */
export const LocalizedTextSchema = z.union([z.string().min(1), z.record(z.string(), z.string())]);
export type LocalizedText = z.infer<typeof LocalizedTextSchema>;

/** The text for a language: that language, else its base (`zh` for `zh-CN`), else English, else any. */
export function localize(text: LocalizedText | undefined, language: string): string {
  if (text === undefined) return '';
  if (typeof text === 'string') return text;
  const base = language.split('-')[0]!;
  return text[language] ?? Object.entries(text).find(([k]) => k.split('-')[0] === base)?.[1] ?? text.en ?? Object.values(text)[0] ?? '';
}

const FPS_RE = /^([1-9]\d{0,5})(?:\/([1-9]\d{0,5}))?$/;

/** A frame rate as text, `"30"` or `"30000/1001"`, as an exact reduced fraction [num, den]. */
export function parseFps(text: string): [number, number] {
  const m = FPS_RE.exec(text.trim());
  if (!m) throw new RangeError(`frame rate "${text}": write a whole number ("30") or a fraction ("30000/1001")`);
  let n = Number(m[1]);
  let d = Number(m[2] ?? 1);
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const g = gcd(n, d);
  n /= g;
  d /= g;
  if (n / d > 240 || n / d < 1) throw new RangeError(`frame rate ${text} is outside 1-240 fps`);
  return [n, d];
}

export const FpsTextSchema = z.string().refine(
  (s) => {
    try {
      parseFps(s);
      return true;
    } catch {
      return false;
    }
  },
  { message: 'a frame rate from 1 to 240: a whole number ("30") or a fraction ("30000/1001")' },
);

/** H.264 with 4:2:0 chroma needs even sizes. */
const Dimension = z.number().int().min(16).max(8192).refine((v) => v % 2 === 0, { message: 'must be even' });

export const PieceFormatSchema = z.object({
  width: Dimension,
  height: Dimension,
  fps: FpsTextSchema,
  /** Length in frames. */
  durationInFrames: z.number().int().min(1).max(1_000_000),
});
export type PieceFormat = z.infer<typeof PieceFormatSchema>;

const ParamKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'keys start with a letter and use letters, digits or "_"');

const ParamCommon = {
  key: ParamKey,
  label: LocalizedTextSchema.optional(),
  description: LocalizedTextSchema.optional(),
  /** Panel section the parameter is shown in. */
  group: z.string().optional(),
};

const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export const ParamDefSchema = z.discriminatedUnion('type', [
  z.looseObject({
    ...ParamCommon,
    type: z.literal('number'),
    default: z.number(),
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().positive().optional(),
    unit: z.string().optional(),
  }),
  z.looseObject({
    ...ParamCommon,
    type: z.literal('integer'),
    default: z.number().int(),
    min: z.number().int().optional(),
    max: z.number().int().optional(),
    unit: z.string().optional(),
  }),
  z.looseObject({ ...ParamCommon, type: z.literal('boolean'), default: z.boolean() }),
  z.looseObject({
    ...ParamCommon,
    type: z.literal('text'),
    default: z.string(),
    multiline: z.boolean().optional(),
    maxLength: z.number().int().positive().optional(),
  }),
  z.looseObject({ ...ParamCommon, type: z.literal('color'), default: z.string().regex(COLOR_RE, 'a color like #7c5cff') }),
  z.looseObject({
    ...ParamCommon,
    type: z.literal('choice'),
    default: z.string(),
    options: z.array(z.looseObject({ value: z.string(), label: LocalizedTextSchema.optional() })).min(1),
  }),
  z.looseObject({
    ...ParamCommon,
    type: z.literal('media'),
    /** A media id of the project, or null for none. */
    default: IdSchema.nullable().default(null),
    accept: z.array(z.enum(['image', 'video', 'audio'])).optional(),
  }),
  z.looseObject({ ...ParamCommon, type: z.literal('easing'), default: z.string().refine(isEasing, { message: 'an easing such as ease-out or cubic-bezier(0.2, 0.8, 0.2, 1)' }) }),
]);
export type ParamDef = z.infer<typeof ParamDefSchema>;
export type ParamType = ParamDef['type'];
export type ParamValue = number | boolean | string | null;

/** A path inside the template folder: relative, no "..", no backslashes. */
const RelativePath = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((s) => s === '..' || s === '' || s === '.'), {
    message: 'a relative path inside the template folder, with "/" separators',
  });

export const TemplateManifestSchema = z
  .looseObject({
    schema: z.literal(TEMPLATE_SCHEMA_ID),
    /** Id of the template this piece was made from (its own folder name for a self-written one). */
    template: PieceIdSchema,
    name: LocalizedTextSchema,
    description: LocalizedTextSchema.optional(),
    version: z.string().optional(),
    entry: RelativePath.default('index.html'),
    format: PieceFormatSchema,
    params: z.array(ParamDefSchema).default([]),
  })
  .superRefine((m, ctx) => {
    const seen = new Set<string>();
    m.params.forEach((p, i) => {
      if (seen.has(p.key)) ctx.addIssue({ code: 'custom', path: ['params', i, 'key'], message: `duplicate key "${p.key}"` });
      seen.add(p.key);
      const problem = checkParamValue(p, p.default);
      if (problem) ctx.addIssue({ code: 'custom', path: ['params', i, 'default'], message: problem });
      if ((p.type === 'number' || p.type === 'integer') && p.min !== undefined && p.max !== undefined && p.min > p.max) {
        ctx.addIssue({ code: 'custom', path: ['params', i], message: 'min is greater than max' });
      }
    });
  });
export type TemplateManifest = z.infer<typeof TemplateManifestSchema>;

/**
 * One sound of a piece (docs/01-DESIGN.md section 9.4): a project media file (audio, or a video with
 * sound) placed on the piece's timeline. Times in the media are seconds; where it starts in the
 * piece is a frame, like everything else on the piece's timeline.
 */
export const AudioTrackSchema = z
  .object({
    media: IdSchema,
    /** The piece frame where it starts. */
    at: z.number().int().min(0).default(0),
    /** Seconds into the media where it starts playing. */
    from: z.number().min(0).default(0),
    /** Seconds into the media where it stops (its end if left out). */
    to: z.number().positive().optional(),
    gainDb: z.number().min(-60).max(24).default(0),
    /** Seconds. A fade-out ends where the sound ends: at `to`, the media's end or the piece's end. */
    fadeIn: z.number().min(0).max(60).default(0),
    fadeOut: z.number().min(0).max(60).default(0),
    muted: z.boolean().default(false),
  })
  .refine((t) => t.to === undefined || t.to > t.from, { message: '"to" must be after "from"', path: ['to'] });
export type AudioTrack = z.infer<typeof AudioTrackSchema>;
export type AudioTrackInput = z.input<typeof AudioTrackSchema>;

export const MAX_AUDIO_TRACKS = 16;
export const DEFAULT_LOUDNESS_TARGET = -14;

export const PieceAudioSchema = z.object({
  tracks: z.array(AudioTrackSchema).max(MAX_AUDIO_TRACKS).default([]),
  /** Bring the mix to `target` LUFS (integrated), peaks held under -1 dBTP; off: the volumes as set. */
  loudness: z
    .object({
      normalize: z.boolean().default(true),
      target: z.number().min(-36).max(-6).default(DEFAULT_LOUDNESS_TARGET),
    })
    .prefault({}),
});
export type PieceAudio = z.infer<typeof PieceAudioSchema>;
export type PieceAudioInput = z.input<typeof PieceAudioSchema>;

/** No sound, loudness as by default. */
export function emptyAudio(): PieceAudio {
  return { tracks: [], loudness: { normalize: true, target: DEFAULT_LOUDNESS_TARGET } };
}

export const ParamsFileSchema = z.looseObject({
  schema: z.literal(PARAMS_SCHEMA_ID),
  format: PieceFormatSchema.partial().optional(),
  values: z.record(z.string(), z.unknown()).default({}),
  /** Checked on its own by resolvePiece: a bad sound is reported, not a reason to reject the file. */
  audio: z.unknown().optional(),
});
export type ParamsFile = z.infer<typeof ParamsFileSchema>;

/** Why `value` does not fit `def`, or null when it does. */
export function checkParamValue(def: ParamDef, value: unknown): string | null {
  switch (def.type) {
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'must be a number';
      if (def.type === 'integer' && !Number.isInteger(value)) return 'must be a whole number';
      if (def.min !== undefined && value < def.min) return `must be at least ${def.min}`;
      if (def.max !== undefined && value > def.max) return `must be at most ${def.max}`;
      return null;
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : 'must be true or false';
    case 'text':
      if (typeof value !== 'string') return 'must be text';
      return def.maxLength !== undefined && value.length > def.maxLength ? `must be at most ${def.maxLength} characters` : null;
    case 'color':
      return typeof value === 'string' && COLOR_RE.test(value) ? null : 'must be a color like #7c5cff';
    case 'choice':
      return typeof value === 'string' && def.options.some((o) => o.value === value)
        ? null
        : `must be one of ${def.options.map((o) => JSON.stringify(o.value)).join(', ')}`;
    case 'media':
      return value === null || (typeof value === 'string' && IdSchema.safeParse(value).success) ? null : 'must be a media id (like "m2") or null';
    case 'easing':
      return typeof value === 'string' && isEasing(value) ? null : 'must be an easing such as ease-out or cubic-bezier(0.2, 0.8, 0.2, 1)';
  }
}

export interface ResolvedPiece {
  format: PieceFormat;
  /** Every parameter of the template: the piece's value, or the default where it has none or a bad one. */
  values: Record<string, ParamValue>;
  /** The piece's sounds and loudness (none if params.json has no or a bad "audio"). */
  audio: PieceAudio;
  /** What was wrong in params.json (bad or unknown values); the template still runs with defaults. */
  issues: string[];
}

/** The values a piece runs with: params.json over the template's defaults, checked. */
export function resolvePiece(manifest: TemplateManifest, params: ParamsFile | null): ResolvedPiece {
  const issues: string[] = [];
  const format = { ...manifest.format };
  for (const [k, v] of Object.entries(params?.format ?? {})) {
    if (v !== undefined) (format as Record<string, unknown>)[k] = v;
  }
  const values: Record<string, ParamValue> = {};
  const given = params?.values ?? {};
  for (const def of manifest.params) {
    if (!(def.key in given)) {
      values[def.key] = def.default as ParamValue;
      continue;
    }
    const problem = checkParamValue(def, given[def.key]);
    if (problem) {
      issues.push(`${def.key}: ${problem}; using the default`);
      values[def.key] = def.default as ParamValue;
    } else {
      values[def.key] = given[def.key] as ParamValue;
    }
  }
  for (const key of Object.keys(given)) {
    if (!manifest.params.some((p) => p.key === key)) issues.push(`${key}: the template has no such parameter`);
  }
  let audio = emptyAudio();
  if (params?.audio !== undefined) {
    const parsed = PieceAudioSchema.safeParse(params.audio);
    if (parsed.success) audio = parsed.data;
    else issues.push(`audio: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'audio'} ${i.message}`).join('; ')}; using no sound`);
  }
  return { format, values, audio, issues };
}

/** A piece's frames as a timeline: constant rate, frame i at i / fps (section 6.1). */
export function pieceTimelineFile(pieceId: string, format: PieceFormat): TimelineFile {
  const fps = parseFps(format.fps);
  return {
    schema: 'aulve.timeline/1',
    fingerprint: `piece:${pieceId}`,
    analysisVersion: 0,
    timeline: { kind: 'cfr', fps, frameCount: format.durationInFrames },
    origin: { pts: 0, timebase: [1, 1] },
    stream: 0,
    frameCount: format.durationInFrames,
    vfr: false,
    nominalFps: fps,
  };
}
