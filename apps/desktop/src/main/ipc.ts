import { type BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import { app } from 'electron';
import { AulveError, briefGuidance, findShareUrl, isAulveError } from '@aulve/core';
import { type AnalysisRequest, type Annotation, type AppInfo, type FetchOptions, IPC, type ImportMode, type McpSetupKind, type OpenProject, type Result, type SettingsPatch, type UiState } from '../shared/api.js';
export { EMPTY_UI } from './ui-state.js';
import { loadAnalysisResult, loadMarkers, loadTaskImage } from './analysis/results.js';
import { listAnalysisResults, loadResultImage, readResultByFile } from './analysis/catalog.js';
import type { AnalysisTasks } from './analysis/tasks.js';
import type { EngineManager } from './engine/manager.js';
import type { McpManager } from './mcp/manager.js';
import type { McpBackend } from './mcp/tools.js';
import { type ProjectWatcher, watchProject } from './project/watcher.js';
import { EMPTY_UI, sanitizeUiState } from './ui-state.js';
import { briefPath, briefRelativePath, createBrief, listBriefs, markBriefSent, syncBriefs, updateBrief } from './project/brief-store.js';
import { readInterpretation, syncInterpretations, writeFeedback } from './project/interpretation-store.js';
import { type StoreOptions, addAnnotation, listAnnotations, removeAnnotation, restoreAnnotation, updateAnnotation } from './project/annotation-store.js';
import { fetchIntoProject } from './project/media-fetch.js';
import { MEDIA_EXTENSIONS, importMedia, listMedia, loadPeaks, loadTimeline, probeMedia } from './project/media-store.js';
import { createProject, openProject } from './project/project-store.js';
import type { SettingsStore } from './settings.js';

export interface AppContext {
  settings: SettingsStore;
  engine: EngineManager;
  tasks: AnalysisTasks;
  window: () => BrowserWindow | undefined;
  currentProject: OpenProject | null;
  /** What the window shows, as it last reported (for aulve_get_selection). */
  ui: UiState;
  mcp: McpManager | null;
  watcher: ProjectWatcher | null;
}

/** Timelines and scan markers for the project stores. */
export function storeOptionsFor(project: OpenProject): StoreOptions {
  return { timeline: async (mediaId) => (await loadTimeline(project, mediaId)).timeline, markers: (mediaId) => loadMarkers(project, mediaId) };
}

/** Switch the open project: watch its folders for changes made outside the app. */
export function setCurrentProject(ctx: AppContext, project: OpenProject | null): void {
  ctx.watcher?.close();
  ctx.watcher = null;
  ctx.currentProject = project;
  // Analyses of the previous project are of no use now.
  ctx.tasks.cancelOthers(project?.dir ?? null);
  ctx.ui = { ...EMPTY_UI };
  if (!project) return;
  // Interpretation files an agent wrote directly are taken in like MCP writes before the window hears of them.
  const syncInterp = (briefId: string | null) => {
    void syncInterpretations(project, briefId, storeOptionsFor(project))
      .then((changed) => {
        if (changed.length > 0 && ctx.currentProject === project) ctx.window()?.webContents.send(IPC.briefsChangedEvent);
      })
      .catch(() => undefined)
      .finally(() => {
        if (ctx.currentProject === project) ctx.window()?.webContents.send(IPC.interpretationsChangedEvent, briefId);
      });
  };
  // Brief files edited outside the app keep the status Aulve gave them (brief-store.ts).
  const syncBriefFiles = () => {
    void syncBriefs(project)
      .catch(() => undefined)
      .finally(() => {
        if (ctx.currentProject === project) ctx.window()?.webContents.send(IPC.briefsChangedEvent);
      });
  };
  ctx.watcher = watchProject(project.dir, {
    annotations: (mediaId) => ctx.window()?.webContents.send(IPC.annotationsChangedEvent, mediaId),
    briefs: syncBriefFiles,
    interpretations: syncInterp,
  });
  // Files written while the app was closed.
  syncBriefFiles();
  syncInterp(null);
}

/** App state and actions for the MCP tools. */
export function mcpBackend(ctx: AppContext): McpBackend {
  return {
    appVersion: app.getVersion(),
    project: () => ctx.currentProject,
    ui: () => ctx.ui,
    language: () => ctx.settings.get().language,
    timeline: async (project, mediaId) => (await loadTimeline(project, mediaId)).timeline,
    listMedia: (project) => listMedia(project),
    importMedia: (project, paths, mode) => importMedia(project, paths, mode, (method, params, timeoutMs) => ctx.engine.request(method, params, timeoutMs)),
    agentName: () => ctx.mcp?.getState().client?.name,
    tasks: ctx.tasks,
    probe: (project, mediaId) => probeMedia(project, mediaId, (method, params, timeoutMs) => ctx.engine.request(method, params, timeoutMs)),
    markers: (project, mediaId) => loadMarkers(project, mediaId),
    changed: {
      annotations: (mediaId) => ctx.window()?.webContents.send(IPC.annotationsChangedEvent, mediaId),
      briefs: () => ctx.window()?.webContents.send(IPC.briefsChangedEvent),
      interpretation: (briefId) => ctx.window()?.webContents.send(IPC.interpretationsChangedEvent, briefId),
      project: () => notifyProjectChanged(ctx),
    },
  };
}

async function asResult<T>(work: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (e) {
    if (isAulveError(e)) return { ok: false, error: e.toJSON() };
    const err = e as NodeJS.ErrnoException;
    return { ok: false, error: { code: err.code ? `E_FS_${err.code}` : 'E_UNEXPECTED', message: err.message ?? String(e) } };
  }
}

export function notifyProjectChanged(ctx: AppContext): void {
  ctx.window()?.webContents.send(IPC.projectChangedEvent, ctx.currentProject);
}

async function importAndNotify(ctx: AppContext, paths: string[], mode: ImportMode) {
  const result = await asResult(() =>
    importMedia(requireProject(ctx), paths, mode === 'copy' ? 'copy' : 'link', (method, params, timeoutMs) => ctx.engine.request(method, params, timeoutMs)),
  );
  if (result.ok && result.value.added.length > 0) notifyProjectChanged(ctx);
  return result;
}

/** Checks what the window sent for a link download. */
function parseFetchOptions(input: unknown): FetchOptions {
  const o = (input ?? {}) as Record<string, unknown>;
  // Share text from apps carries the link inside other text; take the link out of it.
  const text = typeof o.url === 'string' ? o.url.trim() : '';
  const url = findShareUrl(text);
  if (!url) throw new AulveError('E_FETCH_BAD_URL', `No web link in: ${text.slice(0, 200) || '(empty)'}`, 'Paste a link that starts with http:// or https://, or share text that contains one.');
  const maxHeight = typeof o.maxHeight === 'number' && Number.isInteger(o.maxHeight) && o.maxHeight > 0 ? Math.min(o.maxHeight, 4320) : null;
  const proxy = typeof o.proxy === 'string' ? o.proxy.trim() : '';
  if (proxy && !/^(https?|socks5h?|socks4a?):\/\/\S+$/i.test(proxy)) throw new AulveError('E_FETCH_BAD_PROXY', `Not a proxy address: ${proxy}`, 'Use a form like http://127.0.0.1:7890 or socks5://127.0.0.1:1080.');
  return { url, maxHeight, ...(proxy && { proxy }) };
}

function requireProject(ctx: AppContext): OpenProject {
  if (!ctx.currentProject) throw new AulveError('E_NO_PROJECT', 'No project is open', 'Create or open a project first.');
  return ctx.currentProject;
}

export async function openAndRemember(ctx: AppContext, dir: string): Promise<Result<OpenProject>> {
  const result = await asResult(() => openProject(dir));
  if (result.ok) {
    setCurrentProject(ctx, result.value);
    await ctx.settings.addRecent(result.value.dir);
  }
  return result;
}

export async function createAndRemember(ctx: AppContext, dir: string): Promise<Result<OpenProject>> {
  const result = await asResult(() => createProject(dir, { appVersion: app.getVersion() }));
  if (result.ok) {
    setCurrentProject(ctx, result.value);
    await ctx.settings.addRecent(result.value.dir);
  }
  return result;
}

export function registerIpc(ctx: AppContext): void {
  ipcMain.handle(IPC.appInfo, (): AppInfo => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    userData: app.getPath('userData'),
  }));

  ipcMain.handle(IPC.settingsGet, () => ctx.settings.get());
  ipcMain.handle(IPC.settingsUpdate, async (_e, patch: SettingsPatch) => {
    const next = await ctx.settings.update(patch);
    if (patch?.mcp) await ctx.mcp?.apply(next.mcp); // e.g. a new port restarts the server
    return next;
  });

  // The window mirrors what it shows; MCP tools read it.
  ipcMain.on(IPC.uiReport, (_e, state: unknown) => {
    ctx.ui = sanitizeUiState(state);
  });

  // MCP server: state, on/off, setup text (the token goes to the clipboard only), new token.
  ipcMain.handle(IPC.mcpState, () => ctx.mcp?.getState());
  ipcMain.handle(IPC.mcpSetEnabled, async (_e, enabled: boolean) => {
    const next = await ctx.settings.update({ mcp: { enabled: enabled === true } });
    return ctx.mcp?.apply(next.mcp);
  });
  ipcMain.handle(IPC.mcpCopySetup, (_e, kind: McpSetupKind) =>
    asResult(async () => {
      if (!ctx.mcp) throw new AulveError('E_MCP_NOT_RUNNING', 'The MCP server is not running');
      const s = ctx.mcp.setup(kind === 'json' ? 'json' : 'claude-code');
      clipboard.writeText(s.text);
      return { masked: s.masked };
    }),
  );
  ipcMain.handle(IPC.mcpRegenerateToken, () => ctx.mcp?.regenerateToken());
  ctx.mcp?.onState((state) => ctx.window()?.webContents.send(IPC.mcpStateEvent, state));

  ipcMain.handle(IPC.projectCreateInteractive, async () => {
    const win = ctx.window();
    const options: Electron.OpenDialogOptions = {
      title: ctx.settings.get().language === 'zh-CN' ? '选择一个空文件夹作为新项目' : 'Choose an empty folder for the new project',
      properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
    };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const dir = picked.filePaths[0];
    if (picked.canceled || !dir) return null;
    return createAndRemember(ctx, dir);
  });

  ipcMain.handle(IPC.projectOpenInteractive, async () => {
    const win = ctx.window();
    const options: Electron.OpenDialogOptions = {
      title: ctx.settings.get().language === 'zh-CN' ? '打开项目文件夹' : 'Open a project folder',
      properties: ['openDirectory'],
    };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const dir = picked.filePaths[0];
    if (picked.canceled || !dir) return null;
    return openAndRemember(ctx, dir);
  });

  ipcMain.handle(IPC.projectOpen, (_e, dir: string) => openAndRemember(ctx, String(dir)));
  ipcMain.handle(IPC.projectCurrent, () => ctx.currentProject);
  ipcMain.handle(IPC.projectReveal, async (_e, dir: string) => {
    await shell.openPath(String(dir));
  });
  ipcMain.handle(IPC.projectForgetRecent, (_e, dir: string) => ctx.settings.removeRecent(String(dir)));

  ipcMain.handle(IPC.mediaImportInteractive, async (_e, mode: ImportMode) => {
    if (!ctx.currentProject) return asResult(async () => requireProject(ctx));
    const win = ctx.window();
    const zh = ctx.settings.get().language === 'zh-CN';
    const options: Electron.OpenDialogOptions = {
      title: zh ? (mode === 'copy' ? '导入媒体（复制到项目）' : '导入媒体（链接原文件）') : mode === 'copy' ? 'Import media (copy into project)' : 'Import media (link original files)',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: zh ? '视频和音频' : 'Video and audio', extensions: MEDIA_EXTENSIONS },
        { name: zh ? '所有文件' : 'All files', extensions: ['*'] },
      ],
    };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (picked.canceled || picked.filePaths.length === 0) return null;
    return importAndNotify(ctx, picked.filePaths, mode);
  });
  ipcMain.handle(IPC.mediaImportFiles, (_e, paths: unknown, mode: ImportMode) => {
    const list = Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string' && p.length > 0) : [];
    return importAndNotify(ctx, list, mode);
  });
  // One link download at a time; cancelling kills the engine's download process.
  let fetching: AbortController | null = null;
  ipcMain.handle(IPC.mediaFetchUrl, async (_e, input: unknown) => {
    if (fetching) return asResult(() => Promise.reject(new AulveError('E_FETCH_BUSY', 'A download is already running', 'Wait for it to finish, or cancel it.')));
    const controller = new AbortController();
    fetching = controller;
    try {
      const result = await asResult(async () =>
        fetchIntoProject(requireProject(ctx), parseFetchOptions(input), {
          run: (args, env) => ctx.engine.spawnTool(args, env),
          engine: (method, params, timeoutMs) => ctx.engine.request(method, params, timeoutMs),
          // The app itself runs as Node (ELECTRON_RUN_AS_NODE) for YouTube's player challenges.
          node: process.execPath,
          onProgress: (p) => ctx.window()?.webContents.send(IPC.mediaFetchProgressEvent, p),
          log: (line) => ctx.engine.appendLog('engine', `[fetch] ${line}`),
          signal: controller.signal,
        }),
      );
      if (result.ok && result.value.added.length > 0) notifyProjectChanged(ctx);
      return result;
    } finally {
      if (fetching === controller) fetching = null;
    }
  });
  ipcMain.handle(IPC.mediaFetchCancel, () => {
    fetching?.abort();
  });
  ipcMain.handle(IPC.mediaList, () => asResult(() => listMedia(requireProject(ctx))));

  // Background analyses. Updates of the open project's tasks go to the window (from the app or an agent).
  ipcMain.handle(IPC.analysisList, () => (ctx.currentProject ? ctx.tasks.list(ctx.currentProject.dir) : []));
  ipcMain.handle(IPC.analysisStart, (_e, request: AnalysisRequest) =>
    asResult(() => ctx.tasks.start(requireProject(ctx), { media: String(request?.media), kind: String(request?.kind), params: request?.params && typeof request.params === 'object' ? request.params : {} }, 'app')),
  );
  ipcMain.handle(IPC.analysisCancel, (_e, taskId: string) => asResult(() => ctx.tasks.cancel(String(taskId))));
  ipcMain.handle(IPC.analysisResult, async (_e, mediaId: string, kind: string) =>
    ctx.currentProject ? loadAnalysisResult(ctx.currentProject, String(mediaId), String(kind)) : null,
  );
  ipcMain.handle(IPC.analysisImage, async (_e, taskId: string, name: string) => {
    if (!ctx.currentProject) return null;
    try {
      return await loadTaskImage(ctx.currentProject, ctx.tasks.get(String(taskId)), String(name));
    } catch {
      return null; // a task forgotten after an engine restart
    }
  });
  ipcMain.handle(IPC.analysisCatalog, async (_e, mediaId?: string) =>
    ctx.currentProject ? listAnalysisResults(ctx.currentProject, typeof mediaId === 'string' ? mediaId : undefined) : [],
  );
  ipcMain.handle(IPC.analysisRead, async (_e, file: string) => (ctx.currentProject ? readResultByFile(ctx.currentProject, String(file)) : null));
  ipcMain.handle(IPC.analysisResultImage, async (_e, file: string, name: string) =>
    ctx.currentProject ? loadResultImage(ctx.currentProject, String(file), String(name)) : null,
  );
  ctx.tasks.onUpdate((task) => {
    if (ctx.currentProject && task.meta.project === ctx.currentProject.dir) ctx.window()?.webContents.send(IPC.analysisTaskEvent, task);
  });
  ipcMain.handle(IPC.mediaTimeline, (_e, id: string) => asResult(() => loadTimeline(requireProject(ctx), String(id))));
  ipcMain.handle(IPC.mediaPeaks, (_e, id: string) =>
    asResult(() => loadPeaks(requireProject(ctx), String(id), (method, params, timeoutMs) => ctx.engine.request(method, params, timeoutMs))),
  );

  // Annotations. Every successful write tells the renderer which media changed.
  const annotationOptions = storeOptionsFor;
  const annotationWrite = async (work: (project: OpenProject) => Promise<Annotation>): Promise<Result<Annotation>> => {
    const result = await asResult(() => work(requireProject(ctx)));
    if (result.ok) ctx.window()?.webContents.send(IPC.annotationsChangedEvent, result.value.media);
    return result;
  };
  ipcMain.handle(IPC.annotationsList, (_e, mediaId?: string) =>
    asResult(() => listAnnotations(requireProject(ctx), typeof mediaId === 'string' ? mediaId : undefined)),
  );
  ipcMain.handle(IPC.annotationsAdd, (_e, input: unknown) => annotationWrite((p) => addAnnotation(p, input, annotationOptions(p))));
  ipcMain.handle(IPC.annotationsUpdate, (_e, id: string, patch: unknown) => annotationWrite((p) => updateAnnotation(p, String(id), patch, annotationOptions(p))));
  ipcMain.handle(IPC.annotationsRemove, (_e, id: string) => annotationWrite((p) => removeAnnotation(p, String(id))));
  ipcMain.handle(IPC.annotationsRestore, (_e, annotation: unknown) => annotationWrite((p) => restoreAnnotation(p, annotation)));

  // Briefs. "Send" marks a draft as sent and copies the guidance text for the harness.
  const briefsChanged = () => ctx.window()?.webContents.send(IPC.briefsChangedEvent);
  ipcMain.handle(IPC.briefsList, () => asResult(() => listBriefs(requireProject(ctx))));
  ipcMain.handle(IPC.briefsCreate, async (_e, input: unknown) => {
    const result = await asResult(() => {
      const p = requireProject(ctx);
      return createBrief(p, input, annotationOptions(p));
    });
    if (result.ok) briefsChanged();
    return result;
  });
  ipcMain.handle(IPC.briefsUpdate, async (_e, id: string, patch: unknown) => {
    const result = await asResult(() => {
      const p = requireProject(ctx);
      return updateBrief(p, String(id), patch, annotationOptions(p));
    });
    if (result.ok) briefsChanged();
    return result;
  });
  ipcMain.handle(IPC.briefsSend, async (_e, id: string) => {
    const result = await asResult(async () => {
      const p = requireProject(ctx);
      const brief = await markBriefSent(p, String(id), annotationOptions(p));
      const mcpUrl = ctx.mcp?.url();
      const guidance = briefGuidance(brief, { language: ctx.settings.get().language, projectDir: p.dir, briefPath: briefRelativePath(brief.id), ...(mcpUrl && { mcpUrl }) });
      clipboard.writeText(guidance);
      return { brief, guidance, path: briefPath(p.dir, brief.id) };
    });
    if (result.ok) briefsChanged();
    return result;
  });

  // Interpretations: the agent writes them over MCP (or as files); the person responds here.
  ipcMain.handle(IPC.interpretationsGet, (_e, briefId: string) =>
    asResult(async () => {
      const p = requireProject(ctx);
      return readInterpretation(p, String(briefId), storeOptionsFor(p));
    }),
  );
  ipcMain.handle(IPC.interpretationsRespond, async (_e, briefId: string, feedback: unknown) => {
    const result = await asResult(async () => {
      const p = requireProject(ctx);
      return (await writeFeedback(p, String(briefId), feedback, storeOptionsFor(p))).interpretation;
    });
    if (result.ok) {
      ctx.window()?.webContents.send(IPC.interpretationsChangedEvent, String(briefId));
      briefsChanged();
    }
    return result;
  });

  ipcMain.handle(IPC.engineState, () => ctx.engine.getState());
  ipcMain.handle(IPC.engineLogs, () => ctx.engine.getLogs());
  ipcMain.handle(IPC.engineRestart, async () => {
    void ctx.engine.restart();
  });

  ctx.engine.onState((state) => ctx.window()?.webContents.send(IPC.engineStateEvent, state));
  ctx.engine.onLog((line) => ctx.window()?.webContents.send(IPC.engineLogEvent, line));
}
