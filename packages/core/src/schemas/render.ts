/**
 * Renders of a piece (docs/01-DESIGN.md section 9.1): the options a render takes and the record
 * written next to each finished video (`renders/<file>.render.json`), so a person or an agent can
 * tell how the file was made.
 */
import { z } from 'zod';

export const RENDERS_DIR = 'renders';
/** Finished segments of unfinished renders, kept so an interrupted render can go on. */
export const RENDER_PARTS_DIR = '.parts';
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
}
