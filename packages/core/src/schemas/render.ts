/**
 * Renders of a piece (docs/01-DESIGN.md section 9.1): the options a render takes and the record
 * written next to each finished video (`renders/<file>.render.json`), so a person or an agent can
 * tell how the file was made.
 */
import { z } from 'zod';
import type { AulveErrorInfo } from '../errors.js';
import type { AudioTrack } from './template.js';

export const RENDERS_DIR = 'renders';
/** Finished segments of unfinished renders, kept so an interrupted render can go on. */
export const RENDER_PARTS_DIR = '.parts';
/** Analyses of finished renders (the sync report): renders/.checks/<file name>/. */
export const RENDER_CHECKS_DIR = '.checks';
/** renders/.previews/<piece>/: the stills and sheet of the latest aulve_render_preview. */
export const RENDER_PREVIEWS_DIR = '.previews';
export const RENDER_SCHEMA_ID = 'aulve.render/1';
export const RENDER_RECORD_SUFFIX = '.render.json';

export const RENDER_CODECS = ['h264', 'vp9', 'av1', 'prores'] as const;
export const RENDER_QUALITIES = ['draft', 'standard', 'high'] as const;
export type RenderCodec = (typeof RENDER_CODECS)[number];
export type RenderQuality = (typeof RENDER_QUALITIES)[number];

/** File extension of each codec's container. */
export const RENDER_EXTENSIONS: Readonly<Record<RenderCodec, string>> = { h264: '.mp4', vp9: '.webm', av1: '.mp4', prores: '.mov' };
/** The codecs that keep a transparent background (ProRes 4444, VP9 with alpha). */
export const ALPHA_CODECS: readonly RenderCodec[] = ['prores', 'vp9'];

export const RenderOptionsSchema = z
  .object({
    codec: z.enum(RENDER_CODECS).default('h264'),
    quality: z.enum(RENDER_QUALITIES).default('standard'),
    /** Keep the background transparent: prores or vp9 only. */
    alpha: z.boolean().default(false),
    /** Frames to render, both ends included; the whole piece when left out. */
    range: z
      .object({ start: z.number().int().min(0), end: z.number().int().min(0) })
      .refine((r) => r.end >= r.start, { message: 'end must not be before start' })
      .optional(),
  })
  .superRefine((o, ctx) => {
    if (o.alpha && !ALPHA_CODECS.includes(o.codec)) {
      ctx.addIssue({ code: 'custom', path: ['alpha'], message: `${o.codec} cannot keep a transparent background; use prores or vp9` });
    }
  });
export type RenderOptions = z.output<typeof RenderOptionsSchema>;
export type RenderOptionsInput = z.input<typeof RenderOptionsSchema>;

/** renders/<file>.render.json */
export interface RenderRecord {
  schema: typeof RENDER_SCHEMA_ID;
  /** The video, relative to the project folder. */
  file: string;
  piece: string;
  /** The brief an agent rendered it for (aulve_render). */
  brief?: string;
  template?: string;
  templateVersion?: string;
  format: { width: number; height: number; fps: string; durationInFrames: number };
  /** Every parameter value the piece was drawn with, defaults included. */
  values: Record<string, unknown>;
  options: RenderOptions;
  /** Frames in the file, both ends included (the piece's own frame numbers). */
  range: { start: number; end: number };
  frames: number;
  seconds: number;
  bytes: number;
  createdAt: string;
  /** Drawing and encoding time. */
  renderMs: number;
  /** Segments taken from an interrupted earlier render of the same inputs. */
  reusedSegments: number;
  /** Hash of the piece's files, values, format and options (the same inputs give the same key). */
  key: string;
  /** The sounds mixed in (section 9.4); left out when the piece has none. */
  audio?: RenderAudio;
  /** What the checks of the finished file found. */
  checks?: RenderChecks;
}

export interface LoudnessMeasure {
  /** Integrated loudness, LUFS (null: silent). */
  integrated: number | null;
  truePeakDb: number | null;
}

export interface RenderAudio {
  /** The piece's sounds, each with the media file it came from at the time. */
  tracks: Array<AudioTrack & { file: string }>;
  loudness: { normalize: boolean; target: number };
  /** Where each sound plays in the piece (seconds; null: not at all, and why). */
  sounds: Array<{ plays: [number, number] | null; why?: string; cutByPieceEnd?: boolean }>;
  /** Loudness before and after, when it was brought to the target (null: volumes as set). */
  normalized: { before: LoudnessMeasure; after: LoudnessMeasure; gainDb: number; limited: boolean; reached: boolean } | null;
}

/** A run of black frames (empty, for a transparent render), in the file's own frame numbers. */
export interface FrameRun {
  start: number;
  end: number;
  frames: number;
  /** At the start or the end of the file. */
  edge: boolean;
}

