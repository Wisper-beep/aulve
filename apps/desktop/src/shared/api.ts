/**
 * Types shared by the main process, the preload bridge and the renderer.
 * Only plain JSON-serializable data crosses the IPC boundary.
 */
import type {
  Annotation,
  AnnotationPatch,
  AulveErrorInfo,
  Brief,
  BriefPatch,
  BriefStatus,
  Interpretation,
  LocalizedText,
  MediaRef,
  NewAnnotation,
  NewBrief,
  NewFeedback,
  ParamDef,
  ParamValue,
  PeaksFile,
  PieceAudio,
  PieceAudioInput,
  PieceFormat,
  ProjectManifest,
  RenderOptionsInput,
  TimelineFile,
} from '@aulve/core';

export type { Annotation, AnnotationPatch, Brief, BriefPatch, Interpretation, NewAnnotation, NewBrief, NewFeedback };

/**
 * Something to delete. `path` (project-relative, from the file tree) resolves to media, a brief, a
 * piece or a render when it is one of those, else it is a plain file or folder.
 */
export type DeleteTarget =
  | { kind: 'media'; id: string }
  | { kind: 'brief'; id: string }
  | { kind: 'piece'; id: string }
  /** A finished render: its video, .render.json and checks (project-relative, renders/<file>). */
  | { kind: 'render'; file: string }
  | { kind: 'path'; path: string };

/** What a deletion takes with it and what stays, for the person to confirm. */
export interface DeletePlan {
  /** Resolved: a path that is media, a brief, a piece or a render says so. */
  target: DeleteTarget;
  /** The media's label, the brief's title, the piece's id, a file name. */
  name: string;
  /**
   * It cannot be deleted here: `protected` (aulve.json, Aulve's folders, files the panels manage),
   * `rendering` (a render of the piece is queued or running), `media-inside` (a folder holding
   * media of the project: remove those first).
   */
  blocked?: { code: 'protected' | 'rendering' | 'media-inside'; media?: string[] };
  /** Media (or the media a render was added as): its annotations, which go with it. */
  annotations?: number;
  /** Media: links to it from annotations of other media, which go too. */
  links?: number;
  /** Media: briefs that use it (kept as they are). */
  briefs?: string[];
  /** Media: pieces whose sounds use it (the sounds stay and show as missing). */
  pieces?: string[];
  /**
   * Media: its file. `inside` the project folder it can go to the recycle bin too (`byDefault`:
   * checked at first); a file outside is never touched.
   */
  file?: { path: string; inside: boolean; byDefault: boolean };
  /** Brief: its status (a sent one may be in an agent's hands) and whether an interpretation goes with it. */
  status?: BriefStatus;
  interpretation?: boolean;
  /** Piece: its finished renders (kept). */
  renders?: number;
  /** Render: the media it was added as (removed with it). */
  media?: string;
  /** A folder: the files in it. */
  files?: number;
}

export interface DeleteOptions {
  /** Media: also send its file (inside the project) to the recycle bin. */
  deleteFile?: boolean;
}

export interface DeleteDone {
  /** The deletion, for `undo`. */
  op: string;
  target: DeleteTarget;
  /** Media removed (or, after an undo, back). */
  media: string[];
}

/** The current interpretation, and why the agent's latest direct write to the file was not taken, if it was not. */
export interface InterpretationView {
  interpretation: Interpretation | null;
  rejected?: AulveErrorInfo;
}

export interface BriefListing {
  briefs: Brief[];
  /** Brief files that could not be read; they are left untouched. */
  problems: Array<{ file: string; message: string }>;
}

export interface SentBrief {
  brief: Brief;
  /** The guidance text that was copied to the clipboard. */
  guidance: string;
  /** Absolute path of the brief file. */
  path: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: AulveErrorInfo };

/**
 * A piece: a template folder in the project, templates/<id>/ (docs/01-DESIGN.md section 9.2).
 * A piece that cannot run (no or a broken template.json) has `error` and no template fields.
 */
