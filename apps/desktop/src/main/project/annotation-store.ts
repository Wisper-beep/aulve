/**
 * Annotation files: `annotations/<media-id>.annotations.json` (docs/01-DESIGN.md
 * section 6.2). The main process is the only writer inside the app; writes to
 * one project are serialized and every write is atomic. A file that does not
 * parse is never overwritten: the error names the file so it can be fixed.
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ANNOTATIONS_DIR,
  type Annotation,
  AnnotationPatchSchema,
  AnnotationSchema,
  type AnnotationsFile,
  AnnotationsFileSchema,
  AulveError,
  NewAnnotationSchema,
  type TimelineSpec,
  annotationNumber,
  annotationsFileName,
  applyAnnotationPatch,
  formatAnnotationId,
  newAnnotationsFile,
  resolveAnnotationAt,
} from '@aulve/core';
import type { z } from 'zod';
import type { OpenProject } from '../../shared/api.js';
import { toJsonText, writeTextAtomic } from './project-store.js';

/** Frame timeline of a media, used to check and canonicalize `at`. */
export type TimelineLookup = (mediaId: string) => Promise<TimelineSpec>;

export function annotationsPath(projectDir: string, mediaId: string): string {
  return join(projectDir, ANNOTATIONS_DIR, annotationsFileName(mediaId));
}

const locks = new Map<string, Promise<unknown>>();

/** Run `work` after every earlier write to the same project has finished. */
function withLock<T>(projectDir: string, work: () => Promise<T>): Promise<T> {
  const prev = locks.get(projectDir) ?? Promise.resolve();
  const next = prev.then(work, work);
  const settled = next.catch(() => undefined);
  locks.set(projectDir, settled);
  void settled.then(() => {
    if (locks.get(projectDir) === settled) locks.delete(projectDir);
  });
  return next;
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}

function invalid(code: string, error: z.ZodError, hint?: string): AulveError {
  return new AulveError(code, describeIssues(error), hint);
}

async function readFileOrNull(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** The annotations of one media; an empty file object when none exist yet. */
export async function readAnnotationsFile(projectDir: string, mediaId: string): Promise<AnnotationsFile> {
  const file = annotationsPath(projectDir, mediaId);
  const text = await readFileOrNull(file);
  if (text === null) return newAnnotationsFile(mediaId);
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ''));
  } catch (e) {
    throw new AulveError('E_BAD_ANNOTATIONS', `${file} is not valid JSON: ${(e as Error).message}`, 'Fix or remove the file; Aulve will not overwrite it.');
  }
  const parsed = AnnotationsFileSchema.safeParse(raw);
  if (!parsed.success) throw new AulveError('E_BAD_ANNOTATIONS', `${file}: ${describeIssues(parsed.error)}`, 'Fix or remove the file; Aulve will not overwrite it.');
  if (parsed.data.media !== mediaId) {
    throw new AulveError('E_BAD_ANNOTATIONS', `${file} declares media ${parsed.data.media}, expected ${mediaId}`, 'Rename the file or fix its "media" field.');
  }
  return parsed.data;
}

async function writeAnnotationsFile(projectDir: string, data: AnnotationsFile): Promise<void> {
  await writeTextAtomic(annotationsPath(projectDir, data.media), toJsonText(data));
}

/** Annotations of one media, or of every media in the project (manifest order). */
export async function listAnnotations(project: OpenProject, mediaId?: string): Promise<Annotation[]> {
  const ids = mediaId === undefined ? project.manifest.media.map((m) => m.id) : [requireMedia(project, mediaId)];
  const files = await Promise.all(ids.map((id) => readAnnotationsFile(project.dir, id)));
  return files.flatMap((f) => f.annotations);
}

function requireMedia(project: OpenProject, mediaId: string): string {
  if (!project.manifest.media.some((m) => m.id === mediaId)) {
    throw new AulveError('E_UNKNOWN_MEDIA', `Unknown media "${mediaId}"`, `Known media: ${project.manifest.media.map((m) => m.id).join(', ') || '(none)'}`);
  }
  return mediaId;
}

