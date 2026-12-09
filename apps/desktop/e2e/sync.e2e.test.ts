/**
 * End-to-end: the sync report with the real engine. sync-30.webm (30 fps) has 8 bursts of light,
 * each with a click 0, +1, +2, +5, -1, -2, -5 and 0 frames from it (positive: the sound is late).
 * Started from the timeline, the report runs the scan and the audio analysis first, then draws each
 * burst and its sound in the sync lane; 4 are flagged (more than 40 ms early or 60 ms late). The agent
 * gets the flagged events worst first. Media without picture events has nothing to measure; media
 * without audio has no button, and the report fails there with the reason.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { McpState } from '../src/shared/api.js';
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
const button = (name: 'sync' | 'scan' | 'audio') => page.getByTestId(`${name}-button`);

/** The bursts (frames) and the offsets of their clicks (frames). */
const IMPACTS = [15, 36, 57, 78, 99, 120, 141, 162];
const OFFSETS = [0, 1, 2, 5, -1, -2, -5, 0];

describe.skipIf(!canRunE2e)('sync e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('卡点 项目', ['sync-30.webm', 'beat-128.webm', 'scan-30.webm'], ['sync-30.webm', 'beat-128.webm', 'scan-30.webm']);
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

  it('runs the report from the timeline (scan and audio first) and draws each event and its sound', async () => {
    await h.selectMedia('m1');
    expect(await button('sync').getAttribute('data-state')).toBe('none');
    expect(await button('scan').getAttribute('data-state')).toBe('none');
    await button('sync').click();
    await waitFor('sync done', () => button('sync').getAttribute('data-state'), (s) => s === 'done', 120_000);
    // What it needed ran as analyses of their own, shown as such.
    await waitFor('scan shown', () => button('scan').getAttribute('data-state'), (s) => s === 'done');
    await waitFor('audio shown', () => button('audio').getAttribute('data-state'), (s) => s === 'done');

    const events = ((await timeline().getAttribute('data-sync-events')) ?? '').split(',').map((e) => e.split(':').map(Number) as [number, number]);
    expect(events.map(([f]) => f)).toEqual(IMPACTS);
    events.forEach(([, off], k) => expect(Math.abs(off - OFFSETS[k]!)).toBeLessThanOrEqual(0.1));
    expect(await button('sync').getAttribute('data-flagged')).toBe('4'); // +2, +5, -2, -5 frames
    expect(await button('sync').getAttribute('data-systematic')).toBe('');

    // Hovering the burst whose sound is 5 frames late names it; a click goes to its frame.
    const box = (await timeline().boundingBox())!;
    const scale = Number(await timeline().getAttribute('data-scale'));
    const scroll = Number(await timeline().getAttribute('data-scroll'));
    const top = Number(await timeline().getAttribute('data-sync-top'));
    const at = { x: box.x + (IMPACTS[3]! / 30 - scroll) * scale + 2, y: box.y + top + 6 };
    await page.mouse.move(at.x, at.y);
    await waitFor('hover', () => timeline().getAttribute('data-sync-hover'), (v) => v === 'flash4');
    await page.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    const png = (await page.evaluate(`document.querySelector('[data-testid=timeline] canvas').toDataURL('image/png')`)) as string;
    writeFileSync(join(outDir, 'sync-timeline.png'), Buffer.from(png.split(',')[1]!, 'base64'));
    await page.mouse.click(at.x, at.y);
    await h.expectFrame(IMPACTS[3]!);
    await page.screenshot({ path: join(outDir, 'sync-window.png') });

    // The button hides and shows the lane.
    await button('sync').click();
    await waitFor('lane hidden', () => timeline().getAttribute('data-sync-shown'), (v) => v === 'false');
    await button('sync').click();
    await waitFor('lane shown', () => timeline().getAttribute('data-sync-shown'), (v) => v === 'true');
  });

  it('gives the agent the flagged events and says when there is nothing to measure or no audio', async () => {
    type Flagged = { at: string; event: string; sound_offset_frames: number };
    const r = await call<{ state: string; from_cache: boolean; flagged: Flagged[]; next: string; result: { summary: Record<string, unknown> } }>('aulve_sync_report', { media: 'm1' });
    expect(r.state).toBe('done');
    expect(r.from_cache).toBe(true);
    expect(r.flagged.map((f) => f.event).sort()).toEqual(['flash3', 'flash4', 'flash6', 'flash7']);
    expect(Math.abs(r.flagged[0]!.sound_offset_frames)).toBeCloseTo(5, 1); // worst first
    expect(r.next).toContain('Move the picture event or its sound');
    expect(r.result.summary).toMatchObject({ measured: 8, flagged: 4, systematicOffsetMs: null });

    // No cut, flash or jump in the beat clip: nothing to measure (scan and audio ran for it).
    const none = await call<{ state: string; flagged: Flagged[]; next: string }>('aulve_sync_report', { media: 'm2', wait_seconds: 50 });
    expect(none.state).toBe('done');
    expect(none.flagged).toEqual([]);
    expect(none.next).toContain('nothing could be measured');

    // No audio: no button, and the report says why it failed.
    await h.selectMedia('m3');
    await expect.poll(() => button('sync').count()).toBe(0);
    const failed = await call<{ state: string; error: { code: string; message: string } }>('aulve_sync_report', { media: 'm3', wait_seconds: 50 });
    expect(failed.state).toBe('failed');
    expect(failed.error.code).toBe('E_TASK_NEEDS');
    expect(failed.error.message).toContain('no audio');
  });
});
