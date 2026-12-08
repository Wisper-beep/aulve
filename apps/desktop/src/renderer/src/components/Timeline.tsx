/**
 * Timeline: ruler labelled with canonical frame addresses, an annotation lane,
 * a lane for the agent's interpretation (when a brief with one is open), a lane
 * with the scan (shots, cuts, transitions, flashes, motion and its peaks), audio
 * waveform with the audio analysis over it (beats, bars, onsets), playhead and a
 * frame-snapped range selection that also snaps to cuts, bars, beats and onsets
 * (hold Alt not to).
 *
 * The horizontal axis is real time; every frame sits at its own timestamp, so
 * variable frame rate media are drawn correctly. Drawn on a canvas rather than
 * with wavesurfer.js because selection snapping and the address ruler are
 * frame-based, while wavesurfer's model is time-based.
 */
import { Button, Caption1, Spinner, ToggleButton, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ArrowMaximize20Regular, Dismiss16Regular, FilmstripSplit20Regular, MusicNote220Regular, ZoomIn20Regular, ZoomOut20Regular } from '@fluentui/react-icons';
import { type Timeline as FrameTimeline, createTimeline, formatFrame, frameSeconds, frameShownAt } from '@aulve/core';
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AnalysisTask, AudioResult, MediaPeaks, MediaTimeline, ScanResult, Selection } from '../../../shared/api';
import { type ResolvedAnnotation, markColor } from '../annotations';
import { useI18n } from '../i18n';
import { useShellStyles } from '../styles';
import { ACCENT } from '../theme';
import { INTERP_COLOR } from './Interpretation';

const RULER = 24;
/** Annotation lane under the ruler. */
const LANE = 14;
/** Interpretation lane under the annotation lane, only while there is something to show. */
const INTERP_LANE = 14;
/** Scan lane under those, while a scan is shown. */
const SCAN_LANE = 18;
const MIN_LABEL_GAP = 96;
const SCAN_COLORS = { dissolve: '#3fb6a8', fade: '#101010', flash: '#ffffff', peak: '#e8b931' };
const AUDIO_COLORS = { beat: '#ffffff', bar: '#ffffff', onset: '#3fb6a8' };
/** Clicks and selection ends within this many pixels of a cut, bar, beat or onset land on it. */
const SNAP_PX = 6;

const useStyles = makeStyles({
  body: { position: 'relative', flexGrow: 1, minHeight: 0, cursor: 'text', touchAction: 'none' },
  canvas: { position: 'absolute', inset: 0, width: '100%', height: '100%' },
  sel: { fontFamily: tokens.fontFamilyMonospace, color: tokens.colorNeutralForeground1, whiteSpace: 'nowrap' },
  scanButton: { minWidth: 0, flexShrink: 0, whiteSpace: 'nowrap' },
  spacer: { flexGrow: 1 },
});

export interface TimelineProps {
  mediaId: string;
  timelineFile: MediaTimeline;
  peaks: MediaPeaks | null;
  frame: number;
  playing: boolean;
  selection: Selection | null;
  onFrame: (frame: number) => void;
  onSelection: (selection: Selection | null) => void;
  annotations?: ResolvedAnnotation[];
  selectedAnnotation?: string | null;
  onSelectAnnotation?: (item: ResolvedAnnotation) => void;
  /** Timed elements of the agent's interpretation on this media. */
  interpretation?: InterpMark[];
  focusedInterp?: number | null;
  /** Changes when the theme does, so the canvas is drawn again in the new colors. */
  theme?: string;
  onSelectInterpretation?: (mark: InterpMark) => void;
  /** The media's scan (default parameters), once there is one. */
  scan?: ScanResult | null;
  /** A scan of this media that is queued or running. */
  scanTask?: AnalysisTask | null;
  scanShown?: boolean;
  onScan?: () => void;
  onToggleScan?: () => void;
  /** The media's audio analysis (default parameters), once there is one. */
  audio?: AudioResult | null;
  audioTask?: AnalysisTask | null;
  audioShown?: boolean;
  /** Absent for media without audio. */
  onAudio?: () => void;
  onToggleAudio?: () => void;
}

/** A clickable event of the scan lane, named as in frame addresses (@cut2). */
export interface ScanEvent {
  name: string;
  kind: 'cut' | 'dissolve' | 'fade' | 'flash' | 'peak';
  start: number;
  end: number;
}

/** The scan's events in drawing order (ranges first, so points stay on top). */
export function scanEvents(scan: ScanResult): ScanEvent[] {
  const out: ScanEvent[] = [];
  let dissolves = 0;
  let fades = 0;
  for (const t of scan.transitions) {
    const dissolve = t.kind === 'dissolve';
    out.push({ name: dissolve ? `dissolve${++dissolves}` : `fade${++fades}`, kind: dissolve ? 'dissolve' : 'fade', start: t.start, end: t.end });
  }
  scan.flashes.forEach((f, i) => out.push({ name: `flash${i + 1}`, kind: 'flash', start: f.start, end: f.end }));
  scan.motionPeaks.forEach((p, i) => out.push({ name: `peak${i + 1}`, kind: 'peak', start: p.frame, end: p.frame }));
  scan.cuts.forEach((c, i) => out.push({ name: `cut${i + 1}`, kind: 'cut', start: c.frame, end: c.frame }));
  return out;
}

/** A beat, bar or onset of the audio analysis, named as in frame addresses (@bar3). */
export interface AudioEvent {
  name: string;
  kind: 'bar' | 'beat' | 'onset';
  /** On the media clock. */
  seconds: number;
  frame: number;
}

