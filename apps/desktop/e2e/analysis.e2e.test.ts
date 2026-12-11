/**
 * End-to-end: analysis results in the window and in briefs, with the real engine. The analysis
 * section lists what exists for the open media (scan, track), shows and hides each kind on the
 * timeline on its own (track moves share the scan lane), lists the detail and goes to its frames, and
 * opens a result's pictures. A brief attaches the results for its media and range by default (a
 * contact sheet of another range stays unticked), pinned to the files that existed when it was sent:
 * the agent reads the same bytes from the file and from its aulve://analysis resource, and a later
 * analysis does not change what the brief refers to.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Brief } from '@aulve/core';
import type { McpState } from '../src/shared/api.js';
import { type Session, canRunE2e, captureFailure, helpers, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
let client: Client;
let h: ReturnType<typeof helpers>;

async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as { isError?: boolean; content: Array<{ text?: string }> };
  if (r.isError) throw new Error(r.content[0]?.text);
  return JSON.parse(r.content[0]!.text!) as T;
}

const timeline = () => page.getByTestId('timeline');
const viewer = () => page.getByTestId('frames-viewer');

describe.skipIf(!canRunE2e)('analysis e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('分析 项目', ['scan-30.webm', 'motion-30.webm'], ['scan-30.webm', 'motion-30.webm']);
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

  it('lists the scan in the analysis section, hides its lane on its own and goes to its cuts', async () => {
    await h.selectMedia('m1');
    await page.getByTestId('scan-button').click();
    await waitFor('scan done', () => page.getByTestId('scan-button').getAttribute('data-state'), (s) => s === 'done', 120_000);
    const row = page.getByTestId('analysis-row-scan');
    await row.waitFor();
    expect(await row.textContent()).toMatch(/\d+/);

    // Its own lane switch, the same state as the timeline's.
    expect(await timeline().getAttribute('data-scan-shown')).toBe('true');
    await page.getByTestId('analysis-toggle-scan').click();
    await waitFor('scan lane hidden', () => timeline().getAttribute('data-scan-shown'), (v) => v === 'false');
    await page.getByTestId('analysis-toggle-scan').click();
    await waitFor('scan lane shown', () => timeline().getAttribute('data-scan-shown'), (v) => v === 'true');

    // The detail lists the cuts and transitions; a click goes to the frame.
    await page.getByTestId('analysis-expand-scan').click();
    const items = page.getByTestId('analysis-detail-scan').getByTestId('analysis-item');
    await waitFor('scan items', () => items.count(), (n) => n >= 3);
    const cuts = ((await timeline().getAttribute('data-scan-cuts')) ?? '').split(',').map(Number);
    const second = items.nth(1);
    const target = Number(await second.getAttribute('data-frame'));
    expect(target).toBeGreaterThan(0);
    await second.click();
    await h.expectFrame(target);
    expect(cuts.length).toBeGreaterThan(0);
    await page.screenshot({ path: join(outDir, 'analysis-panel.png') });
  });

  it('draws tracked moves in the scan lane, with their own switch and pictures', async () => {
    // The agent tracks the spring block of motion-30 (a box, no annotation).
    const answer = await call<{ state: string; moves: Array<{ property: string; suggested?: string }> }>('aulve_track', { media: 'm2', box: { x: 0.03, y: 0.66, w: 0.1, h: 0.1 }, range: '00s00f..02s29f', wait_seconds: 50 });
    expect(answer.state).toBe('done');
    await h.selectMedia('m2');
    const row = page.locator('[data-testid^="analysis-row-track"]');
    await waitFor('track row', () => row.count(), (n) => n === 1);
    await waitFor('track moves drawn', () => timeline().getAttribute('data-track-spans'), (v) => /x:\d+-\d+/.test(v ?? ''));
    expect(await timeline().getAttribute('data-track-shown')).toBe('true');
    // Scan is not shown for m2 (not scanned), so the lane is there for the track moves alone.
    expect(await timeline().getAttribute('data-scan-shown')).toBe('false');
    await page.screenshot({ path: join(outDir, 'analysis-track-lane.png') });
    await page.getByTestId('analysis-toggle-track').click();
    await waitFor('track hidden', () => timeline().getAttribute('data-track-shown'), (v) => v === 'false');
    await page.getByTestId('analysis-toggle-track').click();
    await waitFor('track shown', () => timeline().getAttribute('data-track-shown'), (v) => v === 'true');

    // The moves in the detail, with the fit called a model.
    await page.locator('[data-testid^="analysis-expand-track"]').click();
    const detail = page.locator('[data-testid^="analysis-detail-track"]');
    await waitFor('track items', () => detail.getByTestId('analysis-item').count(), (n) => n >= 1);
    expect(await detail.textContent()).toContain('spring');
    // The pictures open from the result file (no task of this window).
    await page.locator('[data-testid^="analysis-view-track"]').click();
    await waitFor('viewer open', () => viewer().getAttribute('data-images'), (n) => n === '2', 30_000);
    await page.getByTestId('frames-close').click();
    await waitFor('viewer closed', () => viewer().count(), (n) => n === 0);
  });

  it('describes the edit style from the analysis section, without music for media without sound', async () => {
    await h.selectMedia('m1');
    await page.getByTestId('analysis-run-style').click();
    const row = page.getByTestId('analysis-row-style');
    await row.waitFor({ timeout: 120_000 });
    await page.getByTestId('analysis-run-style').waitFor({ state: 'detached' });
    expect(await row.textContent()).toMatch(/6/);
    await page.getByTestId('analysis-expand-style').click();
    await page.getByTestId('style-summary').waitFor();
    expect(await page.getByTestId('style-strip').locator('button').count()).toBe(6);
    expect(await page.getByTestId('style-music').textContent()).toMatch(/音轨|audio track/);
    const items = page.getByTestId('analysis-detail-style').getByTestId('analysis-item');
    await waitFor('style items', () => items.count(), (n) => n === 6);
    const third = items.nth(2);
    const target = Number(await third.getAttribute('data-frame'));
    expect(target).toBeGreaterThan(0);
    await third.click();
    await h.expectFrame(target);
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(outDir, `analysis-style${process.env.AULVE_E2E_WINDOW ? `-${process.env.AULVE_E2E_WINDOW}` : ''}.png`) });

    // The agent gets the same result, from the cache, with what it means in words.
    const r = await call<{ state: string; from_cache: boolean; next: string; music: { reason: string } }>('aulve_edit_style', { media: 'm1' });
    expect(r).toMatchObject({ state: 'done', from_cache: true, music: { reason: 'the media has no audio stream' } });
    expect(r.next).toContain('s a shot on average');
    await page.getByTestId('analysis-expand-style').click();
  });

  it('attaches the results for the brief range, pinned to the files sent, the same through MCP', async () => {
    // A contact sheet of the first second of m1: outside the range picked below.
    await call('aulve_frames', { media: 'm1', view: 'sheet', range: '00s00f..01s00f', wait_seconds: 50 });
    await h.selectMedia('m1');
    await h.gotoFrame(150);
    await h.press('i');
    await h.press('Shift+ArrowRight', 6);
    await h.press('o');
    await waitFor('selection', () => timeline().getAttribute('data-selection'), (v) => v === '150-210');

    await h.press('Control+Enter');
    await page.getByTestId('brief-composer').waitFor();
    await page.getByTestId('brief-analysis').waitFor();
    const scanBox = page.locator('[data-testid^="brief-analysis-scan.v"]');
    await scanBox.waitFor();
    expect(await scanBox.isChecked()).toBe(true);
    const sheetBox = page.locator('[data-testid^="brief-analysis-frames-"]');
    expect(await sheetBox.count()).toBe(1);
    expect(await sheetBox.isChecked()).toBe(false); // another range
    await page.getByTestId('brief-analysis-all').click();
    expect(await sheetBox.isChecked()).toBe(true);
    await page.getByTestId('brief-analysis-none').click();
    expect(await scanBox.isChecked()).toBe(false);
    await scanBox.check();
    await page.getByTestId('brief-intent').fill('切点要落在拍子上');
    await page.screenshot({ path: join(outDir, 'brief-composer-analysis.png') });
    await page.getByTestId('brief-send').click();

    const brief = await waitFor(
      'brief sent',
      async () => {
        const r = await session.api((a) => a.briefs.list());
        return r.ok ? r.value.briefs.find((b: Brief) => b.status === 'sent') : undefined;
      },
      (b) => b !== undefined,
    );
    expect(brief!.analysis).toHaveLength(1);
    const ref = brief!.analysis[0]!;
    expect(ref).toMatchObject({ kind: 'scan', media: 'm1', stem: 'scan', file: expect.stringMatching(/^analysis\/m1\/[^/]+\/scan\.v\d+\.json$/) });
    expect(ref.summary).toMatch(/^in m1@05s00f\.\.07s00f: /);
    await page.getByTestId('brief-view-analysis').waitFor();

    // The agent: the brief names it (still the file sent), and the resource is the file byte for byte.
    const got = await call<{ brief: { analysis: Array<{ file: string; status: string; uri: string }> } }>('aulve_get_brief', { id: brief!.id });
    expect(got.brief.analysis).toEqual([expect.objectContaining({ file: ref.file, status: 'ok' })]);
    const resource = await client.readResource({ uri: ref.uri });
    const onDisk = await readFile(join(session.projectDir, ...ref.file.split('/')), 'utf8');
    expect(resource.contents[0]).toMatchObject({ uri: ref.uri, mimeType: 'application/json', text: onDisk });
    const listed = await call<{ results: Array<{ kind: string; uri: string }> }>('aulve_list_analysis', { media: 'm1' });
    expect(listed.results.map((r) => r.kind).sort()).toEqual(['frames', 'scan', 'style']);
  });
});
