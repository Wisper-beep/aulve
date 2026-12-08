/** An in-memory stand-in for the engine's task runner (engine/src/aulve_engine/tasks.py). */
import { AulveError } from '@aulve/core';
import type { AnalysisTask, EngineState } from '../src/shared/api.js';
import type { TaskEngine } from '../src/main/analysis/tasks.js';

export class FakeTaskEngine implements TaskEngine {
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  readonly tasks = new Map<string, AnalysisTask>();
  private readonly notes = new Set<(method: string, params: unknown) => void>();
  private readonly states = new Set<(state: EngineState) => void>();
  private n = 0;
  /** Runs before task.start answers, e.g. to send notifications ahead of the answer. */
  beforeStartAnswer: ((task: AnalysisTask) => void) | null = null;

  async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ method, params });
    if (method === 'task.start') {
      if (params.kind === 'nope') throw new AulveError('E_TASK_UNKNOWN_KIND', "No analysis called 'nope'", 'Available: debug.wait.');
      const task: AnalysisTask = {
        taskId: `t-${String(++this.n).padStart(8, '0')}`,
        kind: String(params.kind),
        title: String(params.kind),
        params: (params.params as Record<string, unknown>) ?? {},
        meta: (params.meta as AnalysisTask['meta']) ?? {},
        state: 'queued',
        progress: { fraction: null, message: null },
        cached: false,
        createdAt: Date.now(),
        startedAt: null,
        finishedAt: null,
      };
      this.tasks.set(task.taskId, task);
      const answer = structuredClone(task);
      this.beforeStartAnswer?.(task);
      return answer as T;
    }
    if (method === 'task.cancel') {
      const task = this.tasks.get(String(params.taskId));
      if (!task) throw new AulveError('E_TASK_NOT_FOUND', 'no such task');
      if (task.state === 'queued' || task.state === 'running') this.emit(task.taskId, { state: 'cancelled', finishedAt: Date.now() });
      return structuredClone(this.tasks.get(task.taskId)) as T;
    }
    throw new AulveError('E_ENGINE_RPC', `fake engine: ${method}`);
  }

  /** Change a task and send task.update, as the engine does. */
  emit(taskId: string, patch: Partial<AnalysisTask>): AnalysisTask {
    const task = { ...this.tasks.get(taskId)!, ...patch };
    this.tasks.set(taskId, task);
    for (const l of this.notes) l('task.update', structuredClone(task));
    return task;
  }

  finish(taskId: string, summary: Record<string, unknown> = { ok: true }): AnalysisTask {
    return this.emit(taskId, { state: 'done', finishedAt: Date.now(), progress: { fraction: 1, message: null }, result: { summary, file: `/analysis/${taskId}.json`, files: {} } });
  }

  setPhase(phase: EngineState['phase']): void {
    for (const l of this.states) l({ phase } as EngineState);
  }

  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.notes.add(listener);
    return () => this.notes.delete(listener);
  }

  onState(listener: (state: EngineState) => void): () => void {
    this.states.add(listener);
    return () => this.states.delete(listener);
  }
}
