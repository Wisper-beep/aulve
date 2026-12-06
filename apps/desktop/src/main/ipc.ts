import { type BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import { app } from 'electron';
import { AulveError, briefGuidance, isAulveError } from '@aulve/core';
import { type Annotation, type AppInfo, IPC, type ImportMode, type OpenProject, type Result, type SettingsPatch } from '../shared/api.js';
import type { EngineManager } from './engine/manager.js';
import { briefPath, briefRelativePath, createBrief, listBriefs, markBriefSent, updateBrief } from './project/brief-store.js';
import { type StoreOptions, addAnnotation, listAnnotations, removeAnnotation, restoreAnnotation, updateAnnotation } from './project/annotation-store.js';
import { MEDIA_EXTENSIONS, importMedia, listMedia, loadPeaks, loadTimeline } from './project/media-store.js';
import { createProject, openProject } from './project/project-store.js';
import type { SettingsStore } from './settings.js';

export interface AppContext {
  settings: SettingsStore;
  engine: EngineManager;
  window: () => BrowserWindow | undefined;
  currentProject: OpenProject | null;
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

function requireProject(ctx: AppContext): OpenProject {
  if (!ctx.currentProject) throw new AulveError('E_NO_PROJECT', 'No project is open', 'Create or open a project first.');
  return ctx.currentProject;
}

export async function openAndRemember(ctx: AppContext, dir: string): Promise<Result<OpenProject>> {
  const result = await asResult(() => openProject(dir));
  if (result.ok) {
    ctx.currentProject = result.value;
    await ctx.settings.addRecent(result.value.dir);
  }
  return result;
}

export async function createAndRemember(ctx: AppContext, dir: string): Promise<Result<OpenProject>> {
  const result = await asResult(() => createProject(dir, { appVersion: app.getVersion() }));
  if (result.ok) {
    ctx.currentProject = result.value;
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
  ipcMain.handle(IPC.settingsUpdate, (_e, patch: SettingsPatch) => ctx.settings.update(patch));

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
  ipcMain.handle(IPC.mediaList, () => asResult(() => listMedia(requireProject(ctx))));
  ipcMain.handle(IPC.mediaTimeline, (_e, id: string) => asResult(() => loadTimeline(requireProject(ctx), String(id))));
  ipcMain.handle(IPC.mediaPeaks, (_e, id: string) =>
    asResult(() => loadPeaks(requireProject(ctx), String(id), (method, params, timeoutMs) => ctx.engine.request(method, params, timeoutMs))),
  );

  // Annotations. Every successful write tells the renderer which media changed.
  const annotationOptions = (project: OpenProject): StoreOptions => ({
    timeline: async (mediaId) => (await loadTimeline(project, mediaId)).timeline,
  });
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
      const guidance = briefGuidance(brief, { language: ctx.settings.get().language, projectDir: p.dir, briefPath: briefRelativePath(brief.id) });
      clipboard.writeText(guidance);
      return { brief, guidance, path: briefPath(p.dir, brief.id) };
    });
    if (result.ok) briefsChanged();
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