/** The analysis' events that fall on a frame, in drawing order (onsets, then beats, then bars on top). */
export function audioEvents(audio: AudioResult): AudioEvent[] {
  const out: AudioEvent[] = [];
  audio.onsets.forEach((o, i) => o.frame !== undefined && out.push({ name: `onset${i + 1}`, kind: 'onset', seconds: o.ms / 1000, frame: o.frame }));
  const barBeats = new Set(audio.bars.map((b) => b.beat));
  for (const b of audio.beats) if (b.frame !== undefined && !barBeats.has(b.index)) out.push({ name: `beat${b.index}`, kind: 'beat', seconds: b.ms / 1000, frame: b.frame });
  for (const b of audio.bars) if (b.frame !== undefined) out.push({ name: `bar${b.index}`, kind: 'bar', seconds: b.ms / 1000, frame: b.frame });
  return out;
}

/** A point clicks and selection ends snap to. Lower rank wins a tie. */
interface SnapTarget {
  name: string;
  frame: number;
  rank: number;
}

export interface InterpMark {
  /** Index into the interpretation's elements. */
  index: number;
  start: number;
  end: number;
}

interface View {
  /** Pixels per second. */
  scale: number;
  /** Time at the left edge, in seconds. */
  scroll: number;
}

function endSeconds(tl: FrameTimeline): number {
  return Number(tl.end.n) / Number(tl.end.d);
}

/** End of frame i's display interval. */
function frameEndSeconds(tl: FrameTimeline, i: number): number {
  return i + 1 < tl.count ? frameSeconds(tl, i + 1) : endSeconds(tl);
}

