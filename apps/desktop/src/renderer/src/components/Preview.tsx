/**
 * Frame-accurate preview (docs/01-DESIGN.md section 4).
 *
 * Paused: Mediabunny (WebCodecs) decodes exactly the current frame into a canvas.
 * Playing: a <video> element plays with sound; requestVideoFrameCallback reports
 * which frame is on screen. Both map times to frame indices through the
 * engine's frame timeline, never through frame rate arithmetic.
 */
import { Button, Caption1, Spinner, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ChevronDoubleLeft20Regular, ChevronDoubleRight20Regular, Next20Regular, Pause20Regular, Play20Regular, Previous20Regular } from '@fluentui/react-icons';
import { createTimeline, formatFrame, frameAtSeconds, frameMidSeconds, frameSeconds } from '@aulve/core';
import { ALL_FORMATS, CanvasSink, Input, UrlSource } from 'mediabunny';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MediaItem, MediaTimeline } from '../../../shared/api';
import { mediaUrl } from '../../../shared/media-url';
import { useI18n } from '../i18n';
import { useShellStyles } from '../styles';
import type { PictureRect } from './AnnotationLayer';

const useStyles = makeStyles({
  stage: { position: 'relative', flexGrow: 1, minHeight: 0, overflow: 'hidden', backgroundColor: '#000' },
  layer: { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain' },
  hidden: { opacity: 0, pointerEvents: 'none' },
  center: { position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: tokens.spacingHorizontalXXL, color: tokens.colorNeutralForeground3, textAlign: 'center' },
  label: { fontFamily: tokens.fontFamilyMonospace, color: tokens.colorNeutralForeground1, whiteSpace: 'nowrap', flexShrink: 0, marginLeft: tokens.spacingHorizontalS, fontWeight: tokens.fontWeightSemibold },
  dim: { fontFamily: tokens.fontFamilyMonospace, color: tokens.colorNeutralForeground3, whiteSpace: 'nowrap', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', marginLeft: tokens.spacingHorizontalS, fontSize: tokens.fontSizeBase200 },
  transport: { display: 'flex', alignItems: 'center', flexShrink: 0 },
  warn: { color: tokens.colorPaletteYellowForeground1 },
});

type Status = 'loading' | 'ready' | 'audio-only' | 'unsupported' | 'error';

export interface PreviewProps {
  item: MediaItem;
  timelineFile: MediaTimeline;
  frame: number;
  playing: boolean;
  onFrame: (frame: number) => void;
  onPlayingChange: (playing: boolean) => void;
  /** Extra controls in the header (annotation tools). */
  headerExtra?: ReactNode;
  /** Layer drawn over the picture, given the picture's rectangle inside the stage. */
  renderOverlay?: (rect: PictureRect) => ReactNode;
}

/** Where an object-fit: contain picture of size w x h lands in a box. */
function containRect(box: { w: number; h: number }, pic: { w: number; h: number }): PictureRect {
  const s = Math.min(box.w / pic.w, box.h / pic.h);
  const width = pic.w * s;
  const height = pic.h * s;
  return { left: (box.w - width) / 2, top: (box.h - height) / 2, width, height };
}

export function Preview({ item, timelineFile, frame, playing, onFrame, onPlayingChange, headerExtra, renderOverlay }: PreviewProps) {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const tl = useMemo(() => createTimeline(timelineFile.timeline), [timelineFile]);
  const url = mediaUrl(item.ref.id, item.summary?.fingerprint);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const sinkRef = useRef<{ sink: CanvasSink; first: number } | null>(null);
  /** <video> currentTime / mediaTime of frame 0. */
  const videoOriginRef = useRef(0);
  /** Frame the user wants on screen; the decoder always works towards the latest value. */
  const wantRef = useRef(frame);
  wantRef.current = frame;
  const decodingRef = useRef(false);
  const [status, setStatus] = useState<Status>('loading');
  const [errorText, setErrorText] = useState('');
  /** Last completed decode: which frame was requested and which frame the decoder returned. */
  const [decoded, setDecoded] = useState<{ requested: number; got: number } | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<{ w: number; h: number } | null>(null);
  const initialPicture = item.summary?.width && item.summary.height ? { w: item.summary.width, h: item.summary.height } : null;
  /** Size of the decoded picture; the annotation layer is laid over exactly this. */
  const [picture, setPicture] = useState<{ w: number; h: number } | null>(initialPicture);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Open the file with Mediabunny.
  useEffect(() => {
    let disposed = false;
    setStatus('loading');
    setDecoded(null);
    setPicture(item.summary?.width && item.summary.height ? { w: item.summary.width, h: item.summary.height } : null);
    const input = new Input({ formats: ALL_FORMATS, source: new UrlSource(url) });
    (async () => {
      try {
        const track = await input.getPrimaryVideoTrack();
        if (disposed) return;
        if (!track) return setStatus('audio-only');
        if (!(await track.canDecode())) {
          setErrorText(track.codec ?? '?');
          return setStatus('unsupported');
        }
        const first = await track.getFirstTimestamp();
        if (disposed) return;
        sinkRef.current = { sink: new CanvasSink(track, { poolSize: 2 }), first };
        setStatus('ready');
      } catch (e) {
        if (disposed) return;
        setErrorText(e instanceof Error ? e.message : String(e));
        setStatus('error');
      }
    })();
    return () => {
      disposed = true;
      sinkRef.current = null;
      input.dispose();
    };
  }, [url]);

  // Learn where frame 0 sits on the <video> element's own timeline.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    videoOriginRef.current = 0;
    let handle = 0;
    const onLoaded = () => {
      handle = v.requestVideoFrameCallback((_now, meta) => {
        videoOriginRef.current = meta.mediaTime;
      });
    };
    v.addEventListener('loadeddata', onLoaded);
    return () => {
      v.removeEventListener('loadeddata', onLoaded);
      v.cancelVideoFrameCallback(handle);
    };
  }, [url]);

  // Paused: decode exactly the current frame. One decode at a time, always for the
  // latest requested frame, so fast stepping never queues up stale decodes.
  const pump = useCallback(async () => {
    const s = sinkRef.current;
    if (!s || decodingRef.current) return;
    decodingRef.current = true;
    try {
      for (;;) {
        const target = wantRef.current;
        const wc = await s.sink.getCanvas(s.first + frameMidSeconds(tl, target));
        if (sinkRef.current !== s) return; // the media changed meanwhile
        if (wantRef.current !== target) continue; // superseded: go straight to the newest frame
        const canvas = canvasRef.current;
        if (wc && canvas) {
          canvas.width = wc.canvas.width;
          canvas.height = wc.canvas.height;
          const w = wc.canvas.width;
          const h = wc.canvas.height;
          setPicture((p) => (p && p.w === w && p.h === h ? p : { w, h }));
          canvas.getContext('2d')?.drawImage(wc.canvas, 0, 0);
          setDecoded({ requested: target, got: frameAtSeconds(tl, wc.timestamp - s.first) });
        }
        if (wantRef.current === target) return;
      }
    } catch (e) {
      setErrorText(e instanceof Error ? e.message : String(e));
      setStatus('error');
    } finally {
      decodingRef.current = false;
    }
  }, [tl]);

  useEffect(() => {
    if (status === 'ready' && !playing) void pump();
  }, [status, playing, frame, pump]);

  // Playing: start the <video> at the current frame and follow the frames it presents.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !playing) return;
    let stopped = false;
    let handle = 0;
    const tick = (_now: number, meta: VideoFrameCallbackMetadata) => {
      if (stopped) return;
      onFrame(frameAtSeconds(tl, meta.mediaTime - videoOriginRef.current));
      handle = v.requestVideoFrameCallback(tick);
    };
    const onEnded = () => onPlayingChange(false);
    v.addEventListener('ended', onEnded);
    const startFrame = frame >= tl.count - 1 ? 0 : frame;
    v.currentTime = videoOriginRef.current + frameMidSeconds(tl, startFrame);
    handle = v.requestVideoFrameCallback(tick);
    v.play().catch(() => onPlayingChange(false));
    return () => {
      stopped = true;
      v.cancelVideoFrameCallback(handle);
      v.removeEventListener('ended', onEnded);
      v.pause();
    };
    // Only (re)start when playback is toggled; the frame is read once at start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, tl]);

  const step = (delta: number) => onFrame(Math.min(Math.max(frame + delta, 0), tl.count - 1));
  // Only a finished decode of the current frame counts; a decode still in flight is not a mismatch.
  const shown = decoded && decoded.requested === frame ? decoded.got : null;
  const mismatch = !playing && status === 'ready' && shown !== null && shown !== frame;

  return (
    <section className={shell.pane}>
      <div className={shell.paneHeader}>
        <span className={styles.transport}>
        <Tooltip content={t('preview.first')} relationship="label">
          <Button size="small" appearance="subtle" icon={<Previous20Regular />} onClick={() => onFrame(0)} />
        </Tooltip>
        <Tooltip content={t('preview.back10')} relationship="label">
          <Button size="small" appearance="subtle" icon={<ChevronDoubleLeft20Regular />} onClick={() => step(-10)} />
        </Tooltip>
        <Tooltip content={playing ? t('preview.pause') : t('preview.play')} relationship="label">
          <Button
            size="small"
            appearance="subtle"
            icon={playing ? <Pause20Regular /> : <Play20Regular />}
            disabled={status !== 'ready'}
            onClick={() => onPlayingChange(!playing)}
            data-testid="play-toggle"
          />
        </Tooltip>
        <Tooltip content={t('preview.forward10')} relationship="label">
          <Button size="small" appearance="subtle" icon={<ChevronDoubleRight20Regular />} onClick={() => step(10)} />
        </Tooltip>
        <Tooltip content={t('preview.last')} relationship="label">
          <Button size="small" appearance="subtle" icon={<Next20Regular />} onClick={() => onFrame(tl.count - 1)} />
        </Tooltip>
        </span>
        <span className={styles.label} data-testid="frame-label">
          {item.ref.id}@{formatFrame(tl, frame)}
        </span>
        <span className={styles.dim}>
          #{frame} / {tl.count - 1} · {frameSeconds(tl, frame).toFixed(3)} s{timelineFile.vfr ? ` · ${t('media.vfr')}` : ''}
        </span>
        {mismatch && <Caption1 className={mergeClasses(styles.warn, shell.shrink)}>{t('preview.mismatch', { decoded: String(shown) })}</Caption1>}
        {headerExtra}
      </div>
      <div ref={stageRef} className={styles.stage} data-testid="preview" data-media={item.ref.id} data-status={status} data-frame={frame} data-decoded-frame={shown ?? ''} data-playing={playing}>
        <video ref={videoRef} src={url} preload="auto" className={`${styles.layer} ${playing ? '' : styles.hidden}`} />
        <canvas ref={canvasRef} className={`${styles.layer} ${playing ? styles.hidden : ''}`} />
        {renderOverlay && status === 'ready' && stage && picture && stage.w > 0 && stage.h > 0 && renderOverlay(containRect(stage, picture))}
        {status === 'loading' && (
          <div className={styles.center}>
            <Spinner size="small" />
          </div>
        )}
        {status === 'audio-only' && <div className={styles.center}>{t('preview.audioOnly')}</div>}
        {status === 'unsupported' && <div className={styles.center}>{t('preview.unsupported', { codec: errorText })}</div>}
        {status === 'error' && <div className={styles.center}>{t('preview.error', { message: errorText })}</div>}
      </div>
    </section>
  );
}
