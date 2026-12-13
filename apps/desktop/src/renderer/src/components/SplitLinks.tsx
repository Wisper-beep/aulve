/**
 * Lines between the two timelines of a split view (docs/01-DESIGN.md section 18): a link from an
 * annotation in one pane to one in the other is drawn from lane to lane, in the colour of its kind,
 * arrow at the target. Only links whose two ends are on screen are drawn; the lines follow scrolling,
 * zooming and resizing (each timeline reports where its annotations sit after it draws).
 */
import type { Annotation } from '@aulve/core';
import { type RefObject, useLayoutEffect, useState } from 'react';
import { LINK_COLORS } from '../annotations';
import { ANCHOR_Y } from './Timeline';

interface Line {
  key: string;
  rel: string;
  d: string;
  x2: number;
  y2: number;
  from: string;
  to: string;
}

const parse = (anchors: string | undefined) => new Map((anchors ?? '').split(',').filter(Boolean).map((p) => [p.slice(0, p.lastIndexOf(':')), Number(p.slice(p.lastIndexOf(':') + 1))] as const));

export function SplitLinks({
  container,
  panes,
  anchors,
  annotations,
}: {
  container: RefObject<HTMLElement | null>;
  /** The two media of the split. */
  panes: [string, string];
  /** Per media: "id:x" pairs from its timeline. */
  anchors: Record<string, string>;
  annotations: Annotation[];
}) {
  const [lines, setLines] = useState<Line[]>([]);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useLayoutEffect(() => {
    const box = container.current;
    if (!box) return;
    const measure = () => {
      const base = box.getBoundingClientRect();
      setSize((z) => (z.w === base.width && z.h === base.height ? z : { w: base.width, h: base.height }));
      const origin = new Map<string, { x: number; y: number }>();
      for (const media of panes) {
        const el = box.querySelector<HTMLElement>(`[data-media="${media}"][data-testid$="timeline"]`);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        origin.set(media, { x: r.left - base.left, y: r.top - base.top + ANCHOR_Y });
      }
      const at = new Map(panes.map((m) => [m, parse(anchors[m])]));
      const out: Line[] = [];
      for (const a of annotations) {
        if (!panes.includes(a.media)) continue;
        for (const link of a.links ?? []) {
          if (link.to.media === a.media || !panes.includes(link.to.media)) continue;
          const xa = at.get(a.media)?.get(a.id);
          const xb = at.get(link.to.media)?.get(link.to.id);
          const oa = origin.get(a.media);
          const ob = origin.get(link.to.media);
          if (xa === undefined || xb === undefined || !oa || !ob) continue;
          const x1 = oa.x + xa;
          const y1 = oa.y;
          const x2 = ob.x + xb;
          const y2 = ob.y;
          // Down into the timelines and back up: it stays clear of the pictures above.
          const dip = Math.min(70, 24 + Math.abs(x2 - x1) * 0.12);
          out.push({ key: `${a.id}>${link.to.id}:${link.rel}`, rel: link.rel, d: `M${x1},${y1} C${x1},${y1 + dip} ${x2},${y2 + dip} ${x2},${y2 + 7}`, x2, y2: y2 + 7, from: a.id, to: link.to.id });
        }
      }
      setLines((prev) => (prev.length === out.length && prev.every((l, i) => l.d === out[i]!.d) ? prev : out));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [container, panes[0], panes[1], anchors, annotations]); // eslint-disable-line react-hooks/exhaustive-deps

  if (lines.length === 0) return null;
  return (
    <svg
      width={size.w}
      height={size.h}
      style={{ position: 'absolute', inset: 0, pointerEvents: 'none', overflow: 'visible', zIndex: 2 }}
      data-testid="split-links"
      data-lines={lines.length}
      aria-hidden
    >
      {lines.map((l) => {
        const color = LINK_COLORS[l.rel as keyof typeof LINK_COLORS] ?? LINK_COLORS.see;
        return (
          <g key={l.key} data-testid="split-link" data-from={l.from} data-to={l.to} data-rel={l.rel}>
            <path className={l.rel === 'see' ? undefined : 'aulve-draw'} pathLength={l.rel === 'see' ? undefined : 1} d={l.d} fill="none" stroke={color} strokeWidth={1.75} strokeOpacity={0.9} strokeDasharray={l.rel === 'see' ? '4 3' : undefined} />
            <path d={`M${l.x2 - 4},${l.y2 + 6} L${l.x2},${l.y2} L${l.x2 + 4},${l.y2 + 6}`} fill="none" stroke={color} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />
          </g>
        );
      })}
    </svg>
  );
}
