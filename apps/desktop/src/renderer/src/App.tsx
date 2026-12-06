import {
  Body1,
  Button,
  Caption1,
  FluentProvider,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
  Text,
  Toolbar,
  ToolbarButton,
  ToolbarDivider,
  Tooltip,
  webDarkTheme,
  webLightTheme,
} from '@fluentui/react-components';
import {
  Bot20Regular,
  CheckmarkCircle16Filled,
  DataHistogram20Regular,
  Dismiss16Regular,
  DocumentText20Regular,
  ErrorCircle16Filled,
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
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AulveErrorInfo } from '@aulve/core';
import type { EngineState, ImportMode, ImportReport, LogLine, MediaItem, MediaPeaks, MediaTimeline, OpenProject, Result, Selection, Settings } from '../../shared/api';
import { ComingSoon } from './components/common';
import { Inspector, isEngineBusy } from './components/Inspector';
import { MediaPanel } from './components/MediaPanel';
import { Preview } from './components/Preview';
import { TimelineView } from './components/Timeline';
import { Welcome } from './components/Welcome';
import { I18nContext, type MessageKey, type Translate, phaseKey, translator, useI18n } from './i18n';
import { useShellStyles } from './styles';

const api = window.aulve;

type Notice = { intent: 'error' | 'success' | 'warning'; title: string; body?: string; code?: string };

export function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  useEffect(() => {
    void api.settings.get().then(setSettings);
  }, []);
  if (!settings) return null;
  return <Workbench settings={settings} onSettings={setSettings} />;
}

function errorNotice(t: Translate, error: AulveErrorInfo): Notice {
  return { intent: 'error', title: t('error.title'), body: error.hint ? `${error.message}\n${error.hint}` : error.message, code: error.code };
}

