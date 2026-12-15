/**
 * Background analyses (docs/01-DESIGN.md section 7): the app's side of the engine's task runner
 * (engine/src/aulve_engine/tasks.py). Starts tasks for project media, keeps the latest snapshot of
 * each from the engine's task.update notifications, and lets the window and the MCP tools follow,
 * wait for and cancel them.
 *
 * Plain Node (no Electron imports) so it can be tested with a fake engine.
 */
import { AulveError } from '@aulve/core';
import type { AnalysisRequest, AnalysisTask, EngineState, OpenProject } from '../../shared/api.js';
import { absoluteMediaPath, analysisDir } from '../project/media-store.js';

/** What the tasks need from the engine manager. */
export interface TaskEngine {
  request<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  onNotification(listener: (method: string, params: unknown) => void): () => void;
  onState(listener: (state: EngineState) => void): () => void;
}

const KEEP = 200;
/** How long an MCP call's id is remembered as having started a task (the call's log entry comes right after). */
const REQUEST_MEMORY_MS = 10 * 60_000;

/** How an agent started a task over MCP: the call's JSON-RPC id and the client (docs/01-DESIGN.md section 8.5). */
export interface TaskLink {
  request?: string | number;
  client?: { name: string; version?: string };
}
const RANK: Record<AnalysisTask['state'], number> = { queued: 0, running: 1, done: 2, failed: 2, cancelled: 2 };

export const isFinished = (t: AnalysisTask): boolean => RANK[t.state] === 2;

export class AnalysisTasks {
  private readonly tasks = new Map<string, AnalysisTask>();
  private readonly listeners = new Set<(task: AnalysisTask) => void>();
  private readonly links = new Map<string, TaskLink>();
  private readonly requests = new Map<string | number, number>();
  /** Tasks the app runs itself (renders): how to cancel each. */
  private readonly local = new Map<string, () => void>();

  constructor(private readonly engine: TaskEngine) {
    engine.onNotification((method, params) => {
      if (method === 'task.update' && params && typeof params === 'object' && 'taskId' in params) this.update(params as AnalysisTask);
    });
    engine.onState((state) => {
      if (state.phase !== 'ready') this.engineGone();
    });
  }

