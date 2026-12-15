/**
 * `aulve-media://media/<id>` serves a media file of the current project to the
 * renderer (video element and Mediabunny), with HTTP Range support.
 *
 * Only files registered in aulve.json can be read, by id; the renderer never
 * passes file paths.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import { protocol } from 'electron';
import { MEDIA_SCHEME } from '../shared/media-url.js';
import { TEMPLATE_SCHEME } from '../shared/template-bridge.js';

const CONTENT_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.mts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
};

/** The app's URL schemes: media files and template pages. Must run before app `ready`, once. */
export function registerAppSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
    { scheme: TEMPLATE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
  ]);
}

/** Parse a single `bytes=a-b` range. Returns null for absent or unsupported ranges (multi-range). */
export function parseRange(header: string | null, size: number): { start: number; end: number } | 'invalid' | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid';
  let start: number;
  let end: number;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}

/** Content type of a media file by its extension. */
export function mediaContentType(file: string): string {
  return CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/** A file as a response, with HTTP Range support (also used by the template protocol). */
export async function serveFile(request: Request, file: string, contentType: string, extraHeaders: Record<string, string> = {}): Promise<Response> {
  let size: number;
  try {
    const st = await stat(file);
    if (!st.isFile()) return new Response('not a file', { status: 404 });
    size = st.size;
  } catch {
    return new Response('file is missing', { status: 404 });
  }
  const headers: Record<string, string> = {
    'Accept-Ranges': 'bytes',
    'Content-Type': contentType,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache',
    ...extraHeaders,
  };
  const range = parseRange(request.headers.get('range'), size);
  if (range === 'invalid') {
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
  }
  if (request.method === 'HEAD' || size === 0) {
    return new Response(null, { status: 200, headers: { ...headers, 'Content-Length': String(size) } });
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  const body = Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream<Uint8Array>;
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  headers['Content-Length'] = String(end - start + 1);
  return new Response(body, { status: range ? 206 : 200, headers });
}

export function handleMediaProtocol(resolveFile: (id: string) => string | undefined): void {
  protocol.handle(MEDIA_SCHEME, async (request) => {
    const url = new URL(request.url);
    const id = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    const file = url.hostname === 'media' ? resolveFile(id) : undefined;
    if (!file) return new Response('unknown media', { status: 404 });
    return serveFile(request, file, mediaContentType(file));
  });
}
