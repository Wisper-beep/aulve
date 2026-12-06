import { type BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { app } from 'electron';
import { isAulveError } from '@aulve/core';
import { type AppInfo, IPC, type OpenProject, type Result, type SettingsPatch } from '../shared/api.js';
import type { EngineManager } from './engine/manager.js';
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

  ipcMain.handle(IPC.engineState, () => ctx.engine.getState());
  ipcMain.handle(IPC.engineLogs, () => ctx.engine.getLogs());
  ipcMain.handle(IPC.engineRestart, async () => {
    void ctx.engine.restart();
  });

  ctx.engine.onState((state) => ctx.window()?.webContents.send(IPC.engineStateEvent, state));
  ctx.engine.onLog((line) => ctx.window()?.webContents.send(IPC.engineLogEvent, line));
}
