/**
 * Starts and supervises the Python analysis engine.
 *
 * Bootstrap: locate uv -> `uv sync` into a private environment (uv downloads
 * Python on first run) -> spawn `python -m aulve_engine serve` -> wait for the
 * `engine.ready` notification -> `engine.health`.
 *
 * Plain Node (no Electron imports) so it can be tested without a window.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { delimiter, join, resolve as resolve_, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { AulveError, type AulveErrorInfo, isAulveError } from '@aulve/core';
import type { EngineHealth, EngineState, LogLine } from '../../shared/api.js';
import { JsonRpcLineClient } from './rpc-client.js';

export const ENGINE_PROTOCOL_VERSION = 1;

export interface EngineManagerOptions {
  /** Folder with pyproject.toml, uv.lock, .python-version and src/aulve_engine. */
  engineDir: string;
  /** Virtual environment managed by Aulve (never the developer's engine/.venv). */
  envDir: string;
  /** Where uv installs managed Python (UV_PYTHON_INSTALL_DIR). Defaults to uv's own location. */
  pythonInstallDir?: string;
  /** uv binaries to try before searching PATH (e.g. AULVE_UV, the bundled copy). */
  uvCandidates?: string[];
  /** uv's Python preference; the app uses only-managed so a system or conda Python cannot interfere. */
  pythonPreference?: 'only-managed' | 'managed' | 'system';
  /** Extra environment for uv, e.g. UV_DEFAULT_INDEX / UV_PYTHON_INSTALL_MIRROR. */
  uvEnv?: Record<string, string | undefined>;
  readyTimeoutMs?: number;
  maxLogLines?: number;
}

const isWindows = process.platform === 'win32';

export function findOnPath(command: string, pathValue = process.env.PATH ?? process.env.Path ?? ''): string | undefined {
  const names = isWindows ? [`${command}.exe`, command] : [command];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir.replace(/^"(.*)"$/, '$1'), name);
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function locateUv(candidates: readonly string[] = []): string | undefined {
  for (const c of candidates) if (c && isFile(c)) return c;
  return findOnPath('uv');
}

export function venvPython(envDir: string): string {
  return isWindows ? join(envDir, 'Scripts', 'python.exe') : join(envDir, 'bin', 'python');
}

/** Environment without variables that would point uv or Python somewhere else. */
function cleanEnv(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['PYTHONHOME', 'PYTHONPATH', 'PYTHONSTARTUP', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'UV_PROJECT_ENVIRONMENT']) delete env[key];
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined || v === '') delete env[k];
    else env[k] = v;
  }
  return env;
}

function toInfo(e: unknown, fallbackCode: string): AulveErrorInfo {
  if (isAulveError(e)) return e.toJSON();
  return { code: fallbackCode, message: e instanceof Error ? e.message : String(e) };
}

export class EngineManager {
  private state: EngineState = { phase: 'idle' };
  private readonly logLines: LogLine[] = [];
  private readonly stateListeners = new Set<(s: EngineState) => void>();
  private readonly logListeners = new Set<(l: LogLine) => void>();
  private readonly notificationListeners = new Set<(method: string, params: unknown) => void>();
  private child: ChildProcess | undefined;
  private client: JsonRpcLineClient | undefined;
  private running: Promise<EngineState> | undefined;
  /** Incremented on every start/stop so stale async steps can tell they were cancelled. */
  private generation = 0;

  constructor(private readonly options: EngineManagerOptions) {}

  getState(): EngineState {
    return this.state;
  }

  getLogs(): LogLine[] {
    return [...this.logLines];
  }

