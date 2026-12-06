/**
 * End-to-end: import synthetic clips into the real app and check that the frame
 * on screen is exactly the frame the timeline says, while stepping with the
 * keyboard and after playback. Needs `npm run build` and uv.
 *
 * The clips draw their own frame index, so screenshots in e2e-output/ can be
 * checked by eye as well.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electronPath from 'electron';
import { type ElectronApplication, type Page, _electron } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { locateUv } from '../src/main/engine/manager.js';
import { createProject } from '../src/main/project/project-store.js';
import type { AulveApi } from '../src/shared/api.js';

const appDir = resolve(__dirname, '..');
const mainJs = join(appDir, 'out', 'main', 'index.js');
const engineDir = resolve(appDir, '..', '..', 'engine');
const outDir = resolve(process.env.AULVE_E2E_OUT ?? join(appDir, '..', '..', 'e2e-output'));
const uv = locateUv([process.env.AULVE_UV ?? '']);

let root: string;
let app: ElectronApplication;
let page: Page;

async function waitFor<T>(what: string, probe: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const started = Date.now();
  let last: T = await probe();
  while (!ok(last)) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}; last value: ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 100));
    last = await probe();
  }
  return last;
}

const previewState = () =>
  page.locator('[data-testid="preview"]').evaluate((el) => ({
    status: el.getAttribute('data-status'),
    frame: Number(el.getAttribute('data-frame')),
    decoded: el.getAttribute('data-decoded-frame') === '' ? null : Number(el.getAttribute('data-decoded-frame')),
    playing: el.getAttribute('data-playing') === 'true',
  }));

/** Wait until frame `n` is selected and Mediabunny has drawn exactly that frame. */
async function expectFrame(n: number, label?: string): Promise<void> {
  await waitFor(`decoded frame ${n}`, previewState, (s) => s.status === 'ready' && s.frame === n && s.decoded === n);
  if (label) expect(await page.getByTestId('frame-label').textContent()).toBe(label);
}

async function press(key: string, times = 1): Promise<void> {
  for (let i = 0; i < times; i++) await page.keyboard.press(key);
}

async function selectMedia(id: string): Promise<void> {
  await page.getByTestId(`media-item-${id}`).click();
  await page.locator('body').click({ position: { x: 5, y: 300 } }); // move focus off the list button
  await press('Home'); // re-selecting the active media keeps its frame
  await expectFrame(0);
}

describe.skipIf(!uv || !existsSync(mainJs))('preview e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    const log = (msg: string) => console.log(`[e2e] ${msg}`);
    await mkdir(outDir, { recursive: true });
    root = await mkdtemp(join(tmpdir(), 'aulve e2e 测试 '));
    const clips = join(root, '素材');
    execFileSync(uv!, ['run', '--project', engineDir, 'aulve-engine', 'synth', clips], { stdio: 'pipe' });
    const project = await createProject(join(root, '预览 项目'));
    log(`clips and project ready in ${root}`);

    app = await _electron.launch({
      executablePath: electronPath as unknown as string,
      // CI runners cannot set up Chromium's SUID sandbox on Linux.
      args: [...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []), mainJs, project.dir],
      env: { ...process.env, AULVE_USER_DATA: process.env.AULVE_E2E_USER_DATA ?? join(tmpdir(), 'aulve-e2e-userdata') },
    });
    app.process().stderr?.on('data', (d: Buffer) => log(`app: ${d.toString().trim()}`));
    page = await app.firstWindow();
    log('window open; waiting for the engine');
    const engine = await waitFor(
      'engine ready',
      () => page.evaluate(() => (globalThis as unknown as { aulve: AulveApi }).aulve.engine.state()),
      (s) => s.phase === 'ready' || s.phase === 'error',
      10 * 60_000,
    );
    if (engine.phase !== 'ready') throw new Error(`engine failed: ${JSON.stringify(engine.error)}`);
    log(`engine ready in ${engine.startupMs} ms`);

    const report = await page.evaluate(
      (paths) => (globalThis as unknown as { aulve: AulveApi }).aulve.media.importFiles(paths, 'link'),
      ['cfr30.webm', 'ntsc.webm', 'vfr.webm', 'offset.webm'].map((n) => join(clips, n)),
    );
    if (!report.ok || report.value.added.length !== 4) throw new Error(`import failed: ${JSON.stringify(report)}`);
    log('media imported');
    await waitFor('media list', () => page.locator('[data-testid^="media-item-"]').count(), (n) => n === 4);
  });

  afterAll(async () => {
    await app?.close();
    if (root) await rm(root, { recursive: true, force: true });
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