function cssVar(el: Element, name: string, fallback: string): string {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

export function TimelineView({
  mediaId,
  timelineFile,
  peaks,
  frame,
  playing,
  selection,
  onFrame,
  onSelection,
  annotations = [],
  selectedAnnotation = null,
  onSelectAnnotation,
  interpretation = [],
  focusedInterp = null,
  theme,
  onSelectInterpretation,
  scan = null,
  scanTask = null,
  scanShown = true,
  onScan,
  onToggleScan,
  audio = null,
  audioTask = null,
  audioShown = true,
  onAudio,
  onToggleAudio,
}: TimelineProps) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const tl = useMemo(() => createTimeline(timelineFile.timeline), [timelineFile]);
  const duration = endSeconds(tl);
  const avgFrame = duration / tl.count;
  const originSeconds = (timelineFile.origin.pts * timelineFile.origin.timebase[0]) / timelineFile.origin.timebase[1];

  const bodyRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(0);
  const [view, setView] = useState<View>({ scale: 100, scroll: 0 });
  const drag = useRef<{ anchor: number; anchorSnapped: boolean; x: number; moved: boolean; shift: boolean } | null>(null);
  const showScan = scan !== null && scanShown;
  const events = useMemo(() => (scan ? scanEvents(scan) : []), [scan]);
  const [hover, setHover] = useState<{ event: ScanEvent; x: number } | null>(null);
  const showAudio = audio !== null && audioShown;
  const sounds = useMemo(() => (audio ? audioEvents(audio) : []), [audio]);
  const [audioHover, setAudioHover] = useState<{ event: AudioEvent; x: number } | null>(null);
  const [snap, setSnap] = useState<SnapTarget | null>(null);
  const interpTop = RULER + LANE;
  const scanTop = interpTop + (interpretation.length > 0 ? INTERP_LANE : 0);
  const waveTop = scanTop + (showScan ? SCAN_LANE : 0) + 4;
  const snapTargets = useMemo(() => {
    const out: SnapTarget[] = [];
    if (scan && showScan) scan.cuts.forEach((c, i) => out.push({ name: `cut${i + 1}`, frame: c.frame, rank: 0 }));
    if (showAudio) for (const ev of sounds) out.push({ name: ev.name, frame: ev.frame, rank: ev.kind === 'bar' ? 1 : ev.kind === 'beat' ? 2 : 3 });
    return out;
  }, [scan, showScan, showAudio, sounds]);

  const minScale = width > 0 ? width / duration : 1;
  const maxScale = Math.max(minScale, 160 / avgFrame); // 160 px per frame at most
  const clampView = useCallback(
    (v: View): View => {
      const scale = Math.min(Math.max(v.scale, minScale), maxScale);
      const visible = width / scale;
      return { scale, scroll: Math.min(Math.max(v.scroll, 0), Math.max(0, duration - visible)) };
    },
    [minScale, maxScale, width, duration],
  );

  // Track size.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setWidth(el.clientWidth);
      setHeight(el.clientHeight);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Fit the whole media when it changes or the panel is first sized.
  const fitted = useRef<string>('');
  useEffect(() => {
    const key = `${mediaId}:${timelineFile.fingerprint}`;
    if (width > 0 && fitted.current !== key) {
      fitted.current = key;
      setView({ scale: width / duration, scroll: 0 });
    }
  }, [mediaId, timelineFile.fingerprint, width, duration]);

  // Keep the playhead in view.
  useEffect(() => {
    if (width <= 0 || drag.current) return;
    const tf = frameSeconds(tl, frame);
    const visible = width / view.scale;
    if (tf < view.scroll || tf > view.scroll + visible * 0.98) {
      setView((v) => clampView({ ...v, scroll: playing ? tf : tf - visible * 0.3 }));
    }
  }, [frame, playing, tl, width, view.scale, view.scroll, clampView]);

  const timeAtX = useCallback((x: number) => view.scroll + x / view.scale, [view]);
  const frameAtX = useCallback((x: number) => frameShownAt(tl, timeAtX(x)), [tl, timeAtX]);

  // Draw.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || width <= 0 || height <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const colors = {
      bg: cssVar(canvas, '--colorNeutralBackground1', '#292929'),
      ruler: cssVar(canvas, '--colorNeutralBackground2', '#1f1f1f'),
      stroke: cssVar(canvas, '--colorNeutralStroke2', '#3d3d3d'),
      text: cssVar(canvas, '--colorNeutralForeground3', '#adadad'),
      wave: cssVar(canvas, '--colorBrandForeground2', '#479ef5'),
      sel: cssVar(canvas, '--colorBrandBackground', '#115ea3'),
      head: ACCENT,
      font: cssVar(canvas, '--fontFamilyMonospace', 'monospace'),
    };
    const x = (s: number) => (s - view.scroll) * view.scale;

    ctx.fillStyle = colors.bg;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = colors.ruler;
    ctx.fillRect(0, 0, width, RULER);
    ctx.fillStyle = colors.stroke;
    ctx.fillRect(0, RULER - 1, width, 1);

    // Past the end of the media.
    const endX = x(duration);
    if (endX < width) {
      ctx.fillStyle = colors.ruler;
      ctx.fillRect(Math.max(endX, 0), RULER, width - Math.max(endX, 0), height - RULER);
    }

    // Selection.
    if (selection && selection.mediaId === mediaId) {
      const x0 = x(frameSeconds(tl, selection.start));
      const x1 = x(frameEndSeconds(tl, selection.end));
      ctx.globalAlpha = 0.28;
      ctx.fillStyle = colors.sel;
      ctx.fillRect(x0, 0, Math.max(1, x1 - x0), height);
      ctx.globalAlpha = 1;
      ctx.fillStyle = colors.wave;
      ctx.fillRect(x0, 0, 1, height);
      ctx.fillRect(x1 - 1, 0, 1, height);
    }

    // Annotation lane: ranges as bars, single frames as diamonds, coloured by mark.
    ctx.fillStyle = colors.ruler;
    ctx.globalAlpha = 0.5;
    ctx.fillRect(0, RULER, width, LANE);
    ctx.globalAlpha = 1;
    for (const item of annotations) {
      if (item.start < 0) continue;
      const ax0 = x(frameSeconds(tl, item.start));
      const ax1 = x(frameEndSeconds(tl, item.end));
      if (ax1 < -8 || ax0 > width + 8) continue;
      const selected = item.a.id === selectedAnnotation;
      ctx.fillStyle = markColor(item.a);
      if (item.end > item.start) {
        ctx.fillRect(ax0, RULER + 3, Math.max(3, ax1 - ax0), LANE - 6);
        if (selected) {
          ctx.strokeStyle = colors.text;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(ax0 - 1, RULER + 2, Math.max(3, ax1 - ax0) + 2, LANE - 4);
        }
      } else {
        const cx = (ax0 + ax1) / 2;
        const r = selected ? 6 : 5;
        ctx.beginPath();
        ctx.moveTo(cx, RULER + LANE / 2 - r);
        ctx.lineTo(cx + r, RULER + LANE / 2);
        ctx.lineTo(cx, RULER + LANE / 2 + r);
        ctx.lineTo(cx - r, RULER + LANE / 2);
        ctx.closePath();
        ctx.fill();
        if (selected) {
          ctx.strokeStyle = colors.text;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }
    }

    // Interpretation lane: spans as outlined bars, single frames as a dashed line over the whole height.
    if (interpretation.length > 0) {
      ctx.fillStyle = colors.ruler;
      ctx.globalAlpha = 0.35;
      ctx.fillRect(0, interpTop, width, INTERP_LANE);
      ctx.globalAlpha = 1;
      for (const m of interpretation) {
        const mx0 = x(frameSeconds(tl, m.start));
        const mx1 = x(frameEndSeconds(tl, m.end));
        if (mx1 < -8 || mx0 > width + 8) continue;
        const focused = m.index === focusedInterp;
        ctx.strokeStyle = INTERP_COLOR;
        ctx.fillStyle = INTERP_COLOR;
        ctx.lineWidth = focused ? 2 : 1;
        if (m.end > m.start) {
          ctx.globalAlpha = focused ? 0.45 : 0.25;
          ctx.fillRect(mx0, interpTop + 3, Math.max(3, mx1 - mx0), INTERP_LANE - 6);
          ctx.globalAlpha = 1;
          ctx.strokeRect(mx0 + 0.5, interpTop + 3.5, Math.max(3, mx1 - mx0) - 1, INTERP_LANE - 7);
        } else {
          const cx = Math.round((mx0 + mx1) / 2) + 0.5;
          ctx.globalAlpha = focused ? 0.9 : 0.6;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(cx, RULER);
          ctx.lineTo(cx, height);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
          ctx.beginPath();
          ctx.moveTo(cx, interpTop + 2);
          ctx.lineTo(cx + (focused ? 8 : 7), interpTop + 5.5);
          ctx.lineTo(cx, interpTop + 9);
          ctx.closePath();
          ctx.fill();
        }
      }
    }

    // Scan lane: shots as alternating shades with the motion curve over them, transitions as
    // ranges, flashes, motion peaks, and cuts as lines (faint ones continue over the waveform).
    if (scan && showScan) {
      const top = scanTop;
      const visibleEnd = Math.min(width, Math.max(endX, 0));
      ctx.fillStyle = colors.ruler;
      ctx.globalAlpha = 0.35;
      ctx.fillRect(0, top, width, SCAN_LANE);
      ctx.fillStyle = colors.text;
      for (const shot of scan.shots) {
        if (shot.index % 2 === 0) continue;
        const sx0 = x(frameSeconds(tl, shot.start));
        const sx1 = x(frameEndSeconds(tl, shot.end));
        if (sx1 < 0 || sx0 > width) continue;
        ctx.globalAlpha = 0.07;
        ctx.fillRect(sx0, top, sx1 - sx0, SCAN_LANE);
      }
      const values = scan.motion.values;
      const top95 = Math.max(scan.motion.p95 * 1.25, 1e-3);
      ctx.globalAlpha = 0.45;
      ctx.fillStyle = colors.wave;
      for (let px = 0; px < visibleEnd; px++) {
        const f0 = frameShownAt(tl, timeAtX(px));
        const f1 = Math.max(f0, frameShownAt(tl, timeAtX(px + 1)));
        let v = 0;
        for (let i = f0; i <= f1 && i < values.length; i++) v = Math.max(v, values[i] ?? 0);
        const h = Math.min(1, v / top95) * (SCAN_LANE - 3);
        if (h >= 0.5) ctx.fillRect(px, top + SCAN_LANE - 1 - h, 1, h);
      }
      ctx.globalAlpha = 1;
      for (const ev of events) {
        const ex0 = x(frameSeconds(tl, ev.start));
        const ex1 = x(frameEndSeconds(tl, ev.end));
        if (ex1 < -8 || ex0 > width + 8) continue;
        const hovered = hover?.event.name === ev.name;
        if (ev.kind === 'dissolve' || ev.kind === 'fade') {
          const w = Math.max(3, ex1 - ex0);
          if (ev.kind === 'dissolve') {
            const g = ctx.createLinearGradient(ex0, 0, ex0 + w, 0);
            g.addColorStop(0, 'rgba(63, 182, 168, 0.1)');
            g.addColorStop(1, 'rgba(63, 182, 168, 0.75)');
            ctx.fillStyle = g;
          } else {
            ctx.fillStyle = SCAN_COLORS.fade;
            ctx.globalAlpha = 0.75;
          }
          ctx.fillRect(ex0, top + 2, w, SCAN_LANE - 4);
          ctx.globalAlpha = 1;
          ctx.strokeStyle = ev.kind === 'dissolve' ? SCAN_COLORS.dissolve : colors.text;
          ctx.lineWidth = hovered ? 2 : 1;
          ctx.strokeRect(ex0 + 0.5, top + 2.5, w - 1, SCAN_LANE - 5);
        } else if (ev.kind === 'flash') {
          const w = Math.max(4, ex1 - ex0);
          ctx.fillStyle = SCAN_COLORS.flash;
          ctx.fillRect(ex0, top + 2, w, 6);
          ctx.strokeStyle = colors.text;
          ctx.lineWidth = hovered ? 2 : 1;
          ctx.strokeRect(ex0 + 0.5, top + 2.5, w - 1, 5);
        } else if (ev.kind === 'peak') {
          const cx = Math.round((ex0 + ex1) / 2) + 0.5;
          const r = hovered ? 5 : 4;
          ctx.fillStyle = SCAN_COLORS.peak;
          ctx.beginPath();
          ctx.moveTo(cx - r, top + 1);
          ctx.lineTo(cx + r, top + 1);
          ctx.lineTo(cx, top + 1 + r * 1.4);
          ctx.closePath();
          ctx.fill();
        } else {
          const cx = Math.round(ex0);
          ctx.fillStyle = colors.text;
          ctx.globalAlpha = 0.3;
          ctx.fillRect(cx, top + SCAN_LANE, 1, height - top - SCAN_LANE);
          ctx.globalAlpha = 1;
          ctx.fillRect(cx - (hovered ? 1 : 0), top, hovered ? 3 : 2, SCAN_LANE);
        }
      }
    }

    // Waveform.
    const waveH = height - waveTop - 4;
    const mid = waveTop + waveH / 2;
    ctx.fillStyle = colors.stroke;
    ctx.fillRect(0, Math.round(mid), Math.min(width, Math.max(endX, 0)), 1);
    if (peaks && peaks.header.count > 0) {
      const values = new Int8Array(peaks.data.buffer, peaks.data.byteOffset, peaks.data.byteLength);
      const pps = peaks.header.sampleRate / peaks.header.samplesPerPeak;
      const offset = peaks.header.start[0] / peaks.header.start[1] - originSeconds; // audio start on the video clock
      ctx.fillStyle = colors.wave;
      for (let px = 0; px < Math.min(width, endX); px++) {
        const t0 = timeAtX(px) - offset;
        const t1 = t0 + 1 / view.scale;
        let i0 = Math.floor(t0 * pps);
        let i1 = Math.max(i0 + 1, Math.ceil(t1 * pps));
        i0 = Math.max(i0, 0);
        i1 = Math.min(i1, peaks.header.count);
        if (i0 >= i1) continue;
        let lo = 127;
        let hi = -127;
        for (let i = i0; i < i1; i++) {
          const a = values[i * 2] as number;
          const b = values[i * 2 + 1] as number;
          if (a < lo) lo = a;
          if (b > hi) hi = b;
        }
        const yTop = mid - (hi / 127) * (waveH / 2);
        const yBot = mid - (lo / 127) * (waveH / 2);
        ctx.fillRect(px, yTop, 1, Math.max(1, yBot - yTop));
      }
    }

    // Audio analysis over the waveform: onsets as ticks along the bottom, beats as faint lines, bars
    // as stronger ones numbered at the top. Beats or bars closer than 4 px are left out.
    if (showAudio && audio) {
      const visible = (s: number) => {
        const ex = x(s);
        return ex >= -2 && ex <= width + 2;
      };
      const spacing = (n: number) => (n > 1 ? ((audio.durationMs / 1000) * view.scale) / n : Infinity);
      const beatGap = spacing(audio.beats.length);
      const barGap = spacing(audio.bars.length);
      for (const ev of sounds) {
        if (!visible(ev.seconds)) continue;
        const ex = Math.round(x(ev.seconds));
        const hovered = audioHover?.event.name === ev.name || snap?.name === ev.name;
        if (ev.kind === 'onset') {
          ctx.fillStyle = AUDIO_COLORS.onset;
          ctx.globalAlpha = hovered ? 1 : 0.85;
          ctx.fillRect(ex - (hovered ? 1 : 0), waveTop + waveH - (hovered ? 8 : 5), hovered ? 3 : 1, hovered ? 8 : 5);
        } else if (ev.kind === 'beat') {
          if (beatGap < 4 && !hovered) continue;
          ctx.fillStyle = AUDIO_COLORS.beat;
          ctx.globalAlpha = hovered ? 0.9 : 0.22;
          ctx.fillRect(ex, waveTop, hovered ? 2 : 1, waveH);
        } else {
          if (barGap < 4 && !hovered) continue;
          ctx.fillStyle = AUDIO_COLORS.bar;
          ctx.globalAlpha = hovered ? 1 : 0.5;
          ctx.fillRect(ex, waveTop, hovered ? 2 : 1, waveH);
          if (barGap >= 18) {
            ctx.globalAlpha = 0.85;
            ctx.font = `10px ${colors.font}`;
            ctx.textBaseline = 'top';
            ctx.fillText(ev.name.slice(3), ex + 3, waveTop + 1);
          }
        }
      }
      ctx.globalAlpha = 1;
    }

    // Snap target while dragging: a line in the playhead colour.
    if (snap) {
      ctx.fillStyle = colors.head;
      ctx.globalAlpha = 0.8;
      ctx.fillRect(Math.round(x(frameSeconds(tl, snap.frame))), RULER, 1, height - RULER);
      ctx.globalAlpha = 1;
    }

    // Ruler: frame ticks when zoomed in, then labels at a readable spacing.
    const pxPerFrame = avgFrame * view.scale;
    const firstVisible = frameAtX(0);
    const lastVisible = frameAtX(width);
    ctx.font = `11px ${colors.font}`;
    ctx.textBaseline = 'middle';
    if (pxPerFrame >= 5 && lastVisible - firstVisible < 4000) {
      ctx.fillStyle = colors.stroke;
      for (let i = firstVisible; i <= lastVisible; i++) ctx.fillRect(Math.round(x(frameSeconds(tl, i))), RULER - 5, 1, 4);
    }
    const label = (i: number) => {
      const lx = Math.round(x(frameSeconds(tl, i)));
      ctx.fillStyle = colors.text;
      ctx.fillRect(lx, RULER - 10, 1, 9);
      ctx.fillText(formatFrame(tl, i), lx + 4, RULER / 2 - 1);
    };
    const secondSteps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
    const frameSteps = [1, 2, 5, 10, 15];
    const frameStep = frameSteps.find((k) => k * pxPerFrame >= MIN_LABEL_GAP);
    if (frameStep !== undefined && frameStep * avgFrame < 1) {
      // Label frames whose offset within their second is a multiple of the step.
      for (let i = firstVisible; i <= lastVisible; i++) {
        const addr = formatFrame(tl, i);
        const f = Number(/(\d+)f$/.exec(addr)?.[1] ?? 0);
        if (f % frameStep === 0) label(i);
      }
    } else {
      const step = secondSteps.find((s) => s * view.scale >= MIN_LABEL_GAP) ?? 3600;
      const startSecond = Math.floor(view.scroll / step) * step;
      for (let s = startSecond; s <= view.scroll + width / view.scale && s < duration; s += step) {
        // First frame at or after the whole second s (what the canonical `SSs` address names).
        const shown = frameShownAt(tl, s);
        const i = frameSeconds(tl, shown) >= s - 1e-9 ? shown : shown + 1;
        if (i < tl.count && Math.abs(frameSeconds(tl, i) - s) < avgFrame * 2) label(Math.min(i, tl.count - 1));
      }
    }

    // Playhead: a band over the whole frame when zoomed in, plus a line at its start.
    const hx0 = x(frameSeconds(tl, frame));
    const hx1 = x(frameEndSeconds(tl, frame));
    if (hx1 - hx0 >= 3) {
      ctx.globalAlpha = 0.18;
      ctx.fillStyle = colors.head;
      ctx.fillRect(hx0, 0, hx1 - hx0, height);
      ctx.globalAlpha = 1;
    }
    ctx.fillStyle = colors.head;
    ctx.fillRect(Math.round(hx0), 0, 2, height);
    // A cap on the ruler, so the playhead is easy to find and to grab.
    const cx = Math.round(hx0) + 1;
    ctx.beginPath();
    ctx.moveTo(cx - 5, 0);
    ctx.lineTo(cx + 5, 0);
    ctx.lineTo(cx + 5, 6);
    ctx.lineTo(cx, 11);
    ctx.lineTo(cx - 5, 6);
    ctx.closePath();
    ctx.fill();

    // The beat, bar or onset under the pointer (or the snap target): its marker name and address.
    const soundLabel = snap ? { name: snap.name, frame: snap.frame, x: x(frameSeconds(tl, snap.frame)) } : audioHover && showAudio ? { name: audioHover.event.name, frame: audioHover.event.frame, x: audioHover.x } : null;
    if (soundLabel) {
      ctx.font = `11px ${colors.font}`;
      ctx.textBaseline = 'middle';
      const text = `@${soundLabel.name} · ${formatFrame(tl, soundLabel.frame)}`;
      const tw = ctx.measureText(text).width + 10;
      // Beside the line, not over it: to its right, or to its left near the right edge.
      const lx = soundLabel.x + 6 + tw <= width - 2 ? soundLabel.x + 6 : Math.max(2, soundLabel.x - 6 - tw);
      const ly = Math.min(waveTop + 14, height - 20);
      ctx.fillStyle = colors.ruler;
      ctx.globalAlpha = 0.92;
      ctx.fillRect(lx, ly, tw, 17);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = colors.stroke;
      ctx.lineWidth = 1;
      ctx.strokeRect(lx + 0.5, ly + 0.5, tw - 1, 16);
      ctx.fillStyle = colors.text;
      ctx.fillText(text, lx + 5, ly + 9);
    }

    // The scan event under the pointer: its marker name and address, under the lane.
    if (hover && showScan) {
      const ev = hover.event;
      const text = `@${ev.name} · ${formatFrame(tl, ev.start)}${ev.end > ev.start ? `..${formatFrame(tl, ev.end)}` : ''}`;
      const tw = ctx.measureText(text).width + 10;
      const lx = Math.min(Math.max(hover.x - tw / 2, 2), width - tw - 2);
      const ly = scanTop + SCAN_LANE + 3;
      ctx.fillStyle = colors.ruler;
      ctx.globalAlpha = 0.92;
      ctx.fillRect(lx, ly, tw, 17);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = colors.stroke;
      ctx.lineWidth = 1;
      ctx.strokeRect(lx + 0.5, ly + 0.5, tw - 1, 16);
      ctx.fillStyle = colors.text;
      ctx.fillText(text, lx + 5, ly + 9);
    }
  }, [width, height, view, tl, frame, selection, mediaId, peaks, duration, avgFrame, originSeconds, timeAtX, frameAtX, annotations, selectedAnnotation, interpretation, focusedInterp, theme, scan, showScan, events, hover, scanTop, waveTop, audio, showAudio, sounds, audioHover, snap]);

  /** Scan event under a point of its lane: the nearest within a few pixels, the shortest on a tie. */
  const scanAt = (px: number): ScanEvent | null => {
    const xs = (s: number) => (s - view.scroll) * view.scale;
    let best: ScanEvent | null = null;
    let bestKey = Number.POSITIVE_INFINITY;
    for (const ev of events) {
      const x0 = xs(frameSeconds(tl, ev.start));
      const x1 = Math.max(xs(frameEndSeconds(tl, ev.end)), x0 + 3);
      const distance = px < x0 ? x0 - px : px > x1 ? px - x1 : 0;
      if (distance > 6) continue;
      const key = distance * 10_000 + (x1 - x0);
      if (key < bestKey) {
        best = ev;
        bestKey = key;
      }
    }
    return best;
  };
  const inScanLane = (py: number) => showScan && py >= scanTop && py < scanTop + SCAN_LANE;
  const inWave = (py: number) => py >= waveTop;

  /** Beat, bar or onset under a point of the waveform: the nearest within a few pixels, bars first on a tie. */
  const audioAt = (px: number): AudioEvent | null => {
    if (!showAudio) return null;
    let best: AudioEvent | null = null;
    let bestKey = Number.POSITIVE_INFINITY;
    for (const ev of sounds) {
      const d = Math.abs((ev.seconds - view.scroll) * view.scale - px);
      if (d > SNAP_PX) continue;
      const key = d * 10 + (ev.kind === 'bar' ? 0 : ev.kind === 'beat' ? 1 : 2);
      if (key < bestKey) {
        best = ev;
        bestKey = key;
      }
    }
    return best;
  };

  /** The cut, bar, beat or onset whose frame starts within SNAP_PX of a point; none with Alt held. */
  const snapAt = (px: number, off: boolean): SnapTarget | null => {
    if (off) return null;
    let best: SnapTarget | null = null;
    let bestKey = Number.POSITIVE_INFINITY;
    for (const target of snapTargets) {
      const d = Math.abs((frameSeconds(tl, target.frame) - view.scroll) * view.scale - px);
      if (d > SNAP_PX) continue;
      const key = d * 10 + target.rank;
      if (key < bestKey) {
        best = target;
        bestKey = key;
      }
    }
    return best;
  };
  /** A frame under the pointer, snapped. */
  const pick = (px: number, off: boolean) => {
    const target = snapAt(px, off);
    return { frame: target ? target.frame : frameAtX(px), target };
  };
  /** The selection from an anchor to a pointer frame. A snapped end is a boundary: the selection stops
   * on the frame before it (a cut, bar or beat starts the next part), a snapped start begins on it. */
  const rangeOf = (a: number, aSnapped: boolean, f: number, fSnapped: boolean) =>
    f >= a ? { start: a, end: fSnapped && f > a ? f - 1 : f } : { start: f, end: aSnapped ? a - 1 : a };

  /** Interpretation element under a point of its lane: the shortest one that covers it. */
  const interpAt = (px: number): InterpMark | null => {
    const xs = (s: number) => (s - view.scroll) * view.scale;
    let best: InterpMark | null = null;
    let bestWidth = Number.POSITIVE_INFINITY;
    for (const m of interpretation) {
      const x0 = xs(frameSeconds(tl, m.start));
      const x1 = xs(frameEndSeconds(tl, m.end));
      if (px < x0 - 6 || px > Math.max(x1, x0 + 3) + 6) continue;
      if (x1 - x0 < bestWidth) {
        best = m;
        bestWidth = x1 - x0;
      }
    }
    return best;
  };

  /** Annotation under a point of the lane: the shortest one that covers it. */
  const annotationAt = (px: number): ResolvedAnnotation | null => {
    const xs = (s: number) => (s - view.scroll) * view.scale;
    let best: ResolvedAnnotation | null = null;
    let bestWidth = Number.POSITIVE_INFINITY;
    for (const item of annotations) {
      if (item.start < 0) continue;
      const x0 = xs(frameSeconds(tl, item.start));
      const x1 = xs(frameEndSeconds(tl, item.end));
      if (px < x0 - 6 || px > Math.max(x1, x0 + 3) + 6) continue;
      if (x1 - x0 < bestWidth) {
        best = item;
        bestWidth = x1 - x0;
      }
    }
    return best;
  };

  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    if (py >= RULER && py < RULER + LANE && onSelectAnnotation) {
      const hit = annotationAt(px);
      if (hit) {
        onSelectAnnotation(hit);
        return;
      }
    }
    if (interpretation.length > 0 && py >= RULER + LANE && py < RULER + LANE + INTERP_LANE && onSelectInterpretation) {
      const hit = interpAt(px);
      if (hit) {
        onSelectInterpretation(hit);
        return;
      }
    }
    if (inScanLane(py)) {
      const hit = scanAt(px);
      if (hit) {
        onFrame(hit.start);
        return;
      }
    }
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const at = pick(px, e.altKey);
    drag.current = { anchor: at.frame, anchorSnapped: at.target !== null, x: px, moved: false, shift: e.shiftKey };
    setSnap(at.target);
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const px = e.clientX - rect.left;
    if (!d) {
      const py = e.clientY - rect.top;
      const hit = inScanLane(py) ? scanAt(px) : null;
      if (hit?.name !== hover?.event.name || (hit && Math.abs(px - (hover?.x ?? px)) > 40)) setHover(hit ? { event: hit, x: px } : null);
      const sound = !hit && inWave(py) ? audioAt(px) : null;
      if (sound?.name !== audioHover?.event.name) setAudioHover(sound ? { event: sound, x: px } : null);
      (e.currentTarget as HTMLElement).style.cursor = hit || sound ? 'pointer' : '';
      return;
    }
    if (!d.moved && Math.abs(px - d.x) < 4) return;
    d.moved = true;
    const at = pick(px, e.altKey);
    setSnap(at.target);
    onSelection({ mediaId, ...rangeOf(d.anchor, d.anchorSnapped, at.frame, at.target !== null) });
  };
  const onPointerUp = (e: ReactPointerEvent) => {
    const d = drag.current;
    drag.current = null;
    setSnap(null);
    if (!d || d.moved) return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const f = pick(e.clientX - rect.left, e.altKey).frame;
    if (d.shift && selection && selection.mediaId === mediaId) {
      onSelection({ mediaId, start: Math.min(selection.start, f), end: Math.max(selection.end, f) });
    } else {
      onFrame(f);
    }
  };

  // Wheel: scroll; Ctrl+wheel: zoom around the pointer. Needs a non-passive listener.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      setView((v) => {
        if (e.ctrlKey || e.metaKey) {
          const factor = Math.exp(-e.deltaY * 0.0015);
          const anchor = v.scroll + px / v.scale;
          const scale = v.scale * factor;
          return clampView({ scale, scroll: anchor - px / scale });
        }
        const delta = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) / v.scale;
        return clampView({ ...v, scroll: v.scroll + delta });
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [clampView]);

  const zoom = (factor: number) =>
    setView((v) => {
      const center = frameSeconds(tl, frame);
      const scale = v.scale * factor;
      return clampView({ scale, scroll: center - width / scale / 2 });
    });

  const sel = selection && selection.mediaId === mediaId ? selection : null;
  const selFrames = sel ? sel.end - sel.start + 1 : 0;
  const selSeconds = sel ? frameEndSeconds(tl, sel.end) - frameSeconds(tl, sel.start) : 0;

  return (
    <section className={shell.pane}>
      <div className={shell.paneHeader}>
        <Tooltip content={t('timeline.fit')} relationship="label">
          <Button size="small" appearance="subtle" icon={<ArrowMaximize20Regular />} onClick={() => setView({ scale: minScale, scroll: 0 })} />
        </Tooltip>
        <Tooltip content={t('timeline.zoomOut')} relationship="label">
          <Button size="small" appearance="subtle" icon={<ZoomOut20Regular />} onClick={() => zoom(1 / 2)} />
        </Tooltip>
        <Tooltip content={t('timeline.zoomIn')} relationship="label">
          <Button size="small" appearance="subtle" icon={<ZoomIn20Regular />} onClick={() => zoom(2)} />
        </Tooltip>
        {onScan && <ScanControl scan={scan} task={scanTask} shown={scanShown} onScan={onScan} onToggle={onToggleScan} />}
        {onAudio && <AudioControl audio={audio} task={audioTask} shown={audioShown} onAudio={onAudio} onToggle={onToggleAudio} />}
        <span className={styles.spacer} />
        {sel ? (
          <>
            <span className={mergeClasses(styles.sel, shell.headerGroup)} data-testid="selection-label">
              {mediaId}@{formatFrame(tl, sel.start)}..{formatFrame(tl, sel.end)}
            </span>
            <Caption1 className={shell.shrink}>{t('timeline.selectionInfo', { frames: String(selFrames), seconds: selSeconds.toFixed(3) })}</Caption1>
            <Tooltip content={t('timeline.clearSelection')} relationship="label">
              <Button size="small" appearance="subtle" icon={<Dismiss16Regular />} onClick={() => onSelection(null)} />
            </Tooltip>
          </>
        ) : (
          <Caption1 className={shell.shrink} title={t('timeline.hint')}>
            {t('timeline.hint')}
          </Caption1>
        )}
      </div>
      <div
        ref={bodyRef}
        className={styles.body}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={() => {
          setHover(null);
          setAudioHover(null);
        }}
        data-testid="timeline"
        data-scale={view.scale}
        data-scroll={view.scroll}
        data-selection={sel ? `${sel.start}-${sel.end}` : ''}
        data-annotations={annotations.length}
        data-interp-marks={interpretation.map((m) => `${m.index}:${m.start}-${m.end}`).join(',')}
        data-scan-shown={showScan ? 'true' : 'false'}
        data-scan-top={showScan ? scanTop : ''}
        data-scan-cuts={scan ? scan.cuts.map((c) => c.frame).join(',') : ''}
        data-scan-hover={hover && showScan ? hover.event.name : ''}
        data-audio-shown={showAudio ? 'true' : 'false'}
        data-wave-top={waveTop}
        data-audio-beats={audio ? audio.beats.flatMap((b) => (b.frame === undefined ? [] : [b.frame])).join(',') : ''}
        data-audio-bars={audio ? audio.bars.flatMap((b) => (b.frame === undefined ? [] : [b.frame])).join(',') : ''}
        data-audio-hover={audioHover && showAudio ? audioHover.event.name : ''}
        data-snap={snap ? snap.name : ''}
      >
        <canvas ref={canvasRef} className={styles.canvas} />
      </div>
    </section>
  );
}

