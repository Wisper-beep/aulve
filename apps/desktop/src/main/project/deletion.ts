/**
 * Deleting media, briefs, pieces, renders and project files (docs/01-DESIGN.md section 18).
 * A deletion is planned first (what goes with it, what stays, what blocks it) for the person to
 * confirm, then made as one op in .aulve/trash (trash.ts), which can be undone until the next
 * deletion. Ids of what was deleted are never given again (ids.ts). Agents cannot delete over
 * MCP: deleting is the person's.
 * Plain Node. `runDelete` and `undoDelete` hold the project lock.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  ANNOTATIONS_DIR,
  AulveError,
  type AnnotationLink,
  BRIEFS_DIR,
  INTERPRETATIONS_DIR,
  type MediaRef,
  PROJECT_MANIFEST_FILE,
  RENDER_CHECKS_DIR,
  RENDER_RECORD_SUFFIX,
  RENDERS_DIR,
  TEMPLATES_DIR,
  annotationNumber,
  annotationsFileName,
  briefFileName,
  briefNumber,
  interpretationFileName,
} from '@aulve/core';
import type { DeleteDone, DeleteOptions, DeletePlan, DeleteTarget, OpenProject } from '../../shared/api.js';
import { historyPath } from '../templates/history.js';
import { listPieces } from '../templates/piece-store.js';
import { readAnnotationsFile, writeAnnotationsFile } from './annotation-store.js';
import { getBrief, listBriefs } from './brief-store.js';
import { noteIdUsed } from './ids.js';
import { absoluteMediaPath, mediaNumber } from './media-store.js';
import { insideProject } from './project-files.js';
import { writeManifest } from './project-store.js';
import { withProjectLock } from './store-utils.js';
import { moveToTrash, restoreFromTrash } from './trash.js';

export interface DeleteDeps {
  /** A render of the piece is queued or running. */
  rendering?(pieceId: string): boolean;
  now?: () => Date;
}

/** Folders whose files the panels manage (deleted through them, not as files). */
const MANAGED = new Set([ANNOTATIONS_DIR, 'analysis', INTERPRETATIONS_DIR]);
/** Aulve's folders: their contents can go, the folders stay. */
const OWN_FOLDERS = new Set([...MANAGED, BRIEFS_DIR, TEMPLATES_DIR, RENDERS_DIR, 'media']);

/** Links removed from one annotation (of another media) because they pointed at removed media. */
interface LinkCut {
  media: string;
  annotation: string;
  links: AnnotationLink[];
}
interface RemovedMedia {
  ref: MediaRef;
  /** Its place in the media list. */
  index: number;
  cuts: LinkCut[];
}
interface OpData {
  media?: RemovedMedia[];
}

const BRIEF_SUFFIX = '.brief.json';

async function statOrNull(path: string) {
  try {
    return await stat(path);
  } catch {
    return null;
  }
}

const absOf = (project: OpenProject, rel: string) => join(project.dir, ...rel.split('/'));

/** "a\\b/c/" -> "a/b/c", checked to be inside the project. */
function cleanPath(project: OpenProject, path: string): string {
  const clean = String(path).replace(/[\\/]+/g, '/').replace(/^\/+|\/+$/g, '');
  insideProject(project.dir, clean);
  return clean;
}

function requireRef(project: OpenProject, id: string): { ref: MediaRef; index: number } {
  const index = project.manifest.media.findIndex((m) => m.id === id);
  if (index < 0) throw new AulveError('E_UNKNOWN_MEDIA', `Unknown media "${id}"`);
  return { ref: project.manifest.media[index]!, index };
}

/** A media's file as the project stores it: inside the project (relative) or not. */
function mediaFile(project: OpenProject, ref: MediaRef): { path: string; inside: boolean } {
  return { path: absoluteMediaPath(project.dir, ref), inside: !isAbsolute(ref.path) && !/^[a-zA-Z]:/.test(ref.path) };
}

