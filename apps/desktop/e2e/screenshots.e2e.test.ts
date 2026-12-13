/**
 * The README's screenshots, made the same way every time: `npm run screenshots -w @aulve/desktop`
 * (after `npm run accuracy:real`, which downloads the clips). Not part of `npm run e2e`.
 *
 * Two clips from the Blender Foundation's open movies (CC BY 3.0, credited in the README): the Sintel
 * trailer as the work, a Tears of Steel clip as the reference. For each language it builds a small
 * project (analysis, annotations, a link, a brief the "agent" answers over MCP), takes the pictures
 * and writes them to docs/images as WebP, 1600 px wide.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Page } from 'playwright-core';
import { describe, it } from 'vitest';
import type { McpState } from '../src/shared/api.js';
import { type Session, canRunE2e, captureFailure, engine, helpers, outDir, startSession, waitFor } from './harness.js';

const repo = resolve(__dirname, '..', '..', '..');
const clipDir = process.env.AULVE_SCREENSHOT_CLIPS ?? join(repo, 'accuracy-output', 'cache');
const WORK = 'Sintel_trailer-1080p.ogv.480p.vp9.webm';
const REFERENCE = 'Tears_of_Steel_clip.ogv.480p.vp9.webm';
const imagesDir = join(repo, 'docs', 'images');
const run = process.env.npm_lifecycle_event === 'screenshots';

const TEXT = {
  en: {
    project: 'Aulve demo',
    work: 'Sintel trailer.webm',
    ref: 'Tears of Steel.webm',
    face: 'Keep this close-up as it is',
    flight: 'Slow the push-in down here',
    reference: 'Cut on the beat like this',
    linkNote: 'same rhythm',
    brief: 'Slower push-in on the flight',
    intent: 'The push-in arrives too early; let it ease out and land on the cut.',
    summary: 'Push in from 1.0x to 1.15x over 24s00f..26s12f, ease out, and land on the cut at 27s00f; keep the close-up after it untouched.',
    landing: 'lands on the cut',
    color: 'keep the sunset grade',
    assumption: 'The cut at 27s00f stays where it is',
    question1: 'Should the camera also drift left?',
    question2: 'Keep the music as it is?',
    plan1: 'Change the camera keyframes of shot 9',
    plan2: 'Render 23s..28s for review',
  },
  zh: {
    project: 'Aulve 演示',
    work: 'Sintel 预告片.webm',
    ref: 'Tears of Steel 片段.webm',
    face: '这个特写保持不变',
    flight: '这里推近再慢一点',
    reference: '参考这里踩拍的硬切',
    linkNote: '同样的节奏',
    brief: '飞行镜头推近放慢',
    intent: '推近到得太早，要缓出，落在切点上。',
    summary: '24s00f..26s12f 从 1.0× 推近到 1.15×，缓出，27s00f 落在切点上；之后的特写不动。',
    landing: '落在切点',
    color: '沿用夕阳色调',
    assumption: '27s00f 的切点位置不变',
    question1: '镜头要不要同时向左平移？',
    question2: '音乐保持不变吗？',
    plan1: '修改第 9 个镜头的摄像机关键帧',
    plan2: '渲染 23s..28s 给你确认',
  },
} as const;

/** A window picture, scaled to 1600 px wide and written as WebP next to the README. */
function toWebp(png: string, name: string) {
  const code = [
    'import sys, cv2',
    'img = cv2.imread(sys.argv[1])',
    'h, w = img.shape[:2]',
    'out = cv2.resize(img, (1600, round(h * 1600 / w)), interpolation=cv2.INTER_AREA) if w > 1600 else img',
    'cv2.imwrite(sys.argv[2], out, [cv2.IMWRITE_WEBP_QUALITY, 88])',
  ].join('\n');
  execFileSync(engine.uv!, ['run', '--project', engine.dir, 'python', '-I', '-c', code, png, join(imagesDir, `${name}.webp`)], { stdio: 'pipe' });
}

