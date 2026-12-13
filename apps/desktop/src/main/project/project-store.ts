/**
 * Project folder read/write (docs/01-DESIGN.md section 5).
 * Plain Node: no Electron imports, so it can be tested and reused by `aulve mcp` later.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import {
  AulveError,
  PROJECT_DIRS,
  PROJECT_GITIGNORE,
  PROJECT_MANIFEST_FILE,
  type ProjectManifest,
  ProjectManifestSchema,
  newProjectManifest,
} from '@aulve/core';
import type { OpenProject } from '../../shared/api.js';

/**
 * Errors a rename over an existing file gives on Windows while another program
 * (an antivirus scan, a sync client, an agent reading the file) holds it open.
 */
const TRANSIENT_RENAME_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Rename, retrying for about 2 s while the target is briefly locked (Windows). */
export async function renameWithRetry(
  from: string,
  to: string,
  { attempts = 12, renameFile = rename }: { attempts?: number; renameFile?: (from: string, to: string) => Promise<void> } = {},
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await renameFile(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (attempt >= attempts || !TRANSIENT_RENAME_ERRORS.has(code)) throw e;
      await new Promise((r) => setTimeout(r, Math.min(20 * attempt, 300)));
    }
  }
}

/** Write UTF-8 (no BOM) text atomically: temp file in the same folder, then rename over the target. */
export async function writeTextAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, text, { encoding: 'utf8', flag: 'wx' });
    await renameWithRetry(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

export function toJsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function writeManifest(dir: string, manifest: ProjectManifest): Promise<void> {
  const checked = ProjectManifestSchema.parse(manifest);
  await writeTextAtomic(join(dir, PROJECT_MANIFEST_FILE), toJsonText(checked));
}

/** What a folder already holds, before a project is created in it: visible entries and the media files at its top level. */
export async function folderContents(dir: string, mediaExtensions: readonly string[]): Promise<{ isProject: boolean; visible: string[]; media: string[] }> {
  const root = resolve(dir);
  const isProject = await exists(join(root, PROJECT_MANIFEST_FILE));
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    // missing folder: nothing in it
  }
  const visible = entries.filter((e) => !e.name.startsWith('.')).map((e) => e.name);
  const exts = new Set(mediaExtensions.map((x) => x.toLowerCase()));
  const media = entries
    .filter((e) => e.isFile() && !e.name.startsWith('.') && exts.has(e.name.split('.').pop()?.toLowerCase() ?? ''))
    .map((e) => join(root, e.name))
    .sort((a, b) => a.localeCompare(b));
  return { isProject, visible, media };
}

/**
 * Create a project in `dir`. The folder may be missing or empty; hidden
 * entries such as `.git` are allowed so an existing empty repository works.
 * With `allowExisting` (the person agreed, after seeing what is there) the
 * folder may hold other files: Aulve only adds its own (aulve.json, its
 * folders, a .gitignore when there is none) and never changes or moves theirs.
 */
export async function createProject(
  dir: string,
  options: { name?: string; appVersion?: string; now?: Date; allowExisting?: boolean } = {},
): Promise<OpenProject> {
  const root = resolve(dir);
  if (await exists(join(root, PROJECT_MANIFEST_FILE))) {
    throw new AulveError('E_PROJECT_EXISTS', `There is already an Aulve project in ${root}`, 'Open it instead of creating a new one.');
  }
  await mkdir(root, { recursive: true });
  const visible = (await readdir(root)).filter((name) => !name.startsWith('.'));
  if (visible.length > 0 && !options.allowExisting) {
    throw new AulveError(
      'E_DIR_NOT_EMPTY',
      `The folder ${root} is not empty`,
      'Choose an empty folder or create a new one; Aulve only adds its own files to an empty folder.',
    );
  }

  const manifestOptions: { now?: Date; appVersion?: string } = {};
  if (options.now) manifestOptions.now = options.now;
  if (options.appVersion) manifestOptions.appVersion = options.appVersion;
  const manifest = newProjectManifest(options.name?.trim() || basename(root) || 'Untitled', manifestOptions);

  for (const sub of PROJECT_DIRS) await mkdir(join(root, sub), { recursive: true });
  const gitignore = join(root, '.gitignore');
  if (!(await exists(gitignore))) await writeTextAtomic(gitignore, PROJECT_GITIGNORE);
  await writeManifest(root, manifest);
  return { dir: root, manifest };
}

export async function openProject(dir: string): Promise<OpenProject> {
  const root = resolve(dir);
  const file = join(root, PROJECT_MANIFEST_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    throw new AulveError(
      'E_NOT_A_PROJECT',
      `${root} is not an Aulve project (no ${PROJECT_MANIFEST_FILE})`,
      'Pick the folder that contains aulve.json, or create a new project.',
    );
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // tolerate a BOM written by other editors

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new AulveError('E_BAD_MANIFEST', `${file} is not valid JSON: ${(e as Error).message}`, 'Fix the file or restore it from version control.');
  }
  const parsed = ProjectManifestSchema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new AulveError('E_BAD_MANIFEST', `${file} does not match ${'aulve.project/1'}: ${issues}`, 'Fix the listed fields or restore the file from version control.');
  }
  // Folders are cheap to recreate; analysis/ and renders/ are often deleted on purpose.
  for (const sub of PROJECT_DIRS) await mkdir(join(root, sub), { recursive: true });
  return { dir: root, manifest: parsed.data };
}
