import {
  Badge,
  Body1,
  Button,
  Caption1,
  Divider,
  FluentProvider,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
  Subtitle2,
  Text,
  Title2,
  Toolbar,
  ToolbarButton,
  ToolbarDivider,
  Tooltip,
  makeStyles,
  mergeClasses,
  tokens,
  webDarkTheme,
  webLightTheme,
} from '@fluentui/react-components';
import {
  ArrowClockwise20Regular,
  Bot20Regular,
  CheckmarkCircle16Filled,
  DataHistogram20Regular,
  Dismiss16Regular,
  DocumentText20Regular,
  ErrorCircle16Filled,
  Folder20Regular,
  FolderAdd20Regular,
  FolderOpen20Regular,
  Layer20Regular,
  Library20Regular,
  LocalLanguage20Regular,
  Play20Regular,
  PlugDisconnected16Regular,
  Video20Regular,
  WeatherMoon20Regular,
  WeatherSunny20Regular,
} from '@fluentui/react-icons';
import { type ReactElement, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AulveErrorInfo } from '@aulve/core';
import type { EngineState, LogLine, OpenProject, Result, Settings } from '../../shared/api';
import { I18nContext, type MessageKey, phaseKey, translator, useI18n } from './i18n';

const api = window.aulve;

const useStyles = makeStyles({
  shell: {
    display: 'grid',
    gridTemplateRows: '44px 1fr 26px',
    gridTemplateColumns: '52px 1fr 340px',
    gridTemplateAreas: '"cmd cmd cmd" "nav main inspector" "status status status"',
    height: '100vh',
    backgroundColor: tokens.colorNeutralBackground3,
    color: tokens.colorNeutralForeground1,
  },
  cmd: {
    gridArea: 'cmd',
    display: 'flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalS,
    paddingLeft: tokens.spacingHorizontalM,
    paddingRight: tokens.spacingHorizontalS,
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2,
  },
  brand: { fontWeight: tokens.fontWeightSemibold, marginRight: tokens.spacingHorizontalS },
  projectName: { color: tokens.colorNeutralForeground2, maxWidth: '320px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  spacer: { flexGrow: 1 },
  nav: {
    gridArea: 'nav',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: tokens.spacingVerticalXS,
    paddingTop: tokens.spacingVerticalS,
    borderRight: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2,
  },
  main: {
    gridArea: 'main',
    display: 'grid',
    gridTemplateRows: '1fr 200px',
    gap: '1px',
    minWidth: 0,
    minHeight: 0,
    backgroundColor: tokens.colorNeutralStroke2,
  },
  pane: {
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    backgroundColor: tokens.colorNeutralBackground1,
  },
  paneHeader: {
    display: 'flex',
    alignItems: 'center',
    height: '32px',
    paddingLeft: tokens.spacingHorizontalM,
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    color: tokens.colorNeutralForeground3,
  },
  paneBody: {
    flexGrow: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: tokens.spacingHorizontalXXL,
    color: tokens.colorNeutralForeground3,
    textAlign: 'center',
    minHeight: 0,
  },
  welcome: { maxWidth: '640px', display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalL, textAlign: 'left', color: tokens.colorNeutralForeground1 },
  welcomeActions: { display: 'flex', gap: tokens.spacingHorizontalS },
  recentList: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS },
  recentItem: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS },
  recentButton: { justifyContent: 'flex-start', flexGrow: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  inspector: {
    gridArea: 'inspector',
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalL,
    padding: tokens.spacingHorizontalL,
    overflowY: 'auto',
    borderLeft: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2,
  },
  section: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS },
  divider: { flexGrow: 0 },
  fields: { display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: tokens.spacingHorizontalM, rowGap: tokens.spacingVerticalXS },
  fieldLabel: { color: tokens.colorNeutralForeground3 },
  fieldValue: { wordBreak: 'break-all' },
  log: {
    margin: 0,
    padding: tokens.spacingHorizontalS,
    maxHeight: '260px',
    overflow: 'auto',
    fontSize: tokens.fontSizeBase100,
    lineHeight: tokens.lineHeightBase200,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-all',
    backgroundColor: tokens.colorNeutralBackground1,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusMedium,
  },
  status: {
    gridArea: 'status',
    display: 'flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalL,
    paddingLeft: tokens.spacingHorizontalM,
    paddingRight: tokens.spacingHorizontalM,
    borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2,
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
  },
  statusItem: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS },
  ok: { color: tokens.colorPaletteGreenForeground1 },
  bad: { color: tokens.colorPaletteRedForeground1 },
  errorBar: { position: 'fixed', top: '52px', left: '50%', transform: 'translateX(-50%)', width: 'min(720px, 90vw)', zIndex: 10 },
});

