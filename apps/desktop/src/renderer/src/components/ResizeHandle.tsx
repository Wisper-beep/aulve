/**
 * A drag handle on the edge of a panel, plus the panel sizes it changes,
 * kept in localStorage so the layout survives a restart.
 */
import { makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { type KeyboardEvent, type PointerEvent, useCallback, useRef, useState } from 'react';

export interface LayoutSizes {
  panel: number;
  inspector: number;
  timeline: number;
}

const DEFAULTS: LayoutSizes = { panel: 248, inspector: 360, timeline: 220 };
const LIMITS: Record<keyof LayoutSizes, [number, number]> = { panel: [200, 440], inspector: [300, 640], timeline: [120, 640] };
const STORAGE_KEY = 'aulve.layout.v1';

const clamp = (key: keyof LayoutSizes, v: number) => Math.round(Math.min(Math.max(v, LIMITS[key][0]), LIMITS[key][1]));

function loadSizes(): LayoutSizes {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<Record<keyof LayoutSizes, unknown>>;
    const pick = (k: keyof LayoutSizes) => (typeof raw[k] === 'number' && Number.isFinite(raw[k]) ? clamp(k, raw[k] as number) : DEFAULTS[k]);
    return { panel: pick('panel'), inspector: pick('inspector'), timeline: pick('timeline') };
  } catch {
    return { ...DEFAULTS };
  }
}

/** Panel sizes in CSS pixels, with a setter that clamps and remembers them. */
export function useLayoutSizes(): [LayoutSizes, (key: keyof LayoutSizes, value: number) => void, (key: keyof LayoutSizes) => void] {
  const [sizes, setSizes] = useState<LayoutSizes>(loadSizes);
  const set = useCallback((key: keyof LayoutSizes, value: number) => {
    setSizes((prev) => {
      const next = { ...prev, [key]: clamp(key, value) };
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // storage full or unavailable: the layout just is not remembered
      }
      return next;
    });
  }, []);
  const reset = useCallback((key: keyof LayoutSizes) => set(key, DEFAULTS[key]), [set]);
  return [sizes, set, reset];
}

const useStyles = makeStyles({
  handle: {
    position: 'absolute',
    zIndex: 5,
    touchAction: 'none',
    outline: 'none',
    '::after': { content: '""', position: 'absolute', backgroundColor: 'transparent', transitionProperty: 'background-color', transitionDuration: tokens.durationFaster },
    ':hover::after': { backgroundColor: tokens.colorBrandStroke1 },
    ':focus-visible::after': { backgroundColor: tokens.colorBrandStroke1 },
  },
  vertical: { top: 0, bottom: 0, width: '7px', cursor: 'col-resize', '::after': { top: 0, bottom: 0, left: '3px', width: '2px' } },
  horizontal: { left: 0, right: 0, height: '7px', cursor: 'row-resize', '::after': { left: 0, right: 0, top: '3px', height: '2px' } },
  right: { right: '-4px' },
  left: { left: '-4px' },
  top: { top: '-4px' },
  active: { '::after': { backgroundColor: tokens.colorBrandStroke1 } },
});

/**
 * Drag to resize the panel this sits in. `edge` is the panel edge it sits on;
 * dragging away from the panel makes it bigger. Arrow keys step by 16 px,
 * double-click restores the default.
 */
export function ResizeHandle({ edge, value, onChange, onReset, label, testId }: { edge: 'left' | 'right' | 'top'; value: number; onChange: (v: number) => void; onReset: () => void; label: string; testId?: string }) {
  const styles = useStyles();
  const drag = useRef<{ start: number; value: number } | null>(null);
  const [active, setActive] = useState(false);
  const pos = (e: PointerEvent) => (edge === 'top' ? e.clientY : e.clientX);
  const sign = edge === 'right' ? 1 : -1;

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { start: pos(e), value };
    setActive(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current) onChange(drag.current.value + sign * (pos(e) - drag.current.start));
  };
  const end = () => {
    drag.current = null;
    setActive(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const grow: Record<string, number> = edge === 'top' ? { ArrowUp: 16, ArrowDown: -16 } : edge === 'right' ? { ArrowRight: 16, ArrowLeft: -16 } : { ArrowLeft: 16, ArrowRight: -16 };
    const delta = grow[e.key];
    if (delta === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    onChange(value + delta);
  };

  return (
    <div
      role="separator"
      aria-orientation={edge === 'top' ? 'horizontal' : 'vertical'}
      aria-label={label}
      aria-valuenow={value}
      tabIndex={0}
      title={label}
      className={mergeClasses(styles.handle, edge === 'top' ? styles.horizontal : styles.vertical, styles[edge], active && styles.active)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
      data-testid={testId}
    />
  );
}
