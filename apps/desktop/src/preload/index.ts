import { contextBridge, ipcRenderer } from 'electron';
import { type AulveApi, type EngineState, IPC, type LogLine } from '../shared/api.js';

const api: AulveApi = {
  app: {
    info: () => ipcRenderer.invoke(IPC.appInfo),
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
    forgetRecent: (dir) => ipcRenderer.invoke(IPC.projectForgetRecent, dir),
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
};

contextBridge.exposeInMainWorld('aulve', api);
