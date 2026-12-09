/**
 * The pictures of a finished `frames` task (contact sheet, onion view or change map), the same ones
 * an agent gets from aulve_frames, so the person can see what the agent looked at.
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
  image: { display: 'block', maxWidth: '100%', height: 'auto', borderRadius: tokens.borderRadiusMedium, imageRendering: 'auto' },
});

export function FramesViewer({ task, onClose }: { task: AnalysisTask | null; onClose: () => void }) {
  const styles = useStyles();
  const { t } = useI18n();
  const [images, setImages] = useState<Array<{ name: string; url: string | null }> | null>(null);
  const names = task?.result ? Object.keys(task.result.files).sort() : [];
  const key = task ? `${task.taskId}:${names.join(',')}` : '';

  useEffect(() => {
    setImages(null);
    if (!task?.result) return;
    let live = true;
    void Promise.all(names.map(async (name) => ({ name, url: await api.analysis.image(task.taskId, name) }))).then((list) => {
      if (live) setImages(list);
    });
    return () => {
      live = false;
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps -- `key` covers the task and its files

  const s = (task?.result?.summary ?? {}) as { view?: string; frames?: number; images?: number; tokens?: number; dropped?: number; range?: string };
  const media = task?.meta.media;
  return (
    <Dialog open={task !== null} onOpenChange={(_e, d) => !d.open && onClose()}>
      <DialogSurface className={styles.surface} data-testid="frames-viewer" data-images={images?.filter((i) => i.url).length ?? 0}>
        <DialogBody>
          <DialogTitle>
            {t(`frames.view.${s.view ?? 'sheet'}` as MessageKey)}
            {media && s.range ? ` · ${media}@${s.range}` : ''}
          </DialogTitle>
          <DialogContent className={styles.content}>
            <Caption1 className={styles.meta}>
              {t('frames.info', { frames: String(s.frames ?? 0), images: String(s.images ?? 0), tokens: String(s.tokens ?? 0) })}
              {s.dropped ? ` · ${t('frames.dropped', { n: String(s.dropped) })}` : ''}
              {task?.meta.source === 'agent' && (
                <>
                  {' · '}
                  <Bot16Regular />
                  {t('frames.byAgent')}
                </>
              )}
            </Caption1>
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
