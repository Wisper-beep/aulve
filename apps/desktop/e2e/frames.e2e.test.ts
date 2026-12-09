/**
 * End-to-end: pictures for an agent with the real engine. The timeline's contact sheet button makes a
 * sheet of scan-30.webm (frames picked where the picture changes, so it scans first) and opens it. An
 * agent asks for an onion view of motion-30.webm over MCP and gets the picture with the numbers; the
 * person sees the same picture from the task list, marked as the agent's.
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

type Content = Array<{ type: string; text?: string; data?: string; mimeType?: string }>;

async function callRaw(name: string, args: Record<string, unknown> = {}): Promise<Content> {
  const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as { isError?: boolean; content: Content };
  if (r.isError) throw new Error(r.content[0]?.text);
  return r.content;
}

const viewer = () => page.getByTestId('frames-viewer');

describe.skipIf(!canRunE2e)('frames e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('画面 项目', ['scan-30.webm', 'motion-30.webm'], ['scan-30.webm', 'motion-30.webm']);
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

  it('makes a contact sheet from the timeline (scanning first) and shows it', async () => {
    await h.selectMedia('m1');
    const button = page.getByTestId('frames-button');
    expect(await button.getAttribute('data-state')).toBe('none');
    await button.click();
    await waitFor('viewer open', () => viewer().getAttribute('data-images'), (n) => n === '1', 120_000);
    expect(await button.getAttribute('data-state')).toBe('none');
    // Picking by motion needed the scan, which ran as an analysis of its own.
    await waitFor('scan shown', () => page.getByTestId('scan-button').getAttribute('data-state'), (s) => s === 'done');
    const img = page.getByTestId('frames-image-sheet1');
    const size = await img.evaluate((el) => [(el as unknown as { naturalWidth: number }).naturalWidth, (el as unknown as { naturalHeight: number }).naturalHeight]);
    expect(size[0]).toBeGreaterThan(600); // 12 frames of 320 x 180 with their labels
    expect(size[0]! * size[1]!).toBeLessThanOrEqual(1_150_000);
    await page.screenshot({ path: join(outDir, 'frames-viewer.png') });
    await page.getByTestId('frames-close').click();
    await waitFor('viewer closed', () => viewer().count(), (n) => n === 0);
  });

  it('gives the agent the picture with the numbers, and shows the person what the agent saw', async () => {
    const content = await callRaw('aulve_frames', { media: 'm2', view: 'onion', wait_seconds: 50 });
    expect(content.map((c) => c.type)).toEqual(['text', 'image']);
    expect(content[1]!.mimeType).toBe('image/jpeg');
    writeFileSync(join(outDir, 'frames-onion.jpg'), Buffer.from(content[1]!.data!, 'base64'));
    const answer = JSON.parse(content[0]!.text!) as { state: string; frames: Array<{ at: string; moving_parts: unknown[] }>; images: Array<{ tokens: number }> };
    expect(answer.state).toBe('done');
    expect(answer.frames).toHaveLength(6);
    expect(answer.frames[0]!.at).toBe('m2@00s00f');
    expect(answer.frames.every((f) => Array.isArray(f.moving_parts))).toBe(true);
    expect(answer.images[0]!.tokens).toBeGreaterThan(0);

    // The task list has it, started by the agent, with its picture.
    await page.getByTestId('task-status').click();
    const view = page.locator('[data-testid^="task-view-"]');
    await waitFor('agent frames task listed', () => view.count(), (n) => n >= 2);
    await view.first().click(); // newest first: the agent's onion
    await waitFor('viewer open', () => viewer().getAttribute('data-images'), (n) => n === '1');
    expect(await viewer().textContent()).toContain('m2@');
    await page.getByTestId('frames-close').click();
    await page.keyboard.press('Escape');
  });

  it('compares the selected media with a replica from the media list, and for the agent', async () => {
    await h.selectMedia('m1');
    await page.getByTestId('media-item-m2').click({ button: 'right' });
    await page.getByTestId('media-compare-m2').click();
    await waitFor('compare viewer open', () => viewer().getAttribute('data-images'), (n) => n === '2', 120_000); // 6 rows, 4 per image
    const text = (await viewer().textContent()) ?? '';
    expect(text).toContain('m1');
    expect(text).toContain('m2');
    await page.screenshot({ path: join(outDir, 'compare-viewer.png') });
    await page.getByTestId('frames-close').click();
    await waitFor('viewer closed', () => viewer().count(), (n) => n === 0);

    // The agent: motion-30 (3 s) against scan-30 (8 s) as the replica.
    const content = await callRaw('aulve_compare', { media: 'm2', other: 'm1', count: 2, wait_seconds: 50 });
    expect(content.map((c) => c.type)).toEqual(['text', 'image']);
    writeFileSync(join(outDir, 'compare-agent.jpg'), Buffer.from(content[1]!.data!, 'base64'));
    const answer = JSON.parse(content[0]!.text!) as { state: string; result: { summary: { compared: number; unmatched: number } }; rows: Array<{ at: string; other_at: string; ssim: number }> };
    expect(answer.state).toBe('done');
    expect(answer.result.summary).toMatchObject({ compared: 90, unmatched: 0 });
    expect(answer.rows).toHaveLength(2);
    expect(answer.rows[0]!.at).toMatch(/^m2@/);
    expect(answer.rows[0]!.other_at).toMatch(/^m1@/);
  });

  it('tracks a region annotation from its panel and for the agent, with the fitted easing', async () => {
    // The spring block of motion-30 (frame 0), as a region annotation.
    const added = JSON.parse((await callRaw('aulve_add_annotation', { media: 'm2', kind: 'region', at: '00s00f', geometry: { x: 0.03, y: 0.66, w: 0.1, h: 0.1 }, text: '弹一下' }))[0]!.text!) as {
      annotation: { id: string };
    };
    const id = added.annotation.id;
    await h.selectMedia('m2');
    await page.getByTestId(`ann-row-${id}`).click();
    await page.getByTestId('ann-track').click();
    await waitFor('track viewer open', () => viewer().getAttribute('data-images'), (n) => n === '2', 120_000);
    const fits = (await page.getByTestId('track-fits').innerText()) ?? '';
    expect(fits).toContain('spring');
    // The path comes first, then the curves.
    const names = await viewer().locator('img').evaluateAll((els) => els.map((e) => e.getAttribute('alt')));
    expect(names).toEqual(['path', 'curves']);
    await page.screenshot({ path: join(outDir, 'track-viewer.png') });
    await page.getByTestId('frames-close').click();
    await waitFor('viewer closed', () => viewer().count(), (n) => n === 0);

    // The agent asks for the same region: the cached result, measured and fitted apart.
    const content = await callRaw('aulve_track', { annotation: id, wait_seconds: 50 });
    expect(content.map((c) => c.type)).toEqual(['text', 'image', 'image']);
    writeFileSync(join(outDir, 'track-curves.jpg'), Buffer.from(content[2]!.data!, 'base64'));
    const answer = JSON.parse(content[0]!.text!) as {
      state: string;
      from_cache: boolean;
      measured: { tracked: number; lost: string | null };
      moves: Array<{ property: string; suggested?: string; candidates?: Array<{ type: string; spring?: { stiffness: number; damping: number } }> }>;
      about: { fitted: string };
    };
    expect(answer.state).toBe('done');
    expect(answer.from_cache).toBe(true);
    expect(answer.measured).toMatchObject({ tracked: 90, lost: null });
    const x = answer.moves.find((m) => m.property === 'x')!;
    expect(x.suggested).toBe('spring');
    const spring = x.candidates!.find((c) => c.type === 'spring')!.spring!;
    expect(Math.abs(spring.stiffness - 170)).toBeLessThan(10);
    expect(Math.abs(spring.damping - 12)).toBeLessThan(1);
    expect(answer.about.fitted).toContain("not the animation's real parameters");
  });
});