  onUpdate(listener: (task: AnalysisTask) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Start (or join, or take from the cache) an analysis of one media of the project. `link` ties a
   * task started over MCP to the call that started it (the activity history records the task once).
   */
  async start(project: OpenProject, request: AnalysisRequest, source: 'app' | 'agent', link?: TaskLink): Promise<AnalysisTask> {
    const ref = project.manifest.media.find((m) => m.id === request.media);
    if (!ref) throw new AulveError('E_UNKNOWN_MEDIA', `No media "${request.media}" in this project`, 'aulve_list_media lists the media ids.');
    const params = { ...(request.params ?? {}) };
    if (request.kind === 'compare') Object.assign(params, replicaParams(project, params.other));
    const snapshot = await this.engine.request<AnalysisTask>(
      'task.start',
      {
        kind: request.kind,
        path: absoluteMediaPath(project.dir, ref),
        outDir: analysisDir(project.dir, ref.id),
        params,
        meta: { project: project.dir, media: ref.id, source },
      },
      60_000,
    );
    if (link) {
      if (!this.links.has(snapshot.taskId)) this.links.set(snapshot.taskId, link);
      if (link.request !== undefined) this.requests.set(link.request, Date.now());
    }
    this.update(snapshot);
    return this.tasks.get(snapshot.taskId) ?? snapshot;
  }

  /** An analysis of a file that is not project media (a finished render); its results go to `outDir`. */
  async startFile(args: { kind: string; path: string; outDir: string; meta: Record<string, unknown>; params?: Record<string, unknown> }): Promise<AnalysisTask> {
    const snapshot = await this.engine.request<AnalysisTask>('task.start', { kind: args.kind, path: args.path, outDir: args.outDir, params: args.params ?? {}, meta: args.meta }, 60_000);
    this.update(snapshot);
    return this.tasks.get(snapshot.taskId) ?? snapshot;
  }

  /**
   * A task the app runs itself rather than the engine (a render): listed, followed and cancelled
   * like the engine's. The caller reports every change with `updateLocal`.
   */
  addLocal(task: AnalysisTask, cancel: () => void, link?: TaskLink): void {
    this.local.set(task.taskId, cancel);
    if (link) {
      this.links.set(task.taskId, link);
      if (link.request !== undefined) this.requests.set(link.request, Date.now());
    }
    this.update(task);
  }

  updateLocal(task: AnalysisTask): void {
    this.update(task);
    if (isFinished(task)) this.local.delete(task.taskId);
  }

  /** How an agent started the task, if one did. */
  linkOf(taskId: string): TaskLink | undefined {
    return this.links.get(taskId);
  }

  /** Whether an MCP call (by JSON-RPC id) started or joined a task lately; the answer is given once. */
  takeRequest(rpcId: string | number): boolean {
    const at = this.requests.get(rpcId);
    this.requests.delete(rpcId);
    const now = Date.now();
    for (const [id, t] of this.requests) if (now - t > REQUEST_MEMORY_MS) this.requests.delete(id);
    return at !== undefined && now - at <= REQUEST_MEMORY_MS;
  }

  get(taskId: string): AnalysisTask {
    const task = this.tasks.get(taskId);
    if (!task) throw new AulveError('E_TASK_NOT_FOUND', `No task "${taskId}"`, 'Tasks are forgotten when Aulve or its engine restarts; start the analysis again (results are cached).');
    return task;
  }

  /** Tasks, oldest first; only those of `projectDir` when given. */
  list(projectDir?: string): AnalysisTask[] {
    const all = [...this.tasks.values()];
    return projectDir === undefined ? all : all.filter((t) => t.meta.project === projectDir);
  }

  /** Cancel a task; resolves once it has stopped (a running task stops at its next progress report), or after 5 s. */
  async cancel(taskId: string): Promise<AnalysisTask> {
    const task = this.get(taskId);
    if (isFinished(task)) return task;
    const local = this.local.get(taskId);
    if (local) local();
    else this.update(await this.engine.request<AnalysisTask>('task.cancel', { taskId }, 10_000));
    return this.wait(taskId, 5_000);
  }

  /** Cancel the unfinished tasks that do not belong to `projectDir` (another project was opened). */
  cancelOthers(projectDir: string | null): void {
    for (const t of this.tasks.values()) {
      if (!isFinished(t) && t.meta.project !== projectDir) void this.cancel(t.taskId).catch(() => undefined);
    }
  }

  /** The task once it has finished, or as it is after `ms` (or when `signal` aborts). */
  wait(taskId: string, ms: number, signal?: AbortSignal): Promise<AnalysisTask> {
    const task = this.get(taskId);
    if (isFinished(task) || ms <= 0 || signal?.aborted) return Promise.resolve(task);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        off();
        signal?.removeEventListener('abort', done);
        resolve(this.get(taskId));
      };
      const timer = setTimeout(done, ms);
      const off = this.onUpdate((t) => {
        if (t.taskId === taskId && isFinished(t)) done();
      });
      signal?.addEventListener('abort', done);
    });
  }

  private update(next: AnalysisTask): void {
    const prev = this.tasks.get(next.taskId);
    // Notifications and the start/cancel answers can arrive out of order; never go back.
    if (prev && (RANK[next.state] < RANK[prev.state] || (isFinished(prev) && prev.state !== next.state))) return;
    this.tasks.set(next.taskId, next); // an existing key keeps its place: the list stays oldest first
    const finished = [...this.tasks.values()].filter(isFinished);
    for (const old of finished.slice(0, Math.max(0, finished.length - KEEP))) {
      this.tasks.delete(old.taskId);
      this.links.delete(old.taskId);
    }
    for (const l of this.listeners) l(next);
  }

  private engineGone(): void {
    for (const t of [...this.tasks.values()]) {
      if (isFinished(t) || this.local.has(t.taskId)) continue; // the app's own tasks notice by themselves
      this.update({
        ...t,
        state: 'failed',
        finishedAt: Date.now(),
        error: { code: 'E_ENGINE_STOPPED', message: 'The analysis engine stopped before the task finished', hint: 'Start the analysis again once the engine is ready; finished results are cached.' },
      });
    }
  }
}

/** compare names its replica by media id; the engine gets its file, cache folder and content fingerprint. */
function replicaParams(project: OpenProject, other: unknown): Record<string, string> {
  const ref = typeof other === 'string' ? project.manifest.media.find((m) => m.id === other) : undefined;
  if (!ref) throw new AulveError('E_UNKNOWN_MEDIA', `compare needs other: the media id of the replica (got ${JSON.stringify(other ?? null)})`, 'aulve_list_media lists the media ids.');
  if (!ref.fingerprint) throw new AulveError('E_MEDIA_NOT_PROBED', `Media "${ref.id}" has no fingerprint yet`, 'Open it in Aulve once so it is probed, then compare again.');
  return { other: absoluteMediaPath(project.dir, ref), otherFp: ref.fingerprint, otherDir: analysisDir(project.dir, ref.id), otherLabel: `${ref.id}@` };
}