  onState(listener: (s: EngineState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  onLog(listener: (l: LogLine) => void): () => void {
    this.logListeners.add(listener);
    return () => this.logListeners.delete(listener);
  }

  /** Engine notifications (e.g. task.update), from this and every later engine process. */
  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  /** Start the engine (no-op if it is already starting or running). Resolves with the final state; never rejects. */
  start(): Promise<EngineState> {
    if (this.running) return this.running;
    if (this.state.phase === 'ready') return Promise.resolve(this.state);
    const gen = ++this.generation;
    this.running = this.bootstrap(gen).finally(() => {
      if (this.generation === gen) this.running = undefined;
    });
    return this.running;
  }

  async stop(): Promise<void> {
    this.generation++;
    this.running = undefined;
    const child = this.child;
    const client = this.client;
    this.child = undefined;
    this.client = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      try {
        await client?.request('engine.shutdown', {}, 3_000);
      } catch {
        // fall through to kill
      }
      const timeout = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3_000));
      if ((await Promise.race([exited, timeout])) === 'timeout') child.kill();
    }
    client?.close(new AulveError('E_ENGINE_STOPPED', 'The engine was stopped'));
    this.setState({ phase: 'stopped' });
  }

  async restart(): Promise<EngineState> {
    await this.stop();
    return this.start();
  }

  /** Call an engine method. Rejects with AulveError if the engine is not ready. */
  request<T>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    if (!this.client || this.state.phase !== 'ready') {
      return Promise.reject(new AulveError('E_ENGINE_NOT_READY', 'The analysis engine is not running', 'Wait for it to start, or restart it from the status bar.'));
    }
    return this.client.request<T>(method, params, timeoutMs);
  }

  // -------------------------------------------------------------------------

  private setState(state: EngineState): void {
    this.state = state;
    for (const l of this.stateListeners) l(state);
  }

  /** Add a line to the engine log (shown in the inspector), e.g. from a tool process. */
  appendLog(source: LogLine['source'], text: string): void {
    this.log(source, text);
  }

  private log(source: LogLine['source'], text: string): void {
    const line: LogLine = { t: Date.now(), source, text };
    this.logLines.push(line);
    const max = this.options.maxLogLines ?? 1000;
    if (this.logLines.length > max) this.logLines.splice(0, this.logLines.length - max);
    for (const l of this.logListeners) l(line);
  }

  private async bootstrap(gen: number): Promise<EngineState> {
    const started = Date.now();
    const cancelled = () => this.generation !== gen;
    try {
      this.setState({ phase: 'locating-uv' });
      const uv = locateUv(this.options.uvCandidates);
      if (!uv) {
        throw new AulveError(
          'E_UV_NOT_FOUND',
          'uv was not found, so the Python environment cannot be prepared',
          'Reinstall Aulve (it ships uv), or install uv from https://docs.astral.sh/uv/ and restart. You can also set AULVE_UV to the uv executable.',
        );
      }
      this.log('app', `uv: ${uv}`);
      if (!existsSync(join(this.options.engineDir, 'pyproject.toml'))) {
        throw new AulveError('E_ENGINE_MISSING', `Engine sources not found in ${this.options.engineDir}`, 'Reinstall Aulve.');
      }

      this.setState({ phase: 'preparing', detail: 'uv sync' });
      await this.uvSync(uv, cancelled);
      if (cancelled()) return this.state;

      // A Python whose standard library lost files (e.g. a temp-folder cleanup) still starts, but
      // borrows modules from any other Python it finds and fails later in odd places. Check it;
      // reinstall Aulve's own copy once if it is broken.
      const problem = await this.checkPython();
      if (problem) {
        this.log('app', `Python is damaged (${problem}); reinstalling it`);
        this.setState({ phase: 'preparing', detail: 'repairing Python' });
        await this.removeBrokenPython();
        await this.uvSync(uv, cancelled);
        if (cancelled()) return this.state;
        const still = await this.checkPython();
        if (still) {
          throw new AulveError(
            'E_PYTHON_BROKEN',
            `The engine's Python is damaged: ${still}`,
            `Delete ${this.options.envDir} and the Python folder next to it, then restart the engine.`,
          );
        }
      }

      this.setState({ phase: 'starting' });
      const health = await this.spawnEngine(cancelled);
      if (cancelled()) return this.state;

      const ready: EngineState = { phase: 'ready', health, startupMs: Date.now() - started };
      this.log('app', `engine ready: aulve-engine ${health.version}, Python ${health.python} (${ready.startupMs} ms)`);
      this.setState(ready);
      return ready;
    } catch (e) {
      if (cancelled()) return this.state;
      const error = toInfo(e, 'E_ENGINE_START');
      this.log('app', `engine failed: ${error.code}: ${error.message}`);
      this.child?.kill();
      this.child = undefined;
      this.client = undefined;
      const failed: EngineState = { phase: 'error', error };
      this.setState(failed);
      return failed;
    }
  }

  /**
   * Run the environment's Python in isolated mode and check that its standard library (os, ssl,
   * encodings) comes from its own base install; null when it is whole, else what is wrong.
   */
  checkPython(): Promise<string | null> {
    const python = venvPython(this.options.envDir);
    if (!existsSync(python)) return Promise.resolve(`no ${python}`);
    const script = [
      'import json, os, sys',
      'import encodings, ssl',
      'print(json.dumps({"os": os.__file__, "base": sys.base_prefix}))',
    ].join('; ');
    return new Promise((resolve) => {
      const proc = spawn(python, ['-I', '-c', script], { env: cleanEnv({ PYTHONUTF8: '1' }), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      proc.stdout.on('data', (d: Buffer) => (out += d.toString()));
      proc.stderr.on('data', (d: Buffer) => (err += d.toString()));
      const timer = setTimeout(() => proc.kill(), 30_000);
      proc.on('error', (e) => {
        clearTimeout(timer);
        resolve(`cannot run ${python}: ${e.message}`);
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        const lastErr = err.trim().split(/\r?\n/).pop() ?? '';
        if (code !== 0) return resolve(`exit code ${code}: ${lastErr}`);
        if (/could not find platform/i.test(err)) return resolve(err.trim().split(/\r?\n/)[0] ?? 'standard library not found');
        try {
          const r = JSON.parse(out.trim().split(/\r?\n/).pop() ?? '') as { os: string; base: string };
          const norm = (p: string) => resolve_(p).toLowerCase();
          if (!norm(r.os).startsWith(norm(r.base))) return resolve(`os comes from ${r.os}, not from ${r.base}`);
          resolve(null);
        } catch {
          resolve(`unexpected output: ${out.trim().slice(0, 200)}`);
        }
      });
    });
  }

  /** Remove the environment and, when it is Aulve's own (under pythonInstallDir), its base Python. */
  private async removeBrokenPython(): Promise<void> {
    const { envDir, pythonInstallDir } = this.options;
    if (pythonInstallDir) {
      try {
        const cfg = await readFile(join(envDir, 'pyvenv.cfg'), 'utf8');
        const home = /^home\s*=\s*(.+)$/m.exec(cfg)?.[1]?.trim();
        // home is the folder with python.exe (Windows) or its bin/ (elsewhere); remove the install it belongs to.
        if (home) {
          const install = resolve_(process.platform === 'win32' ? home : join(home, '..'));
          const root = resolve_(pythonInstallDir);
          if (install.toLowerCase().startsWith(root.toLowerCase() + sep.toLowerCase())) {
            this.log('app', `removing ${install}`);
            await rm(install, { recursive: true, force: true });
          }
        }
      } catch {
        // no pyvenv.cfg: only the environment goes
      }
    }
    this.log('app', `removing ${envDir}`);
    await rm(envDir, { recursive: true, force: true });
  }

  private uvSync(uv: string, cancelled: () => boolean): Promise<void> {
    const { engineDir, envDir, pythonInstallDir, pythonPreference = 'only-managed', uvEnv = {} } = this.options;
    const args = ['sync', '--project', engineDir, '--frozen', '--no-dev', '--no-install-project', '--color', 'never'];
    const env = cleanEnv({
      ...uvEnv,
      UV_PROJECT_ENVIRONMENT: envDir,
      UV_PYTHON_PREFERENCE: pythonPreference,
      UV_PYTHON_INSTALL_DIR: pythonInstallDir,
      UV_NO_PROGRESS: '1',
      NO_COLOR: '1',
    });
    this.log('app', `uv ${args.join(' ')}`);
    return new Promise<void>((resolve, reject) => {
      const proc = spawn(uv, args, { env, cwd: engineDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const tail: string[] = [];
      const onLine = (text: string) => {
        this.log('uv', text);
        tail.push(text);
        if (tail.length > 8) tail.shift();
        if (!cancelled()) this.setState({ phase: 'preparing', detail: text.slice(0, 200) });
      };
      createInterface({ input: proc.stdout }).on('line', onLine);
      createInterface({ input: proc.stderr }).on('line', onLine);
      proc.on('error', (e) => reject(new AulveError('E_UV_FAILED', `Could not run uv: ${e.message}`, 'Check that the uv executable is not blocked by antivirus software.')));
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else
          reject(
            new AulveError(
              'E_UV_FAILED',
              `uv sync failed (exit code ${code})`,
              `Check the network or set a Python / PyPI mirror in settings. Last output: ${tail.join(' | ') || '(none)'}`,
            ),
          );
      });
    });
  }

  /**
   * Start `python -m aulve_engine <args>` in the engine's environment, beside the JSON-RPC
   * server: for long jobs such as downloads that should not hold up analysis requests.
   */
  spawnTool(args: string[], extraEnv: Record<string, string> = {}, opts: { stdin?: boolean } = {}): ChildProcess {
    if (this.state.phase !== 'ready') throw new AulveError('E_ENGINE_NOT_READY', 'The analysis engine is not running', 'Wait for it to start, or restart it from the status bar.');
    const { engineDir, envDir } = this.options;
    const env = cleanEnv({ PYTHONPATH: join(engineDir, 'src'), PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1', ...extraEnv });
    return spawn(venvPython(envDir), ['-P', '-u', '-m', 'aulve_engine', ...args], { env, cwd: engineDir, windowsHide: true, stdio: [opts.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  }

  private spawnEngine(cancelled: () => boolean): Promise<EngineHealth> {
    const { engineDir, envDir, readyTimeoutMs = 60_000 } = this.options;
    const python = venvPython(envDir);
    if (!existsSync(python)) {
      return Promise.reject(new AulveError('E_ENGINE_START', `Python was not found in ${envDir}`, 'Restart the engine; if it keeps failing, delete that folder and restart.'));
    }
    const env = cleanEnv({
      PYTHONPATH: join(engineDir, 'src'),
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONDONTWRITEBYTECODE: '1',
    });
    // -P: do not put the working directory on sys.path; -u: unbuffered stdio.
    const args = ['-P', '-u', '-m', 'aulve_engine', 'serve'];
    this.log('app', `${python} ${args.join(' ')}`);
    const child = spawn(python, args, { env, cwd: engineDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;

    const stderrTail: string[] = [];
    createInterface({ input: child.stderr! }).on('line', (text) => {
      this.log('engine', text);
      stderrTail.push(text);
      if (stderrTail.length > 10) stderrTail.shift();
    });
    const client = new JsonRpcLineClient(child.stdin!, child.stdout!, (noise) => this.log('engine', `[stdout] ${noise}`));
    this.client = client;
    client.onNotification((method, params) => {
      if (this.client !== client) return;
      for (const l of this.notificationListeners) l(method, params);
    });

    child.on('exit', (code, signal) => {
      client.close(new AulveError('E_ENGINE_EXITED', `The engine exited (code ${code ?? signal})`));
      if (this.child !== child) return; // stopped on purpose or replaced
      this.child = undefined;
      this.client = undefined;
      if (this.state.phase === 'ready') {
        this.log('app', `engine exited unexpectedly (code ${code ?? signal})`);
        this.setState({
          phase: 'error',
          error: {
            code: 'E_ENGINE_EXITED',
            message: `The analysis engine stopped unexpectedly (code ${code ?? signal})`,
            hint: `Restart it from the status bar. Last engine output: ${stderrTail.join(' | ') || '(none)'}`,
          },
        });
      }
    });

    return new Promise<EngineHealth>((resolve, reject) => {
      let settled = false;
      const fail = (e: AulveError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      };
      const timer = setTimeout(
        () => fail(new AulveError('E_ENGINE_TIMEOUT', `The engine did not report ready within ${readyTimeoutMs} ms`, `Last engine output: ${stderrTail.join(' | ') || '(none)'}`)),
        readyTimeoutMs,
      );
      child.once('error', (e) => fail(new AulveError('E_ENGINE_START', `Could not start Python: ${e.message}`)));
      child.once('exit', (code, signal) =>
        fail(new AulveError('E_ENGINE_EXITED', `The engine exited during startup (code ${code ?? signal})`, `Last engine output: ${stderrTail.join(' | ') || '(none)'}`)),
      );
      const off = client.onNotification((method) => {
        if (method !== 'engine.ready' || settled) return;
        off();
        client
          .request<EngineHealth>('engine.health', {}, 10_000)
          .then((health) => {
            if (cancelled()) return fail(new AulveError('E_ENGINE_STOPPED', 'Startup was cancelled'));
            if (!health?.ok || health.protocol !== ENGINE_PROTOCOL_VERSION) {
              return fail(
                new AulveError('E_ENGINE_PROTOCOL', `Engine protocol ${health?.protocol} does not match the app (${ENGINE_PROTOCOL_VERSION})`, 'Reinstall Aulve so the app and engine versions match.'),
              );
            }
            settled = true;
            clearTimeout(timer);
            resolve(health);
          })
          .catch((e: unknown) => fail(isAulveError(e) ? e : new AulveError('E_ENGINE_START', String(e))));
      });
    });
  }
}
