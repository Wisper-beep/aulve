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
  /**
   * The frame is drawn (fonts loaded, Aulve.delay promises settled, two animation frames passed).
   * `draw` counts the page's draws (0 to 255, then 0 again): the marker row shows it once the drawing is on screen.
   */
  | { bridge: typeof BRIDGE; type: 'done'; id: number; frame: number; ms: number; draw: number }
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

/*
 * The marker row (docs/01-DESIGN.md section 9.1). A page is one row taller than its format; in that
 * row, below the frame, the runtime shows which draw the page is on, in the same task as the draw.
 * The browser puts a page's changes on screen together, so a picture whose marker shows draw N
 * shows all of draw N: the render takes a picture only once it does. A busy page can be a frame or
 * two behind when it answers "done", so a picture taken without the marker can show an older frame.
 * The preview has the same row, clipped, so the page is the same size in both.
 */
export const MARKER_ROWS = 1;
/** 8 bits of the draw count, then the same 8 bits inverted (a check). */
export const MARKER_CELLS = 16;

/** Width in pixels of one marker cell (formats are at least 16 pixels wide). */
export function markerCellWidth(width: number): number {
  return Math.max(1, Math.floor(width / MARKER_CELLS));
}

/** Which marker cells are white for this draw count. */
export function markerBits(draw: number): boolean[] {
  const v = (draw & 0xff) | ((~draw & 0xff) << 8);
  return Array.from({ length: MARKER_CELLS }, (_, i) => ((v >> i) & 1) === 1);
}

/** The draw count in a marker row (BGRA or RGBA pixels, `width` wide), or null if the row is no marker. */
export function readMarker(row: Uint8Array, width: number): number | null {
  const cw = markerCellWidth(width);
  let v = 0;
  for (let i = 0; i < MARKER_CELLS; i++) {
    const x = i * cw + Math.floor(cw / 2);
    if ((row[x * 4 + 1] ?? 0) > 127) v |= 1 << i;
  }
  const draw = v & 0xff;
  return v >> 8 === (~draw & 0xff) ? draw : null;
}