/** Start a scan, follow it, then show or hide its lane. */
function ScanControl({ scan, task, shown, onScan, onToggle }: { scan: ScanResult | null; task: AnalysisTask | null; shown: boolean; onScan: () => void; onToggle?: () => void }) {
  const styles = useStyles();
  const { t } = useI18n();
  if (task) {
    const pct = task.state === 'running' && task.progress.fraction !== null ? Math.round(task.progress.fraction * 100) : null;
    return (
      <Button size="small" appearance="subtle" disabled className={styles.scanButton} icon={<Spinner size="extra-tiny" />} data-testid="scan-button" data-state="running">
        {pct === null ? t('timeline.scanWaiting') : t('timeline.scanning', { pct: String(pct) })}
      </Button>
    );
  }
  if (!scan) {
    return (
      <Tooltip content={t('timeline.scanHint')} relationship="description">
        <Button size="small" appearance="subtle" className={styles.scanButton} icon={<FilmstripSplit20Regular />} onClick={onScan} data-testid="scan-button" data-state="none">
          {t('timeline.scan')}
        </Button>
      </Tooltip>
    );
  }
  const dissolves = scan.transitions.filter((x) => x.kind === 'dissolve').length;
  const details = t('timeline.scanDetails', {
    cuts: String(scan.cuts.length),
    dissolves: String(dissolves),
    fades: String(scan.transitions.length - dissolves),
    flashes: String(scan.flashes.length),
    peaks: String(scan.motionPeaks.length),
  });
  return (
    <Tooltip content={`${details} · ${t(shown ? 'timeline.scanHide' : 'timeline.scanShow')}`} relationship="description">
      <ToggleButton size="small" appearance="subtle" checked={shown} className={styles.scanButton} icon={<FilmstripSplit20Regular />} onClick={onToggle} data-testid="scan-button" data-state="done">
        {t('timeline.scanShots', { n: String(scan.shots.length) })}
      </ToggleButton>
    </Tooltip>
  );
}