async function countAnnotations(project: OpenProject, id: string): Promise<number> {
  try {
    return (await readAnnotationsFile(project.dir, id)).annotations.length;
  } catch {
    return 0; // unreadable: it goes all the same (to the trash)
  }
}

/** Links from annotations of the other media that point at any of `ids`. */
async function linkCuts(project: OpenProject, ids: ReadonlySet<string>): Promise<LinkCut[]> {
  const cuts: LinkCut[] = [];
  for (const m of project.manifest.media) {
    if (ids.has(m.id)) continue;
    let file;
    try {
      file = await readAnnotationsFile(project.dir, m.id);
    } catch {
      continue; // a broken file is left alone
    }
    for (const a of file.annotations) {
      const gone = (a.links ?? []).filter((l) => ids.has(l.to.media));
      if (gone.length > 0) cuts.push({ media: m.id, annotation: a.id, links: gone });
    }
  }
  return cuts;
}

async function applyCuts(project: OpenProject, cuts: readonly LinkCut[], restore: boolean): Promise<void> {
  const byMedia = new Map<string, LinkCut[]>();
  for (const c of cuts) byMedia.set(c.media, [...(byMedia.get(c.media) ?? []), c]);
  for (const [media, list] of byMedia) {
    if (!project.manifest.media.some((m) => m.id === media)) continue;
    let file;
    try {
      file = await readAnnotationsFile(project.dir, media);
    } catch {
      continue;
    }
    let changed = false;
    for (const c of list) {
      const a = file.annotations.find((x) => x.id === c.annotation);
      if (!a) continue;
      const same = (x: AnnotationLink, y: AnnotationLink) => x.to.media === y.to.media && x.to.id === y.to.id && x.rel === y.rel;
      const links = a.links ?? [];
      const next = restore ? [...links, ...c.links.filter((l) => !links.some((x) => same(x, l)))] : links.filter((l) => !c.links.some((x) => same(x, l)));
      if (next.length === links.length) continue;
      if (next.length > 0) a.links = next;
      else delete a.links;
      changed = true;
    }
    if (changed) await writeAnnotationsFile(project.dir, file);
  }
}

async function setMediaList(project: OpenProject, media: MediaRef[]): Promise<void> {
  const next = { ...project.manifest, media };
  await writeManifest(project.dir, next);
  project.manifest = next;
}

/** Briefs that use the media: a source on it, an analysis of it, or one of its annotations. */
async function briefsUsing(project: OpenProject, id: string, annotationIds: ReadonlySet<string>): Promise<string[]> {
  const { briefs } = await listBriefs(project);
  return briefs
    .filter((b) => b.sources.some((s) => s.media === id) || b.analysis.some((a) => a.media === id) || [...b.annotations, ...b.keep].some((a) => annotationIds.has(a)))
    .map((b) => b.id);
}

async function renderRecords(project: OpenProject): Promise<Array<{ file: string; piece: string }>> {
  let names: string[];
  try {
    names = await readdir(join(project.dir, RENDERS_DIR));
  } catch {
    return [];
  }
  const out: Array<{ file: string; piece: string }> = [];
  for (const name of names.filter((n) => n.endsWith(RENDER_RECORD_SUFFIX))) {
    try {
      const r = JSON.parse(await readFile(join(project.dir, RENDERS_DIR, name), 'utf8')) as { piece?: unknown };
      if (typeof r.piece === 'string') out.push({ file: name.slice(0, -RENDER_RECORD_SUFFIX.length), piece: r.piece });
    } catch {
      // not ours to judge
    }
  }
  return out;
}

async function countFiles(dir: string, limit = 100_000): Promise<number> {
  let n = 0;
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (n >= limit) return;
      if (e.isDirectory()) await walk(join(d, e.name));
      else n++;
    }
  };
  await walk(dir);
  return n;
}

