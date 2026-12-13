/**
 * End-to-end: "New project" on a folder that already holds files. The person sees what is there and
 * what Aulve adds; agreeing creates the project in place, leaves their files alone and adds the
 * folder's videos as links. A folder that is already a project is offered for opening instead.
 */
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { OpenProject, Result } from '../src/shared/api.js';
import { type Session, canRunE2e, captureFailure, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;

/** Answers the folder picker with `dir` and every message box with `response`, recording what the boxes said. */
async function stubDialogs(dir: string, response: number, checkboxChecked = true): Promise<void> {
  await session.app.evaluate(({ dialog }, [picked, answer, checked]) => {
    const g = globalThis as unknown as { shownBoxes: Array<{ message: string; detail: string; checkboxLabel?: string }> };
    g.shownBoxes = [];
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog;
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const o = args[args.length - 1] as { message: string; detail: string; checkboxLabel?: string };
      g.shownBoxes.push({ message: o.message, detail: o.detail, ...(o.checkboxLabel && { checkboxLabel: o.checkboxLabel }) });
      return { response: answer, checkboxChecked: checked };
    }) as typeof dialog.showMessageBox;
  }, [dir, response, checkboxChecked] as [string, number, boolean]);
}
const shownBoxes = () => session.app.evaluate(() => (globalThis as unknown as { shownBoxes: Array<{ message: string; detail: string; checkboxLabel?: string }> }).shownBoxes);

describe.skipIf(!canRunE2e)('new project in a folder with files e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('起始 项目', ['cfr30.webm']);
    page = session.page;
  });
  afterEach(async (ctx) => {
    if (ctx.task.result?.state === 'fail') await captureFailure(page, ctx.task.name);
  });
  afterAll(async () => {
    await session?.close();
  });

  it('shows what is in the folder, creates the project there, keeps the files and adds the video in place', async () => {
    const dir = join(session.root, '我的 项目');
    await mkdir(dir);
    await copyFile(join(session.clips, 'cfr30.webm'), join(dir, '成片 最终版.webm'));
    await writeFile(join(dir, '脚本.txt'), 'mine');

    // Cancel first: nothing is created.
    await stubDialogs(dir, 1);
    expect(await session.api((a) => a.project.createInteractive())).toBeNull();
    const [box] = await shownBoxes();
    expect(box!.detail).toContain('成片 最终版.webm');
    expect(box!.checkboxLabel).toBeTruthy();
    await expect(readFile(join(dir, 'aulve.json'), 'utf8')).rejects.toThrow();

    await stubDialogs(dir, 0);
    const created = (await session.api((a) => a.project.createInteractive())) as Result<OpenProject>;
    expect(created.ok).toBe(true);
    expect(await readFile(join(dir, '脚本.txt'), 'utf8')).toBe('mine');
    const listed = await waitFor('the video added', () => session.api((a) => a.media.list()), (r) => r.ok && r.value.length === 1, 60_000);
    // A link to the file where it is: project-relative, nothing copied into media/.
    expect(JSON.parse(await readFile(join(dir, 'aulve.json'), 'utf8')).media[0].path).toBe('成片 最终版.webm');
    expect(listed.ok && listed.value[0]!.ref.id).toBe('m1');
    await waitFor('media list in the window', () => page.locator('[data-testid^="media-item-"]').count(), (n) => n === 1);

    // Picking the same folder again offers to open it.
    await stubDialogs(dir, 0);
    const reopened = (await session.api((a) => a.project.createInteractive())) as Result<OpenProject>;
    expect(reopened.ok).toBe(true);
    expect((await shownBoxes())[0]!.detail).toBe(dir);
  });
});