export interface PieceView {
  id: string;
  /** Project-relative folder: templates/<id>. */
  path: string;
  template?: string;
  name?: LocalizedText;
  description?: LocalizedText;
  /** The page, relative to the folder. */
  entry?: string;
  format?: PieceFormat;
  params?: ParamDef[];
  /** Every parameter's value (the default where params.json has none or a wrong one). */
  values?: Record<string, ParamValue>;
  /** The piece's sounds and loudness (section 9.4). */
  audio?: PieceAudio;
  /** What was wrong in params.json; the piece still runs, with defaults there. */
  issues: string[];
  error?: AulveErrorInfo;
}

export interface PieceParamsPatch {
  values?: Record<string, unknown>;
  format?: Partial<PieceFormat>;
  /** Keys to set back to the template's default. */
  reset?: string[];
  /** The piece's sounds and loudness, as a whole (replaces what params.json has). */
  audio?: PieceAudioInput;
}

/** A template that comes with Aulve. */
export interface TemplateInfo {
  template: string;
  name: LocalizedText;
  description?: LocalizedText;
  format: PieceFormat;
  paramCount: number;
}

/** Who made a step of a piece's history: the person, an agent (MCP), a change seen in the files, Aulve itself (the state it first saw). */
export type HistoryStepBy = 'person' | 'agent' | 'file' | 'aulve';
/** The first state seen, the piece made, parameters changed, other files changed, a step restored. */
export type HistoryStepKind = 'baseline' | 'create' | 'params' | 'files' | 'restore';

/** One step of a piece's edit history (section 9.5). */
export interface HistoryStepInfo {
  n: number;
  at: string;
  by: HistoryStepBy;
  /** The MCP client, for an agent's step. */
  client?: string;
  /** The brief the change was made for. */
  brief?: string;
  kind: HistoryStepKind;
  /** The step a restore went back to. */
  from?: number;
  /** Against the step before: parameter values, format, sound, other files of the piece. */
  changes: { values: string[]; format: boolean; audio: boolean; files: string[] };
  /** Files the piece had at this step. */
  files: number;
}

/** A line of a file's differences: unchanged, removed, added, or "…" between far apart changes. */
export interface HistoryDiffLine {
  op: ' ' | '-' | '+' | '@';
  text: string;
}

/** Differences from step a to step b. A value absent on a side is the template's default there. */
export interface HistoryDiff {
  a: number;
  b: number;
  values: Array<{ key: string; before?: unknown; after?: unknown }>;
  format: { before: unknown; after: unknown } | null;
  audio: { before: unknown; after: unknown } | null;
  files: Array<{ path: string; change: 'added' | 'removed' | 'changed'; lines?: HistoryDiffLine[]; binary?: boolean; tooLarge?: boolean }>;
}

/** Files of a piece changed outside the app: only params.json (`params`) or anything else (`files`). */
export interface PieceChange {
  /** null when the platform did not say which piece. */
  id: string | null;
  kind: 'params' | 'files';
}

export type Language = 'zh-CN' | 'en';
export type ThemeName = 'dark' | 'light';

export interface Settings {
  language: Language;
  theme: ThemeName;
  recentProjects: string[];
  engine: {
    /** Passed to uv as UV_PYTHON_INSTALL_MIRROR (e.g. a mirror of python-build-standalone). */
    pythonInstallMirror?: string;
    /** Passed to uv as UV_DEFAULT_INDEX (a PyPI mirror). */
    defaultIndex?: string;
  };
  /** The local MCP server (docs/01-DESIGN.md section 8). The token lives in its own file, not here. */
  mcp: {
    enabled: boolean;
    port: number;
  };
  /** Detail of the run log: standard, or verbose (debug entries, full MCP arguments). */
  logging: { detail: 'standard' | 'verbose' };
  /** The activity history in each project's .aulve/activity (on unless turned off). */
  activity: { enabled: boolean };
  /** Interface motion: follow the system's reduced-motion setting, or always reduce it. */
  motion: 'system' | 'reduced';
}

