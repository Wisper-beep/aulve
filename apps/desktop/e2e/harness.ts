/**
 * Shared end-to-end setup: synthetic clips, a project, the built app driven by
 * Playwright, and helpers that read the app's state. Needs `npm run build` and uv.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electronPath from 'electron';
import { type ElectronApplication, type Page, _electron } from 'playwright-core';
import { expect } from 'vitest';
import { locateUv } from '../src/main/engine/manager.js';
import { createProject } from '../src/main/project/project-store.js';
import type { AulveApi } from '../src/shared/api.js';

const appDir = resolve(__dirname, '..');
const mainJs = join(appDir, 'out', 'main', 'index.js');
const engineDir = resolve(appDir, '..', '..', 'engine');
export const outDir = resolve(process.env.AULVE_E2E_OUT ?? join(appDir, '..', '..', 'e2e-output'));
/** Where deleted things go in a test run instead of the person's recycle bin. */
export const trashDir = join(outDir, 'recycle-bin');
const uv = locateUv([process.env.AULVE_UV ?? '']);
/** For scripts that run engine tools (the screenshot script converts its pictures with them). */
export const engine = { uv, dir: engineDir };

/** False when the app is not built or uv is missing: the suites are skipped. */
export const canRunE2e = Boolean(uv) && existsSync(mainJs);

export async function waitFor<T>(what: string, probe: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const started = Date.now();
  let last: T = await probe();
  while (!ok(last)) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}; last value: ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 100));
    last = await probe();
  }
  return last;
}

export interface Session {
  app: ElectronApplication;
  page: Page;
  root: string;
  projectDir: string;
  clips: string;
  /** Call the preload API inside the window. */
  api<T>(fn: (api: AulveApi, arg: unknown) => Promise<T>, arg?: unknown): Promise<T>;
  close(): Promise<void>;
}

/** After a failed test: a screenshot plus what the page shows (notice text, focus), to tell app bugs from test races. */
export async function captureFailure(page: Page, name: string): Promise<void> {
  const file = join(outDir, `FAILED ${name.replace(/[^\w一-鿿-]+/g, '_').slice(0, 80)}.png`);
  await page.screenshot({ path: file }).catch(() => undefined);
  const state = await page
    .evaluate('({ notice: document.querySelector("[data-testid=notice]")?.innerText ?? null, focus: document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName ?? null })')
    .catch((e: unknown) => String(e));
  console.log(`[e2e] failure state for "${name}": ${JSON.stringify(state)} -> ${file}`);
}

/**
 * Make synthetic clips and a project, start the app on it, wait for the engine and import `clipNames`.
 * Clips of the analysis set (scan-30.webm, ...; `aulve-engine synth --set analysis`) are made only when named.
 */
