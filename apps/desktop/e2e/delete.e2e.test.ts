/**
 * End-to-end: deleting (docs/01-DESIGN.md section 18). A media is removed from the media panel
 * with its annotations, analyses and the links to it, its copy in media/ too when checked, and
 * undo brings it all back; media outside the project lose only their place in it. A brief (a sent
 * one warns), a piece and a plain file go from the file tree (right click, the Delete key); Aulve's
 * own files are refused. A tag comes off every annotation and back with undo. The id of removed
 * media is not given again. Deleted things reach the recycle bin (a folder in tests) at the next
 * deletion; only the last one waits in .aulve/trash.
 */
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Session, canRunE2e, captureFailure, helpers, outDir, startSession, trashDir, waitFor } from './harness.js';

let session: Session;
let page: Page;
let h: ReturnType<typeof helpers>;
const shot = (name: string) => join(outDir, `${name}${process.env.AULVE_E2E_WINDOW ? `-${process.env.AULVE_E2E_WINDOW}` : ''}.png`);
const tabIds = () => page.locator('[data-testid="tab-bar"] [role="tab"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-tab')));
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );
const effects = () => page.getByTestId('delete-effects').locator('li').evaluateAll((els) => els.map((e) => e.getAttribute('data-effect')));
const ok = <T,>(r: unknown): T => {
  const x = r as { ok: boolean; value?: T; error?: unknown };
  if (!x.ok) throw new Error(`failed: ${JSON.stringify(x.error)}`);
  return x.value as T;
};
const confirm = async () => {
  await page.getByTestId('delete-confirm').click();
  await page.getByTestId('delete-dialog').waitFor({ state: 'detached' });
};
const row = (path: string) => page.locator(`[data-testid="tree-row"][data-path="${path}"]`);

