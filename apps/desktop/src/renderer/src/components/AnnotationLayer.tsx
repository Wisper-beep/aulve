/**
 * On-frame annotation layer: an SVG laid exactly over the displayed picture.
 * Geometry is stored normalized to the picture (0..1); this layer converts to
 * pixels for drawing and back for editing. Plain SVG rather than a canvas
 * library: M1 needs rectangles, points, arrows and freehand strokes with hit
 * testing, which SVG gives directly.
 */
import type { Geometry } from '@aulve/core';
import { type ReactNode, type PointerEvent as ReactPointerEvent, useRef, useState } from 'react';
import { type DrawKind, MARK_COLORS, type ResolvedAnnotation, type Tool, markColor, shortId } from '../annotations';

export interface PictureRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface AnnotationLayerProps {
  rect: PictureRect;
  /** Annotations with geometry that are visible at the current frame. */
  items: ResolvedAnnotation[];
  selectedId: string | null;
  tool: Tool;
  /** False while playing: shapes are shown but cannot be edited. */
  interactive: boolean;
  onSelect: (id: string | null) => void;
  onCreate: (kind: DrawKind, geometry: Geometry) => void;
  onGeometry: (id: string, geometry: Geometry) => void;
  /** After a jump to an annotation: its shape gets a ring that spreads once (n restarts it). */
  ping?: { id: string; n: number } | null;
}

type Pt = [number, number];
type Corner = 'nw' | 'ne' | 'sw' | 'se';
type Drag =
  | { mode: 'draw'; kind: DrawKind; points: Pt[] }
  | { mode: 'move'; id: string; origin: Pt; base: Geometry; current: Geometry }
  | { mode: 'resize'; id: string; corner: Corner; base: Geometry; current: Geometry };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const r4 = (v: number) => Math.round(v * 10000) / 10000;
const MIN_PX = 4;

function rectFrom(a: Pt, b: Pt): Geometry {
  return { x: r4(Math.min(a[0], b[0])), y: r4(Math.min(a[1], b[1])), w: r4(Math.abs(a[0] - b[0])), h: r4(Math.abs(a[1] - b[1])) };
}

function translate(g: Geometry, dx: number, dy: number): Geometry {
  if (g.points) {
    const xs = g.points.map((p) => p[0]);
    const ys = g.points.map((p) => p[1]);
    const ddx = clamp(dx, -Math.min(...xs), 1 - Math.max(...xs));
    const ddy = clamp(dy, -Math.min(...ys), 1 - Math.max(...ys));
    return { ...g, points: g.points.map(([x, y]): Pt => [r4(x + ddx), r4(y + ddy)]) };
  }
  if (g.w !== undefined && g.h !== undefined) {
    return { ...g, x: r4(clamp((g.x ?? 0) + dx, 0, 1 - g.w)), y: r4(clamp((g.y ?? 0) + dy, 0, 1 - g.h)) };
  }
  return { ...g, x: r4(clamp((g.x ?? 0) + dx, 0, 1)), y: r4(clamp((g.y ?? 0) + dy, 0, 1)) };
}

function resizeRect(g: Geometry, corner: Corner, p: Pt): Geometry {
  const x0 = g.x ?? 0;
  const y0 = g.y ?? 0;
  const x1 = x0 + (g.w ?? 0);
  const y1 = y0 + (g.h ?? 0);
  const fixed: Pt = [corner.includes('w') ? x1 : x0, corner.includes('n') ? y1 : y0];
  return rectFrom(fixed, p);
}

