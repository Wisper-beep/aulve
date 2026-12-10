import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AnalysisTask, OpenProject } from '../src/shared/api.js';
import { AnalysisTasks } from '../src/main/analysis/tasks.js';
import { FakeTaskEngine } from './fake-task-engine.js';

const project = (dir: string): OpenProject => ({ dir, manifest: { schema: 'aulve.project/1', name: 'p', media: [{ id: 'm1', path: 'media/a.webm' }, { id: 'm2', path: '/elsewhere/b.webm' }] } as never });
const P = project(resolve('/work', 'p 一'));
const Q = project(resolve('/work', 'q'));

let engine: FakeTaskEngine;
let tasks: AnalysisTasks;
let updates: AnalysisTask[];

beforeEach(() => {
  engine = new FakeTaskEngine();
  tasks = new AnalysisTasks(engine);
  updates = [];
  tasks.onUpdate((t) => updates.push(t));
});

describe('AnalysisTasks', () => {
  it('starts a task on the media file, with the analysis folder and who asked', async () => {
    const t = await tasks.start(P, { media: 'm1', kind: 'debug.wait', params: { steps: 3 } }, 'agent');
    expect(engine.calls[0]).toEqual({
      method: 'task.start',
      params: { kind: 'debug.wait', path: join(P.dir, 'media', 'a.webm'), outDir: join(P.dir, 'analysis', 'm1'), params: { steps: 3 }, meta: { project: P.dir, media: 'm1', source: 'agent' } },
    });
    expect(t.state).toBe('queued');
    expect(updates.map((u) => u.taskId)).toEqual([t.taskId]);
    await expect(tasks.start(P, { media: 'm9', kind: 'debug.wait' }, 'app')).rejects.toMatchObject({ code: 'E_UNKNOWN_MEDIA' });
    await expect(tasks.start(P, { media: 'm1', kind: 'nope' }, 'app')).rejects.toMatchObject({ code: 'E_TASK_UNKNOWN_KIND' });
  });

  it('ties a task started over MCP to the call and the client, and answers once whether a call started one', async () => {
    const t = await tasks.start(P, { media: 'm1', kind: 'debug.wait' }, 'agent', { request: 7, client: { name: 'cli', version: '2' } });
    expect(tasks.linkOf(t.taskId)).toEqual({ request: 7, client: { name: 'cli', version: '2' } });
    expect(tasks.takeRequest(7)).toBe(true);
    expect(tasks.takeRequest(7)).toBe(false);
    expect(tasks.takeRequest(8)).toBe(false);
    const fromWindow = await tasks.start(P, { media: 'm1', kind: 'debug.wait' }, 'app');
    expect(tasks.linkOf(fromWindow.taskId)).toBeUndefined();
  });

  it('follows the engine notifications and lists tasks per project, oldest first', async () => {
    const a = await tasks.start(P, { media: 'm1', kind: 'k' }, 'app');
    const b = await tasks.start(Q, { media: 'm2', kind: 'k' }, 'app');
    const c = await tasks.start(P, { media: 'm2', kind: 'k' }, 'app');
    engine.emit(a.taskId, { state: 'running', progress: { fraction: 0.5, message: 'half' } });
    expect(tasks.get(a.taskId).progress).toEqual({ fraction: 0.5, message: 'half' });
    engine.finish(a.taskId, { cuts: 3 });
    expect(tasks.get(a.taskId).result?.summary).toEqual({ cuts: 3 });
    expect(tasks.list(P.dir).map((t) => t.taskId)).toEqual([a.taskId, c.taskId]);
    expect(tasks.list().map((t) => t.taskId)).toEqual([a.taskId, b.taskId, c.taskId]);
    expect(updates.filter((u) => u.taskId === a.taskId).map((u) => u.state)).toEqual(['queued', 'running', 'done']);
    expect(() => tasks.get('t-nope')).toThrow(expect.objectContaining({ code: 'E_TASK_NOT_FOUND' }));
  });

  it('never goes back when an answer arrives after newer notifications', async () => {
    // A cached or very fast task: the engine sends running and done before the start answer.
    engine.beforeStartAnswer = (task) => {
      engine.emit(task.taskId, { state: 'running' });
      engine.finish(task.taskId);
    };
    const t = await tasks.start(P, { media: 'm1', kind: 'k' }, 'app');
    expect(t.state).toBe('done');
    expect(tasks.get(t.taskId).state).toBe('done');
    engine.emit(t.taskId, { state: 'cancelled' }); // a finished task stays as it finished
    expect(tasks.get(t.taskId).state).toBe('done');
  });

  it('waits until a task finishes, or until the time is up or the caller gives up', async () => {
    const t = await tasks.start(P, { media: 'm1', kind: 'k' }, 'app');
    engine.emit(t.taskId, { state: 'running' });
    const quick = await tasks.wait(t.taskId, 30);
    expect(quick.state).toBe('running');

    const controller = new AbortController();
    const aborted = tasks.wait(t.taskId, 10_000, controller.signal);
    controller.abort();
    expect((await aborted).state).toBe('running');

    const waiting = tasks.wait(t.taskId, 10_000);
    setTimeout(() => engine.finish(t.taskId), 20);
    expect((await waiting).state).toBe('done');
    expect((await tasks.wait(t.taskId, 10_000)).state).toBe('done'); // already finished: at once
  });

  it('cancels through the engine, and not when already finished', async () => {
    const t = await tasks.start(P, { media: 'm1', kind: 'k' }, 'app');
    expect((await tasks.cancel(t.taskId)).state).toBe('cancelled');
    const calls = engine.calls.length;
    await tasks.cancel(t.taskId);
    expect(engine.calls.length).toBe(calls);
  });

  it('cancels the tasks of other projects when a project is opened', async () => {
    const mine = await tasks.start(P, { media: 'm1', kind: 'k' }, 'app');
    const other = await tasks.start(Q, { media: 'm1', kind: 'k' }, 'app');
    tasks.cancelOthers(P.dir);
    await new Promise((r) => setTimeout(r, 0));
    expect(tasks.get(other.taskId).state).toBe('cancelled');
    expect(tasks.get(mine.taskId).state).toBe('queued');
  });

  it('marks unfinished tasks failed when the engine stops', async () => {
    const running = await tasks.start(P, { media: 'm1', kind: 'k' }, 'app');
    const done = await tasks.start(P, { media: 'm2', kind: 'k' }, 'app');
    engine.emit(running.taskId, { state: 'running' });
    engine.finish(done.taskId);
    engine.setPhase('error');
    expect(tasks.get(running.taskId)).toMatchObject({ state: 'failed', error: { code: 'E_ENGINE_STOPPED' } });
    expect(tasks.get(done.taskId).state).toBe('done');
  });
});
