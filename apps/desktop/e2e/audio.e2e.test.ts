/**
 * End-to-end: the audio analysis with the real engine. beat-128.webm (30 fps) has a kick drum at
 * 128 BPM from 230 ms, every 4th beat louder (the bars). Analyzed from the timeline button, the
 * waveform shows the beats and bars; [ / ] and Shift step through them; a drag snaps to bars. The
 * agent gets the bar and beat names for frame addresses. Media without audio has no button.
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
const audioButton = () => page.getByTestId('audio-button');

/** The clip's beats (ms) and the frames on screen then (30 fps). */
const BEATS_MS = Array.from({ length: 25 }, (_, k) => 230 + k * 468.75);
const frameAt = (ms: number) => Math.floor((ms * 30) / 1000 + 1e-6);
const BEAT_FRAMES = BEATS_MS.map(frameAt);
const BAR_FRAMES = BEAT_FRAMES.filter((_, k) => k % 4 === 0);

/** Page coordinates of media time `seconds` in the waveform. */
async function waveAt(seconds: number, dx = 0): Promise<{ x: number; y: number }> {
  const box = (await timeline().boundingBox())!;
  const scale = Number(await timeline().getAttribute('data-scale'));
  const scroll = Number(await timeline().getAttribute('data-scroll'));
  const top = Number(await timeline().getAttribute('data-wave-top'));
  return { x: box.x + (seconds - scroll) * scale + dx, y: box.y + top + 24 };
}

describe.skipIf(!canRunE2e)('audio e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('音频 项目', ['beat-128.webm', 'scan-30.webm'], ['beat-128.webm', 'scan-30.webm']);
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

  it('analyzes the audio from the timeline, draws beats and bars, jumps and snaps to them', async () => {
    await h.selectMedia('m1');
    expect(await audioButton().getAttribute('data-state')).toBe('none');
    await audioButton().click();
    await waitFor('audio done', () => audioButton().getAttribute('data-state'), (s) => s === 'done', 120_000);
    expect(await audioButton().getAttribute('data-bpm')).toBe('128');
    expect(await audioButton().textContent()).toContain('128 BPM');
    expect(await timeline().getAttribute('data-audio-beats')).toBe(BEAT_FRAMES.join(','));
    expect(await timeline().getAttribute('data-audio-bars')).toBe(BAR_FRAMES.join(','));

    // Hovering a bar names it.
    const bar2 = await waveAt(BEATS_MS[4]! / 1000);
    await page.mouse.move(bar2.x, bar2.y);
    await waitFor('hover label', () => timeline().getAttribute('data-audio-hover'), (v) => v === 'bar2');
    await page.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    // The canvas itself: a page screenshot can show the frame before the hover in Electron.
    const png = (await page.evaluate(`document.querySelector('[data-testid=timeline] canvas').toDataURL('image/png')`)) as string;
    writeFileSync(join(outDir, 'audio-timeline.png'), Buffer.from(png.split(',')[1]!, 'base64'));
    await page.mouse.move(1, 1);

    // [ / ] step through beats, Shift through bars.
    await h.focusBody();
    await h.press('Home');
    await h.expectFrame(0);
    await h.press(']');
    await h.expectFrame(BEAT_FRAMES[0]!);
    await h.press(']');
    await h.expectFrame(BEAT_FRAMES[1]!);
    await h.press('Shift+BracketRight');
    await h.expectFrame(BAR_FRAMES[1]!);
    await h.press('[');
    await h.expectFrame(BEAT_FRAMES[3]!);

    // A drag from near bar 1 to near bar 2 selects bar 1: it starts on bar 1's frame and stops
    // before bar 2's (a snapped end is a boundary).
    const frameStart = (f: number) => f / 30;
    const from = await waveAt(frameStart(BAR_FRAMES[0]!), 3);
    const to = await waveAt(frameStart(BAR_FRAMES[1]!), 3);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move((from.x + to.x) / 2, to.y, { steps: 4 });
    await page.mouse.move(to.x, to.y, { steps: 4 });
    await waitFor('snap target', () => timeline().getAttribute('data-snap'), (v) => v === 'bar2');
    await page.mouse.up();
    await waitFor('selection', () => timeline().getAttribute('data-selection'), (v) => v === `${BAR_FRAMES[0]}-${BAR_FRAMES[1]! - 1}`);
    expect(await timeline().getAttribute('data-snap')).toBe('');

    // The button hides and shows the overlay.
    await audioButton().click();
    await waitFor('overlay hidden', () => timeline().getAttribute('data-audio-shown'), (v) => v === 'false');
    await audioButton().click();
    await waitFor('overlay shown', () => timeline().getAttribute('data-audio-shown'), (v) => v === 'true');
    await page.screenshot({ path: join(outDir, 'audio-window.png') });
  });

  it('gives the agent bar and beat names, and has no button for media without audio', async () => {
    const cached = await call<{ from_cache: boolean; markers: Record<string, string>; result: { summary: Record<string, unknown> } }>('aulve_audio', { media: 'm1' });
    expect(cached.from_cache).toBe(true);
    expect(cached.result.summary).toMatchObject({ bpm: 128, beatsPerBar: 4, beats: 25, bars: 7 });
    expect(Object.keys(cached.markers).slice(0, 2)).toEqual(['@bar1', '@bar2']);
    expect(cached.markers['@bar2']).toBe('m1@02s03f');
    const bar = await call<{ frames: number[] }>('aulve_resolve_address', { address: 'm1@@bar2..@bar3-1f' });
    expect(bar.frames).toEqual([BAR_FRAMES[1], BAR_FRAMES[2]! - 1]);

    await h.selectMedia('m2');
    expect(await audioButton().count()).toBe(0);
    expect(await call('aulve_audio', { media: 'm2', wait_seconds: 30 })).toMatchObject({ state: 'failed', error: { code: 'E_MEDIA_NO_AUDIO' } });
  });
});
