/**
 * The pictures of a finished `frames`, `compare` or `track` task (or of a result opened from the
 * analysis section), the same ones an agent gets from aulve_frames / aulve_compare / aulve_track, so
 * the person can see what the agent looked at.
 */
import { Body1, Button, Caption1, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Spinner, makeStyles, tokens } from '@fluentui/react-components';
import { Bot16Regular } from '@fluentui/react-icons';
import { useEffect, useState } from 'react';
import type { AnalysisTask } from '../../../shared/api';
import { type MessageKey, useI18n } from '../i18n';

const api = window.aulve;

const useStyles = makeStyles({
  surface: { maxWidth: 'min(1240px, 94vw)', width: 'fit-content', minWidth: 'min(480px, 94vw)' },
  content: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, maxHeight: '72vh', overflowY: 'auto' },
  meta: { color: tokens.colorNeutralForeground3, display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, flexWrap: 'wrap' },
  fits: { display: 'flex', flexDirection: 'column', gap: '2px', color: tokens.colorNeutralForeground2 },
  mono: { fontFamily: tokens.fontFamilyMonospace },
  image: { display: 'block', maxWidth: '100%', height: 'auto', borderRadius: tokens.borderRadiusMedium, imageRendering: 'auto' },
});

export function FramesViewer({ task, onClose }: { task: AnalysisTask | null; onClose: () => void }) {
  const styles = useStyles();
  const { t } = useI18n();
  const [images, setImages] = useState<Array<{ name: string; url: string | null }> | null>(null);
  // A track's path comes before its curves; the others in name order.
  const names = task?.result ? Object.keys(task.result.files).sort((a, b) => (a === 'path' ? -1 : b === 'path' ? 1 : a.localeCompare(b))) : [];
  const key = task ? `${task.taskId}:${names.join(',')}` : '';

  useEffect(() => {
    setImages(null);
    if (!task?.result) return;
    let live = true;
    // A result opened from the analysis section (no task this session): images are read by result file.
    const load = (name: string) => (task.taskId.startsWith('result:') ? api.analysis.resultImage(task.taskId.slice('result:'.length), name) : api.analysis.image(task.taskId, name));
    void Promise.all(names.map(async (name) => ({ name, url: await load(name) }))).then((list) => {
      if (live) setImages(list);
    });
    return () => {
      live = false;
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps -- `key` covers the task and its files

  const s = (task?.result?.summary ?? {}) as {
    view?: string;
    frames?: number;
    images?: number;
    tokens?: number;
    dropped?: number;
    range?: string;
    compared?: number;
    ssimMean?: number;
    ssimMin?: number;
    segments?: number;
    unmatched?: number;
    tracked?: number;
    lowestScore?: number;
    lost?: string | null;
    moves?: number;
    fitted?: number;
    fits?: string[];
  };
  const media = task?.meta.media;
  const isCompare = task?.kind === 'compare';
  const isTrack = task?.kind === 'track';
  /** Another kind's pictures (the audio spectrogram), opened from the analysis section. */
  const isOther = Boolean(task && !isCompare && !isTrack && task.kind !== 'frames');
  const other = typeof task?.params.otherLabel === 'string' ? task.params.otherLabel.replace(/@$/, '') : '';
  return (
    <Dialog open={task !== null} onOpenChange={(_e, d) => !d.open && onClose()}>
      <DialogSurface className={styles.surface} data-testid="frames-viewer" data-images={images?.filter((i) => i.url).length ?? 0}>
        <DialogBody>
          <DialogTitle>
            {isCompare
              ? t('frames.compareTitle', { original: media ?? '', replica: other })
              : isTrack
                ? t('frames.trackTitle')
                : isOther
                  ? `${t(`tasks.kind.${task!.kind}` as MessageKey)} · ${media ?? ''}`
                  : t(`frames.view.${s.view ?? 'sheet'}` as MessageKey)}
            {!isCompare && !isOther && media && s.range ? ` · ${media}@${s.range}` : ''}
          </DialogTitle>
          <DialogContent className={styles.content}>
            <Caption1 className={styles.meta}>
              {isOther
                ? ''
                : isTrack
                ? t('frames.trackInfo', { tracked: String(s.tracked ?? 0), frames: String(s.frames ?? 0), lowest: (s.lowestScore ?? 0).toFixed(2), fitted: String(s.fitted ?? 0), moves: String(s.moves ?? 0), tokens: String(s.tokens ?? 0) })
                : isCompare
                ? t('frames.compareInfo', { compared: String(s.compared ?? 0), mean: (s.ssimMean ?? 0).toFixed(3), min: (s.ssimMin ?? 0).toFixed(3), segments: String(s.segments ?? 0), tokens: String(s.tokens ?? 0) })
                : t('frames.info', { frames: String(s.frames ?? 0), images: String(s.images ?? 0), tokens: String(s.tokens ?? 0) })}
              {isCompare && s.unmatched ? ` · ${t('frames.unmatched', { n: String(s.unmatched) })}` : ''}
              {isTrack && s.lost ? ` · ${t('frames.trackLost', { at: `${media}@${s.lost}` })}` : ''}
              {s.dropped ? ` · ${t('frames.dropped', { n: String(s.dropped) })}` : ''}
              {task?.meta.source === 'agent' && (
                <>
                  {' · '}
                  <Bot16Regular />
                  {t('frames.byAgent')}
                </>
              )}
            </Caption1>
            {isTrack && (s.fits?.length ?? 0) > 0 && (
              <div className={styles.fits} data-testid="track-fits">
                <Caption1>{t('frames.trackFits')}</Caption1>
                {s.fits!.map((f) => (
                  <Caption1 key={f} className={styles.mono}>
                    {f}
                  </Caption1>
                ))}
              </div>
            )}
            {images === null ? (
              <Spinner size="small" />
            ) : (
              images.map((img) =>
                img.url ? (
                  <img key={img.name} className={styles.image} src={img.url} alt={img.name} data-testid={`frames-image-${img.name}`} />
                ) : (
                  <Body1 key={img.name}>{t('frames.missing')}</Body1>
                ),
              )
            )}
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" onClick={onClose} data-testid="frames-close">
              {t('frames.close')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
