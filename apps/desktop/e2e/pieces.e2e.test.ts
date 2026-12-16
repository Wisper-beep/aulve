/**
 * End-to-end: pieces (docs/01-DESIGN.md section 9.2). A piece made from the built-in starter template
 * opens in a tab; its page draws the frame asked for; parameter changes reach the page at once and
 * params.json soon after; an agent's direct edits to params.json and to the page show up; a template
 * that throws says which frame; the page has no network and cannot reach the app.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Frame, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Session, canRunE2e, captureFailure, helpers, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
let h: ReturnType<typeof helpers>;
const shot = (name: string) => join(outDir, `${name}${process.env.AULVE_E2E_WINDOW ? `-${process.env.AULVE_E2E_WINDOW}` : ''}.png`);

const stage = () =>
  page.getByTestId('piece-stage').evaluate((el) => ({
    ready: el.getAttribute('data-ready') === 'true',
    frame: Number(el.getAttribute('data-frame')),
    shown: el.getAttribute('data-shown-frame') === '' ? null : Number(el.getAttribute('data-shown-frame')),
    error: el.getAttribute('data-error') ?? '',
  }));
/** Wait until the page has drawn frame n. */
const expectShown = (n: number) => waitFor(`piece frame ${n}`, stage, (s) => s.ready && s.frame === n && s.shown === n);
/** The piece's page (the iframe), as Playwright sees it. */
const pieceFrame = (id: string): Promise<Frame> =>
  waitFor(
    `page of ${id}`,
    async () => page.frames().find((f) => f.url().startsWith(`aulve-template://${id}/`)) ?? null,
    (f) => f !== null,
  ) as Promise<Frame>;
// Evaluated inside the page (strings: the e2e tests are type-checked without the DOM library).
const TITLE_STYLE = `(() => {
  const el = document.getElementById('title');
  const cs = getComputedStyle(el);
  return { text: el.textContent, opacity: cs.opacity, size: cs.fontSize, background: getComputedStyle(document.body).backgroundColor };
})()`;
const titleStyle = async (id: string) => (await pieceFrame(id)).evaluate(TITLE_STYLE) as Promise<{ text: string; opacity: string; size: string; background: string }>;
const paramsFile = async (id: string) => JSON.parse(await readFile(join(session.projectDir, 'templates', id, 'params.json'), 'utf8')) as { values: Record<string, unknown>; format?: Record<string, unknown> };

