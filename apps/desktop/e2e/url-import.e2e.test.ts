/**
 * End-to-end: download a video from a link into the project (yt-dlp in the engine,
 * merged with PyAV). A local web server stands in for the video site, so no
 * internet is needed. Needs `npm run build` and uv.
 */
import { createReadStream, existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { ProjectManifest } from '@aulve/core';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Session, canRunE2e, captureFailure, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
let server: Server;
let base: string;

const manifest = async () => JSON.parse(await readFile(join(session.projectDir, 'aulve.json'), 'utf8')) as ProjectManifest;
const downloadsLeft = async () => {
  const dir = join(session.projectDir, '.aulve', 'downloads');
  return existsSync(dir) ? (await readdir(dir)).length : 0;
};

async function openDialog(): Promise<void> {
  // The import split button: its second half opens the menu.
  await page.locator('[data-testid="import-media"] button').nth(1).click();
  await page.getByTestId('import-url').click();
  await page.getByTestId('url-import-dialog').waitFor();
}

async function download(url: string): Promise<void> {
  await page.getByTestId('url-import-input').fill(url);
  await page.getByTestId('url-import-start').click();
}

describe.skipIf(!canRunE2e)('download from a link e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('链接下载 项目', ['cfr30.webm']);
    page = session.page;
    // Serves the synthetic clips like a site that links its video files directly.
    server = createServer(async (req, res) => {
      const file = join(session.clips, decodeURIComponent((req.url ?? '/').slice(1).split('?')[0] ?? ''));
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': info.size });
      if (req.method === 'HEAD') res.end();
      else createReadStream(file).pipe(res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 15 * 60_000);

  afterEach(async (ctx) => {
    if (ctx.task.result?.state === 'fail') await captureFailure(page, ctx.task.name);
  });

  afterAll(async () => {
    server?.close();
    await session?.close();
  });

  it('downloads a linked video into media/ and selects it', async () => {
    await openDialog();
    await expect(page.getByTestId('url-import-network').textContent()).resolves.toMatch(/网络|internet/i);
    await page.screenshot({ path: join(outDir, 'url-import-dialog.png') });
    await download(`${base}/ntsc.webm`);
    await waitFor('dialog closes', () => page.getByTestId('url-import-dialog').count(), (n) => n === 0, 120_000);
    await waitFor('two media items', () => page.locator('[data-testid^="media-item-"]').count(), (n) => n === 2);
    const added = (await manifest()).media.find((m) => m.id === 'm2');
    expect(added?.path).toBe('media/ntsc.webm');
    expect(existsSync(join(session.projectDir, 'media', 'ntsc.webm'))).toBe(true);
    await waitFor('m2 selected', () => page.getByTestId('media-item-m2').getAttribute('aria-current'), (v) => v === 'true');
    expect(await downloadsLeft()).toBe(0);
  });

  it('takes the link out of pasted share text, and keeps the existing media for the same video', async () => {
    await openDialog();
    // What an app's share button copies: the link inside other text, CJK punctuation right after it.
    await page.getByTestId('url-import-input').fill(`8.02 05/14 kQx:/ a@b.cd :1pm 一段视频介绍 # AI  ${base}/ntsc.webm，复制此链接，打开App搜索，直接观看视频！`);
    await expect(page.getByTestId('url-import-found').textContent()).resolves.toContain(`${base}/ntsc.webm`);
    await page.screenshot({ path: join(outDir, 'url-import-share-text.png') });
    await page.getByTestId('url-import-start').click();
    await waitFor('dialog closes', () => page.getByTestId('url-import-dialog').count(), (n) => n === 0, 120_000);
    expect((await manifest()).media).toHaveLength(2);
    expect(await readdir(join(session.projectDir, 'media'))).toEqual(['ntsc.webm']);
    expect(await downloadsLeft()).toBe(0);
  });

  it('explains a failed download and lets the person try again', async () => {
    await openDialog();
    await download(`${base}/missing.webm`);
    const error = page.getByTestId('url-import-error');
    await error.waitFor({ timeout: 120_000 });
    expect(await error.getAttribute('data-code')).toMatch(/^E_FETCH_/);
    expect(await page.getByTestId('url-import-start').isEnabled()).toBe(true);
    await page.getByTestId('url-import-cancel').click();
    await waitFor('dialog closes', () => page.getByTestId('url-import-dialog').count(), (n) => n === 0);
    expect(await downloadsLeft()).toBe(0);
  });
});
