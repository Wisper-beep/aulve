/** The window's view state as the main process keeps it (for MCP). Plain Node. */
import type { UiState } from '../shared/api.js';

export const EMPTY_UI: UiState = { mediaId: null, frame: null, selection: null, selectedAnnotation: null, activeBrief: null, panel: null, playing: false, pieceId: null };

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length < 200 ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** The window's report, reduced to known fields of the right types. */
export function sanitizeUiState(raw: unknown): UiState {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const s = (r.selection && typeof r.selection === 'object' ? r.selection : null) as Record<string, unknown> | null;
  const start = int(s?.start);
  const end = int(s?.end);
  return {
    mediaId: str(r.mediaId),
    frame: int(r.frame),
    selection: start !== null && end !== null && end >= start ? { start, end } : null,
    selectedAnnotation: str(r.selectedAnnotation),
    activeBrief: str(r.activeBrief),
    panel: r.panel === 'media' || r.panel === 'annotations' || r.panel === 'briefs' || r.panel === 'pieces' ? r.panel : null,
    playing: r.playing === true,
    pieceId: str(r.pieceId),
  };
}
