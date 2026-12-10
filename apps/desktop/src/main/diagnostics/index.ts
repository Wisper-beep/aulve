/**
 * Diagnostics (docs/01-DESIGN.md section 8.5): the run log (always on), the activity history
 * (per project, on unless turned off) and the diagnostics package, and the hooks that feed them.
 * Each source is turned into a log entry and, when it is an operation, into one activity entry by
 * the one place that owns it:
 *
 * - the window's actions: `ui` (called from the IPC handlers after they succeed);
 * - MCP calls: `mcpCall` (from the endpoint's exchange; analysis tools are left to their task);
 * - analysis tasks: `task` (once per task, with its parameters and result file);
 * - project files changed outside Aulve: `observed` (from the brief and interpretation sync).
 *
 * Nothing here throws into the caller. Plain Node (Electron objects come in through the hooks).
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, relative } from 'node:path';
import type { AnalysisTask, EngineState, LogLine, OpenProject } from '../../shared/api.js';
import type { TaskLink } from '../analysis/tasks.js';
import type { McpCallEntry } from '../mcp/call-log.js';
import { type ActivityInput, ActivityLog, type ActivityResult, type ActivityTarget, paramsForHistory } from './activity.js';
import { DiagnosticExports, type ExportFacts } from './export.js';
import { type LogCategory, type LogDetail, type LogLevel, RunLog } from './log.js';
import type { RedactOptions } from './redact.js';
import { mcpActivity, mcpLogFields } from './sources.js';


export interface DiagnosticsOptions {
  logDir: string;
  facts: () => ExportFacts;
  settings: () => Record<string, unknown>;
  detail: () => LogDetail;
  activityEnabled: () => boolean;
  /** The open project's folder (MCP calls and window actions belong to it). */
  currentProject: () => string | null;
  /** How a task was started, when an agent started it. */
  taskLink: (taskId: string) => TaskLink | undefined;
  /** Whether an MCP call (by JSON-RPC id) started or joined a task (then the task is the record). */
  requestStartedTask: (rpcId: string | number) => boolean;
  /** The MCP token, never written. */
  secret: () => string;
  home?: string;
  now?: () => Date;
  run?: string;
}

const pathOf = (p: string) => p.split(/[\\/]+/).join('/');

export class Diagnostics {
  readonly log: RunLog;
  readonly activity: ActivityLog;
  readonly exports: DiagnosticExports;
  private lastEnginePhase: string | null = null;
  private readonly recordedTasks = new Set<string>();
  private readonly startedTasks = new Set<string>();

  constructor(private readonly o: DiagnosticsOptions) {
    const redact = (): RedactOptions => ({ secrets: [o.secret()], home: o.home ?? homedir() });
    this.log = new RunLog({ dir: o.logDir, detail: o.detail, redact, ...(o.run && { run: o.run }), ...(o.now && { now: o.now }) });
    this.activity = new ActivityLog({
      run: this.log.run,
      enabled: o.activityEnabled,
      redact,
      ...(o.now && { now: o.now }),
      onError: (dir, e) => this.write('warn', 'activity', 'activity-write-failed', { dir, message: e instanceof Error ? e.message : String(e) }),
    });
    this.exports = new DiagnosticExports({ log: this.log, activity: this.activity, facts: o.facts, settings: o.settings, redact });
  }

  /** Remove old runs and note the start (with the versions). */
  async init(): Promise<void> {
    await this.log.prune().catch(() => undefined);
    const f = this.o.facts();
    this.app('start', { aulve: f.aulve, platform: f.platform, arch: f.arch, electron: f.electron, node: f.node, detail: this.o.detail(), activity: this.o.activityEnabled() });
  }

  private write(level: LogLevel, cat: LogCategory, event: string, fields: Record<string, unknown> = {}): void {
    try {
      this.log.write(level, cat, event, fields);
    } catch {
      // the log never breaks the work it describes
    }
  }

  private record(projectDir: string | null, input: ActivityInput, once?: string): void {
    if (!projectDir) return;
    try {
      this.activity.record(projectDir, input, once);
    } catch {
      // the history never breaks the work it describes
    }
  }

  app(event: string, fields: Record<string, unknown> = {}, level: LogLevel = 'info'): void {
    this.write(level, 'app', event, fields);
  }

  window(event: string, fields: Record<string, unknown> = {}, level: LogLevel = 'warn'): void {
    this.write(level, 'window', event, fields);
  }

  /** The engine's and uv's output lines (tracebacks included). */
  engineLog(line: LogLine): void {
    this.write(/error|traceback|exception/i.test(line.text) ? 'warn' : 'info', 'engine', 'output', { source: line.source, text: line.text });
  }

  engineState(s: EngineState): void {
    if (s.phase === this.lastEnginePhase && !s.error) return;
    this.lastEnginePhase = s.phase;
    this.write(s.error ? 'error' : 'info', 'engine', 'state', {
      phase: s.phase,
      ...(s.health && { engine: s.health.version, python: s.health.python }),
      ...(s.startupMs !== undefined && { startupMs: s.startupMs }),
      ...(s.error && { error: s.error }),
    });
  }

