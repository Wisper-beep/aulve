/**
 * Turns one MCP exchange (http.ts) into call-log entries (docs/01-DESIGN.md section 8.5): what
 * was called with which arguments, whether it worked, the error code, and the size of what came
 * back. Picture data and resource contents are never copied; texts are cut by the log. Plain Node.
 */
import type { McpExchange } from './http.js';

export type McpCallKind = 'initialize' | 'tool' | 'resource' | 'list' | 'other';

export interface McpCallEntry {
  kind: McpCallKind;
  method: string;
  /** The JSON-RPC id the client gave. */
  rpcId?: string | number;
  tool?: string;
  uri?: string;
  args?: unknown;
  client?: { name: string; version?: string };
  protocolVersion?: string;
  ok: boolean;
  error?: { code: string; message: string };
  /** What came back, by size only for pictures and resource contents. */
  result?: unknown;
  /** Of the whole POST (a batch shares it). */
  durationMs: number;
  httpStatus: number;
}

const TOOL_ERROR = /^(E_[A-Z0-9_]+):\s*([^\n]*)/;

const base64Bytes = (data: unknown) => (typeof data === 'string' ? Math.floor((data.length * 3) / 4) : undefined);

function contentSummary(items: unknown): unknown[] {
  if (!Array.isArray(items)) return [];
  return items.map((c) => {
    const item = (c ?? {}) as Record<string, unknown>;
    if (item.type === 'text') return { type: 'text', chars: String(item.text ?? '').length, text: item.text };
    if (item.type === 'image' || item.type === 'audio') return { type: item.type, mimeType: item.mimeType, bytes: base64Bytes(item.data) };
    if (item.type === 'resource_link') return { type: item.type, uri: item.uri };
    if (item.type === 'resource') {
      const r = (item.resource ?? {}) as Record<string, unknown>;
      return { type: item.type, uri: r.uri, mimeType: r.mimeType };
    }
    return { type: item.type };
  });
}

function kindOf(method: string): McpCallKind {
  if (method === 'initialize') return 'initialize';
  if (method === 'tools/call') return 'tool';
  if (method === 'resources/read') return 'resource';
  if (method.endsWith('/list') || method === 'resources/templates/list') return 'list';
  return 'other';
}

/**
 * One entry per request with an id (notifications are left out). `client` is the client that
 * named itself last: the endpoint has no sessions, so this is what Aulve knows, not a guess.
 */
export function callEntries(x: McpExchange, client: { name: string; version?: string } | undefined): McpCallEntry[] {
  const answers = new Map<unknown, Record<string, unknown>>();
  for (const r of x.responses ?? []) {
    if (r && typeof r === 'object' && 'id' in r) answers.set((r as { id: unknown }).id, r as Record<string, unknown>);
  }
  const out: McpCallEntry[] = [];
  for (const req of x.requests) {
    if (req.id === undefined) continue;
    const kind = kindOf(req.method);
    const p = req.params ?? {};
    const entry: McpCallEntry = {
      kind,
      method: req.method,
      ...((typeof req.id === 'string' || typeof req.id === 'number') && { rpcId: req.id }),
      ok: x.status < 400,
      durationMs: x.durationMs,
      httpStatus: x.status,
    };
    if (kind === 'initialize') {
      const ci = p.clientInfo as { name?: unknown; version?: unknown } | undefined;
      if (typeof ci?.name === 'string') entry.client = { name: ci.name, ...(typeof ci.version === 'string' && { version: ci.version }) };
      if (typeof p.protocolVersion === 'string') entry.protocolVersion = p.protocolVersion;
    } else if (client) entry.client = client;
    if (kind === 'tool') {
      if (typeof p.name === 'string') entry.tool = p.name;
      entry.args = p.arguments ?? {};
    }
    if (kind === 'resource' && typeof p.uri === 'string') entry.uri = p.uri;

    const answer = answers.get(req.id);
    if (!answer) {
      if (x.responses !== null) {
        entry.ok = false;
        entry.error = { code: 'E_NO_ANSWER', message: `HTTP ${x.status} without an answer to this request` };
      }
      out.push(entry);
      continue;
    }
    const err = answer.error as { code?: unknown; message?: unknown } | undefined;
    if (err) {
      entry.ok = false;
      entry.error = { code: `RPC_${String(err.code ?? '?')}`, message: String(err.message ?? '') };
      out.push(entry);
      continue;
    }
    const result = (answer.result ?? {}) as Record<string, unknown>;
    if (kind === 'tool') {
      const content = contentSummary(result.content);
      entry.result = { content };
      if (result.isError === true) {
        entry.ok = false;
        const text = String((content.find((c) => (c as { type?: string }).type === 'text') as { text?: unknown } | undefined)?.text ?? '');
        const m = TOOL_ERROR.exec(text);
        entry.error = m ? { code: m[1]!, message: m[2]! } : { code: 'E_TOOL', message: text.split('\n')[0] ?? '' };
      }
    } else if (kind === 'resource') {
      const contents = Array.isArray(result.contents) ? (result.contents as Array<Record<string, unknown>>) : [];
      entry.result = {
        contents: contents.map((c) => ({ uri: c.uri, mimeType: c.mimeType, ...(typeof c.text === 'string' ? { chars: c.text.length } : { bytes: base64Bytes(c.blob) }) })),
      };
    } else if (kind === 'initialize') {
      const si = result.serverInfo as { version?: unknown } | undefined;
      entry.result = { protocolVersion: result.protocolVersion, serverVersion: si?.version };
    } else if (kind === 'list') {
      const key = Object.keys(result).find((k) => Array.isArray(result[k]));
      if (key) entry.result = { [key]: (result[key] as unknown[]).length };
    }
    out.push(entry);
  }
  return out;
}
