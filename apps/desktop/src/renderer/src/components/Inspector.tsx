import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  type AccordionToggleEventHandler,
  Badge,
  Button,
  Caption1,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  makeStyles,
  mergeClasses,
  tokens,
} from '@fluentui/react-components';
import { ArrowClockwise20Regular, FolderOpen20Regular } from '@fluentui/react-icons';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { EngineState, LogLine, MediaItem, OpenProject } from '../../../shared/api';
import { phaseKey, useI18n } from '../i18n';
import { useShellStyles } from '../styles';
import { Field, formatDuration, formatFps } from './common';

const useStyles = makeStyles({
  details: { display: 'flex', flexDirection: 'column', borderTop: `1px solid ${tokens.colorNeutralStroke2}`, marginLeft: `calc(-1 * ${tokens.spacingHorizontalL})`, marginRight: `calc(-1 * ${tokens.spacingHorizontalL})` },
  item: { borderBottom: `1px solid ${tokens.colorNeutralStroke2}` },
  header: { paddingLeft: tokens.spacingHorizontalXS, paddingRight: tokens.spacingHorizontalXS },
  headerText: { display: 'flex', alignItems: 'baseline', gap: tokens.spacingHorizontalS, minWidth: 0, width: '100%' },
  headerTitle: { fontWeight: tokens.fontWeightSemibold, flexShrink: 0 },
  headerSummary: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  panel: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, paddingBottom: tokens.spacingVerticalM, paddingLeft: tokens.spacingHorizontalL, paddingRight: tokens.spacingHorizontalL, marginLeft: 0, marginRight: 0 },
  log: {
    margin: 0,
    padding: tokens.spacingHorizontalS,
    maxHeight: '220px',
    overflow: 'auto',
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase100,
    lineHeight: tokens.lineHeightBase200,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-all',
    backgroundColor: tokens.colorNeutralBackground1,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusMedium,
  },
});

export function isEngineBusy(engine: EngineState): boolean {
  return engine.phase === 'locating-uv' || engine.phase === 'preparing' || engine.phase === 'starting';
}

type DetailKey = 'analysis' | 'media' | 'project' | 'engine';
const DETAIL_KEYS: readonly string[] = ['analysis', 'media', 'project', 'engine'];
const OPEN_KEY = 'aulve.inspector.open.v2';
const OLD_OPEN_KEY = 'aulve.inspector.open.v1';

/** The sections the person left open; the analysis section starts open (also after the v1 setting). */
function loadOpen(): DetailKey[] {
  try {
    const stored = localStorage.getItem(OPEN_KEY);
    const old = stored === null ? localStorage.getItem(OLD_OPEN_KEY) : null;
    const v = JSON.parse(stored ?? old ?? '[]') as unknown;
    const keys = Array.isArray(v) ? v.filter((x): x is DetailKey => typeof x === 'string' && DETAIL_KEYS.includes(x)) : [];
    return stored === null && !keys.includes('analysis') ? ['analysis', ...keys] : keys;
  } catch {
    return ['analysis'];
  }
}

/**
 * The right column: what the person works on first (annotations, or the open
 * brief and the agent's interpretation), then details that are rarely needed
 * (media, project, engine) folded into one line each, open on demand.
 */
export function Inspector({
  project,
  media,
  engine,
  logs,
  top,
  analysis,
  width,
  handle,
}: {
  project: OpenProject | null;
  media: MediaItem | null;
  engine: EngineState;
  logs: LogLine[];
  /** Shown first: the annotation panel or the brief view. */
  top?: ReactNode;
  /** The analysis results of the open media: how many, and the panel that lists them. */
  analysis?: { count: number; node: ReactNode };
  /** CSS width: the size the person chose, capped so the preview keeps room. */
  width: string;
  /** The resize handle on the left edge. */
  handle?: ReactNode;
}) {
  const shell = useShellStyles();
  const styles = useStyles();
  const { t } = useI18n();
  const [open, setOpen] = useState<DetailKey[]>(loadOpen);
  // A failing engine opens its section, so the error is in view.
  const failed = engine.phase === 'error';
  const openItems: DetailKey[] = failed && !open.includes('engine') ? [...open, 'engine'] : open;
  const onToggle: AccordionToggleEventHandler<DetailKey> = (_e, data) => {
    const next = data.openItems as DetailKey[];
    setOpen(next);
    try {
      localStorage.setItem(OPEN_KEY, JSON.stringify(next));
    } catch {
      // not remembered
    }
  };
  const s = media?.summary;
  const mediaSummary = s ? [s.width ? `${s.width}×${s.height}` : null, s.hasVideo ? (s.vfr ? t('media.vfr') : `${formatFps(s.nominalFps)} fps`) : null, formatDuration(s.duration)].filter(Boolean).join(' · ') : '';
  const engineColor = engine.phase === 'ready' ? 'success' : engine.phase === 'error' ? 'danger' : 'informative';

  return (
    <aside className={shell.inspector} style={{ width }} data-testid="inspector">
      {handle}
      <div className={shell.inspectorScroll}>
        {top}
        <Accordion multiple collapsible openItems={openItems} onToggle={onToggle} className={styles.details}>
          {media && analysis && (
            <AccordionItem value="analysis" className={styles.item} data-testid="inspector-analysis">
              <AccordionHeader size="small" expandIconPosition="end" className={styles.header}>
                <span className={styles.headerText}>
                  <span className={styles.headerTitle}>{t('analysis.title')}</span>
                  <span className={styles.headerSummary}>{t('analysis.count', { n: String(analysis.count) })}</span>
                </span>
              </AccordionHeader>
              <AccordionPanel className={styles.panel}>{analysis.node}</AccordionPanel>
            </AccordionItem>
          )}
          {media && (
            <AccordionItem value="media" className={styles.item}>
              <AccordionHeader size="small" expandIconPosition="end" className={styles.header}>
                <span className={styles.headerText}>
                  <span className={styles.headerTitle}>
                    {t('inspector.media')} · {media.ref.id}
                  </span>
                  <span className={styles.headerSummary}>{mediaSummary}</span>
                </span>
              </AccordionHeader>
              <AccordionPanel className={styles.panel}>
                <MediaFields item={media} />
              </AccordionPanel>
            </AccordionItem>
          )}
          <AccordionItem value="project" className={styles.item}>
            <AccordionHeader size="small" expandIconPosition="end" className={styles.header}>
              <span className={styles.headerText}>
                <span className={styles.headerTitle}>{t('inspector.project')}</span>
                <span className={styles.headerSummary}>{project ? project.manifest.name : t('inspector.noProject')}</span>
              </span>
            </AccordionHeader>
            <AccordionPanel className={styles.panel}>
              <ProjectFields project={project} />
            </AccordionPanel>
          </AccordionItem>
          <AccordionItem value="engine" className={styles.item}>
            <AccordionHeader size="small" expandIconPosition="end" className={styles.header}>
              <span className={styles.headerText}>
                <Badge appearance="tint" color={engineColor} size="medium" data-testid="engine-phase" data-phase={engine.phase}>
                  {t(phaseKey(engine.phase))}
                </Badge>
                {engine.health && <span className={styles.headerSummary}>Python {engine.health.python}</span>}
              </span>
            </AccordionHeader>
            <AccordionPanel className={styles.panel}>
              <EngineFields engine={engine} logs={logs} />
            </AccordionPanel>
          </AccordionItem>
        </Accordion>
      </div>
    </aside>
  );
}

