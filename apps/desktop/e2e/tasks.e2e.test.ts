/**
 * End-to-end: background analyses with the real engine. A slow, resumable test analysis
 * (debug.wait, registered by AULVE_ENGINE_DEBUG) shows its progress in the status bar, is
 * cancelled from there, resumes where it stopped, comes from the cache the second time, and is
 * followed and cancelled by an MCP client while the engine keeps answering other requests.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AnalysisTask, McpState } from '../src/shared/api.js';
import { type Session, canRunE2e, captureFailure, outDir, startSession, waitFor } from './harness.js';
import { join } from 'node:path';

let session: Session;
let page: Page;
let client: Client;

async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as { isError?: boolean; content: Array<{ text: string }> };
  if (r.isError) throw new Error(r.content[0]?.text);
  return JSON.parse(r.content[0]!.text) as T;
}

async function start(params: Record<string, unknown>): Promise<AnalysisTask> {
  const r = await session.api((a, p) => a.analysis.start({ media: 'm1', kind: 'debug.wait', params: p as Record<string, unknown> }), params);
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

const taskState = (id: string) => session.api((a, taskId) => a.analysis.list().then((l) => l.find((t) => t.taskId === taskId) ?? null), id);

describe.skipIf(!canRunE2e)('analysis tasks e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('分析任务 项目', ['cfr30.webm']);
    page = session.page;
    const state = await waitFor('MCP listening', () => session.api((a) => a.mcp.state()), (s: McpState) => s.phase === 'listening');
    const copied = await session.api((a) => a.mcp.copySetup('json'));
    if (!copied.ok) throw new Error(JSON.stringify(copied));
    const config = JSON.parse(await session.app.evaluate(({ clipboard }) => clipboard.readText())) as { mcpServers: { aulve: { headers: { Authorization: string } } } };
    client = new Client({ name: 'aulve-e2e', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(state.url!), { requestInit: { headers: { Authorization: config.mcpServers.aulve.headers.Authorization } } }));
  });

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await session?.close();
  });

  afterEach(async (ctx) => {
    if (ctx.task.result?.state === 'fail') await captureFailure(page, ctx.task.name);
  });

  it('shows progress in the status bar, cancels from there and resumes where it stopped', async () => {
    const params = { seconds: 6, steps: 60 };
    const task = await start(params);
    const status = page.getByTestId('task-status');
    await waitFor('status bar shows the running task', () => status.getAttribute('data-active'), (v) => v === '1');
    await waitFor('some progress', () => taskState(task.taskId), (t) => (t?.progress.fraction ?? 0) >= 0.2);

    // The engine still answers other requests while the task runs.
    const probe = await call<{ media: string; frameCount: number }>('aulve_probe', { media: 'm1' });
    expect(probe).toMatchObject({ media: 'm1', frameCount: 90 });

    await status.click();
    const item = page.getByTestId(`task-item-${task.taskId}`);
    await item.waitFor();
    await expect(item.textContent()).resolves.toMatch(/测试任务|Test task/);
    await page.screenshot({ path: join(outDir, 'tasks-running.png') });
    await page.getByTestId(`task-cancel-${task.taskId}`).click();
    await waitFor('cancelled', () => item.getAttribute('data-state'), (s) => s === 'cancelled');
    await waitFor('nothing running', () => status.getAttribute('data-active'), (v) => v === '0');

    // Started again: continues from the partial work the cancelled run left behind.
    const again = await start(params);
    const done = await waitFor('second run done', () => taskState(again.taskId), (t) => t?.state === 'done', 60_000);
    const resumedFrom = Number(done!.result!.summary.resumedFrom);
    expect(resumedFrom).toBeGreaterThanOrEqual(12);
    expect(resumedFrom).toBeLessThan(60);
    const file = done!.result!.file;
    expect(file.startsWith(join(session.projectDir, 'analysis', 'm1'))).toBe(true);
    const saved = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(saved).indexOf('summary')).toBeLessThan(Object.keys(saved).indexOf('note'));

    // Third time: straight from the cache.
    const cached = await start(params);
    expect(cached).toMatchObject({ state: 'done', cached: true });
    expect(cached.result!.file).toBe(file);

    await page.getByTestId('task-clear').click();
    await waitFor('finished tasks cleared', () => status.count(), (n) => n === 0);
    await page.keyboard.press('Escape');
  });

  it('lets an MCP client follow, wait for and cancel a task', async () => {
    const slow = await start({ seconds: 30, steps: 300 });
    const listed = await call<{ tasks: Array<{ task_id: string; state: string }> }>('aulve_task_status');
    expect(listed.tasks.some((t) => t.task_id === slow.taskId)).toBe(true);
    const waited = await call<{ state: string; next: string }>('aulve_task_status', { task_id: slow.taskId, wait_seconds: 1 });
    expect(['queued', 'running']).toContain(waited.state);
    expect(waited.next).toContain('wait_seconds');
    expect(await call('aulve_cancel_task', { task_id: slow.taskId })).toMatchObject({ state: 'cancelled' });
    await waitFor('the window hears of it', () => taskState(slow.taskId), (t) => t?.state === 'cancelled');

    const quick = await start({ seconds: 0.5, steps: 5 });
    const done = await call<{ state: string; result: { summary: { steps: number } } }>('aulve_task_status', { task_id: quick.taskId, wait_seconds: 30 });
    expect(done).toMatchObject({ state: 'done', result: { summary: { steps: 5 } } });
    expect(existsSync(join(session.projectDir, 'analysis', 'm1'))).toBe(true);
  });
});
