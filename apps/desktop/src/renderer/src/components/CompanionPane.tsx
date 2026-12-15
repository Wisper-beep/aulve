/**
 * The second pane of a split view (docs/01-DESIGN.md section 18, workspace): another media beside the
 * focused one, with its own picture, timeline and annotations, to look at a reference and the work side
 * by side. It is for looking: annotating, analysing and briefs stay with the focused pane. Its header
 * (or a click on one of its annotations) focuses it, and the two panes trade roles in place.
 */
import { Body1, Button, Caption1, Spinner, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { Dismiss16Regular, TargetArrow16Regular } from '@fluentui/react-icons';
import { type Annotation, GEOMETRY_KINDS, createTimeline } from '@aulve/core';
import { useEffect, useMemo, useState } from 'react';
import type { MediaItem, MediaPeaks, MediaTimeline } from '../../../shared/api';
import { resolveAnnotations } from '../annotations';
import { useI18n } from '../i18n';
import { AnnotationLayer } from './AnnotationLayer';
import { Preview } from './Preview';
import { TimelineView } from './Timeline';

const api = window.aulve;

const useStyles = makeStyles({
  pane: { position: 'relative', display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, flex: '1 1 0' },
  head: {
    display: 'flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalXS,
    height: '30px',
    flexShrink: 0,
    padding: `0 ${tokens.spacingHorizontalXS} 0 ${tokens.spacingHorizontalS}`,
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2,
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundHover },
  },
  name: { flexGrow: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: tokens.colorNeutralForeground2 },
  id: { fontFamily: tokens.fontFamilyMonospace, color: tokens.colorNeutralForeground3 },
  top: { flexGrow: 1, minHeight: '120px', display: 'flex', flexDirection: 'column' },
  bottom: { flexShrink: 0, display: 'flex', flexDirection: 'column', minHeight: '120px', borderTop: `1px solid ${tokens.colorNeutralStroke2}` },
  center: { flexGrow: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: tokens.colorNeutralForeground3 },
});

export interface CompanionPaneProps {
  item: MediaItem;
  /** All annotations of the project (this pane shows its media's). */
  annotations: Annotation[];
  /** Where to start (the frame this media was left at). */
  initialFrame: number;
  /** Height of the timeline, as the focused pane's. */
  timelineHeight: string;
  theme?: string;
  className?: string;
  /** Make this pane the focused one; `frame` is where it stands. */
  onFocus: (frame: number) => void;
  onClose: () => void;
  /** An annotation was clicked here: open it (in the focused pane, which this becomes). */
  onOpenAnnotation: (a: Annotation) => void;
  onAnchors: (anchors: string) => void;
  /** Where this pane stands, kept by the window to hand over on focus. */
  onFrame: (frame: number) => void;
}

export function CompanionPane({ item, annotations, initialFrame, timelineHeight, theme, className, onFocus, onClose, onOpenAnnotation, onAnchors, onFrame }: CompanionPaneProps) {
  const styles = useStyles();
  const { t } = useI18n();
  const [timeline, setTimeline] = useState<MediaTimeline | null>(null);
  const [peaks, setPeaks] = useState<MediaPeaks | null>(null);
  const [failed, setFailed] = useState(false);
  const [frame, setFrame] = useState(initialFrame);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    let live = true;
    if (item.status !== 'ok' || !item.summary?.hasVideo) return;
    void api.media.timeline(item.ref.id).then((r) => {
      if (!live) return;
      if (r.ok) setTimeline(r.value);
      else setFailed(true);
    });
    if (item.summary.hasAudio)
      void api.media.peaks(item.ref.id).then((r) => {
        if (live && r.ok) setPeaks(r.value);
      });
    return () => {
      live = false;
    };
  }, [item.ref.id, item.status, item.summary?.fingerprint]); // eslint-disable-line react-hooks/exhaustive-deps

  const tl = useMemo(() => (timeline ? createTimeline(timeline.timeline) : null), [timeline]);
  const mine = useMemo(() => annotations.filter((a) => a.media === item.ref.id), [annotations, item.ref.id]);
  const resolved = useMemo(() => (tl ? resolveAnnotations(mine, item.ref.id, tl) : []), [mine, item.ref.id, tl]);
  const visible = resolved.filter((i) => i.start >= 0 && frame >= i.start && frame <= i.end && GEOMETRY_KINDS.includes(i.a.kind) && i.a.geometry);
  const count = tl?.count ?? 0;
  useEffect(() => {
    if (count > 0 && frame > count - 1) setFrame(count - 1);
  }, [count, frame]);
  useEffect(() => {
    onFrame(frame);
  }, [frame]); // eslint-disable-line react-hooks/exhaustive-deps

  const name = item.ref.label ?? item.absPath.split(/[\\/]/).pop() ?? item.ref.id;
  return (
    <section className={mergeClasses(styles.pane, className)} data-testid="companion-pane" data-media={item.ref.id} data-frame={frame}>
      <div
        className={styles.head}
        role="button"
        tabIndex={0}
        title={t('split.focus')}
        onClick={() => onFocus(frame)}
        onKeyDown={(e) => e.key === 'Enter' && onFocus(frame)}
        data-testid="companion-focus"
      >
        <TargetArrow16Regular />
        <Caption1 className={styles.name}>
          {name} <span className={styles.id}>{item.ref.id}</span>
        </Caption1>
        <Tooltip content={t('split.close')} relationship="label">
          <Button
            size="small"
            appearance="subtle"
            icon={<Dismiss16Regular />}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            data-testid="companion-close"
          />
        </Tooltip>
      </div>
      {timeline && tl ? (
        <>
          <div className={styles.top}>
            <Preview
              item={item}
              timelineFile={timeline}
              frame={Math.min(frame, count - 1)}
              playing={playing}
              onFrame={setFrame}
              onPlayingChange={setPlaying}
              renderOverlay={(rect) => (
                <AnnotationLayer rect={rect} items={visible} selectedId={null} tool="select" interactive={false} onSelect={() => undefined} onCreate={() => undefined} onGeometry={() => undefined} />
              )}
            />
          </div>
          <div className={styles.bottom} style={{ height: timelineHeight }}>
            <TimelineView
              testId="companion-timeline"
              mediaId={item.ref.id}
              timelineFile={timeline}
              peaks={peaks}
              frame={Math.min(frame, count - 1)}
              playing={playing}
              selection={null}
              onFrame={(f) => {
                setPlaying(false);
                setFrame(f);
              }}
              onSelection={() => undefined}
              annotations={resolved}
              onSelectAnnotation={(r) => onOpenAnnotation(r.a)}
              onAnchors={onAnchors}
              theme={theme}
            />
          </div>
        </>
      ) : (
        <div className={styles.center}>{failed || item.status !== 'ok' || !item.summary?.hasVideo ? <Body1>{t('split.cannotShow')}</Body1> : <Spinner size="small" />}</div>
      )}
    </section>
  );
}
