/**
 * Download a video from a web page link (yt-dlp in the engine) into the project's media/ folder.
 * Needs the network; one download at a time; closing the dialog while it runs cancels it.
 */
import {
  Button,
  Caption1,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  ProgressBar,
  Select,
  makeStyles,
  tokens,
} from '@fluentui/react-components';
import { ArrowDownload20Regular, Globe20Regular, Link20Regular } from '@fluentui/react-icons';
import { useEffect, useRef, useState } from 'react';
import { type AulveErrorInfo, findShareUrl } from '@aulve/core';
import type { FetchProgress, FetchReport } from '../../../shared/api';
import { type MessageKey, useI18n } from '../i18n';

const STORAGE_KEY = 'aulve.fetch.v1';
const HEIGHTS = ['720', '1080', '0'] as const;
/** Error codes with their own short title (fetch.error.<code>). */
const TITLED = ['E_FETCH_NETWORK', 'E_FETCH_UNSUPPORTED', 'E_FETCH_LOGIN', 'E_FETCH_BLOCKED', 'E_FETCH_GEO', 'E_FETCH_FORBIDDEN', 'E_FETCH_UNAVAILABLE', 'E_FETCH_DRM', 'E_FETCH_PLAYLIST', 'E_FETCH_LIVE', 'E_FETCH_BAD_PROXY'];

const useStyles = makeStyles({
  content: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM },
  progress: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS },
  status: { color: tokens.colorNeutralForeground2, overflowWrap: 'anywhere' },
  row: { display: 'grid', gridTemplateColumns: 'minmax(0, 160px) minmax(0, 1fr)', gap: tokens.spacingHorizontalM, alignItems: 'start' },
});

interface Saved {
  height: (typeof HEIGHTS)[number];
  proxy: string;
}

function load(): Saved {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<Saved>;
    return { height: HEIGHTS.includes(raw.height as Saved['height']) ? (raw.height as Saved['height']) : '1080', proxy: typeof raw.proxy === 'string' ? raw.proxy : '' };
  } catch {
    return { height: '1080', proxy: '' };
  }
}

function megabytes(bytes: number): string {
  return `${(bytes / 1048576).toFixed(bytes < 10 * 1048576 ? 1 : 0)} MB`;
}

/** Hook for navigator.onLine; "online" only means a network is up, not that sites are reachable. */
function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return online;
}