export type SettingsPatch = Partial<Pick<Settings, 'language' | 'theme' | 'motion'>> & {
  engine?: Settings['engine'];
  mcp?: Partial<Settings['mcp']>;
  logging?: Partial<Settings['logging']>;
  activity?: Partial<Settings['activity']>;
};

/** What the window shows, mirrored to the main process so agents can ask for it over MCP. */
export interface UiState {
  mediaId: string | null;
  /** Current frame of the active media. */
  frame: number | null;
  /** Timeline selection on the active media, both ends included. */
  selection: { start: number; end: number } | null;
  selectedAnnotation: string | null;
  /** The brief open in the briefs panel. */
  activeBrief: string | null;
  panel: SidePanel | null;
  playing: boolean;
  /** The piece open in a tab. */
  pieceId?: string | null;
}

export type McpPhase = 'off' | 'starting' | 'listening' | 'error';

export interface McpState {
  phase: McpPhase;
  enabled: boolean;
  /** `http://127.0.0.1:<port>/mcp` while listening. */
  url?: string;
  port?: number;
  error?: AulveErrorInfo;
  /** The client that last connected (from its initialize request) and when it last called. */
  client?: { name: string; version?: string; lastCallAt: string };
  /** Tool calls since the app started. */
  calls: number;
}

/** `claude-code`: a `claude mcp add` command; `json`: an `mcpServers` entry for other clients. */
export type McpSetupKind = 'claude-code' | 'json';

export interface AppInfo {
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  arch: string;
  packaged: boolean;
  userData: string;
}

export interface OpenProject {
  dir: string;
  manifest: ProjectManifest;
}

export type ImportMode = 'link' | 'copy';

/** What the app knows about one media file of the project. */
/** One entry of the project folder in the file view; `path` is project-relative with "/". */
export interface ProjectEntry {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  size?: number;
}

export interface MediaItem {
  ref: MediaRef;
  /** Absolute path on this machine. */
  absPath: string;
  /** `missing`: the file is not at its path; `unanalyzed`: no probe/timeline cache yet. */
  status: 'ok' | 'missing' | 'unanalyzed';
  summary?: MediaSummary;
}

export interface MediaSummary {
  fingerprint: string;
  format: string;
  /** Seconds as [num, den]. */
  duration: [number, number] | null;
  hasVideo: boolean;
  hasAudio: boolean;
  width?: number;
  height?: number;
  codec?: string;
  frameCount?: number;
  nominalFps?: [number, number] | null;
  vfr?: boolean;
}

export interface ImportReport {
  added: MediaItem[];
  /** Files that were already in the project (same fingerprint). */
  duplicates: { file: string; existingId: string }[];
  failed: { file: string; error: AulveErrorInfo }[];
}

/** Download a video from a web page link (media.fetchUrl). */
export interface FetchOptions {
  url: string;
  /** Highest video height; `null` for no limit. */
  maxHeight: number | null;
  /** e.g. http://127.0.0.1:7890; empty or missing uses the system proxy. */
  proxy?: string;
}

export interface FetchProgress {
  phase: 'resolving' | 'downloading' | 'merging' | 'importing';
  title?: string;
  /** Bytes so far and expected (null when the site does not say). */
  downloaded?: number;
  total?: number | null;
  /** Bytes per second and seconds left, when known. */
  speed?: number | null;
  eta?: number | null;
  /** Video and audio often come as separate streams. */
  part?: number;
  parts?: number;
}

export interface FetchReport extends ImportReport {
  title: string;
  /** yt-dlp extractor name, e.g. Youtube, BiliBili, Generic. */
  site: string | null;
  url: string;
}

export type AnalysisTaskState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/**
 * A current analysis result of a media (the newest cache file of its request), as the analysis panel,
 * the brief composer and aulve_list_analysis show it.
 */