export function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  useEffect(() => {
    void api.settings.get().then(setSettings);
  }, []);
  if (!settings) return null;
  return <Workbench settings={settings} onSettings={setSettings} />;
}

function Workbench({ settings, onSettings }: { settings: Settings; onSettings: (s: Settings) => void }) {
  const styles = useStyles();
  const i18n = useMemo(() => ({ language: settings.language, t: translator(settings.language) }), [settings.language]);
  const { t } = i18n;
  const [project, setProject] = useState<OpenProject | null>(null);
  const [engine, setEngine] = useState<EngineState>({ phase: 'idle' });
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [error, setError] = useState<AulveErrorInfo | null>(null);

  useEffect(() => {
    document.documentElement.lang = settings.language;
  }, [settings.language]);

  useEffect(() => {
    void api.project.current().then(setProject);
    void api.engine.state().then(setEngine);
    void api.engine.logs().then(setLogs);
    const offState = api.engine.onState(setEngine);
    const offLog = api.engine.onLog((line) => setLogs((prev) => [...prev.slice(-499), line]));
    return () => {
      offState();
      offLog();
    };
  }, []);

  const handleResult = useCallback(
    async (pending: Promise<Result<OpenProject> | null>) => {
      const result = await pending;
      if (!result) return;
      if (result.ok) {
        setProject(result.value);
        setError(null);
      } else {
        setError(result.error);
      }
      onSettings(await api.settings.get());
    },
    [onSettings],
  );

  const toggleLanguage = async () => onSettings(await api.settings.update({ language: settings.language === 'zh-CN' ? 'en' : 'zh-CN' }));
  const toggleTheme = async () => onSettings(await api.settings.update({ theme: settings.theme === 'dark' ? 'light' : 'dark' }));

  return (
    <I18nContext.Provider value={i18n}>
      <FluentProvider theme={settings.theme === 'dark' ? webDarkTheme : webLightTheme} style={{ height: '100%' }}>
        <div className={styles.shell}>
          <header className={styles.cmd}>
            <Text className={styles.brand}>Aulve</Text>
            {project && <Text className={styles.projectName}>{project.manifest.name}</Text>}
            <Toolbar size="small">
              <ToolbarButton icon={<FolderAdd20Regular />} onClick={() => void handleResult(api.project.createInteractive())}>
                {t('cmd.newProject')}
              </ToolbarButton>
              <ToolbarButton icon={<FolderOpen20Regular />} onClick={() => void handleResult(api.project.openInteractive())}>
                {t('cmd.openProject')}
              </ToolbarButton>
              <ToolbarDivider />
              <ComingSoon milestone="M1">
                <ToolbarButton icon={<Bot20Regular />} disabledFocusable>
                  {t('cmd.sendToAgent')}
                </ToolbarButton>
              </ComingSoon>
              <ComingSoon milestone="M3">
                <ToolbarButton icon={<Play20Regular />} disabledFocusable>
                  {t('cmd.render')}
                </ToolbarButton>
              </ComingSoon>
            </Toolbar>
            <div className={styles.spacer} />
            <Toolbar size="small">
              <ToolbarButton icon={<LocalLanguage20Regular />} onClick={() => void toggleLanguage()}>
                {t('cmd.language')}
              </ToolbarButton>
              <Tooltip content={settings.theme === 'dark' ? t('cmd.themeLight') : t('cmd.themeDark')} relationship="label">
                <ToolbarButton icon={settings.theme === 'dark' ? <WeatherSunny20Regular /> : <WeatherMoon20Regular />} onClick={() => void toggleTheme()} />
              </Tooltip>
            </Toolbar>
          </header>

          <nav className={styles.nav}>
            <NavItem icon={<Video20Regular />} label="nav.media" milestone="M1" />
            <NavItem icon={<DocumentText20Regular />} label="nav.briefs" milestone="M1" />
            <NavItem icon={<Layer20Regular />} label="nav.templates" milestone="M3" />
            <NavItem icon={<Library20Regular />} label="nav.references" milestone="M3" />
            <NavItem icon={<DataHistogram20Regular />} label="nav.analysis" milestone="M2" />
          </nav>

          <main className={styles.main}>
            <section className={styles.pane}>
              <div className={styles.paneHeader}>
                <Caption1>{t('preview.title')}</Caption1>
              </div>
              <div className={styles.paneBody}>
                {project ? <Body1>{t('preview.placeholder')}</Body1> : <Welcome settings={settings} onResult={handleResult} onSettings={onSettings} />}
              </div>
            </section>
            <section className={styles.pane}>
              <div className={styles.paneHeader}>
                <Caption1>{t('timeline.title')}</Caption1>
              </div>
              <div className={styles.paneBody}>
                <Body1>{t('timeline.placeholder')}</Body1>
              </div>
            </section>
          </main>

          <aside className={styles.inspector}>
            <ProjectSection project={project} />
            <Divider className={styles.divider} />
            <EngineSection engine={engine} logs={logs} />
          </aside>

          <footer className={styles.status}>
            <EngineStatus engine={engine} />
            <span className={styles.statusItem}>
              <PlugDisconnected16Regular />
              {t('status.mcp')}
            </span>
          </footer>
        </div>

        {error && (
          <div className={styles.errorBar}>
            <MessageBar intent="error" layout="multiline">
              <MessageBarBody>
                <MessageBarTitle>{t('error.title')}</MessageBarTitle>
                {error.message}
                {error.hint && (
                  <>
                    <br />
                    {error.hint}
                  </>
                )}
                <br />
                <Caption1 className="mono">{error.code}</Caption1>
              </MessageBarBody>
              <MessageBarActions containerAction={<Button appearance="transparent" aria-label={t('error.dismiss')} icon={<Dismiss16Regular />} onClick={() => setError(null)} />} />
            </MessageBar>
          </div>
        )}
      </FluentProvider>
    </I18nContext.Provider>
  );
}

