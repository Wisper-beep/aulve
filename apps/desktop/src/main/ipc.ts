import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { type BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import { app } from 'electron';
import { AulveError, type RenderOptionsInput, briefGuidance, findShareUrl, isAulveError } from '@aulve/core';
import { type AnalysisRequest, type Annotation, type AppInfo, type DeleteDone, type DeleteTarget, type FetchOptions, IPC, type ImportMode, type McpSetupKind, type OpenProject, type PieceParamsPatch, type Result, type SettingsPatch, type UiState } from '../shared/api.js';
export { EMPTY_UI } from './ui-state.js';
import { loadAnalysisResult, loadMarkers, loadTaskImage } from './analysis/results.js';
import { listAnalysisResults, loadResultImage, readResultByFile } from './analysis/catalog.js';
import type { AnalysisTasks } from './analysis/tasks.js';
import type { ActivityTarget } from './diagnostics/activity.js';
import type { Diagnostics } from './diagnostics/index.js';
import type { EngineManager } from './engine/manager.js';
import type { McpManager } from './mcp/manager.js';
import type { McpBackend } from './mcp/tools.js';
import { type ProjectWatcher, watchProject } from './project/watcher.js';
import { EMPTY_UI, sanitizeUiState } from './ui-state.js';
import { briefPath, briefRelativePath, createBrief, listBriefs, markBriefSent, syncBriefs, updateBrief } from './project/brief-store.js';
import { type InterpretationStoreOptions, readInterpretation, syncInterpretations, writeFeedback } from './project/interpretation-store.js';
import { type StoreOptions, addAnnotation, listAnnotations, removeAnnotation, restoreAnnotation, updateAnnotation } from './project/annotation-store.js';
import { planDelete, runDelete, undoDelete } from './project/deletion.js';
import { fetchIntoProject } from './project/media-fetch.js';
import { type SendToBin, emptyTrash } from './project/trash.js';
import { MEDIA_EXTENSIONS, importMedia, listMedia, loadPeaks, loadTimeline, probeMedia } from './project/media-store.js';
import { insideProject, listProjectDir } from './project/project-files.js';
import { titleBarOverlay } from './window-chrome.js';
import { createProject, folderContents, openProject } from './project/project-store.js';
import type { SettingsStore } from './settings.js';
import { builtinTemplatesDir } from './paths.js';
import { createPiece, listBuiltinTemplates, listPieces, readPiece, setPieceParams } from './templates/piece-store.js';
import { PieceHistory } from './templates/history.js';
import type { RenderService } from './render/render-service.js';

export interface AppContext {
  settings: SettingsStore;
  engine: EngineManager;
  tasks: AnalysisTasks;
  /** Renders of pieces (absent in unit tests). */
  renders?: RenderService;
  window: () => BrowserWindow | undefined;
  currentProject: OpenProject | null;
  /** What the window shows, as it last reported (for aulve_get_selection). */
  ui: UiState;
  mcp: McpManager | null;
  watcher: ProjectWatcher | null;
  /** The run log, the activity history and the diagnostics package (null in unit tests and smoke runs). */
  diag?: Diagnostics | null;
  /** Where deleted things end up after .aulve/trash: the system recycle bin (unset: they stay in .aulve/trash). */
  sendToBin?: SendToBin;
  /** Edit history of the open project's pieces (section 9.5); made when first needed. */
  history?: PieceHistory | null;
}

/** The edit history of a project's pieces; a new step tells the window. */
export function pieceHistory(ctx: AppContext, project: OpenProject): PieceHistory {
  if (!ctx.history || ctx.history.projectDir !== project.dir) {
    ctx.history = new PieceHistory(project.dir, {
      onStep: (id) => {
        if (ctx.currentProject?.dir === project.dir) ctx.window()?.webContents.send(IPC.piecesHistoryEvent, id);
      },
    });
  }
  return ctx.history;
}

/** Direct writes to interpretation files, as the activity history sees them (who wrote them is not known). */
export function interpretationObserver(ctx: AppContext, projectDir: () => string | null): InterpretationStoreOptions['observe'] {
  return (briefId, what, key, code) => {
    const dir = projectDir();
    if (!dir) return;
    ctx.diag?.observed(dir, `interpretation.file-${what}`, { brief: briefId }, what === 'restored' ? 'restored' : what === 'rejected' ? 'rejected' : 'ok', key, code);
  };
}

/** Timelines and scan markers for the project stores (and, with ctx, the observer of direct writes). */
export function storeOptionsFor(project: OpenProject, ctx?: AppContext): StoreOptions & Pick<InterpretationStoreOptions, 'observe'> {
  return {
    timeline: async (mediaId) => (await loadTimeline(project, mediaId)).timeline,
    markers: (mediaId) => loadMarkers(project, mediaId),
    ...(ctx?.diag && { observe: interpretationObserver(ctx, () => project.dir) }),
  };
}

/** Switch the open project: watch its folders for changes made outside the app. */
export function setCurrentProject(ctx: AppContext, project: OpenProject | null): void {
  ctx.watcher?.close();
  ctx.watcher = null;
  const previous = ctx.currentProject;
  ctx.currentProject = project;
  // Deletions of the project left are no longer undone; those of the one opened were left last time.
  if (previous && previous.dir !== project?.dir) emptyTrashOf(ctx, previous.dir);
  if (project && project.dir !== previous?.dir) emptyTrashOf(ctx, project.dir);
  // Analyses of the previous project are of no use now.
  ctx.tasks.cancelOthers(project?.dir ?? null);
  ctx.renders?.cancelOthers(project?.dir ?? null);
  ctx.ui = { ...EMPTY_UI };
  ctx.diag?.project(project);
  ctx.history?.dispose();
  ctx.history = null;
  if (!project) return;
  // Interpretation files an agent wrote directly are taken in like MCP writes before the window hears of them.
  const syncInterp = (briefId: string | null) => {
    void syncInterpretations(project, briefId, storeOptionsFor(project, ctx))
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
    void syncBriefs(project, (id, what, key) => ctx.diag?.observed(project.dir, `brief.file-${what}`, { brief: id }, what === 'restored' ? 'restored' : 'ok', key))
      .catch(() => undefined)
      .finally(() => {
        if (ctx.currentProject === project) ctx.window()?.webContents.send(IPC.briefsChangedEvent);
      });
  };
  ctx.watcher = watchProject(project.dir, {
    annotations: (mediaId) => ctx.window()?.webContents.send(IPC.annotationsChangedEvent, mediaId),
    briefs: syncBriefFiles,
    interpretations: syncInterp,
    pieces: (id, kind) => {
      if (ctx.currentProject !== project) return;
      ctx.window()?.webContents.send(IPC.piecesChangedEvent, { id, kind });
      // A piece folder made or removed outside the app changes the file tree too.
      if (kind === 'files') notifyProjectChanged(ctx);
      // A change made outside Aulve's own writes is a step of the piece's history.
      const history = pieceHistory(ctx, project);
      if (id) void history.observe(id).catch(() => undefined);
      else void listPieces(project).then((all) => all.forEach((p) => void history.observe(p.id).catch(() => undefined)), () => undefined);
    },
  });
  // Files written while the app was closed.
  syncBriefFiles();
  syncInterp(null);
}

/** Send a project's deleted things on to the recycle bin (in the background; one refused stays). */
export function emptyTrashOf(ctx: AppContext, projectDir: string, keep?: string): Promise<void> {
  if (!ctx.sendToBin) return Promise.resolve();
  return emptyTrash(projectDir, ctx.sendToBin, keep)
    .then((r) => {
      if (r.failed > 0) ctx.diag?.ipcError('deletion', { code: 'E_RECYCLE_BIN', message: `${r.failed} deleted item(s) stay in .aulve/trash: the recycle bin refused them` });
    })
    .catch(() => undefined);
}

/** A deletion target from the window, as plain data (the store checks it). */
function sanitizeTarget(target: unknown): DeleteTarget {
  const o = (target && typeof target === 'object' ? target : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  switch (o.kind) {
    case 'media':
    case 'brief':
    case 'piece':
      return { kind: o.kind, id: text(o.id) };
    case 'render':
      return { kind: 'render', file: text(o.file) };
    case 'path':
      return { kind: 'path', path: text(o.path) };
    default:
      throw new AulveError('E_BAD_TARGET', 'Nothing to delete');
  }
}

/** The activity history's words for a deletion. */
function deletionActivity(target: DeleteTarget): { action: string; target: ActivityTarget } {
  switch (target.kind) {
    case 'media':
      return { action: 'media.remove', target: { media: target.id } };
    case 'brief':
      return { action: 'brief.delete', target: { brief: target.id } };
    case 'piece':
      return { action: 'piece.delete', target: { piece: target.id } };
    case 'render':
      return { action: 'render.delete', target: { file: target.file } };
    case 'path':
      return { action: 'file.delete', target: { file: target.path } };
  }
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
    agentClient: () => {
      const c = ctx.mcp?.getState().client;
      return c ? { name: c.name, ...(c.version && { version: c.version }) } : undefined;
    },
    observeInterpretation: interpretationObserver(ctx, () => ctx.currentProject?.dir ?? null),
    tasks: ctx.tasks,
    probe: (project, mediaId) => probeMedia(project, mediaId, (method, params, timeoutMs) => ctx.engine.request(method, params, timeoutMs)),
    markers: (project, mediaId) => loadMarkers(project, mediaId),
    changed: {
      annotations: (mediaId) => ctx.window()?.webContents.send(IPC.annotationsChangedEvent, mediaId),
      briefs: () => ctx.window()?.webContents.send(IPC.briefsChangedEvent),
      interpretation: (briefId) => ctx.window()?.webContents.send(IPC.interpretationsChangedEvent, briefId),
      project: () => notifyProjectChanged(ctx),
    },
    pieces: {
      builtinDir: () => builtinTemplatesDir(),
      history: (project) => pieceHistory(ctx, project),
      render: (project, pieceId, options, link, brief) => {
        if (!ctx.renders) throw new AulveError('E_RENDER_FAILED', 'Rendering is not available here');
        return ctx.renders.start(project, pieceId, options as RenderOptionsInput, 'agent', link, brief);
      },
      preview: (project, pieceId, frames, opts, signal) => {
        if (!ctx.renders) throw new AulveError('E_RENDER_FAILED', 'Rendering is not available here');
        return ctx.renders.preview(project, pieceId, frames, opts, signal);
      },
      changed: (id, kind) => ctx.window()?.webContents.send(IPC.piecesChangedEvent, { id, kind }),
    },
  };
}

/** A patch from the window, as plain data (the store checks every value). */
function sanitizePatch(patch: unknown): PieceParamsPatch {
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
  const values = obj(p.values);
  const format = obj(p.format);
  const reset = Array.isArray(p.reset) ? p.reset.filter((k): k is string => typeof k === 'string') : undefined;
  const audio = obj(p.audio); // checked against its schema by setPieceParams
  return { ...(values && { values }), ...(format && { format }), ...(reset && { reset }), ...(audio && { audio }) };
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

function requireDiag(ctx: AppContext): Diagnostics {
  if (!ctx.diag) throw new AulveError('E_NO_DIAGNOSTICS', 'Diagnostics are not available', 'Restart Aulve.');
  return ctx.diag;
}

export function notifyProjectChanged(ctx: AppContext): void {
  ctx.window()?.webContents.send(IPC.projectChangedEvent, ctx.currentProject);
}

async function importAndNotify(ctx: AppContext, paths: string[], mode: ImportMode) {
  const result = await asResult(() =>
    importMedia(requireProject(ctx), paths, mode === 'copy' ? 'copy' : 'link', (method, params, timeoutMs) => ctx.engine.request(method, params, timeoutMs)),
  );
  if (result.ok && result.value.added.length > 0) notifyProjectChanged(ctx);
  if (result.ok) ctx.diag?.ui('media.import', { count: result.value.added.length }, { detail: { mode: mode === 'copy' ? 'copy' : 'link', duplicates: result.value.duplicates.length, failed: result.value.failed.length } });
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

/**
 * New project in a folder the person picked. An existing project is offered for opening; a folder that
 * already holds files is shown to them first (what Aulve adds, that theirs stay as they are) and its
 * top-level media can be added in place, as links (nothing copied).
 */
async function createHere(ctx: AppContext, dir: string): Promise<Result<OpenProject> | null> {
  const zh = ctx.settings.get().language === 'zh-CN';
  const win = ctx.window();
  const ask = (options: Electron.MessageBoxOptions) => (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
  const found = await folderContents(dir, MEDIA_EXTENSIONS);
  if (found.isProject) {
    const r = await ask({
      type: 'question',
      buttons: zh ? ['打开这个项目', '取消'] : ['Open this project', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      message: zh ? '这个文件夹已经是 Aulve 项目' : 'This folder is already an Aulve project',
      detail: dir,
    });
    return r.response === 0 ? openAndRemember(ctx, dir) : null;
  }
  if (found.visible.length === 0) return createAndRemember(ctx, dir);

  const shown = found.media.slice(0, 8).map((p) => `  ${basename(p)}`);
  if (found.media.length > shown.length) shown.push(zh ? `  …另有 ${found.media.length - shown.length} 个` : `  …and ${found.media.length - shown.length} more`);
  const detail = zh
    ? [
        `里面已有 ${found.visible.length} 项${found.media.length ? `，其中 ${found.media.length} 个音视频文件：` : '。'}`,
        ...shown,
        '',
        'Aulve 只会新增自己的文件：aulve.json、media、briefs、annotations、analysis 等文件夹，没有 .gitignore 时再加一个。已有的文件不会被改动或移动。',
      ].join('\n')
    : [
        `It holds ${found.visible.length} item(s)${found.media.length ? `, ${found.media.length} of them audio or video:` : '.'}`,
        ...shown,
        '',
        'Aulve only adds its own files: aulve.json, folders such as media, briefs, annotations and analysis, and a .gitignore if there is none. Your files are not changed or moved.',
      ].join('\n');
  const r = await ask({
    type: 'question',
    buttons: zh ? ['在这里新建项目', '取消'] : ['Create the project here', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: zh ? '这个文件夹不是空的' : 'This folder is not empty',
    detail,
    ...(found.media.length > 0 && {
      checkboxLabel: zh ? `把这 ${found.media.length} 个音视频加入项目（原地引用，不复制）` : `Add these ${found.media.length} file(s) to the project (in place, not copied)`,
      checkboxChecked: true,
    }),
  });
  if (r.response !== 0) return null;
  const created = await createAndRemember(ctx, dir, { allowExisting: true });
  // Probing can take a while; the media list fills in when it is done (the window hears of the change).
  if (created.ok && r.checkboxChecked && found.media.length > 0) void importAndNotify(ctx, found.media, 'link');
  return created;
}

function requireProject(ctx: AppContext): OpenProject {
  if (!ctx.currentProject) throw new AulveError('E_NO_PROJECT', 'No project is open', 'Create or open a project first.');
  return ctx.currentProject;
}

export async function openAndRemember(ctx: AppContext, dir: string): Promise<Result<OpenProject>> {
  const result = await asResult(() => openProject(dir));
  if (result.ok) {
    setCurrentProject(ctx, result.value);
    ctx.diag?.ui('project.open', undefined, { dir: result.value.dir });
    await ctx.settings.addRecent(result.value.dir);
  }
  return result;
}

export async function createAndRemember(ctx: AppContext, dir: string, options: { allowExisting?: boolean } = {}): Promise<Result<OpenProject>> {
  const result = await asResult(() => createProject(dir, { appVersion: app.getVersion(), ...options }));
  if (result.ok) {
    setCurrentProject(ctx, result.value);
    ctx.diag?.ui('project.create', undefined, { dir: result.value.dir });
    await ctx.settings.addRecent(result.value.dir);
  }
  return result;
}

export function registerIpc(ctx: AppContext): void {
  // Every handler goes through here: errors given back to the window go to the app log.
  const handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, ...args: never[]) => unknown) => {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      try {
        const r = await (listener as (e: Electron.IpcMainInvokeEvent, ...a: unknown[]) => unknown)(event, ...args);
        if (r && typeof r === 'object' && (r as { ok?: unknown }).ok === false) ctx.diag?.ipcError(channel, (r as { error: { code: string; message: string } }).error);
        return r;
      } catch (e) {
        ctx.diag?.ipcError(channel, { code: 'E_THROWN', message: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    });
  };

  handle(IPC.appInfo, (): AppInfo => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    userData: app.getPath('userData'),
  }));

  handle(IPC.diagPrepareExport, (_e, range: unknown) =>
    asResult(async () => {
      const diag = requireDiag(ctx);
      await diag.flush();
      const p = ctx.currentProject;
      const r = range === 'previous' || range === '24h' || range === '7d' ? range : 'current';
      return diag.exports.prepare({ range: r, projects: p ? [{ dir: p.dir, name: p.manifest.name }] : [], language: ctx.settings.get().language === 'zh-CN' ? 'zh' : 'en' });
    }),
  );
  handle(IPC.diagPreviewExport, (_e, exportId: string, itemId: string) => asResult(async () => requireDiag(ctx).exports.preview(String(exportId), String(itemId))));
  handle(IPC.diagSaveExport, (_e, exportId: string, included: string[]) =>
    asResult(async () => {
      const built = requireDiag(ctx).exports.build(String(exportId), Array.isArray(included) ? included.map(String) : []);
      const win = ctx.window();
      const options: Electron.SaveDialogOptions = { defaultPath: join(app.getPath('documents'), built.name), filters: [{ name: 'Zip', extensions: ['zip'] }] };
      const picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
      if (picked.canceled || !picked.filePath) return null;
      await writeFile(picked.filePath, built.data);
      ctx.diag?.app('diagnostics-exported', { files: built.files, bytes: built.data.length });
      shell.showItemInFolder(picked.filePath);
      return { path: picked.filePath, files: built.files, bytes: built.data.length };
    }),
  );
  handle(IPC.diagRevealLogs, async () => {
    if (ctx.diag) await shell.openPath(ctx.diag.log.dir);
  });
  handle(IPC.diagClearActivity, () =>
    asResult(async () => {
      const p = requireProject(ctx);
      await requireDiag(ctx).activity.clear(p.dir);
      ctx.diag?.ui('activity.clear');
      return null;
    }),
  );

  handle(IPC.settingsGet, () => ctx.settings.get());
  handle(IPC.settingsUpdate, async (_e, patch: SettingsPatch) => {
    const next = await ctx.settings.update(patch);
    if (patch?.mcp) await ctx.mcp?.apply(next.mcp); // e.g. a new port restarts the server
    // The system's window buttons are drawn over the top bar: give them the new theme's colours.
    if (patch?.theme && process.platform !== 'darwin') ctx.window()?.setTitleBarOverlay(titleBarOverlay(next.theme));
    return next;
  });

  // The window mirrors what it shows; MCP tools read it.
  ipcMain.on(IPC.uiReport, (_e, state: unknown) => {
    ctx.ui = sanitizeUiState(state);
  });

  // MCP server: state, on/off, setup text (the token goes to the clipboard only), new token.
  handle(IPC.mcpState, () => ctx.mcp?.getState());
  handle(IPC.mcpSetEnabled, async (_e, enabled: boolean) => {
    const next = await ctx.settings.update({ mcp: { enabled: enabled === true } });
    return ctx.mcp?.apply(next.mcp);
  });
  handle(IPC.mcpCopySetup, (_e, kind: McpSetupKind) =>
    asResult(async () => {
      if (!ctx.mcp) throw new AulveError('E_MCP_NOT_RUNNING', 'The MCP server is not running');
      const s = ctx.mcp.setup(kind === 'json' ? 'json' : 'claude-code');
      clipboard.writeText(s.text);
      return { masked: s.masked };
    }),
  );
  handle(IPC.mcpRegenerateToken, () => ctx.mcp?.regenerateToken());
  ctx.mcp?.onState((state) => ctx.window()?.webContents.send(IPC.mcpStateEvent, state));

  handle(IPC.projectCreateInteractive, async () => {
    const win = ctx.window();
    const options: Electron.OpenDialogOptions = {
      title: ctx.settings.get().language === 'zh-CN' ? '选择新项目的文件夹' : 'Choose a folder for the new project',
      properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
    };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const dir = picked.filePaths[0];
    if (picked.canceled || !dir) return null;
    return createHere(ctx, dir);
  });

  handle(IPC.projectOpenInteractive, async () => {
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

  handle(IPC.projectOpen, (_e, dir: string) => openAndRemember(ctx, String(dir)));
  handle(IPC.projectCurrent, () => ctx.currentProject);
  handle(IPC.projectReveal, async (_e, dir: string) => {
    await shell.openPath(String(dir));
  });
  handle(IPC.projectListDir, (_e, path: unknown) => asResult(() => listProjectDir(requireProject(ctx).dir, typeof path === 'string' ? path : '')));
  handle(IPC.projectOpenFile, (_e, path: unknown) =>
    asResult(async () => {
      const file = insideProject(requireProject(ctx).dir, typeof path === 'string' ? path : '');
      const failed = await shell.openPath(file);
      if (failed) throw new AulveError('E_OPEN_FAILED', `Could not open ${file}: ${failed}`, 'Open it from the file manager instead.');
    }),
  );
  handle(IPC.projectRevealFile, (_e, path: unknown) =>
    asResult(async () => {
      shell.showItemInFolder(insideProject(requireProject(ctx).dir, typeof path === 'string' ? path : ''));
    }),
  );
  handle(IPC.projectForgetRecent, (_e, dir: string) => ctx.settings.removeRecent(String(dir)));

  handle(IPC.mediaImportInteractive, async (_e, mode: ImportMode) => {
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
  handle(IPC.mediaImportFiles, (_e, paths: unknown, mode: ImportMode) => {
    const list = Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string' && p.length > 0) : [];
    return importAndNotify(ctx, list, mode);
  });
  // One link download at a time; cancelling kills the engine's download process.
  let fetching: AbortController | null = null;
  handle(IPC.mediaFetchUrl, async (_e, input: unknown) => {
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
      const host = (() => {
        try {
          return new URL(findShareUrl(typeof (input as { url?: unknown })?.url === 'string' ? (input as { url: string }).url : '') ?? '').hostname;
        } catch {
          return '';
        }
      })();
      ctx.diag?.ui(
        'media.fetch',
        result.ok ? { count: result.value.added.length, ...(result.value.added[0] && { media: result.value.added[0].ref.id }) } : undefined,
        { ...(!result.ok && { result: 'error' as const, error: { code: result.error.code } }), detail: { host, ...(result.ok && result.value.site && { site: result.value.site }) } },
      );
      return result;
    } finally {
      if (fetching === controller) fetching = null;
    }
  });
  handle(IPC.mediaFetchCancel, () => {
    fetching?.abort();
  });
  handle(IPC.mediaList, () => asResult(() => listMedia(requireProject(ctx))));

  // Background analyses. Updates of the open project's tasks go to the window (from the app or an agent).
  handle(IPC.analysisList, () => (ctx.currentProject ? ctx.tasks.list(ctx.currentProject.dir) : []));
  handle(IPC.analysisStart, (_e, request: AnalysisRequest) =>
    asResult(() => ctx.tasks.start(requireProject(ctx), { media: String(request?.media), kind: String(request?.kind), params: request?.params && typeof request.params === 'object' ? request.params : {} }, 'app')),
  );
  handle(IPC.analysisCancel, (_e, taskId: string) => asResult(() => ctx.tasks.cancel(String(taskId))));
  handle(IPC.analysisResult, async (_e, mediaId: string, kind: string) =>
    ctx.currentProject ? loadAnalysisResult(ctx.currentProject, String(mediaId), String(kind)) : null,
  );
  handle(IPC.analysisImage, async (_e, taskId: string, name: string) => {
    if (!ctx.currentProject) return null;
    try {
      return await loadTaskImage(ctx.currentProject, ctx.tasks.get(String(taskId)), String(name));
    } catch {
      return null; // a task forgotten after an engine restart
    }
  });
  handle(IPC.analysisCatalog, async (_e, mediaId?: string) =>
    ctx.currentProject ? listAnalysisResults(ctx.currentProject, typeof mediaId === 'string' ? mediaId : undefined) : [],
  );
  handle(IPC.analysisRead, async (_e, file: string) => (ctx.currentProject ? readResultByFile(ctx.currentProject, String(file)) : null));
  handle(IPC.analysisResultImage, async (_e, file: string, name: string) =>
    ctx.currentProject ? loadResultImage(ctx.currentProject, String(file), String(name)) : null,
  );
  ctx.tasks.onUpdate((task) => {
    if (ctx.currentProject && task.meta.project === ctx.currentProject.dir) ctx.window()?.webContents.send(IPC.analysisTaskEvent, task);
  });
  handle(IPC.mediaTimeline, (_e, id: string) => asResult(() => loadTimeline(requireProject(ctx), String(id))));
  handle(IPC.mediaPeaks, (_e, id: string) =>
    asResult(() => loadPeaks(requireProject(ctx), String(id), (method, params, timeoutMs) => ctx.engine.request(method, params, timeoutMs))),
  );

  // Annotations. Every successful write tells the renderer which media changed.
  const annotationOptions = storeOptionsFor;
  const annotationWrite = async (action: string, work: (project: OpenProject) => Promise<Annotation>): Promise<Result<Annotation>> => {
    const result = await asResult(() => work(requireProject(ctx)));
    if (result.ok) {
      ctx.window()?.webContents.send(IPC.annotationsChangedEvent, result.value.media);
      ctx.diag?.ui(action, { media: result.value.media, annotation: result.value.id });
    }
    return result;
  };
  handle(IPC.annotationsList, (_e, mediaId?: string) =>
    asResult(() => listAnnotations(requireProject(ctx), typeof mediaId === 'string' ? mediaId : undefined)),
  );
  handle(IPC.annotationsAdd, (_e, input: unknown) => annotationWrite('annotation.add', (p) => addAnnotation(p, input, annotationOptions(p))));
  handle(IPC.annotationsUpdate, (_e, id: string, patch: unknown) => annotationWrite('annotation.update', (p) => updateAnnotation(p, String(id), patch, annotationOptions(p))));
  handle(IPC.annotationsRemove, (_e, id: string) => annotationWrite('annotation.remove', (p) => removeAnnotation(p, String(id))));
  handle(IPC.annotationsRestore, (_e, annotation: unknown) => annotationWrite('annotation.restore', (p) => restoreAnnotation(p, annotation)));

  // Deleting (project/deletion.ts): planned, confirmed in the window, undoable until the next one.
  const deleteDeps = (p: OpenProject) => ({ rendering: (piece: string) => ctx.renders?.rendering(p.dir, piece) ?? false });
  const afterDelete = (done: DeleteDone) => {
    notifyProjectChanged(ctx); // the media list and the file tree
    const w = ctx.window()?.webContents;
    w?.send(IPC.annotationsChangedEvent, null);
    w?.send(IPC.briefsChangedEvent);
    w?.send(IPC.interpretationsChangedEvent, done.target.kind === 'brief' ? done.target.id : null);
    // A piece's own folder: its page reloads; else only the list (a sound's media may be gone).
    w?.send(IPC.piecesChangedEvent, done.target.kind === 'piece' ? { id: done.target.id, kind: 'files' } : { id: null, kind: 'params' });
  };
  handle(IPC.deletionPlan, (_e, target: unknown) =>
    asResult(() => {
      const p = requireProject(ctx);
      return planDelete(p, sanitizeTarget(target), deleteDeps(p));
    }),
  );
  handle(IPC.deletionRun, async (_e, target: unknown, options: unknown) => {
    const result = await asResult(async () => {
      const p = requireProject(ctx);
      const t = sanitizeTarget(target);
      const deleteFile = !!(options && typeof options === 'object' && (options as { deleteFile?: unknown }).deleteFile === true);
      // Analyses of media that go are stopped first (they hold its file open).
      const plan = await planDelete(p, t, deleteDeps(p));
      const media = plan.target.kind === 'media' ? [plan.target.id] : plan.media ? [plan.media] : [];
      for (const task of ctx.tasks.list(p.dir)) {
        if (media.includes(String(task.meta.media)) && (task.state === 'queued' || task.state === 'running')) await ctx.tasks.cancel(task.taskId).catch(() => undefined);
      }
      return { p, plan, done: await runDelete(p, t, { deleteFile }, deleteDeps(p)), deleteFile };
    });
    if (!result.ok) return result;
    const { p, plan, done, deleteFile } = result.value;
    afterDelete(done);
    const a = deletionActivity(done.target);
    ctx.diag?.ui(a.action, a.target, {
      dir: p.dir,
      detail: { ...(plan.annotations !== undefined && { annotations: plan.annotations }), ...(done.target.kind === 'media' && { file: deleteFile }), ...(plan.status && { status: plan.status }), ...(done.media.length > 0 && { media: done.media }) },
    });
    void emptyTrashOf(ctx, p.dir, done.op); // only the last deletion stays undoable
    return { ok: true, value: done } satisfies Result<DeleteDone>;
  });
  handle(IPC.deletionUndo, async (_e, op: unknown) => {
    const result = await asResult(() => undoDelete(requireProject(ctx), String(op)));
    if (result.ok) {
      afterDelete(result.value);
      ctx.diag?.ui('delete.undo', deletionActivity(result.value.target).target, { detail: { kind: result.value.target.kind } });
    }
    return result;
  });

  // Briefs. "Send" marks a draft as sent and copies the guidance text for the harness.
  const briefsChanged = () => ctx.window()?.webContents.send(IPC.briefsChangedEvent);
  handle(IPC.briefsList, () => asResult(() => listBriefs(requireProject(ctx))));
  handle(IPC.briefsCreate, async (_e, input: unknown) => {
    const result = await asResult(() => {
      const p = requireProject(ctx);
      return createBrief(p, input, annotationOptions(p));
    });
    if (result.ok) {
      briefsChanged();
      ctx.diag?.ui('brief.create', { brief: result.value.id });
    }
    return result;
  });
  handle(IPC.briefsUpdate, async (_e, id: string, patch: unknown) => {
    const result = await asResult(() => {
      const p = requireProject(ctx);
      return updateBrief(p, String(id), patch, annotationOptions(p));
    });
    if (result.ok) {
      briefsChanged();
      const fields = patch && typeof patch === 'object' ? Object.keys(patch) : [];
      const status = (patch as { status?: unknown } | null)?.status;
      const action = status === 'done' ? 'brief.done' : status === 'sent' || status === 'draft' ? 'brief.reopen' : 'brief.edit';
      ctx.diag?.ui(action, { brief: result.value.id }, { detail: { fields, status: result.value.status } });
    }
    return result;
  });
  handle(IPC.briefsSend, async (_e, id: string) => {
    const result = await asResult(async () => {
      const p = requireProject(ctx);
      const brief = await markBriefSent(p, String(id), annotationOptions(p));
      const mcpUrl = ctx.mcp?.url();
      const guidance = briefGuidance(brief, { language: ctx.settings.get().language, projectDir: p.dir, briefPath: briefRelativePath(brief.id), ...(mcpUrl && { mcpUrl }) });
      clipboard.writeText(guidance);
      return { brief, guidance, path: briefPath(p.dir, brief.id) };
    });
    if (result.ok) {
      briefsChanged();
      ctx.diag?.ui('brief.send', { brief: result.value.brief.id }, { detail: { status: result.value.brief.status } });
    }
    return result;
  });

  // Interpretations: the agent writes them over MCP (or as files); the person responds here.
  handle(IPC.interpretationsGet, (_e, briefId: string) =>
    asResult(async () => {
      const p = requireProject(ctx);
      return readInterpretation(p, String(briefId), storeOptionsFor(p, ctx));
    }),
  );
  handle(IPC.interpretationsRespond, async (_e, briefId: string, feedback: unknown) => {
    const result = await asResult(async () => {
      const p = requireProject(ctx);
      return (await writeFeedback(p, String(briefId), feedback, storeOptionsFor(p, ctx))).interpretation;
    });
    if (result.ok) {
      ctx.window()?.webContents.send(IPC.interpretationsChangedEvent, String(briefId));
      briefsChanged();
      const decision = (feedback as { decision?: unknown } | null)?.decision;
      const action = decision === 'confirmed' ? 'interpretation.confirm' : decision === 'rejected' ? 'interpretation.reject' : 'interpretation.revise';
      ctx.diag?.ui(action, { brief: String(briefId) }, { detail: { revision: result.value.revision } });
    }
    return result;
  });

  // Pieces: template folders in the project (section 9.2).
  const piecesChanged = (id: string | null, kind: 'params' | 'files') => ctx.window()?.webContents.send(IPC.piecesChangedEvent, { id, kind });
  handle(IPC.piecesList, () => asResult(() => listPieces(requireProject(ctx))));
  handle(IPC.piecesGet, (_e, id: string) => asResult(() => readPiece(requireProject(ctx), String(id))));
  handle(IPC.piecesTemplates, () => listBuiltinTemplates(builtinTemplatesDir()));
  handle(IPC.piecesCreate, async (_e, template: string) => {
    const result = await asResult(async () => {
      const project = requireProject(ctx);
      const piece = await createPiece(project, builtinTemplatesDir(), String(template));
      await pieceHistory(ctx, project).created(piece.id, { by: 'person' });
      return piece;
    });
    if (result.ok) {
      piecesChanged(result.value.id, 'files');
      notifyProjectChanged(ctx);
      ctx.diag?.ui('piece.create', { piece: result.value.id }, { detail: { template: String(template) } });
    }
    return result;
  });
  handle(IPC.piecesSetParams, async (_e, id: string, patch: PieceParamsPatch) => {
    const result = await asResult(async () => {
      const project = requireProject(ctx);
      return (await pieceHistory(ctx, project).change(String(id), { by: 'person' }, () => setPieceParams(project, String(id), sanitizePatch(patch)))).result;
    });
    if (result.ok) {
      ctx.diag?.ui('piece.params', { piece: result.value.id }, { detail: { keys: [...Object.keys(patch?.values ?? {}), ...(patch?.reset ?? [])].slice(0, 20), format: patch?.format !== undefined, audio: patch?.audio !== undefined } });
    }
    return result;
  });

  handle(IPC.piecesHistory, (_e, id: string) => asResult(() => pieceHistory(ctx, requireProject(ctx)).list(String(id))));
  handle(IPC.piecesHistoryDiff, (_e, id: string, a: number, b: number) => asResult(() => pieceHistory(ctx, requireProject(ctx)).diff(String(id), Number(a), Number(b))));
  handle(IPC.piecesRestore, async (_e, id: string, n: number) => {
    const result = await asResult(() => pieceHistory(ctx, requireProject(ctx)).restore(String(id), Number(n), { by: 'person' }));
    if (result.ok) {
      piecesChanged(String(id), 'files');
      ctx.diag?.ui('piece.restore', { piece: String(id) }, { detail: { from: Number(n), step: result.value.n } });
    }
    return result;
  });

  handle(IPC.piecesRender, async (_e, id: string, options: unknown) => {
    const result = await asResult(async () => {
      if (!ctx.renders) throw new AulveError('E_RENDER_FAILED', 'Rendering is not available here');
      return ctx.renders.start(requireProject(ctx), String(id), (options && typeof options === 'object' ? options : {}) as RenderOptionsInput, 'app');
    });
    if (result.ok) ctx.diag?.ui('piece.render', { piece: String(id) }, { detail: { task: result.value.taskId, ...result.value.params } });
    return result;
  });

  handle(IPC.engineState, () => ctx.engine.getState());
  handle(IPC.engineLogs, () => ctx.engine.getLogs());
  handle(IPC.engineRestart, async () => {
    void ctx.engine.restart();
  });

  ctx.engine.onState((state) => ctx.window()?.webContents.send(IPC.engineStateEvent, state));
  ctx.engine.onLog((line) => ctx.window()?.webContents.send(IPC.engineLogEvent, line));
}
