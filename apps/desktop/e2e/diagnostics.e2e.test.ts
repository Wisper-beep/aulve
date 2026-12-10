/**
 * End-to-end: the run log, the activity history and the diagnostics package, with the real engine
 * and a real MCP client. Nothing has to be started first: an agent's calls and the person's actions
 * land in the project's activity history once each (an analysis by its task, with its result file),
 * a change made to a brief file outside Aulve is recorded as an outside change, the run log has every
 * call without the token, and the help menu turns the history off and on, clears it, sets the log
 * detail and exports a diagnostics package the person looks through first.
 */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { McpState } from '../src/shared/api.js';
import { type Session, canRunE2e, captureFailure, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
let client: Client;
let token: string;

const shot = (name: string) => join(outDir, `${name}${process.env.AULVE_E2E_WINDOW ? `-${process.env.AULVE_E2E_WINDOW}` : ''}.png`);

function unzip(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const method = buf.readUInt16LE(at + 8);
    const packed = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const extra = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString('utf8');
    const body = buf.subarray(at + 30 + nameLen + extra, at + 30 + nameLen + extra + packed);
    out.set(name, (method === 8 ? inflateRawSync(body) : body).toString('utf8'));
    at += 30 + nameLen + extra + packed;
  }
  return out;
}

interface Entry {
  actor: { kind: string; client?: { name: string; version?: string } };
  via: string;
  action: string;
  result: string;
  target?: Record<string, unknown>;
  request?: string | number;
  error?: { code: string };
  analysis?: { kind: string; params: Record<string, unknown>; result?: { file: string; sha256: string | null } };
}

async function activity(): Promise<Entry[]> {
  const dir = join(session.projectDir, '.aulve', 'activity');
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: Entry[] = [];
  for (const n of names.sort()) {
    for (const line of (await readFile(join(dir, n), 'utf8')).split('\n')) if (line.trim()) out.push(JSON.parse(line) as Entry);
  }
  return out;
}

/** Click an item of the help menu (a switch leaves the menu open: open it only when it is closed). */
async function menu(item: string) {
  if (!(await page.getByTestId(item).isVisible())) await page.getByTestId('cmd-help').click();
  await page.getByTestId(item).click();
}

