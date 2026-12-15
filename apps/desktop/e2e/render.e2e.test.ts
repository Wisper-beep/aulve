/**
 * End-to-end: rendering a piece (docs/01-DESIGN.md sections 9.1 and 9.3). A template that draws its
 * own frame number as black and white cells, under a few hundred moving shadowed boxes to keep the
 * drawing busy, is rendered by the app and decoded by the engine's PyAV: every frame of the file
 * must carry its own number (no frame repeated, skipped or late), the colours must be right, a
 * transparent render must keep its alpha, and a cancelled render must go on from its finished
 * segments.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Session, canRunE2e, captureFailure, engine, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
const W = 640;
const H = 360;
const FRAMES = 75;

const TEMPLATE = {
  schema: 'aulve.template/1',
  template: 'marks',
  name: { en: 'Frame marks', 'zh-CN': '帧号' },
  format: { width: W, height: H, fps: '30', durationInFrames: FRAMES },
  params: [
    { key: 'background', type: 'color', default: '#3366cc', label: { en: 'Background', 'zh-CN': '背景' } },
    { key: 'boxes', type: 'integer', default: 400, min: 0, max: 3000, label: { en: 'Boxes', 'zh-CN': '方块' } },
  ],
};
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; }
.cell { position: absolute; top: 0; width: 32px; height: 32px; z-index: 10; }
.box { position: absolute; width: 24px; height: 24px; border-radius: 6px; box-shadow: 0 0 14px rgba(255,255,255,.5); }
#spin { position: absolute; left: 400px; top: 200px; width: 40px; height: 40px; background: #fc0; animation: spin 2s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
</style><script src="/__aulve/runtime.js"></script></head>
<body><div id="boxes"></div><div id="spin"></div><div id="cells"></div>
<script>
const cells = [];
Aulve.composition({
  setup({ params }) {
    document.body.style.background = params.background;
    const holder = document.getElementById('cells');
    holder.textContent = '';
    cells.length = 0;
    for (let b = 0; b < 10; b++) { const c = document.createElement('div'); c.className = 'cell'; c.style.left = (b * 32) + 'px'; holder.appendChild(c); cells.push(c); }
    const boxes = document.getElementById('boxes');
    boxes.textContent = '';
    for (let i = 0; i < params.boxes; i++) { const d = document.createElement('div'); d.className = 'box'; d.style.background = 'hsl(' + (i * 37 % 360) + ',70%,50%)'; d.style.top = (60 + (i * 53) % 240) + 'px'; boxes.appendChild(d); }
  },
  render({ frame }) {
    for (let b = 0; b < 10; b++) cells[b].style.background = (frame >> b) & 1 ? '#fff' : '#000';
    const kids = document.getElementById('boxes').children;
    for (let i = 0; i < kids.length; i++) kids[i].style.transform = 'translateX(' + ((i * 41 + frame * 7) % ${W}) + 'px) rotate(' + (frame * 5 + i) + 'deg)';
  },
});
</script></body></html>`;

/** Decode a video with the engine's PyAV: each frame's mark, a colour sample, and alpha samples. */
const CHECK = `
import json, sys, av, numpy as np
path, alpha = sys.argv[1], sys.argv[2] == "1"
out = {"marks": [], "color": None, "alphaClear": None, "alphaCell": None}
with av.open(path) as c:
    s = c.streams.video[0]
    out["codec"] = s.codec_context.name
    out["size"] = [s.codec_context.width, s.codec_context.height]
    out["rate"] = f"{s.average_rate.numerator}/{s.average_rate.denominator}"
    for f in c.decode(s):
        fmt = "rgba64le" if alpha else "rgb24"
        a = f.reformat(format=fmt, src_colorspace="itu709", src_color_range="MPEG", dst_color_range="JPEG").to_ndarray().astype(np.float64)
        if alpha: a = a / 257
        mark = 0
        for b in range(10):
            if a[8:24, b * 32 + 8 : b * 32 + 24, :3].mean() > 128: mark |= 1 << b
        out["marks"].append(mark)
        # Rows 350-357: below the lowest box and its shadow (top 299 + 24, rotated, plus 14 px of blur).
        if out["color"] is None:
            out["color"] = [round(v, 1) for v in a[350:358, 20:40, :3].reshape(-1, 3).mean(axis=0)]
            if alpha:
                out["alphaClear"] = round(float(a[350:358, 20:40, 3].mean()), 1)
                out["alphaCell"] = round(float(a[8:24, 8:24, 3].mean()), 1)
print(json.dumps(out))
`;
const check = (file: string, alpha = false) =>
  JSON.parse(execFileSync(engine.uv!, ['run', '--project', engine.dir, 'python', '-I', '-c', CHECK, file, alpha ? '1' : '0'], { encoding: 'utf8', maxBuffer: 1 << 26 }).trim()) as {
    marks: number[];
    color: number[];
    alphaClear: number | null;
    alphaCell: number | null;
    codec: string;
    size: number[];
    rate: string;
  };

// Page code as strings: the e2e tsconfig has no DOM library.
const renderStatus = () =>
  page.evaluate(`(() => {
    const q = (id) => document.querySelector('[data-testid="' + id + '"]');
    return { file: q('render-done')?.getAttribute('data-file') ?? null, running: q('render-status')?.getAttribute('data-state') ?? null, failed: q('render-failed')?.getAttribute('data-error') ?? null };
  })()`) as Promise<{ file: string | null; running: string | null; failed: string | null }>;

