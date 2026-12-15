import { statSync } from 'node:fs';
import { cp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { BrowserWindow, app, powerSaveBlocker, shell } from 'electron';
import { AnalysisTasks } from './analysis/tasks.js';
import { Diagnostics } from './diagnostics/index.js';
import { EngineManager } from './engine/manager.js';
import { type AppContext, EMPTY_UI, createAndRemember, emptyTrashOf, mcpBackend, openAndRemember, registerIpc } from './ipc.js';
import type { SendToBin } from './project/trash.js';
import { IPC } from '../shared/api.js';
import { McpManager } from './mcp/manager.js';
import { handleMediaProtocol, registerAppSchemes } from './media-protocol.js';
import { absoluteMediaPath } from './project/media-store.js';
import { engineDir, engineEnvDir, logDir, mcpTokenFile, pythonInstallDir, settingsFile, uvCandidates } from './paths.js';
import { SettingsStore } from './settings.js';
import { titleBarOptions } from './window-chrome.js';
import { pieceDir } from './templates/piece-store.js';
import { guardTemplateFrames, handleTemplateProtocol } from './templates/protocol.js';
import { openCapture } from './render/capture.js';
import { engineEncoder } from './render/engine-encoder.js';
import { RenderService } from './render/render-service.js';
import templateRuntime from 'virtual:aulve-template-runtime';
import windowIcon from '../../resources/icon.png?asset';

const smokeMode = process.argv.includes('--smoke');

app.setName('Aulve');
registerAppSchemes();
if (process.env.AULVE_USER_DATA) app.setPath('userData', resolve(process.env.AULVE_USER_DATA));

if (!smokeMode && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void main();
}

let mainWindow: BrowserWindow | undefined;

function createWindow(theme: 'dark' | 'light'): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    title: 'Aulve',
    backgroundColor: theme === 'dark' ? '#141414' : '#f5f5f5',
    autoHideMenuBar: true,
    ...titleBarOptions(theme),
    // macOS takes the icon from the app bundle; Windows and Linux need it on the window.
    ...(process.platform === 'darwin' ? {} : { icon: windowIcon }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => win.show());

  // The renderer never opens windows or navigates away; links go to the system browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  guardTemplateFrames(win.webContents);
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  win.webContents.on('will-navigate', (event, url) => {
    if (!devUrl || !url.startsWith(devUrl)) event.preventDefault();
  });

  if (!app.isPackaged && devUrl) void win.loadURL(devUrl);
  else void win.loadFile(join(__dirname, '../renderer/index.html'));
  return win;
}