/** Highest annotation number used in any annotation file of the project (lenient: ignores unreadable files). */
async function highestAnnotationNumber(projectDir: string): Promise<number> {
  let names: string[];
  try {
    names = await readdir(join(projectDir, ANNOTATIONS_DIR));
  } catch {
    return 0;
  }
  let max = 0;
  for (const name of names.filter((n) => n.endsWith('.annotations.json'))) {
    const text = await readFileOrNull(join(projectDir, ANNOTATIONS_DIR, name));
    if (!text) continue;
    try {
      const raw = JSON.parse(text.replace(/^﻿/, '')) as { annotations?: Array<{ id?: unknown }> };
      for (const a of raw.annotations ?? []) {
        const n = typeof a.id === 'string' ? annotationNumber(a.id) : null;
        if (n !== null && n > max) max = n;
      }
    } catch {
      // A broken file is reported when it is read for real.
    }
  }
  return max;
}

async function findAnnotation(project: OpenProject, id: string): Promise<{ file: AnnotationsFile; index: number }> {
  for (const m of project.manifest.media) {
    const file = await readAnnotationsFile(project.dir, m.id);
    const index = file.annotations.findIndex((a) => a.id === id);
    if (index >= 0) return { file, index };
  }
  throw new AulveError('E_UNKNOWN_ANNOTATION', `Unknown annotation "${id}"`, 'List the annotations to see the ids that exist.');
}

function nowIso(): string {
  return new Date().toISOString();
}

export interface StoreOptions {
  timeline: TimelineLookup;
  now?: () => string;
}

export function addAnnotation(project: OpenProject, input: unknown, options: StoreOptions): Promise<Annotation> {
  return withLock(project.dir, async () => {
    const parsed = NewAnnotationSchema.safeParse(input);
    if (!parsed.success) throw invalid('E_BAD_ANNOTATION', parsed.error);
    const n = parsed.data;
    requireMedia(project, n.media);
    const span = resolveAnnotationAt(n.at, n.media, await options.timeline(n.media));
    const file = await readAnnotationsFile(project.dir, n.media);
    const annotation = AnnotationSchema.parse({
      id: formatAnnotationId((await highestAnnotationNumber(project.dir)) + 1),
      media: n.media,
      kind: n.kind,
      at: span.canonical,
      ...(n.mark ? { mark: n.mark } : {}),
      ...(n.geometry ? { geometry: n.geometry } : {}),
      ...(n.text?.trim() ? { text: n.text } : {}),
      tags: [...new Set(n.tags ?? [])],
      ...(n.refs ? { refs: n.refs } : {}),
      created_by: n.created_by,
      created_at: (options.now ?? nowIso)(),
    });
    file.annotations.push(annotation);
    await writeAnnotationsFile(project.dir, file);
    return annotation;
  });
}

export function updateAnnotation(project: OpenProject, id: string, patchInput: unknown, options: StoreOptions): Promise<Annotation> {
  return withLock(project.dir, async () => {
    const parsed = AnnotationPatchSchema.safeParse(patchInput);
    if (!parsed.success) throw invalid('E_BAD_ANNOTATION', parsed.error);
    const patch = parsed.data;
    const { file, index } = await findAnnotation(project, id);
    const current = file.annotations[index] as Annotation;
    if (patch.at !== undefined) patch.at = resolveAnnotationAt(patch.at, current.media, await options.timeline(current.media)).canonical;
    const next = AnnotationSchema.safeParse(applyAnnotationPatch(current, patch, (options.now ?? nowIso)()));
    if (!next.success) throw invalid('E_BAD_ANNOTATION', next.error);
    file.annotations[index] = next.data;
    await writeAnnotationsFile(project.dir, file);
    return next.data;
  });
}

export function removeAnnotation(project: OpenProject, id: string): Promise<Annotation> {
  return withLock(project.dir, async () => {
    const { file, index } = await findAnnotation(project, id);
    const [removed] = file.annotations.splice(index, 1);
    await writeAnnotationsFile(project.dir, file);
    return removed as Annotation;
  });
}

/** Put back an annotation removed earlier (undo), keeping its id. */
export function restoreAnnotation(project: OpenProject, input: unknown): Promise<Annotation> {
  return withLock(project.dir, async () => {
    const parsed = AnnotationSchema.safeParse(input);
    if (!parsed.success) throw invalid('E_BAD_ANNOTATION', parsed.error);
    const a = parsed.data;
    requireMedia(project, a.media);
    const all = await listAnnotations(project);
    if (all.some((x) => x.id === a.id)) throw new AulveError('E_ANNOTATION_EXISTS', `Annotation ${a.id} already exists`);
    const file = await readAnnotationsFile(project.dir, a.media);
    file.annotations.push(a);
    await writeAnnotationsFile(project.dir, file);
    return a;
  });
}
