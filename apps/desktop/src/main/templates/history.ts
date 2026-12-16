/**
 * The edit history of pieces (docs/01-DESIGN.md section 9.5): a linear list of steps per piece,
 * each holding the whole piece folder (params.json and the template's files) as it was after a
 * change, who made it and what it changed. File contents are kept once each, by SHA-256, in
 * .aulve/history/<piece>/blobs/. A person's changes in the panel less than MERGE_MS apart make one
 * step; an agent's change, a change seen in the files and a restore are a step each. Restoring
 * writes a step's files back and is a new step itself, so nothing is lost. No branches.
 *
 * Plain Node. Every piece has one queue: changes (the write and its step), observations of the
 * files and restores happen one after another, so a step never sees half a write.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AulveError, PARAMS_FILE, PieceIdSchema, TEMPLATES_DIR } from '@aulve/core';
import type { HistoryDiff, HistoryDiffLine, HistoryStepInfo, HistoryStepBy, HistoryStepKind } from '../../shared/api.js';
import { renameWithRetry, toJsonText, writeTextAtomic } from '../project/project-store.js';

export const HISTORY_DIR = join('.aulve', 'history');
const SCHEMA = 'aulve.history/1';
/** Larger files are left out of the history (and left alone by a restore). */
const MAX_FILE = 64 * 1024 * 1024;
/** Older steps go; restoring them is no longer possible. */
const MAX_STEPS = 500;
/** A person's changes this close together are one step. */
export const MERGE_MS = 5000;
/**
 * A change seen in the files is looked at once they have been quiet this long: one save is often
 * several events (truncate, write, rename), and a look in between would see half a file.
 */
export const SETTLE_MS = 400;
/** Text files larger than this are compared as changed, without their lines. */
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_DIFF_LINES = 3000;
const CONTEXT = 3;

interface Step {
  n: number;
  at: string;
  /** When the step was last merged into (a person's changes in a row). */
  last_at: string;
  by: HistoryStepBy;
  client?: string;
  brief?: string;
  kind: HistoryStepKind;
  /** The step a restore went back to. */
  from?: number;
  changes: HistoryStepInfo['changes'];
  /** Path inside the piece folder (forward slashes) -> SHA-256 of its content. */
  state: Record<string, string>;
}

interface HistoryFile {
  schema: typeof SCHEMA;
  steps: Step[];
}

export interface StepSource {
  by: HistoryStepBy;
  /** The MCP client, for an agent's step. */
  client?: string;
  /** The brief the change was made for. */
  brief?: string;
}

const NO_CHANGES: HistoryStepInfo['changes'] = { values: [], format: false, audio: false, files: [] };
/** Temp files of atomic writes (project-store.ts): never part of a piece. */
const TEMP_FILE = /\.\d+\.[0-9a-f]{8}\.tmp$/;

export class PieceHistory {
  private readonly queues = new Map<string, Promise<unknown>>();
  /** path -> size, mtime and hash of the last read, so unchanged files are not hashed again. */
  private readonly hashes = new Map<string, { size: number; mtime: number; sha: string }>();
  /** Observations waiting for the files to settle, one per piece. */
  private readonly settling = new Map<string, { timer: ReturnType<typeof setTimeout>; done: Promise<HistoryStepInfo | null>; resolve: (v: HistoryStepInfo | null) => void; reject: (e: unknown) => void }>();
  private disposed = false;

  constructor(
    readonly projectDir: string,
    private readonly options: { now?: () => Date; onStep?: (id: string, step: HistoryStepInfo) => void; settleMs?: number } = {},
  ) {}

