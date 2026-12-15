/**
 * Pieces: template folders inside the project, templates/<piece-id>/ (docs/01-DESIGN.md section
 * 9.2). template.json says what the template is and which parameters it has; params.json holds
 * the piece's format and values. People change values in the window, agents through MCP or by
 * editing params.json; both go through the same checks here. Writes are atomic and serialized
 * per project, like the other stores.
 */
import { cp, mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AulveError,
  PARAMS_FILE,
  PARAMS_SCHEMA_ID,
  type ParamsFile,
  ParamsFileSchema,
  type PieceAudio,
  PieceAudioSchema,
  PieceFormatSchema,
  PieceIdSchema,
  TEMPLATE_FILE,
  TEMPLATES_DIR,
  type TemplateManifest,
  TemplateManifestSchema,
  checkParamValue,
  resolvePiece,
} from '@aulve/core';
import type { OpenProject, PieceParamsPatch, PieceView, TemplateInfo } from '../../shared/api.js';
import { toJsonText, writeTextAtomic } from '../project/project-store.js';
import { describeIssues, parseJsonText, readFileOrNull, withProjectLock } from '../project/store-utils.js';
import { insideFolder, safeEntry } from './files.js';

export function piecesDir(project: OpenProject): string {
  return join(project.dir, TEMPLATES_DIR);
}

/** Folder of a piece; undefined for a name that is not a piece id. */
export function pieceDir(project: OpenProject, id: string): string | undefined {
  return PieceIdSchema.safeParse(id).success ? insideFolder(piecesDir(project), id) ?? undefined : undefined;
}

async function readManifest(dir: string, label: string): Promise<TemplateManifest> {
  const text = await readFileOrNull(join(dir, TEMPLATE_FILE));
  if (text === null) throw new AulveError('E_TEMPLATE_MISSING', `${label} has no ${TEMPLATE_FILE}`, 'A template folder needs a template.json (schema aulve.template/1).');
  const parsed = TemplateManifestSchema.safeParse(parseJsonText(text, `${label}/${TEMPLATE_FILE}`, 'E_TEMPLATE_INVALID'));
  if (!parsed.success) throw new AulveError('E_TEMPLATE_INVALID', `${label}/${TEMPLATE_FILE}: ${describeIssues(parsed.error)}`, 'Fix template.json; aulve_get_template_schema describes the format.');
  if (!safeEntry(parsed.data.entry)) throw new AulveError('E_TEMPLATE_INVALID', `${label}/${TEMPLATE_FILE}: entry must be a path inside the folder`);
  return parsed.data;
}

/** params.json, or null when there is none; a broken one is reported and the defaults are used. */
async function readParams(dir: string, label: string, issues: string[]): Promise<ParamsFile | null> {
  const text = await readFileOrNull(join(dir, PARAMS_FILE));
  if (text === null) return null;
  try {
    const parsed = ParamsFileSchema.safeParse(parseJsonText(text, `${label}/${PARAMS_FILE}`, 'E_PARAMS_INVALID'));
    if (parsed.success) {
      const format = PieceFormatSchema.partial().safeParse(parsed.data.format ?? {});
      if (format.success) return parsed.data;
      issues.push(`${PARAMS_FILE} format: ${describeIssues(format.error)}; using the template's format`);
      return { ...parsed.data, format: {} };
    }
    issues.push(`${PARAMS_FILE}: ${describeIssues(parsed.error)}; using the defaults`);
  } catch (e) {
    issues.push(`${(e as Error).message}; using the defaults`);
  }
  return null;
}

