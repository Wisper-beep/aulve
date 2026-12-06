import { z } from 'zod';

/** Exact rational as [numerator, denominator]. */
export const RationalSchema = z.tuple([z.number().int(), z.number().int().positive()]);

export const TimelineSpecSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('cfr'),
    fps: z.tuple([z.number().int().positive(), z.number().int().positive()]),
    frameCount: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal('pts'),
    timebase: z.tuple([z.number().int().positive(), z.number().int().positive()]),
    pts: z.array(z.number().int()).min(1),
    end: z.number().int().optional(),
  }),
]);

/** `analysis/<media-id>/<fingerprint>/timeline.json`, written by the engine (aulve_engine.media). */
export const TimelineFileSchema = z.looseObject({
  schema: z.literal('aulve.timeline/1'),
  fingerprint: z.string(),
  analysisVersion: z.number().int(),
  timeline: TimelineSpecSchema,
  /** pts of the first frame: media time 0. */
  origin: z.object({ pts: z.number().int(), timebase: RationalSchema }),
  stream: z.number().int(),
  frameCount: z.number().int().positive(),
  vfr: z.boolean(),
  nominalFps: RationalSchema.nullable(),
});

const StreamSchema = z.looseObject({
  index: z.number().int(),
  type: z.string(),
  codec: z.string().nullable(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  sample_rate: z.number().int().optional(),
  channels: z.number().int().optional(),
});

/** `analysis/<media-id>/<fingerprint>/probe.json`. */
export const ProbeFileSchema = z.looseObject({
  schema: z.literal('aulve.probe/1'),
  fingerprint: z.string(),
  analysisVersion: z.number().int(),
  format: z.string(),
  duration: RationalSchema.nullable(),
  size: z.number().int(),
  streams: z.array(StreamSchema),
  video: z.number().int().nullable(),
  audio: z.number().int().nullable(),
});

/** `analysis/<media-id>/<fingerprint>/peaks.json`; samples are in peaks.bin as int8 [min, max] pairs. */
export const PeaksFileSchema = z.looseObject({
  schema: z.literal('aulve.peaks/1'),
  fingerprint: z.string(),
  analysisVersion: z.number().int(),
  format: z.literal('int8-minmax'),
  sampleRate: z.number().int().positive(),
  samplesPerPeak: z.number().int().positive(),
  count: z.number().int().nonnegative(),
  /** Container time of the first audio sample, in seconds. */
  start: RationalSchema,
  file: z.string(),
});

export type PeaksFile = z.infer<typeof PeaksFileSchema>;
export type TimelineFile = z.infer<typeof TimelineFileSchema>;
export type ProbeFile = z.infer<typeof ProbeFileSchema>;