  /** The project closed: observations still waiting are dropped. */
  dispose(): void {
    this.disposed = true;
    for (const w of this.settling.values()) {
      clearTimeout(w.timer);
      w.resolve(null);
    }
    this.settling.clear();
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
  private told(id: string, step: HistoryStepInfo | null): HistoryStepInfo | null {
    if (step) {
      try {
        this.options.onStep?.(id, step);
      } catch {
        // the listener's problem
      }
    }
    return step;
  }

  private pieceDir(id: string): string {
    if (!PieceIdSchema.safeParse(id).success) throw new AulveError('E_PIECE_ID', `"${id}" is not a piece id`);
    return join(this.projectDir, TEMPLATES_DIR, id);
  }
  private historyDir(id: string): string {
    return join(this.projectDir, HISTORY_DIR, id);
  }
  private blobPath(id: string, sha: string): string {
    return join(this.historyDir(id), 'blobs', sha);
  }

  /** Run `work` after everything queued for the piece (a failure does not block the queue). */
  private queue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(id) ?? Promise.resolve();
    const next = prev.then(work, work);
    const settled = next.catch(() => undefined);
    this.queues.set(id, settled);
    void settled.then(() => {
      if (this.queues.get(id) === settled) this.queues.delete(id);
    });
    return next;
  }

  private async load(id: string): Promise<Step[]> {
    try {
      const file = JSON.parse(await readFile(join(this.historyDir(id), 'steps.json'), 'utf8')) as Partial<HistoryFile>;
      return file.schema === SCHEMA && Array.isArray(file.steps) ? file.steps : [];
    } catch {
      return []; // none yet, or unreadable: start again
    }
  }

  private async save(id: string, steps: Step[]): Promise<void> {
    await mkdir(this.historyDir(id), { recursive: true });
    await writeTextAtomic(join(this.historyDir(id), 'steps.json'), toJsonText({ schema: SCHEMA, steps } satisfies HistoryFile));
  }

