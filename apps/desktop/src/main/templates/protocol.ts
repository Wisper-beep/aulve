/**
 * `aulve-template://<piece-id>/<path>` serves a piece's folder (templates/<piece-id>/) to its page,
 * plus what Aulve adds under /__aulve/: the template runtime, project media by id, and the page
 * the render window drives a piece from (docs/01-DESIGN.md section 9.2).
 *
 * Template code is the project's (written by a person or an agent), so it is treated as
 * untrusted: it runs in a sandboxed iframe (an opaque origin, no Node, no preload), every page
 * gets a policy without network access, and only files inside the piece's folder are served.
 */
import { extname } from 'node:path';
import { TEMPLATE_RESERVED_PREFIX } from '@aulve/core';
import { type WebContents, protocol } from 'electron';
import { BRIDGE, MARKER_ROWS, TEMPLATE_SCHEME } from '../../shared/template-bridge.js';
import { mediaContentType, serveFile } from '../media-protocol.js';
import { insideFolder, safeEntry } from './files.js';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.opus': 'audio/ogg',
};

/**
 * Pages may load anything from template URLs, data: and blob:, and nothing from the network.
 * Inline scripts and eval are allowed: the iframe's sandbox, not the policy, keeps the code away
 * from the app.
 */
export const TEMPLATE_CSP = [
  `default-src ${TEMPLATE_SCHEME}: data: blob: 'unsafe-inline' 'unsafe-eval'`,
  `connect-src ${TEMPLATE_SCHEME}: data: blob:`,
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const COMMON = {
  'Access-Control-Allow-Origin': '*', // the sandboxed page's origin is opaque ("null")
  'Cache-Control': 'no-store', // edits show on the next load
  'X-Content-Type-Options': 'nosniff',
};

export interface TemplateProtocolDeps {
  /** The template runtime (src/template-runtime), built. */
  runtime: string;
  /** Folder of a piece of the open project, whether or not it exists; undefined without a project. */
  pieceDir(pieceId: string): string | undefined;
  /** File of a project media by id. */
  mediaFile(mediaId: string): string | undefined;
}

/**
 * The page the render window loads: the piece's entry page in a sandboxed iframe of the format's
 * size plus the marker row, exactly as the window's preview holds it. Its script (RENDER_HOST_SCRIPT) is loaded before
 * the iframe, so the page's "ready" is never missed. With `alpha` the background stays clear.
 */
export function renderHostPage(width: number, height: number, entry: string, query: string, alpha = false): string {
  const src = `/${entry.split('/').map(encodeURIComponent).join('/')}${query ? `?${encodeURI(query)}` : ''}`;
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;overflow:hidden;background:${alpha ? 'transparent' : '#000'}}iframe{display:block;border:0;width:${width}px;height:${height + MARKER_ROWS}px}</style>
<script src="/${TEMPLATE_RESERVED_PREFIX}/render-host.js"></script></head>
<body><iframe id="piece" sandbox="allow-scripts" src="${src.replace(/"/g, '%22')}"></iframe></body></html>`;
}

/**
 * The render host page's script: talks to the piece like the window's PieceBridge does. The main
 * process calls `__aulveHost.ready()` and `__aulveHost.request({type, ...})` with executeJavaScript;
 * each resolves with the page's answer (`ready`, `done` or `error`). An error the page reports
 * outside a request (an unhandled rejection after a frame was done) fails the next request.
 */
export const RENDER_HOST_SCRIPT = `(() => {
  const BRIDGE = ${JSON.stringify(BRIDGE)};
  const piece = () => document.getElementById('piece');
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });
  const waiting = new Map();
  let nextId = 1;
  let stray = null;
  addEventListener('message', (e) => {
    const f = piece();
    if (!f || e.source !== f.contentWindow) return;
    const m = e.data;
    if (!m || typeof m !== 'object' || m.bridge !== BRIDGE) return;
    if (m.type === 'ready') return resolveReady(m);
    if (m.type === 'error' && m.id === undefined) {
      if (m.phase === 'load') resolveReady(m);
      else stray = stray || m;
      return;
    }
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    w(m);
  });
  window.__aulveHost = Object.freeze({
    ready: () => ready,
    request: (msg) => {
      if (stray) { const s = stray; stray = null; return Promise.resolve(s); }
      return new Promise((resolve) => {
        const id = nextId++;
        waiting.set(id, (m) => {
          if (m.type === 'done' && stray) { const s = stray; stray = null; resolve(s); } else resolve(m);
        });
        piece().contentWindow.postMessage(Object.assign({}, msg, { bridge: BRIDGE, id }), '*');
      });
    },
  });
})();
`;

function text(body: string, type: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...COMMON, 'Content-Type': type, ...extra } });
}

/** The handler, separate from protocol.handle so tests can call it. */
export async function templateResponse(request: Request, deps: TemplateProtocolDeps): Promise<Response> {
  const url = new URL(request.url);
  const pieceId = url.hostname;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  } catch {
    return text('bad path', 'text/plain', 400);
  }
  if (path === '') path = 'index.html';

  if (path === `${TEMPLATE_RESERVED_PREFIX}/runtime.js`) return text(deps.runtime, TYPES['.js']!);
  if (path === `${TEMPLATE_RESERVED_PREFIX}/render-host.js`) return text(RENDER_HOST_SCRIPT, TYPES['.js']!);
  if (path === `${TEMPLATE_RESERVED_PREFIX}/render-host.html`) {
    const w = Number(url.searchParams.get('w'));
    const h = Number(url.searchParams.get('h'));
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) return text('bad size', 'text/plain', 400);
    const entry = url.searchParams.get('entry') ?? 'index.html';
    if (!safeEntry(entry)) return text('bad entry', 'text/plain', 400);
    return text(renderHostPage(w, h, entry, url.searchParams.get('q') ?? '', url.searchParams.get('alpha') === '1'), TYPES['.html']!, 200, {
      'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-src ${TEMPLATE_SCHEME}:`,
    });
  }
  if (path.startsWith(`${TEMPLATE_RESERVED_PREFIX}/media/`)) {
    const file = deps.mediaFile(path.slice(`${TEMPLATE_RESERVED_PREFIX}/media/`.length));
    if (!file) return text('unknown media', 'text/plain', 404);
    return serveFile(request, file, mediaContentType(file), COMMON);
  }
  if (path === TEMPLATE_RESERVED_PREFIX || path.startsWith(`${TEMPLATE_RESERVED_PREFIX}/`)) return text('not found', 'text/plain', 404);

  const root = deps.pieceDir(pieceId);
  if (!root) return text('no open project', 'text/plain', 404);
  const file = insideFolder(root, path);
  if (!file) return text('outside the template folder', 'text/plain', 403);
  const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
  const extra: Record<string, string> = { ...COMMON };
  if (type.startsWith('text/html')) extra['Content-Security-Policy'] = TEMPLATE_CSP;
  return serveFile(request, file, type, extra);
}

export function handleTemplateProtocol(deps: TemplateProtocolDeps): void {
  protocol.handle(TEMPLATE_SCHEME, (request) => templateResponse(request, deps));
}

/**
 * Template pages run in iframes: keep those frames on template URLs. A page could otherwise send
 * its data away by navigating its own frame to a web address (the policy does not cover that).
 */
export function guardTemplateFrames(contents: WebContents): void {
  contents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) return;
    const url = event.url;
    if (url.startsWith(`${TEMPLATE_SCHEME}:`) || url === 'about:blank' || url === 'about:srcdoc') return;
    event.preventDefault();
  });
}