export interface AnalysisResultInfo {
  media: string;
  kind: string;
  /** The request: the kind, plus a parameter hash when the parameters are not the defaults. */
  stem: string;
  /** The result file, relative to the project folder (forward slashes). */
  file: string;
  /** The same file through the MCP server. */
  uri: string;
  version: number;
  fingerprint: string;
  params: Record<string, unknown>;
  summary: Record<string, unknown>;
  /** Images: name -> path relative to the project folder. */
  images: Record<string, string>;
  /** The frames it covers when not the whole media. */
  range: { start: number; end: number; at: string } | null;
  /** compare: the replica's media id. */
  other?: string;
  /** One line for people and agents (English). */
  line: string;
  /** When the file was written (ms since 1970). */
  writtenAt: number;
}

/** Which runs a diagnostics package covers: this run, the run before it (after a crash), or a time span. */
export type ExportRange = 'current' | 'previous' | '24h' | '7d';

/** One file a diagnostics package can contain, redacted; the person picks which go out. */
export interface ExportItem {
  id: string;
  /** Path inside the package. */
  path: string;
  /** notes, system and logs are ticked at first; the project's own content is not. */
  group: 'notes' | 'system' | 'logs' | 'activity' | 'project' | 'analysis' | 'images';
  bytes: number;
  /** Ticked at first. */
  included: boolean;
  binary: boolean;
}

/** A diagnostics package gathered and waiting for the person to look through it (diagnostics/export.ts). */
export interface PreparedExport {
  id: string;
  /** Suggested zip name. */
  name: string;
  range: ExportRange;
  /** The time span covered (ISO); null when there is no earlier run. */
  from: string | null;
  to: string;
  items: ExportItem[];
  /** What was left out while gathering (too large, unreadable, the project folder gone). */
  skipped: string[];
}

export type ExportPreview = { kind: 'text'; text: string; truncated: boolean } | { kind: 'image'; dataUrl: string };

/** A background analysis in the engine (engine/src/aulve_engine/tasks.py `Task.snapshot`). */
export interface AnalysisTask {
  taskId: string;
  kind: string;
  /** Human label of the kind, e.g. "Cuts and motion". */
  title: string;
  /** Every parameter, defaults included. */
  params: Record<string, unknown>;
  /** Set by the app: project folder, media id, who started it. */
  meta: { project?: string; media?: string; /** Renders: the piece. */ piece?: string; source?: 'app' | 'agent'; /** Renders by an agent: the brief. */ brief?: string };
  state: AnalysisTaskState;
  progress: { fraction: number | null; message: string | null };
  /** Done straight from an earlier result with the same media content and parameters. */
  cached: boolean;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** When done: a short summary, the result file (summary first, then the detail) and extra files. */
  result?: { summary: Record<string, unknown>; file: string; files: Record<string, string> };
  error?: AulveErrorInfo;
}

/** What the window draws from a scan result (engine/src/aulve_engine/analyses/scan.py). */
export interface ScanResult {
  frames: number;
  cuts: Array<{ frame: number; at: string; score: number }>;
  transitions: Array<{ kind: 'dissolve' | 'fade' | 'black'; start: number; end: number; at: string }>;
  flashes: Array<{ start: number; end: number; at: string }>;
  shots: Array<{ index: number; start: number; end: number; motion: number }>;
  motionPeaks: Array<{ frame: number; at: string; energy: number }>;
  markers: Record<string, number>;
  motion: { values: number[]; p95: number; max: number };
}

/** A point of the audio result on the media clock; `frame`/`at` are the frame on screen then (absent without video). */
export interface AudioPoint {
  ms: number;
  frame?: number;
  at?: string;
}

