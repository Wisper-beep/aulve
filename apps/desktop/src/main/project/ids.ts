/**
 * The highest number each kind of id has had in a project (.aulve/ids.json), so an id that was
 * deleted is never given to something new: briefs, links, the activity history and agents may
 * still name it. New ids are one past the higher of this mark and what the files hold now, so ids
 * an agent writes into the files directly are respected too. Without the file (an older project,
 * or .aulve removed) the files alone decide, as before.
 */
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { toJsonText, writeTextAtomic } from './project-store.js';
import { readFileOrNull } from './store-utils.js';

export type IdKind = 'media' | 'annotation' | 'brief';

const IDS_FILE = join('.aulve', 'ids.json');

export async function readIdMarks(projectDir: string): Promise<Record<IdKind, number>> {
  const marks: Record<IdKind, number> = { media: 0, annotation: 0, brief: 0 };
  try {
    const raw = JSON.parse((await readFileOrNull(join(projectDir, IDS_FILE))) ?? '{}') as Record<string, unknown>;
    for (const k of Object.keys(marks) as IdKind[]) {
      const v = raw[k];
      if (typeof v === 'number' && Number.isInteger(v) && v > 0) marks[k] = v;
    }
  } catch {
    // unreadable: the files decide
  }
  return marks;
}

export async function readIdMark(projectDir: string, kind: IdKind): Promise<number> {
  return (await readIdMarks(projectDir))[kind];
}

/** Raise the mark of `kind` to `n` (never lowers it). Call inside the project lock. */
export async function noteIdUsed(projectDir: string, kind: IdKind, n: number): Promise<void> {
  if (!Number.isInteger(n) || n <= 0) return;
  const marks = await readIdMarks(projectDir);
  if (marks[kind] >= n) return;
  marks[kind] = n;
  const file = join(projectDir, IDS_FILE);
  await mkdir(dirname(file), { recursive: true });
  await writeTextAtomic(file, toJsonText({ schema: 'aulve.ids/1', ...marks }));
}
