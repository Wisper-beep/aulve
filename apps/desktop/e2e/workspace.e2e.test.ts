/**
 * End-to-end: the workspace (docs/01-DESIGN.md section 18). Media open in tabs that remember where
 * they were left; tabs close with their cross and Ctrl+W; the file tree lists the project folder,
 * opens project media in a tab and adds a loose video in place on a double click; "Reduce motion"
 * in the View menu marks the page; the annotations view lists, filters and jumps to annotations; the top bar has the logo and a menu bar.
 */
import { copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Session, canRunE2e, captureFailure, helpers, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
let h: ReturnType<typeof helpers>;
const shot = (name: string) => join(outDir, `${name}${process.env.AULVE_E2E_WINDOW ? `-${process.env.AULVE_E2E_WINDOW}` : ''}.png`);
const tabIds = () => page.locator('[data-testid="tab-bar"] [role="tab"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-tab')));
const activeTab = () => page.locator('[data-testid="tab-bar"] [aria-selected="true"]').getAttribute('data-tab');

describe.skipIf(!canRunE2e)('workspace e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('工作区 项目', ['cfr30.webm', 'ntsc.webm']);
    page = session.page;
    h = helpers(page);
  });
  afterEach(async (ctx) => {
    if (ctx.task.result?.state === 'fail') await captureFailure(page, ctx.task.name);
  });
  afterAll(async () => {
    await session?.close();
  });

  it('opens media in tabs that remember their frame; closes them with the cross and Ctrl+W', async () => {
    await h.selectMedia('m1');
    await h.gotoFrame(30);
    await h.selectMedia('m2');
    await h.gotoFrame(12);
    expect(await tabIds()).toEqual(['m1', 'm2']);
    expect(await activeTab()).toBe('m2');

    // Back to m1 by its tab: the frame it was left at.
    await page.getByTestId('tab-m1').click();
    await h.expectFrame(30);
    await page.getByTestId('tab-m2').click();
    await h.expectFrame(12);
    await page.waitForTimeout(300);
    await page.screenshot({ path: shot('workspace-tabs') });

    await page.getByTestId('tab-close-m2').click();
    await waitFor('m2 closed', tabIds, (ids) => ids.join() === 'm1');
    expect(await activeTab()).toBe('m1');
    await h.expectFrame(30);
    await h.focusBody();
    await page.keyboard.press('Control+w');
    await waitFor('no tabs', () => page.getByTestId('tab-bar').count(), (n) => n === 0);
  });

  it('lists the project folder; opens media from the tree and adds a loose video in place', async () => {
    const tree = page.getByTestId('file-tree');
    await tree.waitFor();
    // Both clips live outside the project folder.
    await waitFor('media outside the folder', () => page.getByTestId('tree-outside').count(), (n) => n === 2);
    await page.locator('[data-testid="tree-outside"][data-media="m2"]').click();
    await waitFor('m2 open', activeTab, (id) => id === 'm2');

    await copyFile(join(session.clips, 'offset.webm'), join(session.projectDir, '片段 内.webm'));
    await writeFile(join(session.projectDir, '说明.txt'), 'notes');
    await page.getByTestId('tree-refresh').click();
    const loose = page.locator('[data-testid="tree-row"][data-path="片段 内.webm"]');
    await loose.waitFor();
    expect(await loose.getAttribute('data-media')).toBeNull();
    expect(await page.locator('[data-testid="tree-row"][data-path="说明.txt"]').count()).toBe(1);
    // Hidden entries are left out.
    expect(await page.locator('[data-testid="tree-row"][data-path=".aulve"]').count()).toBe(0);

    await loose.dblclick();
    await waitFor('added as m3', () => loose.getAttribute('data-media'), (m) => m === 'm3', 60_000);
    await loose.click();
    await waitFor('m3 open', activeTab, (id) => id === 'm3');
    await page.waitForTimeout(300);
    await page.screenshot({ path: shot('workspace-tree') });
  });

  it('lists the annotations of all media; filters them; a click opens the media at the annotation with its range and a ring', async () => {
    const add = (input: unknown) => session.api((api, arg) => api.annotations.add(arg as never), input);
    for (const input of [
      { media: 'm1', kind: 'region', at: '01s00f', geometry: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 }, mark: 'keep', tags: ['logo'], text: 'Logo 别动' },
      { media: 'm1', kind: 'range', at: '02s00f..02s10f', mark: 'change', text: '这里推近' },
      { media: 'm2', kind: 'region', at: '00s20f..01s05f', geometry: { x: 0.5, y: 0.4, w: 0.3, h: 0.3 }, tags: ['logo'], text: '参考的转场' },
    ]) {
      const r = await add(input);
      if (!(r as { ok: boolean }).ok) throw new Error(`annotation failed: ${JSON.stringify(r)}`);
    }
    await h.selectMedia('m1');
    await page.getByTestId('nav-annotations').click();
    const items = page.getByTestId('annview-item');
    await waitFor('three annotations', () => items.count(), (n) => n === 3);
    expect(await page.getByTestId('annview-group').evaluateAll((els) => els.map((e) => e.getAttribute('data-media')))).toEqual(['m1', 'm2']);

    // Search by text, then filter by a tag across media.
    await page.getByTestId('annview-search').fill('推近');
    await waitFor('search', () => items.count(), (n) => n === 1);
    await page.getByTestId('annview-search').fill('');
    await waitFor('search cleared', () => items.count(), (n) => n === 3);
    await page.getByTestId('annview-tag').first().click();
    await waitFor('tag filter', () => items.evaluateAll((els) => els.map((e) => e.getAttribute('data-media')).join()), (v) => v === 'm1,m2');
    await page.waitForTimeout(250);
    await page.screenshot({ path: shot('workspace-annotations') });

    // A click on m2's annotation while m1 is on screen: m2's tab, its first frame, its range, a ring.
    await items.filter({ hasText: '参考的转场' }).click();
    await waitFor('m2 on screen', () => page.locator('[data-testid="preview"]').getAttribute('data-media'), (m) => m === 'm2');
    await h.expectFrame(20);
    expect(await activeTab()).toBe('m2');
    await waitFor('range selected', () => page.getByTestId('timeline').getAttribute('data-selection'), (v) => v === '20-35');
    await page.getByTestId('ann-ping').waitFor({ state: 'attached' });
    await page.waitForTimeout(120);
    await page.screenshot({ path: shot('workspace-annotation-jump') });

    // And back to m1's region at 01s00f.
    await page.getByTestId('annview-tag-filter').click();
    await items.filter({ hasText: 'Logo 别动' }).click();
    await waitFor('m1 on screen', () => page.locator('[data-testid="preview"]').getAttribute('data-media'), (m) => m === 'm1');
    await h.expectFrame(30);
    await page.getByTestId('nav-media').click();
  });

  it('links annotations across media: the link form, a line in the view, a jump through it, the back-link; tags in Chinese', async () => {
    const items = page.getByTestId('annview-item');
    await page.getByTestId('nav-annotations').click();
    await items.filter({ hasText: '这里推近' }).click();
    await waitFor('editor', () => page.getByTestId('ann-editor').getAttribute('data-id'), (id) => id === 'a-0002');

    // Link a-0002 (m1) to a-0003 (m2): "make it like".
    await page.getByTestId('link-add').click();
    await page.getByTestId('link-rel-like').click();
    await page.getByTestId('link-target').fill('参考');
    await waitFor('one match', () => page.getByTestId('link-option').count(), (n) => n === 1);
    await page.getByTestId('link-option').click();
    await page.getByTestId('link-note').fill('照这个推');
    await page.getByTestId('link-confirm').click();
    await waitFor('link row', () => page.getByTestId('link-row').getAttribute('data-to'), (v) => v === 'a-0003');
    await waitFor('a line in the view', () => page.getByTestId('annview-list').getAttribute('data-lines'), (n) => n === '1');
    expect(await page.getByTestId('annview-line').getAttribute('data-rel')).toBe('like');

    // A tag typed with a # and capitals: stored lowercase, listed in the tag index.
    await page.getByTestId('tag-input').fill('#片头Logo');
    await page.getByTestId('tag-input').press('Enter');
    await waitFor('custom tag', () => page.getByTestId('custom-tag').allTextContents(), (v) => v.join().includes('#片头logo'));
    await waitFor('tag index', () => page.getByTestId('annview-index-tag').allTextContents(), (v) => v.some((x) => x.startsWith('#片头logo')));

    // A same-media link drawn on the timeline, set through the app's API.
    const r = await session.api((api) => api.annotations.update('a-0001', { links: [{ to: { media: 'm1', id: 'a-0002' }, rel: 'same' }] }));
    if (!(r as { ok: boolean }).ok) throw new Error(`link failed: ${JSON.stringify(r)}`);
    await waitFor('two lines', () => page.getByTestId('annview-list').getAttribute('data-lines'), (n) => n === '2');
    await page.getByTestId('annview-item').filter({ hasText: '这里推近' }).hover();
    await page.waitForTimeout(500);
    await page.screenshot({ path: shot('workspace-links') });

    // Through the link to m2: its editor shows where the link comes from.
    await page.getByTestId('link-row').click();
    await waitFor('m2 on screen', () => page.locator('[data-testid="preview"]').getAttribute('data-media'), (m) => m === 'm2');
    await h.expectFrame(20);
    await waitFor('back-link', () => page.getByTestId('backlink-row').getAttribute('data-from'), (v) => v === 'a-0002');
    await page.getByTestId('nav-media').click();
  });

  it('one top bar: logo and menus, no app name; "Reduce motion" in the View menu marks the page and is kept', async () => {
    const bar = page.getByTestId('title-bar');
    expect(await bar.locator('text=Aulve').count()).toBe(0);
    for (const name of ['file', 'view']) expect(await page.getByTestId(`menubar-${name}`).isVisible()).toBe(true);
    // Alt+F opens the File menu.
    await h.focusBody();
    await page.keyboard.press('Alt+f');
    await page.getByTestId('menubar-import').waitFor();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    await page.screenshot({ path: shot('workspace-titlebar'), clip: { x: 0, y: 0, width: 1200, height: 60 } });

    await page.getByTestId('menubar-view').click();
    await page.getByTestId('menu-motion').click();
    await waitFor('reduced', () => page.evaluate('document.documentElement.dataset.motion ?? null'), (v) => v === 'reduced');
    expect((await session.api((a) => a.settings.get())).motion).toBe('reduced');
    await page.keyboard.press('Escape');
    await page.getByTestId('menubar-view').click();
    await page.getByTestId('menu-motion').click();
    await waitFor('back to system', () => page.evaluate('document.documentElement.dataset.motion ?? null'), (v) => v === null);
    await page.keyboard.press('Escape');
  });
});
