/**
 * Runs the MCP endpoint for the app: start/stop with the setting, keeps the
 * token in its own file (not in settings.json, which the window reads), and
 * builds the setup text for clients. Plain Node.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { AulveError } from '@aulve/core';
import type { McpSetupKind, McpState } from '../../shared/api.js';
import { type McpCallEntry, callEntries } from './call-log.js';
import { type McpHttpHandle, type McpRequestInfo, startMcpHttp } from './http.js';
import { type McpBackend, createAulveMcpServer } from './tools.js';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/;
const MASK = '••••••••';

export async function loadOrCreateToken(file: string): Promise<string> {
  try {
    const token = (await readFile(file, 'utf8')).trim();
    if (TOKEN_PATTERN.test(token)) return token;
  } catch {
    // missing: create below
  }
  return writeNewToken(file);
}

export async function writeNewToken(file: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  return token;
}

export function setupText(kind: McpSetupKind, url: string, token: string): string {
  if (kind === 'claude-code') return `claude mcp add --transport http --scope user aulve ${url} --header "Authorization: Bearer ${token}"`;
  return JSON.stringify({ mcpServers: { aulve: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
}

export interface McpManagerOptions {
  tokenFile: string;
  backend: McpBackend;
  /** Overrides the port setting (AULVE_MCP_PORT; 0 picks a free port, for tests). */
  portOverride?: number;
  /** Every request with an id, after it was answered (the call log). */
  onCall?: (entry: McpCallEntry) => void;
  /** A request refused before it reached the server. */
  onRejected?: (status: number, reason: string) => void;
}

export class McpManager {
  private handle: McpHttpHandle | undefined;
  private token = '';
  private state: McpState = { phase: 'off', enabled: false, calls: 0 };
  private readonly listeners = new Set<(s: McpState) => void>();
  private pendingClient: { name: string; version?: string } | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: McpManagerOptions) {}

  getState(): McpState {
    return structuredClone(this.state);
  }

  onState(listener: (s: McpState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Start or stop to match `settings` (also restarts on a port change). Calls run one at a time. */
  apply(settings: { enabled: boolean; port: number }): Promise<McpState> {
    const run = this.queue.then(() => this.applyNow(settings));
    this.queue = run.catch(() => undefined);
    return run;
  }

  stop(): Promise<McpState> {
    return this.apply({ enabled: false, port: 0 });
  }

  async regenerateToken(): Promise<McpState> {
    this.token = await writeNewToken(this.o.tokenFile);
    this.state = { ...this.state, client: undefined };
    this.emit();
    return this.getState();
  }

  /** The setup text with the real token, and the same text masked for display. */
  setup(kind: McpSetupKind): { text: string; masked: string } {
    if (!this.handle || !this.token) throw new AulveError('E_MCP_NOT_RUNNING', 'The MCP server is not running', 'Turn it on in the MCP dialog first.');
    return { text: setupText(kind, this.handle.url, this.token), masked: setupText(kind, this.handle.url, MASK) };
  }

  url(): string | undefined {
    return this.handle?.url;
  }

  /** The token, for redacting logs only. */
  secret(): string {
    return this.token;
  }

  private async applyNow(settings: { enabled: boolean; port: number }): Promise<McpState> {
    const port = this.o.portOverride ?? settings.port;
    if (this.handle && (!settings.enabled || (this.o.portOverride === undefined && this.handle.port !== port))) {
      await this.handle.close();
      this.handle = undefined;
    }
    if (!settings.enabled) {
      this.set({ phase: 'off', enabled: false, url: undefined, port: undefined, error: undefined });
      return this.getState();
    }
    if (this.handle) return this.getState();
    this.set({ phase: 'starting', enabled: true, error: undefined });
    try {
      if (!this.token) this.token = await loadOrCreateToken(this.o.tokenFile);
      this.handle = await startMcpHttp({
        port,
        token: () => this.token,
        createServer: () => createAulveMcpServer(this.o.backend),
        onRequest: (info) => this.record(info),
        onExchange: (x) => {
          if (!this.o.onCall) return;
          const known = this.state.client ? { name: this.state.client.name, ...(this.state.client.version && { version: this.state.client.version }) } : undefined;
          for (const entry of callEntries(x, this.pendingClient ?? known)) this.o.onCall(entry);
        },
        onRejected: (status, reason) => this.o.onRejected?.(status, reason),
      });
      this.set({ phase: 'listening', url: this.handle.url, port: this.handle.port });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const error =
        code === 'EADDRINUSE'
          ? { code: 'E_MCP_PORT_IN_USE', message: `Port ${port} is already in use`, hint: 'Another Aulve or another program uses it; pick another port.' }
          : { code: 'E_MCP_START', message: e instanceof Error ? e.message : String(e) };
      this.set({ phase: 'error', url: undefined, port: undefined, error });
    }
    return this.getState();
  }

  private record(info: McpRequestInfo): void {
    if (info.clientInfo) this.pendingClient = info.clientInfo;
    if (info.method !== 'tools/call') return;
    const who = this.pendingClient ?? (this.state.client ? { name: this.state.client.name, version: this.state.client.version } : { name: 'unknown client' });
    this.set({ calls: this.state.calls + 1, client: { ...who, lastCallAt: new Date().toISOString() } });
  }

  private set(patch: Partial<McpState>): void {
    const next = { ...this.state, ...patch };
    for (const k of Object.keys(next) as Array<keyof McpState>) if (next[k] === undefined) delete next[k];
    this.state = next;
    this.emit();
  }

  private emit(): void {
    const s = this.getState();
    for (const l of this.listeners) l(s);
  }
}
