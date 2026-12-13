import { type Annotation, type AnnotationKind, type AnnotationMark, type LinkRel, type Timeline, annotationNumber, formatFrame, isAulveError, resolveAnnotationAt } from '@aulve/core';
import type { MessageKey } from './i18n';

/** Drawing tools of the preview; `select` selects, moves and resizes. */
export type Tool = 'select' | 'region' | 'point' | 'path' | 'stroke';
export type DrawKind = Exclude<Tool, 'select'>;

export const TOOL_KEYS: Record<string, Tool> = { v: 'select', r: 'region', p: 'point', a: 'path', d: 'stroke' };

export interface ResolvedAnnotation {
  a: Annotation;
  /** Frame range; -1 when `at` cannot be resolved (`error` says why). */
  start: number;
  end: number;
  error?: string;
}

/** Resolve every annotation's `at` against the media timeline; sorted by start frame, then id. */
export function resolveAnnotations(list: readonly Annotation[], mediaId: string, timeline: Timeline): ResolvedAnnotation[] {
  return list
    .filter((a) => a.media === mediaId)
    .map((a): ResolvedAnnotation => {
      try {
        const span = resolveAnnotationAt(a.at, mediaId, timeline);
        return { a, start: span.start, end: span.end };
      } catch (e) {
        return { a, start: -1, end: -1, error: isAulveError(e) ? e.message : String(e) };
      }
    })
    .sort((x, y) => x.start - y.start || x.a.id.localeCompare(y.a.id));
}

/** Address for something drawn now: the selection when the current frame is inside it, else the frame. */
export function addressForNow(timeline: Timeline, frame: number, selection: { start: number; end: number } | null): string {
  if (selection && frame >= selection.start && frame <= selection.end && selection.end > selection.start) {
    return `${formatFrame(timeline, selection.start)}..${formatFrame(timeline, selection.end)}`;
  }
  return formatFrame(timeline, frame);
}

/** Mark colours, readable on video and on both themes. Shapes also get a dark outline. */
export const MARK_COLORS: Record<AnnotationMark | 'none', string> = { none: '#b48cff', keep: '#3fb950', change: '#ff9f43' };
/** Line colours of links between annotations: same place (cyan), make it like (pink), see also (grey, dashed). */
export const LINK_COLORS: Record<LinkRel, string> = { same: '#4fc3f7', like: '#f472b6', see: '#9aa0a6' };

export function markColor(a: Annotation): string {
  return MARK_COLORS[a.mark ?? 'none'];
}

export function shortId(id: string): string {
  return String(annotationNumber(id) ?? id);
}

export const kindKey = (kind: AnnotationKind): MessageKey => `ann.kind.${kind}`;
