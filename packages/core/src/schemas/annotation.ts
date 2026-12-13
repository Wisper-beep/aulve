import { z } from 'zod';
import { IdSchema } from './project.js';

/**
 * Annotations (docs/01-DESIGN.md section 6.2), one file per media:
 * `annotations/<media-id>.annotations.json`.
 *
 * `kind` is the shape of the annotation; `mark` is the intent (keep this /
 * change this) and works with any kind. Coordinates are normalized to the
 * displayed picture: (0, 0) is the top-left corner, (1, 1) the bottom-right.
 * `at` is a frame address relative to the annotation's media, stored in
 * canonical form (`08s10f` or `08s10f..09s20f`).
 */
export const ANNOTATIONS_SCHEMA_ID = 'aulve.annotations/1';
export const ANNOTATIONS_DIR = 'annotations';

export const ANNOTATION_KINDS = ['range', 'region', 'point', 'path', 'stroke', 'comment', 'choice', 'reference'] as const;
export type AnnotationKind = (typeof ANNOTATION_KINDS)[number];
/** Kinds drawn on the picture; they carry `geometry`. */
export const GEOMETRY_KINDS: readonly AnnotationKind[] = ['region', 'point', 'path', 'stroke'];

export const ANNOTATION_MARKS = ['keep', 'change'] as const;
export type AnnotationMark = (typeof ANNOTATION_MARKS)[number];

/** Focus tags offered in the interface; any lowercase slug is accepted. */
export const FOCUS_TAGS = ['camera', 'easing', 'color', 'typography', 'particles', 'sound', 'layout', 'timing'] as const;
export type FocusTag = (typeof FOCUS_TAGS)[number];

export const AnnotationIdSchema = z.string().regex(/^a-\d{4,}$/, 'annotation ids look like a-0001');
/**
 * A tag is a short word without spaces: lowercase letters of any script, digits, "-" and "_", such
 * as "camera", "easing" or "片头logo". The same tag on annotations of different media groups them.
 */
export const TagSchema = z
  .string()
  .max(32)
  .regex(/^[\p{Ll}\p{Lo}\p{N}][\p{Ll}\p{Lo}\p{N}_-]*$/u, 'tags are short lowercase words without spaces, such as "camera", "easing" or "片头logo"');

/** Lowercase a typed tag and turn spaces into "-"; undefined when nothing usable is left. */
export function normalizeTag(text: string): string | undefined {
  const t = text.trim().replace(/^#+/, '').toLowerCase().replace(/\s+/g, '-').slice(0, 32);
  return TagSchema.safeParse(t).success ? t : undefined;
}

/**
 * How one annotation relates to another (docs/01-DESIGN.md section 18, workspace):
 * same: the same place or shot, e.g. in two cuts of a video; like: make this like that (the other
 * one is the target look); see: a plain reference. A link is stored on the annotation it starts
 * from; the other side shows it as a back-link.
 */
export const LINK_RELS = ['same', 'like', 'see'] as const;
export type LinkRel = (typeof LINK_RELS)[number];
export const AnnotationLinkSchema = z.strictObject({
  to: z.strictObject({ media: IdSchema, id: AnnotationIdSchema }),
  rel: z.enum(LINK_RELS),
  note: z.string().max(2000).optional(),
});
export type AnnotationLink = z.infer<typeof AnnotationLinkSchema>;
const LinksSchema = z.array(AnnotationLinkSchema).max(32);

const unit = z.number().min(0).max(1);
export const GeometrySchema = z.looseObject({
  x: unit.optional(),
  y: unit.optional(),
  w: unit.optional(),
  h: unit.optional(),
  /** Polyline for `path` (an arrow, drawn towards the last point) and `stroke` (freehand). */
  points: z.array(z.tuple([unit, unit])).max(2000).optional(),
});
export type Geometry = z.infer<typeof GeometrySchema>;

const EPS = 1e-6;

/** Geometry rules shared by stored annotations and new ones. */
function checkGeometry(a: { kind: AnnotationKind; geometry?: Geometry | undefined }, ctx: z.RefinementCtx): void {
  const g = a.geometry;
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message, path: ['geometry'] });
  switch (a.kind) {
    case 'region':
      if (!g || g.x === undefined || g.y === undefined || g.w === undefined || g.h === undefined) return issue('a region needs geometry {x, y, w, h}');
      if (g.w <= 0 || g.h <= 0) return issue('a region needs a positive width and height');
      if (g.x + g.w > 1 + EPS || g.y + g.h > 1 + EPS) return issue('a region must stay inside the picture (x + w <= 1, y + h <= 1)');
      return;
    case 'point':
      if (!g || g.x === undefined || g.y === undefined) return issue('a point needs geometry {x, y}');
      return;
    case 'path':
    case 'stroke':
      if (!g?.points || g.points.length < 2) return issue(`a ${a.kind} needs geometry {points} with at least two points`);
      return;
    case 'range':
    case 'comment':
      if (g) return issue(`a ${a.kind} has no geometry; use a region, point, path or stroke to draw on the picture`);
      return;
    default:
      return;
  }
}