/** One piece as the window and the MCP tools see it; a piece that cannot run has `error`. */
export async function readPiece(project: OpenProject, id: string): Promise<PieceView> {
  const dir = pieceDir(project, id);
  const base = { id, path: `${TEMPLATES_DIR}/${id}` };
  if (!dir) {
    return { ...base, error: { code: 'E_PIECE_ID', message: `"${id}" is not a piece id`, hint: 'Rename the folder: lower case letters, digits and "-", starting with a letter.' }, issues: [] };
  }
  try {
    const manifest = await readManifest(dir, base.path);
    const issues: string[] = [];
    const params = await readParams(dir, base.path, issues);
    const resolved = resolvePiece(manifest, params);
    const format = PieceFormatSchema.safeParse(resolved.format);
    if (!format.success) throw new AulveError('E_PARAMS_INVALID', `${base.path}: format ${describeIssues(format.error)}`);
    return {
      ...base,
      template: manifest.template,
      name: manifest.name,
      ...(manifest.description !== undefined && { description: manifest.description }),
      entry: manifest.entry,
      format: resolved.format,
      params: manifest.params,
      values: resolved.values,
      audio: resolved.audio,
      issues: [...issues, ...resolved.issues, ...missingAudioMedia(project, resolved.audio)],
    };
  } catch (e) {
    const err = e instanceof AulveError ? e : new AulveError('E_TEMPLATE_INVALID', (e as Error).message);
    return { ...base, error: err.toJSON(), issues: [] };
  }
}

