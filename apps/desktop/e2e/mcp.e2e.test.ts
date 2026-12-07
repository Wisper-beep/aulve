/**
 * End-to-end: an MCP client talks to the running app over HTTP with the token
 * the app copies to the clipboard. Checks that tools see what is on screen,
 * that agent writes and outside file edits show up in the window, and the
 * status bar and dialog. Needs `npm run build` and uv.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Annotation } from '@aulve/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { McpState } from '../src/shared/api.js';
import { type Session, canRunE2e, captureFailure, helpers, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
let h: ReturnType<typeof helpers>;
let client: Client;
let url: string;
let token: string;

const clipboard = () => session.app.evaluate(({ clipboard: c }) => c.readText());

async function connect(): Promise<Client> {
  const c = new Client({ name: 'aulve-e2e', version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}

async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  if (r.isError) throw new Error(r.content[0]?.text);
  return JSON.parse(r.content[0]!.text) as T;
}

const annotationsFile = async (): Promise<Annotation[]> =>
  (JSON.parse(await readFile(join(session.projectDir, 'annotations', 'm1.annotations.json'), 'utf8')) as { annotations: Annotation[] }).annotations;

describe.skipIf(!canRunE2e)('MCP e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('MCP 项目', ['cfr30.webm']);
    page = session.page;
    h = helpers(page);
    await h.selectMedia('m1');
    const state = await waitFor('MCP listening', () => session.api((a) => a.mcp.state()), (s: McpState) => s.phase === 'listening');
    url = state.url!;
    const copied = await session.api((a) => a.mcp.copySetup('json'));
    if (!copied.ok) throw new Error(JSON.stringify(copied));
    token = (JSON.parse(await clipboard()) as { mcpServers: { aulve: { headers: { Authorization: string } } } }).mcpServers.aulve.headers.Authorization.slice('Bearer '.length);
    client = await connect();
  });

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await session?.close();
  });

  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail') await captureFailure(page, task.name);
  });

  it('reads the frame and selection shown in the window', async () => {
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    await h.gotoFrame(30);
    await h.press('i');
    await h.press('Shift+ArrowRight', 3);
    await h.press('o');
    await h.press('Shift+ArrowLeft');
    await h.press('ArrowLeft', 5);
    await h.expectFrame(45);
    const sel = await waitFor('selection over MCP', () => call<{ current: { address: string } | null; selection: { range: string } | null }>('aulve_get_selection'), (s) => s.current?.address === 'm1@01s15f' && s.selection !== null);
    expect(sel).toMatchObject({ media: { id: 'm1' }, current: { frame: 45, time: 1.5 }, selection: { range: 'm1@01s00f..02s00f', frames: [30, 60] }, panel: 'media' });
    await waitFor('client in status bar', () => page.getByTestId('mcp-status').getAttribute('data-client'), (v) => v === 'aulve-e2e');
  });

  it('shows annotations an agent adds, and edits made to the file directly', async () => {
    const { annotation } = await call<{ annotation: Annotation & { frames: number[] } }>('aulve_add_annotation', { kind: 'region', at: '01s10f', text: '镜头从这里开始推近', geometry: { x: 0.2, y: 0.2, w: 0.4, h: 0.3 }, tags: ['camera'] });
    expect(annotation).toMatchObject({ id: 'a-0001', created_by: 'agent', frames: [40, 40] });
    await waitFor('lane shows it', () => page.getByTestId('timeline').getAttribute('data-annotations'), (v) => v === '1');
    await page.getByTestId('ann-row-a-0001').waitFor();

    // An agent (or a person) edits the file without the app: the watcher picks it up.
    const file = join(session.projectDir, 'annotations', 'm1.annotations.json');
    const data = JSON.parse(await readFile(file, 'utf8')) as { annotations: Annotation[] };
    data.annotations[0]!.text = '改成从 01s05f 开始';
    await writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
    await waitFor('row shows the edit', () => page.getByTestId('ann-row-a-0001').innerText(), (t) => t.includes('改成从 01s05f 开始'));
    expect((await annotationsFile())[0]?.created_by).toBe('agent');
  });

  it('lists a brief written to the folder, returns the open one and updates its status', async () => {
    await writeFile(
      join(session.projectDir, 'briefs', 'b-0001.brief.json'),
      `${JSON.stringify({ schema: 'aulve.brief/1', id: 'b-0001', title: '外部写入的需求包', goal: 'analyze', status: 'sent', sources: [{ media: 'm1', range: '01s00f..02s00f' }], annotations: ['a-0001'], created_at: new Date().toISOString(), sent_at: new Date().toISOString() }, null, 2)}\n`,
    );
    await page.getByTestId('nav-briefs').click();
    await page.getByTestId('brief-item-b-0001').waitFor();
    await page.getByTestId('brief-item-b-0001').click();
    await waitFor('view open', () => page.getByTestId('brief-view').getAttribute('data-id'), (v) => v === 'b-0001');

    const active = await waitFor('active brief over MCP', () => call<{ chosen_by: string; brief: { id: string }; annotations: Array<{ id: string }> }>('aulve_get_active_brief'), (r) => r.chosen_by === 'open in the app');
    expect(active.brief.id).toBe('b-0001');
    expect(active.annotations.map((a) => a.id)).toEqual(['a-0001']);

    // Status is the person's: marking done and reopening in the app is what the agent reads.
    const agentSees = () => call<{ brief: { status: string } }>('aulve_get_brief', { id: 'b-0001' }).then((r) => r.brief.status);
    await page.getByTestId('brief-done').click();
    await waitFor('done over MCP', agentSees, (v) => v === 'done');
    await page.getByTestId('brief-reopen').click();
    await waitFor('reopened over MCP', agentSees, (v) => v === 'sent');
    await waitFor('reopened in the window', () => page.getByTestId('brief-view').getByTestId('brief-status').getAttribute('data-status'), (v) => v === 'sent');
  });

  it('mentions the MCP server in the guidance copied with a brief', async () => {
    const created = await session.api((a) => a.briefs.create({ title: '带 MCP 的引导', goal: 'fix', sources: [{ media: 'm1', range: '0s..1s' }] }));
    if (!created.ok) throw new Error(JSON.stringify(created));
    const sent = await session.api((a, id) => a.briefs.send(id as string), created.value.id);
    expect(sent.ok).toBe(true);
    expect(await clipboard()).toContain(url);
  });

  it('copies the Claude Code command from the dialog and turns the server off and on', async () => {
    await page.getByTestId('mcp-status').click();
    await page.getByTestId('mcp-dialog').waitFor();
    await page.getByTestId('mcp-copy-claude').click();
    await waitFor('command copied', clipboard, (t) => t.startsWith('claude mcp add --transport http --scope user aulve '));
    expect(await clipboard()).toBe(`claude mcp add --transport http --scope user aulve ${url} --header "Authorization: Bearer ${token}"`);
    // The clipboard is written by main before the masked copy reaches the window.
    const shown = await waitFor('masked command shown', () => page.getByTestId('mcp-dialog').innerText(), (t) =>
      t.includes('Bearer ••••••••'),
    );
    expect(shown).not.toContain(token);
    await page.mouse.move(1, 1);
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(outDir, 'mcp-dialog.png') });

    await page.getByTestId('mcp-enabled').click();
    await waitFor('off', () => page.getByTestId('mcp-status').getAttribute('data-phase'), (v) => v === 'off');
    await expect(call('aulve_project_info')).rejects.toThrow();
    await page.getByTestId('mcp-enabled').click();
    await waitFor('back on', () => page.getByTestId('mcp-status').getAttribute('data-phase'), (v) => v === 'listening');
    const state = await session.api((a) => a.mcp.state());
    url = state.url!; // a free port again (tests run with AULVE_MCP_PORT=0)
    await client.close().catch(() => undefined);
    client = await connect();
    expect(await call('aulve_project_info')).toMatchObject({ dir: session.projectDir });
  });
});