function MediaFields({ item }: { item: MediaItem }) {
  const styles = useShellStyles();
  const { t } = useI18n();
  const s = item.summary;
  return (
    <div className={styles.fields}>
      <Field label={t('inspector.name')}>{item.ref.label ?? item.ref.path}</Field>
      <Field label={t('inspector.path')}>{item.absPath}</Field>
      {s?.width && <Field label={t('inspector.resolution')}>{`${s.width} × ${s.height}`}</Field>}
      {s?.codec && <Field label={t('inspector.codec')}>{`${s.codec} · ${s.format}`}</Field>}
      {s?.hasVideo && <Field label={t('inspector.fps')}>{s.vfr ? `${t('media.vfr')} (${formatFps(s.nominalFps)})` : formatFps(s.nominalFps)}</Field>}
      {s?.frameCount && <Field label={t('inspector.frameCount')}>{String(s.frameCount)}</Field>}
      <Field label={t('inspector.duration')}>{formatDuration(s?.duration)}</Field>
      {s && <Field label={t('inspector.audio')}>{s.hasAudio ? t('inspector.yes') : t('inspector.no')}</Field>}
      {s && (
        <Field label={t('inspector.fingerprint')}>
          <span className={styles.mono}>{s.fingerprint}</span>
        </Field>
      )}
    </div>
  );
}

function ProjectFields({ project }: { project: OpenProject | null }) {
  const styles = useShellStyles();
  const { t, language } = useI18n();
  if (!project) return <Caption1>{t('inspector.noProject')}</Caption1>;
  return (
    <>
      <div className={styles.fields}>
        <Field label={t('inspector.name')}>{project.manifest.name}</Field>
        <Field label={t('inspector.folder')}>{project.dir}</Field>
        <Field label={t('inspector.created')}>{new Date(project.manifest.created_at).toLocaleString(language)}</Field>
        <Field label={t('inspector.schema')}>
          <span className={styles.mono}>{project.manifest.schema}</span>
        </Field>
        <Field label={t('inspector.backend')}>{project.manifest.render.backend}</Field>
      </div>
      <div>
        <Button size="small" icon={<FolderOpen20Regular />} onClick={() => void window.aulve.project.reveal(project.dir)}>
          {t('inspector.reveal')}
        </Button>
      </div>
    </>
  );
}

function EngineFields({ engine, logs }: { engine: EngineState; logs: LogLine[] }) {
  const shell = useShellStyles();
  const styles = useStyles();
  const { t } = useI18n();
  const logRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [logs]);
  const busy = isEngineBusy(engine);
  return (
    <>
      {busy && <Caption1>{t('engine.firstRun')}</Caption1>}
      {engine.detail && busy && <Caption1 className={shell.mono}>{engine.detail}</Caption1>}
      {engine.health && (
        <div className={shell.fields}>
          <Field label={t('engine.version')}>{engine.health.version}</Field>
          <Field label={t('engine.python')}>{`${engine.health.python} (${engine.health.implementation}, ${engine.health.machine})`}</Field>
          {engine.startupMs !== undefined && <Field label={t('engine.startup')}>{`${(engine.startupMs / 1000).toFixed(1)} s`}</Field>}
        </div>
      )}
      {engine.error && (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>
            <MessageBarTitle>{engine.error.code}</MessageBarTitle>
            {engine.error.message}
            {engine.error.hint && (
              <>
                <br />
                {engine.error.hint}
              </>
            )}
          </MessageBarBody>
        </MessageBar>
      )}
      <div>
        <Button size="small" icon={<ArrowClockwise20Regular />} disabled={busy} onClick={() => void window.aulve.engine.restart()}>
          {t('engine.restart')}
        </Button>
      </div>
      <Caption1>{t('engine.log')}</Caption1>
      <pre ref={logRef} className={mergeClasses(styles.log)}>
        {logs.map((l) => `[${l.source}] ${l.text}`).join('\n')}
      </pre>
    </>
  );
}
