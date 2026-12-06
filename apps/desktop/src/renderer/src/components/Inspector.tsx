import { Badge, Button, Caption1, Divider, MessageBar, MessageBarBody, MessageBarTitle, Subtitle2, mergeClasses, makeStyles, tokens } from '@fluentui/react-components';
import { ArrowClockwise20Regular, FolderOpen20Regular } from '@fluentui/react-icons';
import { type ReactNode, useEffect, useRef } from 'react';
import type { EngineState, LogLine, MediaItem, OpenProject } from '../../../shared/api';
import { phaseKey, useI18n } from '../i18n';
import { useShellStyles } from '../styles';
import { Field, formatDuration, formatFps } from './common';

const useStyles = makeStyles({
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

export function Inspector({
  project,
  media,
  engine,
  logs,
  top,
}: {
  project: OpenProject | null;
  media: MediaItem | null;
  engine: EngineState;
  logs: LogLine[];
  /** Shown first: the annotation panel when a video is open. */
  top?: ReactNode;
}) {
  const styles = useShellStyles();
  return (
    <aside className={styles.inspector}>
      {top && (
        <>
          {top}
          <Divider className={styles.divider} />
        </>
      )}
      {media && (
        <>
          <MediaSection item={media} />
          <Divider className={styles.divider} />
        </>
      )}
      <ProjectSection project={project} />
      <Divider className={styles.divider} />
      <EngineSection engine={engine} logs={logs} />
    </aside>
  );
}

function MediaSection({ item }: { item: MediaItem }) {
  const styles = useShellStyles();
  const { t } = useI18n();
  const s = item.summary;
  return (
    <section className={styles.section}>
      <Subtitle2>
        {t('inspector.media')} · {item.ref.id}
      </Subtitle2>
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
    </section>
  );
}

function ProjectSection({ project }: { project: OpenProject | null }) {
  const styles = useShellStyles();
  const { t, language } = useI18n();
  return (
    <section className={styles.section}>
      <Subtitle2>{t('inspector.project')}</Subtitle2>
      {project ? (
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
      ) : (
        <Caption1>{t('inspector.noProject')}</Caption1>
      )}
    </section>
  );
}

function EngineSection({ engine, logs }: { engine: EngineState; logs: LogLine[] }) {
  const styles = useShellStyles();
  const local = useStyles();
  const { t } = useI18n();
  const logRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [logs]);
  const busy = isEngineBusy(engine);
  const color = engine.phase === 'ready' ? 'success' : engine.phase === 'error' ? 'danger' : 'informative';
  return (
    <section className={styles.section}>
      <Subtitle2>{t('engine.title')}</Subtitle2>
      <div>
        <Badge appearance="tint" color={color} size="large" data-testid="engine-phase" data-phase={engine.phase}>
          {t(phaseKey(engine.phase))}
        </Badge>
      </div>
      {busy && <Caption1>{t('engine.firstRun')}</Caption1>}
      {engine.detail && busy && <Caption1 className={styles.mono}>{engine.detail}</Caption1>}
      {engine.health && (
        <div className={styles.fields}>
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
      <pre ref={logRef} className={mergeClasses(local.log)}>
        {logs.map((l) => `[${l.source}] ${l.text}`).join('\n')}
      </pre>
    </section>
  );
}