const isoTime = z.iso.datetime({ offset: true });

export const AnnotationSchema = z
  .looseObject({
    id: AnnotationIdSchema,
    media: IdSchema,
    kind: z.enum(ANNOTATION_KINDS),
    /** Frame or frame range in the annotation's media. */
    at: z.string().min(1),
    mark: z.enum(ANNOTATION_MARKS).optional(),
    geometry: GeometrySchema.optional(),
    text: z.string().max(20000).optional(),
    tags: z.array(TagSchema).max(32).default([]),
    /** References such as `ref:gsap/examples/flip`. */
    refs: z.array(z.string().min(1)).optional(),
    /** Links to other annotations, of this media or another. */
    links: LinksSchema.optional(),
    created_by: z.enum(['human', 'agent']),
    created_at: isoTime,
    updated_at: isoTime.optional(),
  })
  .superRefine(checkGeometry);
export type Annotation = z.infer<typeof AnnotationSchema>;

export const AnnotationsFileSchema = z
  .looseObject({
    schema: z.literal(ANNOTATIONS_SCHEMA_ID),
    media: IdSchema,
    annotations: z.array(AnnotationSchema).default([]),
  })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    file.annotations.forEach((a, i) => {
      if (a.media !== file.media) ctx.addIssue({ code: 'custom', message: `annotation ${a.id} belongs to ${a.media}, not ${file.media}`, path: ['annotations', i, 'media'] });
      if (seen.has(a.id)) ctx.addIssue({ code: 'custom', message: `duplicate annotation id ${a.id}`, path: ['annotations', i, 'id'] });
      seen.add(a.id);
    });
  });
export type AnnotationsFile = z.infer<typeof AnnotationsFileSchema>;

/** What a person (or an agent) supplies to create an annotation; the store assigns id and times. */
export const NewAnnotationSchema = z
  .strictObject({
    media: IdSchema,
    kind: z.enum(ANNOTATION_KINDS),
    at: z.string().min(1),
    mark: z.enum(ANNOTATION_MARKS).optional(),
    geometry: GeometrySchema.optional(),
    text: z.string().max(20000).optional(),
    tags: z.array(TagSchema).max(32).optional(),
    refs: z.array(z.string().min(1)).optional(),
    links: LinksSchema.optional(),
    created_by: z.enum(['human', 'agent']).default('human'),
  })
  .superRefine(checkGeometry);
export type NewAnnotation = z.input<typeof NewAnnotationSchema>;

