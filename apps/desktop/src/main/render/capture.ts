/**
 * Drawing a piece for a render (docs/01-DESIGN.md section 9.1): an offscreen window loads the render
 * host page, which holds the piece in the same sandboxed iframe as the window's preview; the main
 * process asks it for each frame and takes the window's repaint once the marker row below the frame
 * shows the draw the page answered with (template-bridge.ts).
 *
 * Findings (2026-12-14, Windows): hidden windows are kept within the screen, offscreen windows are
 * not (portrait 1080x1920 and 3840x2160 work) and draw at device pixel ratio 1; the size has to be set
 * after the first load; the pixels come premultiplied (BGRA); closing needs close() and its "closed".
 * Without the marker, a picture taken when the page says "done" showed an older frame for most
 * frames of a busy page (capturePage, repaints, more animation frames, without the GPU, a hidden
 * window); DevTools' Page.captureScreenshot was right but 5 times slower.
 */
import { AulveError } from '@aulve/core';
import { BrowserWindow, type NativeImage } from 'electron';
import { MARKER_ROWS, TEMPLATE_SCHEME, readMarker } from '../../shared/template-bridge.js';
import type { CaptureRequest, FrameSource } from './render-service.js';

const READY_TIMEOUT_MS = 30_000;
const FRAME_TIMEOUT_MS = 60_000;
/** No marker in any repaint for this long: something on the page hides the marker row. */
const NO_MARKER_MS = 15_000;

interface PageAnswer {
  type: 'ready' | 'done' | 'error';
  frame?: number;
  draw?: number;
  phase?: string;
  message?: string;
}

function withTimeout<T>(p: Promise<T>, ms: number, error: () => AulveError): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(error()), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function pageError(m: PageAnswer, frame?: number): AulveError {
  const at = m.frame ?? frame;
  const phase = m.phase ?? 'render';
  return new AulveError(
    phase === 'load' ? 'E_TEMPLATE_LOAD' : phase === 'setup' ? 'E_TEMPLATE_SETUP' : 'E_TEMPLATE_RENDER',
    `${at !== undefined && phase === 'render' ? `Frame ${at}: ` : ''}${m.message ?? 'the template failed'}`,
    'Open the piece in Aulve: the preview shows the same error at the same frame.',
  );
}

