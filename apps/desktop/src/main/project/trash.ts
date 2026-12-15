/**
 * Things deleted in Aulve go first to .aulve/trash/<op>/, so the last deletion can be undone, and
 * from there, as one folder per deletion, to the system's recycle bin: when the next deletion is
 * made, and when the project is opened, closed or the app quits. Nothing is erased outright: a
 * folder the recycle bin refuses stays where it is and is tried again later.
 * Plain Node. The caller holds the project lock while moving things in or out.
 */
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AulveError } from '@aulve/core';
import { renameWithRetry, toJsonText, writeTextAtomic } from './project-store.js';

export const TRASH_DIR = join('.aulve', 'trash');
const OP_FILE = 'op.json';
const FILES = 'files';

export interface TrashOp<D = unknown> {
  schema: 'aulve.trash/1';
  /** The folder's name in .aulve/trash. */
  id: string;
  /** What was deleted: media, brief, piece, render or path. */
  kind: string;
  /** Its id or project-relative path. */
  target: string;
  at: string;
  /** Project-relative paths ("/"), as they were; each sits under files/ in the same place. */
  items: string[];
  /** What the deletion changed besides moving files, for its undo. */
  data?: D;
}

/** Send a file or folder to the recycle bin (shell.trashItem in the app). */
export type SendToBin = (path: string) => Promise<void>;

const abs = (projectDir: string, rel: string) => join(projectDir, ...rel.split('/'));
const opDir = (projectDir: string, id: string) => join(projectDir, TRASH_DIR, id);

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** A readable folder name: when, what, which (it is what the recycle bin shows). */
function opName(kind: string, target: string, now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const which = target.replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').slice(-60);
  return `${stamp} ${kind} ${which}`.trim();
}

function busy(rel: string, e: unknown): AulveError {
  const code = (e as NodeJS.ErrnoException).code ?? '';
  return ['EPERM', 'EACCES', 'EBUSY'].includes(code)
    ? new AulveError('E_FILE_BUSY', `${rel} is in use by another program`, 'Close what has it open (a player, an analysis, an agent) and try again.')
    : new AulveError('E_DELETE_FAILED', `Could not move ${rel}: ${(e as Error).message}`);
}

/**
 * Move `items` (project-relative; missing ones are skipped) into a new op folder. All or nothing:
 * when one cannot be moved, those moved already go back and nothing changes.
 */
export async function moveToTrash<D>(projectDir: string, kind: string, target: string, items: readonly string[], data: D, now = new Date()): Promise<TrashOp<D>> {
  const present: string[] = [];
  for (const rel of new Set(items)) if (await exists(abs(projectDir, rel))) present.push(rel);
  let id = opName(kind, target, now);
  for (let n = 2; await exists(opDir(projectDir, id)); n++) id = `${opName(kind, target, now)} (${n})`;
  const dir = opDir(projectDir, id);
  await mkdir(join(dir, FILES), { recursive: true });
  const moved: string[] = [];
  try {
    for (const rel of present) {
      const to = join(dir, FILES, ...rel.split('/'));
      await mkdir(dirname(to), { recursive: true });
      try {
        await renameWithRetry(abs(projectDir, rel), to);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; // gone meanwhile
        throw busy(rel, e);
      }
      moved.push(rel);
    }
    const op: TrashOp<D> = { schema: 'aulve.trash/1', id, kind, target, at: now.toISOString(), items: moved, data };
    await writeTextAtomic(join(dir, OP_FILE), toJsonText(op));
    return op;
  } catch (e) {
    for (const rel of moved.reverse()) await renameWithRetry(join(dir, FILES, ...rel.split('/')), abs(projectDir, rel)).catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
}

export async function readTrashOp<D = unknown>(projectDir: string, id: string): Promise<TrashOp<D>> {
  if (!id || id.includes('/') || id.includes('\\') || id.startsWith('.')) throw new AulveError('E_UNDO_GONE', 'Unknown deletion');
  try {
    const op = JSON.parse(await readFile(join(opDir(projectDir, id), OP_FILE), 'utf8')) as TrashOp<D>;
    if (op.schema !== 'aulve.trash/1' || op.id !== id || !Array.isArray(op.items)) throw new Error('not an op');
    return op;
  } catch {
    throw new AulveError('E_UNDO_GONE', 'This deletion can no longer be undone here', 'Its files went to the system recycle bin; restore them from there.');
  }
}

/** Put an op's files back where they were (refused when something new is in the way). */
export async function restoreFromTrash<D = unknown>(projectDir: string, id: string): Promise<TrashOp<D>> {
  const op = await readTrashOp<D>(projectDir, id);
  const dir = opDir(projectDir, id);
  const inTheWay: string[] = [];
  for (const rel of op.items) if (await exists(abs(projectDir, rel))) inTheWay.push(rel);
  if (inTheWay.length > 0) throw new AulveError('E_RESTORE_CONFLICT', `Something new is where these were: ${inTheWay.join(', ')}`, 'Move or rename it, then undo again.');
  const back: string[] = [];
  try {
    for (const rel of op.items) {
      const to = abs(projectDir, rel);
      await mkdir(dirname(to), { recursive: true });
      await renameWithRetry(join(dir, FILES, ...rel.split('/')), to).catch((e: unknown) => {
        throw busy(rel, e);
      });
      back.push(rel);
    }
  } catch (e) {
    for (const rel of back.reverse()) await renameWithRetry(abs(projectDir, rel), join(dir, FILES, ...rel.split('/'))).catch(() => undefined);
    throw e;
  }
  await rm(dir, { recursive: true, force: true });
  return op;
}

/** Send every op folder but `keep` to the recycle bin; one it refuses stays for next time. */
export async function emptyTrash(projectDir: string, sendToBin: SendToBin, keep?: string): Promise<{ sent: number; failed: number }> {
  let names: string[];
  try {
    names = await readdir(join(projectDir, TRASH_DIR));
  } catch {
    return { sent: 0, failed: 0 };
  }
  let sent = 0;
  let failed = 0;
  for (const name of names) {
    if (name === keep || name.startsWith('.')) continue;
    try {
      await sendToBin(join(projectDir, TRASH_DIR, name));
      sent++;
    } catch {
      failed++;
    }
  }
  return { sent, failed };
}