/** What a file tree path is, for deleting: media, a brief, a piece, a render, a plain file, or not deletable. */
async function resolvePath(project: OpenProject, path: string): Promise<DeleteTarget | { blocked: NonNullable<DeletePlan['blocked']>; path: string }> {
  const clean = cleanPath(project, path);
  const parts = clean.split('/');
  if (!clean || parts.some((p) => p.startsWith('.'))) return { blocked: { code: 'protected' }, path: clean };
  const ref = project.manifest.media.find((m) => m.path === clean);
  if (ref) return { kind: 'media', id: ref.id };
  const [top, name] = parts as [string, string | undefined];
  if (parts.length === 1 && (top === PROJECT_MANIFEST_FILE || OWN_FOLDERS.has(top))) return { blocked: { code: 'protected' }, path: clean };
  if (MANAGED.has(top)) return { blocked: { code: 'protected' }, path: clean };
  const info = await statOrNull(absOf(project, clean));
  if (parts.length === 2 && name) {
    if (top === BRIEFS_DIR && name.endsWith(BRIEF_SUFFIX) && briefNumber(name.slice(0, -BRIEF_SUFFIX.length)) !== null && info?.isFile()) {
      return { kind: 'brief', id: name.slice(0, -BRIEF_SUFFIX.length) };
    }
    if (top === TEMPLATES_DIR && info?.isDirectory()) return { kind: 'piece', id: name };
    if (top === RENDERS_DIR) {
      const video = name.endsWith(RENDER_RECORD_SUFFIX) ? name.slice(0, -RENDER_RECORD_SUFFIX.length) : name;
      if (video && (await statOrNull(join(project.dir, RENDERS_DIR, video + RENDER_RECORD_SUFFIX)))) return { kind: 'render', file: `${RENDERS_DIR}/${video}` };
    }
  }
  if (!info) throw new AulveError('E_NOT_FOUND', `${clean} does not exist`);
  if (info.isDirectory()) {
    const inside = project.manifest.media.filter((m) => m.path.startsWith(`${clean}/`)).map((m) => m.id);
    if (inside.length > 0) return { blocked: { code: 'media-inside', media: inside }, path: clean };
  }
  return { kind: 'path', path: clean };
}

function renderFileOf(project: OpenProject, file: string): string {
  const clean = cleanPath(project, file);
  const parts = clean.split('/');
  if (parts.length !== 2 || parts[0] !== RENDERS_DIR || !parts[1] || parts[1].startsWith('.')) throw new AulveError('E_NOT_A_RENDER', `${clean} is not a render (renders/<file>)`);
  return clean;
}

async function planMedia(project: OpenProject, id: string, fromTree: boolean): Promise<DeletePlan> {
  const { ref } = requireRef(project, id);
  let annotationIds = new Set<string>();
  try {
    annotationIds = new Set((await readAnnotationsFile(project.dir, id)).annotations.map((a) => a.id));
  } catch {
    // unreadable
  }
  const cuts = await linkCuts(project, new Set([id]));
  const pieces = (await listPieces(project).catch(() => [])).filter((p) => p.audio?.tracks.some((t) => t.media === id)).map((p) => p.id);
  const file = mediaFile(project, ref);
  return {
    target: { kind: 'media', id },
    name: ref.label ?? ref.path,
    annotations: annotationIds.size,
    links: cuts.reduce((n, c) => n + c.links.length, 0),
    briefs: await briefsUsing(project, id, annotationIds),
    pieces,
    // From the file tree the file is what was asked to go; else a copy imported into media/ is.
    file: { ...file, byDefault: file.inside && (fromTree || ref.path.startsWith('media/')) },
  };
}

