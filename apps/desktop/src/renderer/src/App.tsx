import {
  Body1,
  Button,
  Caption1,
  CounterBadge,
  FluentProvider,
  Menu,
  MenuButton,
  MenuDivider,
  MenuGroup,
  MenuGroupHeader,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
  Toolbar,
  ToolbarRadioButton,
  Tooltip,
  mergeClasses,
} from '@fluentui/react-components';
import {
  ArrowUpRight20Regular,
  Bot20Regular,
  Circle20Regular,
  Cursor20Regular,
  Pen20Regular,
  RectangleLandscape20Regular,
  CheckmarkCircle16Filled,
  Dismiss16Regular,
  DocumentText16Regular,
  DocumentText20Regular,
  ErrorCircle16Filled,
  Folder20Regular,
  FolderAdd20Regular,
  FolderOpen20Regular,
  Image16Regular,
  MoviesAndTv16Regular,
  MoviesAndTv20Regular,
  MusicNote216Regular,
  NoteEdit20Regular,
  SplitVertical16Regular,
  Video16Regular,
  Video20Regular,
} from '@fluentui/react-icons';
import { type ReactElement, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ANNOTATIONS_DIR,
  type Annotation,
  type AnnotationPatch,
  type AulveErrorInfo,
  GEOMETRY_KINDS,
  type Geometry,
  INTERPRETATIONS_DIR,
  type NewAnnotation,
  applyAnnotationPatch,
  createTimeline,
  formatFrame,
  interpretationFileName,
  localize,
} from '@aulve/core';
import type {
  AnalysisResultInfo,
  AnalysisTask,
  Brief,
  BriefListing,
  DeleteDone,
  DeletePlan,
  DeleteTarget,
  EngineState,
  FetchReport,
  ImportMode,
  ImportReport,
  Interpretation,
  LogLine,
  MediaItem,
  MediaPeaks,
  MediaTimeline,
  NewBrief,
  NewFeedback,
  OpenProject,
  Result,
  AudioResult,
  ScanResult,
  Selection,
  SidePanel,
  SyncResult,
  Settings,
  UiState,
} from '../../shared/api';
import { BriefComposer, type ComposerInit, type SourceOption } from './components/BriefComposer';
import { BriefView, BriefsPanel } from './components/Briefs';
import { InterpretationCard } from './components/Interpretation';
import { McpStatus } from './components/McpPanel';
import { CompanionPane } from './components/CompanionPane';
import { FramesViewer, framesTitle } from './components/FramesViewer';
import { SplitLinks } from './components/SplitLinks';
import { TaskStatus } from './components/TaskStatus';
import { type DrawKind, type ResolvedAnnotation, TOOL_KEYS, type Tool, addressForNow, markColor, resolveAnnotations } from './annotations';
import { AnnotationLayer } from './components/AnnotationLayer';
import { AnnotationPanel } from './components/AnnotationPanel';
import { Inspector, isEngineBusy } from './components/Inspector';
import { AnnotationsView } from './components/AnnotationsView';
import { FileTree } from './components/FileTree';
import { MediaPanel } from './components/MediaPanel';
import { ParamPanel } from './components/ParamPanel';
import { PiecePane } from './components/PiecePane';
import { PiecesPanel } from './components/PiecesPanel';
import { TabBar, type TabItem } from './components/TabBar';
import { TitleBar } from './components/TitleBar';
import { folderName } from './components/common';
import { Preview } from './components/Preview';
import { ResizeHandle, useLayoutSizes } from './components/ResizeHandle';
import { UrlImportDialog } from './components/UrlImport';
import { DeleteDialog } from './components/DeleteDialog';
import logoUrl from './assets/logo.png';
import { type InterpMark, TimelineView, type TrackSpan } from './components/Timeline';
import { AnalysisPanel, type LaneKind } from './components/AnalysisPanel';
import { Welcome } from './components/Welcome';
import { I18nContext, type MessageKey, type Translate, hasMessage, phaseKey, translator, useI18n } from './i18n';
import { LocalEdits } from './local-edits';
import { useShellStyles } from './styles';
import { darkTheme, lightTheme } from './theme';
import { useAnalysis } from './useAnalysis';
import { usePieces } from './usePieces';

const api = window.aulve;
/** The engine's track follows at most this many frames (analyses/track.py MAX_FRAMES). */
const MAX_TRACK_FRAMES = 1800;

type Notice = { intent: 'error' | 'success' | 'warning'; title: string; body?: string; code?: string; action?: { label: string; run: () => void } };

const TOOLS: Array<[Tool, ReactElement, MessageKey]> = [
  ['select', <Cursor20Regular key="select" />, 'ann.tool.select'],
  ['region', <RectangleLandscape20Regular key="region" />, 'ann.tool.region'],
  ['point', <Circle20Regular key="point" />, 'ann.tool.point'],
  ['path', <ArrowUpRight20Regular key="path" />, 'ann.tool.path'],
  ['stroke', <Pen20Regular key="stroke" />, 'ann.tool.stroke'],
];

/** A tab key that names a media (not a brief or an analysis result). */
const isMediaKey = (key: string) => !key.startsWith('brief:') && !key.startsWith('result:') && !key.startsWith('piece:');