/** Every folder under templates/ (hidden ones left out), by id. */
export async function listPieces(project: OpenProject): Promise<PieceView[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(piecesDir(project), { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const ids = entries.filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name).sort();
  return Promise.all(ids.map((id) => readPiece(project, id)));
}

/** A piece that exists and whose template can be read (E_PIECE_NOT_FOUND, or the piece's own error). */
export async function requirePiece(project: OpenProject, id: string): Promise<PieceView & { params: NonNullable<PieceView['params']> }> {
  const piece = await readPiece(project, id);
  if (piece.error?.code === 'E_TEMPLATE_MISSING' && !(await isDir(pieceDir(project, id)))) {
    throw new AulveError('E_PIECE_NOT_FOUND', `No piece "${id}"`, 'aulve_list_templates lists the pieces of the project.');
  }
  if (piece.error) throw new AulveError(piece.error.code, piece.error.message, piece.error.hint);
  return piece as PieceView & { params: NonNullable<PieceView['params']> };
}

async function isDir(path: string | undefined): Promise<boolean> {
  if (!path) return false;
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Change a piece's values and format. Every value is checked against the template; nothing is
 * written when one is wrong. `reset` keys go back to the template's default.
 */
export function setPieceParams(project: OpenProject, id: string, patch: PieceParamsPatch): Promise<PieceView> {
  return withProjectLock(project.dir, async () => {
    const piece = await requirePiece(project, id);
    const dir = pieceDir(project, id)!;
    const problems: string[] = [];
    for (const [key, value] of Object.entries(patch.values ?? {})) {
      const def = piece.params.find((p) => p.key === key);
      if (!def) problems.push(`${key}: the template has no such parameter`);
      else {
        const problem = checkParamValue(def, value);
        if (problem) problems.push(`${key}: ${problem}`);
      }
    }
    for (const key of patch.reset ?? []) {
      if (!piece.params.some((p) => p.key === key)) problems.push(`${key}: the template has no such parameter`);
    }
    const format = PieceFormatSchema.partial().safeParse(patch.format ?? {});
    if (!format.success) problems.push(`format: ${describeIssues(format.error)}`);
    const audio = patch.audio === undefined ? undefined : PieceAudioSchema.safeParse(patch.audio);
    if (audio && !audio.success) problems.push(`audio: ${describeIssues(audio.error)}`);
    // A sound whose media was removed later stays editable (the render names it); a new one must exist.
    else if (audio?.success) {
      const had = new Set((piece.audio?.tracks ?? []).map((t) => t.media));
      audio.data.tracks.forEach((t, i) => {
        if (!had.has(t.media) && !project.manifest.media.some((m) => m.id === t.media)) problems.push(`audio: sound ${i + 1}: no media "${t.media}" in this project`);
      });
    }
    if (problems.length > 0) {
      throw new AulveError('E_PARAM_INVALID', problems.join('; '), 'aulve_get_template_schema lists each parameter with its type and range.');
    }
    // Start from the file as it is (keeping what this version does not know), not from the resolved values.
    const issues: string[] = [];
    const current = (await readParams(dir, piece.path, issues)) ?? { schema: PARAMS_SCHEMA_ID, values: {} };
    const values: Record<string, unknown> = { ...current.values };
    for (const key of patch.reset ?? []) delete values[key];
    Object.assign(values, patch.values ?? {});
    const next: ParamsFile = { ...current, schema: PARAMS_SCHEMA_ID, values };
    const nextFormat = { ...(current.format ?? {}), ...(format.data ?? {}) };
    if (Object.keys(nextFormat).length > 0) next.format = nextFormat;
    if (audio?.success) next.audio = audio.data;
    await writeTextAtomic(join(dir, PARAMS_FILE), toJsonText(next));
    return readPiece(project, id);
  });
}

/** Sounds whose media is not in the project (removed, or a wrong id). */
function missingAudioMedia(project: OpenProject, audio: PieceAudio): string[] {
  return audio.tracks.flatMap((t, i) => (project.manifest.media.some((m) => m.id === t.media) ? [] : [`audio: sound ${i + 1}: no media "${t.media}" in this project`]));
}

/** Templates that come with Aulve. */
export async function listBuiltinTemplates(builtinDir: string): Promise<TemplateInfo[]> {
  let names: string[];
  try {
    names = (await readdir(builtinDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    return [];
  }
  const out: TemplateInfo[] = [];
  for (const name of names) {
    try {
      const m = await readManifest(join(builtinDir, name), name);
      out.push({ template: m.template, name: m.name, ...(m.description !== undefined && { description: m.description }), format: m.format, paramCount: m.params.length });
    } catch {
      // a broken built-in template is a development error; the tests catch it
    }
  }
  return out;
}

/** A free piece id from a template id: the id itself, then -2, -3, ... */
async function freeId(project: OpenProject, wanted: string): Promise<string> {
  for (let n = 1; n < 1000; n++) {
    const id = n === 1 ? wanted : `${wanted.slice(0, 59)}-${n}`;
    if (!(await isDir(pieceDir(project, id)))) return id;
  }
  throw new AulveError('E_PIECE_EXISTS', `Too many pieces named ${wanted}`);
}

/** Make a piece from a built-in template: copy its folder into templates/<id>/. */
export function createPiece(project: OpenProject, builtinDir: string, template: string, wantedId?: string): Promise<PieceView> {
  return withProjectLock(project.dir, async () => {
    const source = PieceIdSchema.safeParse(template).success ? join(builtinDir, template) : null;
    if (!source || !(await isDir(source))) throw new AulveError('E_TEMPLATE_NOT_FOUND', `No built-in template "${template}"`, 'aulve_list_templates lists the built-in templates.');
    await readManifest(source, template);
    let id: string;
    if (wantedId !== undefined) {
      if (!PieceIdSchema.safeParse(wantedId).success) throw new AulveError('E_PIECE_ID', `"${wantedId}" is not a piece id`, 'Lower case letters, digits and "-", starting with a letter.');
      if (await isDir(pieceDir(project, wantedId))) throw new AulveError('E_PIECE_EXISTS', `A piece "${wantedId}" already exists`);
      id = wantedId;
    } else {
      id = await freeId(project, template);
    }
    const target = pieceDir(project, id)!;
    await mkdir(piecesDir(project), { recursive: true });
    await cp(source, target, { recursive: true, errorOnExist: true, force: false });
    if ((await readFileOrNull(join(target, PARAMS_FILE))) === null) {
      await writeTextAtomic(join(target, PARAMS_FILE), toJsonText({ schema: PARAMS_SCHEMA_ID, values: {} }));
    }
    return readPiece(project, id);
  });
}
