/**
 * End-to-end: the built-in kinetic-title template (docs/01-DESIGN.md section 9.6, step 5). A piece
 * made from it is portrait 1080x1920; its title comes in, holds and goes out; words in [brackets]
 * take the accent colour; every entrance and exit reaches its end; a project video plays behind it
 * (and starts over when shorter than the piece); a missing font file is named in the error; it
 * renders to a portrait MP4 whose first frame is empty and whose middle frame shows the title.
 */
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Frame, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Session, canRunE2e, captureFailure, engine, helpers, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
let h: ReturnType<typeof helpers>;
const ID = 'kinetic-title';
const LAST = 149;
const shot = (name: string) => join(outDir, `${name}${process.env.AULVE_E2E_WINDOW ? `-${process.env.AULVE_E2E_WINDOW}` : ''}.png`);

const stage = () =>
  page.getByTestId('piece-stage').evaluate((el) => ({
    ready: el.getAttribute('data-ready') === 'true',
    frame: Number(el.getAttribute('data-frame')),
    shown: el.getAttribute('data-shown-frame') === '' ? null : Number(el.getAttribute('data-shown-frame')),
    error: el.getAttribute('data-error') ?? '',
  }));
const expectShown = (n: number) => waitFor(`piece frame ${n}`, stage, (s) => s.ready && s.frame === n && s.shown === n && s.error === '');
const pieceFrame = (): Promise<Frame> =>
  waitFor(
    `page of ${ID}`,
    async () => page.frames().find((f) => f.url().startsWith(`aulve-template://${ID}/`)) ?? null,
    (f) => f !== null,
  ) as Promise<Frame>;

interface TitleState {
  text: string;
  /** Per letter: its colour, and whether it is fully shown (opacity, place, scale, visibility). */
  letters: { color: string; shown: boolean }[];
  /** Per word (the part that slides): whether it is in place. */
  words: boolean[];
  box: { opacity: number; clipRight: number };
  motion: number;
  subtitle: number;
  video: { shown: boolean; time: number; duration: number };
}
// Evaluated in the page (a string: the e2e tests are type-checked without the DOM library).
const STATE = `(() => {
  // In place: under half a pixel off, scale within 1 %, opaque, visible.
  const placed = (el) => {
    const cs = getComputedStyle(el);
    const m = new DOMMatrix(cs.transform === 'none' ? undefined : cs.transform);
    return Math.abs(m.m42) < 0.5 && Math.abs(m.a - 1) < 0.01 && Number(cs.opacity) > 0.99 && cs.visibility === 'visible';
  };
  const box = getComputedStyle(document.getElementById('titleBox'));
  const clip = box.clipPath === 'none' ? 0 : parseFloat(box.clipPath.replace('inset(', '').split(' ')[1]);
  const video = document.getElementById('bgVideo');
  return {
    text: document.getElementById('title').textContent,
    letters: [...document.querySelectorAll('#title .word > .unit > .unit')].map((el) => ({ color: getComputedStyle(el).color, shown: placed(el) })),
    words: [...document.querySelectorAll('#title .word > .unit')].map(placed),
    box: { opacity: Number(box.opacity), clipRight: clip },
    motion: Number(getComputedStyle(document.getElementById('motion')).opacity),
    subtitle: Number(getComputedStyle(document.getElementById('subtitle')).opacity),
    video: { shown: getComputedStyle(video).display !== 'none', time: video.currentTime, duration: video.duration },
  };
})()`;
const state = async () => (await pieceFrame()).evaluate(STATE) as Promise<TitleState>;

/** How much of the title shows, 0 to 1, read the way the entrance moves it. */
function shown(enter: string, s: TitleState): number {
  const share = (xs: boolean[]) => xs.filter(Boolean).length / xs.length;
  if (enter === 'pop' || enter === 'type') return share(s.letters.map((l) => l.shown));
  if (enter === 'rise') return share(s.words);
  if (enter === 'fade') return s.box.opacity;
  return 1 - s.box.clipRight / 100; // wipe
}

const paramsPath = () => join(session.projectDir, 'templates', ID, 'params.json');
let edits = 0;
/**
 * Write params.json as an agent would, and wait until the page has the new values: each write
 * carries its own subtitle, which the page shows once it has them.
 */
async function setValues(values: Record<string, unknown>, { wait = true } = {}): Promise<void> {
  const subtitle = `edit ${++edits}`;
  const before = JSON.parse(await readFile(paramsPath(), 'utf8')) as { values: Record<string, unknown> };
  await writeFile(paramsPath(), JSON.stringify({ ...before, schema: 'aulve.params/1', values: { subtitle, ...values } }, null, 2));
  if (wait) await waitFor(`values of ${subtitle}`, async () => (await pieceFrame()).evaluate(`document.getElementById('subtitle').textContent`), (t) => t === subtitle);
}
async function goTo(frame: number): Promise<void> {
  await h.focusBody();
  await page.keyboard.press('Home');
  if (frame === LAST) await page.keyboard.press('End');
  else await h.press('ArrowRight', frame);
  await expectShown(frame);
}

// The rendered file: its size and frame count, and how much of frames 0 and 60 differs from the
// background colour (#101014).
const PROBE = `
import av, json, sys
import numpy as np
with av.open(sys.argv[1]) as c:
    s = c.streams.video[0]
    frames = [f.to_ndarray(format="rgb24") for f in c.decode(s)]
def busy(a):
    return float((np.abs(a.astype(int) - [16, 16, 20]).max(axis=2) > 40).mean())
print(json.dumps({"size": [s.codec_context.width, s.codec_context.height], "frames": len(frames), "first": busy(frames[0]), "middle": busy(frames[60])}))
`;