async function main(): Promise<void> {
  await app.whenReady();

  // The smoke run reads the settings (engine paths) but keeps its throwaway project out of the recent list.
  const settings = await SettingsStore.load(settingsFile(), app.getLocale(), { readOnly: smokeMode });
  const engineSettings = settings.get().engine;
  const engine = new EngineManager({
    engineDir: engineDir(),
    envDir: engineEnvDir(),
    pythonInstallDir: pythonInstallDir(),
    uvCandidates: uvCandidates(),
    pythonPreference: 'only-managed',
    uvEnv: { UV_PYTHON_INSTALL_MIRROR: engineSettings.pythonInstallMirror, UV_DEFAULT_INDEX: engineSettings.defaultIndex },
  });

  const tasks = new AnalysisTasks(engine);
  const renders = new RenderService({
    tasks,
    encoder: () => engineEncoder((args, opts) => engine.spawnTool(args, {}, opts), (line) => engine.appendLog('engine', `[encode] ${line}`)),
    openFrames: (req, signal) => openCapture(req, signal, guardRenderWindow),
    runtime: templateRuntime,
    // Tests use short segments, so joins and resumes happen in short renders.
    ...(Number(process.env.AULVE_RENDER_SEGMENT_SECONDS) > 0 && { segmentSeconds: Number(process.env.AULVE_RENDER_SEGMENT_SECONDS) }),
    keepAwake: () => {
      const id = powerSaveBlocker.start('prevent-app-suspension');
      return () => powerSaveBlocker.stop(id);
    },
    // The sync report of a finished render: an engine task like any analysis, waited for here.
    analyzeFile: async (args, signal) => {
      const task = await tasks.startFile({ kind: args.kind, path: args.path, outDir: args.outDir, meta: { ...args.meta, source: 'app' } });
      const stop = () => void tasks.cancel(task.taskId).catch(() => undefined);
      signal.addEventListener('abort', stop);
      try {
        return await tasks.wait(task.taskId, 60 * 60_000, signal);
      } finally {
        signal.removeEventListener('abort', stop);
      }
    },
  });
  const ctx: AppContext = { settings, engine, tasks, renders, window: () => mainWindow, currentProject: null, ui: { ...EMPTY_UI }, mcp: null, watcher: null, sendToBin: recycleBin() };
  // The run log and the activity history (docs/01-DESIGN.md section 8.5); not in the smoke run.
  const diag = smokeMode
    ? null
    : new Diagnostics({
        logDir: logDir(),
        secret: () => ctx.mcp?.secret() ?? '',
        detail: () => settings.get().logging.detail,
        activityEnabled: () => settings.get().activity.enabled,
        currentProject: () => ctx.currentProject?.dir ?? null,
        taskLink: (taskId) => ctx.tasks.linkOf(taskId),
        requestStartedTask: (rpcId) => ctx.tasks.takeRequest(rpcId),
        settings: () => {
          const s = settings.get();
          return { language: s.language, theme: s.theme, recentProjects: s.recentProjects.length, engine: s.engine, mcp: s.mcp, logging: s.logging, activity: s.activity };
        },
        facts: () => ({
          aulve: app.getVersion(),
          electron: process.versions.electron,
          chrome: process.versions.chrome,
          node: process.versions.node,
          platform: process.platform,
          arch: process.arch,
          engine: engine.getState().health ? { ...engine.getState().health } : null,
        }),
      });
  ctx.diag = diag;
  if (diag) {
    await diag.init().catch(() => undefined);
    engine.onLog((line) => diag.engineLog(line));
    engine.onState((s) => diag.engineState(s));
    ctx.tasks.onUpdate((t) => diag.task(t));
    // Crashes of the main process: noted (and flushed) without changing what Electron does next.
    process.on('uncaughtExceptionMonitor', (e) => {
      diag.app('uncaught-exception', { message: e.message, stack: e.stack }, 'error');
    });
    process.on('unhandledRejection', (reason) => {
      diag.app('unhandled-rejection', { message: reason instanceof Error ? reason.message : String(reason), ...(reason instanceof Error && { stack: reason.stack }) }, 'error');
      console.error('Unhandled rejection:', reason);
    });
  }
  // AULVE_MCP_PORT overrides the port setting (0 picks a free port: tests, smoke).
  const portEnv = process.env.AULVE_MCP_PORT;
  const portOverride = smokeMode ? 0 : portEnv !== undefined && /^\d+$/.test(portEnv) ? Number(portEnv) : undefined;
  ctx.mcp = new McpManager({
    tokenFile: mcpTokenFile(),
    backend: mcpBackend(ctx),
    ...(portOverride !== undefined && { portOverride }),
    ...(diag && { onCall: (e) => diag.mcpCall(e), onRejected: (status, reason) => diag.mcpRejected(status, reason) }),
  });
  registerIpc(ctx);
  const mediaFile = (id: string) => {
    const project = ctx.currentProject;
    const ref = project?.manifest.media.find((m) => m.id === id);
    return project && ref ? absoluteMediaPath(project.dir, ref) : undefined;
  };
  handleMediaProtocol(mediaFile);
  handleTemplateProtocol({
    runtime: templateRuntime,
    pieceDir: (id) => (ctx.currentProject ? pieceDir(ctx.currentProject, id) : undefined),
    mediaFile,
  });

  if (smokeMode) {
    await runSmoke(ctx);
    return;
  }

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  // `aulve <project-folder>` opens that project at start.
  const projectArg = projectFolderArg(process.argv.slice(1));
  if (projectArg) {
    const opened = await openAndRemember(ctx, projectArg);
    if (!opened.ok) console.error(`aulve: cannot open ${projectArg}: ${opened.error.code} ${opened.error.message}`);
  }

  // Renders draw in hidden windows of their own: they must not keep the app open once its window is gone.
  const mainClosed = () => {
    mainWindow = undefined;
    renders.cancelOthers(null);
  };
  mainWindow = createWindow(settings.get().theme);
  mainWindow.on('closed', mainClosed);
  watchWindow(mainWindow, diag);
  void engine.start();
  void ctx.mcp.apply(settings.get().mcp);

  app.on('activate', () => {
    if (!mainWindow) {
      mainWindow = createWindow(settings.get().theme);
      mainWindow.on('closed', mainClosed);
    }
  });

  let stopping = false;
  app.on('before-quit', (event) => {
    if (stopping) return;
    stopping = true;
    event.preventDefault();
    ctx.watcher?.close();
    renders.cancelOthers(null);
    diag?.app('quit');
    // Deletions left undoable go on to the recycle bin (a few seconds at most; the rest next time).
    const binned = ctx.currentProject ? Promise.race([emptyTrashOf(ctx, ctx.currentProject.dir), new Promise((r) => setTimeout(r, 5000))]) : Promise.resolve();
    void Promise.allSettled([engine.stop(), ctx.mcp?.stop(), binned])
      .then(() => diag?.flush())
      .finally(() => app.quit());
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

/**
 * The system recycle bin. End-to-end tests set AULVE_TRASH_DIR to a folder instead, so a test run
 * leaves nothing in the person's recycle bin.
 */
function recycleBin(): SendToBin {
  const dir = process.env.AULVE_TRASH_DIR;
  if (!dir) return (path) => shell.trashItem(path);
  return async (path) => {
    await mkdir(dir, { recursive: true });
    const to = join(dir, `${Date.now()}-${basename(path)}`);
    try {
      await rename(path, to);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
      await cp(path, to, { recursive: true });
      await rm(path, { recursive: true, force: true });
    }
  };
}

/** A render window shows template pages only: no navigation away, no new windows. */
function guardRenderWindow(win: BrowserWindow): void {
  guardTemplateFrames(win.webContents);
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

/** Window crashes, hangs and errors (uncaught ones included) go to the run log. */
function watchWindow(win: BrowserWindow, diag: Diagnostics | null): void {
  if (!diag) return;
  win.webContents.on('render-process-gone', (_e, details) => diag.window('gone', { reason: details.reason, exitCode: details.exitCode }, 'error'));
  win.on('unresponsive', () => diag.window('unresponsive'));
  win.on('responsive', () => diag.window('responsive', {}, 'info'));
  win.webContents.on('console-message', (event) => {
    const e = event as unknown as { level?: string | number; message?: string; lineNumber?: number; sourceId?: string };
    if (e.level === 'error' || e.level === 3) diag.window('error', { message: e.message, source: e.sourceId, line: e.lineNumber }, 'error');
    else if (e.level === 'warning' || e.level === 2) diag.window('warning', { message: e.message, source: e.sourceId, line: e.lineNumber }, 'debug');
  });
}

/**
 * The project folder given on the command line: the last argument that is an
 * existing directory other than the app itself. Electron and test runners add
 * flags and the entry script in varying positions, so position is not used.
 */
function projectFolderArg(args: string[]): string | undefined {
  const appPath = resolve(app.getAppPath());
  return args
    .filter((a) => !a.startsWith('-'))
    .filter((a) => {
      try {
        return statSync(a).isDirectory() && resolve(a) !== appPath;
      } catch {
        return false;
      }
    })
    .at(-1);
}

async function smokeMcp(ctx: AppContext): Promise<Record<string, unknown>> {
  const mcp = ctx.mcp!;
  const state = await mcp.apply({ enabled: true, port: 0 });
  if (state.phase !== 'listening' || !state.url) throw new Error(`MCP not listening: ${JSON.stringify(state)}`);
  const token = JSON.parse(mcp.setup('json').text).mcpServers.aulve.headers.Authorization as string;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'aulve-smoke', version: '0' } } });
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const denied = await fetch(state.url, { method: 'POST', headers, body });
  const allowed = await fetch(state.url, { method: 'POST', headers: { ...headers, Authorization: token }, body });
  const reply = (await allowed.json()) as { result?: { serverInfo?: { name?: string } } };
  if (denied.status !== 401 || allowed.status !== 200 || reply.result?.serverInfo?.name !== 'aulve') {
    throw new Error(`MCP check failed: ${denied.status} / ${allowed.status} ${JSON.stringify(reply)}`);
  }
  await mcp.stop();
  return { url: state.url, unauthorized: denied.status, initialize: allowed.status, server: reply.result.serverInfo.name };
}

