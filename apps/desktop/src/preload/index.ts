import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { type AnalysisTask, type AulveApi, type EngineState, type FetchProgress, IPC, type LogLine, type McpState, type OpenProject, type PieceChange } from '../shared/api.js';

const api: AulveApi = {
  app: {
    info: () => ipcRenderer.invoke(IPC.appInfo),
  },
  diagnostics: {
    prepareExport: (range) => ipcRenderer.invoke(IPC.diagPrepareExport, range),
    previewExport: (exportId, itemId) => ipcRenderer.invoke(IPC.diagPreviewExport, exportId, itemId),
    saveExport: (exportId, included) => ipcRenderer.invoke(IPC.diagSaveExport, exportId, included),
    revealLogs: () => ipcRenderer.invoke(IPC.diagRevealLogs),
    clearActivity: () => ipcRenderer.invoke(IPC.diagClearActivity),
  },
  settings: {
    get: () => ipcRenderer.invoke(IPC.settingsGet),
    update: (patch) => ipcRenderer.invoke(IPC.settingsUpdate, patch),
  },
  project: {
    createInteractive: () => ipcRenderer.invoke(IPC.projectCreateInteractive),
    openInteractive: () => ipcRenderer.invoke(IPC.projectOpenInteractive),
    open: (dir) => ipcRenderer.invoke(IPC.projectOpen, dir),
    current: () => ipcRenderer.invoke(IPC.projectCurrent),
    reveal: (dir) => ipcRenderer.invoke(IPC.projectReveal, dir),
    listDir: (path) => ipcRenderer.invoke(IPC.projectListDir, path),
    openFile: (path) => ipcRenderer.invoke(IPC.projectOpenFile, path),
    revealFile: (path) => ipcRenderer.invoke(IPC.projectRevealFile, path),
    forgetRecent: (dir) => ipcRenderer.invoke(IPC.projectForgetRecent, dir),
    onChanged: (listener) => {
      const handler = (_e: Electron.IpcRendererEvent, project: OpenProject | null) => listener(project);
      ipcRenderer.on(IPC.projectChangedEvent, handler);
      return () => ipcRenderer.removeListener(IPC.projectChangedEvent, handler);
    },
  },
  media: {
    importInteractive: (mode) => ipcRenderer.invoke(IPC.mediaImportInteractive, mode),
    importFiles: (paths, mode) => ipcRenderer.invoke(IPC.mediaImportFiles, paths, mode),
    pathForFile: (file) => webUtils.getPathForFile(file),
    list: () => ipcRenderer.invoke(IPC.mediaList),
    timeline: (id) => ipcRenderer.invoke(IPC.mediaTimeline, id),
    peaks: (id) => ipcRenderer.invoke(IPC.mediaPeaks, id),
    fetchUrl: (options) => ipcRenderer.invoke(IPC.mediaFetchUrl, options),
    cancelFetch: () => ipcRenderer.invoke(IPC.mediaFetchCancel),
    onFetchProgress: (listener) => {
      const handler = (_e: Electron.IpcRendererEvent, p: FetchProgress) => listener(p);
      ipcRenderer.on(IPC.mediaFetchProgressEvent, handler);
      return () => ipcRenderer.removeListener(IPC.mediaFetchProgressEvent, handler);
    },
  },
  analysis: {
    list: () => ipcRenderer.invoke(IPC.analysisList),
    start: (request) => ipcRenderer.invoke(IPC.analysisStart, request),
    cancel: (taskId) => ipcRenderer.invoke(IPC.analysisCancel, taskId),
    result: (mediaId, kind) => ipcRenderer.invoke(IPC.analysisResult, mediaId, kind),
    image: (taskId, name) => ipcRenderer.invoke(IPC.analysisImage, taskId, name),
    catalog: (mediaId) => ipcRenderer.invoke(IPC.analysisCatalog, mediaId),
    read: (file) => ipcRenderer.invoke(IPC.analysisRead, file),
    resultImage: (file, name) => ipcRenderer.invoke(IPC.analysisResultImage, file, name),
    onTask: (listener) => {
      const handler = (_e: Electron.IpcRendererEvent, task: AnalysisTask) => listener(task);
      ipcRenderer.on(IPC.analysisTaskEvent, handler);
      return () => ipcRenderer.removeListener(IPC.analysisTaskEvent, handler);
    },
  },
  engine: {
    state: () => ipcRenderer.invoke(IPC.engineState),
    logs: () => ipcRenderer.invoke(IPC.engineLogs),
    restart: () => ipcRenderer.invoke(IPC.engineRestart),
    onState: (listener) => {
      const handler = (_e: Electron.IpcRendererEvent, state: EngineState) => listener(state);
      ipcRenderer.on(IPC.engineStateEvent, handler);
      return () => ipcRenderer.removeListener(IPC.engineStateEvent, handler);
    },
    onLog: (listener) => {
      const handler = (_e: Electron.IpcRendererEvent, line: LogLine) => listener(line);
      ipcRenderer.on(IPC.engineLogEvent, handler);
      return () => ipcRenderer.removeListener(IPC.engineLogEvent, handler);
    },
  },
  annotations: {
    list: (mediaId) => ipcRenderer.invoke(IPC.annotationsList, mediaId),
    add: (input) => ipcRenderer.invoke(IPC.annotationsAdd, input),
    update: (id, patch) => ipcRenderer.invoke(IPC.annotationsUpdate, id, patch),
    remove: (id) => ipcRenderer.invoke(IPC.annotationsRemove, id),
    restore: (annotation) => ipcRenderer.invoke(IPC.annotationsRestore, annotation),
    onChanged: (listener) => {
      const handler = (_e: Electron.IpcRendererEvent, mediaId: string) => listener(mediaId);
      ipcRenderer.on(IPC.annotationsChangedEvent, handler);
      return () => ipcRenderer.removeListener(IPC.annotationsChangedEvent, handler);
    },
  },
  ui: {
    report: (state) => ipcRenderer.send(IPC.uiReport, state),
  },
  mcp: {
    state: () => ipcRenderer.invoke(IPC.mcpState),
    onState: (listener) => {
      const handler = (_e: Electron.IpcRendererEvent, state: McpState) => listener(state);
      ipcRenderer.on(IPC.mcpStateEvent, handler);
      return () => ipcRenderer.removeListener(IPC.mcpStateEvent, handler);
    },
    setEnabled: (enabled) => ipcRenderer.invoke(IPC.mcpSetEnabled, enabled),
    copySetup: (kind) => ipcRenderer.invoke(IPC.mcpCopySetup, kind),
    regenerateToken: () => ipcRenderer.invoke(IPC.mcpRegenerateToken),
  },
  briefs: {
    list: () => ipcRenderer.invoke(IPC.briefsList),
    create: (input) => ipcRenderer.invoke(IPC.briefsCreate, input),
    update: (id, patch) => ipcRenderer.invoke(IPC.briefsUpdate, id, patch),
    send: (id) => ipcRenderer.invoke(IPC.briefsSend, id),
    onChanged: (listener) => {
      const handler = () => listener();
      ipcRenderer.on(IPC.briefsChangedEvent, handler);
      return () => ipcRenderer.removeListener(IPC.briefsChangedEvent, handler);
    },
  },
  pieces: {
    list: () => ipcRenderer.invoke(IPC.piecesList),
    get: (id) => ipcRenderer.invoke(IPC.piecesGet, id),
    templates: () => ipcRenderer.invoke(IPC.piecesTemplates),
    create: (template) => ipcRenderer.invoke(IPC.piecesCreate, template),
    setParams: (id, patch) => ipcRenderer.invoke(IPC.piecesSetParams, id, patch),
    render: (id, options) => ipcRenderer.invoke(IPC.piecesRender, id, options),
    onChanged: (listener) => {
      const handler = (_e: Electron.IpcRendererEvent, change: PieceChange) => listener(change);
      ipcRenderer.on(IPC.piecesChangedEvent, handler);
      return () => ipcRenderer.removeListener(IPC.piecesChangedEvent, handler);
    },
    history: (id) => ipcRenderer.invoke(IPC.piecesHistory, id),
    historyDiff: (id, a, b) => ipcRenderer.invoke(IPC.piecesHistoryDiff, id, a, b),
    restore: (id, n) => ipcRenderer.invoke(IPC.piecesRestore, id, n),
    onHistory: (listener) => {
      const handler = (_e: Electron.IpcRendererEvent, id: string) => listener(id);
      ipcRenderer.on(IPC.piecesHistoryEvent, handler);
      return () => ipcRenderer.removeListener(IPC.piecesHistoryEvent, handler);
    },
  },
  deletion: {
    plan: (target) => ipcRenderer.invoke(IPC.deletionPlan, target),
    run: (target, options) => ipcRenderer.invoke(IPC.deletionRun, target, options),
    undo: (op) => ipcRenderer.invoke(IPC.deletionUndo, op),
  },
  interpretations: {
    get: (briefId) => ipcRenderer.invoke(IPC.interpretationsGet, briefId),
    respond: (briefId, feedback) => ipcRenderer.invoke(IPC.interpretationsRespond, briefId, feedback),
    onChanged: (listener) => {
      const handler = (_e: Electron.IpcRendererEvent, briefId: string | null) => listener(typeof briefId === 'string' ? briefId : null);
      ipcRenderer.on(IPC.interpretationsChangedEvent, handler);
      return () => ipcRenderer.removeListener(IPC.interpretationsChangedEvent, handler);
    },
  },
};

contextBridge.exposeInMainWorld('aulve', api);