describe.skipIf(!run || !canRunE2e)('README screenshots (npm run screenshots)', () => {
  for (const lang of ['en', 'zh'] as const) {
    it(`takes the ${lang} pictures`, { timeout: 20 * 60_000 }, async () => {
      for (const clip of [WORK, REFERENCE]) {
        if (!existsSync(join(clipDir, clip))) throw new Error(`${clip} is missing from ${clipDir}: run npm run accuracy:real first`);
      }
      await mkdir(imagesDir, { recursive: true });
      const tx = TEXT[lang];
      let session: Session | undefined;
      let client: Client | undefined;
      let page: Page | undefined;
      try {
        session = await startSession(tx.project, []);
        page = session.page;
        const s = session;
        const p = page;
        const h = helpers(p);
        const shot = async (name: string) => {
          await p.mouse.move(2, 2);
          await p.waitForTimeout(700);
          const png = join(outDir, `readme-${name}.${lang}.png`);
          await p.screenshot({ path: png });
          toWebp(png, `${name}.${lang}`);
        };

        const before = await s.api((a) => a.settings.get());
        await s.api((a, l) => a.settings.update({ language: l as 'en' | 'zh-CN', theme: 'dark' }), lang === 'zh' ? 'zh-CN' : 'en');
        await s.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900));
        await p.reload();
        await p.getByTestId('title-bar').waitFor();

        // Copied in under readable names (the downloaded files have Commons' long ones).
        const named = [join(s.root, tx.work), join(s.root, tx.ref)];
        await copyFile(join(clipDir, WORK), named[0]!);
        await copyFile(join(clipDir, REFERENCE), named[1]!);
        const imported = await s.api((a, paths) => a.media.importFiles(paths as string[], 'copy'), named);
        if (!imported.ok) throw new Error(JSON.stringify(imported));
        await waitFor('media list', () => p.locator('[data-testid^="media-item-"]').count(), (n) => n === 2);

        // The agent's side: the MCP endpoint with the token the window hands out.
        const state = await waitFor('MCP listening', () => s.api((a) => a.mcp.state()), (st: McpState) => st.phase === 'listening');
        const copied = await s.api((a) => a.mcp.copySetup('json'));
        if (!copied.ok) throw new Error(JSON.stringify(copied));
        const auth = (JSON.parse(await s.app.evaluate(({ clipboard }) => clipboard.readText())) as { mcpServers: { aulve: { headers: { Authorization: string } } } }).mcpServers.aulve.headers.Authorization;
        client = new Client({ name: 'readme-agent', version: '1.0.0' });
        await client.connect(new StreamableHTTPClientTransport(new URL(state.url!), { requestInit: { headers: { Authorization: auth } } }));
        const c = client;
        const call = async (name: string, args: Record<string, unknown>) => {
          const r = (await c.callTool({ name, arguments: args }, undefined, { timeout: 300_000 })) as { isError?: boolean; content: Array<{ text?: string }> };
          if (r.isError) throw new Error(r.content[0]?.text);
        };

        // Annotations on the work and the reference, one linked to the other.
        const add = async (input: Record<string, unknown>) => {
          const r = await s.api((a, arg) => a.annotations.add(arg as never), input);
          if (!(r as { ok: boolean }).ok) throw new Error(JSON.stringify(r));
        };
        await add({ media: 'm1', kind: 'region', at: '28s00f..29s12f', geometry: { x: 0.37, y: 0.06, w: 0.27, h: 0.86 }, mark: 'keep', tags: ['camera'], text: tx.face });
        await add({ media: 'm1', kind: 'range', at: '24s00f..27s00f', mark: 'change', tags: ['camera', 'easing'], text: tx.flight });
        await add({ media: 'm2', kind: 'range', at: '30s00f..33s00f', tags: ['timing'], text: tx.reference });
        const linked = await s.api((a, note) => a.annotations.update('a-0002', { links: [{ to: { media: 'm2', id: 'a-0003' }, rel: 'like', note: note as string }] }), tx.linkNote);
        if (!(linked as { ok: boolean }).ok) throw new Error(JSON.stringify(linked));

        // Analysis of the work: shots and motion, audio, picture against sound.
        await h.selectMedia('m1');
        for (const id of ['scan-button', 'audio-button', 'sync-button']) {
          await p.getByTestId(id).click();
          await waitFor(`${id} done`, () => p.getByTestId(id).getAttribute('data-state'), (st) => st === 'done', 300_000);
        }

        // 1. The workspace: the close-up selected on the picture, the analysis lanes on the timeline.
        await p.getByTestId('timeline-fit').click();
        await p.getByTestId('ann-row-a-0001').click();
        await waitFor('handles', () => p.locator('[data-handle][data-ann-id="a-0001"]').count(), (n) => n === 4);
        await shot('workspace');

        // 2. A brief, sent; the agent answers with its interpretation, drawn back on the timeline.
        const created = await s.api((a, t) => a.briefs.create({ title: (t as typeof tx).brief, goal: 'fix', sources: [{ media: 'm1', range: '24s..27s' }], intent: (t as typeof tx).intent }), tx);
        if (!created.ok) throw new Error(JSON.stringify(created));
        await s.api((a) => a.briefs.send('b-0001'));
        await call('aulve_write_interpretation', {
          brief: 'b-0001',
          summary: tx.summary,
          elements: [
            { kind: 'camera_path', at: '24s00f..26s12f', from: { scale: 1 }, to: { scale: 1.15 }, easing: 'cubic-bezier(0.22,1,0.36,1)' },
            { kind: 'marker', at: '27s00f', label: tx.landing },
            { kind: 'color', color: '#e8954a', label: tx.color },
          ],
          assumptions: [tx.assumption],
          questions: [tx.question1, tx.question2],
          plan: [tx.plan1, tx.plan2],
        });
        await p.getByTestId('nav-briefs').click();
        await p.getByTestId('brief-item-b-0001').click();
        await waitFor('interpretation', () => p.getByTestId('interp-card').getAttribute('data-state'), (st) => st === 'review');
        await h.focusBody();
        await h.gotoFrame(24 * 24 + 6);
        await shot('brief');

        // 3. Split view: the work beside the reference, the link drawn from one timeline to the other.
        await p.getByTestId('nav-media').click();
        await h.selectMedia('m2');
        await h.gotoFrame(30 * 24 + 12);
        await h.selectMedia('m1');
        await h.gotoFrame(25 * 24);
        await h.focusBody();
        await p.getByTestId('nav-annotations').click();
        await h.focusBody();
        await p.keyboard.press('Control+Backslash');
        await p.getByTestId('companion-timeline').waitFor();
        await p.getByTestId('timeline-fit').click();
        await p.getByTestId('companion-timeline-fit').click();
        await waitFor('line between timelines', () => p.getByTestId('split-link').count(), (n) => n >= 1);
        await shot('split');
        await p.keyboard.press('Control+Backslash');

        // 4. What an agent sees: a contact sheet of the flight, open in a tab.
        await p.getByTestId('nav-media').click();
        await p.getByTestId('ann-row-a-0002').click();
        await p.getByTestId('frames-button').click();
        await waitFor('sheet', () => p.getByTestId('frames-viewer').getAttribute('data-images'), (n) => Number(n) >= 1, 300_000);
        await shot('contact-sheet');

        await s.api((a, l) => a.settings.update({ language: (l as typeof before).language, theme: (l as typeof before).theme }), before);
      } catch (err) {
        if (page) await captureFailure(page, `screenshots ${lang}`);
        throw err;
      } finally {
        await client?.close().catch(() => undefined);
        await session?.close();
      }
    });
  }
});