/** The engine's `audio` result (schema aulve.audio/1). Unknown tempo or bars are null, never guessed. */
export interface AudioResult {
  durationMs: number;
  audioStartMs: number;
  tempo: {
    bpm: number | null;
    coarseBpm: number | null;
    confidence: number;
    clarity: number;
    support: number;
    candidates: Array<{ bpm: number; strength: number }>;
    reason?: string;
  };
  beats: Array<AudioPoint & { index: number; strength: number; snapped: boolean }>;
  downbeats: { beatsPerBar: number | null; confidence: number; firstDownbeat?: number | null; reason?: string };
  bars: Array<AudioPoint & { index: number; beat: number }>;
  /** strength: the onset envelope (0-1); attackDb: how loud the sound that starts there is (dBFS). */
  onsets: Array<AudioPoint & { strength: number; attackDb: number }>;
  loudness:
    | { integrated: number | null; range: number | null; truePeakDb: number | null; stepMs: number; startMs: number; momentary: number[]; shortTerm: number[] }
    | { error: string };
  onsetEnvelope: { stepMs: number; startMs: number; values: number[] };
  markers: Record<string, number>;
  summary: { bpm: number | null; beats: number; bars: number; beatsPerBar: number | null; onsets: number; loudness: number | null; truePeakDb: number | null };
}

/** A picture event of the sync report and the sound that goes with it (engine/src/aulve_engine/analyses/sync.py). */
export interface SyncEvent {
  index: number;
  kind: 'cut' | 'flash' | 'jump';
  name: string;
  frame: number;
  ms: number;
  at: string;
  frameMs: number;
  /** The nearest loud onset within the window; offsets are sound time minus picture time (positive: sound late). */
  sound: { ms: number; frame?: number; at?: string; onset: number; attackDb: number; offsetMs: number; offsetFrames: number } | null;
  ambiguous: boolean;
  flagged: boolean;
  alternatives?: Array<{ ms: number; offsetMs: number; attackDb: number }>;
  beat?: { index: number; ms: number; offsetMs: number; offsetFrames: number; onBeat: boolean; bar?: number };
}

/** The engine's `sync` result (schema aulve.sync/1). */
export interface SyncResult {
  frames: number;
  tempo: { bpm: number | null };
  events: SyncEvent[];
  markers: Record<string, number>;
  summary: {
    events: number;
    measured: number;
    ambiguous: number;
    unmatched: number;
    flagged: number;
    medianOffsetMs: number | null;
    medianOffsetFrames: number | null;
    medianAbsOffsetFrames: number | null;
    maxAbsOffsetFrames: number | null;
    worst: string | null;
    systematicOffsetMs: number | null;
    cutsOnBeat: number | null;
  };
}

export interface AnalysisRequest {
  media: string;
  kind: string;
  params?: Record<string, unknown>;
}

export type MediaTimeline = TimelineFile;

export interface MediaPeaks {
  header: PeaksFile;
  /** int8 [min, max] pairs, PEAKS_PER_SECOND-ish per second (see header.samplesPerPeak). */
  data: Uint8Array;
}

/** A frame range on one media, both ends included. */
/** What the left side bar shows (the activity bar picks it). */
export type SidePanel = 'media' | 'annotations' | 'briefs' | 'pieces';

export interface Selection {
  mediaId: string;
  start: number;
  end: number;
}

export interface EngineHealth {
  ok: boolean;
  engine: string;
  version: string;
  protocol: number;
  python: string;
  implementation: string;
  platform: string;
  machine: string;
  executable: string;
  pid: number;
}

export type EnginePhase = 'idle' | 'locating-uv' | 'preparing' | 'starting' | 'ready' | 'error' | 'stopped';

export interface EngineState {
  phase: EnginePhase;
  /** Short progress text, e.g. the last uv output line while preparing. */
  detail?: string;
  health?: EngineHealth;
  error?: AulveErrorInfo;
  /** Milliseconds since the bootstrap started, set once ready. */
  startupMs?: number;
}

export interface LogLine {
  /** Unix epoch milliseconds. */
  t: number;
  source: 'app' | 'uv' | 'engine';
  text: string;
}