/** Changes to an existing annotation. `mark: null` clears the mark; an empty `text` removes it. */
export const AnnotationPatchSchema = z.strictObject({
  at: z.string().min(1).optional(),
  mark: z.enum(ANNOTATION_MARKS).nullable().optional(),
  geometry: GeometrySchema.optional(),
  text: z.string().max(20000).optional(),
  tags: z.array(TagSchema).max(32).optional(),
  refs: z.array(z.string().min(1)).optional(),
  /** The whole list of links; an empty list removes them. */
  links: LinksSchema.optional(),
});
export type AnnotationPatch = z.infer<typeof AnnotationPatchSchema>;

export function newAnnotationsFile(media: string): AnnotationsFile {
  return { schema: ANNOTATIONS_SCHEMA_ID, media, annotations: [] };
}

export function annotationsFileName(media: string): string {
  return `${media}.annotations.json`;
}

/** `a-0001` -> 1; `null` for anything else. */
export function annotationNumber(id: string): number | null {
  const m = /^a-(\d{4,})$/.exec(id);
  return m ? Number(m[1]) : null;
}

export function formatAnnotationId(n: number): string {
  return `a-${String(n).padStart(4, '0')}`;
}

/** Apply a validated patch; returns a new annotation (geometry rules are checked by the caller). */
export function applyAnnotationPatch(a: Annotation, patch: AnnotationPatch, now: string): Annotation {
  const next: Annotation = { ...a, updated_at: now };
  if (patch.at !== undefined) next.at = patch.at;
  if (patch.mark === null) delete next.mark;
  else if (patch.mark !== undefined) next.mark = patch.mark;
  if (patch.geometry !== undefined) next.geometry = patch.geometry;
  if (patch.text !== undefined) {
    if (patch.text.trim() === '') delete next.text;
    else next.text = patch.text;
  }
  if (patch.tags !== undefined) next.tags = [...new Set(patch.tags)];
  if (patch.refs !== undefined) next.refs = patch.refs;
  if (patch.links !== undefined) {
    const links = dedupeLinks(patch.links);
    if (links.length > 0) next.links = links;
    else delete next.links;
  }
  return next;
}

/** One link per (target, relation); the last note wins. */
export function dedupeLinks(links: readonly AnnotationLink[]): AnnotationLink[] {
  const byKey = new Map<string, AnnotationLink>();
  for (const l of links) byKey.set(`${l.to.id}|${l.rel}`, l);
  return [...byKey.values()];
}

export function annotationsJsonSchema(): unknown {
  return z.toJSONSchema(AnnotationsFileSchema, { io: 'input' });
}

/** A link as seen from its annotation: the target's address and note, or missing when it was deleted. */
export interface ResolvedLink extends AnnotationLink {
  target?: Pick<Annotation, 'id' | 'media' | 'kind' | 'at' | 'text' | 'mark'>;
  missing?: true;
}
/** A link from another annotation to this one. */
export interface BackLink {
  from: Pick<Annotation, 'id' | 'media' | 'kind' | 'at' | 'text' | 'mark'>;
  rel: LinkRel;
  note?: string;
}

const brief = (a: Annotation) => ({ id: a.id, media: a.media, kind: a.kind, at: a.at, ...(a.text && { text: a.text }), ...(a.mark && { mark: a.mark }) });

/** The annotation's links, each with its target (from `all`), in stored order. */
export function resolveLinks(a: Annotation, all: readonly Annotation[]): ResolvedLink[] {
  return (a.links ?? []).map((l) => {
    const t = all.find((x) => x.id === l.to.id && x.media === l.to.media);
    return t ? { ...l, target: brief(t) } : { ...l, missing: true as const };
  });
}

/** Links from other annotations in `all` to this one. */
export function backLinks(a: Annotation, all: readonly Annotation[]): BackLink[] {
  return all.flatMap((x) =>
    x.id === a.id ? [] : (x.links ?? []).filter((l) => l.to.id === a.id && l.to.media === a.media).map((l) => ({ from: brief(x), rel: l.rel, ...(l.note && { note: l.note }) })),
  );
}
