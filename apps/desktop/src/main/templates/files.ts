/** Paths inside a piece's folder (plain Node: used by the store and the protocol). */
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** A path inside `root`, or null when `rel` would leave it. */
export function insideFolder(root: string, rel: string): string | null {
  if (rel.includes('\0')) return null;
  const file = resolve(root, rel);
  const r = relative(root, file);
  if (r === '' || r.startsWith('..') || isAbsolute(r) || r.split(sep).includes('..')) return null;
  return file;
}

/** A template's entry page as a path: relative, "/" separators, no "." or ".." segments. */
export function safeEntry(entry: string): boolean {
  return entry !== '' && !entry.startsWith('/') && !entry.includes('\\') && !entry.split('/').some((s) => s === '' || s === '.' || s === '..');
}
