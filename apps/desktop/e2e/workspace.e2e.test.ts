/**
 * End-to-end: the workspace (docs/01-DESIGN.md section 18). Media open in tabs that remember where
 * they were left; tabs close with their cross and Ctrl+W; the file tree lists the project folder,
 * opens project media in a tab and adds a loose video in place on a double click; "Reduce motion"
 * in the View menu marks the page; the top bar has the logo and a menu bar.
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