  /** The piece folder now, its files kept as blobs; null when the folder is gone. */
  private async snapshot(id: string): Promise<Record<string, string> | null> {
    const root = this.pieceDir(id);
    try {
      if (!(await stat(root)).isDirectory()) return null;
    } catch {
      return null;
    }
    const state: Record<string, string> = {};
    const walk = async (dir: string, prefix: string) => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.name.startsWith('.') || TEMP_FILE.test(e.name)) continue;
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        const abs = join(dir, e.name);
        if (e.isDirectory()) await walk(abs, rel);
        else if (e.isFile()) {
          const sha = await this.keep(id, abs);
          if (sha) state[rel] = sha;
        }
      }
    };
    await walk(root, '');
    return state;
  }

  /** Hash a file and keep its content as a blob; null when it is too large or unreadable. */
  private async keep(id: string, abs: string): Promise<string | null> {
    let info;
    try {
      info = await stat(abs);
    } catch {
      return null;
    }
    if (info.size > MAX_FILE) return null;
    const known = this.hashes.get(abs);
    if (known && known.size === info.size && known.mtime === info.mtimeMs) {
      if (await exists(this.blobPath(id, known.sha))) return known.sha;
    }
    let data: Buffer;
    try {
      data = await readFile(abs);
    } catch {
      return null;
    }
    const sha = createHash('sha256').update(data).digest('hex');
    const blob = this.blobPath(id, sha);
    if (!(await exists(blob))) await writeAtomic(blob, data);
    this.hashes.set(abs, { size: info.size, mtime: info.mtimeMs, sha });
    return sha;
  }

  private async blob(id: string, sha: string | undefined): Promise<Buffer | null> {
    if (!sha) return null;
    try {
      return await readFile(this.blobPath(id, sha));
    } catch {
      return null;
    }
  }

  /** What changed from one state to another: parameter values, format, sound, other files. */
  private async changesBetween(id: string, a: Record<string, string>, b: Record<string, string>): Promise<HistoryStepInfo['changes']> {
    const files = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((p) => a[p] !== b[p]).sort();
    const out: HistoryStepInfo['changes'] = { values: [], format: false, audio: false, files: files.filter((p) => p !== PARAMS_FILE) };
    if (a[PARAMS_FILE] !== b[PARAMS_FILE]) {
      const before = parseParams(await this.blob(id, a[PARAMS_FILE]));
      const after = parseParams(await this.blob(id, b[PARAMS_FILE]));
      if (!before || !after) out.files.unshift(PARAMS_FILE);
      else {
        out.values = [...new Set([...Object.keys(before.values), ...Object.keys(after.values)])].filter((k) => !same(before.values[k], after.values[k])).sort();
        out.format = !same(before.format, after.format);
        out.audio = !same(before.audio, after.audio);
        if (!out.values.length && !out.format && !out.audio && !same(before.rest, after.rest)) out.files.unshift(PARAMS_FILE);
      }
    }
    return out;
  }

  /** Add a step for the folder as it is now (nothing when it did not change). Inside the queue. */
  private async record(id: string, source: StepSource, kind?: HistoryStepKind, extra: Partial<Step> = {}): Promise<HistoryStepInfo | null> {
    const state = await this.snapshot(id);
    if (!state) return null;
    const steps = await this.load(id);
    const last = steps[steps.length - 1];
    const now = this.now().toISOString();
    if (!last) {
      const first: Step = { n: 1, at: now, last_at: now, ...who(source), kind: kind === 'create' ? 'create' : 'baseline', changes: NO_CHANGES, state };
      await this.save(id, [first]);
      return this.told(id, info(first));
    }
    if (sameState(last.state, state) && kind !== 'restore') return null;
    const changes = await this.changesBetween(id, last.state, state);
    const ofParams = changes.files.length === 0;
    const resolvedKind: HistoryStepKind = kind ?? (ofParams ? 'params' : 'files');
    // A person's changes in a row: one step, measured against the step before it.
    const before = steps[steps.length - 2];
    if (source.by === 'person' && resolvedKind === 'params' && last.by === 'person' && last.kind === 'params' && before && this.now().getTime() - Date.parse(last.last_at) <= MERGE_MS) {
      const merged = await this.changesBetween(id, before.state, state);
      if (sameState(before.state, state)) steps.pop();
      else Object.assign(last, { state, last_at: now, changes: merged, ...(source.brief !== undefined && { brief: source.brief }) });
      await this.save(id, steps);
      return this.told(id, sameState(before.state, state) ? null : info(last));
    }
    const step: Step = { n: last.n + 1, at: now, last_at: now, ...who(source), kind: resolvedKind, changes, state, ...extra };
    steps.push(step);
    await this.trim(id, steps);
    await this.save(id, steps);
    return this.told(id, info(step));
  }

  /** Keep the last MAX_STEPS steps and the blobs they use. */
  private async trim(id: string, steps: Step[]): Promise<void> {
    if (steps.length <= MAX_STEPS) return;
    steps.splice(0, steps.length - MAX_STEPS);
    const used = new Set(steps.flatMap((s) => Object.values(s.state)));
    const names = await readdir(join(this.historyDir(id), 'blobs')).catch(() => [] as string[]);
    for (const name of names) if (!used.has(name)) await rm(join(this.historyDir(id), 'blobs', name), { force: true });
  }

  /**
   * Make a change (`write`) and record it as a step by `source`. When the piece has no history yet,
   * its state before the change is kept first, so the change can be undone.
   */
  change<T>(id: string, source: StepSource, write: () => Promise<T>): Promise<{ result: T; step: HistoryStepInfo | null }> {
    return this.queue(id, async () => {
      if ((await this.load(id)).length === 0) await this.record(id, { by: 'aulve' });
      else await this.record(id, { by: 'file' }); // a change made while nobody watched
      const result = await write();
      return { result, step: await this.record(id, source) };
    });
  }

  /** A piece was just made: its history starts here (one left by an earlier piece of that id goes). */
  created(id: string, source: StepSource): Promise<HistoryStepInfo | null> {
    return this.queue(id, async () => {
      await rm(this.historyDir(id), { recursive: true, force: true });
      return this.record(id, source, 'create');
    });
  }

  /**
   * The files changed outside Aulve's own writes: once they have been quiet for SETTLE_MS, a step by
   * "file" when they differ from the last. Calls while waiting share the one look.
   */
  observe(id: string): Promise<HistoryStepInfo | null> {
    if (this.disposed) return Promise.resolve(null);
    let w = this.settling.get(id);
    if (w) clearTimeout(w.timer);
    else {
      let resolve!: (v: HistoryStepInfo | null) => void;
      let reject!: (e: unknown) => void;
      const done = new Promise<HistoryStepInfo | null>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      w = { timer: undefined as unknown as ReturnType<typeof setTimeout>, done, resolve, reject };
      this.settling.set(id, w);
    }
    const waiting = w;
    waiting.timer = setTimeout(() => {
      this.settling.delete(id);
      this.queue(id, () => this.record(id, { by: 'file' })).then(waiting.resolve, waiting.reject);
    }, this.options.settleMs ?? SETTLE_MS);
    return waiting.done;
  }

  /** The steps, oldest first. */
  list(id: string): Promise<HistoryStepInfo[]> {
    return this.queue(id, async () => {
      this.pieceDir(id);
      const steps = await this.load(id);
      if (steps.length > 0) return steps.map(info);
      const first = await this.record(id, { by: 'aulve' });
      return first ? [first] : [];
    });
  }

  /** Differences from step `a` to step `b`: values, format, sound, and the lines of changed text files. */
  diff(id: string, a: number, b: number): Promise<HistoryDiff> {
    return this.queue(id, async () => {
      const steps = await this.load(id);
      const from = steps.find((s) => s.n === a);
      const to = steps.find((s) => s.n === b);
      if (!from || !to) throw new AulveError('E_NO_STEP', `No step ${!from ? a : b} in the history of ${id}`);
      const changes = await this.changesBetween(id, from.state, to.state);
      const out: HistoryDiff = { a, b, values: [], format: null, audio: null, files: [] };
      if (changes.values.length || changes.format || changes.audio) {
        const before = parseParams(await this.blob(id, from.state[PARAMS_FILE]))!;
        const after = parseParams(await this.blob(id, to.state[PARAMS_FILE]))!;
        out.values = changes.values.map((key) => ({ key, ...(key in before.values && { before: before.values[key] }), ...(key in after.values && { after: after.values[key] }) }));
        if (changes.format) out.format = { before: before.format ?? null, after: after.format ?? null };
        if (changes.audio) out.audio = { before: before.audio ?? null, after: after.audio ?? null };
      }
      for (const path of changes.files) {
        const was = from.state[path];
        const is = to.state[path];
        const change = !was ? 'added' : !is ? 'removed' : 'changed';
        const x = await this.blob(id, was);
        const y = await this.blob(id, is);
        if ((x && x.length > MAX_DIFF_BYTES) || (y && y.length > MAX_DIFF_BYTES)) out.files.push({ path, change, tooLarge: true });
        else if ((x && !isText(x)) || (y && !isText(y))) out.files.push({ path, change, binary: true });
        else {
          const lines = lineDiff(x ? splitLines(x.toString('utf8')) : [], y ? splitLines(y.toString('utf8')) : []);
          out.files.push(lines ? { path, change, lines } : { path, change, tooLarge: true });
        }
      }
      return out;
    });
  }

  /**
   * Put the piece's files back as they were at step `n` and record that as a new step. A change
   * not seen yet is recorded first, so it can be restored too. Files too large to keep are left alone.
   */
  restore(id: string, n: number, source: StepSource): Promise<HistoryStepInfo> {
    return this.queue(id, async () => {
      await this.record(id, { by: 'file' });
      const steps = await this.load(id);
      const target = steps.find((s) => s.n === n);
      if (!target) throw new AulveError('E_NO_STEP', `No step ${n} in the history of ${id}`);
      const root = this.pieceDir(id);
      const current = (await this.snapshot(id)) ?? {};
      if (sameState(current, target.state)) throw new AulveError('E_NOTHING_TO_RESTORE', `${id} is already as it was at step ${n}`);
      for (const [path, sha] of Object.entries(target.state)) {
        if (current[path] === sha) continue;
        const data = await this.blob(id, sha);
        if (!data) throw new AulveError('E_HISTORY_DAMAGED', `The content of ${path} at step ${n} is missing from the history`);
        await writeAtomic(join(root, ...path.split('/')), data);
      }
      for (const path of Object.keys(current)) {
        if (!(path in target.state)) await rm(join(root, ...path.split('/')), { force: true });
      }
      const step = await this.record(id, source, 'restore', { from: n });
      if (!step) throw new AulveError('E_NOTHING_TO_RESTORE', `${id} is already as it was at step ${n}`);
      return step;
    });
  }
}