/** Plan a deletion: what goes, what stays, what blocks it. Nothing changes. */
export async function planDelete(project: OpenProject, target: DeleteTarget, deps: DeleteDeps = {}): Promise<DeletePlan> {
  switch (target.kind) {
    case 'media':
      return planMedia(project, String(target.id), false);
    case 'brief': {
      const brief = await getBrief(project, String(target.id));
      const interp = await statOrNull(join(project.dir, INTERPRETATIONS_DIR, interpretationFileName(brief.id)));
      return { target: { kind: 'brief', id: brief.id }, name: brief.title, status: brief.status, interpretation: interp !== null };
    }
    case 'piece': {
      const id = String(target.id);
      const info = await statOrNull(join(project.dir, TEMPLATES_DIR, id));
      if (!info?.isDirectory() || id.startsWith('.') || /[\\/]/.test(id)) throw new AulveError('E_PIECE_NOT_FOUND', `Unknown piece "${id}"`);
      const renders = (await renderRecords(project)).filter((r) => r.piece === id).length;
      return { target: { kind: 'piece', id }, name: id, renders, ...(deps.rendering?.(id) && { blocked: { code: 'rendering' as const } }) };
    }
    case 'render': {
      const file = renderFileOf(project, target.file);
      const video = await statOrNull(absOf(project, file));
      const record = await statOrNull(absOf(project, file + RENDER_RECORD_SUFFIX));
      if (!video && !record) throw new AulveError('E_NOT_FOUND', `${file} does not exist`);
      const ref = project.manifest.media.find((m) => m.path === file);
      return {
        target: { kind: 'render', file },
        name: file.slice(RENDERS_DIR.length + 1),
        ...(ref && { media: ref.id, annotations: await countAnnotations(project, ref.id), links: (await linkCuts(project, new Set([ref.id]))).reduce((n, c) => n + c.links.length, 0) }),
      };
    }
    case 'path': {
      const resolved = await resolvePath(project, target.path);
      if ('blocked' in resolved) return { target: { kind: 'path', path: resolved.path }, name: resolved.path.split('/').pop() ?? resolved.path, blocked: resolved.blocked };
      if (resolved.kind === 'media') return planMedia(project, resolved.id, true);
      if (resolved.kind !== 'path') return planDelete(project, resolved, deps);
      const info = await statOrNull(absOf(project, resolved.path));
      return { target: resolved, name: resolved.path.split('/').pop() ?? resolved.path, ...(info?.isDirectory() && { files: await countFiles(absOf(project, resolved.path)) }) };
    }
    default:
      throw new AulveError('E_BAD_TARGET', 'Nothing to delete');
  }
}

/** The files of a media that go with it (its file only when asked and inside the project). */
function mediaItems(project: OpenProject, ref: MediaRef, withFile: boolean): string[] {
  return [`${ANNOTATIONS_DIR}/${annotationsFileName(ref.id)}`, `analysis/${ref.id}`, ...(withFile && mediaFile(project, ref).inside ? [ref.path] : [])];
}

async function highestAnnotation(project: OpenProject, id: string): Promise<number> {
  try {
    return Math.max(0, ...(await readAnnotationsFile(project.dir, id)).annotations.map((a) => annotationNumber(a.id) ?? 0));
  } catch {
    return 0;
  }
}

/** Remove media from the list (after their files went to the trash), cutting links to them. */
async function dropMedia(project: OpenProject, removed: readonly RemovedMedia[]): Promise<void> {
  await applyCuts(
    project,
    removed.flatMap((r) => r.cuts),
    false,
  );
  const gone = new Set(removed.map((r) => r.ref.id));
  await setMediaList(
    project,
    project.manifest.media.filter((m) => !gone.has(m.id)),
  );
}