/**
 * `--smoke`: create a project in a folder with Chinese characters and spaces,
 * reopen it, wait for the engine health check, take a screenshot and exit.
 * Writes smoke.json and smoke.png to AULVE_SMOKE_OUT (default ./smoke-output).
 */
async function runSmoke(ctx: AppContext): Promise<void> {
  const started = Date.now();
  const outDir = resolve(process.env.AULVE_SMOKE_OUT ?? 'smoke-output');
  const timeoutMs = Number(process.env.AULVE_SMOKE_TIMEOUT_MS ?? 15 * 60_000);
  await mkdir(outDir, { recursive: true });
  const report: Record<string, unknown> = { ok: false, platform: process.platform, arch: process.arch, packaged: app.isPackaged };
  const finish = async (code: number) => {
    report.durationMs = Date.now() - started;
    report.engineLog = ctx.engine.getLogs().slice(-40).map((l) => `[${l.source}] ${l.text}`);
    await writeFile(join(outDir, 'smoke.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    process.stdout.write(`smoke: ${code === 0 ? 'PASS' : 'FAIL'} (${report.durationMs} ms) -> ${outDir}\n`);
    await ctx.engine.stop();
    app.exit(code);
  };
  const timer = setTimeout(() => {
    report.error = `timed out after ${timeoutMs} ms`;
    void finish(1);
  }, timeoutMs);

  try {
    const projectDir = join(tmpdir(), `aulve-smoke-${Date.now()}`, '项目 测试 smoke');
    const created = await createAndRemember(ctx, projectDir);
    if (!created.ok) throw new Error(`create project failed: ${created.error.code} ${created.error.message}`);
    const reopened = await openAndRemember(ctx, projectDir);
    if (!reopened.ok) throw new Error(`reopen project failed: ${reopened.error.code} ${reopened.error.message}`);
    report.project = { dir: reopened.value.dir, name: reopened.value.manifest.name };

    mainWindow = createWindow(ctx.settings.get().theme);
    const engineState = await ctx.engine.start();
    report.engine = engineState;
    if (engineState.phase !== 'ready') throw new Error(`engine not ready: ${engineState.error?.code} ${engineState.error?.message}`);

    const resolved = await ctx.engine.request('frame_address.resolve', {
      address: '07s30f',
      timeline: { kind: 'cfr', fps: [30000, 1001], frameCount: 600 },
    });
    report.frameAddressRoundTrip = resolved;

    // MCP endpoint in the built app: refuses a request without the token, answers initialize with it.
    report.mcp = await smokeMcp(ctx);

    await new Promise((r) => setTimeout(r, 2_000)); // let the renderer paint the ready state
    // Capturing can fail transiently under a virtual display (Chromium "UnknownVizError"); retry a few times.
    const win = mainWindow;
    let image: Electron.NativeImage | undefined;
    for (let attempt = 1; !image; attempt++) {
      try {
        image = await win.webContents.capturePage();
      } catch (e) {
        report.captureRetries = attempt;
        if (attempt >= 5) throw e;
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
    await writeFile(join(outDir, 'smoke.png'), image.toPNG());
    report.ok = true;
    clearTimeout(timer);
    await finish(0);
  } catch (e) {
    clearTimeout(timer);
    report.error = e instanceof Error ? e.message : String(e);
    await finish(1);
  }
}
