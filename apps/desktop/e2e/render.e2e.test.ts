/**
 * End-to-end: rendering a piece (docs/01-DESIGN.md sections 9.1 and 9.3). A template that draws its
 * own frame number as black and white cells, under a few hundred moving shadowed boxes to keep the
 * drawing busy, is rendered by the app and decoded by the engine's PyAV: every frame of the file
 * must carry its own number (no frame repeated, skipped or late), the colours must be right, a
 * transparent render must keep its alpha, and a cancelled render must go on from its finished
 * segments. A sound added in the panel is mixed in where it was placed, the checks report on the
 * file, and the file can be added to the media with the analyses its checks made.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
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
/** Times (s) of the loud clicks in a file's sound, decoded by PyAV. */
const CLICKS = `
import json, sys, av, numpy as np
with av.open(sys.argv[1]) as c:
    r = av.AudioResampler(format="flt", layout="mono", rate=48000)
    parts = []
    for f in c.decode(c.streams.audio[0]):
        parts += [o.to_ndarray().reshape(-1) for o in r.resample(f)]
    parts += [o.to_ndarray().reshape(-1) for o in r.resample(None)]
x = np.abs(np.concatenate(parts))
loud = np.flatnonzero(x > 0.5 * x.max())
starts = [int(loud[0])] + [int(b) for a, b in zip(loud[:-1], loud[1:]) if b - a > 4800]
print(json.dumps({"clicks": [round(i / 48000, 4) for i in starts], "seconds": round(len(x) / 48000, 4)}))
`;
const clicksIn = (file: string) =>
  JSON.parse(execFileSync(engine.uv!, ['run', '--project', engine.dir, 'python', '-I', '-c', CLICKS, file], { encoding: 'utf8', maxBuffer: 1 << 26 }).trim()) as { clicks: number[]; seconds: number };