/** API exposed on `window.aulve` by the preload script. */
export interface AulveApi {
  app: {
    info(): Promise<AppInfo>;
  };
  /** The run log, the activity history and the diagnostics package (docs/01-DESIGN.md section 8.5). */
  diagnostics: {
    /** Gather the logs of a range (and, unticked, the open project's records), redacted, for review. */
    prepareExport(range: ExportRange): Promise<Result<PreparedExport>>;
    previewExport(exportId: string, itemId: string): Promise<Result<ExportPreview>>;
    /** Ask where to save and write the files kept as a zip; null if the person cancelled. */
    saveExport(exportId: string, included: string[]): Promise<Result<{ path: string; files: number; bytes: number } | null>>;
    revealLogs(): Promise<void>;
    /** Remove the open project's activity history. */
    clearActivity(): Promise<Result<null>>;
  };
  settings: {
    get(): Promise<Settings>;
    update(patch: SettingsPatch): Promise<Settings>;
  };
  project: {
    /** Ask for an empty folder and create a project in it. `null` if the user cancelled. */
    createInteractive(): Promise<Result<OpenProject> | null>;
    /** Ask for a project folder and open it. `null` if the user cancelled. */
    openInteractive(): Promise<Result<OpenProject> | null>;
    open(dir: string): Promise<Result<OpenProject>>;
    current(): Promise<OpenProject | null>;
    reveal(dir: string): Promise<void>;
    /** One folder of the open project (project-relative, "" for the root), hidden entries left out. */
    listDir(path: string): Promise<Result<ProjectEntry[]>>;
    /** Open a file of the open project with the system's default app. */
    openFile(path: string): Promise<Result<void>>;
    /** Show a file of the open project in the system's file manager. */
    revealFile(path: string): Promise<Result<void>>;
    forgetRecent(dir: string): Promise<Settings>;
    /** Fires when the open project changes (opened, media imported, files edited). */
    onChanged(listener: (project: OpenProject | null) => void): () => void;
  };
  media: {
    /** Ask for media files and import them into the current project. `null` if the user cancelled. */
    importInteractive(mode: ImportMode): Promise<Result<ImportReport> | null>;
    /** Import the given files (drag and drop). */
    importFiles(paths: string[], mode: ImportMode): Promise<Result<ImportReport>>;
    /** Absolute path of a dropped File (Electron webUtils). */
    pathForFile(file: File): string;
    list(): Promise<Result<MediaItem[]>>;
    timeline(id: string): Promise<Result<MediaTimeline>>;
    /** Waveform peaks; `null` value when the media has no audio. */
    peaks(id: string): Promise<Result<MediaPeaks | null>>;
    /** Download a video from a web page link into media/ and import it (needs the network). One at a time. */
    fetchUrl(options: FetchOptions): Promise<Result<FetchReport>>;
    /** Stop the running download; its fetchUrl call resolves with E_FETCH_CANCELLED. */
    cancelFetch(): Promise<void>;
    onFetchProgress(listener: (p: FetchProgress) => void): () => void;
  };
  analysis: {
    /** Tasks of the open project, oldest first. */
    list(): Promise<AnalysisTask[]>;
    start(request: AnalysisRequest): Promise<Result<AnalysisTask>>;
    cancel(taskId: string): Promise<Result<AnalysisTask>>;
    /** The cached result of `kind` (default parameters) for a media of the open project, or null. */
    result(mediaId: string, kind: string): Promise<Record<string, unknown> | null>;
    /** An image a finished task of the open project wrote (`result.files[name]`), as a data URL, or null. */
    image(taskId: string, name: string): Promise<string | null>;
    /** The current analysis results of a media (or of every media), newest first. */
    catalog(mediaId?: string): Promise<AnalysisResultInfo[]>;
    /** A result file of the open project (path relative to the project folder), parsed, or null. */
    read(file: string): Promise<Record<string, unknown> | null>;
    /** An image a result file names (`files[name]`), as a data URL, or null. */
    resultImage(file: string, name: string): Promise<string | null>;
    /** Every change of a task (started, progress, finished), from the app or an agent. */
    onTask(listener: (task: AnalysisTask) => void): () => void;
  };
  engine: {
    state(): Promise<EngineState>;
    logs(): Promise<LogLine[]>;
    restart(): Promise<void>;
    onState(listener: (state: EngineState) => void): () => void;
    onLog(listener: (line: LogLine) => void): () => void;
  };
  annotations: {
    /** Annotations of one media, or of every media when `mediaId` is omitted. */
    list(mediaId?: string): Promise<Result<Annotation[]>>;
    add(input: NewAnnotation): Promise<Result<Annotation>>;
    update(id: string, patch: AnnotationPatch): Promise<Result<Annotation>>;
    remove(id: string): Promise<Result<Annotation>>;
    /** Undo a removal: put the annotation back with its id. */
    restore(annotation: Annotation): Promise<Result<Annotation>>;
    /** Fires with the media id whose annotation file changed; `null` when unknown (reload whatever is shown). */
    onChanged(listener: (mediaId: string | null) => void): () => void;
  };
  ui: {
    /** Mirror what the window shows to the main process (for aulve_get_selection). */
    report(state: UiState): void;
  };
  mcp: {
    state(): Promise<McpState>;
    onState(listener: (state: McpState) => void): () => void;
    setEnabled(enabled: boolean): Promise<McpState>;
    /** Copy connection settings (with the token) to the clipboard; returns them with the token masked. */
    copySetup(kind: McpSetupKind): Promise<Result<{ masked: string }>>;
    /** New token: connected clients must be set up again. */
    regenerateToken(): Promise<McpState>;
  };
  briefs: {
    list(): Promise<Result<BriefListing>>;
    create(input: NewBrief): Promise<Result<Brief>>;
    update(id: string, patch: BriefPatch): Promise<Result<Brief>>;
    /** Hand the brief to an agent: mark it sent and copy the guidance text to the clipboard. */
    send(id: string): Promise<Result<SentBrief>>;
    onChanged(listener: () => void): () => void;
  };
  pieces: {
    list(): Promise<Result<PieceView[]>>;
    get(id: string): Promise<Result<PieceView>>;
    /** Templates that come with Aulve. */
    templates(): Promise<TemplateInfo[]>;
    /** Make a piece from a built-in template (copied into templates/). */
    create(template: string): Promise<Result<PieceView>>;
    setParams(id: string, patch: PieceParamsPatch): Promise<Result<PieceView>>;
    /** Start a render (a task in the task list, kind "render"). */
    render(id: string, options: RenderOptionsInput): Promise<Result<AnalysisTask>>;
    onChanged(listener: (change: PieceChange) => void): () => void;
    /** The piece's edit history, oldest step first. */
    history(id: string): Promise<Result<HistoryStepInfo[]>>;
    /** Differences from step a to step b. */
    historyDiff(id: string, a: number, b: number): Promise<Result<HistoryDiff>>;
    /** Put the piece back as it was at step n (a new step itself). */
    restore(id: string, n: number): Promise<Result<HistoryStepInfo>>;
    /** A step was added to a piece's history. */
    onHistory(listener: (id: string) => void): () => void;
  };
  /**
   * Deleting media, briefs, pieces, renders and project files. Plan first (what goes with it, what
   * stays, what blocks it), then run; the last deletion can be undone. Files go to .aulve/trash,
   * then to the system recycle bin; nothing is erased outright.
   */
  deletion: {
    plan(target: DeleteTarget): Promise<Result<DeletePlan>>;
    run(target: DeleteTarget, options?: DeleteOptions): Promise<Result<DeleteDone>>;
    undo(op: string): Promise<Result<DeleteDone>>;
  };
  interpretations: {
    /** The agent's interpretation of a brief; `null` until it writes one. */
    get(briefId: string): Promise<Result<InterpretationView>>;
    /** The person's response to the current revision (confirm, answers, requested changes). */
    respond(briefId: string, feedback: NewFeedback): Promise<Result<Interpretation>>;
    /** `null` when the platform did not say which brief. */
    onChanged(listener: (briefId: string | null) => void): () => void;
  };
}

