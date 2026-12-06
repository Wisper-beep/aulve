/**
 * Types shared by the main process, the preload bridge and the renderer.
 * Only plain JSON-serializable data crosses the IPC boundary.
 */
import type { AulveErrorInfo, ProjectManifest } from '@aulve/core';

export type Result<T> = { ok: true; value: T } | { ok: false; error: AulveErrorInfo };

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
}

export type SettingsPatch = Partial<Pick<Settings, 'language' | 'theme'>> & { engine?: Settings['engine'] };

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
    forgetRecent(dir: string): Promise<Settings>;
  };
  engine: {
    state(): Promise<EngineState>;
    logs(): Promise<LogLine[]>;
    restart(): Promise<void>;
    onState(listener: (state: EngineState) => void): () => void;
    onLog(listener: (line: LogLine) => void): () => void;
  };
}

export const IPC = {
  appInfo: 'app:info',
  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  projectCreateInteractive: 'project:create-interactive',
  projectOpenInteractive: 'project:open-interactive',
  projectOpen: 'project:open',
  projectCurrent: 'project:current',
  projectReveal: 'project:reveal',
  projectForgetRecent: 'project:forget-recent',
  engineState: 'engine:state',
  engineLogs: 'engine:logs',
  engineRestart: 'engine:restart',
  engineStateEvent: 'engine:state-event',
  engineLogEvent: 'engine:log-event',
} as const;