function sameGeometry(a: Geometry, b: Geometry): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function AnnotationLayer({ rect, items, selectedId, tool, interactive, onSelect, onCreate, onGeometry, ping }: AnnotationLayerProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const W = rect.width;
  const H = rect.height;

  const norm = (e: ReactPointerEvent): Pt => {
    const r = svgRef.current?.getBoundingClientRect();
    if (!r || r.width === 0 || r.height === 0) return [0, 0];
    return [clamp((e.clientX - r.left) / r.width, 0, 1), clamp((e.clientY - r.top) / r.height, 0, 1)];
  };

  const onPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!interactive || e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = norm(e);
    if (tool !== 'select') {
      setDrag({ mode: 'draw', kind: tool, points: tool === 'stroke' ? [p] : [p, p] });
      return;
    }
    const target = e.target as Element;
    const handle = target.closest('[data-handle]');
    const shape = target.closest('[data-ann-id]');
    const id = (handle ?? shape)?.getAttribute('data-ann-id') ?? null;
    const item = id ? items.find((i) => i.a.id === id) : undefined;
    if (!item?.a.geometry) {
      onSelect(null);
      return;
    }
    onSelect(item.a.id);
    const base = item.a.geometry;
    const corner = handle?.getAttribute('data-handle') as Corner | null;
    setDrag(corner ? { mode: 'resize', id: item.a.id, corner, base, current: base } : { mode: 'move', id: item.a.id, origin: p, base, current: base });
  };

  const onPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!drag) return;
    const p = norm(e);
    if (drag.mode === 'draw') {
      if (drag.kind === 'stroke') {
        const last = drag.points[drag.points.length - 1] as Pt;
        if (Math.hypot((p[0] - last[0]) * W, (p[1] - last[1]) * H) < 3 || drag.points.length >= 1000) return;
        setDrag({ ...drag, points: [...drag.points, p] });
      } else {
        setDrag({ ...drag, points: [drag.points[0] as Pt, p] });
      }
    } else if (drag.mode === 'move') {
      setDrag({ ...drag, current: translate(drag.base, p[0] - drag.origin[0], p[1] - drag.origin[1]) });
    } else {
      setDrag({ ...drag, current: resizeRect(drag.base, drag.corner, p) });
    }
  };

  const onPointerUp = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = drag;
    setDrag(null);
    if (!d) return;
    const p = norm(e);
    if (d.mode === 'draw') {
      const p0 = d.points[0] as Pt;
      const px = Math.hypot((p[0] - p0[0]) * W, (p[1] - p0[1]) * H);
      if (d.kind === 'point') onCreate('point', { x: r4(p[0]), y: r4(p[1]) });
      else if (d.kind === 'region') {
        const g = rectFrom(p0, p);
        if ((g.w ?? 0) * W >= MIN_PX && (g.h ?? 0) * H >= MIN_PX) onCreate('region', g);
      } else if (d.kind === 'path') {
        if (px >= MIN_PX * 2) onCreate('path', { points: [[r4(p0[0]), r4(p0[1])], [r4(p[0]), r4(p[1])]] });
      } else {
        const pts = [...d.points, p].map(([x, y]): Pt => [r4(x), r4(y)]);
        const unique = pts.filter((q, i) => i === 0 || q[0] !== (pts[i - 1] as Pt)[0] || q[1] !== (pts[i - 1] as Pt)[1]);
        if (unique.length >= 2) onCreate('stroke', { points: unique.slice(0, 2000) });
      }
    } else if ((d.mode === 'move' || d.mode === 'resize') && !sameGeometry(d.base, d.current)) {
      onGeometry(d.id, d.current);
    }
  };

  const px = (g: Pt): Pt => [g[0] * W, g[1] * H];

  const renderShape = (key: string, kind: string, g: Geometry, color: string, opts: { id?: string; selected?: boolean; dashed?: boolean; label?: string }) => {
    const dash = opts.dashed ? '6 4' : undefined;
    const sw = opts.selected ? 3 : 2;
    const common = { stroke: color, strokeWidth: sw, strokeDasharray: dash, fill: 'none', strokeLinejoin: 'round' as const, strokeLinecap: 'round' as const };
    const outline = { stroke: 'rgba(0,0,0,0.65)', strokeWidth: sw + 2.5, fill: 'none', strokeLinejoin: 'round' as const, strokeLinecap: 'round' as const };
    let body: ReactNode = null;
    let anchor: Pt = [0, 0];
    if (kind === 'region' && g.w !== undefined && g.h !== undefined) {
      const [x, y] = px([g.x ?? 0, g.y ?? 0]);
      const w = g.w * W;
      const h = g.h * H;
      anchor = [x, y];
      body = (
        <>
          <rect x={x} y={y} width={w} height={h} {...outline} />
          <rect x={x} y={y} width={w} height={h} {...common} fill={color} fillOpacity={0.1} style={{ pointerEvents: 'all' }} />
          {opts.selected &&
            opts.id &&
            (['nw', 'ne', 'sw', 'se'] as Corner[]).map((c) => (
              <rect
                key={c}
                data-handle={c}
                data-ann-id={opts.id}
                x={(c.includes('w') ? x : x + w) - 5}
                y={(c.includes('n') ? y : y + h) - 5}
                width={10}
                height={10}
                fill="#fff"
                stroke="#000"
                strokeWidth={1}
                style={{ cursor: c === 'nw' || c === 'se' ? 'nwse-resize' : 'nesw-resize', pointerEvents: 'all' }}
              />
            ))}
        </>
      );
    } else if (kind === 'point' && g.x !== undefined && g.y !== undefined) {
      const [x, y] = px([g.x, g.y]);
      anchor = [x + 8, y - 8];
      body = (
        <>
          <circle cx={x} cy={y} r={8} {...outline} />
          <circle cx={x} cy={y} r={8} {...common} fill={color} fillOpacity={0.2} style={{ pointerEvents: 'all' }} />
          <circle cx={x} cy={y} r={2.5} fill={color} />
        </>
      );
    } else if ((kind === 'path' || kind === 'stroke') && g.points && g.points.length >= 2) {
      const pts = g.points.map((q) => px(q));
      const d = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      anchor = pts[0] as Pt;
      const markerColor = color === '#ffffff' ? 'white' : (Object.entries(MARK_COLORS).find(([, c]) => c === color)?.[0] ?? 'none');
      body = (
        <>
          <polyline points={d} {...outline} markerEnd={kind === 'path' ? 'url(#ann-arrow-outline)' : undefined} />
          <polyline points={d} {...common} markerEnd={kind === 'path' ? `url(#ann-arrow-${markerColor})` : undefined} />
          <polyline points={d} stroke="transparent" strokeWidth={14} fill="none" style={{ pointerEvents: 'stroke' }} />
        </>
      );
    }
    return (
      <g key={key} data-ann-id={opts.id} data-testid={opts.id ? `ann-${opts.id}` : 'ann-draft'} data-kind={kind} style={{ cursor: tool === 'select' && interactive ? 'move' : undefined }}>
        {body}
        {opts.label && (
          <g transform={`translate(${clamp(anchor[0], 0, W - 26)},${clamp(anchor[1] - 18, 0, H - 16)})`} style={{ pointerEvents: 'none' }}>
            <rect width={Math.max(18, 7 * opts.label.length + 8)} height={16} rx={4} fill={color} />
            <text x={4} y={12} fontSize={11} fontFamily="ui-monospace, Consolas, monospace" fill="#111">
              {opts.label}
            </text>
          </g>
        )}
      </g>
    );
  };

  /** A rounded box around the shape's bounds that grows and fades once. */
  const renderPing = (g: Geometry | undefined, n: number) => {
    if (!g) return null;
    let box: [number, number, number, number] | null = null;
    if (g.w !== undefined && g.h !== undefined) box = [(g.x ?? 0) * W, (g.y ?? 0) * H, g.w * W, g.h * H];
    else if (g.points && g.points.length > 0) {
      const xs = g.points.map((q) => q[0] * W);
      const ys = g.points.map((q) => q[1] * H);
      box = [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
    } else if (g.x !== undefined && g.y !== undefined) box = [g.x * W - 8, g.y * H - 8, 16, 16];
    if (!box) return null;
    const pad = 6;
    return (
      <rect
        key={`ping-${n}`}
        className="aulve-ping-svg"
        data-testid="ann-ping"
        x={box[0] - pad}
        y={box[1] - pad}
        width={box[2] + 2 * pad}
        height={box[3] + 2 * pad}
        rx={6}
        fill="none"
        stroke="#ffffff"
        strokeWidth={2}
        style={{ pointerEvents: 'none' }}
      />
    );
  };

  let draft: ReactNode = null;
  if (drag?.mode === 'draw' && drag.kind !== 'point') {
    const p0 = drag.points[0] as Pt;
    const p1 = drag.points[drag.points.length - 1] as Pt;
    const g: Geometry = drag.kind === 'region' ? rectFrom(p0, p1) : { points: drag.kind === 'path' ? [p0, p1] : drag.points };
    draft = renderShape('draft', drag.kind, g, '#ffffff', { dashed: drag.kind === 'region' });
  }

  return (
    <svg
      ref={svgRef}
      width={W}
      height={H}
      style={{
        position: 'absolute',
        left: rect.left,
        top: rect.top,
        overflow: 'visible',
        touchAction: 'none',
        pointerEvents: interactive ? 'auto' : 'none',
        cursor: interactive && tool !== 'select' ? 'crosshair' : 'default',
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => setDrag(null)}
      data-testid="annotation-layer"
      data-tool={tool}
      data-visible={items.length}
    >
      <defs>
        {[...Object.entries(MARK_COLORS), ['outline', 'rgba(0,0,0,0.65)'] as const, ['white', '#ffffff'] as const].map(([name, color]) => (
          // Sizes in pixels (not stroke widths), so the outline head sits just around the coloured one.
          <marker
            key={name}
            id={`ann-arrow-${name}`}
            viewBox="0 0 10 10"
            refX={name === 'outline' ? 8.6 : 8}
            refY={5}
            markerUnits="userSpaceOnUse"
            markerWidth={name === 'outline' ? 17 : 13}
            markerHeight={name === 'outline' ? 17 : 13}
            orient="auto-start-reverse"
          >
            <path d="M0,0 L10,5 L0,10 z" fill={color} />
          </marker>
        ))}
      </defs>
      {items.map((item) => {
        const g = drag && drag.mode !== 'draw' && drag.id === item.a.id ? drag.current : item.a.geometry;
        if (!g) return null;
        return renderShape(item.a.id, item.a.kind, g, markColor(item.a), {
          id: item.a.id,
          selected: item.a.id === selectedId,
          dashed: item.a.mark === 'change',
          label: shortId(item.a.id),
        });
      })}
      {draft}
      {ping && renderPing(items.find((i) => i.a.id === ping.id)?.a.geometry, ping.n)}
    </svg>
  );
}