describe.skipIf(!canRunE2e)('pieces e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('作品 项目', []);
    page = session.page;
    h = helpers(page);
    page.on('pageerror', (e) => console.log(`[page error] ${e.message}
${e.stack ?? ''}`));
    page.on('console', (m) => m.type() === 'error' && console.log(`[console] ${m.text()}`));
  });
  afterEach(async (ctx) => {
    if (ctx.task.result?.state === 'fail') await captureFailure(page, ctx.task.name);
  });
  afterAll(async () => {
    await session?.close();
  });

  it('makes a piece from the starter template and draws the frame asked for', async () => {
    await page.getByTestId('nav-pieces').click();
    await page.getByTestId('pieces-panel').waitFor();
    await page.getByTestId('pieces-new').click();
    await page.getByTestId('pieces-new-starter').click();
    await page.getByTestId('piece-pane').waitFor();
    expect(await page.getByTestId('piece-pane').getAttribute('data-piece')).toBe('starter');
    await page.getByTestId('piece-item-starter').waitFor();
    expect(await page.locator('[data-testid="tab-bar"] [aria-selected="true"]').getAttribute('data-tab')).toBe('piece:starter');

    await expectShown(0);
    expect((await titleStyle('starter')).opacity).toBe('0'); // the title has not come in yet
    await h.focusBody();
    await page.keyboard.press('End');
    await expectShown(89);
    expect(await titleStyle('starter')).toMatchObject({ text: 'Hello, Aulve', opacity: '1', size: '120px' });
    await page.keyboard.press('Home');
    await h.press('ArrowRight', 12);
    await expectShown(12);
    const half = Number((await titleStyle('starter')).opacity);
    expect(half).toBeGreaterThan(0.5); // ease-out: past halfway at half time
    expect(half).toBeLessThan(1);
    expect(await page.getByTestId('piece-frame-label').textContent()).toBe('starter@00s12f');
    await page.screenshot({ path: shot('piece-starter') });
  });

  it('shows parameter changes at once and writes them to params.json', async () => {
    await page.keyboard.press('End');
    await expectShown(89);
    await page.getByTestId('param-title').fill('你好 世界');
    await waitFor('title on the page', () => titleStyle('starter'), (s) => s.text === '你好 世界');
    await waitFor('title in params.json', () => paramsFile('starter'), (p) => p.values.title === '你好 世界');

    // A number typed and confirmed; out of range is pulled back to the maximum.
    const size = page.getByTestId('param-size');
    await size.fill('9999');
    await size.press('Enter');
    await waitFor('size clamped', () => titleStyle('starter'), (s) => s.size === '400px');
    await waitFor('size in params.json', () => paramsFile('starter'), (p) => p.values.size === 400);

    // Back to the default.
    await page.getByTestId('param-reset-size').click();
    await waitFor('size reset', () => paramsFile('starter'), (p) => !('size' in p.values));
    await waitFor('default size on the page', () => titleStyle('starter'), (s) => s.size === '120px');
  });

  it("takes an agent's direct edits to params.json and to the page", async () => {
    const dir = join(session.projectDir, 'templates', 'starter');
    const params = await paramsFile('starter');
    await writeFile(join(dir, 'params.json'), JSON.stringify({ ...params, values: { ...params.values, size: 200, background: '#204060' } }, null, 2));
    await waitFor('agent values on the page', () => titleStyle('starter'), (s) => s.size === '200px' && s.background === 'rgb(32, 64, 96)');
    await waitFor('agent value in the panel', () => page.getByTestId('param-size').inputValue(), (v) => v === '200');

    // A wrong value is reported and the default is used; the piece still runs.
    await writeFile(join(dir, 'params.json'), JSON.stringify({ schema: 'aulve.params/1', values: { size: 'big' } }, null, 2));
    await page.getByTestId('param-issues').waitFor();
    expect(await page.getByTestId('param-issues').textContent()).toContain('size');
    await waitFor('default size', () => titleStyle('starter'), (s) => s.size === '120px');

    // The page itself changes: it is loaded again.
    const html = await readFile(join(dir, 'index.html'), 'utf8');
    await writeFile(join(dir, 'index.html'), html.replace('<div id="title"></div>', '<div id="title"></div><div id="added">new</div>'));
    await waitFor('page loaded again', async () => ((await pieceFrame('starter')).evaluate("document.getElementById('added')?.textContent ?? null") as Promise<string | null>).catch(() => null), (v) => v === 'new');
    await expectShown(89);
  });

  it('says which frame a failing template broke on', async () => {
    const dir = join(session.projectDir, 'templates', 'starter');
    const html = await readFile(join(dir, 'index.html'), 'utf8');
    await writeFile(join(dir, 'index.html'), html.replace('render({ frame, params }) {', "render({ frame, params }) {\n          if (frame === 30) throw new Error('broken at thirty');"));
    await waitFor('reloaded', stage, (s) => s.ready && s.shown !== null);
    await page.keyboard.press('Home');
    await h.press('Shift+ArrowRight', 3);
    await waitFor('error shown', stage, (s) => s.error === 'render');
    const text = await page.getByTestId('piece-error').textContent();
    expect(text).toContain('broken at thirty');
    expect(text).toMatch(/30/);
    await page.screenshot({ path: shot('piece-error') });
    await writeFile(join(dir, 'index.html'), html);
    await waitFor('fixed', stage, (s) => s.ready && s.error === '');
  });

  it('keeps the page off the network and away from the app', async () => {
    const frame = await pieceFrame('starter');
    const probe = await frame.evaluate(`(async () => {
      const net = await fetch('https://example.com/').then(() => 'reached', () => 'blocked');
      let parentDoc = 'blocked';
      try {
        void window.parent.document.title;
        parentDoc = 'reached';
      } catch {
        // cross-origin
      }
      const own = await fetch('/template.json').then((r) => (r.ok ? 'ok' : 'status ' + r.status), () => 'failed');
      const outside = await fetch('/..%2F..%2Faulve.json').then((r) => (r.ok ? 'reached' : 'status ' + r.status), () => 'failed');
      return { net, parentDoc, api: typeof window.aulve, own, outside };
    })()`);
    expect(probe).toEqual({ net: 'blocked', parentDoc: 'blocked', api: 'undefined', own: 'ok', outside: expect.stringMatching(/^status 40[34]$/) });
  });

  it('changes the format from the panel', async () => {
    const duration = page.getByTestId('format-duration');
    await duration.fill('60');
    await duration.press('Enter');
    await waitFor('format in params.json', () => paramsFile('starter'), (p) => p.format?.durationInFrames === 60);
    await h.focusBody();
    await page.keyboard.press('End');
    await expectShown(59);
  });

  it('keeps every change as a step that can be compared and restored', async () => {
    await page.getByTestId('param-view-history').click();
    await page.getByTestId('history').waitFor();
    const steps = page.getByTestId('history-step');
    await steps.first().waitFor();
    const kinds = await steps.evaluateAll((els) => els.map((e) => [Number(e.getAttribute('data-n')), e.getAttribute('data-by'), e.getAttribute('data-kind')]));
    expect(kinds[0]).toEqual([kinds.length, 'person', 'params']); // newest first: the format change
    expect(kinds.at(-1)).toEqual([1, 'person', 'create']);
    expect(kinds.some(([, by, kind]) => by === 'file' && kind === 'files')).toBe(true); // the page edited outside Aulve

    // Back to the piece as it was made: values, format and the page all return.
    await page.locator('[data-testid="history-step"][data-n="1"]').click();
    await page.getByTestId('history-restore').click();
    await waitFor('values restored', () => paramsFile('starter'), (p) => Object.keys(p.values).length === 0 && p.format === undefined);
    await waitFor('page restored', async () => ((await pieceFrame('starter')).evaluate("document.getElementById('added')?.textContent ?? null") as Promise<string | null>).catch(() => 'x'), (v) => v === null);
    const newest = steps.first();
    await waitFor('restore step', () => newest.getAttribute('data-kind'), (k) => k === 'restore');
    const n = Number(await newest.getAttribute('data-n'));
    expect(n).toBe(kinds.length + 1);
    // It is selected, compared with the step before it: the page's line and the bad value went back.
    const diff = page.getByTestId('history-diff');
    await page.locator('[data-testid="history-file"][data-path="index.html"][data-change="changed"]').waitFor();
    expect(await diff.locator('[data-testid="history-value"][data-key="size"]').count()).toBe(1);
    expect(await diff.locator('[data-testid="history-value"][data-key="@format"]').count()).toBe(1);
    await page.screenshot({ path: shot('piece-history') });

    // Compared with step 1 itself (Ctrl+click, Command+click on macOS): nothing differs.
    await page.locator('[data-testid="history-step"][data-n="1"]').click({ modifiers: ['ControlOrMeta'] });
    await waitFor('compared with step 1', () => diff.getAttribute('data-a'), (a) => a === '1');
    expect(await diff.getAttribute('data-b')).toBe(String(n));
    expect(await diff.getByTestId('history-file').count()).toBe(0);
    expect(await diff.getByTestId('history-value').count()).toBe(0);

    await page.getByTestId('param-view-params').click();
    await waitFor('default title back in the panel', () => page.getByTestId('param-title').inputValue(), (v) => v === 'Hello, Aulve');
  });
});
