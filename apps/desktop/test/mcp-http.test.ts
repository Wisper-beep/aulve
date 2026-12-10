import { request } from 'node:http';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { McpState } from '../src/shared/api.js';
import { isAllowedOrigin, isAuthorized, isLoopbackHost } from '../src/main/mcp/http.js';
import { McpManager, setupText } from '../src/main/mcp/manager.js';
import type { McpCallEntry } from '../src/main/mcp/call-log.js';
import type { McpBackend } from '../src/main/mcp/tools.js';
import { AnalysisTasks } from '../src/main/analysis/tasks.js';
import { FakeTaskEngine } from './fake-task-engine.js';
import { EMPTY_UI, sanitizeUiState } from '../src/main/ui-state.js';

let dir: string;
let manager: McpManager;
const backend: McpBackend = {
  appVersion: '0.0.1-test',
  project: () => null,
  ui: () => EMPTY_UI,
  language: () => 'en',
  timeline: async () => ({ kind: 'cfr', fps: [30, 1], frameCount: 1 }),
  listMedia: async () => [],
  importMedia: async () => ({ added: [], duplicates: [], failed: [] }),
  agentName: () => undefined,
  tasks: new AnalysisTasks(new FakeTaskEngine()),
  probe: async () => ({}),
  markers: async () => undefined,
  changed: { annotations: () => undefined, briefs: () => undefined, interpretation: () => undefined, project: () => undefined },
};

const tokenOf = (m: McpManager) => (JSON.parse(m.setup('json').text) as { mcpServers: { aulve: { headers: { Authorization: string } } } }).mcpServers.aulve.headers.Authorization;

/** A raw request, so tests can send the headers a browser or a rebinding page would. */
function raw(url: string, method: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => (text += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const INIT = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } } });
const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aulve-mcp-'));
  manager = new McpManager({ tokenFile: join(dir, 'mcp-token'), backend, portOverride: 0 });
});

afterEach(async () => {
  await manager.stop();
  await rm(dir, { recursive: true, force: true });
});

describe('MCP endpoint checks', () => {
  it('accepts only a matching bearer token', () => {
    expect(isAuthorized('Bearer abc', 'abc')).toBe(true);
    expect(isAuthorized('bearer  abc ', 'abc')).toBe(true);
    expect(isAuthorized('Bearer abd', 'abc')).toBe(false);
    expect(isAuthorized('abc', 'abc')).toBe(false);
    expect(isAuthorized(undefined, 'abc')).toBe(false);
    expect(isAuthorized('Bearer ', '')).toBe(false);
  });

  it('accepts loopback hosts and origins only', () => {
    for (const h of ['127.0.0.1:47821', 'localhost:47821', 'LOCALHOST', '[::1]:47821']) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ['evil.example:47821', '127.0.0.1.evil.example', '', undefined]) expect(isLoopbackHost(h)).toBe(false);
    expect(isAllowedOrigin(undefined)).toBe(true);
    expect(isAllowedOrigin('http://localhost:5173')).toBe(true);
    expect(isAllowedOrigin('https://evil.example')).toBe(false);
    expect(isAllowedOrigin('null')).toBe(false);
  });

  it('keeps only known UI state fields of the right types', () => {
    expect(sanitizeUiState({ mediaId: 'm1', frame: 4.5, selection: { start: 9, end: 3 }, panel: 'x', playing: 'yes', extra: 1 })).toEqual({ ...EMPTY_UI, mediaId: 'm1' });
    expect(sanitizeUiState({ selection: { start: 3, end: 9 }, panel: 'briefs', playing: true }).selection).toEqual({ start: 3, end: 9 });
    expect(sanitizeUiState(null)).toEqual(EMPTY_UI);
  });
});

