/**
 * Messages between a template page and its host (docs/01-DESIGN.md section 9.2). The page runs in a
 * sandboxed iframe, in the window's preview or in the render window, and only talks by postMessage.
 * The same messages drive both, so frame N of the preview is frame N of the render.
 */
export const TEMPLATE_SCHEME = 'aulve-template';
export const BRIDGE = 'aulve-template/1';

export interface BridgeFormat {
  width: number;
  height: number;
  /** Exact frame rate [numerator, denominator]. */
  fps: [number, number];
  durationInFrames: number;
}

export type BridgeParams = Record<string, number | boolean | string | null>;

/** Host to page. Every request has an id; the page answers it with `done` or `error`. */
export type HostMessage =
  | { bridge: typeof BRIDGE; type: 'init'; id: number; format: BridgeFormat; params: BridgeParams; frame: number }
  | { bridge: typeof BRIDGE; type: 'seek'; id: number; frame: number }
  | { bridge: typeof BRIDGE; type: 'update'; id: number; params: BridgeParams };

export type ErrorPhase = 'load' | 'setup' | 'render';

/** Page to host. */
export type PageMessage =
  /** The runtime is loaded and the page registered its composition: send `init`. */
  | { bridge: typeof BRIDGE; type: 'ready' }
  /** The frame is drawn (fonts loaded, Aulve.delay promises settled, two animation frames passed). */
  | { bridge: typeof BRIDGE; type: 'done'; id: number; frame: number; ms: number }
  | { bridge: typeof BRIDGE; type: 'error'; id?: number; frame?: number; phase: ErrorPhase; message: string; stack?: string };

export function isPageMessage(data: unknown): data is PageMessage {
  return typeof data === 'object' && data !== null && (data as { bridge?: unknown }).bridge === BRIDGE && typeof (data as { type?: unknown }).type === 'string';
}

export function isHostMessage(data: unknown): data is HostMessage {
  return isPageMessage(data);
}

/** URL of a file of a piece (`path` relative to its folder). Piece ids are valid host names (PieceIdSchema). */
export function templateUrl(pieceId: string, path = 'index.html', query?: string): string {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  return `${TEMPLATE_SCHEME}://${pieceId}/${encoded}${query ? `?${query}` : ''}`;
}