/** A mono 48 kHz WAV: a quiet tone with short loud clicks at the given seconds. */
function clickWav(seconds: number, clicks: number[]): Buffer {
  const rate = 48000;
  const n = Math.round(seconds * rate);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const click = clicks.some((c) => i >= Math.round(c * rate) && i < Math.round(c * rate) + 48);
    const v = click ? 0.9 : 0.1 * Math.sin((2 * Math.PI * 330 * i) / rate);
    data.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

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
      // The heavy page takes several minutes on CI's macOS runners.
      const s = await waitFor('render finished', renderStatus, (x) => x.failed !== null || (x.file !== null && x.running === null && x.file.includes('marks-')), 10 * 60_000);
      if (s.failed) throw new Error(s.failed);
      return join(session.projectDir, ...s.file!.split('/'));
    })();
    const record = JSON.parse(await readFile(`${file}.render.json`, 'utf8')) as { frames: number; reusedSegments: number };
    expect(record.frames).toBe(150);
    expect(record.reusedSegments).toBeGreaterThanOrEqual(1);
    expect(check(file).marks).toEqual([...Array(150).keys()]);
  }, 15 * 60_000);

  it('mixes a sound placed in the panel, checks the file and adds it to the media with its analyses', async () => {
    const params = join(session.projectDir, 'templates', 'marks', 'params.json');
    await writeFile(params, JSON.stringify({ schema: 'aulve.params/1', values: { boxes: 40 } }));
    await waitFor('short piece', () => page.getByTestId('format-duration').inputValue(), (v) => v === String(FRAMES));
    // Clicks at 0.25 s and 1.0 s of the file.
    const wav = join(session.clips, '咔哒 声.wav');
    await writeFile(wav, clickWav(3, [0.25, 1.0]));
    const imported = await session.api((a, p) => a.media.importFiles([p as string], 'link'), wav);
    expect(imported.ok && imported.value.added[0]?.ref.id).toBe('m1');

    // Add it in the panel and start it at frame 15 (0.5 s): the clicks land at 0.75 s and 1.5 s.
    await page.getByTestId('audio-add').click();
    await page.getByRole('option', { name: /^m1 · / }).click();
    await page.getByTestId('audio-track-0').waitFor();
    await page.getByTestId('param-audio-0-at').fill('15');
    await page.getByTestId('param-audio-0-at').press('Enter');
    await waitFor('sound saved', async () => JSON.parse(await readFile(params, 'utf8')).audio?.tracks?.[0], (t) => t?.media === 'm1' && t.at === 15);

    const file = await renderWith('h264', false);
    const sound = clicksIn(file);
    expect(sound.clicks).toHaveLength(2);
    expect(Math.abs(sound.clicks[0]! - 0.75)).toBeLessThanOrEqual(0.002);
    expect(Math.abs(sound.clicks[1]! - 1.5)).toBeLessThanOrEqual(0.002);
    expect(Math.abs(sound.seconds - FRAMES / 30)).toBeLessThanOrEqual(0.025);
    expect(check(file).marks).toEqual([...Array(FRAMES).keys()]);

    const record = JSON.parse(await readFile(`${file}.render.json`, 'utf8')) as {
      audio: { tracks: Array<{ media: string; at: number }>; normalized: { reached: boolean } };
      checks: { frameRuns: unknown[]; sound: { integrated: number; truePeakDb: number; startOffsetMs: number }; sync?: { result?: string }; warnings: Array<{ code: string }> };
    };
    expect(record.audio.tracks[0]).toMatchObject({ media: 'm1', at: 15 });
    expect(record.audio.normalized.reached).toBe(true);
    expect(Math.abs(record.checks.sound.integrated - -14)).toBeLessThanOrEqual(0.7);
    expect(record.checks.sound.truePeakDb).toBeLessThanOrEqual(-0.7);
    expect(Math.abs(record.checks.sound.startOffsetMs)).toBeLessThanOrEqual(1);
    expect(record.checks.frameRuns).toEqual([]);
    expect(record.checks.warnings).toEqual([]);
    expect(record.checks.sync?.result).toMatch(/^renders\/\.checks\/marks-[^/]+\.mp4\/.+\/sync\./);

    // The result panel: the checks, then "add to media", which brings the analyses along.
    await page.getByTestId('render-result').click();
    await page.getByTestId('render-checks').waitFor();
    expect(await page.getByTestId('render-checks').locator('[data-check="ok"]').count()).toBe(1);
    expect(await page.getByTestId('render-checks').locator('[data-check="sound"]').textContent()).toContain('LUFS');
    await page.screenshot({ path: join(outDir, 'render-checks.png') });
    await page.getByTestId('render-add-media').click();
    // Shown at once, as an import is; back on the piece, its panel says where it went.
    await waitFor('the render opened as media', () => page.getByTestId('tab-m2').getAttribute('aria-selected'), (v) => v === 'true');
    await page.getByTestId('tab-piece:marks').click();
    await page.getByTestId('render-result').click();
    expect(await page.getByTestId('render-in-media').getAttribute('data-media')).toBe('m2');
    const adopted = (await readdir(join(session.projectDir, 'analysis', 'm2'), { recursive: true })).map((n) => n.split(/[\\/]/).pop()!);
    expect(adopted.some((n) => n.startsWith('sync.'))).toBe(true);
    expect(adopted.some((n) => n.startsWith('scan.'))).toBe(true);
    // The engine takes the adopted results as its own: asking for the sync report gives it from the cache.
    const sync = await session.api((a) => a.analysis.start({ media: 'm2', kind: 'sync' }));
    expect(sync.ok && sync.value.cached).toBe(true);
    await page.keyboard.press('Escape');
  });

  it('deletes the render from its panel with its record, its checks and the media made from it; undo brings them back', async () => {
    const exists = (path: string) =>
      stat(path).then(
        () => true,
        () => false,
      );
    const mediaIds = async () => (JSON.parse(await readFile(join(session.projectDir, 'aulve.json'), 'utf8')) as { media: Array<{ id: string }> }).media.map((m) => m.id);
    const rel = (await page.getByTestId('render-done').getAttribute('data-file'))!;
    expect(rel).toMatch(/^renders\/marks-.+\.mp4$/);
    const name = rel.split('/')[1]!;
    const files = [join(session.projectDir, 'renders', name), join(session.projectDir, 'renders', `${name}.render.json`), join(session.projectDir, 'renders', '.checks', name), join(session.projectDir, 'analysis', 'm2')];
    expect(await Promise.all(files.map(exists))).toEqual([true, true, true, true]);

    await page.getByTestId('render-result').click();
    await page.getByTestId('render-delete').click();
    const dialog = page.getByTestId('delete-dialog');
    await dialog.waitFor();
    expect(await dialog.getAttribute('data-kind')).toBe('render');
    await page.getByTestId('delete-confirm').click();
    await dialog.waitFor({ state: 'detached' });
    await waitFor('the done mark gone', () => page.getByTestId('render-done').count(), (n) => n === 0);
    expect(await Promise.all(files.map(exists))).toEqual([false, false, false, false]);
    expect(await mediaIds()).toEqual(['m1']);
    expect(await page.getByTestId('tab-m2').count()).toBe(0);

    await page.getByTestId('notice-action').click(); // undo
    await waitFor('back in the media', mediaIds, (ids) => ids.join() === 'm1,m2');
    expect(await Promise.all(files.map(exists))).toEqual([true, true, true, true]);
  });
});