export const RENDER_WARNINGS = ['black-frames', 'empty-frames', 'loudness-missed', 'true-peak', 'sound-offset', 'sound-length', 'sync-offset', 'no-sound'] as const;
export type RenderWarningCode = (typeof RENDER_WARNINGS)[number];

export interface RenderWarning {
  code: RenderWarningCode;
  /** For people and agents, in English; the app shows its own words from `code` and `data`. */
  message: string;
  data?: Record<string, number | string | null>;
}

export interface RenderChecks {
  /** Runs of black frames (opaque renders) or of empty frames (transparent ones). */
  frameRuns: FrameRun[];
  /** The file's sound: loudness, where it starts against the picture, its length. Null: no sound. */
  sound: (LoudnessMeasure & { startOffsetMs: number | null; seconds: number; videoSeconds: number | null }) | null;
  /** The sync report of the file (its picture events against its sounds and beats), when it has sound. */
  sync?: { result: string; summary: Record<string, unknown> } | { error: AulveErrorInfo };
  warnings: RenderWarning[];
  /** Set when the checks could not run; the render itself is fine. */
  error?: AulveErrorInfo;
}

/** The loudest true peak a render's sound may have before it is reported (the mix aims at -1 dBTP; lossy codecs move peaks a little). */
export const TRUE_PEAK_LIMIT_DB = -0.7;

export interface RenderWarningInput {
  frameRuns: FrameRun[];
  /** Frames in the file. */
  frames: number;
  alpha: boolean;
  fps: [number, number];
  sound: RenderChecks['sound'];
  /** The piece has sounds to mix. */
  expectSound: boolean;
  normalized?: RenderAudio['normalized'];
  target?: number;
  syncSummary?: Record<string, unknown>;
}

/** What is worth telling about a finished render. Black runs at the very start or end and empty frames in a transparent render are usually meant, so only black runs inside the file (or a file that is all black or all empty) are reported. */
export function renderWarnings(input: RenderWarningInput): RenderWarning[] {
  const out: RenderWarning[] = [];
  const frameMs = (1000 * input.fps[1]) / input.fps[0];
  const what = input.alpha ? 'empty' : 'black';
  for (const run of input.frameRuns) {
    const whole = run.start === 0 && run.end === input.frames - 1;
    if (!whole && (input.alpha || run.edge)) continue;
    out.push({
      code: input.alpha ? 'empty-frames' : 'black-frames',
      message: whole ? `Every frame is ${what}` : `Frames ${run.start}-${run.end} (${run.frames}) are ${what}`,
      data: { start: run.start, end: run.end, frames: run.frames },
    });
  }
  const sound = input.sound;
  if (input.expectSound && !sound) out.push({ code: 'no-sound', message: 'The piece has sounds, but the file has none' });
  if (input.normalized && !input.normalized.reached && input.target !== undefined) {
    const got = input.normalized.after.integrated;
    out.push({
      code: 'loudness-missed',
      message: `Loudness ${got ?? 'silent'} LUFS, short of the target ${input.target} LUFS: the mix is mostly quiet with a few loud peaks, which the limiter will not crush`,
      data: { integrated: got, target: input.target },
    });
  }
  if (sound?.truePeakDb != null && sound.truePeakDb > TRUE_PEAK_LIMIT_DB) {
    out.push({ code: 'true-peak', message: `True peak ${sound.truePeakDb} dBTP, above -1 dBTP: platforms may lower or distort it`, data: { truePeakDb: sound.truePeakDb } });
  }
  if (sound?.startOffsetMs != null && Math.abs(sound.startOffsetMs) > frameMs / 2) {
    out.push({ code: 'sound-offset', message: `The sound starts ${sound.startOffsetMs} ms from the picture`, data: { ms: sound.startOffsetMs } });
  }
  if (sound && sound.videoSeconds != null && Math.abs(sound.seconds - sound.videoSeconds) * 1000 > frameMs * 1.5) {
    out.push({ code: 'sound-length', message: `The sound lasts ${sound.seconds} s, the picture ${sound.videoSeconds} s`, data: { seconds: sound.seconds, videoSeconds: sound.videoSeconds } });
  }
  const systematic = input.syncSummary?.systematicOffsetMs;
  if (typeof systematic === 'number') {
    out.push({ code: 'sync-offset', message: `Picture events and their sounds are ${systematic} ms apart throughout (positive: the sound is late)`, data: { ms: systematic } });
  }
  return out;
}

/** Progress messages of a render's last stages (the app shows its own words for them). */
export const RENDER_STAGES = { mix: 'mixing the sound', check: 'checking the result' } as const;
