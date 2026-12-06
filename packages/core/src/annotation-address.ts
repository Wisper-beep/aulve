import { AulveError } from './errors.js';
import { type MediaContext, formatResolved, resolveAddress } from './frame-address/address.js';
import type { Timeline, TimelineSpec } from './frame-address/timeline.js';

export interface AnnotationSpan {
  kind: 'point' | 'range';
  /** First frame (inclusive). */
  start: number;
  /** Last frame (inclusive); equals start for a point. */
  end: number;
  /** Canonical address without a media prefix, as stored in `at`. */
  canonical: string;
}

/**
 * Resolve an annotation's `at` in its own media. Accepts any frame address
 * (`8.33s`, `#250`, `m1@08s10f..09s20f`, a marker when markers are given), but
 * not another media's prefix and not a stepped range.
 */
export function resolveAnnotationAt(
  at: string,
  mediaId: string,
  timeline: Timeline | TimelineSpec,
  markers?: Readonly<Record<string, number>>,
): AnnotationSpan {
  const media: MediaContext = markers ? { timeline, markers } : { timeline };
  const r = resolveAddress(at, { media, mediaById: { [mediaId]: media } });
  if (r.mediaId !== undefined && r.mediaId !== mediaId) {
    throw new AulveError('E_WRONG_MEDIA', `"${at}" points into ${r.mediaId}, but the annotation belongs to ${mediaId}`, 'Drop the media prefix or use the annotation\'s own media.');
  }
  if (r.frames) {
    throw new AulveError('E_STEP_NOT_ALLOWED', `"${at}" has a step; annotations take one frame or a continuous range`, 'Remove the ":<step>" part.');
  }
  const { mediaId: _drop, ...rest } = r;
  return { kind: r.kind, start: r.start, end: r.end, canonical: formatResolved(rest) };
}