  /** A task's start (debug) and end (info); the end is also the activity entry of the analysis. */
  task(t: AnalysisTask): void {
    const ended = t.state === 'done' || t.state === 'failed' || t.state === 'cancelled';
    if (!ended) {
      if (!this.startedTasks.has(t.taskId)) {
        this.startedTasks.add(t.taskId);
        this.write('debug', 'task', 'started', { task: t.taskId, kind: t.kind, media: t.meta.media, source: t.meta.source, params: t.params });
      }
      return;
    }
    if (this.recordedTasks.has(t.taskId)) return;
    this.recordedTasks.add(t.taskId);
    const link = this.o.taskLink(t.taskId);
    const durationMs = t.startedAt && t.finishedAt ? t.finishedAt - t.startedAt : undefined;
    this.write(t.state === 'failed' ? 'warn' : 'info', 'task', t.state, {
      task: t.taskId,
      kind: t.kind,
      media: t.meta.media,
      source: t.meta.source,
      cached: t.cached,
      ...(link?.request !== undefined && { request: link.request }),
      ...(durationMs !== undefined && { durationMs }),
      ...(t.error && { error: t.error }),
    });
    if (this.o.activityEnabled()) void this.recordTask(t, link, durationMs);
  }

  private async recordTask(t: AnalysisTask, link: TaskLink | undefined, durationMs: number | undefined): Promise<void> {
    const dir = t.meta.project;
    if (!dir) return;
    let result: { file: string; sha256: string | null } | undefined;
    if (t.state === 'done' && t.result?.file) {
      const rel = isAbsolute(t.result.file) ? relative(dir, t.result.file) : t.result.file;
      const sha256 = await readFile(isAbsolute(t.result.file) ? t.result.file : `${dir}/${t.result.file}`)
        .then((b) => createHash('sha256').update(b).digest('hex'))
        .catch(() => null);
      result = { file: pathOf(rel), sha256 };
    }
    const agent = t.meta.source === 'agent';
    // compare: the engine gets the replica's file; the history keeps its media id.
    const params = paramsForHistory(t.params);
    const other = typeof t.params.otherLabel === 'string' ? t.params.otherLabel.replace(/@$/, '') : undefined;
    if (other) params.other = other;
    const target: ActivityTarget = { ...(t.meta.media && { media: t.meta.media }), ...(other && { other }), task: t.taskId };
    const outcome: ActivityResult = t.state === 'done' ? 'ok' : t.state === 'failed' ? 'failed' : 'cancelled';
    this.record(dir, {
      actor: agent ? { kind: 'agent', ...(link?.client && { client: link.client }) } : { kind: 'person' },
      via: agent ? 'mcp' : 'ui',
      action: 'analysis.run',
      target,
      result: outcome,
      ...(t.error && { error: { code: t.error.code } }),
      ...(link?.request !== undefined && { request: link.request }),
      analysis: { kind: t.kind, params, cached: t.cached, ...(result && { result }), ...(durationMs !== undefined && { durationMs }) },
    });
  }

  project(p: OpenProject | null): void {
    if (!p) return void this.write('info', 'project', 'closed');
    this.write('info', 'project', 'opened', { dir: p.dir, media: p.manifest.media.length });
  }

  /** An error the window was given back (code and message, redacted). */
  ipcError(channel: string, error: { code: string; message: string }): void {
    this.write('warn', 'ipc', 'error', { channel, code: error.code, message: error.message });
  }

  /** A window action that changed the open project, after it succeeded. */
  ui(action: string, target?: ActivityTarget, extra: { result?: ActivityResult; error?: { code: string }; detail?: ActivityInput['detail']; dir?: string } = {}): void {
    const { dir, ...rest } = extra;
    this.record(dir ?? this.o.currentProject(), { actor: { kind: 'person' }, via: 'ui', action, ...(target && { target }), result: 'ok', ...rest });
  }

  /** A change Aulve saw in a project file (who made it is not known). `once`: kept once per run. */
  observed(projectDir: string, action: string, target: ActivityTarget, result: ActivityResult, once: string, code?: string): void {
    this.write(result === 'rejected' ? 'warn' : 'info', 'project', action, { dir: projectDir, ...target, result, ...(code && { code }) });
    this.record(projectDir, { actor: { kind: 'external' }, via: 'file', action, target, result, ...(code && { error: { code } }) }, once);
  }

  mcpCall(e: McpCallEntry): void {
    const verbose = this.o.detail() === 'verbose';
    this.write(e.ok ? 'info' : 'warn', 'mcp', e.kind, mcpLogFields(e, verbose));
    const a = mcpActivity(e);
    if (!a) return;
    if (a.analysisTool && e.rpcId !== undefined && this.o.requestStartedTask(e.rpcId)) return;
    this.record(this.o.currentProject(), a.input, a.once);
  }

  mcpRejected(status: number, reason: string): void {
    this.write('warn', 'mcp', 'rejected', { httpStatus: status, reason });
  }

  async flush(): Promise<void> {
    await this.activity.flush().catch(() => undefined);
    await this.log.flush().catch(() => undefined);
  }
}
