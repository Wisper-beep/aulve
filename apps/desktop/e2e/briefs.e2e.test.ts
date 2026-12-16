/**
 * End-to-end: compose a brief from the selection and its annotations, hand it
 * to an agent (file + clipboard guidance), edit it, save a draft, mark done.
 * Checked against the brief files the app writes. Needs `npm run build` and uv.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Brief } from '@aulve/core';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Session, canRunE2e, captureFailure, helpers, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
let h: ReturnType<typeof helpers>;

async function briefFile(id: string): Promise<Brief | null> {
  try {
    return JSON.parse(await readFile(join(session.projectDir, 'briefs', `${id}.brief.json`), 'utf8')) as Brief;
  } catch {
    return null;
  }
}

const waitBrief = async (id: string, ok: (b: Brief) => boolean, what: string) =>
  (await waitFor(what, () => briefFile(id), (b) => b !== null && ok(b))) as Brief;

const pressed = (testid: string) => page.getByTestId(testid).getAttribute('aria-pressed');

describe.skipIf(!canRunE2e)('brief e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('需求包 项目', ['cfr30.webm']);
    page = session.page;
    h = helpers(page);
    await h.selectMedia('m1');
    const add = (input: unknown) => session.api((api, arg) => api.annotations.add(arg as never), input);
    for (const input of [
      { media: 'm1', kind: 'region', at: '00s15f', geometry: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, text: '片头不用管' },
      { media: 'm1', kind: 'range', at: '01s00f..01s10f', mark: 'keep', tags: ['timing'] },
      { media: 'm1', kind: 'point', at: '01s05f', geometry: { x: 0.5, y: 0.5 }, mark: 'change', tags: ['camera', 'easing'], text: '推近要慢一点' },
    ]) {
      const r = await add(input);
      if (!(r as { ok: boolean }).ok) throw new Error(`annotation failed: ${JSON.stringify(r)}`);
    }
    await waitFor('timeline lane', () => page.getByTestId('timeline').getAttribute('data-annotations'), (v) => v === '3');
  });

  afterAll(async () => {
    await session?.close();
  });

  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail') await captureFailure(page, task.name);
  });

  it('prefills a brief from the selection and hands it to an agent', async () => {
    await h.gotoFrame(30);
    await h.press('i');
    await h.press('Shift+ArrowRight', 3);
    await h.press('o');
    await waitFor('selection', () => page.getByTestId('timeline').getAttribute('data-selection'), (v) => v === '30-60');

    await h.press('Control+Enter');
    await page.getByTestId('brief-composer').waitFor();
    await page.getByTestId('brief-ann-a-0003').waitFor();
    // Only the annotations inside the selection, the focus tags they carry, and a title from the first note.
    expect(await page.getByTestId('brief-ann-a-0002').isChecked()).toBe(true);
    expect(await page.getByTestId('brief-ann-a-0003').isChecked()).toBe(true);
    expect(await page.getByTestId('brief-ann-a-0001').count()).toBe(0);
    expect(await page.getByTestId('brief-title').inputValue()).toBe('推近要慢一点');
    expect([await pressed('brief-focus-camera'), await pressed('brief-focus-easing'), await pressed('brief-focus-timing'), await pressed('brief-focus-color')]).toEqual(['true', 'true', 'true', 'false']);

    await page.getByTestId('brief-goal-fix').check();
    await page.getByTestId('brief-avoid-color').click();
    await page.getByTestId('brief-intent').fill('镜头推近再慢一点，落在第二拍上');
    await page.getByTestId('brief-acceptance').fill('推近结束落在 02s00f ±2f\n不要改配色');
    await page.screenshot({ path: join(outDir, 'brief-composer.png') });
    await page.getByTestId('brief-intent').press('Control+Enter');

    const b = await waitBrief('b-0001', (x) => x.status === 'sent', 'brief sent');
    expect(b).toMatchObject({
      schema: 'aulve.brief/1',
      title: '推近要慢一点',
      goal: 'fix',
      intent: '镜头推近再慢一点，落在第二拍上',
      sources: [{ media: 'm1', range: '01s00f..02s00f', frames: [30, 60] }],
      annotations: ['a-0003'],
      keep: ['a-0002'],
      avoid: ['color'],
      acceptance: ['推近结束落在 02s00f ±2f', '不要改配色'],
    });
    expect([...b.focus].sort()).toEqual(['camera', 'easing', 'timing']);
    expect(b.sources[0]?.time?.[0]).toBe(1);
    expect(b.sources[0]?.time?.[1]).toBeCloseTo(61 / 30, 5);
    expect(b.sent_at).toBeDefined();

    const clip = await session.app.evaluate(({ clipboard }) => clipboard.readText());
    expect(clip).toContain('b-0001');
    expect(clip).toContain('briefs/b-0001.brief.json');
    expect(clip).toContain(session.projectDir);
    expect(clip).toContain('m1@01s00f..02s00f');

    // The briefs panel opens on the new brief.
    await page.getByTestId('brief-item-b-0001').waitFor();
    expect(await page.getByTestId('brief-view').getAttribute('data-id')).toBe('b-0001');
    // The view opens on the draft; it shows "sent" once the window hears of the send.
    await page.getByTestId('brief-view').locator('[data-testid=brief-status][data-status=sent]').waitFor();
    await page.screenshot({ path: join(outDir, 'brief-view.png') });
  });

  it('edits a brief without changing its status', async () => {
    await page.getByTestId('brief-edit').click();
    await page.getByTestId('brief-composer').waitFor();
    expect(await page.getByTestId('brief-intent').inputValue()).toBe('镜头推近再慢一点，落在第二拍上');
    await page.getByTestId('brief-title').fill('推镜头放慢');
    await page.getByTestId('brief-save-draft').click();
    const b = await waitBrief('b-0001', (x) => x.title === '推镜头放慢', 'title updated');
    expect(b.status).toBe('sent');
    expect(b.keep).toEqual(['a-0002']);
    expect(b.updated_at).toBeDefined();
    expect(b.skip_confirmation).toBeUndefined();

    // Marked as a small change: an agent may act on it without waiting for a confirmation; and back.
    await page.getByTestId('brief-edit').click();
    await page.getByTestId('brief-skip-confirmation').click();
    await page.getByTestId('brief-save-draft').click();
    expect((await waitBrief('b-0001', (x) => x.skip_confirmation === true, 'marked as not needing confirmation')).status).toBe('sent');
    await page.getByTestId('brief-view').getByTestId('brief-skip-badge').waitFor();
    await page.getByTestId('brief-edit').click();
    expect(await page.getByTestId('brief-skip-confirmation').isChecked()).toBe(true);
    await page.getByTestId('brief-skip-confirmation').click();
    await page.getByTestId('brief-save-draft').click();
    await waitBrief('b-0001', (x) => x.skip_confirmation === false, 'needs confirmation again');
    await page.getByTestId('brief-view').getByTestId('brief-skip-badge').waitFor({ state: 'detached' });
  });

  it('saves a draft for the whole media from the toolbar', async () => {
    await page.getByTestId('nav-media').click();
    await h.focusBody();
    await h.press('Escape'); // clear the selection
    await waitFor('selection cleared', () => page.getByTestId('timeline').getAttribute('data-selection'), (v) => v === '');
    await page.getByTestId('cmd-send-to-agent').click();
    await page.getByTestId('brief-composer').waitFor();
    await page.getByTestId('brief-ann-a-0001').waitFor();
    expect(await page.getByTestId('brief-source-whole').isChecked()).toBe(true);
    await page.getByTestId('brief-goal-analyze').check();
    await page.getByTestId('brief-save-draft').click();
    const b = await waitBrief('b-0002', () => true, 'draft written');
    expect(b).toMatchObject({ status: 'draft', goal: 'analyze', title: '片头不用管', sources: [{ range: '00s00f..02s29f', frames: [0, 89] }], annotations: ['a-0001', 'a-0003'], keep: ['a-0002'] });
    expect(b.sent_at).toBeUndefined();
  });

  it('marks a brief done and lists the newest first', async () => {
    await page.getByTestId('brief-item-b-0001').click();
    // Both briefs show a done button: wait until the view has switched.
    await waitFor('view switched', () => page.getByTestId('brief-view').getAttribute('data-id'), (v) => v === 'b-0001');
    await page.getByTestId('brief-done').click();
    await waitBrief('b-0001', (x) => x.status === 'done', 'done');
    expect((await briefFile('b-0002'))?.status).toBe('draft');
    const order = await page.locator('[data-testid^="brief-item-"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')));
    expect(order).toEqual(['brief-item-b-0002', 'brief-item-b-0001']);
  });
});
