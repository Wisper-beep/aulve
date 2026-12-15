/**
 * Activity history (docs/01-DESIGN.md section 8.5): what happened inside Aulve in a project, who
 * did it and how it ended, one JSON line per operation in `<project>/.aulve/activity/<YYYY-MM>.jsonl`
 * (UTC months). On by default; the person can turn it off and clear it. It names objects by id and
 * never copies their content (no brief intent, no note text): the project files hold that.
 *
 * Who: the person (through the window), an agent (over MCP, with the name its client gave) or
 * "external" (a change Aulve saw in a project file; Aulve does not know who made it). What happens
 * in the agent's harness (its chat, plans and commands) is outside what Aulve can see. This is
 * not an audit of the agent and not an undo history.
 *
 * Each operation is recorded once, by the one place that owns it (see section 8.5): reads repeated
 * within 30 seconds are kept once (the run log has every call), and the same outside change is
 * kept once per run. Writing never throws and never holds up the operation. Plain Node.
 */
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type RedactOptions, redactValue } from './redact.js';

export const ACTIVITY_DIR = join('.aulve', 'activity');
const READ_REPEAT_MS = 30_000;

export type ActorKind = 'person' | 'agent' | 'external';
export type ActivityVia = 'ui' | 'mcp' | 'file';
export type ActivityResult = 'ok' | 'error' | 'failed' | 'cancelled' | 'restored' | 'rejected';

export interface ActivityActor {
  kind: ActorKind;
  /** The MCP client's own name and version, for agents. */
  client?: { name: string; version?: string };
}

export interface ActivityTarget {
  media?: string;
  /** The second media of a comparison. */
  other?: string;
  brief?: string;
  annotation?: string;
  /** A piece (templates/<id>). */
  piece?: string;
  task?: string;
  /** A project-relative file (an analysis result, a resource). */
  file?: string;
  /** A frame address or range. */
  at?: string;
  count?: number;
}

/** An analysis as it was run: enough to find its result again or to run it once more. */
export interface ActivityAnalysis {
  kind: string;
  /** Every parameter, defaults included (file paths left out). */
  params: Record<string, unknown>;
  cached: boolean;
  /** The result file (project-relative, versioned) and its sha256 when it finished. */
  result?: { file: string; sha256: string | null };
  durationMs?: number;
}

export interface ActivityEntry {
  v: 1;
  /** ISO time. */
  t: string;
  id: string;
  /** The run of the app (the run log of that run has the technical detail). */
  run: string;
  actor: ActivityActor;
  via: ActivityVia;
  /** `brief.send`, `annotation.add`, `analysis.run`, `interpretation.write`, ... */
  action: string;
  target?: ActivityTarget;
  result: ActivityResult;
  error?: { code: string };
  /** The JSON-RPC id of the MCP call, to find it in the run log. */
  request?: string | number;
  analysis?: ActivityAnalysis;
  /** Small facts (field names, modes, a host name), never free text. */
  detail?: Record<string, string | number | boolean | string[]>;
}

export type ActivityInput = Omit<ActivityEntry, 'v' | 't' | 'id' | 'run'>;

export interface ActivityLogOptions {
  run: string;
  /** Read on every record (the person can turn it off at any time). */
  enabled: () => boolean;
  redact: () => RedactOptions;
  now?: () => Date;
  /** Told once per project when a write fails (the run log notes it). */
  onError?: (projectDir: string, error: unknown) => void;
}

const isRead = (action: string) => action.endsWith('.read') || action.endsWith('.list');

export class ActivityLog {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly lastRead = new Map<string, number>();
  private readonly seen = new Set<string>();
  private readonly failed = new Set<string>();

  constructor(private readonly o: ActivityLogOptions) {}

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  folder(projectDir: string): string {
    return join(projectDir, ACTIVITY_DIR);
  }

  /**
   * Record an operation in a project. `once` is a key for outside changes: the same key is kept
   * once per run. Returns the entry, or null when it was not recorded (off, a repeat, unwritable).
   */
  record(projectDir: string, input: ActivityInput, once?: string): ActivityEntry | null {
    if (!this.o.enabled()) return null;
    const now = this.now();
    if (once !== undefined) {
      const key = `${projectDir}\n${once}`;
      if (this.seen.has(key)) return null;
      this.seen.add(key);
    }
    if (isRead(input.action) && input.result === 'ok') {
      const key = [projectDir, input.actor.kind, input.actor.client?.name ?? '', input.action, JSON.stringify(input.target ?? {})].join('\n');
      const last = this.lastRead.get(key);
      if (last !== undefined && now.getTime() - last < READ_REPEAT_MS) return null;
      this.lastRead.set(key, now.getTime());
    }
    let entry: ActivityEntry;
    let line: string;
    try {
      entry = redactValue({ v: 1, t: now.toISOString(), id: `${now.getTime().toString(36)}-${randomBytes(3).toString('hex')}`, run: this.o.run, ...input }, this.o.redact()) as ActivityEntry;
      line = `${JSON.stringify(entry)}\n`;
    } catch {
      return null;
    }
    const dir = this.folder(projectDir);
    const file = join(dir, `${entry.t.slice(0, 7)}.jsonl`);
    this.queue = this.queue
      .then(() => mkdir(dir, { recursive: true }))
      .then(() => appendFile(file, line, 'utf8'))
      .catch((e: unknown) => {
        if (this.failed.has(projectDir)) return;
        this.failed.add(projectDir);
        this.o.onError?.(projectDir, e);
      });
    return entry;
  }

  /** Wait until every record so far has been tried. */
  async flush(): Promise<void> {
    await this.queue;
  }

  /** A project's entries, oldest first, between two times when given. */
  async read(projectDir: string, filter: { from?: string; to?: string } = {}): Promise<ActivityEntry[]> {
    await this.flush();
    const dir = this.folder(projectDir);
    let names: string[];
    try {
      names = (await readdir(dir)).filter((n) => /^\d{4}-\d{2}\.jsonl$/.test(n)).sort();
    } catch {
      return [];
    }
    const out: ActivityEntry[] = [];
    for (const name of names) {
      if (filter.from && name.slice(0, 7) < filter.from.slice(0, 7)) continue;
      if (filter.to && name.slice(0, 7) > filter.to.slice(0, 7)) continue;
      const text = await readFile(join(dir, name), 'utf8').catch(() => '');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as ActivityEntry;
          if (filter.from && e.t < filter.from) continue;
          if (filter.to && e.t > filter.to) continue;
          out.push(e);
        } catch {
          // a line cut by a crash
        }
      }
    }
    return out.sort((a, b) => a.t.localeCompare(b.t));
  }

  /** Remove a project's whole history. */
  async clear(projectDir: string): Promise<void> {
    await this.flush();
    await rm(this.folder(projectDir), { recursive: true, force: true });
    for (const key of [...this.lastRead.keys()]) if (key.startsWith(`${projectDir}\n`)) this.lastRead.delete(key);
  }
}

const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;

/** Analysis parameters without file paths (a replica's path stays out of the history). */
export function paramsForHistory(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === 'string' && ABSOLUTE.test(v)) continue;
    out[k] = v;
  }
  return out;
}