/** A result from the catalog shown as if from a task (its images are read by result file). */
function resultTask(info: AnalysisResultInfo): AnalysisTask {
  return {
    taskId: `result:${info.file}`,
    kind: info.kind,
    title: info.kind,
    params: info.params,
    meta: { media: info.media },
    state: 'done',
    progress: { fraction: 1, message: null },
    cached: true,
    createdAt: info.writtenAt,
    startedAt: null,
    finishedAt: info.writtenAt,
    result: { summary: info.summary, file: info.file, files: info.images },
  };
}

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
  const pieces = usePieces(project?.dir ?? null, (error) => setNotice(errorNotice(t, error)));
  /** Where each piece tab was left. */
  const pieceFrames = useRef(new Map<string, number>());
  useEffect(() => {
    if (!notice || notice.intent === 'error') return;
    const ms = notice.action ? 10_000 : notice.intent === 'success' ? 6_000 : 8_000;
    const timer = setTimeout(() => setNotice((n) => (n === notice ? null : n)), ms);
    return () => clearTimeout(timer);
  }, [notice]);
  const [media, setMedia] = useState<MediaItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<MediaTimeline | null>(null);
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [peaks, setPeaks] = useState<MediaPeaks | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  /**
   * Open tabs, in order, and where each media tab was left (docs/01-DESIGN.md section 18, workspace).
   * A key is a media id, `brief:<id>` or `result:<file>`; the active tab is a media (preview and
   * timeline) or a page over them.
   */
  const [tabs, setTabs] = useState<string[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  /** The next change of the active media leaves the active tab alone (closing a media tab behind a page). */
  const keepTab = useRef(false);
  /**
   * Split view: a second media beside the focused one (the companion), on the given side. The two
   * trade roles in place when the companion is focused; where the companion stands is handed over.
   */
  const [splitWith, setSplitWith] = useState<string | null>(null);
  const splitWithRef = useRef(splitWith);
  splitWithRef.current = splitWith;
  const [splitSide, setSplitSide] = useState<'left' | 'right'>('right');
  const companionFrame = useRef(0);
  /** Where each timeline's annotations sit, for the lines between the two timelines. */
  const [anchors, setAnchors] = useState<Record<string, string>>({});
  const setAnchor = useCallback((media: string, v: string) => setAnchors((m) => (m[media] === v ? m : { ...m, [media]: v })), []);
  const panesRef = useRef<HTMLDivElement>(null);
  /** Result tabs opened from a task this session (after a restart they come from the catalog). */
  const [resultTasks, setResultTasks] = useState<Record<string, AnalysisTask>>({});
  const tabView = useRef(new Map<string, { frame: number; selection: Selection | null }>());
  /** Side panel: media list or briefs list. */
  const [panel, setPanel] = useState<SidePanel | null>('media');
  const [ping, setPing] = useState<{ id: string; n: number } | null>(null);
  /** The selection was taken from this annotation's range: dragging its edges retimes it. */
  const [bound, setBound] = useState<{ id: string; mediaId: string; start: number; end: number } | null>(null);
  const [briefs, setBriefs] = useState<BriefListing>({ briefs: [], problems: [] });
  /** Briefs waiting for the person to look at the agent's interpretation. */
  const awaiting = briefs.briefs.filter((b) => b.status === 'interpreted').length;
  const [sizes, setSize, resetSize] = useLayoutSizes();
  // The side columns keep the sizes the person chose, but shrink on small windows so the preview keeps about 440px.
  const panelWidth = `min(${sizes.panel}px, max(180px, calc(100vw - 868px)))`;
  const inspectorWidth = `min(${sizes.inspector}px, max(280px, calc(100vw - 488px - ${project && panel ? panelWidth : '0px'})))`;
  const [activeBriefId, setActiveBriefId] = useState<string | null>(null);
  const activeBriefIdRef = useRef(activeBriefId);
  activeBriefIdRef.current = activeBriefId;
  /** The agent's interpretation of the open brief. */
  const [interp, setInterp] = useState<{ briefId: string; value: Interpretation | null; error?: string; rejected?: string } | null>(null);
  /** Interpretation element highlighted from the timeline or the list. */
  const [interpFocus, setInterpFocus] = useState<number | null>(null);
  const [composer, setComposer] = useState<{ init: ComposerInit; sources: SourceOption[] } | null>(null);
  const [urlImportOpen, setUrlImportOpen] = useState(false);
  /** Annotations of every media, for the brief view. */
  const [allAnnotations, setAllAnnotations] = useState<Annotation[]>([]);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [selectedAnn, setSelectedAnn] = useState<string | null>(null);
  const [tool, setTool] = useState<Tool>('select');
  /** Bumped to move focus to the note field (after drawing or adding). */
  /** A newly created annotation whose note field should take focus once. */
  const [noteFocus, setNoteFocus] = useState<string | null>(null);
  const frameRef = useRef(frame);
  frameRef.current = frame;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  /** Annotation edits not yet confirmed by a reload (see local-edits.ts). */
  const [edits] = useState(() => new LocalEdits());

  useEffect(() => {
    document.documentElement.lang = settings.language;
  }, [settings.language]);
  useEffect(() => {
    if (settings.motion === 'reduced') document.documentElement.dataset.motion = 'reduced';
    else delete document.documentElement.dataset.motion;
  }, [settings.motion]);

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

  // The active media's scan and audio analysis, reloaded when one of them finishes (started here or by the agent).
  const fingerprint = active?.ref.fingerprint;
  const { result: scan, task: scanTask, setTask: setScanTask } = useAnalysis<ScanResult>('scan', project?.dir, activeId, fingerprint);
  const { result: audio, task: audioTask, setTask: setAudioTask } = useAnalysis<AudioResult>('audio', project?.dir, activeId, fingerprint);
  const { result: sync, task: syncTask, setTask: setSyncTask } = useAnalysis<SyncResult>('sync', project?.dir, activeId, fingerprint);
  const [scanShown, setScanShown] = useState(true);
  const [audioShown, setAudioShown] = useState(true);
  const [syncShown, setSyncShown] = useState(true);
  const [trackShown, setTrackShown] = useState(true);
  const scanRef = useRef(scan);
  scanRef.current = scan;
  const audioRef = useRef(audio);
  audioRef.current = audio;
  const startAnalysis = useCallback(
    async (kind: 'scan' | 'audio' | 'sync') => {
      if (!activeId) return;
      const r = await api.analysis.start({ media: activeId, kind });
      if (!r.ok) return setNotice(errorNotice(t, r.error));
      ({ scan: setScanShown, audio: setAudioShown, sync: setSyncShown })[kind](true);
      if (r.value.state === 'queued' || r.value.state === 'running') ({ scan: setScanTask, audio: setAudioTask, sync: setSyncTask })[kind](r.value);
    },
    [activeId, t, setScanTask, setAudioTask, setSyncTask],
  );

  // The edit style, started from the analysis section; the section shows it once the task is done.
  const [styleTask, setStyleTask] = useState<string | null>(null);
  useEffect(() => setStyleTask(null), [activeId]);
  const startStyle = useCallback(async () => {
    if (!activeId) return;
    const r = await api.analysis.start({ media: activeId, kind: 'style' });
    if (!r.ok) return setNotice(errorNotice(t, r.error));
    if (r.value.state === 'failed' && r.value.error) return setNotice(errorNotice(t, r.value.error));
    if (r.value.state === 'queued' || r.value.state === 'running') setStyleTask(r.value.taskId);
  }, [activeId, t]);
  useEffect(() => {
    if (!styleTask) return;
    const settle = (task: AnalysisTask) => {
      if (task.taskId !== styleTask || task.state === 'queued' || task.state === 'running') return;
      setStyleTask(null);
      if (task.state === 'failed' && task.error) setNotice(errorNotice(t, task.error));
    };
    const off = api.analysis.onTask(settle);
    void api.analysis.list().then((list) => list.forEach(settle));
    return off;
  }, [styleTask, t]);

  // Pictures started here (a contact sheet from the timeline, a comparison from the media list): the
  // viewer opens once the task is done.
  const [framesTask, setFramesTask] = useState<AnalysisTask | null>(null);
  useEffect(() => setFramesTask(null), [activeId]);
  const startPictures = useCallback(
    async (kind: 'frames' | 'compare' | 'track', params: Record<string, unknown>) => {
      if (!activeId) return;
      const r = await api.analysis.start({ media: activeId, kind, params: { label: `${activeId}@`, ...params } });
      if (!r.ok) return setNotice(errorNotice(t, r.error));
      if (r.value.state === 'done') openResult(r.value);
      else if (r.value.state === 'failed' && r.value.error) setNotice(errorNotice(t, r.value.error));
      else setFramesTask(r.value);
    },
    [activeId, t],
  );
  const framesTaskId = framesTask?.taskId;
  useEffect(() => {
    if (!framesTaskId) return;
    const settle = (task: AnalysisTask) => {
      if (task.taskId !== framesTaskId || task.state === 'queued' || task.state === 'running') return;
      setFramesTask(null);
      if (task.state === 'done') openResult(task);
      else if (task.error) setNotice(errorNotice(t, task.error));
    };
    const off = api.analysis.onTask(settle);
    void api.analysis.list().then((list) => list.forEach(settle)); // finished before we listened
    return off;
  }, [framesTaskId, t]);

  // The project's analysis results (the analysis section, the brief composer, track moves on the
  // timeline), reloaded when a task finishes, here or from an agent.
  const [catalog, setCatalog] = useState<AnalysisResultInfo[]>([]);
  const reloadCatalog = useCallback(() => {
    void api.analysis.catalog().then(setCatalog);
  }, []);
  useEffect(() => {
    setCatalog([]);
    if (!project) return;
    reloadCatalog();
    return api.analysis.onTask((task) => {
      if (task.state === 'done') reloadCatalog();
    });
  }, [project, media, reloadCatalog]);
  const activeResults = useMemo(() => catalog.filter((r) => r.media === activeId || r.other === activeId), [catalog, activeId]);
  // Moves of the active media's tracked regions, from their result files (measured spans; fits are models).
  const trackFiles = activeResults
    .filter((r) => r.kind === 'track' && r.media === activeId)
    .map((r) => r.file)
    .join('|');
  const [trackSpans, setTrackSpans] = useState<TrackSpan[]>([]);
  useEffect(() => {
    setTrackSpans([]);
    if (!trackFiles) return;
    let live = true;
    void Promise.all(trackFiles.split('|').map(async (file) => ({ file, data: await api.analysis.read(file) }))).then((list) => {
      if (!live) return;
      const spans: TrackSpan[] = [];
      for (const { file, data } of list) {
        const props = ((data?.fitted as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}) as Record<string, Array<Record<string, unknown>>>;
        for (const [property, moves] of Object.entries(props)) {
          for (const mv of Array.isArray(moves) ? moves : []) {
            if (typeof mv.start !== 'number' || typeof mv.end !== 'number') continue;
            spans.push({ key: `${file}#${property}:${mv.start}`, property, start: mv.start, end: mv.end, status: String(mv.status), ...(typeof mv.suggested === 'string' && { suggested: mv.suggested }), ...(typeof mv.quality === 'string' && { quality: mv.quality }) });
          }
        }
      }
      setTrackSpans(spans);
    });
    return () => {
      live = false;
    };
  }, [trackFiles]);
  const laneShown: Record<LaneKind, boolean> = { scan: scanShown, audio: audioShown, sync: syncShown, track: trackShown };
  const toggleLane = (kind: LaneKind) => ({ scan: setScanShown, audio: setAudioShown, sync: setSyncShown, track: setTrackShown })[kind]((v) => !v);
  /** The pictures of a result in the viewer, as if from a task (images are read by result file). */
  const viewResult = (info: AnalysisResultInfo) => openResult(resultTask(info));
  /** Open a finished task's (or a result's) pictures in a tab. */
  function openResult(task: AnalysisTask) {
    if (!task.result) return;
    const key = `result:${task.result.file}`;
    setResultTasks((m) => ({ ...m, [key]: task }));
    openTab(key);
  }

  // Briefs of the project, reloaded whenever a brief file changes.
  const reloadBriefs = useCallback(() => {
    void api.briefs.list().then((r) => {
      if (r.ok) setBriefs(r.value);
      else setNotice(errorNotice(t, r.error));
    });
  }, [t]);
  useEffect(() => {
    setBriefs({ briefs: [], problems: [] });
    setActiveBriefId(null);
    if (project) reloadBriefs();
  }, [project?.dir, reloadBriefs]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => api.briefs.onChanged(reloadBriefs), [reloadBriefs]);
  // Files changed outside the app show up when the panel is opened again (file watching comes with MCP).
  useEffect(() => {
    if (project && panel === 'briefs') reloadBriefs();
  }, [panel]); // eslint-disable-line react-hooks/exhaustive-deps
  const activeBrief = briefs.briefs.find((b) => b.id === activeBriefId) ?? null;

  // Interpretation of the open brief, reloaded whenever the agent (or the person) writes it.
  const reloadInterp = useCallback(
    (briefId: string) => {
      void api.interpretations.get(briefId).then((r) => {
        if (activeBriefIdRef.current !== briefId) return;
        if (!r.ok) return setInterp({ briefId, value: null, error: t('interp.unreadable', { message: r.error.message }) });
        const { interpretation, rejected } = r.value;
        setInterp({ briefId, value: interpretation, ...(rejected && { rejected: t('interp.rejectedWrite', { message: `${rejected.code}: ${rejected.message}` }) }) });
      });
    },
    [t],
  );
  useEffect(() => {
    setInterp(null);
    setInterpFocus(null);
    if (project && activeBriefId) reloadInterp(activeBriefId);
  }, [project?.dir, activeBriefId, reloadInterp]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(
    () =>
      api.interpretations.onChanged((briefId) => {
        const current = activeBriefIdRef.current;
        if (current && (briefId === null || briefId === current)) reloadInterp(current);
      }),
    [reloadInterp],
  );
  const openInterp = interp && activeBrief && interp.briefId === activeBrief.id ? interp : null;
  // Annotations of every media: the annotations view, the brief view and the file tree use them.
  // Reloaded when a file changes and when the active media's list changes in the window.
  useEffect(() => {
    if (!project) {
      setAllAnnotations([]);
      return;
    }
    let live = true;
    const load = () => void api.annotations.list().then((r) => live && r.ok && setAllAnnotations(r.value));
    load();
    const off = api.annotations.onChanged(load);
    return () => {
      live = false;
      off();
    };
  }, [project?.dir, briefs, annotations]); // eslint-disable-line react-hooks/exhaustive-deps

  // Annotations of the active media, reloaded whenever its file changes.
  const reloadAnnotations = useCallback(
    (mediaId: string) => {
      const since = edits.reloadStarted();
      void api.annotations.list(mediaId).then((r) => {
        // A media just removed: the window moves on to another; nothing to report.
        if (!r.ok) return r.error.code === 'E_UNKNOWN_MEDIA' ? undefined : setNotice(errorNotice(t, r.error));
        if (activeIdRef.current === mediaId) setAnnotations((prev) => edits.merge(prev, r.value, since));
      });
    },
    [t, edits],
  );
  useEffect(() => {
    setAnnotations([]);
    setSelectedAnn(null);
    if (project && activeId) reloadAnnotations(activeId);
  }, [project?.dir, activeId, reloadAnnotations]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(
    () =>
      api.annotations.onChanged((mediaId) => {
        const active = activeIdRef.current;
        if (active && (mediaId === null || mediaId === active)) reloadAnnotations(active);
      }),
    [reloadAnnotations],
  );

  // Tabs: the media on screen is always one of them; leaving a tab remembers its frame and selection,
  // coming back restores them (once its timeline has loaded). Kept per project in localStorage.
  const prevActive = useRef<string | null>(null);
  /** The media looked at before the active one: what a split opens beside it. */
  const lastMedia = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevActive.current;
    if (prev && prev !== activeId) {
      tabView.current.set(prev, { frame: frameRef.current, selection: selectionRef.current });
      lastMedia.current = prev;
    }
    prevActive.current = activeId;
    const keep = keepTab.current;
    keepTab.current = false;
    if (!activeId) return setSplitWith(null);
    if (splitWithRef.current === activeId) {
      // The companion was focused: the panes trade roles where they are; it goes on where it stood.
      tabView.current.set(activeId, { frame: companionFrame.current, selection: tabView.current.get(activeId)?.selection ?? null });
      setSplitWith(prev);
      setSplitSide((side) => (side === 'right' ? 'left' : 'right'));
    }
    setTabs((ts) => (ts.includes(activeId) ? ts : [...ts, activeId]));
    if (!keep) setActiveTab(activeId);
    const saved = tabView.current.get(activeId);
    if (saved && !pendingGo.current) pendingGo.current = { media: activeId, frame: saved.frame, selection: saved.selection };
  }, [activeId]);
  useEffect(() => {
    tabView.current.clear();
    prevActive.current = null;
    setActiveTab(null);
    setSplitWith(null);
    setResultTasks({});
    if (!project) return setTabs([]);
    try {
      const saved = JSON.parse(localStorage.getItem(`aulve.tabs:${project.dir}`) ?? 'null') as { tabs?: unknown } | null;
      setTabs(Array.isArray(saved?.tabs) ? saved.tabs.filter((x): x is string => typeof x === 'string') : []);
    } catch {
      setTabs([]);
    }
  }, [project?.dir]); // eslint-disable-line react-hooks/exhaustive-deps
  // Tabs of media that are gone are dropped; the list is saved.
  useEffect(() => {
    if (!project) return;
    // The media on screen keeps its tab: just after an import it can be active before the list has it.
    const known = tabs.filter((id) => !isMediaKey(id) || id === activeId || media.some((m) => m.ref.id === id));
    if (media.length > 0 && known.length !== tabs.length) return setTabs(known);
    localStorage.setItem(`aulve.tabs:${project.dir}`, JSON.stringify({ tabs }));
  }, [tabs, media, activeId, project?.dir]); // eslint-disable-line react-hooks/exhaustive-deps
  const selectTab = (key: string) => {
    if (isMediaKey(key) && key !== activeIdRef.current) setActiveId(key);
    setActiveTab(key);
  };
  const openTab = (key: string) => {
    setTabs((ts) => (ts.includes(key) ? ts : [...ts, key]));
    setActiveTab(key);
  };
  /** Close tabs (one, or all of what a deletion took). */
  const closeTabs = (keys: readonly string[]) => {
    const gone = new Set(keys);
    if (gone.size === 0) return;
    // Closing either media of a split ends it; the other one stays.
    const split = splitWithRef.current;
    if (split && (gone.has(split) || gone.has(activeIdRef.current ?? ''))) setSplitWith(null);
    for (const key of gone) tabView.current.delete(key);
    let tab = activeTabRef.current;
    const i = tab ? tabs.indexOf(tab) : -1;
    const next = tabs.filter((x) => !gone.has(x));
    setTabs(next);
    if (tab && gone.has(tab)) {
      tab = next[Math.min(Math.max(i, 0), next.length - 1)] ?? null;
      setActiveTab(tab);
    }
    if (tab && isMediaKey(tab)) {
      if (tab !== activeIdRef.current) setActiveId(tab);
    } else if (activeIdRef.current && gone.has(activeIdRef.current)) {
      // A page stays in front; the media behind it is another open one (or none).
      keepTab.current = true;
      setActiveId(next.find(isMediaKey) ?? null);
    }
  };
  const closeTab = (key: string) => closeTabs([key]);
  /** Open a second media beside the focused one (the one looked at before, else another), or close the split. */
  const toggleSplit = () => {
    if (splitWithRef.current) return setSplitWith(null);
    const current = activeIdRef.current;
    if (!current) return;
    const others = tabs.filter((k) => isMediaKey(k) && k !== current);
    const last = lastMedia.current;
    const pick = (last && last !== current && media.some((m) => m.ref.id === last) ? last : undefined) ?? others.find((k) => tabs.indexOf(k) > tabs.indexOf(current)) ?? others[others.length - 1] ?? media.find((m) => m.ref.id !== current && m.status === 'ok' && m.summary?.hasVideo)?.ref.id;
    if (!pick) return;
    setTabs((ts) => (ts.includes(pick) ? ts : [...ts, pick]));
    setActiveTab(current);
    setSplitSide('right');
    setSplitWith(pick);
  };
  const toggleSplitRef = useRef(toggleSplit);
  toggleSplitRef.current = toggleSplit;
  const cycleTab = (step: number) => {
    if (tabs.length < 2 || !activeTab) return;
    const i = tabs.indexOf(activeTab);
    selectTab(tabs[(i + step + tabs.length) % tabs.length]!);
  };
  useEffect(() => {
    if (activeTab?.startsWith('brief:')) setActiveBriefId(activeTab.slice('brief:'.length));
  }, [activeTab]);
  const closeTabRef = useRef(closeTab);
  closeTabRef.current = closeTab;
  const cycleTabRef = useRef(cycleTab);
  cycleTabRef.current = cycleTab;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.key.toLowerCase() === 'w' && activeTabRef.current) {
        e.preventDefault();
        closeTabRef.current(activeTabRef.current);
      } else if (e.key === 'Tab') {
        e.preventDefault();
        cycleTabRef.current(e.shiftKey ? -1 : 1);
      } else if (e.key === '\\') {
        e.preventDefault();
        toggleSplitRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The activity bar's marker follows the active view.
  const navRef = useRef<HTMLElement>(null);
  const [navMark, setNavMark] = useState<{ y: number; h: number; n: number } | null>(null);
  useLayoutEffect(() => {
    const el = navRef.current?.querySelector<HTMLElement>('[data-nav-active="true"]');
    if (!el) return setNavMark((m) => (m ? null : m));
    const y = el.offsetTop + 10;
    const h = Math.max(el.offsetHeight - 20, 8);
    setNavMark((m) => (m && m.y === y && m.h === h ? m : { y, h, n: (m?.n ?? 0) + 1 }));
  });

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

  const frameTimeline = useMemo(() => (timeline ? createTimeline(timeline.timeline) : null), [timeline]);
  const resolved = useMemo(
    () => (frameTimeline && activeId ? resolveAnnotations(annotations, activeId, frameTimeline) : []),
    [annotations, activeId, frameTimeline],
  );
  const visible = resolved.filter((i) => i.start >= 0 && frame >= i.start && frame <= i.end && GEOMETRY_KINDS.includes(i.a.kind) && i.a.geometry);
  const sel = selection && selection.mediaId === activeId ? selection : null;

  const createAnnotation = async (input: NewAnnotation) => {
    const r = await api.annotations.add(input);
    if (!r.ok) return setNotice(errorNotice(t, r.error));
    setAnnotations((prev) => (prev.some((a) => a.id === r.value.id) ? prev : [...prev, r.value]));
    setSelectedAnn(r.value.id);
    setNoteFocus(r.value.id);
  };
  const onDraw = (kind: DrawKind, geometry: Geometry) => {
    if (!frameTimeline || !activeId) return;
    void createAnnotation({ media: activeId, kind, at: addressForNow(frameTimeline, frameRef.current, sel), geometry });
  };
  const addRange = () => {
    if (!frameTimeline || !activeId) return;
    if (!sel) return setNotice({ intent: 'warning', title: t('ann.needSelection') });
    const at = sel.end > sel.start ? `${formatFrame(frameTimeline, sel.start)}..${formatFrame(frameTimeline, sel.end)}` : formatFrame(frameTimeline, sel.start);
    void createAnnotation({ media: activeId, kind: 'range', at });
  };
  const addComment = () => {
    if (!frameTimeline || !activeId) return;
    void createAnnotation({ media: activeId, kind: 'comment', at: addressForNow(frameTimeline, frameRef.current, sel) });
  };
  const patchAnnotation = async (id: string, patch: AnnotationPatch) => {
    const now = new Date().toISOString();
    setAnnotations((prev) => prev.map((a) => (a.id === id ? applyAnnotationPatch(a, patch, now) : a))); // optimistic
    // Quick successive edits: only the reply to the latest one replaces the local state,
    // otherwise an older reply would briefly undo the newer optimistic changes.
    const seq = edits.begin(id);
    const r = await api.annotations.update(id, patch).finally(() => edits.end(id));
    if (r.ok) {
      if (edits.isLatest(id, seq)) setAnnotations((prev) => prev.map((a) => (a.id === id ? r.value : a)));
    } else {
      setNotice(errorNotice(t, r.error));
      if (activeIdRef.current) reloadAnnotations(activeIdRef.current);
    }
  };
  const retime = (id: string) => {
    if (frameTimeline) void patchAnnotation(id, { at: addressForNow(frameTimeline, frameRef.current, sel) });
  };
  const restoreAnnotation = async (removed: Annotation) => {
    setNotice(null);
    const r = await api.annotations.restore(removed);
    if (!r.ok) return setNotice(errorNotice(t, r.error));
    setAnnotations((prev) => (prev.some((a) => a.id === removed.id) ? prev : [...prev, r.value]));
    setSelectedAnn(removed.id);
  };
  const deleteAnnotation = async (id: string) => {
    const r = await api.annotations.remove(id);
    if (!r.ok) return setNotice(errorNotice(t, r.error));
    setAnnotations((prev) => prev.filter((a) => a.id !== id));
    setSelectedAnn((s) => (s === id ? null : s));
    const removed = r.value;
    setNotice({ intent: 'success', title: t('ann.deleted', { id }), action: { label: t('ann.undo'), run: () => void restoreAnnotation(removed) } });
  };
  // Deleting media, briefs, pieces, renders and files: planned in main, confirmed here, undoable.
  const [deleting, setDeleting] = useState<{ plan: DeletePlan; busy: boolean } | null>(null);
  /** Told how the open deletion ended: what was deleted, or null (cancelled, refused, failed). */
  const deleteWaiter = useRef<((done: DeleteDone | null) => void) | null>(null);
  const endDelete = (done: DeleteDone | null) => {
    const tell = deleteWaiter.current;
    deleteWaiter.current = null;
    setDeleting(null);
    tell?.(done);
  };
  const deleteError = (error: AulveErrorInfo): Notice => {
    const key = `del.err.${error.code}`;
    return hasMessage(key) ? { intent: 'error', title: t('error.title'), body: t(key, { message: error.message }), code: error.code } : errorNotice(t, error);
  };
  /** Ask to delete something: its plan in the dialog, or why it cannot go. Resolves when it is decided. */
  const requestDelete = async (target: DeleteTarget): Promise<DeleteDone | null> => {
    const r = await api.deletion.plan(target);
    if (!r.ok) {
      setNotice(deleteError(r.error));
      return null;
    }
    const plan = r.value;
    const b = plan.blocked;
    const name = plan.name;
    if (b?.code === 'rendering') setNotice({ intent: 'warning', title: t('del.blocked.rendering', { name }) });
    else if (b?.code === 'media-inside') setNotice({ intent: 'warning', title: t('del.blocked.mediaInside', { name, list: (b.media ?? []).join(t('list.sep')) }) });
    else if (b) {
      const annotations = plan.target.kind === 'path' && plan.target.path.split('/')[0] === ANNOTATIONS_DIR;
      setNotice({ intent: 'warning', title: t('del.blocked.protected', { name }), ...(annotations && { body: t('del.blocked.protectedAnnotations') }) });
    }
    if (b) return null;
    deleteWaiter.current?.(null);
    return new Promise((resolve) => {
      deleteWaiter.current = resolve;
      setDeleting({ plan, busy: false });
    });
  };
  const undoDeletion = async (op: string, name: string) => {
    const r = await api.deletion.undo(op);
    if (!r.ok) return setNotice(deleteError(r.error));
    setNotice({ intent: 'success', title: t('del.undone', { name }) });
    const back = r.value;
    if (back.media[0]) setActiveId(back.media[0]);
    else if (back.target.kind === 'brief') setActiveBriefId(back.target.id);
  };
  const confirmDelete = async (deleteFile: boolean) => {
    if (!deleting) return;
    const { plan } = deleting;
    setDeleting({ plan, busy: true });
    const r = await api.deletion.run(plan.target, { deleteFile });
    if (!r.ok) {
      endDelete(null);
      return setNotice(deleteError(r.error));
    }
    const done = r.value;
    endDelete(done);
    // Tabs of what went close: its media, their results, the brief or the piece.
    const results = tabs.filter((k) => k.startsWith('result:') && done.media.some((m) => k.startsWith(`result:analysis/${m}/`)));
    closeTabs([...done.media, ...results, ...(done.target.kind === 'brief' ? [`brief:${done.target.id}`] : []), ...(done.target.kind === 'piece' ? [`piece:${done.target.id}`] : [])]);
    if (done.target.kind === 'brief' && activeBriefIdRef.current === done.target.id) setActiveBriefId(null);
    const name = plan.name;
    setNotice({ intent: 'success', title: done.target.kind === 'media' ? t('del.done.media', { name }) : t('del.done', { name }), action: { label: t('ann.undo'), run: () => void undoDeletion(done.op, name) } });
  };
  /** Take a tag off every annotation that has it (undo puts it back on those). */
  const removeTagEverywhere = async (tag: string) => {
    const changed: string[] = [];
    for (const a of allAnnotations.filter((x) => x.tags.includes(tag))) {
      const r = await api.annotations.update(a.id, { tags: a.tags.filter((x) => x !== tag) });
      if (!r.ok) return setNotice(errorNotice(t, r.error));
      changed.push(a.id);
    }
    if (changed.length === 0) return;
    const putBack = async () => {
      const r = await api.annotations.list();
      if (!r.ok) return setNotice(errorNotice(t, r.error));
      for (const a of r.value) if (changed.includes(a.id) && !a.tags.includes(tag)) await api.annotations.update(a.id, { tags: [...a.tags, tag] });
    };
    setNotice({ intent: 'success', title: t('tag.removed', { tag, n: String(changed.length) }), action: { label: t('ann.undo'), run: () => void putBack() } });
  };
  // Briefs: compose from what is on screen, send (copy guidance), mark done or reopen.
  const openComposer = (editing?: Brief) => {
    const sources: SourceOption[] = [];
    const original = editing?.sources[0];
    if (original) sources.push({ key: 'original', media: original.media, range: original.range });
    if (frameTimeline && activeId) {
      if (sel) sources.push({ key: 'selection', media: activeId, range: sel.end > sel.start ? `${formatFrame(frameTimeline, sel.start)}..${formatFrame(frameTimeline, sel.end)}` : formatFrame(frameTimeline, sel.start) });
      sources.push({ key: 'whole', media: activeId, range: `${formatFrame(frameTimeline, 0)}..${formatFrame(frameTimeline, frameTimeline.count - 1)}` });
    }
    if (sources.length === 0) return setNotice({ intent: 'warning', title: t('brief.needMedia') });
    setPlaying(false);
    setComposer({
      sources,
      init: editing
        ? {
            id: editing.id,
            title: editing.title,
            goal: editing.goal,
            sourceKey: 'original',
            intent: editing.intent,
            focus: editing.focus,
            avoid: editing.avoid,
            included: [...editing.annotations, ...editing.keep],
            acceptance: editing.acceptance.join('\n'),
            analysis: editing.analysis.map((a) => a.file),
            pinned: editing.analysis,
            skipConfirmation: editing.skip_confirmation === true,
          }
        : { goal: 'replicate', sourceKey: sel ? 'selection' : 'whole', intent: '', focus: null, avoid: [], included: null, acceptance: '', analysis: null, skipConfirmation: false },
    });
  };
  const sendBrief = async (id: string): Promise<boolean> => {
    const s = await api.briefs.send(id);
    if (!s.ok) {
      setNotice(errorNotice(t, s.error));
      return false;
    }
    setNotice({ intent: 'success', title: t('brief.sentTitle', { id }), body: t('brief.sentBody', { path: s.value.path }) });
    return true;
  };
  const submitBrief = async (input: NewBrief, send: boolean, editingId?: string): Promise<boolean> => {
    const r = editingId ? await api.briefs.update(editingId, input) : await api.briefs.create(input);
    if (!r.ok) {
      setNotice(errorNotice(t, r.error));
      return false;
    }
    setComposer(null);
    setPanel('briefs');
    setActiveBriefId(r.value.id);
    if (send) await sendBrief(r.value.id);
    else setNotice({ intent: 'success', title: t('brief.savedTitle', { id: r.value.id }) });
    reloadBriefs();
    return true;
  };
  const setBriefStatus = async (id: string, status: 'done' | 'sent' | 'draft') => {
    const r = await api.briefs.update(id, { status });
    if (!r.ok) setNotice(errorNotice(t, r.error));
    reloadBriefs();
  };
  const respondToInterp = async (briefId: string, feedback: NewFeedback): Promise<boolean> => {
    const r = await api.interpretations.respond(briefId, feedback);
    if (!r.ok) {
      setNotice(errorNotice(t, r.error));
      reloadInterp(briefId);
      return false;
    }
    setInterp({ briefId, value: r.value });
    setNotice(
      feedback.decision === 'confirmed'
        ? { intent: 'success', title: t('interp.confirmedTitle', { id: briefId, n: String(feedback.revision) }), body: t('interp.confirmedBody') }
        : { intent: 'success', title: t('interp.revisedTitle', { id: briefId }) },
    );
    reloadBriefs();
    return true;
  };

  // Going to something on another media waits until that media's timeline has loaded
  // (switching media resets the frame and the selected annotation).
  const pendingGo = useRef<{ media: string; frame?: number; annotation?: string; selection?: Selection | null } | null>(null);
  const applyGo = (g: { frame?: number; annotation?: string; selection?: Selection | null; jump?: boolean }, count: number) => {
    if (g.annotation) setSelectedAnn(g.annotation);
    // A jump to an annotation: its first frame, its range selected, and a ring on its shape.
    if (g.jump && g.annotation && frameTimeline && activeId) {
      const a = allAnnotations.find((x) => x.id === g.annotation) ?? annotations.find((x) => x.id === g.annotation);
      const r = a ? resolveAnnotations([a], activeId, frameTimeline)[0] : undefined;
      if (r && r.start >= 0) {
        g = { ...g, frame: r.start, selection: { mediaId: activeId, start: r.start, end: r.end } };
        setBound({ id: r.a.id, mediaId: activeId, start: r.start, end: r.end });
        if (GEOMETRY_KINDS.includes(r.a.kind)) setTool('select');
        setPing((p) => ({ id: r.a.id, n: (p?.n ?? 0) + 1 }));
      }
    }
    if (g.selection !== undefined) setSelection(g.selection);
    if (g.frame !== undefined) {
      setPlaying(false);
      setFrame(Math.min(Math.max(g.frame, 0), count - 1));
    }
  };
  const goTo = (g: { media: string; frame?: number; annotation?: string; jump?: boolean }) => {
    setActiveTab(g.media);
    if (g.media === activeId && frameTimeline) return applyGo(g, frameTimeline.count);
    pendingGo.current = g;
    if (g.media !== activeId) setActiveId(g.media);
  };
  const timelineReady = Boolean(timeline && active?.summary && timeline.fingerprint === active.summary.fingerprint);
  useEffect(() => {
    const g = pendingGo.current;
    if (g && timelineReady && frameTimeline && g.media === activeId) {
      pendingGo.current = null;
      applyGo(g, frameTimeline.count);
    }
  }, [timelineReady, frameTimeline, activeId]); // eslint-disable-line react-hooks/exhaustive-deps
  const openAnnotation = (a: Annotation) => goTo({ media: a.media, annotation: a.id, jump: true });

  /** Timed interpretation elements on the media on screen, while the brief is open. */
  const interpMarks = useMemo<InterpMark[]>(() => {
    if (panel !== 'briefs' || !openInterp?.value || !activeId) return [];
    return openInterp.value.elements.flatMap((el, index) => (el.media === activeId && el.frames ? [{ index, start: el.frames[0], end: el.frames[1] }] : []));
  }, [panel, openInterp, activeId]);
  /** A brief with the agent's interpretation: in the side panel, or in a tab (inTab). */
  const renderBrief = (b: Brief, inTab: boolean) => (
    <BriefView
      key={b.id}
      brief={b}
      annotations={allAnnotations}
      onEdit={() => openComposer(b)}
      onSend={() => void sendBrief(b.id).then(reloadBriefs)}
      onMarkDone={() => void setBriefStatus(b.id, 'done')}
      onReopen={() => void setBriefStatus(b.id, b.sent_at ? 'sent' : 'draft')}
      onOpenAnnotation={openAnnotation}
      onOpenTab={inTab ? undefined : () => openBriefTab(b.id)}
      onDelete={() => void requestDelete({ kind: 'brief', id: b.id })}
    >
      {activeBrief?.id === b.id && (
        <InterpretationCard
          briefId={b.id}
          briefStatus={b.status}
          interpretation={openInterp?.value ?? null}
          error={openInterp?.error}
          rejected={openInterp?.rejected}
          relativePath={`${INTERPRETATIONS_DIR}/${interpretationFileName(b.id)}`}
          focused={interpFocus}
          onRespond={(feedback) => respondToInterp(b.id, feedback)}
          onJump={(index, el) => {
            setInterpFocus(index);
            if (el.media && el.frames) goTo({ media: el.media, frame: el.frames[0] });
          }}
        />
      )}
    </BriefView>
  );
  const openBriefTab = (id: string) => {
    setActiveBriefId(id);
    openTab(`brief:${id}`);
  };
  /** The active tab when it is a page (a brief or an analysis result) over the preview and timeline. */
  const pageTab = activeTab && !isMediaKey(activeTab) ? activeTab : null;
  const pageBrief = pageTab?.startsWith('brief:') ? (briefs.briefs.find((b) => `brief:${b.id}` === pageTab) ?? null) : null;
  const resultOf = (key: string): AnalysisTask | null => {
    const info = catalog.find((r) => `result:${r.file}` === key);
    return info ? resultTask(info) : (resultTasks[key] ?? null);
  };
  const pageResult = pageTab?.startsWith('result:') ? resultOf(pageTab) : null;
  const pagePieceId = pageTab?.startsWith('piece:') ? pageTab.slice('piece:'.length) : null;
  const pagePiece = pagePieceId ? (pieces.pieces.find((p) => p.id === pagePieceId) ?? null) : null;
  const openPiece = (id: string) => openTab(`piece:${id}`);
  const createPiece = async (template: string) => {
    const piece = await pieces.create(template);
    if (!piece) return;
    openPiece(piece.id);
    setNotice({ intent: 'success', title: t('pieces.created', { id: piece.id }) });
  };
  const tabItems: TabItem[] = tabs.flatMap((key): TabItem[] => {
    if (key.startsWith('brief:')) {
      const b = briefs.briefs.find((x) => `brief:${x.id}` === key);
      const id = key.slice('brief:'.length);
      return [{ key, label: b?.title || id, sub: id, icon: <DocumentText16Regular />, title: b?.title }];
    }
    if (key.startsWith('piece:')) {
      const id = key.slice('piece:'.length);
      const p = pieces.pieces.find((x) => x.id === id);
      return [{ key, label: (p && localize(p.name, settings.language)) || id, sub: id, icon: <MoviesAndTv16Regular />, title: p?.path ?? `templates/${id}` }];
    }
    if (key.startsWith('result:')) {
      const task = resultOf(key);
      return [{ key, label: task ? framesTitle(task, t) : key.split('/').pop()!, sub: task?.meta.media, icon: <Image16Regular />, title: key.slice('result:'.length) }];
    }
    const m = media.find((x) => x.ref.id === key);
    if (!m) return [];
    return [{ key, label: m.ref.label ?? m.absPath.split(/[\\/]/).pop() ?? key, sub: key, icon: m.summary && !m.summary.hasVideo ? <MusicNote216Regular /> : <Video16Regular />, title: m.absPath }];
  });
  const companion = splitWith && splitWith !== activeId ? (media.find((m) => m.ref.id === splitWith) ?? null) : null;
  const timelineHeight = `min(${sizes.timeline}px, calc(100vh - 300px))`;
  const canCompose = Boolean(project && active && frameTimeline);

  // Mirror what is on screen to the main process for MCP (aulve_get_selection), at most every 150 ms.
  const uiState: UiState = {
    mediaId: project ? activeId : null,
    frame: project && activeId ? frame : null,
    selection: sel ? { start: sel.start, end: sel.end } : null,
    selectedAnnotation: selectedAnn,
    activeBrief: activeBriefId,
    panel,
    playing,
    pieceId: project ? pagePieceId : null,
  };
  const uiStateRef = useRef(uiState);
  uiStateRef.current = uiState;
  const uiTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const uiKey = JSON.stringify(uiState);
  useEffect(() => {
    if (uiTimer.current) return;
    uiTimer.current = setTimeout(() => {
      uiTimer.current = null;
      api.ui.report(uiStateRef.current);
    }, 150);
  }, [uiKey]);
  useEffect(() => () => clearTimeout(uiTimer.current ?? undefined), []);

  /** Select an annotation for editing: its range becomes the selection (its edges retime it) and a
   * shape on the picture is ready to move or resize. */
  const selectAnnotation = (item: ResolvedAnnotation) => {
    setSelectedAnn(item.a.id);
    // A range is taken as the selection, ready to be retimed by its edges; a single frame (a shape on
    // one frame) leaves the selection alone: there is nothing to drag, and the person's range stays.
    if (item.start >= 0 && item.end > item.start && activeId) {
      setSelection({ mediaId: activeId, start: item.start, end: item.end });
      setBound({ id: item.a.id, mediaId: activeId, start: item.start, end: item.end });
    }
    if (GEOMETRY_KINDS.includes(item.a.kind)) setTool('select');
    if (item.start >= 0 && (frameRef.current < item.start || frameRef.current > item.end)) {
      setPlaying(false);
      setFrame(item.start);
    }
  };
  const boundItem =
    bound && sel && bound.id === selectedAnn && bound.mediaId === sel.mediaId && bound.start === sel.start && bound.end === sel.end ? (resolved.find((i) => i.a.id === bound.id) ?? null) : null;
  /** An edge of the selection was dragged: when it was an annotation's range, the annotation follows. */
  const onSelectionEdited = (before: Selection, after: Selection) => {
    if (!bound || !frameTimeline || bound.id !== selectedAnn || bound.mediaId !== before.mediaId || bound.start !== before.start || bound.end !== before.end) return;
    const at = after.end > after.start ? `${formatFrame(frameTimeline, after.start)}..${formatFrame(frameTimeline, after.end)}` : formatFrame(frameTimeline, after.start);
    setBound({ ...bound, start: after.start, end: after.end });
    void patchAnnotation(bound.id, { at });
  };
  // The keyboard handler is registered once per media; it reads the latest state and actions here.
  const uiRef = useRef({ tool, selectedAnn, composerOpen: composer !== null, pageOpen: pageTab !== null });
  uiRef.current = { tool, selectedAnn, composerOpen: composer !== null, pageOpen: pageTab !== null };
  const actionsRef = useRef({ addRange, addComment, deleteAnnotation, openComposer });
  actionsRef.current = { addRange, addComment, deleteAnnotation, openComposer };

  // Keyboard: Space play/pause, arrows step one frame (Shift: 10), Up/Down jump between shots (after a scan),
  // [ / ] between beats and Shift+[ / ] between bars (after an audio analysis), Home/End,
  // I/O set the selection's in/out points at the current frame. Annotation
  // tools V/R/P/A/D, M annotates the selection, C adds a note, Del deletes.
  // Esc steps back: drawing tool -> selected annotation -> selection.
  useEffect(() => {
    if (!timeline || !activeId) return;
    const count = timeline.frameCount;
    const mediaId = activeId;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (uiRef.current.composerOpen) return; // the dialog handles its own keys
      if (uiRef.current.pageOpen) return; // a page (brief, result, piece) is in front of the media
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        actionsRef.current.openComposer();
        return;
      }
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
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        const k = e.key.toLowerCase();
        const toolKey = TOOL_KEYS[k];
        if (toolKey) {
          e.preventDefault();
          setTool(toolKey);
          return;
        }
        if (k === 'm' || k === 'c') {
          e.preventDefault();
          if (k === 'm') actionsRef.current.addRange();
          else actionsRef.current.addComment();
          return;
        }
        const selectedId = uiRef.current.selectedAnn;
        if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
          e.preventDefault();
          void actionsRef.current.deleteAnnotation(selectedId);
          return;
        }
      }
      if (e.key === 'Escape') {
        if (uiRef.current.tool !== 'select') setTool('select');
        else if (uiRef.current.selectedAnn) setSelectedAnn(null);
        else setSelection(null);
        return;
      }
      if (['[', ']', '{', '}'].includes(e.key) && audioRef.current && !e.ctrlKey && !e.metaKey && !e.altKey) {
        // Previous / next beat ([ ]) or bar (Shift: { }), from the audio analysis.
        const a = audioRef.current;
        const bars = e.key === '{' || e.key === '}' || e.shiftKey;
        const points = [...new Set((bars ? a.bars : a.beats).flatMap((p) => (p.frame === undefined ? [] : [p.frame])))].sort((x, y) => x - y);
        const f = frameRef.current;
        const forward = e.key === ']' || e.key === '}';
        const target = forward ? points.find((p) => p > f) : points.filter((p) => p < f).at(-1);
        e.preventDefault();
        if (target === undefined) return;
        setPlaying(false);
        setFrame(target);
        return;
      }
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && scanRef.current && !e.ctrlKey && !e.metaKey && !e.altKey) {
        // Previous / next shot start or transition start, from the scan.
        const s = scanRef.current;
        const points = [...new Set([...s.shots.map((x) => x.start), ...s.transitions.map((x) => x.start)])].sort((a, b) => a - b);
        const f = frameRef.current;
        const target = e.key === 'ArrowDown' ? points.find((p) => p > f) : (points.filter((p) => p < f).at(-1) ?? 0);
        e.preventDefault();
        if (target === undefined) return;
        setPlaying(false);
        setFrame(target);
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
  /** A finished render into the media, where it is (renders/), then shown, as an import is. */
  const addRenderToMedia = async (file: string) => {
    const r = await api.media.importFiles([file], 'link');
    if (!r.ok) return setNotice(errorNotice(t, r.error));
    const [added] = r.value.added;
    const [dup] = r.value.duplicates;
    const [failed] = r.value.failed;
    if (added) {
      setNotice({ intent: 'success', title: t('render.added', { id: added.ref.id }) });
      setActiveId(added.ref.id);
    } else if (dup) setNotice({ intent: 'success', title: t('render.inMedia', { id: dup.existingId }) });
    else if (failed) setNotice(errorNotice(t, failed.error));
  };
  const importDropped = async (paths: string[]) => reportImport(await api.media.importFiles(paths, 'link'));
  const urlImported = (report: FetchReport) => {
    setUrlImportOpen(false);
    const [added] = report.added;
    const [duplicate] = report.duplicates;
    if (added) {
      setActiveId(added.ref.id);
      setNotice({ intent: 'success', title: t('fetch.done'), body: `${report.title} → ${added.ref.path}` });
    } else if (duplicate) {
      setActiveId(duplicate.existingId);
      setNotice({ intent: 'warning', title: t('fetch.done'), body: t('fetch.duplicate', { id: duplicate.existingId }) });
    } else {
      reportImport({ ok: true, value: report });
    }
  };
  const toggleLanguage = async () => onSettings(await api.settings.update({ language: settings.language === 'zh-CN' ? 'en' : 'zh-CN' }));
  const toggleTheme = async () => onSettings(await api.settings.update({ theme: settings.theme === 'dark' ? 'light' : 'dark' }));

  return (
    <I18nContext.Provider value={i18n}>
      <FluentProvider theme={settings.theme === 'dark' ? darkTheme : lightTheme} style={{ height: '100%' }}>
        <div className={styles.shell}>
          <TitleBar
            logo={logoUrl}
            settings={settings}
            onSettings={onSettings}
            project={project}
            onResult={handleProjectResult}
            projectSwitcher={<ProjectMenu project={project} recent={settings.recentProjects} onResult={handleProjectResult} />}
            action={
              <Tooltip content={canCompose ? t('cmd.sendToAgentTip') : t('brief.needMedia')} relationship="description">
                <Button appearance="primary" size="small" icon={<Bot20Regular />} disabledFocusable={!canCompose} onClick={() => canCompose && openComposer()} className="aulve-press" data-testid="cmd-send-to-agent">
                  {t('cmd.sendToAgent')}
                  <span className={styles.kbd}>Ctrl+Enter</span>
                </Button>
              </Tooltip>
            }
            onImport={(m) => void importInteractive(m)}
            onImportUrl={() => setUrlImportOpen(true)}
            onCloseTab={project && activeId ? () => closeTab(activeId) : null}
            panel={project ? panel : null}
            onPanel={(v) => setPanel(v)}
            onToggleTheme={() => void toggleTheme()}
            onToggleLanguage={() => void toggleLanguage()}
          />

          <nav className={styles.nav} ref={navRef}>
            {navMark && (
              <span className={styles.navMarker} style={{ translate: `0 ${navMark.y}px`, height: `${navMark.h}px` }} aria-hidden>
                <span key={navMark.n} className={mergeClasses(styles.navMarkerFill, 'aulve-liquid-v')} />
              </span>
            )}
            <NavButton
              icon={<FolderOpen20Regular />}
              label={t('nav.files')}
              active={panel === 'media' && project !== null}
              disabled={!project}
              onClick={() => setPanel((p) => (p === 'media' ? null : 'media'))}
              testId="nav-media"
            />
            <NavButton
              icon={<NoteEdit20Regular />}
              label={t('nav.annotations')}
              active={panel === 'annotations' && project !== null}
              disabled={!project}
              onClick={() => setPanel((p) => (p === 'annotations' ? null : 'annotations'))}
              testId="nav-annotations"
            />
            <NavButton
              icon={<DocumentText20Regular />}
              label={awaiting > 0 ? `${t('nav.briefs')} · ${t('nav.awaiting', { n: String(awaiting) })}` : t('nav.briefs')}
              active={panel === 'briefs' && project !== null}
              disabled={!project}
              onClick={() => setPanel((p) => (p === 'briefs' ? null : 'briefs'))}
              testId="nav-briefs"
              badge={project && awaiting > 0 ? <CounterBadge count={awaiting} size="small" color="brand" className={styles.navBadge} data-testid="nav-briefs-awaiting" /> : null}
            />
            <NavButton
              icon={<MoviesAndTv20Regular />}
              label={t('nav.pieces')}
              active={panel === 'pieces' && project !== null}
              disabled={!project}
              onClick={() => setPanel((p) => (p === 'pieces' ? null : 'pieces'))}
              testId="nav-pieces"
            />
          </nav>

          {project && panel !== null && (
            <div className={styles.panel} style={{ width: panelWidth }}>
              {panel === 'media' ? (
                <>
                  <div className={styles.mediaSection}>
                    <MediaPanel items={media} activeId={activeId} onSelect={selectTab} onImport={(m) => void importInteractive(m)} onImportUrl={() => setUrlImportOpen(true)} onDropFiles={(p) => void importDropped(p)} onCompare={framesTask ? undefined : (other) => void startPictures('compare', { other })} onRemove={(id) => void requestDelete({ kind: 'media', id })} />
                    {engine.phase !== 'ready' && <Caption1 style={{ padding: '8px 12px' }}>{t('media.engineNeeded')}</Caption1>}
                  </div>
                  <FileTree
                    projectDir={project.dir}
                    projectName={project.manifest.name}
                    media={media}
                    activeMediaId={activeId}
                    refreshKey={[project, briefs, allAnnotations.length, catalog.length]}
                    onOpenMedia={selectTab}
                    onAddMedia={(path) => void importDropped([path])}
                    onOpenBrief={openBriefTab}
                    onDelete={(target) => void requestDelete(target)}
                    onOpenFile={(path) => {
                      // An analysis result opens in a tab; anything else in its own program.
                      const info = catalog.find((r) => r.file === path);
                      if (info) return viewResult(info);
                      void api.project.openFile(path).then((r) => {
                        if (!r.ok) setNotice(errorNotice(t, r.error));
                      });
                    }}
                  />
                </>
              ) : panel === 'annotations' ? (
                <AnnotationsView annotations={allAnnotations} media={media} selectedId={selectedAnn} onOpen={openAnnotation} onRemoveTag={(tag) => void removeTagEverywhere(tag)} />
              ) : panel === 'pieces' ? (
                <PiecesPanel pieces={pieces.pieces} templates={pieces.templates} activeId={pagePieceId} onOpen={openPiece} onCreate={(tpl) => void createPiece(tpl)} onDelete={(id) => void requestDelete({ kind: 'piece', id })} />
              ) : (
                <BriefsPanel listing={briefs} activeId={activeBriefId} canCompose={canCompose} onSelect={setActiveBriefId} onNew={() => openComposer()} onDelete={(id) => void requestDelete({ kind: 'brief', id })} />
              )}
              <ResizeHandle edge="right" value={sizes.panel} onChange={(v) => setSize('panel', v)} onReset={() => resetSize('panel')} label={t('layout.resizePanel')} />
            </div>
          )}

          <main className={styles.main}>
            {project && (
              <TabBar
                tabs={tabItems}
                activeId={activeTab}
                onSelect={selectTab}
                onClose={closeTab}
                trailing={
                  <Tooltip content={splitWith ? t('split.closeSplit') : t('split.open')} relationship="label">
                    <Button
                      size="small"
                      appearance={splitWith ? 'subtle' : 'transparent'}
                      icon={<SplitVertical16Regular />}
                      disabled={!splitWith && media.filter((m) => m.status === 'ok' && m.summary?.hasVideo).length < 2}
                      onClick={toggleSplit}
                      aria-pressed={splitWith !== null}
                      data-testid="split-toggle"
                    />
                  </Tooltip>
                }
              />
            )}
            {pageTab && (
              <div className={styles.page} data-testid="tab-page" data-tab={pageTab}>
                {pagePieceId ? (
                  project && pagePiece && !pagePiece.error && pagePiece.format ? (
                    <PiecePane
                      key={pagePiece.id}
                      piece={pagePiece}
                      values={pieces.values(pagePiece)}
                      fileVersion={pieces.fileVersion(pagePiece.id)}
                      active
                      initialFrame={pieceFrames.current.get(pagePiece.id) ?? 0}
                      timelineHeight={timelineHeight}
                      theme={settings.theme}
                      onFrame={(f) => pieceFrames.current.set(pagePiece.id, f)}
                      projectDir={project.dir}
                      flush={() => pieces.flush(pagePiece.id)}
                      onError={(error) => setNotice(errorNotice(t, error))}
                      media={media}
                      onAddMedia={addRenderToMedia}
                      onDeleteRender={(file) => requestDelete({ kind: 'render', file })}
                    />
                  ) : pagePiece?.error ? (
                    <EmptyHint icon={<MoviesAndTv20Regular />} text={`${t('piece.cannotRun')} ${pagePiece.error.message}${pagePiece.error.hint ? ` ${pagePiece.error.hint}` : ''}`} />
                  ) : (
                    <EmptyHint icon={<MoviesAndTv20Regular />} text={t('tabs.missing')} />
                  )
                ) : pageTab.startsWith('brief:') ? (
                  pageBrief ? (
                    <div className={styles.pageInner}>{renderBrief(pageBrief, true)}</div>
                  ) : (
                    <EmptyHint icon={<DocumentText20Regular />} text={t('tabs.missing')} />
                  )
                ) : pageResult ? (
                  <FramesViewer task={pageResult} onClose={() => closeTab(pageTab)} />
                ) : (
                  <EmptyHint icon={<Image16Regular />} text={t('tabs.missing')} />
                )}
              </div>
            )}
            <div className={styles.panes} ref={panesRef} style={pageTab ? { display: 'none' } : undefined}>
            <div className={mergeClasses(styles.focusPane, companion ? styles.focusPaneSplit : undefined)} style={{ order: splitSide === 'left' ? 2 : 0 }} data-testid="focus-pane" data-media={activeId ?? ''}>
            <div className={styles.mainTop}>
              {project && active && timeline ? (
                <Preview
                  item={active}
                  timelineFile={timeline}
                  frame={frame}
                  playing={playing}
                  onFrame={setFrame}
                  onPlayingChange={setPlaying}
                  headerExtra={
                    <>
                      <span className={styles.spacer} />
                      <Toolbar
                        size="small"
                        className={styles.headerGroup}
                        checkedValues={{ tool: [tool] }}
                        onCheckedValueChange={(_e, d) => d.checkedItems[0] && setTool(d.checkedItems[0] as Tool)}
                        aria-label={t('ann.title')}
                      >
                        {TOOLS.map(([name, icon, label]) => (
                          <Tooltip key={name} content={t(label)} relationship="label">
                            <ToolbarRadioButton name="tool" value={name} icon={icon} appearance="subtle" data-testid={`tool-${name}`} />
                          </Tooltip>
                        ))}
                      </Toolbar>
                    </>
                  }
                  renderOverlay={(rect) => (
                    <AnnotationLayer
                      rect={rect}
                      items={visible}
                      selectedId={selectedAnn}
                      tool={tool}
                      interactive={!playing}
                      onSelect={(id) => {
                        const item = id ? resolved.find((i) => i.a.id === id) : undefined;
                        if (item) selectAnnotation(item);
                        else setSelectedAnn(id);
                      }}
                      onCreate={onDraw}
                      onGeometry={(id, geometry) => void patchAnnotation(id, { geometry })}
                      ping={ping}
                    />
                  )}
                />
              ) : (
                <section className={styles.pane}>
                  {project && (
                    <div className={styles.paneHeader}>
                      <Caption1>{t('preview.title')}</Caption1>
                    </div>
                  )}
                  <div className={styles.paneBody}>
                    {!project ? (
                      <Welcome settings={settings} onResult={handleProjectResult} onSettings={onSettings} />
                    ) : active?.summary && !active.summary.hasVideo ? (
                      <Body1>{t('preview.audioOnly')}</Body1>
                    ) : (
                      <EmptyHint icon={<Video20Regular />} text={t('preview.noMedia')} />
                    )}
                  </div>
                </section>
              )}
            </div>
            {project && (
              <div className={styles.mainBottom} style={{ height: timelineHeight }}>
                <ResizeHandle edge="top" value={sizes.timeline} onChange={(v) => setSize('timeline', v)} onReset={() => resetSize('timeline')} label={t('layout.resizeTimeline')} />
                {active && timeline ? (
                  <TimelineView
                    mediaId={active.ref.id}
                    onAnchors={(v) => setAnchor(active.ref.id, v)}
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
                    onSelectionEdited={onSelectionEdited}
                    selectionColor={boundItem ? markColor(boundItem.a) : null}
                    annotations={resolved}
                    selectedAnnotation={selectedAnn}
                    onSelectAnnotation={selectAnnotation}
                    interpretation={interpMarks}
                    focusedInterp={interpFocus}
                    theme={settings.theme}
                    onSelectInterpretation={(m) => {
                      setInterpFocus(m.index);
                      setPlaying(false);
                      setFrame(m.start);
                    }}
                    scan={scan}
                    scanTask={scanTask}
                    scanShown={scanShown}
                    onScan={() => void startAnalysis('scan')}
                    onToggleScan={() => setScanShown((v) => !v)}
                    audio={active.summary?.hasAudio ? audio : null}
                    audioTask={audioTask}
                    audioShown={audioShown}
                    onAudio={active.summary?.hasAudio ? () => void startAnalysis('audio') : undefined}
                    onToggleAudio={() => setAudioShown((v) => !v)}
                    sync={active.summary?.hasAudio && active.summary.hasVideo ? sync : null}
                    syncTask={syncTask}
                    syncShown={syncShown}
                    onSync={active.summary?.hasAudio && active.summary.hasVideo ? () => void startAnalysis('sync') : undefined}
                    onToggleSync={() => setSyncShown((v) => !v)}
                    track={trackSpans}
                    trackShown={trackShown}
                    framesTask={framesTask?.kind === 'frames' ? framesTask : null}
                    onFrames={active.summary?.hasVideo ? (range) => void startPictures('frames', range ? { start: range.start, end: range.end } : {}) : undefined}
                  />
                ) : (
                  <section className={styles.pane}>
                    <div className={styles.paneHeader}>
                      <Caption1>{t('timeline.title')}</Caption1>
                    </div>
                    <div className={styles.paneBody}>
                      <Body1>{t('timeline.noMedia')}</Body1>
                    </div>
                  </section>
                )}
              </div>
            )}
            </div>
            {companion && (
              <CompanionPane
                key={companion.ref.id}
                item={companion}
                annotations={allAnnotations}
                initialFrame={tabView.current.get(companion.ref.id)?.frame ?? 0}
                timelineHeight={timelineHeight}
                theme={settings.theme}
                className={styles.companion}
                onFocus={(f) => {
                  companionFrame.current = f;
                  selectTab(companion.ref.id);
                }}
                onClose={() => setSplitWith(null)}
                onOpenAnnotation={openAnnotation}
                onAnchors={(v) => setAnchor(companion.ref.id, v)}
                onFrame={(f) => {
                  companionFrame.current = f;
                }}
              />
            )}
            {companion && activeId && <SplitLinks container={panesRef} panes={[activeId, companion.ref.id]} anchors={anchors} annotations={allAnnotations} />}
            </div>
          </main>

          {/* Without a project the welcome page takes the room, unless the engine needs explaining. */}
          {(project || engine.phase === 'error') && (
            <Inspector
              project={project}
              media={active}
              engine={engine}
              logs={logs}
              width={inspectorWidth}
              analysis={
                active
                  ? {
                      count: activeResults.length,
                      node: <AnalysisPanel
                          results={activeResults}
                          shown={laneShown}
                          onToggle={toggleLane}
                          onSeek={(m, f) => goTo({ media: m, frame: f })}
                          onView={viewResult}
                          media={activeId}
                          onStyle={active?.summary?.hasVideo ? () => void startStyle() : undefined}
                          styleRunning={styleTask !== null}
                        />,
                    }
                  : undefined
              }
              handle={<ResizeHandle edge="left" value={sizes.inspector} onChange={(v) => setSize('inspector', v)} onReset={() => resetSize('inspector')} label={t('layout.resizeInspector')} />}
              top={
                // A brief open in a tab is not shown twice: the panel goes back to the media's annotations.
                pagePiece && !pagePiece.error ? (
                  <ParamPanel
                    piece={pagePiece}
                    values={pieces.values(pagePiece)}
                    media={media}
                    onValue={(key, value) => pieces.setValue(pagePiece.id, key, value)}
                    onReset={(key) => pieces.reset(pagePiece.id, key)}
                    onFormat={(patch) => pieces.setFormat(pagePiece.id, patch)}
                    audio={pieces.audio(pagePiece)}
                    onAudio={(audio) => pieces.setAudio(pagePiece.id, audio)}
                    history={{
                      beforeRestore: () => pieces.flush(pagePiece.id),
                      onRestored: (step) => setNotice({ intent: 'success', title: t('hist.restored', { n: String(step.from ?? ''), m: String(step.n) }) }),
                      onError: (error) => setNotice(errorNotice(t, error)),
                    }}
                  />
                ) : panel === 'briefs' && activeBrief && pageTab !== `brief:${activeBrief.id}` ? (
                  renderBrief(activeBrief, false)
                ) : active && frameTimeline ? (
                  <AnnotationPanel
                    mediaId={active.ref.id}
                    items={resolved}
                    selectedId={selectedAnn}
                    noteFocus={noteFocus}
                    onNoteFocused={() => setNoteFocus(null)}
                    hasSelection={sel !== null}
                    onSelect={selectAnnotation}
                    onAddRange={addRange}
                    onAddComment={addComment}
                    onPatch={(id, patch) => void patchAnnotation(id, patch)}
                    onRetime={retime}
                    onDelete={(id) => void deleteAnnotation(id)}
                    all={allAnnotations}
                    onOpenTarget={(target) => {
                      const a = allAnnotations.find((y) => y.id === target.id);
                      if (a) openAnnotation(a);
                    }}
                    onTrack={
                      active.summary?.hasVideo && !framesTask
                        ? (item) => {
                            const g = item.a.geometry!;
                            const last = (active.summary?.frameCount ?? item.end + 1) - 1;
                            const end = item.end > item.start ? item.end : Math.min(last, item.start + MAX_TRACK_FRAMES - 1);
                            void startPictures('track', { box: [g.x, g.y, g.w, g.h], start: item.start, end: Math.min(end, item.start + MAX_TRACK_FRAMES - 1) });
                          }
                        : undefined
                    }
                  />
                ) : null
              }
            />
          )}

          <footer className={styles.status}>
            <EngineStatus engine={engine} />
            <McpStatus />
            <TaskStatus projectDir={project?.dir ?? null} onView={openResult} />
          </footer>

          {/* Notices sit over the preview column only, so they never cover the panels or the inspector. */}
          {notice && (
            <div className={styles.toast} data-testid="notice" data-intent={notice.intent}>
              <MessageBar intent={notice.intent} layout="multiline">
                <MessageBarBody>
                  <MessageBarTitle>{notice.title}</MessageBarTitle>
                  <span style={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{notice.body}</span>
                  {notice.code && (
                    <>
                      <br />
                      <Caption1 className={styles.mono}>{notice.code}</Caption1>
                    </>
                  )}
                </MessageBarBody>
                <MessageBarActions containerAction={<Button appearance="transparent" aria-label={t('error.dismiss')} icon={<Dismiss16Regular />} onClick={() => setNotice(null)} />}>
                  {notice.action && (
                    <Button size="small" onClick={notice.action.run} data-testid="notice-action">
                      {notice.action.label}
                    </Button>
                  )}
                </MessageBarActions>
              </MessageBar>
            </div>
          )}
        </div>

        {composer && (
          <BriefComposer
            init={composer.init}
            sources={composer.sources}
            onCancel={() => setComposer(null)}
            onSubmit={(input, send) => submitBrief(input, send, composer.init.id)}
          />
        )}
        {project && <UrlImportDialog open={urlImportOpen} engineReady={engine.phase === 'ready'} onClose={() => setUrlImportOpen(false)} onDone={urlImported} />}
        {deleting && <DeleteDialog key={JSON.stringify(deleting.plan.target)} plan={deleting.plan} busy={deleting.busy} onConfirm={(deleteFile) => void confirmDelete(deleteFile)} onCancel={() => endDelete(null)} />}

      </FluentProvider>
    </I18nContext.Provider>
  );
}

function NavButton({
  icon,
  label,
  active,
  disabled,
  onClick,
  testId,
  badge,
}: {
  icon: ReactElement;
  label: string;
  active: boolean;
  disabled: boolean;
  onClick: () => void;
  testId: string;
  badge?: ReactNode;
}) {
  const styles = useShellStyles();
  return (
    <div className={mergeClasses(styles.navSlot, active && styles.navSlotActive)} data-nav-active={active ? 'true' : undefined}>
      <Tooltip content={label} relationship="label" positioning="after">
        <Button
          appearance="subtle"
          size="large"
          icon={icon}
          disabled={disabled}
          aria-pressed={active}
          className={mergeClasses(styles.navButton, active && styles.navActive, 'aulve-press')}
          onClick={onClick}
          data-testid={testId}
        />
      </Tooltip>
      {badge}
    </div>
  );
}

/** The open project's name; its menu creates, opens and reveals projects. */
function ProjectMenu({ project, recent, onResult }: { project: OpenProject | null; recent: string[]; onResult: (p: Promise<Result<OpenProject> | null>) => Promise<void> }) {
  const styles = useShellStyles();
  const { t } = useI18n();
  const others = recent.filter((dir) => dir !== project?.dir).slice(0, 6);
  return (
    <Menu positioning="below-start">
      <MenuTrigger disableButtonEnhancement>
        <MenuButton appearance="subtle" size="small" icon={<Folder20Regular />} className={styles.projectButton} data-testid="project-menu">
          <span className={styles.projectName}>{project ? project.manifest.name : t('cmd.project')}</span>
        </MenuButton>
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          <MenuItem icon={<FolderAdd20Regular />} onClick={() => void onResult(api.project.createInteractive())}>
            {t('cmd.newProject')}
          </MenuItem>
          <MenuItem icon={<FolderOpen20Regular />} onClick={() => void onResult(api.project.openInteractive())}>
            {t('cmd.openProject')}
          </MenuItem>
          {project && (
            <MenuItem icon={<Folder20Regular />} onClick={() => void api.project.reveal(project.dir)}>
              {t('inspector.reveal')}
            </MenuItem>
          )}
          {others.length > 0 && (
            <>
              <MenuDivider />
              <MenuGroup>
                <MenuGroupHeader>{t('welcome.recent')}</MenuGroupHeader>
                {others.map((dir) => (
                  <MenuItem key={dir} title={dir} onClick={() => void onResult(api.project.open(dir))}>
                    {folderName(dir)}
                  </MenuItem>
                ))}
              </MenuGroup>
            </>
          )}
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

function EmptyHint({ icon, text }: { icon: ReactElement; text: string }) {
  const styles = useShellStyles();
  return (
    <div className={styles.empty} style={{ border: 'none' }}>
      <span className={styles.emptyIcon}>{icon}</span>
      <Body1>{text}</Body1>
    </div>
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