export function UrlImportDialog({ open, engineReady, onClose, onDone }: { open: boolean; engineReady: boolean; onClose: () => void; onDone: (report: FetchReport) => void }) {
  const styles = useStyles();
  const { t } = useI18n();
  const online = useOnline();
  const [saved, setSaved] = useState(load);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<FetchProgress | null>(null);
  const [error, setError] = useState<AulveErrorInfo | null>(null);
  const cancelled = useRef(false);

  useEffect(() => window.aulve.media.onFetchProgress((p) => setProgress((prev) => ({ ...prev, ...p }))), []);
  useEffect(() => {
    if (open) {
      setError(null);
      setProgress(null);
    }
  }, [open]);

  const remember = (next: Saved) => {
    setSaved(next);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  };

  // Apps' share buttons copy the link inside other text; use the link found in it.
  const typed = url.trim();
  const found = findShareUrl(typed);

  const start = async () => {
    if (!found) return;
    setBusy(true);
    setError(null);
    setProgress({ phase: 'resolving' });
    cancelled.current = false;
    const result = await window.aulve.media.fetchUrl({ url: found, maxHeight: Number(saved.height) || null, proxy: saved.proxy.trim() });
    setBusy(false);
    if (result.ok) {
      setUrl('');
      setProgress(null);
      onDone(result.value);
    } else if (result.error.code === 'E_FETCH_CANCELLED' || cancelled.current) {
      setProgress(null);
    } else {
      setProgress(null);
      setError(result.error);
    }
  };

  const cancel = () => {
    cancelled.current = true;
    void window.aulve.media.cancelFetch();
  };

  const close = () => {
    if (busy) cancel();
    onClose();
  };

  const valid = found !== null;
  const cleaned = found !== null && found !== typed;
  const errorTitle = error && TITLED.includes(error.code) ? t(`fetch.error.${error.code}` as MessageKey) : t('fetch.error.title');

  const status = (() => {
    if (!progress) return '';
    if (progress.phase === 'downloading') {
      const parts = progress.parts && progress.parts > 1 ? ` (${progress.part ?? 1}/${progress.parts})` : '';
      const size = progress.total ? `${megabytes(progress.downloaded ?? 0)} / ${megabytes(progress.total)}` : progress.downloaded ? megabytes(progress.downloaded) : '';
      const speed = progress.speed ? ` · ${megabytes(progress.speed)}/s` : '';
      const eta = progress.eta ? ` · ${t('fetch.eta', { n: String(Math.round(progress.eta)) })}` : '';
      return `${t('fetch.phase.downloading')}${parts} ${size}${speed}${eta}`.trim();
    }
    return t(`fetch.phase.${progress.phase}` as MessageKey);
  })();
  const fraction = progress?.phase === 'downloading' && progress.total ? Math.min(1, (progress.downloaded ?? 0) / progress.total) : undefined;

  return (
    <Dialog open={open} onOpenChange={(_e, d) => !d.open && close()} modalType="modal">
      <DialogSurface data-testid="url-import-dialog" style={{ maxWidth: '600px' }}>
        <DialogBody>
          <DialogTitle>{t('fetch.title')}</DialogTitle>
          <DialogContent className={styles.content}>
            <MessageBar intent={online ? 'info' : 'warning'} icon={<Globe20Regular />} data-testid="url-import-network">
              <MessageBarBody>
                <MessageBarTitle>{online ? t('fetch.needsNetwork') : t('fetch.offline')}</MessageBarTitle>
                {t('fetch.about')}
              </MessageBarBody>
            </MessageBar>
            <Field
              label={t('fetch.url')}
              validationState={typed && !valid ? 'error' : cleaned ? 'success' : 'none'}
              validationMessage={typed && !valid ? t('fetch.urlInvalid') : cleaned ? <span data-testid="url-import-found">{t('fetch.found', { url: found })}</span> : undefined}
            >
              <Input
                value={url}
                onChange={(_e, d) => setUrl(d.value)}
                onKeyDown={(e) => e.key === 'Enter' && valid && engineReady && !busy && void start()}
                contentBefore={<Link20Regular />}
                placeholder={t('fetch.urlPlaceholder')}
                disabled={busy}
                autoFocus
                data-testid="url-import-input"
              />
            </Field>
            <div className={styles.row}>
              <Field label={t('fetch.quality')}>
                <Select value={saved.height} disabled={busy} onChange={(_e, d) => remember({ ...saved, height: d.value as Saved['height'] })} data-testid="url-import-quality">
                  {HEIGHTS.map((h) => (
                    <option key={h} value={h}>
                      {t(`fetch.quality.${h}` as MessageKey)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t('fetch.proxy')} hint={t('fetch.proxyHint')}>
                <Input value={saved.proxy} disabled={busy} onChange={(_e, d) => remember({ ...saved, proxy: d.value })} placeholder="http://127.0.0.1:7890" data-testid="url-import-proxy" />
              </Field>
            </div>
            {!engineReady && <Caption1 className={styles.status}>{t('fetch.engineNeeded')}</Caption1>}
            {progress && (
              <div className={styles.progress} data-testid="url-import-progress" data-phase={progress.phase}>
                <ProgressBar value={fraction} thickness="large" />
                <Caption1 className={styles.status}>
                  {progress.title ? `${progress.title} · ` : ''}
                  {status}
                </Caption1>
              </div>
            )}
            {error && (
              <MessageBar intent="error" data-testid="url-import-error" data-code={error.code}>
                <MessageBarBody>
                  <MessageBarTitle>{errorTitle}</MessageBarTitle>
                  {error.message}
                  {error.hint ? ` ${error.hint}` : ''}
                </MessageBarBody>
              </MessageBar>
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={busy ? cancel : close} data-testid="url-import-cancel">
              {busy ? t('fetch.stop') : t('fetch.close')}
            </Button>
            <Button appearance="primary" icon={<ArrowDownload20Regular />} disabled={!valid || busy || !engineReady} onClick={() => void start()} data-testid="url-import-start">
              {t('fetch.start')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