function Workbench({ settings, onSettings }: { settings: Settings; onSettings: (s: Settings) => void }) {
  const styles = useShellStyles();
  const i18n = useMemo(() => ({ language: settings.language, t: translator(settings.language) }), [settings.language]);
  const { t } = i18n;

  const [project, setProject] = useState<OpenProject | null>(null);
  const [engine, setEngine] = useState<EngineState>({ phase: 'idle' });
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [media, setMedia] = useState<MediaItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<MediaTimeline | null>(null);
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [peaks, setPeaks] = useState<MediaPeaks | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);
  const frameRef = useRef(frame);
  frameRef.current = frame;

  useEffect(() => {
    document.documentElement.lang = settings.language;
  }, [settings.language]);

  useEffect(() => {
    void api.project.current().then(setProject);
    void api.engine.state().then(setEngine);
    void api.engine.logs().then(setLogs);
    const offs = [
      api.engine.onState(setEngine),
      api.engine.onLog((line) => setLogs((prev) => [...prev.slice(-499), line])),
      api.project.onChanged(setProject),
    ];
    return () => offs.forEach((off) => off());
  }, []);

  // The media list follows the project.
  useEffect(() => {
    if (!project) {
      setMedia([]);
      setActiveId(null);
      return;
    }
    void api.media.list().then((r) => {
      if (!r.ok) return setNotice(errorNotice(t, r.error));
      setMedia(r.value);
      setActiveId((current) =>
        current && r.value.some((m) => m.ref.id === current) ? current : (r.value.find((m) => m.status === 'ok' && m.summary?.hasVideo)?.ref.id ?? null),
      );
    });
  }, [project, t]);

  const active = media.find((m) => m.ref.id === activeId) ?? null;

  // Frame timeline of the active media.
  useEffect(() => {
    setTimeline(null);
    setPeaks(null);
    setSelection(null);
    setFrame(0);
    setPlaying(false);
    if (!active || active.status !== 'ok' || !active.summary?.hasVideo) return;
    let cancelled = false;
    void api.media.timeline(active.ref.id).then((r) => {
      if (cancelled) return;
      if (r.ok) setTimeline(r.value);
      else setNotice(errorNotice(t, r.error));
    });
    if (active.summary.hasAudio) {
      void api.media.peaks(active.ref.id).then((r) => {
        if (cancelled) return;
        if (r.ok) setPeaks(r.value);
        else setNotice(errorNotice(t, r.error));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [active?.ref.id, active?.status, active?.summary?.fingerprint]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keyboard: Space play/pause, arrows step one frame (Shift: 10), Home/End,
  // I/O set the selection's in/out points at the current frame, Esc clears it.
  useEffect(() => {
    if (!timeline || !activeId) return;
    const count = timeline.frameCount;
    const mediaId = activeId;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return;
      if (e.key === ' ') {
        if (target instanceof HTMLButtonElement) return; // let the focused button handle Space
        e.preventDefault();
        setPlaying((p) => !p);
        return;
      }
      if (e.key === 'i' || e.key === 'o' || e.key === 'I' || e.key === 'O') {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        e.preventDefault();
        const isIn = e.key.toLowerCase() === 'i';
        const f = frameRef.current;
        setSelection((sel) => {
          const cur = sel && sel.mediaId === mediaId ? sel : { mediaId, start: f, end: f };
          return isIn ? { mediaId, start: f, end: Math.max(f, cur.end) } : { mediaId, start: Math.min(f, cur.start), end: f };
        });
        return;
      }
      if (e.key === 'Escape') {
        setSelection(null);
        return;
      }
      const step = e.shiftKey ? 10 : 1;
      if (e.key === 'ArrowRight') setFrame((f) => Math.min(f + step, count - 1));
      else if (e.key === 'ArrowLeft') setFrame((f) => Math.max(f - step, 0));
      else if (e.key === 'Home') setFrame(0);
      else if (e.key === 'End') setFrame(count - 1);
      else return;
      e.preventDefault();
      setPlaying(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [timeline, activeId]);

  const handleProjectResult = useCallback(
    async (pending: Promise<Result<OpenProject> | null>) => {
      const result = await pending;
      if (!result) return;
      if (result.ok) {
        setProject(result.value);
        setNotice(null);
      } else {
        setNotice(errorNotice(t, result.error));
      }
      onSettings(await api.settings.get());
    },
    [onSettings, t],
  );

  const reportImport = useCallback(
    (result: Result<ImportReport> | null) => {
      if (!result) return;
      if (!result.ok) return setNotice(errorNotice(t, result.error));
      const { added, duplicates, failed } = result.value;
      const body = [
        t('media.importResult', { added: String(added.length), dup: String(duplicates.length), failed: String(failed.length) }),
        ...failed.map((f) => `${f.file}: ${f.error.message}${f.error.hint ? ` (${f.error.hint})` : ''}`),
      ].join('\n');
      setNotice({ intent: failed.length > 0 ? 'warning' : 'success', title: t('media.importDone'), body });
      if (added[0]) setActiveId(added[0].ref.id);
    },
    [t],
  );

  const importInteractive = async (mode: ImportMode) => reportImport(await api.media.importInteractive(mode));
  const importDropped = async (paths: string[]) => reportImport(await api.media.importFiles(paths, 'link'));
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
              <ToolbarButton icon={<FolderAdd20Regular />} onClick={() => void handleProjectResult(api.project.createInteractive())}>
                {t('cmd.newProject')}
              </ToolbarButton>
              <ToolbarButton icon={<FolderOpen20Regular />} onClick={() => void handleProjectResult(api.project.openInteractive())}>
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
            <Tooltip content={t('nav.media')} relationship="label" positioning="after">
              <Button
                appearance={panelOpen && project ? 'secondary' : 'subtle'}
                size="large"
                icon={<Video20Regular />}
                disabled={!project}
                aria-pressed={panelOpen}
                onClick={() => setPanelOpen((o) => !o)}
              />
            </Tooltip>
            <NavItem icon={<DocumentText20Regular />} label="nav.briefs" milestone="M1" />
            <NavItem icon={<Layer20Regular />} label="nav.templates" milestone="M3" />
            <NavItem icon={<Library20Regular />} label="nav.references" milestone="M3" />
            <NavItem icon={<DataHistogram20Regular />} label="nav.analysis" milestone="M2" />
          </nav>

          {project && panelOpen && (
            <div className={styles.panel}>
              <MediaPanel items={media} activeId={activeId} onSelect={setActiveId} onImport={(m) => void importInteractive(m)} onDropFiles={(p) => void importDropped(p)} />
              {engine.phase !== 'ready' && <Caption1 style={{ padding: '8px 12px' }}>{t('media.engineNeeded')}</Caption1>}
            </div>
          )}

          <main className={styles.main}>
            {project && active && timeline ? (
              <Preview item={active} timelineFile={timeline} frame={frame} playing={playing} onFrame={setFrame} onPlayingChange={setPlaying} />
            ) : (
              <section className={styles.pane}>
                <div className={styles.paneHeader}>
                  <Caption1>{t('preview.title')}</Caption1>
                </div>
                <div className={styles.paneBody}>
                  {!project ? (
                    <Welcome settings={settings} onResult={handleProjectResult} onSettings={onSettings} />
                  ) : active?.summary && !active.summary.hasVideo ? (
                    <Body1>{t('preview.audioOnly')}</Body1>
                  ) : (
                    <Body1>{t('preview.noMedia')}</Body1>
                  )}
                </div>
              </section>
            )}
            {project && active && timeline ? (
              <TimelineView
                mediaId={active.ref.id}
                timelineFile={timeline}
                peaks={peaks}
                frame={frame}
                playing={playing}
                selection={selection}
                onFrame={(f) => {
                  setPlaying(false);
                  setFrame(f);
                }}
                onSelection={setSelection}
              />
            ) : (
              <section className={styles.pane}>
                <div className={styles.paneHeader}>
                  <Caption1>{t('timeline.title')}</Caption1>
                </div>
                <div className={styles.paneBody}>
                  <Body1>{project ? t('timeline.noMedia') : t('timeline.placeholder')}</Body1>
                </div>
              </section>
            )}
          </main>

          <Inspector project={project} media={active} engine={engine} logs={logs} />

          <footer className={styles.status}>
            <EngineStatus engine={engine} />
            <span className={styles.statusItem}>
              <PlugDisconnected16Regular />
              {t('status.mcp')}
            </span>
          </footer>
        </div>

        {notice && (
          <div className={styles.toast} data-testid="notice" data-intent={notice.intent}>
            <MessageBar intent={notice.intent} layout="multiline">
              <MessageBarBody>
                <MessageBarTitle>{notice.title}</MessageBarTitle>
                <span style={{ whiteSpace: 'pre-line' }}>{notice.body}</span>
                {notice.code && (
                  <>
                    <br />
                    <Caption1 className={styles.mono}>{notice.code}</Caption1>
                  </>
                )}
              </MessageBarBody>
              <MessageBarActions containerAction={<Button appearance="transparent" aria-label={t('error.dismiss')} icon={<Dismiss16Regular />} onClick={() => setNotice(null)} />} />
            </MessageBar>
          </div>
        )}
      </FluentProvider>
    </I18nContext.Provider>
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

function EngineStatus({ engine }: { engine: EngineState }) {
  const styles = useShellStyles();
  const { t } = useI18n();
  const busy = isEngineBusy(engine);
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
