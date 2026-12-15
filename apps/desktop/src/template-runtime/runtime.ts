/**
 * The template runtime, served to template pages at /__aulve/runtime.js (docs/01-DESIGN.md
 * section 9.2). A template is a web page that registers a composition:
 *
 *   <script src="/__aulve/runtime.js"></script>
 *   <script>
 *     Aulve.composition({
 *       setup({ params, width, height }) { ... build the page from scratch ... },
 *       render({ frame, time, params }) { ... draw this frame ... },
 *     });
 *   </script>
 *
 * The host (the window's preview or the render window) asks for frames by number; the page
 * draws each frame from its number alone, so any frame can be drawn in any order and frame N is
 * the same in the preview and the render. setup runs at load and again when parameters change.
 * CSS animations and Web Animations are paused and set to the frame's time (time 0 = frame 0).
 *
 * Built on its own (an IIFE, no imports at run time) into the main process bundle.
 */
import { CSS_EASINGS, cubicBezier, interpolate, linear, parseEasing, seededRandom, spring, springProgress } from '@aulve/core/motion';
import { BRIDGE, type BridgeFormat, type BridgeParams, type ErrorPhase, type HostMessage, MARKER_CELLS, type PageMessage, markerBits, markerCellWidth } from '../shared/template-bridge.js';

interface SetupContext {
  params: BridgeParams;
  width: number;
  height: number;
  /** Frames per second as a number (30000/1001 is 29.97...). */
  fps: number;
  /** Exact frame rate [numerator, denominator]. */
  fpsFraction: [number, number];
  durationInFrames: number;
}

interface FrameContext extends SetupContext {
  frame: number;
  /** Seconds since frame 0. */
  time: number;
  /** frame / (durationInFrames - 1), 0 to 1. */
  progress: number;
}

interface Composition {
  setup?(ctx: SetupContext): void | Promise<void>;
  render(ctx: FrameContext): void | Promise<void>;
}

const LOAD_TIMEOUT_MS = 10_000;

let composition: Composition | null = null;
let format: BridgeFormat | null = null;
let params: BridgeParams = {};
let current = 0;
/** Promises the frame being drawn waits for (Aulve.delay). */
let pending: Promise<unknown>[] = [];
/** Requests run one at a time, in order. */
let queue: Promise<unknown> = Promise.resolve();
/** Draws so far (0 to 255, then 0 again), shown in the marker row. */
let draws = 0;
let marker: HTMLElement | null = null;
let markerFor = '';
let sizeStyle: HTMLStyleElement | null = null;

/**
 * The page is one row taller than the format (the marker row): keep <html> at the format's height,
 * so layouts in % are exact, and show the draw count in the row below the frame (template-bridge.ts).
 */
function showMarker(draw: number): void {
  const f = format!;
  const key = `${f.width}x${f.height}`;
  if (!sizeStyle?.isConnected || !marker?.isConnected || markerFor !== key) {
    sizeStyle?.remove();
    marker?.remove();
    sizeStyle = document.createElement('style');
    sizeStyle.textContent = `html:root { height: ${f.height}px; }`;
    (document.head ?? document.documentElement).prepend(sizeStyle);
    const cw = markerCellWidth(f.width);
    marker = document.createElement('aulve-marker');
    marker.setAttribute('aria-hidden', 'true');
    marker.style.cssText = `all: initial; position: fixed; left: 0; top: ${f.height}px; width: ${f.width}px; height: 1px; background: #000; z-index: 2147483647; pointer-events: none; display: block; contain: strict;`;
    for (let i = 0; i < MARKER_CELLS; i++) {
      const cell = document.createElement('aulve-marker-cell');
      cell.style.cssText = `all: initial; position: absolute; top: 0; left: ${i * cw}px; width: ${cw}px; height: 1px; display: block; background: #000;`;
      marker.appendChild(cell);
    }
    document.documentElement.appendChild(marker);
    markerFor = key;
  }
  const bits = markerBits(draw);
  for (let i = 0; i < MARKER_CELLS; i++) (marker.children[i] as HTMLElement).style.background = bits[i] ? '#fff' : '#000';
}

function post(message: PageMessage): void {
  window.parent.postMessage(message, '*');
}

function describe(e: unknown): { message: string; stack?: string } {
  if (e instanceof Error) return { message: e.message || e.name, ...(e.stack && { stack: e.stack }) };
  return { message: String(e) };
}

function setupContext(): SetupContext {
  const f = format!;
  return { params, width: f.width, height: f.height, fps: f.fps[0] / f.fps[1], fpsFraction: f.fps, durationInFrames: f.durationInFrames };
}

function frameContext(frame: number): FrameContext {
  const base = setupContext();
  return { ...base, frame, time: (frame * base.fpsFraction[1]) / base.fpsFraction[0], progress: base.durationInFrames > 1 ? frame / (base.durationInFrames - 1) : 0 };
}

const nextAnimationFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** Wait until everything the frame asked for has settled (promises added while waiting too). */
async function settle(): Promise<void> {
  while (pending.length > 0) {
    const batch = pending;
    pending = [];
    await Promise.allSettled(batch);
  }
  await document.fonts.ready;
}