describe.skipIf(!canRunE2e)('kinetic-title e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('标题 项目', ['cfr30.webm']);
    page = session.page;
    h = helpers(page);
    page.on('pageerror', (e) => console.log(`[page error] ${e.message}`));
  });
  afterEach(async (ctx) => {
    if (ctx.task.result?.state === 'fail') await captureFailure(page, ctx.task.name);
  });
  afterAll(async () => {
    await session?.close();
  });

  it('makes a portrait piece whose title comes in, holds and goes out, with the accent', async () => {
    await page.getByTestId('nav-pieces').click();
    await page.getByTestId('pieces-new').click();
    await page.getByTestId(`pieces-new-${ID}`).click();
    await page.getByTestId('piece-pane').waitFor();
    expect(await page.getByTestId('piece-pane').getAttribute('data-piece')).toBe(ID);
    expect(await page.getByTestId('format-width').inputValue()).toBe('1080');
    expect(await page.getByTestId('format-height').inputValue()).toBe('1920');

    await goTo(0);
    let s = await state();
    expect(s.text).not.toContain('['); // the brackets only mark the accent
    expect(s.text).toContain('motion');
    expect(shown('rise', s)).toBe(0);
    expect(s.subtitle).toBe(0);

    await goTo(60);
    s = await state();
    expect(shown('rise', s)).toBe(1);
    expect(s.subtitle).toBeGreaterThan(0.99);
    expect(s.motion).toBe(1);
    // "Ideas in" in the text colour, "motion" (in brackets) in the accent colour.
    expect(s.letters).toHaveLength('Ideasinmotion'.length);
    expect(new Set(s.letters.slice(0, 7).map((l) => l.color))).toEqual(new Set(['rgb(245, 245, 245)']));
    expect(new Set(s.letters.slice(7).map((l) => l.color))).toEqual(new Set(['rgb(255, 207, 74)']));
    await page.screenshot({ path: shot('kinetic-title') });

    await goTo(LAST);
    expect((await state()).motion).toBe(0); // faded out on the last frame
  });

  it('brings every entrance in and plays it backwards on the way out', async () => {
    const title = 'Ideas in\n[motion] 动起来';
    for (const enter of ['pop', 'rise', 'type', 'fade', 'wipe']) {
      await setValues({ title, enter, exit: 'reverse' });
      await goTo(0);
      expect(shown(enter, await state()), `${enter} at the start`).toBe(0);
      await goTo(100);
      const middle = await state();
      expect(shown(enter, middle), `${enter} after its entrance`).toBe(1);
      expect(middle.motion).toBe(1);
      await goTo(LAST);
      expect(shown(enter, await state()), `${enter} after the reversed exit`).toBe(0);
    }
    // A spring instead of the easing comes to rest too.
    await setValues({ title, enter: 'pop', exit: 'none', spring: true, stiffness: 120, damping: 8 });
    await goTo(100);
    expect(shown('pop', await state())).toBe(1);
    await goTo(LAST);
    expect(shown('pop', await state())).toBe(1); // no exit
  });

  it('plays a project video behind the title, starting it over, and names a missing font file', async () => {
    // cfr30.webm is about 3 s long: frame 100 of the piece (3.33 s) is in its second play.
    await setValues({ backgroundMedia: 'm1' });
    await goTo(100);
    const s = await state();
    expect(s.video.shown).toBe(true);
    expect(s.video.duration).toBeLessThan(100 / 30);
    expect(Math.abs(s.video.time - ((100 / 30) % s.video.duration))).toBeLessThan(0.002);

    await setValues({ fontFile: 'fonts/none.ttf' }, { wait: false });
    await waitFor('font error', stage, (x) => x.error !== '');
    expect(await page.getByTestId('piece-error').textContent()).toContain('fonts/none.ttf');
    await setValues({ subtitle: 'Made with Aulve' }, { wait: false });
    await waitFor('font error gone', stage, (x) => x.error === '' && x.ready);
    await expectShown(100);
  });

  it('renders a portrait MP4 that starts empty and shows the title in the middle', async () => {
    const renderState = () =>
      page.evaluate(`(() => {
        const q = (id) => document.querySelector('[data-testid="' + id + '"]');
        return { file: q('render-done')?.getAttribute('data-file') ?? null, running: q('render-status')?.getAttribute('data-state') ?? null, failed: q('render-failed')?.getAttribute('data-error') ?? null };
      })()`) as Promise<{ file: string | null; running: string | null; failed: string | null }>;
    await page.getByTestId('render-open-menu').click();
    await page.getByTestId('render-menu').waitFor();
    await page.getByTestId('render-codec').click();
    await page.getByTestId('render-codec-h264').click();
    await page.getByTestId('render-quality-draft').click();
    await page.getByTestId('render-start').click();
    const done = await waitFor('render finished', renderState, (x) => x.failed !== null || (x.file !== null && x.running === null), 5 * 60_000);
    if (done.failed) throw new Error(`render failed: ${done.failed}`);
    const file = join(session.projectDir, ...done.file!.split('/'));
    const got = JSON.parse(execFileSync(engine.uv!, ['run', '--project', engine.dir, 'python', '-I', '-c', PROBE, file], { encoding: 'utf8', maxBuffer: 1 << 26 }).trim()) as {
      size: number[];
      frames: number;
      first: number;
      middle: number;
    };
    expect(got.size).toEqual([1080, 1920]);
    expect(got.frames).toBe(LAST + 1);
    expect(got.first).toBeLessThan(0.001); // nothing has come in yet
    expect(got.middle).toBeGreaterThan(0.01); // the title
  });
});