export async function openCapture(req: CaptureRequest, signal: AbortSignal, guard: (win: BrowserWindow) => void): Promise<FrameSource> {
  const win = new BrowserWindow({
    width: 200,
    height: 200,
    show: false,
    frame: false,
    transparent: req.alpha,
    backgroundColor: req.alpha ? '#00000000' : '#000000',
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false },
  });
  guard(win);
  const contents = win.webContents;
  contents.setFrameRate(240);
  contents.setAudioMuted(true);
  let closed = false;
  const close = async () => {
    if (closed || win.isDestroyed()) return;
    closed = true;
    await new Promise<void>((resolve) => {
      win.once('closed', () => resolve());
      win.close();
    });
  };
  const gone = new Promise<never>((_, reject) => {
    contents.once('render-process-gone', (_e, d) => reject(new AulveError('E_RENDER_FAILED', `The page drawing the piece stopped (${d.reason})`, 'A template that uses too much memory can do this; try a smaller format.')));
  });
  gone.catch(() => undefined);

  const latestPaint = paintTracker(win);
  try {
    const q = new URLSearchParams({ w: String(req.width), h: String(req.height), entry: req.entry, ...(req.alpha && { alpha: '1' }) });
    await contents.loadURL(`${TEMPLATE_SCHEME}://${req.pieceId}/__aulve/render-host.html?${q}`);
    const fullHeight = req.height + MARKER_ROWS;
    win.setContentSize(req.width, fullHeight); // after the first load: larger than the screen is allowed then
    await latestPaint.sized(req.width, fullHeight, READY_TIMEOUT_MS);
    const call = (code: string, ms: number, frame?: number) =>
      Promise.race([
        gone,
        withTimeout(contents.executeJavaScript(code) as Promise<PageAnswer>, ms, () =>
          frame === undefined ? new AulveError('E_TEMPLATE_LOAD', 'The piece did not get ready', 'Check that the page loads /__aulve/runtime.js and calls Aulve.composition().') : new AulveError('E_FRAME_TIMEOUT', `Frame ${frame} did not finish drawing within ${ms / 1000} s`, 'Something the frame waits for (Aulve.delay, a font, an image) never finished.'),
        ),
      ]);
    const ready = await call('__aulveHost.ready()', READY_TIMEOUT_MS);
    if (ready.type === 'error') throw pageError(ready);
    const init = await call(`__aulveHost.request(${JSON.stringify({ type: 'init', format: { width: req.width, height: req.height, fps: req.fps, durationInFrames: req.durationInFrames }, params: req.values, frame: 0 })})`, FRAME_TIMEOUT_MS, 0);
    if (init.type === 'error') throw pageError(init, 0);

    return {
      async frame(n) {
        if (signal.aborted) throw new AulveError('E_CANCELLED', 'The render was cancelled');
        const answer = await call(`__aulveHost.request(${JSON.stringify({ type: 'seek', frame: n })})`, FRAME_TIMEOUT_MS, n);
        if (answer.type === 'error') throw pageError(answer, n);
        if (typeof answer.draw !== 'number') throw new AulveError('E_RENDER_FAILED', `Frame ${n}: the page did not say which draw it showed`, 'The page loads an old /__aulve/runtime.js; reload it.');
        const image = await takeFrame(win, latestPaint, req, n, answer.draw, signal);
        const size = image.getSize();
        return cropBitmap(image.toBitmap(), size.width, req.width, req.height);
      },
      close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}

/** The window's latest repaint (offscreen windows hand each one over). */
function paintTracker(win: BrowserWindow) {
  let latest: { image: NativeImage; at: number } | null = null;
  const waiters = new Set<() => void>();
  win.webContents.on('paint', (_e, _dirty, image) => {
    latest = { image, at: performance.now() };
    for (const w of waiters) w();
    waiters.clear();
  });
  return {
    get latest() {
      return latest;
    },
    /** Resolves once a repaint is at least width x height (a resize shows in later repaints), or after `ms`. */
    async sized(width: number, height: number, ms: number) {
      const until = performance.now() + ms;
      const big = () => {
        const s = latest?.image.getSize();
        return s !== undefined && s.width >= width && s.height >= height;
      };
      while (!big() && performance.now() < until) {
        win.webContents.invalidate();
        await this.next(250);
      }
    },
    /** Resolves at the next repaint, or after `ms`. */
    next(ms: number) {
      return new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          waiters.delete(done);
          resolve();
        }, ms);
        const done = () => {
          clearTimeout(t);
          resolve();
        };
        waiters.add(done);
      });
    },
  };
}

/** The first repaint whose marker row shows `draw`: the page's drawing of frame `n` is all on screen. */
async function takeFrame(win: BrowserWindow, paints: ReturnType<typeof paintTracker>, req: CaptureRequest, n: number, draw: number, signal: AbortSignal): Promise<NativeImage> {
  const started = performance.now();
  let sawMarker = false;
  for (let tries = 0; ; tries++) {
    const image = paints.latest?.image;
    if (image) {
      const size = image.getSize();
      if (size.width >= req.width && size.height > req.height) {
        const shown = readMarker(image.crop({ x: 0, y: req.height, width: req.width, height: MARKER_ROWS }).toBitmap(), req.width);
        if (shown === draw) return image;
        if (shown !== null) sawMarker = true;
      }
    }
    if (signal.aborted) throw new AulveError('E_CANCELLED', 'The render was cancelled');
    const waited = performance.now() - started;
    if (waited > FRAME_TIMEOUT_MS) throw new AulveError('E_FRAME_TIMEOUT', `Frame ${n} was drawn but did not reach the screen within ${FRAME_TIMEOUT_MS / 1000} s`, 'A very heavy page can do this; try a smaller format.');
    if (!sawMarker && waited > NO_MARKER_MS) {
      throw new AulveError('E_RENDER_MARKER', `Frame ${n}: Aulve cannot see the row below the frame it uses to check frames`, 'Something on the page covers or moves it: a transform, filter or zoom on <html>, or an element on top of everything.');
    }
    const next = paints.next(50);
    if (tries % 4 === 0) win.webContents.invalidate();
    await next;
  }
}

/** The top-left width x height of a BGRA bitmap `stride` pixels wide (offscreen frames are one pixel larger). */
function cropBitmap(bitmap: Buffer, stride: number, width: number, height: number): Buffer {
  if (stride === width && bitmap.length === width * height * 4) return bitmap;
  const out = Buffer.allocUnsafe(width * height * 4);
  for (let y = 0; y < height; y++) bitmap.copy(out, y * width * 4, y * stride * 4, (y * stride + width) * 4);
  return out;
}
