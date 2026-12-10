/**
 * The run log (docs/01-DESIGN.md section 8.5): Aulve's own technical record, always on. Each run
 * of the app writes one file, `<userData>/logs/aulve-<UTC start>-<run>.jsonl` (a run that writes
 * more than 20 MB goes on in `...-<run>.2.jsonl` and so on), one JSON line per entry with the time,
 * the level, the part of the app it comes from and the run id. Entries are redacted before they are
 * written. Debug entries are kept only when the person asked for detailed logs. Writing never
 * throws and never holds up the caller: a full disk or a locked file loses log lines, not work.
 * Runs older than 30 days, and all but the newest 50 runs, are removed at start. Plain Node.
 */
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { type RedactOptions, redactValue } from './redact.js';

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';
/** The part of the app an entry comes from. */
export type LogCategory = 'app' | 'window' | 'engine' | 'mcp' | 'task' | 'download' | 'ipc' | 'project' | 'activity';
/** `standard` keeps info and above; `verbose` keeps debug entries too. */
export type LogDetail = 'standard' | 'verbose';

export interface LogEntry {
  /** ISO time. */
  t: string;
  level: LogLevel;
  cat: LogCategory;
  run: string;
  event: string;
  [key: string]: unknown;
}

export interface RunInfo {
  run: string;
  /** ISO time the run started (from the file name). */
  startedAt: string;
  files: string[];
  bytes: number;
}

export interface RunLogOptions {
  dir: string;
  /** Read on every write (the person can change it while the app runs). */
  detail: () => LogDetail;
  /** Read on every write (the token can change). */
  redact: () => RedactOptions;
  run?: string;
  now?: () => Date;
  retentionDays?: number;
  maxRuns?: number;
  /** A file is closed and the next part started past this size. */
  maxFileBytes?: number;
}

/** `aulve-20261210-083012-3fa9c1.jsonl`, `aulve-20261210-083012-3fa9c1.2.jsonl`. */
const FILE = /^aulve-(\d{8})-(\d{6})-([0-9a-f]{6})(?:\.(\d+))?\.jsonl$/;
/** Longest string kept in an entry (an interpretation text, a long error). */
export const LOG_MAX_STRING = 2000;
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;

function stampOf(d: Date): string {
  return d.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
}

function isoOf(day: string, time: string): string {
  return `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}.000Z`;
}

const partOf = (name: string) => Number(FILE.exec(name)?.[4] ?? 1);

export class RunLog {
  readonly run: string;
  private readonly stamp: string;
  private part = 1;
  private bytes = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private ready: Promise<unknown> | null = null;

  constructor(private readonly o: RunLogOptions) {
    this.run = o.run ?? randomBytes(3).toString('hex');
    this.stamp = stampOf(this.now());
  }

  get dir(): string {
    return this.o.dir;
  }

  /** The file being written now. */
  get file(): string {
    return join(this.o.dir, `aulve-${this.stamp}-${this.run}${this.part > 1 ? `.${this.part}` : ''}.jsonl`);
  }

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  /** Whether entries of this level are kept now. */
  keeps(level: LogLevel): boolean {
    return level !== 'debug' || this.o.detail() === 'verbose';
  }

  /** Append an entry (redacted, strings cut). Never throws; returns null when nothing was written. */
  write(level: LogLevel, cat: LogCategory, event: string, fields: Record<string, unknown> = {}): LogEntry | null {
    if (!this.keeps(level)) return null;
    let line: string;
    let entry: LogEntry;
    try {
      entry = redactValue({ t: this.now().toISOString(), level, cat, run: this.run, event, ...fields }, { ...this.o.redact(), maxString: LOG_MAX_STRING }) as LogEntry;
      line = `${JSON.stringify(entry)}\n`;
    } catch {
      return null; // a value that cannot be written (a cycle): the entry is lost, the caller goes on
    }
    const size = Buffer.byteLength(line);
    if (this.bytes > 0 && this.bytes + size > (this.o.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES)) {
      this.part += 1;
      this.bytes = 0;
    }
    this.bytes += size;
    const file = this.file;
    this.ready ??= mkdir(this.o.dir, { recursive: true }).catch(() => undefined);
    this.queue = this.queue
      .then(() => this.ready)
      .then(() => appendFile(file, line, 'utf8'))
      .catch(() => undefined);
    return entry;
  }

  /** Wait until every write so far has been tried. */
  async flush(): Promise<void> {
    await this.queue;
  }

  /** The runs on disk, newest first. */
  async runs(): Promise<RunInfo[]> {
    let names: string[];
    try {
      names = await readdir(this.o.dir);
    } catch {
      return [];
    }
    const byRun = new Map<string, RunInfo>();
    for (const name of names) {
      const m = FILE.exec(name);
      if (!m) continue;
      const run = m[3]!;
      const info = byRun.get(run) ?? { run, startedAt: isoOf(m[1]!, m[2]!), files: [], bytes: 0 };
      info.files.push(name);
      info.bytes += await stat(join(this.o.dir, name))
        .then((s) => s.size)
        .catch(() => 0);
      byRun.set(run, info);
    }
    for (const info of byRun.values()) info.files.sort((a, b) => partOf(a) - partOf(b));
    return [...byRun.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || (a.run === this.run ? -1 : b.run === this.run ? 1 : 0));
  }

  /** Entries, oldest first: of some runs, or between two times (or both). Lines cut by a crash are skipped. */
  async read(filter: { runs?: readonly string[]; from?: string; to?: string } = {}): Promise<LogEntry[]> {
    await this.flush();
    const runs = (await this.runs()).filter((r) => !filter.runs || filter.runs.includes(r.run));
    const out: LogEntry[] = [];
    for (const r of runs) {
      if (filter.to && r.startedAt > filter.to) continue;
      for (const name of r.files) {
        const text = await readFile(join(this.o.dir, name), 'utf8').catch(() => '');
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          let entry: LogEntry;
          try {
            entry = JSON.parse(line) as LogEntry;
          } catch {
            continue;
          }
          if (filter.from && entry.t < filter.from) continue;
          if (filter.to && entry.t > filter.to) continue;
          out.push(entry);
        }
      }
    }
    return out.sort((a, b) => a.t.localeCompare(b.t));
  }

  /** Remove runs older than the retention period and all but the newest runs (never this run). */
  async prune(): Promise<void> {
    const oldest = new Date(this.now().getTime() - (this.o.retentionDays ?? 30) * 86_400_000).toISOString();
    const runs = await this.runs();
    for (const [i, r] of runs.entries()) {
      if (r.run === this.run) continue;
      if (i < (this.o.maxRuns ?? 50) && r.startedAt >= oldest) continue;
      for (const name of r.files) await rm(join(this.o.dir, name), { force: true }).catch(() => undefined);
    }
  }
}
