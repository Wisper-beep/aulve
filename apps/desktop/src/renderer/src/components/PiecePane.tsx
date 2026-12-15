/**
 * A piece open in a tab (docs/01-DESIGN.md section 9.2): its page drawn frame by frame in a
 * sandboxed iframe, scaled to fit, with transport controls and a timeline. The iframe gets the
 * same messages the render window sends, so what is shown here is what a render will contain.
 */
import { Body1, Button, Spinner, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ArrowClockwise16Regular, ChevronDoubleLeft20Regular, ChevronDoubleRight20Regular, Next20Regular, Pause20Regular, Play20Regular, Previous20Regular } from '@fluentui/react-icons';
import { type AulveErrorInfo, type ParamValue, createTimeline, formatFrame, frameSeconds, parseFps, pieceTimelineFile } from '@aulve/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { MediaItem, PieceView, Selection } from '../../../shared/api';
import { MARKER_ROWS, templateUrl } from '../../../shared/template-bridge';
import { useI18n } from '../i18n';
import { type PageError, PieceBridge } from '../piece-bridge';
import { useShellStyles } from '../styles';
import { RenderMenu } from './RenderMenu';
import { TimelineView } from './Timeline';

const useStyles = makeStyles({
  pane: { position: 'relative', display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, flexGrow: 1 },
  top: { flexGrow: 1, minHeight: '120px', display: 'flex', flexDirection: 'column' },
  bottom: { flexShrink: 0, display: 'flex', flexDirection: 'column', minHeight: '120px', borderTop: `1px solid ${tokens.colorNeutralStroke2}` },
  stage: {
    position: 'relative',
    flexGrow: 1,
    minHeight: 0,
    overflow: 'hidden',
    backgroundColor: tokens.colorNeutralBackground3,
    backgroundImage: `linear-gradient(45deg, ${tokens.colorNeutralBackground4} 25%, transparent 25%, transparent 75%, ${tokens.colorNeutralBackground4} 75%), linear-gradient(45deg, ${tokens.colorNeutralBackground4} 25%, transparent 25%, transparent 75%, ${tokens.colorNeutralBackground4} 75%)`,
    backgroundSize: '16px 16px',
    backgroundPosition: '0 0, 8px 8px',
  },
  frame: { position: 'absolute', left: 0, top: 0, border: 0, transformOrigin: '0 0', pointerEvents: 'none', boxShadow: tokens.shadow8, backgroundColor: '#000' },
  waiting: { opacity: 0 },
  center: { position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: tokens.colorNeutralForeground3 },
  error: {
    position: 'absolute',
    left: tokens.spacingHorizontalM,
    right: tokens.spacingHorizontalM,
    bottom: tokens.spacingVerticalM,
    display: 'flex',
    alignItems: 'flex-start',
    gap: tokens.spacingHorizontalS,
    padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorStatusDangerBackground1,
    border: `1px solid ${tokens.colorStatusDangerBorder1}`,
    color: tokens.colorStatusDangerForeground1,
    maxHeight: '40%',
    overflow: 'auto',
  },
  errorText: { flexGrow: 1, minWidth: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200 },
  transport: { display: 'flex', alignItems: 'center', flexShrink: 0 },
  label: { fontFamily: tokens.fontFamilyMonospace, color: tokens.colorNeutralForeground1, whiteSpace: 'nowrap', flexShrink: 1, minWidth: '3em', overflow: 'hidden', textOverflow: 'ellipsis', marginLeft: tokens.spacingHorizontalS, fontWeight: tokens.fontWeightSemibold },
  dim: { fontFamily: tokens.fontFamilyMonospace, color: tokens.colorNeutralForeground3, whiteSpace: 'nowrap', minWidth: 0, flexShrink: 50, overflow: 'hidden', textOverflow: 'ellipsis', marginLeft: tokens.spacingHorizontalS, fontSize: tokens.fontSizeBase200 },
});

const ERROR_TEXT = { load: 'piece.error.load', setup: 'piece.error.setup', render: 'piece.error.render' } as const;

export interface PiecePaneProps {
  piece: PieceView;
  /** The values to show: the piece's, with edits not yet written over them. */
  values: Record<string, ParamValue>;
  /** Changes when a file of the piece other than params.json changed: the page is loaded again. */
  fileVersion: number;
  /** Whether the tab is in front (keys go to it). */
  active: boolean;
  initialFrame: number;
  timelineHeight: string;
  theme?: string;
  onFrame?: (frame: number) => void;
  /** The project folder (renders and their tasks). */
  projectDir: string;
  /** Write pending parameter edits (before a render). */
  flush: () => Promise<void>;
  onError: (error: AulveErrorInfo) => void;
  /** The project's media (whether a render is in it already). */
  media: MediaItem[];
  /** Add a finished render (absolute path) to the media. */
  onAddMedia: (file: string) => Promise<void>;
  /** Delete a finished render (asks first). */
  onDeleteRender?: (file: string) => Promise<unknown>;
}