describe('MCP server', () => {
  it('listens on 127.0.0.1 and refuses requests without the token, from other hosts or web pages', async () => {
    const state = await manager.apply({ enabled: true, port: 47821 });
    expect(state).toMatchObject({ phase: 'listening', enabled: true });
    expect(state.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const url = state.url!;
    const token = tokenOf(manager);
    expect(token).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
    expect((await readFile(join(dir, 'mcp-token'), 'utf8')).trim()).toBe(token.slice(7));

    expect((await raw(url, 'POST', JSON_HEADERS, INIT)).status).toBe(401);
    expect((await raw(url, 'POST', { ...JSON_HEADERS, Authorization: 'Bearer wrong' }, INIT)).status).toBe(401);
    expect((await raw(url, 'POST', { ...JSON_HEADERS, Authorization: token, Host: 'evil.example' }, INIT)).status).toBe(403);
    expect((await raw(url, 'POST', { ...JSON_HEADERS, Authorization: token, Origin: 'https://evil.example' }, INIT)).status).toBe(403);
    expect((await raw(url, 'GET', { Authorization: token })).status).toBe(405);
    expect((await raw(url.replace('/mcp', '/other'), 'POST', { ...JSON_HEADERS, Authorization: token }, INIT)).status).toBe(404);
    expect((await raw(url, 'POST', { ...JSON_HEADERS, Authorization: token }, '{oops')).status).toBe(400);
    const ok = await raw(url, 'POST', { ...JSON_HEADERS, Authorization: token }, INIT);
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.text).result.serverInfo).toMatchObject({ name: 'aulve', version: '0.0.1-test' });
  });

  it('serves an MCP client and records who called', async () => {
    const states: McpState[] = [];
    manager.onState((s) => states.push(s));
    const { url } = await manager.apply({ enabled: true, port: 47821 });
    const client = new Client({ name: 'claude-code', version: '9.9.9' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url!), { requestInit: { headers: { Authorization: tokenOf(manager) } } }));
    expect((await client.listTools()).tools.length).toBe(22);
    const r = (await client.callTool({ name: 'aulve_get_selection', arguments: {} })) as { content: Array<{ text: string }> };
    expect(JSON.parse(r.content[0]!.text)).toMatchObject({ project: null, media: null });
    await client.close();
    expect(manager.getState()).toMatchObject({ calls: 1, client: { name: 'claude-code', version: '9.9.9' } });
    expect(states.some((s) => s.phase === 'starting')).toBe(true);
  });

  it('logs every call with its client, arguments and outcome, and the refused requests', async () => {
    await manager.stop();
    const calls: McpCallEntry[] = [];
    const refused: Array<[number, string]> = [];
    manager = new McpManager({ tokenFile: join(dir, 'mcp-token'), backend, portOverride: 0, onCall: (e) => calls.push(e), onRejected: (s, r) => refused.push([s, r]) });
    const { url } = await manager.apply({ enabled: true, port: 0 });
    const client = new Client({ name: 'some-client', version: '3.1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url!), { requestInit: { headers: { Authorization: tokenOf(manager) } } }));
    await client.callTool({ name: 'aulve_get_selection', arguments: {} });
    await client.callTool({ name: 'aulve_get_brief', arguments: { id: 'b-0001' } });
    await client.close();
    expect((await raw(url!, 'POST', JSON_HEADERS, INIT)).status).toBe(401);
    expect((await raw(url!, 'POST', { ...JSON_HEADERS, Authorization: 'Bearer wrong' }, INIT)).status).toBe(401);
    await new Promise((r) => setTimeout(r, 50));

    const tools = calls.filter((c) => c.kind === 'tool');
    expect(calls[0]).toMatchObject({ kind: 'initialize', client: { name: 'some-client', version: '3.1' }, ok: true });
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ tool: 'aulve_get_selection', args: {}, ok: true, client: { name: 'some-client', version: '3.1' }, httpStatus: 200 });
    expect(tools[1]).toMatchObject({ tool: 'aulve_get_brief', args: { id: 'b-0001' }, ok: false, error: { code: 'E_NO_PROJECT' } });
    expect(tools.every((c) => c.durationMs >= 0)).toBe(true);
    expect(JSON.stringify(calls)).not.toContain(tokenOf(manager).slice('Bearer '.length));
    expect(refused).toEqual([
      [401, 'no token'],
      [401, 'wrong token'],
    ]);
  });

  it('keeps the token across restarts, replaces it on request, and stops', async () => {
    await manager.apply({ enabled: true, port: 47821 });
    const first = tokenOf(manager);
    await manager.stop();
    const again = new McpManager({ tokenFile: join(dir, 'mcp-token'), backend, portOverride: 0 });
    await again.apply({ enabled: true, port: 47821 });
    expect(tokenOf(again)).toBe(first);
    await again.regenerateToken();
    const second = tokenOf(again);
    expect(second).not.toBe(first);
    const url = again.getState().url!;
    expect((await raw(url, 'POST', { ...JSON_HEADERS, Authorization: first }, INIT)).status).toBe(401);
    expect((await raw(url, 'POST', { ...JSON_HEADERS, Authorization: second }, INIT)).status).toBe(200);
    expect(await again.stop()).toMatchObject({ phase: 'off', enabled: false });
    expect(() => again.setup('json')).toThrow(/not running/);
    await expect(raw(url, 'POST', { ...JSON_HEADERS, Authorization: second }, INIT)).rejects.toThrow();
  });

  it('reports a port that is already taken', async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const port = (blocker.address() as { port: number }).port;
    const fixed = new McpManager({ tokenFile: join(dir, 'mcp-token'), backend });
    try {
      expect(await fixed.apply({ enabled: true, port })).toMatchObject({ phase: 'error', error: { code: 'E_MCP_PORT_IN_USE' } });
    } finally {
      await fixed.stop();
      blocker.close();
    }
  });

  it('builds setup text for Claude Code and for JSON clients', () => {
    expect(setupText('claude-code', 'http://127.0.0.1:47821/mcp', 'T')).toBe('claude mcp add --transport http --scope user aulve http://127.0.0.1:47821/mcp --header "Authorization: Bearer T"');
    expect(JSON.parse(setupText('json', 'http://127.0.0.1:47821/mcp', 'T'))).toEqual({ mcpServers: { aulve: { type: 'http', url: 'http://127.0.0.1:47821/mcp', headers: { Authorization: 'Bearer T' } } } });
  });
});
