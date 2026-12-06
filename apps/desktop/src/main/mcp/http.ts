/**
 * The MCP Streamable HTTP endpoint (docs/01-DESIGN.md sections 8 and 12):
 * listens on 127.0.0.1 only, requires `Authorization: Bearer <token>`, refuses
 * non-loopback Host headers (DNS rebinding) and web-page origins. Stateless:
 * every POST gets a fresh server, JSON responses, no sessions. Plain Node.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export const MCP_PATH = '/mcp';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** One JSON-RPC message the endpoint received, for the status display. */
export interface McpRequestInfo {
  method: string;
  /** From an `initialize` request. */
  clientInfo?: { name: string; version?: string };
  /** From a `tools/call` request. */
  tool?: string;
}

export interface McpHttpOptions {
  /** 0 picks a free port. */
  port: number;
  /** Read on every request, so a new token applies at once. */
  token: () => string;
  createServer: () => McpServer;
  onRequest?: (info: McpRequestInfo) => void;
}

export interface McpHttpHandle {
  port: number;
  url: string;
  close(): Promise<void>;
}

const digest = (s: string) => createHash('sha256').update(s).digest();

export function isAuthorized(header: string | undefined, token: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  return Boolean(m && token && timingSafeEqual(digest(m[1]!.trim()), digest(token)));
}

/** Host header names that can only be this machine (a DNS-rebinding page sends its own host name). */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]!;
  return LOOPBACK_HOSTS.has(name.toLowerCase());
}

/** MCP clients send no Origin; a web page always does. Loopback origins are let through (the token still applies). */
export function isAllowedOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    const u = new URL(origin);
    return (u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(u.host);
  } catch {
    return false;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

const rpcError = (code: number, message: string) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function describe(messages: unknown): McpRequestInfo[] {
  const list = Array.isArray(messages) ? messages : [messages];
  return list.flatMap((m) => {
    if (!m || typeof m !== 'object' || typeof (m as { method?: unknown }).method !== 'string') return [];
    const { method, params } = m as { method: string; params?: Record<string, unknown> };
    const info: McpRequestInfo = { method };
    const ci = params?.clientInfo as { name?: unknown; version?: unknown } | undefined;
    if (method === 'initialize' && typeof ci?.name === 'string') info.clientInfo = { name: ci.name, ...(typeof ci.version === 'string' && { version: ci.version }) };
    if (method === 'tools/call' && typeof params?.name === 'string') info.tool = params.name;
    return [info];
  });
}

export function startMcpHttp(o: McpHttpOptions): Promise<McpHttpHandle> {
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (path !== MCP_PATH) return sendJson(res, 404, rpcError(-32000, `Not found; the endpoint is ${MCP_PATH}`));
    if (!isLoopbackHost(req.headers.host)) return sendJson(res, 403, rpcError(-32000, 'Forbidden host'));
    if (!isAllowedOrigin(req.headers.origin)) return sendJson(res, 403, rpcError(-32000, 'Cross-origin requests are not allowed'));
    if (!isAuthorized(req.headers.authorization, o.token())) {
      return sendJson(res, 401, rpcError(-32001, 'Unauthorized: send the token from Aulve as "Authorization: Bearer <token>"'), { 'WWW-Authenticate': 'Bearer' });
    }
    // Stateless: no SSE stream to resume (GET) and no session to end (DELETE).
    if (req.method !== 'POST') return sendJson(res, 405, rpcError(-32000, 'Method not allowed'), { Allow: 'POST' });

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      const status = (e as { status?: number }).status ?? 400;
      return sendJson(res, status, rpcError(-32700, status === 413 ? 'Request body too large' : 'Parse error'));
    }
    for (const info of describe(body)) o.onRequest?.(info);

    const server = o.createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  const http = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => sendJson(res, 500, rpcError(-32603, e instanceof Error ? e.message : String(e))));
  });
  return new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(o.port, '127.0.0.1', () => {
      http.off('error', reject);
      const port = (http.address() as AddressInfo).port;
      resolve({
        port,
        url: `http://127.0.0.1:${port}${MCP_PATH}`,
        close: () =>
          new Promise<void>((done) => {
            http.close(() => done());
            http.closeAllConnections();
          }),
      });
    });
  });
}
