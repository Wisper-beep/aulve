/**
 * The project folder as a file tree for the window's file view (docs/01-DESIGN.md section 18,
 * workspace). One folder level at a time; nothing outside the project is listed or opened.
 */
import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AulveError } from '@aulve/core';
import type { ProjectEntry } from '../../shared/api.js';

/** Resolve a project-relative path ("" is the root), refusing anything that leaves the project. */
export function insideProject(root: string, rel: string): string {
  const base = resolve(root);
  const target = resolve(base, rel.replace(/[\\/]+/g, sep));
  const back = relative(base, target);
  if (back.startsWith('..') || isAbsolute(back)) throw new AulveError('E_OUTSIDE_PROJECT', `${rel} is outside the project`, 'Only files inside the project folder can be listed or opened here.');
  return target;
}

/** Entries of one folder: folders first, then files, by name; hidden entries (".aulve", ".git") left out. */
export async function listProjectDir(root: string, rel: string): Promise<ProjectEntry[]> {
  const dir = insideProject(root, rel);
  const entries = await readdir(dir, { withFileTypes: true });
  const out: ProjectEntry[] = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const base = rel.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
    const path = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push({ name: e.name, path, kind: 'dir' });
    else if (e.isFile()) {
      let size: number | undefined;
      try {
        size = (await stat(join(dir, e.name))).size;
      } catch {
        // gone in the meantime
      }
      out.push({ name: e.name, path, kind: 'file', ...(size !== undefined && { size }) });
    }
  }
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  return out.sort((a, b) => (a.kind === b.kind ? collator.compare(a.name, b.name) : a.kind === 'dir' ? -1 : 1));
}