/** Make a deletion. Returns the op to undo it with. */
export function runDelete(project: OpenProject, target: DeleteTarget, options: DeleteOptions = {}, deps: DeleteDeps = {}): Promise<DeleteDone> {
  return withProjectLock(project.dir, async () => {
    const plan = await planDelete(project, target, deps);
    if (plan.blocked) {
      const code = plan.blocked.code;
      throw new AulveError(
        code === 'rendering' ? 'E_PIECE_RENDERING' : code === 'media-inside' ? 'E_MEDIA_INSIDE' : 'E_PROTECTED',
        code === 'rendering' ? `A render of ${plan.name} is running` : code === 'media-inside' ? `${plan.name} holds media of the project: ${plan.blocked.media?.join(', ')}` : `${plan.name} is not deleted here`,
      );
    }
    const t = plan.target;
    const now = deps.now?.() ?? new Date();
    const done = (op: string, media: string[] = []): DeleteDone => ({ op, target: t, media });
    switch (t.kind) {
      case 'media': {
        const { ref, index } = requireRef(project, t.id);
        const highest = await highestAnnotation(project, ref.id);
        const removed: RemovedMedia = { ref, index, cuts: await linkCuts(project, new Set([ref.id])) };
        const op = await moveToTrash<OpData>(project.dir, 'media', ref.id, mediaItems(project, ref, options.deleteFile === true), { media: [removed] }, now);
        await dropMedia(project, [removed]);
        await noteIdUsed(project.dir, 'media', mediaNumber(ref.id) ?? 0);
        await noteIdUsed(project.dir, 'annotation', highest);
        return done(op.id, [ref.id]);
      }
      case 'brief': {
        const id = t.id;
        const named = (dir: string) => readdir(join(project.dir, dir)).then((names) => names.filter((n) => n.startsWith(`${id}.`)).map((n) => `${dir.split(/[\\/]/).join('/')}/${n}`), () => [] as string[]);
        const items = [`${BRIEFS_DIR}/${briefFileName(id)}`, `.aulve/${BRIEFS_DIR}/${briefFileName(id)}`, ...(await named(INTERPRETATIONS_DIR)), ...(await named(join('.aulve', INTERPRETATIONS_DIR)))];
        const op = await moveToTrash<OpData>(project.dir, 'brief', id, items, {}, now);
        await noteIdUsed(project.dir, 'brief', briefNumber(id) ?? 0);
        return done(op.id);
      }
      case 'piece': {
        // Its edit history goes with it, and comes back with an undo.
        const op = await moveToTrash<OpData>(project.dir, 'piece', t.id, [`${TEMPLATES_DIR}/${t.id}`, historyPath(t.id)], {}, now);
        return done(op.id);
      }
      case 'render': {
        const ref = project.manifest.media.find((m) => m.path === t.file);
        const name = t.file.slice(RENDERS_DIR.length + 1);
        const items = [t.file, t.file + RENDER_RECORD_SUFFIX, `${RENDERS_DIR}/${RENDER_CHECKS_DIR}/${name}`];
        if (!ref) return done((await moveToTrash<OpData>(project.dir, 'render', t.file, items, {}, now)).id);
        const index = project.manifest.media.indexOf(ref);
        const highest = await highestAnnotation(project, ref.id);
        const removed: RemovedMedia = { ref, index, cuts: await linkCuts(project, new Set([ref.id])) };
        const op = await moveToTrash<OpData>(project.dir, 'render', t.file, [...items, ...mediaItems(project, ref, false)], { media: [removed] }, now);
        await dropMedia(project, [removed]);
        await noteIdUsed(project.dir, 'media', mediaNumber(ref.id) ?? 0);
        await noteIdUsed(project.dir, 'annotation', highest);
        return done(op.id, [ref.id]);
      }
      case 'path':
        return done((await moveToTrash<OpData>(project.dir, 'path', t.path, [t.path], {}, now)).id);
    }
  });
}

function targetOf(kind: string, target: string): DeleteTarget {
  if (kind === 'media' || kind === 'brief' || kind === 'piece') return { kind, id: target };
  if (kind === 'render') return { kind: 'render', file: target };
  return { kind: 'path', path: target };
}

/** Undo a deletion: its files come back, and media go back into the list with their links. */
export function undoDelete(project: OpenProject, opId: string): Promise<DeleteDone> {
  return withProjectLock(project.dir, async () => {
    const op = await restoreFromTrash<OpData>(project.dir, String(opId));
    const back = (op.data?.media ?? []).filter((r) => !project.manifest.media.some((m) => m.id === r.ref.id));
    if (back.length > 0) {
      const media = [...project.manifest.media];
      for (const r of [...back].sort((a, b) => a.index - b.index)) media.splice(Math.min(r.index, media.length), 0, r.ref);
      await setMediaList(project, media);
      await applyCuts(
        project,
        back.flatMap((r) => r.cuts),
        true,
      );
    }
    return { op: op.id, target: targetOf(op.kind, op.target), media: back.map((r) => r.ref.id) };
  });
}