/** Start the audio analysis, follow it, then show or hide its beats and onsets. */
function AudioControl({ audio, task, shown, onAudio, onToggle }: { audio: AudioResult | null; task: AnalysisTask | null; shown: boolean; onAudio: () => void; onToggle?: () => void }) {
  const styles = useStyles();
  const { t } = useI18n();
  if (task) {
    const pct = task.state === 'running' && task.progress.fraction !== null ? Math.round(task.progress.fraction * 100) : null;
    return (
      <Button size="small" appearance="subtle" disabled className={styles.scanButton} icon={<Spinner size="extra-tiny" />} data-testid="audio-button" data-state="running">
        {pct === null ? t('timeline.audioWaiting') : t('timeline.audioRunning', { pct: String(pct) })}
      </Button>
    );
  }
  if (!audio) {
    return (
      <Tooltip content={t('timeline.audioHint')} relationship="description">
        <Button size="small" appearance="subtle" className={styles.scanButton} icon={<MusicNote220Regular />} onClick={onAudio} data-testid="audio-button" data-state="none">
          {t('timeline.audio')}
        </Button>
      </Tooltip>
    );
  }
  const loud = 'integrated' in audio.loudness && audio.loudness.integrated !== null ? audio.loudness : null;
  const details = t('timeline.audioDetails', {
    beats: String(audio.beats.length),
    bars: String(audio.bars.length),
    meter: audio.downbeats.beatsPerBar ? t('timeline.audioMeter', { n: String(audio.downbeats.beatsPerBar) }) : '',
    onsets: String(audio.onsets.length),
    loudness: loud ? t('timeline.audioLoudness', { lufs: String(loud.integrated), peak: String(loud.truePeakDb ?? '–') }) : t('timeline.audioNoLoudness'),
  });
  const reason = audio.tempo.bpm === null && audio.tempo.reason ? ` · ${t('timeline.audioReasonBeat', { reason: audio.tempo.reason })}` : '';
  const bpm = audio.tempo.bpm;
  return (
    <Tooltip content={`${details}${reason} · ${t(shown ? 'timeline.audioHide' : 'timeline.audioShow')}`} relationship="description">
      <ToggleButton size="small" appearance="subtle" checked={shown} className={styles.scanButton} icon={<MusicNote220Regular />} onClick={onToggle} data-testid="audio-button" data-state="done" data-bpm={bpm ?? ''}>
        {bpm === null ? t('timeline.audioNoBeat') : t('timeline.audioBpm', { bpm: String(Math.round(bpm * 10) / 10) })}
      </ToggleButton>
    </Tooltip>
  );
}