describe.skipIf(!canRunE2e)('deleting e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    await rm(trashDir, { recursive: true, force: true });
    session = await startSession('删除 项目', ['cfr30.webm', 'ntsc.webm']);
    page = session.page;
    h = helpers(page);
  });
  afterEach(async (ctx) => {
    if (ctx.task.result?.state === 'fail') await captureFailure(page, ctx.task.name);
  });
  afterAll(async () => {
    await session?.close();
  });

  it('removes a media with its annotations, analyses and links, and its copy; undo brings it all back', async () => {
    const added = ok<{ added: Array<{ ref: { id: string } }> }>(await session.api((api, arg) => api.media.importFiles([arg as string], 'copy'), join(session.clips, 'offset.webm')));
    expect(added.added.map((m) => m.ref.id)).toEqual(['m3']);
    const copy = join(session.projectDir, 'media', 'offset.webm');
    expect(await exists(copy)).toBe(true);
    const add = async (input: unknown) => ok<{ id: string }>(await session.api((api, arg) => api.annotations.add(arg as never), input));
    const a1 = await add({ media: 'm3', kind: 'range', at: '#1..#5', text: '要删的标注' });
    await add({ media: 'm3', kind: 'comment', at: '#2', text: '也会删' });
    await add({ media: 'm1', kind: 'range', at: '#3', links: [{ to: { media: 'm3', id: a1.id }, rel: 'like' }] });
    await h.selectMedia('m3');
    await waitFor('m3 tab', tabIds, (ids) => ids.includes('m3'));

    // The row's remove button shows on hover.
    await page.getByTestId('media-item-m3').hover();
    await page.getByTestId('media-remove-m3').click();
    const dialog = page.getByTestId('delete-dialog');
    await dialog.waitFor();
    expect(await dialog.getAttribute('data-kind')).toBe('media');
    expect(await effects()).toEqual(['annotations', 'analyses', 'links']);
    expect(await page.getByTestId('delete-file').isChecked()).toBe(true); // its copy in media/
    await page.waitForTimeout(200);
    await page.screenshot({ path: shot('delete-media-dialog') });
    await confirm();

    await waitFor('m3 gone', () => page.getByTestId('media-item-m3').count(), (n) => n === 0);
    expect(await tabIds()).not.toContain('m3');
    expect(await exists(copy)).toBe(false);
    expect(await exists(join(session.projectDir, 'analysis', 'm3'))).toBe(false);
    const m1 = ok<Array<{ links?: unknown }>>(await session.api((api) => api.annotations.list('m1')));
    expect(m1[0]!.links).toBeUndefined();

    await page.getByTestId('notice-action').click(); // undo
    await waitFor('m3 back', () => page.getByTestId('media-item-m3').count(), (n) => n === 1);
    expect(await exists(copy)).toBe(true);
    expect(await exists(join(session.projectDir, 'analysis', 'm3'))).toBe(true);
    expect(ok<unknown[]>(await session.api((api) => api.annotations.list('m3')))).toHaveLength(2);
    const back = ok<Array<{ links?: Array<{ to: { id: string } }> }>>(await session.api((api) => api.annotations.list('m1')));
    expect(back[0]!.links?.[0]?.to.id).toBe(a1.id);
  });

  it('removes a media outside the project from the file tree without touching its file; its id is not given again', async () => {
    const outside = page.locator('[data-testid="tree-outside"][data-media="m2"]');
    await outside.click({ button: 'right' });
    await page.getByTestId('tree-delete').click();
    await page.getByTestId('delete-dialog').waitFor();
    expect(await effects()).toEqual(['analyses', 'outside']);
    expect(await page.getByTestId('delete-file').count()).toBe(0);
    await confirm();
    await waitFor('m2 gone', () => page.getByTestId('media-item-m2').count(), (n) => n === 0);
    expect(await exists(join(session.clips, 'ntsc.webm'))).toBe(true);

    // The same file again: a new id, not m2.
    const again = ok<{ added: Array<{ ref: { id: string } }> }>(await session.api((api, arg) => api.media.importFiles([arg as string], 'link'), join(session.clips, 'ntsc.webm')));
    expect(again.added.map((m) => m.ref.id)).toEqual(['m4']);
  });

  it('deletes a sent brief, a piece and a plain file from the file tree; refuses Aulve’s own files', async () => {
    const brief = ok<{ id: string }>(await session.api((api) => api.briefs.create({ title: '要删的需求包', goal: 'analyze', sources: [{ media: 'm1', range: '#1..#5' }] })));
    ok(await session.api((api, id) => api.briefs.send(id as string), brief.id));
    await page.getByTestId('tree-refresh').click();
    if ((await row('briefs').getAttribute('aria-expanded')) !== 'true') await row('briefs').click();
    const briefRow = row(`briefs/${brief.id}.brief.json`);
    await briefRow.click({ button: 'right' });
    await page.getByTestId('tree-delete').click();
    await page.getByTestId('delete-dialog').waitFor();
    expect(await page.getByTestId('delete-dialog').getAttribute('data-kind')).toBe('brief');
    await page.getByTestId('delete-sent').waitFor(); // a sent brief warns
    await confirm();
    await waitFor('brief gone', () => briefRow.count(), (n) => n === 0);
    expect(ok<{ briefs: unknown[] }>(await session.api((api) => api.briefs.list())).briefs).toHaveLength(0);

    // A piece, from the pieces panel's row button.
    ok(await session.api((api) => api.pieces.create('starter')));
    await page.getByTestId('nav-pieces').click();
    await page.getByTestId('piece-item-starter').hover();
    await page.getByTestId('piece-delete-starter').click();
    await page.getByTestId('delete-dialog').waitFor();
    expect(await page.getByTestId('delete-dialog').getAttribute('data-kind')).toBe('piece');
    await confirm();
    await waitFor('piece gone', () => page.getByTestId('piece-item-starter').count(), (n) => n === 0);
    expect(await exists(join(session.projectDir, 'templates', 'starter'))).toBe(false);
    await page.getByTestId('nav-media').click();

    // A plain file, with the Delete key on its row.
    await mkdir(join(session.projectDir, '笔记'), { recursive: true });
    await writeFile(join(session.projectDir, '笔记', '想法.txt'), 'a');
    await page.getByTestId('tree-refresh').click();
    await row('笔记').click();
    await row('笔记/想法.txt').focus();
    await page.keyboard.press('Delete');
    await page.getByTestId('delete-dialog').waitFor();
    expect(await page.getByTestId('delete-dialog').getAttribute('data-kind')).toBe('path');
    await confirm();
    await waitFor('file gone', () => row('笔记/想法.txt').count(), (n) => n === 0);

    // aulve.json is Aulve's: no dialog, a warning.
    await row('aulve.json').click({ button: 'right' });
    await page.getByTestId('tree-delete').click();
    await waitFor('refused', () => page.getByTestId('notice').getAttribute('data-intent'), (i) => i === 'warning');
    expect(await page.getByTestId('delete-dialog').count()).toBe(0);
    expect(await exists(join(session.projectDir, 'aulve.json'))).toBe(true);

    // Each deletion sent the one before it on to the recycle bin (the undone one never went); the
    // last one waits in .aulve/trash for its undo.
    const binned = await waitFor('in the bin', () => readdir(trashDir).catch(() => [] as string[]), (names) => names.length === 3, 10_000);
    expect(binned.map((n) => n.replace(/^\d+-\d{8}-\d{6} /, '')).sort()).toEqual([`brief ${brief.id}`, 'media m2', 'piece starter']);
    expect((await readdir(join(session.projectDir, '.aulve', 'trash'))).map((n) => n.replace(/^\d{8}-\d{6} /, ''))).toEqual(['path 笔记_想法.txt']);
  });

  it('takes a tag off every annotation and puts it back with undo', async () => {
    const add = async (input: unknown) => ok<{ id: string }>(await session.api((api, arg) => api.annotations.add(arg as never), input));
    await add({ media: 'm1', kind: 'range', at: '#10', tags: ['镜头'] });
    await add({ media: 'm3', kind: 'range', at: '#11', tags: ['镜头', 'logo'] });
    await page.getByTestId('nav-annotations').click();
    await page.locator('[data-testid="annview-index-tag"][data-tag="镜头"]').click({ button: 'right' });
    await page.getByTestId('annview-tag-remove').click();
    const tagged = async () => ok<Array<{ tags: string[] }>>(await session.api((api) => api.annotations.list())).filter((a) => a.tags.includes('镜头')).length;
    await waitFor('tag removed', tagged, (n) => n === 0);
    await page.getByTestId('notice-action').click();
    await waitFor('tag back', tagged, (n) => n === 2);
    await page.getByTestId('nav-media').click();
  });
});