/** The history folder of a piece, relative to the project (for deletion). */
export function historyPath(id: string): string {
  return `${HISTORY_DIR.split(/[\\/]/).join('/')}/${id}`;
}

function who(source: StepSource): Pick<Step, 'by' | 'client' | 'brief'> {
  return { by: source.by, ...(source.client !== undefined && { client: source.client }), ...(source.brief !== undefined && { brief: source.brief }) };
}

function info(s: Step): HistoryStepInfo {
  return {
    n: s.n,
    at: s.at,
    by: s.by,
    ...(s.client !== undefined && { client: s.client }),
    ...(s.brief !== undefined && { brief: s.brief }),
    kind: s.kind,
    ...(s.from !== undefined && { from: s.from }),
    changes: s.changes,
    files: Object.keys(s.state).length,
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function writeAtomic(file: string, data: Buffer): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, data, { flag: 'wx' });
    await renameWithRetry(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

function sameState(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

function same(a: unknown, b: unknown): boolean {
  return stable(a) === stable(b);
}

/** JSON with sorted keys, so the order of keys in a file does not count as a change. */
function stable(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** params.json split into what the history tells apart; null when it is missing or not JSON. */
function parseParams(data: Buffer | null): { values: Record<string, unknown>; format: unknown; audio: unknown; rest: unknown } | null {
  if (!data) return { values: {}, format: undefined, audio: undefined, rest: {} };
  try {
    const j = JSON.parse(data.toString('utf8').replace(/^﻿/, '')) as Record<string, unknown>;
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    const { values, format, audio, ...rest } = j;
    return { values: values && typeof values === 'object' && !Array.isArray(values) ? (values as Record<string, unknown>) : {}, format, audio, rest };
  } catch {
    return null;
  }
}

function isText(data: Buffer): boolean {
  if (data.includes(0)) return false;
  return !data.toString('utf8').includes('�');
}

function splitLines(text: string): string[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Lines of `b` against `a`: unchanged lines near a change, removed (-) and added (+) lines, and
 * "…" between far apart changes. Null when the files are too long to compare line by line.
 */
export function lineDiff(a: readonly string[], b: readonly string[]): HistoryDiffLine[] | null {
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return null;
  // Common ends first: most edits touch a few lines.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length > 4_000_000) return null;
  // Longest common subsequence of the middle.
  const n = midA.length;
  const m = midB.length;
  const table = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * (m + 1) + j] = midA[i] === midB[j] ? table[(i + 1) * (m + 1) + j + 1]! + 1 : Math.max(table[(i + 1) * (m + 1) + j]!, table[i * (m + 1) + j + 1]!);
    }
  }
  const all: HistoryDiffLine[] = a.slice(0, start).map((text) => ({ op: ' ', text }));
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && midA[i] === midB[j]) {
      all.push({ op: ' ', text: midA[i]! });
      i++;
      j++;
    } else if (i < n && (j >= m || table[(i + 1) * (m + 1) + j]! >= table[i * (m + 1) + j + 1]!)) {
      all.push({ op: '-', text: midA[i]! }); // removed lines before the added ones
      i++;
    } else {
      all.push({ op: '+', text: midB[j]! });
      j++;
    }
  }
  for (const text of a.slice(endA)) all.push({ op: ' ', text });
  // Keep CONTEXT unchanged lines around each change.
  const near = new Array<boolean>(all.length).fill(false);
  all.forEach((l, k) => {
    if (l.op === ' ') return;
    for (let d = Math.max(0, k - CONTEXT); d <= Math.min(all.length - 1, k + CONTEXT); d++) near[d] = true;
  });
  const out: HistoryDiffLine[] = [];
  let skipped = false;
  all.forEach((l, k) => {
    if (near[k]) {
      if (skipped && out.length > 0) out.push({ op: '@', text: '' });
      skipped = false;
      out.push(l);
    } else skipped = true;
  });
  return out;
}