function syncAnimations(time: number): void {
  for (const a of document.getAnimations()) {
    a.pause();
    a.currentTime = time * 1000;
  }
}

async function draw(frame: number): Promise<void> {
  current = frame;
  const ctx = frameContext(frame);
  syncAnimations(ctx.time);
  await composition!.render(ctx);
  await settle();
  // Animations made during render start now: set them to the frame's time too.
  syncAnimations(ctx.time);
  draws = (draws + 1) & 0xff;
  showMarker(draws);
  // Two animation frames: style, layout and paint of this frame have happened.
  await nextAnimationFrame();
  await nextAnimationFrame();
}

async function runSetup(): Promise<void> {
  pending = [];
  if (composition!.setup) await composition!.setup(setupContext());
  await settle();
}

function clampFrame(frame: number): number {
  const last = format ? format.durationInFrames - 1 : 0;
  return Math.min(last, Math.max(0, Math.round(frame)));
}

async function handle(msg: HostMessage): Promise<void> {
  const started = performance.now();
  let phase: ErrorPhase = 'render';
  try {
    if (!composition) throw new Error('The page has not called Aulve.composition() yet.');
    if (msg.type === 'init') {
      format = msg.format;
      params = msg.params;
      phase = 'setup';
      await runSetup();
      phase = 'render';
      await draw(clampFrame(msg.frame));
    } else if (msg.type === 'update') {
      params = msg.params;
      phase = 'setup';
      await runSetup();
      phase = 'render';
      await draw(current);
    } else {
      if (!format) throw new Error('Asked for a frame before init.');
      await draw(clampFrame(msg.frame));
    }
    post({ bridge: BRIDGE, type: 'done', id: msg.id, frame: current, ms: Math.round(performance.now() - started), draw: draws });
  } catch (e) {
    post({ bridge: BRIDGE, type: 'error', id: msg.id, frame: current, phase, ...describe(e) });
  }
}

window.addEventListener('message', (e: MessageEvent) => {
  if (e.source !== window.parent) return;
  const msg = e.data as HostMessage;
  if (typeof msg !== 'object' || msg === null || msg.bridge !== BRIDGE) return;
  queue = queue.then(() => handle(msg));
});

// Errors outside setup and render (a failed script, a rejected promise nobody awaited).
window.addEventListener('error', (e) => post({ bridge: BRIDGE, type: 'error', phase: composition ? 'render' : 'load', frame: current, ...describe(e.error ?? e.message) }));
window.addEventListener('unhandledrejection', (e) => post({ bridge: BRIDGE, type: 'error', phase: composition ? 'render' : 'load', frame: current, ...describe(e.reason) }));

let loadTimer: number | undefined;
window.addEventListener('load', () => {
  if (composition) return;
  loadTimer = window.setTimeout(() => {
    if (!composition) {
      post({ bridge: BRIDGE, type: 'error', phase: 'load', message: 'The page loaded but never called Aulve.composition({ render }). Load /__aulve/runtime.js before the template script.' });
    }
  }, LOAD_TIMEOUT_MS);
});

/** A video element showing `seconds` of its media, for this frame (waits for the seek). */
function seekVideo(video: HTMLVideoElement, seconds: number): Promise<void> {
  const target = Math.max(0, seconds);
  const done = new Promise<void>((resolve, reject) => {
    const ready = () => {
      if (Math.abs(video.currentTime - target) < 1e-4 && video.readyState >= 2) {
        resolve();
        return;
      }
      const onSeeked = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error(`video ${video.currentSrc || video.src} failed to load`));
      };
      const cleanup = () => {
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onError);
      };
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('error', onError);
      video.pause();
      video.currentTime = target;
    };
    if (video.readyState >= 1) ready();
    else video.addEventListener('loadedmetadata', ready, { once: true });
  });
  pending.push(done);
  return done;
}

const Aulve = Object.freeze({
  version: 1,
  /** Register the template: setup (optional) and render. Call once. */
  composition(c: Composition): void {
    if (composition) throw new Error('Aulve.composition() was called twice.');
    if (!c || typeof c.render !== 'function') throw new Error('Aulve.composition() needs a render({ frame, time, params }) function.');
    composition = c;
    window.clearTimeout(loadTimer);
    post({ bridge: BRIDGE, type: 'ready' });
  },
  /** The frame being drawn waits for this promise (an image decode, a font, a fetch). */
  delay<T>(promise: Promise<T>): Promise<T> {
    pending.push(promise);
    return promise;
  },
  /** URL of a project media file by id (a `media` parameter's value). */
  media(id: string): string {
    return `/__aulve/media/${encodeURIComponent(id)}`;
  },
  seekVideo,
  interpolate,
  spring,
  springProgress,
  easing: parseEasing,
  cubicBezier,
  linear,
  easings: CSS_EASINGS,
  random: seededRandom,
});

declare global {
  interface Window {
    Aulve: typeof Aulve;
  }
}

window.Aulve = Aulve;
