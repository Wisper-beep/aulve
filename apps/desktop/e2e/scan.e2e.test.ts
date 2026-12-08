/**
 * End-to-end: the scan with the real engine. scan-30.webm has known shots (cuts at frames 30, 120
 * and 195, a dissolve, a fade through black and two flashes). Scanned from the timeline button, its
 * lane shows the cuts; clicking one goes to its frame and ↑ / ↓ step through the shots. A scan an
 * agent starts over MCP shows up in the window by itself, a repeat comes from the cache with the
 * marker names, and frame addresses and annotations accept those names.
 */
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { McpState, ScanResult } from '../src/shared/api.js';
import { type Session, canRunE2e, captureFailure, helpers, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
let client: Client;
let h: ReturnType<typeof helpers>;

async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as { isError?: boolean; content: Array<{ text: string }> };
  if (r.isError) throw new Error(r.content[0]?.text);
  return JSON.parse(r.content[0]!.text) as T;
}

const timeline = () => page.getByTestId('timeline');
const scanButton = () => page.getByTestId('scan-button');

/** Page coordinates of frame `frame` (30 fps) in the scan lane. */
async function laneAt(frame: number): Promise<{ x: number; y: number }> {
  const box = (await timeline().boundingBox())!;
  const scale = Number(await timeline().getAttribute('data-scale'));
  const scroll = Number(await timeline().getAttribute('data-scroll'));
  const top = Number(await timeline().getAttribute('data-scan-top'));
  return { x: box.x + (frame / 30 - scroll) * scale + 1, y: box.y + top + 9 };
}

describe.skipIf(!canRunE2e)('scan e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('扫描 项目', ['scan-30.webm', 'cfr30.webm'], ['scan-30.webm']);
    page = session.page;
    h = helpers(page);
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

  it('scans from the timeline, draws the shots and jumps to them', async () => {
    await h.selectMedia('m1');
    expect(await scanButton().getAttribute('data-state')).toBe('none');
    await scanButton().click();
    await waitFor('scan done', () => scanButton().getAttribute('data-state'), (s) => s === 'done', 120_000);
    await waitFor('cuts in the lane', () => timeline().getAttribute('data-scan-cuts'), (v) => v === '30,120,195');
    expect(await scanButton().textContent()).toMatch(/6/);

    // Clicking a cut goes to its frame; hovering a range names it.
    const cut = await laneAt(120);
    await page.mouse.click(cut.x, cut.y);
    await h.expectFrame(120);
    const scan = (await session.api((a) => a.analysis.result('m1', 'scan'))) as ScanResult | null;
    const dissolve = scan!.transitions.find((t) => t.kind === 'dissolve')!;
    const mid = await laneAt((dissolve.start + dissolve.end) / 2);
    await page.mouse.move(mid.x, mid.y);
    await waitFor('hover label', () => timeline().getAttribute('data-scan-hover'), (v) => v === 'dissolve1');
    await page.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))'); // the canvas is drawn after the attribute
    // A page screenshot clipped to the timeline: an element screenshot would end the hover.
    await page.screenshot({ path: join(outDir, 'scan-timeline.png'), clip: (await timeline().boundingBox())! });
    await page.mouse.move(1, 1);

    // ↑ / ↓ step through shot starts and transition starts.
    const points = [...new Set([...scan!.shots.map((s) => s.start), ...scan!.transitions.map((t) => t.start)])].sort((a, b) => a - b);
    await h.focusBody();
    await h.press('Home');
    await h.expectFrame(0);
    await h.press('ArrowDown');
    await h.expectFrame(points[1]!);
    await h.press('ArrowDown');
    await h.expectFrame(points[2]!);
    await h.press('ArrowUp');
    await h.expectFrame(points[1]!);

    // The button hides and shows the lane.
    await scanButton().click();
    await waitFor('lane hidden', () => timeline().getAttribute('data-scan-shown'), (v) => v === 'false');
    await scanButton().click();
    await waitFor('lane shown', () => timeline().getAttribute('data-scan-shown'), (v) => v === 'true');
    await page.screenshot({ path: join(outDir, 'scan-window.png') });
  });

  it('shows a scan the agent starts, and gives the agent marker names for addresses', async () => {
    // The agent scans the media open in the window: the window shows it without a click.
    await h.selectMedia('m2');
    expect(await scanButton().getAttribute('data-state')).toBe('none');
    await waitFor('window reports m2', () => call<{ media: { id: string } | null }>('aulve_get_selection'), (s) => s.media?.id === 'm2');
    const fresh = await call<Record<string, unknown>>('aulve_scan', { wait_seconds: 50 });
    expect(fresh).toMatchObject({ kind: 'scan', media: 'm2', started_by: 'agent', state: 'done', from_cache: false, result: { summary: { shots: 1, cuts: 0 } } });
    await waitFor('scan shown in the window', () => scanButton().getAttribute('data-state'), (s) => s === 'done');
    expect(await timeline().getAttribute('data-scan-cuts')).toBe('');

    // A repeat comes from the cache, with the marker names.
    const cached = await call<{ from_cache: boolean; markers: Record<string, string>; result: { summary: Record<string, number> } }>('aulve_scan', { media: 'm1' });
    expect(cached.from_cache).toBe(true);
    expect(cached.result.summary).toMatchObject({ shots: 6, cuts: 3, dissolves: 1, fades: 1, flashes: 2 });
    expect(cached.markers).toMatchObject({ '@cut1': 'm1@01s00f', '@cut2': 'm1@04s00f', '@cut3': 'm1@06s15f', '@shot1': 'm1@00s00f' });

    const shot = await call<{ frames: number[] }>('aulve_resolve_address', { address: 'm1@@cut2..@cut3-1f' });
    expect(shot.frames).toEqual([120, 194]);
    const { annotation } = await call<{ annotation: { media: string; frames: number[] } }>('aulve_add_annotation', { media: 'm1', at: '@flash1', kind: 'comment', text: '闪白' });
    expect(annotation).toMatchObject({ media: 'm1', frames: [99, 99] });
  });
});