async function renderWith(codec: string, alpha: boolean): Promise<string> {
  await page.getByTestId('render-open-menu').click();
  await page.getByTestId('render-menu').waitFor();
  if ((await page.getByTestId('render-alpha').isChecked()) !== alpha) await page.getByTestId('render-alpha').click();
  await page.getByTestId('render-codec').click();
  await page.getByTestId(`render-codec-${codec}`).click();
  await page.getByTestId('render-quality-draft').click();
  const before = (await renderStatus()).file;
  await page.getByTestId('render-start').click();
  const status = await waitFor('render finished', renderStatus, (s) => s.failed !== null || (s.file !== null && s.file !== before && s.running === null), 5 * 60_000);
  if (status.failed) throw new Error(`render failed: ${status.failed}`);
  return join(session.projectDir, ...status.file!.split('/'));
}

describe.skipIf(!canRunE2e)('render e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    process.env.AULVE_RENDER_SEGMENT_SECONDS = '1'; // 30-frame segments: a 75-frame render is joined from 3
    session = await startSession('渲染 项目', []);
    page = session.page;
    page.on('pageerror', (e) => console.log(`[page error] ${e.message}`));
    const dir = join(session.projectDir, 'templates', 'marks');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'template.json'), JSON.stringify(TEMPLATE, null, 2));
    await writeFile(join(dir, 'params.json'), JSON.stringify({ schema: 'aulve.params/1', values: {} }));
    await writeFile(join(dir, 'index.html'), PAGE);
    await page.getByTestId('nav-pieces').click();
    await page.getByTestId('piece-item-marks').click();
    await waitFor('piece ready', () => page.getByTestId('piece-stage').getAttribute('data-ready'), (v) => v === 'true');
  });
  afterEach(async (ctx) => {
    if (ctx.task.result?.state === 'fail') await captureFailure(page, ctx.task.name);
  });
  afterAll(async () => {
    delete process.env.AULVE_RENDER_SEGMENT_SECONDS;
    await session?.close();
  });

  it('renders every frame exactly, in segments joined into one MP4', async () => {
    const file = await renderWith('h264', false);
    expect(file.endsWith('.mp4')).toBe(true);
    const got = check(file);
    expect(got).toMatchObject({ codec: 'h264', size: [W, H], rate: '30/1' });
    expect(got.marks).toEqual([...Array(FRAMES).keys()]);
    // #3366cc = (51, 102, 204), through BT.709 both ways and draft quality
    for (const [i, v] of [51, 102, 204].entries()) expect(Math.abs(got.color[i]! - v)).toBeLessThanOrEqual(4);
    const record = JSON.parse(await readFile(`${file}.render.json`, 'utf8')) as { frames: number; piece: string; options: { codec: string }; values: { boxes: number } };
    expect(record).toMatchObject({ frames: FRAMES, piece: 'marks', options: { codec: 'h264' }, values: { boxes: 400 } });
    await page.screenshot({ path: join(outDir, 'render-done.png') });
    // The file shows up in the task list too, with a button to open it.
    expect(await readdir(join(session.projectDir, 'renders', '.parts'))).toEqual([]);
  });

  it('keeps a transparent background in ProRes 4444', async () => {
    await page.getByTestId('param-background').fill('#00000000');
    await page.getByTestId('param-background').press('Enter');
    await waitFor('clear background saved', async () => JSON.parse(await readFile(join(session.projectDir, 'templates', 'marks', 'params.json'), 'utf8')).values.background, (v) => v === '#00000000');
    const file = await renderWith('prores', true);
    expect(file.endsWith('.mov')).toBe(true);
    const got = check(file, true);
    expect(got.marks).toEqual([...Array(FRAMES).keys()]);
    expect(got.alphaClear).toBeLessThanOrEqual(1); // the background
    expect(got.alphaCell).toBeGreaterThanOrEqual(254); // the cells are opaque
  });

  it('goes on from the finished segments after a cancel', async () => {
    // Make the piece longer and slower, start, cancel after the first segment, start again.
    const params = join(session.projectDir, 'templates', 'marks', 'params.json');
    await writeFile(params, JSON.stringify({ schema: 'aulve.params/1', values: { boxes: 1500 }, format: { durationInFrames: 150 } }));
    await waitFor('longer piece', () => page.getByTestId('format-duration').inputValue(), (v) => v === '150');
    await page.getByTestId('render-open-menu').click();
    if (await page.getByTestId('render-alpha').isChecked()) await page.getByTestId('render-alpha').click();
    await page.getByTestId('render-codec').click();
    await page.getByTestId('render-codec-h264').click();
    await page.getByTestId('render-start').click();
    await waitFor('past the first segment', () => page.evaluate(`document.querySelector('[data-testid="render-status"]')?.textContent ?? ''`) as Promise<string>, (text) => /([3-9]\d)%/.test(text), 5 * 60_000);
    await page.getByTestId('render-cancel').click();
    await waitFor('stopped', renderStatus, (s) => s.running === null);
    const parts = await readdir(join(session.projectDir, 'renders', '.parts'));
    expect(parts).toHaveLength(1);

    const file = await (async () => {
      await page.getByTestId('render-open-menu').click();
      await page.getByTestId('render-start').click();
      const s = await waitFor('render finished', renderStatus, (x) => x.failed !== null || (x.file !== null && x.running === null && x.file.includes('marks-')), 5 * 60_000);
      if (s.failed) throw new Error(s.failed);
      return join(session.projectDir, ...s.file!.split('/'));
    })();
    const record = JSON.parse(await readFile(`${file}.render.json`, 'utf8')) as { frames: number; reusedSegments: number };
    expect(record.frames).toBe(150);
    expect(record.reusedSegments).toBeGreaterThanOrEqual(1);
    expect(check(file).marks).toEqual([...Array(150).keys()]);
  });
});