function ComingSoon({ milestone, children }: { milestone: string; children: ReactElement }) {
  const { t } = useI18n();
  return (
    <Tooltip content={t('cmd.comingIn', { milestone })} relationship="description">
      {children}
    </Tooltip>
  );
}

function NavItem({ icon, label, milestone }: { icon: ReactElement; label: MessageKey; milestone: string }) {
  const { t } = useI18n();
  return (
    <Tooltip content={`${t(label)} · ${t('cmd.comingIn', { milestone })}`} relationship="label" positioning="after">
      <Button appearance="subtle" size="large" icon={icon} disabledFocusable />
    </Tooltip>
  );
}

function Welcome({
  settings,
  onResult,
  onSettings,
}: {
  settings: Settings;
  onResult: (p: Promise<Result<OpenProject> | null>) => Promise<void>;
  onSettings: (s: Settings) => void;
}) {
  const styles = useStyles();
  const { t } = useI18n();
  return (
    <div className={styles.welcome}>
      <Title2>{t('welcome.title')}</Title2>
      <Body1>{t('app.tagline')}</Body1>
      <Body1>{t('welcome.body')}</Body1>
      <div className={styles.welcomeActions}>
        <Button appearance="primary" icon={<FolderAdd20Regular />} onClick={() => void onResult(api.project.createInteractive())}>
          {t('cmd.newProject')}
        </Button>
        <Button icon={<FolderOpen20Regular />} onClick={() => void onResult(api.project.openInteractive())}>
          {t('cmd.openProject')}
        </Button>
      </div>
      <Subtitle2>{t('welcome.recent')}</Subtitle2>
      <div className={styles.recentList}>
        {settings.recentProjects.length === 0 && <Caption1>{t('welcome.noRecent')}</Caption1>}
        {settings.recentProjects.map((dir) => (
          <div key={dir} className={styles.recentItem}>
            <Button appearance="subtle" icon={<Folder20Regular />} className={styles.recentButton} title={dir} onClick={() => void onResult(api.project.open(dir))}>
              {dir}
            </Button>
            <Tooltip content={t('welcome.forget')} relationship="label">
              <Button appearance="subtle" icon={<Dismiss16Regular />} onClick={() => void api.project.forgetRecent(dir).then(onSettings)} />
            </Tooltip>
          </div>
        ))}
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  const styles = useStyles();
  return (
    <>
      <Caption1 className={styles.fieldLabel}>{label}</Caption1>
      <Caption1 className={styles.fieldValue}>{children}</Caption1>
    </>
  );
}

function ProjectSection({ project }: { project: OpenProject | null }) {
  const styles = useStyles();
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
              <span className="mono">{project.manifest.schema}</span>
            </Field>
            <Field label={t('inspector.backend')}>{project.manifest.render.backend}</Field>
          </div>
          <div>
            <Button size="small" icon={<FolderOpen20Regular />} onClick={() => void api.project.reveal(project.dir)}>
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
  const styles = useStyles();
  const { t } = useI18n();
  const logRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [logs]);
  const busy = engine.phase === 'locating-uv' || engine.phase === 'preparing' || engine.phase === 'starting';
  return (
    <section className={styles.section}>
      <Subtitle2>{t('engine.title')}</Subtitle2>
      <div>
        <EngineBadge engine={engine} />
      </div>
      {busy && <Caption1>{t('engine.firstRun')}</Caption1>}
      {engine.detail && busy && <Caption1 className="mono">{engine.detail}</Caption1>}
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
        <Button size="small" icon={<ArrowClockwise20Regular />} disabled={busy} onClick={() => void api.engine.restart()}>
          {t('engine.restart')}
        </Button>
      </div>
      <Caption1>{t('engine.log')}</Caption1>
      <pre ref={logRef} className={mergeClasses(styles.log, 'mono')}>
        {logs.map((l) => `[${l.source}] ${l.text}`).join('\n')}
      </pre>
    </section>
  );
}

function EngineBadge({ engine }: { engine: EngineState }) {
  const { t } = useI18n();
  const color = engine.phase === 'ready' ? 'success' : engine.phase === 'error' ? 'danger' : 'informative';
  return (
    <Badge appearance="tint" color={color} size="large">
      {t(phaseKey(engine.phase))}
    </Badge>
  );
}

function EngineStatus({ engine }: { engine: EngineState }) {
  const styles = useStyles();
  const { t } = useI18n();
  const busy = engine.phase === 'locating-uv' || engine.phase === 'preparing' || engine.phase === 'starting';
  return (
    <span className={styles.statusItem}>
      {busy && <Spinner size="extra-tiny" />}
      {engine.phase === 'ready' && <CheckmarkCircle16Filled className={styles.ok} />}
      {engine.phase === 'error' && <ErrorCircle16Filled className={styles.bad} />}
      {t(phaseKey(engine.phase))}
      {engine.health && ` · Python ${engine.health.python}`}
    </span>
  );
}