describe.skipIf(!canRunE2e)('diagnostics e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('诊断 项目', ['scan-30.webm'], ['scan-30.webm']);
    page = session.page;
    // The e2e user data folder is shared between suites: start from the defaults.
    await session.api((a) => a.settings.update({ logging: { detail: 'standard' }, activity: { enabled: true } }));
    const state = await waitFor('MCP listening', () => session.api((a) => a.mcp.state()), (s: McpState) => s.phase === 'listening');
    const copied = await session.api((a) => a.mcp.copySetup('json'));
    if (!copied.ok) throw new Error(JSON.stringify(copied));
    const config = JSON.parse(await session.app.evaluate(({ clipboard }) => clipboard.readText())) as { mcpServers: { aulve: { headers: { Authorization: string } } } };
    token = config.mcpServers.aulve.headers.Authorization.replace(/^Bearer\s+/, '');
    client = new Client({ name: 'e2e-client', version: '2.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(state.url!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  });

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await session?.api((a) => a.settings.update({ logging: { detail: 'standard' }, activity: { enabled: true } })).catch(() => undefined);
    await session?.close();
  });

  afterEach(async (ctx) => {
    if (ctx.task.result?.state === 'fail') await captureFailure(page, ctx.task.name);
  });

  it('records the agent and the person once each, an analysis by its task, and outside changes, without starting anything', async () => {
    await client.callTool({ name: 'aulve_get_selection', arguments: {} });
    const failed = (await client.callTool({ name: 'aulve_get_brief', arguments: { id: 'b-9999' } })) as { isError?: boolean };
    expect(failed.isError).toBe(true);
    const sheet = (await client.callTool({ name: 'aulve_frames', arguments: { media: 'm1', pick: 'even', count: 4 } }, undefined, { timeout: 120_000 })) as { isError?: boolean };
    expect(sheet.isError ?? false).toBe(false);
    // The person: a brief made and sent in the window.
    const created = await session.api((a) => a.briefs.create({ title: '诊断', goal: 'fix', sources: [{ media: 'm1', range: '0s..1s' }], intent: '这句话不进历史' }));
    if (!created.ok) throw new Error(JSON.stringify(created));
    await session.api((a) => a.briefs.send('b-0001'));

    const entries = await waitFor('activity recorded', activity, (es) => es.some((e) => e.action === 'analysis.run') && es.some((e) => e.action === 'brief.send'), 60_000);
    const agent = entries.filter((e) => e.actor.kind === 'agent');
    expect(agent.find((e) => e.action === 'agent.connect')).toMatchObject({ via: 'mcp', actor: { client: { name: 'e2e-client', version: '2.0' } } });
    expect(agent.find((e) => e.action === 'selection.read')).toMatchObject({ result: 'ok' });
    expect(agent.find((e) => e.action === 'brief.read')).toMatchObject({ result: 'error', error: { code: 'E_UNKNOWN_BRIEF' }, target: { brief: 'b-9999' } });
    // The contact sheet: one entry, by its task, tied to the call and pointing at the result file.
    const runs = agent.filter((e) => e.action === 'analysis.run');
    expect(runs).toHaveLength(1);
    expect(agent.some((e) => e.action === 'analysis.request')).toBe(false);
    expect(runs[0]).toMatchObject({ result: 'ok', target: { media: 'm1' }, analysis: { kind: 'frames', params: { pick: 'even', count: 4 } } });
    expect(runs[0]!.request).toBeDefined();
    expect(runs[0]!.analysis!.result!.file).toMatch(/^analysis\/m1\/.+\.json$/);
    expect(runs[0]!.analysis!.result!.sha256).toMatch(/^[0-9a-f]{64}$/);
    const person = entries.filter((e) => e.actor.kind === 'person').map((e) => e.action);
    expect(person).toEqual(expect.arrayContaining(['brief.create', 'brief.send']));
    expect(JSON.stringify(entries)).not.toContain('这句话不进历史');

    // An outside edit of the brief's status: put back, and recorded as an outside change.
    const file = join(session.projectDir, 'briefs', 'b-0001.brief.json');
    const brief = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...brief, status: 'done' }, null, 2));
    const after = await waitFor('outside change recorded', activity, (es) => es.some((e) => e.action === 'brief.file-restored'), 30_000);
    expect(after.find((e) => e.action === 'brief.file-restored')).toMatchObject({ actor: { kind: 'external' }, via: 'file', result: 'restored', target: { brief: 'b-0001' } });

    // The run log has every call, with the client and error, never the token.
    const info = await session.api((a) => a.app.info());
    const logDir = join(info.userData, 'logs');
    const newest = (await readdir(logDir)).filter((n) => n.startsWith('aulve-')).sort().pop()!;
    const log = await readFile(join(logDir, newest), 'utf8');
    expect(log).toContain('"tool":"aulve_get_selection"');
    expect(log).toContain('"code":"E_UNKNOWN_BRIEF"');
    expect(log).toContain('"name":"e2e-client"');
    expect(log).not.toContain(token);
  });

  it('turns the history off and on, sets the log detail and clears the history from the help menu', async () => {
    await page.getByTestId('cmd-help').click();
    await page.getByTestId('menu-activity').waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: shot('help-menu') });
    await menu('menu-activity');
    await waitFor('history off', () => session.api((a) => a.settings.get()), (s) => !s.activity.enabled);
    const before = (await activity()).length;
    await session.api((a) => a.briefs.update('b-0001', { title: '关掉时改的' }));
    await page.waitForTimeout(300);
    expect((await activity()).length).toBe(before);
    await menu('menu-activity');
    await waitFor('history on', () => session.api((a) => a.settings.get()), (s) => s.activity.enabled);

    await menu('menu-detail-verbose');
    await waitFor('detailed logs', () => session.api((a) => a.settings.get()), (s) => s.logging.detail === 'verbose');
    await menu('menu-detail-standard');
    await waitFor('standard logs', () => session.api((a) => a.settings.get()), (s) => s.logging.detail === 'standard');
    await page.keyboard.press('Escape');

    await menu('menu-clear-activity');
    await page.getByTestId('clear-activity-confirm').click();
    await page.getByTestId('help-status').waitFor();
    const left = await waitFor('history cleared', activity, (es) => es.length === 1);
    expect(left[0]).toMatchObject({ actor: { kind: 'person' }, action: 'activity.clear' });
  });

  it('exports a diagnostics package: the run log ticked, the project records unticked, each file shown as it goes out', async () => {
    await session.api((a) => a.briefs.update('b-0001', { title: '导出前改的' }));
    await menu('menu-export-diagnostics');
    const dialog = page.getByTestId('diag-export-dialog');
    await waitFor('package gathered', () => dialog.getAttribute('data-ready'), (v) => v === 'true', 60_000);
    const listed = async () => new Map((await page.getByTestId('diag-export-item').evaluateAll((els) => els.map((e) => [e.getAttribute('data-path'), e.getAttribute('data-kept')]))) as Array<[string, string]>);
    let kept = await listed();
    expect(kept.get('notes.md')).toBe('true');
    expect(kept.get('system.json')).toBe('true');
    const logs = [...kept.keys()].filter((p) => p.startsWith('logs/aulve-'));
    expect(logs.length).toBe(1);
    expect(kept.get(logs[0]!)).toBe('true');
    const own = [...kept.entries()].filter(([p]) => p.startsWith('project-1-'));
    expect(own.some(([p]) => p.endsWith('/activity.jsonl'))).toBe(true);
    expect(own.some(([p]) => p.endsWith('.jpg'))).toBe(true);
    expect(own.every(([, k]) => k === 'false')).toBe(true);
    expect([...kept.keys()].some((p) => p.endsWith('.webm'))).toBe(false);

    // The run log as it would go out: the calls, not the token.
    await page.locator(`[data-testid=diag-export-item][data-path="${logs[0]}"]`).click();
    const preview = page.getByTestId('diag-export-preview').locator('pre');
    await preview.waitFor();
    const text = (await preview.textContent()) ?? '';
    expect(text).toContain('aulve_get_selection');
    expect(text).not.toContain(token);
    await page.waitForTimeout(300);
    await page.screenshot({ path: shot('diagnostics-export') });

    // Another range gathers again.
    await page.getByTestId('diag-export-range-24h').click();
    await waitFor('regathered', () => dialog.getAttribute('data-ready'), (v) => v === 'true', 60_000);
    kept = await listed();
    expect([...kept.keys()].some((p) => p.startsWith('logs/aulve-'))).toBe(true);

    // Tick the activity history too; save through a stubbed dialog (and no file manager window).
    const activityPath = [...kept.keys()].find((p) => p.endsWith('/activity.jsonl'))!;
    await page.locator(`[data-testid=diag-export-item][data-path="${activityPath}"]`).getByRole('checkbox').click();
    const zipPath = join(session.root, '诊断 包.zip');
    await session.app.evaluate(({ dialog: d, shell }, path) => {
      d.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as typeof d.showSaveDialog;
      shell.showItemInFolder = () => undefined;
    }, zipPath);
    await page.getByTestId('diag-export-save').click();
    await page.getByTestId('diag-export-saved').waitFor();

    const files = unzip(await readFile(zipPath));
    expect(files.has('manifest.json')).toBe(true);
    expect(files.has('notes.md')).toBe(true);
    expect(files.has(activityPath)).toBe(true);
    expect([...files.keys()].some((p) => p.endsWith('.jpg') || p.endsWith('.brief.json'))).toBe(false);
    for (const [name, body] of files) expect(body.includes(token), name).toBe(false);
    const manifest = JSON.parse(files.get('manifest.json')!) as { schema: string; range: string; leftOut: string[] };
    expect(manifest).toMatchObject({ schema: 'aulve.diagnostics/1', range: '24h' });
    expect(manifest.leftOut.some((p) => p.endsWith('.brief.json'))).toBe(true);
    await page.getByTestId('diag-export-close').click();
    await dialog.waitFor({ state: 'hidden' });
  });
});
