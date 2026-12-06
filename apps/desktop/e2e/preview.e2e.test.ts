/**
 * End-to-end: import synthetic clips into the real app and check that the frame
 * on screen is exactly the frame the timeline says, while stepping with the
 * keyboard and after playback. Needs `npm run build` and uv.
 *
 * The clips draw their own frame index, so screenshots in e2e-output/ can be
 * checked by eye as well.
 */
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Session, canRunE2e, captureFailure, helpers, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
let h: ReturnType<typeof helpers>;
const previewState = () => h.previewState();
const expectFrame = (n: number, label?: string) => h.expectFrame(n, label);
const press = (key: string, times = 1) => h.press(key, times);
const selectMedia = (id: string) => h.selectMedia(id);

describe.skipIf(!canRunE2e)('preview e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('预览 项目', ['cfr30.webm', 'ntsc.webm', 'vfr.webm', 'offset.webm']);
    page = session.page;
    h = helpers(page);
  });

  afterAll(async () => {
    await session?.close();
  });

  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail') await captureFailure(page, task.name);
  });

  it('steps frame by frame on 30 fps media', async () => {
    await selectMedia('m1');
    await expectFrame(0, 'm1@00s00f');
    await press('ArrowRight');
    await expectFrame(1, 'm1@00s01f');
    await press('ArrowRight', 2);
    await expectFrame(3, 'm1@00s03f');
    await press('Shift+ArrowRight', 3);
    await expectFrame(33, 'm1@01s03f');
    await press('ArrowLeft');
    await expectFrame(32, 'm1@01s02f');
    await page.locator('[data-testid="preview"]').screenshot({ path: join(outDir, 'cfr30-frame32.png') });
    await press('End');
    await expectFrame(89, 'm1@02s29f');
    await press('Home');
    await expectFrame(0);
  });

  it('settles on the right frame after rapid stepping', async () => {
    await selectMedia('m1');
    for (let i = 0; i < 25; i++) await page.keyboard.press('ArrowRight', { delay: 0 });
    await expectFrame(25, 'm1@00s25f');
    expect(await page.getByText('与时间表不一致').count()).toBe(0);
  });

  it('uses real seconds on 30000/1001 media', async () => {
    await selectMedia('m2');
    await press('Shift+ArrowRight', 3);
    await expectFrame(30, 'm2@01s00f');
    await press('ArrowLeft');
    await expectFrame(29, 'm2@00s29f');
    await press('End');
    await expectFrame(119, 'm2@03s29f');
  });

  it('follows variable frame rate timestamps', async () => {
    await selectMedia('m3');
    await press('ArrowRight', 4);
    await expectFrame(4, 'm3@00s04f');
    await press('ArrowRight'); // 0.2 s -> 2.5 s: one second has no frames
    await expectFrame(5, 'm3@02s00f');
    await page.locator('[data-testid="preview"]').screenshot({ path: join(outDir, 'vfr-frame5.png') });
    await press('End');
    await expectFrame(11, 'm3@03s03f');
  });

  it('treats the first frame as time 0 when the file starts at 1.4 s', async () => {
    await selectMedia('m4');
    await press('Shift+ArrowRight', 2);
    await press('ArrowRight', 5);
    await expectFrame(25, 'm4@01s00f');
  });

  it('selects ranges on the timeline with I/O, clicks and drags', async () => {
    await selectMedia('m1');
    const timeline = page.getByTestId('timeline');
    const selectionOf = () => timeline.getAttribute('data-selection');

    await press('ArrowRight', 10);
    await press('i');
    await press('Shift+ArrowRight', 3);
    await press('o');
    await waitFor('I/O selection', selectionOf, (v) => v === '10-40');
    await expectFrame(40);
    expect(await page.getByTestId('selection-label').textContent()).toBe('m1@00s10f..01s10f');
    await page.screenshot({ path: join(outDir, 'timeline-selection.png') });
    await press('Escape');
    await waitFor('selection cleared', selectionOf, (v) => v === '');

    // Pixel -> frame: the frame on screen at scroll + x / scale (30 fps here).
    const box = (await timeline.boundingBox())!;
    const scale = Number(await timeline.getAttribute('data-scale'));
    const scroll = Number(await timeline.getAttribute('data-scroll'));
    const frameAt = (x: number) => Math.min(89, Math.floor((scroll + x / scale) * 30 + 1e-9));
    const y = box.y + box.height * 0.6;

    await page.mouse.click(box.x + box.width * 0.5, y);
    await expectFrame(frameAt(box.width * 0.5));

    await page.mouse.move(box.x + box.width * 0.2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.45, y, { steps: 5 });
    await page.mouse.move(box.x + box.width * 0.7, y, { steps: 5 });
    await page.mouse.up();
    await waitFor('drag selection', selectionOf, (v) => v === `${frameAt(box.width * 0.2)}-${frameAt(box.width * 0.7)}`);
  });

  it('stays frame-accurate after playback', async () => {
    for (const id of ['m1', 'm4']) {
      await selectMedia(id);
      await press('Space');
      await waitFor('playing', previewState, (s) => s.playing);
      await new Promise((r) => setTimeout(r, 700));
      await press('Space');
      const stopped = await waitFor('paused', previewState, (s) => !s.playing);
      // About 0.7 s of playback; a wrong time origin would land near 0 or at the end.
      expect(stopped.frame).toBeGreaterThan(5);
      expect(stopped.frame).toBeLessThan(id === 'm1' ? 60 : 40);
      await expectFrame(stopped.frame);
    }
    await page.screenshot({ path: join(outDir, 'workbench.png') });
  });
});