export function PiecePane({ piece, values, fileVersion, active, initialFrame, timelineHeight, theme, onFrame, projectDir, flush, onError, media, onAddMedia, onDeleteRender }: PiecePaneProps) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const format = piece.format!;
  const fps = useMemo(() => parseFps(format.fps), [format.fps]);
  const timelineFile = useMemo(() => pieceTimelineFile(piece.id, format), [piece.id, format]);
  const tl = useMemo(() => createTimeline(timelineFile.timeline), [timelineFile]);
  const count = format.durationInFrames;

  const [frame, setFrame] = useState(Math.min(initialFrame, count - 1));
  const [playing, setPlaying] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [ready, setReady] = useState(false);
  const [shown, setShown] = useState<number | null>(null);
  const [drawMs, setDrawMs] = useState<number | null>(null);
  const [error, setError] = useState<PageError | null>(null);
  const [reloads, setReloads] = useState(0);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<{ w: number; h: number } | null>(null);

  const live = useRef({ frame, values, format, playing, count });
  live.current = { frame, values, format, playing, count };
  const play = useRef<{ t0: number; f0: number; last: number; timer?: number } | null>(null);

  const bridge = useMemo(
    () =>
      new PieceBridge({
        onReady: () => {
          const c = live.current;
          setReady(true);
          setError(null);
          bridgeRef.current?.send({ type: 'init', format: { width: c.format.width, height: c.format.height, fps, durationInFrames: c.format.durationInFrames }, params: c.values, frame: c.frame });
        },
        onDone: (f, ms) => {
          setShown(f);
          setDrawMs(ms);
          tickRef.current();
        },
        onError: (e) => {
          setError(e);
          play.current = null;
          setPlaying(false);
        },
      }),
    [fps], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  useEffect(() => () => bridge.dispose(), [bridge]);

  // Playback: ask for the frame the clock is at when the previous one is drawn (slow pages skip frames).
  const tick = () => {
    const p = play.current;
    if (!p) return;
    window.clearTimeout(p.timer);
    const now = performance.now();
    const target = p.f0 + Math.floor(((now - p.t0) / 1000) * (fps[0] / fps[1]));
    if (target >= live.current.count) {
      play.current = null;
      setPlaying(false);
      setFrame(live.current.count - 1);
      return;
    }
    if (target <= p.last) {
      const due = p.t0 + ((p.last + 1 - p.f0) * 1000 * fps[1]) / fps[0];
      p.timer = window.setTimeout(tick, Math.max(0, due - now));
      return;
    }
    p.last = target;
    setFrame(target);
  };
  const tickRef = useRef(tick);
  tickRef.current = tick;

  useEffect(() => {
    if (!playing) {
      if (play.current) window.clearTimeout(play.current.timer);
      play.current = null;
      return;
    }
    const f0 = live.current.frame >= live.current.count - 1 ? 0 : live.current.frame;
    play.current = { t0: performance.now(), f0, last: f0 };
    setFrame(f0);
    if (!bridge.busy) tickRef.current();
  }, [playing, bridge]);

  // The page: loaded again when the piece, its files or its format change.
  const src = templateUrl(piece.id, piece.entry ?? 'index.html', `v=${fileVersion}.${reloads}`);
  const formatKey = `${format.width}x${format.height}@${format.fps}/${format.durationInFrames}`;
  useEffect(() => {
    bridge.attach(iframeRef.current);
    bridge.reset();
    setReady(false);
    setShown(null);
    setError(null);
  }, [bridge, src, formatKey]);

  // Frames and values go to the page once it is ready.
  useEffect(() => {
    if (ready) bridge.send({ type: 'seek', frame });
  }, [ready, frame, bridge]);
  const valuesKey = JSON.stringify(values);
  const sentValues = useRef(valuesKey);
  useEffect(() => {
    if (!ready) {
      sentValues.current = valuesKey;
      return;
    }
    if (sentValues.current === valuesKey) return;
    sentValues.current = valuesKey;
    setError(null);
    bridge.send({ type: 'update', params: values });
  }, [ready, valuesKey, bridge]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    onFrame?.(frame);
  }, [frame]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (frame > count - 1) setFrame(count - 1);
  }, [count, frame]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const step = (n: number) => {
    setPlaying(false);
    setFrame((f) => Math.min(count - 1, Math.max(0, f + n)));
  };
  const stepRef = useRef(step);
  stepRef.current = step;

  // Keys while the tab is in front: Space plays, arrows step (Shift: 10), Home/End.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.getAttribute('role') === 'slider')) return;
      if (e.key === ' ') {
        if (target instanceof HTMLButtonElement) return;
        e.preventDefault();
        setPlaying((p) => !p);
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        stepRef.current((e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 10 : 1));
      } else if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        setPlaying(false);
        setFrame(e.key === 'Home' ? 0 : live.current.count - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);

  /** The frame on screen: the one asked for, within the piece (its length may just have changed). */
  const at = Math.min(frame, count - 1);
  const scale = stage ? Math.min((stage.w - 16) / format.width, (stage.h - 16) / format.height) : 0;
  const left = stage ? (stage.w - format.width * scale) / 2 : 0;
  const top = stage ? (stage.h - format.height * scale) / 2 : 0;
  const fpsText = fps[1] === 1 ? String(fps[0]) : (fps[0] / fps[1]).toFixed(3);

  return (
    <div className={styles.pane} data-testid="piece-pane" data-piece={piece.id}>
      <div className={styles.top}>
        <section className={shell.pane}>
          <div className={shell.paneHeader}>
            <span className={styles.transport}>
              <Tooltip content={t('preview.first')} relationship="label">
                <Button size="small" appearance="subtle" icon={<Previous20Regular />} onClick={() => step(-count)} />
              </Tooltip>
              <Tooltip content={t('preview.back10')} relationship="label">
                <Button size="small" appearance="subtle" icon={<ChevronDoubleLeft20Regular />} onClick={() => step(-10)} />
              </Tooltip>
              <Tooltip content={playing ? t('preview.pause') : t('preview.play')} relationship="label">
                <Button size="small" appearance="subtle" icon={playing ? <Pause20Regular /> : <Play20Regular />} disabled={!ready} onClick={() => setPlaying((p) => !p)} data-testid="piece-play" />
              </Tooltip>
              <Tooltip content={t('preview.forward10')} relationship="label">
                <Button size="small" appearance="subtle" icon={<ChevronDoubleRight20Regular />} onClick={() => step(10)} />
              </Tooltip>
              <Tooltip content={t('preview.last')} relationship="label">
                <Button size="small" appearance="subtle" icon={<Next20Regular />} onClick={() => step(count)} />
              </Tooltip>
            </span>
            <span className={styles.label} data-testid="piece-frame-label">
              {piece.id}@{formatFrame(tl, at)}
            </span>
            <span className={styles.dim}>
              #{at} / {count - 1} · {frameSeconds(tl, at).toFixed(3)} s · {format.width}×{format.height} · {fpsText} fps
              {drawMs !== null ? ` · ${t('piece.drawMs', { ms: String(drawMs) })}` : ''}
            </span>
            <span className={shell.spacer} />
            <RenderMenu piece={piece} projectDir={projectDir} selection={selection} beforeRender={flush} onError={onError} media={media} onAddMedia={onAddMedia} onDelete={onDeleteRender} />
            <Tooltip content={t('piece.reload')} relationship="label">
              <Button size="small" appearance="subtle" icon={<ArrowClockwise16Regular />} onClick={() => setReloads((n) => n + 1)} data-testid="piece-reload" />
            </Tooltip>
          </div>
          <div
            ref={stageRef}
            className={styles.stage}
            data-testid="piece-stage"
            data-ready={ready}
            data-frame={frame}
            data-shown-frame={shown ?? ''}
            data-playing={playing}
            data-error={error ? error.phase : ''}
          >
            <iframe
              ref={iframeRef}
              key={`${src}|${formatKey}`}
              src={src}
              title={piece.id}
              sandbox="allow-scripts"
              className={mergeClasses(styles.frame, shown === null && styles.waiting)}
              // One row taller than the format: the marker row (template-bridge.ts), clipped here as in a render.
              style={{ width: format.width, height: format.height + MARKER_ROWS, clipPath: `inset(0 0 ${MARKER_ROWS}px 0)`, transform: `translate(${left}px, ${top}px) scale(${scale})` }}
              tabIndex={-1}
              data-testid="piece-frame"
              onLoad={() => bridge.attach(iframeRef.current)}
            />
            {!ready && !error && (
              <div className={styles.center}>
                <Spinner size="small" />
              </div>
            )}
            {error && (
              <div className={styles.error} role="alert" data-testid="piece-error">
                <div className={styles.errorText}>
                  <Body1>{t(ERROR_TEXT[error.phase], { frame: error.frame !== undefined ? String(error.frame) : '?' })}</Body1>
                  {'\n'}
                  {error.message}
                  {error.stack ? `\n${error.stack.split('\n').slice(0, 6).join('\n')}` : ''}
                </div>
                <Button size="small" icon={<ArrowClockwise16Regular />} onClick={() => setReloads((n) => n + 1)}>
                  {t('piece.reload')}
                </Button>
              </div>
            )}
          </div>
        </section>
      </div>
      <div className={styles.bottom} style={{ height: timelineHeight }}>
        <TimelineView
          testId="piece-timeline"
          mediaId={`piece:${piece.id}`}
          timelineFile={timelineFile}
          peaks={null}
          frame={at}
          playing={playing}
          selection={selection}
          onFrame={(f) => {
            setPlaying(false);
            setFrame(f);
          }}
          onSelection={setSelection}
          theme={theme}
        />
      </div>
    </div>
  );
}