export const IPC = {
  appInfo: 'app:info',
  diagPrepareExport: 'diag:prepare-export',
  diagPreviewExport: 'diag:preview-export',
  diagSaveExport: 'diag:save-export',
  diagRevealLogs: 'diag:reveal-logs',
  diagClearActivity: 'diag:clear-activity',
  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  projectCreateInteractive: 'project:create-interactive',
  projectOpenInteractive: 'project:open-interactive',
  projectOpen: 'project:open',
  projectCurrent: 'project:current',
  projectReveal: 'project:reveal',
  projectListDir: 'project:list-dir',
  projectOpenFile: 'project:open-file',
  projectRevealFile: 'project:reveal-file',
  projectForgetRecent: 'project:forget-recent',
  mediaImportInteractive: 'media:import-interactive',
  mediaList: 'media:list',
  mediaTimeline: 'media:timeline',
  mediaImportFiles: 'media:import-files',
  mediaPeaks: 'media:peaks',
  mediaFetchUrl: 'media:fetch-url',
  mediaFetchCancel: 'media:fetch-cancel',
  mediaFetchProgressEvent: 'media:fetch-progress-event',
  analysisList: 'analysis:list',
  analysisStart: 'analysis:start',
  analysisCancel: 'analysis:cancel',
  analysisResult: 'analysis:result',
  analysisImage: 'analysis:image',
  analysisCatalog: 'analysis:catalog',
  analysisRead: 'analysis:read',
  analysisResultImage: 'analysis:result-image',
  analysisTaskEvent: 'analysis:task-event',
  projectChangedEvent: 'project:changed-event',
  engineState: 'engine:state',
  engineLogs: 'engine:logs',
  engineRestart: 'engine:restart',
  engineStateEvent: 'engine:state-event',
  engineLogEvent: 'engine:log-event',
  annotationsList: 'annotations:list',
  annotationsAdd: 'annotations:add',
  annotationsUpdate: 'annotations:update',
  annotationsRemove: 'annotations:remove',
  annotationsRestore: 'annotations:restore',
  annotationsChangedEvent: 'annotations:changed-event',
  briefsList: 'briefs:list',
  briefsCreate: 'briefs:create',
  briefsUpdate: 'briefs:update',
  briefsSend: 'briefs:send',
  briefsChangedEvent: 'briefs:changed-event',
  interpretationsGet: 'interpretations:get',
  interpretationsRespond: 'interpretations:respond',
  interpretationsChangedEvent: 'interpretations:changed-event',
  piecesList: 'pieces:list',
  piecesGet: 'pieces:get',
  piecesTemplates: 'pieces:templates',
  piecesCreate: 'pieces:create',
  piecesSetParams: 'pieces:set-params',
  piecesRender: 'pieces:render',
  piecesHistory: 'pieces:history',
  piecesHistoryDiff: 'pieces:history-diff',
  piecesRestore: 'pieces:restore',
  piecesHistoryEvent: 'pieces:history-changed',
  piecesChangedEvent: 'pieces:changed-event',
  deletionPlan: 'deletion:plan',
  deletionRun: 'deletion:run',
  deletionUndo: 'deletion:undo',
  uiReport: 'ui:report',
  mcpState: 'mcp:state',
  mcpStateEvent: 'mcp:state-event',
  mcpSetEnabled: 'mcp:set-enabled',
  mcpCopySetup: 'mcp:copy-setup',
  mcpRegenerateToken: 'mcp:regenerate-token',
} as const;