export async function startSession(projectName: string, clipNames: string[], analysisClips: string[] = []): Promise<Session> {
  const log = (msg: string) => console.log(`[e2e] ${msg}`);
  await mkdir(outDir, { recursive: true });
  const root = await mkdtemp(join(tmpdir(), 'aulve e2e 测试 '));
  const clips = join(root, '素材');
  execFileSync(uv!, ['run', '--project', engineDir, 'aulve-engine', 'synth', clips], { stdio: 'pipe' });
  if (analysisClips.length > 0) {
    execFileSync(uv!, ['run', '--project', engineDir, 'aulve-engine', 'synth', clips, '--set', 'analysis', '--only', ...analysisClips], { stdio: 'pipe' });
  }
  const project = await createProject(join(root, projectName));
  log(`clips and project ready in ${root}`);

  const app = await _electron.launch({
    executablePath: electronPath as unknown as string,
    // CI runners cannot set up Chromium's SUID sandbox on Linux.
    args: [...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []), mainJs, project.dir],
    // A free MCP port per run, so suites never collide with each other or with a running Aulve.
    // AULVE_ENGINE_DEBUG registers the engine's debug.wait task (a slow, resumable test analysis).
    env: { ...process.env, AULVE_USER_DATA: process.env.AULVE_E2E_USER_DATA ?? join(tmpdir(), 'aulve-e2e-userdata'), AULVE_MCP_PORT: '0', AULVE_ENGINE_DEBUG: '1', AULVE_TRASH_DIR: trashDir },
  });
  app.process().stderr?.on('data', (d: Buffer) => log(`app: ${d.toString().trim()}`));
  const page = await app.firstWindow();
  // AULVE_E2E_WINDOW=1024x640 runs the suite at another window size (CI screens are smaller than a desktop's).
  const size = /^(\d+)x(\d+)$/.exec(process.env.AULVE_E2E_WINDOW ?? '');
  if (process.env.AULVE_E2E_WINDOW && !size) throw new Error(`AULVE_E2E_WINDOW must look like 1024x640, got "${process.env.AULVE_E2E_WINDOW}"`);
  if (size) {
    await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, h), [Number(size[1]), Number(size[2])] as [number, number]);
    log(`window content size ${size[1]}x${size[2]}`);
  }
  // An expression string runs through DevTools, so the renderer's CSP (no eval) does not apply.
  const api = <T>(fn: (api: AulveApi, arg: unknown) => Promise<T>, arg?: unknown): Promise<T> =>
    page.evaluate(`(${fn.toString()})(globalThis.aulve, ${JSON.stringify(arg ?? null)})`) as Promise<T>;

  log('window open; waiting for the engine');
  const engine = await waitFor('engine ready', () => api((a) => a.engine.state()), (s) => s.phase === 'ready' || s.phase === 'error', 10 * 60_000);
  if (engine.phase !== 'ready') throw new Error(`engine failed: ${JSON.stringify(engine.error)}`);
  log(`engine ready in ${engine.startupMs} ms`);

  if (clipNames.length > 0) {
    const report = await api((a, paths) => a.media.importFiles(paths as string[], 'link'), clipNames.map((n) => join(clips, n)));
    if (!report.ok || report.value.added.length !== clipNames.length) throw new Error(`import failed: ${JSON.stringify(report)}`);
    log('media imported');
    await waitFor('media list', () => page.locator('[data-testid^="media-item-"]').count(), (n) => n === clipNames.length);
  }

  return {
    app,
    page,
    root,
    projectDir: project.dir,
    clips,
    api,
    close: async () => {
      await app.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** Helpers bound to one window. */
export function helpers(page: Page) {
  const previewState = () =>
    page.locator('[data-testid="preview"]').evaluate((el) => ({
      status: el.getAttribute('data-status'),
      frame: Number(el.getAttribute('data-frame')),
      decoded: el.getAttribute('data-decoded-frame') === '' ? null : Number(el.getAttribute('data-decoded-frame')),
      playing: el.getAttribute('data-playing') === 'true',
    }));

  /** Wait until frame `n` is selected and Mediabunny has drawn exactly that frame. */
  const expectFrame = async (n: number, label?: string): Promise<void> => {
    await waitFor(`decoded frame ${n}`, previewState, (s) => s.status === 'ready' && s.frame === n && s.decoded === n);
    if (label) expect(await page.getByTestId('frame-label').textContent()).toBe(label);
  };

  const press = async (key: string, times = 1): Promise<void> => {
    for (let i = 0; i < times; i++) await page.keyboard.press(key);
  };

  /** Move focus to the page body so keyboard shortcuts reach the app. */
  const focusBody = () => page.evaluate('document.activeElement && document.activeElement.blur && document.activeElement.blur()');

  const selectMedia = async (id: string): Promise<void> => {
    await page.getByTestId(`media-item-${id}`).click();
    // A tab coming back restores its frame once loaded: wait for that before going to the start.
    await waitFor(`media ${id} on screen`, () => page.locator('[data-testid="preview"]').evaluate((el) => [el.getAttribute('data-media'), el.getAttribute('data-status')]), ([m, s]) => m === id && s === 'ready');
    await focusBody();
    await press('Home'); // re-selecting the active media keeps its frame
    await expectFrame(0);
  };

  /** Go to frame `n` from the start with Shift+→ (10) and → (1). */
  const gotoFrame = async (n: number): Promise<void> => {
    await press('Home');
    await press('Shift+ArrowRight', Math.floor(n / 10));
    await press('ArrowRight', n % 10);
    await expectFrame(n);
  };

  /** The renderer focuses the note field after a new annotation arrives; on a slow machine that lags the file write. */
  const noteFocused = () =>
    waitFor('note field focused', () => page.evaluate('document.activeElement && document.activeElement.getAttribute("data-testid")'), (v) => v === 'ann-text');

  return { previewState, expectFrame, press, focusBody, selectMedia, gotoFrame, noteFocused };
}
