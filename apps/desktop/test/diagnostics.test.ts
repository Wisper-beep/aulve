import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callEntries } from '../src/main/mcp/call-log.js';
import type { AnalysisTask } from '../src/shared/api.js';
import { ActivityLog, paramsForHistory } from '../src/main/diagnostics/activity.js';
import { Diagnostics, type DiagnosticsOptions } from '../src/main/diagnostics/index.js';
import { LOG_MAX_STRING, type LogDetail, RunLog } from '../src/main/diagnostics/log.js';
import { REDACTED, isSensitiveKey, redactText, redactValue } from '../src/main/diagnostics/redact.js';
import { mcpActivity, mcpLogFields } from '../src/main/diagnostics/sources.js';
import { crc32 } from '../src/main/diagnostics/zip.js';
import type { McpCallEntry } from '../src/main/mcp/call-log.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aulve diag 测试 '));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const TOKEN = 'tok_abcdefghijklmnopqrstuvwxyz0123456789';
const FACTS = { aulve: '0.9.0-test', electron: '1', chrome: '1', node: '1', platform: 'win32', arch: 'x64', engine: { version: '0.4.0' } };

/** The files of a zip written by zip.ts (stored or deflated, no zip64). */
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const method = buf.readUInt16LE(at + 8);
    const crc = buf.readUInt32LE(at + 14);
    const packed = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const extra = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString('utf8');
    const body = buf.subarray(at + 30 + nameLen + extra, at + 30 + nameLen + extra + packed);
    const data = method === 8 ? inflateRawSync(body) : Buffer.from(body);
    expect(crc32(data)).toBe(crc);
    out.set(name, data);
    at += 30 + nameLen + extra + packed;
  }
  expect(buf.readUInt32LE(buf.length - 22)).toBe(0x06054b50);
  return out;
}

describe('redaction', () => {
  it('removes tokens, bearer values, secret query values, e-mails and the home folder', () => {
    const home = 'C:\\Users\\Ann';
    const text = [
      `token ${TOKEN} here`,
      'Authorization: Bearer abc.def-ghi',
      'https://x.test/v?id=3&access_token=s3cr3t&b=2',
      'mail ann.lee@example.com now',
      'C:\\Users\\Ann\\Videos\\a.mp4 and c:/users/ann/Desktop and "C:\\\\Users\\\\Ann\\\\x"',
      'C:\\Users\\Anna\\keep',
    ].join('\n');
    const out = redactText(text, { secrets: [TOKEN], home });
    expect(out).not.toContain(TOKEN);
    expect(out).toContain(`token ${REDACTED} here`);
    expect(out).toContain(`Bearer ${REDACTED}`);
    expect(out).toContain(`access_token=${REDACTED}&b=2`);
    expect(out).toContain('[email]');
    expect(out).not.toContain('ann.lee');
    expect(out).toContain('~\\Videos\\a.mp4');
    expect(out).toContain('~/Desktop');
    expect(out).toContain('"~\\\\x"');
    expect(out).toContain('C:\\Users\\Anna\\keep');
    expect(redactText('x'.repeat(50), { maxString: 10 })).toBe(`${'x'.repeat(10)}…(+40 chars)`);
    // Short secrets are not used (they would blank ordinary words).
    expect(redactText('the abc way', { secrets: ['abc'] })).toBe('the abc way');
  });

  it('empties sensitive keys by their last word, nested, and keeps counts', () => {
    for (const k of ['token', 'apiKey', 'api_key', 'access_token', 'Authorization', 'password', 'clientSecret', 'cookie', 'set-cookie']) expect(isSensitiveKey(k), k).toBe(true);
    for (const k of ['tokens', 'tokenCount', 'approxTokens', 'keyframes', 'key', 'monkey', 'author']) expect(isSensitiveKey(k), k).toBe(false);
    const v = redactValue({ a: { apiKey: 'x', list: [{ password: 'p', ok: 'C:\\Users\\Ann\\f' }] }, tokens: 3 }, { home: 'C:\\Users\\Ann' });
    expect(v).toEqual({ a: { apiKey: REDACTED, list: [{ password: REDACTED, ok: '~\\f' }] }, tokens: 3 });
  });
});

describe('run log', () => {
  it('writes one redacted file per run, keeps debug entries only when detailed, starts a new part past the size cap and reads by run or time', async () => {
    let now = new Date('2026-12-01T10:00:00Z');
    let detail: LogDetail = 'standard';
    const log = new RunLog({ dir, detail: () => detail, redact: () => ({ secrets: [TOKEN] }), now: () => now, run: 'aaaaaa', maxFileBytes: 600 });
    expect(log.write('info', 'app', 'start', { aulve: '0.9.0' })).toMatchObject({ level: 'info', cat: 'app', run: 'aaaaaa', event: 'start' });
    expect(log.write('debug', 'mcp', 'tool', { tool: 'aulve_scan' })).toBeNull();
    detail = 'verbose';
    log.write('debug', 'mcp', 'tool', { tool: 'aulve_get_brief', args: { brief: 'b-0001', token: 'x' }, note: `carries ${TOKEN}`, long: 'y'.repeat(LOG_MAX_STRING + 5) });
    now = new Date('2026-12-01T10:05:00Z');
    log.write('warn', 'engine', 'state', { phase: 'failed' });
    await log.flush();

    // The long entry does not fit after the first: it starts part 2, and the next one part 3.
    const files = (await readdir(dir)).sort();
    expect(files).toEqual(['aulve-20261201-100000-aaaaaa.2.jsonl', 'aulve-20261201-100000-aaaaaa.3.jsonl', 'aulve-20261201-100000-aaaaaa.jsonl']);
    const raw = (await Promise.all(files.map((f) => readFile(join(dir, f), 'utf8')))).join('');
    expect(raw).not.toContain(TOKEN);
    const entries = await log.read({ runs: ['aaaaaa'] });
    expect(entries.map((e) => e.event)).toEqual(['start', 'tool', 'state']);
    expect(entries[1]).toMatchObject({ args: { brief: 'b-0001', token: REDACTED } });
    expect(String(entries[1]!.long).length).toBeLessThan(LOG_MAX_STRING + 30);
    expect((await log.read({ from: '2026-12-01T10:01:00Z' })).map((e) => e.event)).toEqual(['state']);
    expect(await log.runs()).toMatchObject([
      { run: 'aaaaaa', startedAt: '2026-12-01T10:00:00.000Z', files: ['aulve-20261201-100000-aaaaaa.jsonl', 'aulve-20261201-100000-aaaaaa.2.jsonl', 'aulve-20261201-100000-aaaaaa.3.jsonl'] },
    ]);

    // A line cut by a crash is skipped.
    const second = join(dir, 'aulve-20261201-100000-aaaaaa.3.jsonl');
    await writeFile(second, `${await readFile(second, 'utf8')}{"t":"2026-12-01T10:`, 'utf8');
    expect(await log.read()).toHaveLength(3);
  });

  it('removes runs past the retention period or beyond the newest ones, never the current run, and never throws when it cannot write', async () => {
    const make = async (stamp: string, run: string) => writeFile(join(dir, `aulve-${stamp}-${run}.jsonl`), '{}\n');
    await make('20261001-080000', '000001'); // older than 30 days
    for (let i = 0; i < 4; i++) await make(`2026120${i + 1}-080000`, `00000${i + 2}`);
    await writeFile(join(dir, 'notes.txt'), 'not a log');
    const log = new RunLog({ dir, detail: () => 'standard', redact: () => ({}), now: () => new Date('2026-12-09T08:00:00Z'), run: 'cccccc', maxRuns: 3 });
    log.write('info', 'app', 'start');
    await log.flush();
    await log.prune();
    expect((await readdir(dir)).sort()).toEqual(['aulve-20261203-080000-000004.jsonl', 'aulve-20261204-080000-000005.jsonl', 'aulve-20261209-080000-cccccc.jsonl', 'notes.txt']);
    expect((await log.runs()).map((r) => r.run)).toEqual(['cccccc', '000005', '000004']);

    // The log folder is a file: writes are lost, nothing throws, the caller goes on.
    const blocked = join(dir, 'notes.txt');
    const broken = new RunLog({ dir: blocked, detail: () => 'standard', redact: () => ({}) });
    expect(() => broken.write('error', 'app', 'x', { a: 1 })).not.toThrow();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => broken.write('info', 'app', 'cycle', cyclic)).not.toThrow();
    await expect(broken.flush()).resolves.toBeUndefined();
  });
});

describe('activity history', () => {
  it('records per project and month, keeps repeated reads once per 30 s and outside changes once per run, and can be turned off and cleared', async () => {
    let now = new Date('2026-12-09T08:00:00Z');
    let enabled = true;
    const project = join(dir, 'p');
    const activity = new ActivityLog({ run: 'r1', enabled: () => enabled, redact: () => ({ secrets: [TOKEN] }), now: () => now });
    const agent = { kind: 'agent' as const, client: { name: 'cli', version: '2' } };
    expect(activity.record(project, { actor: { kind: 'person' }, via: 'ui', action: 'brief.send', target: { brief: 'b-0001' }, result: 'ok' })).toMatchObject({ v: 1, run: 'r1', action: 'brief.send' });
    activity.record(project, { actor: agent, via: 'mcp', action: 'brief.read', target: { brief: 'b-0001' }, result: 'ok' });
    now = new Date('2026-12-09T08:00:20Z');
    expect(activity.record(project, { actor: agent, via: 'mcp', action: 'brief.read', target: { brief: 'b-0001' }, result: 'ok' })).toBeNull();
    expect(activity.record(project, { actor: agent, via: 'mcp', action: 'brief.read', target: { brief: 'b-0002' }, result: 'ok' })).not.toBeNull();
    now = new Date('2026-12-09T08:00:40Z');
    expect(activity.record(project, { actor: agent, via: 'mcp', action: 'brief.read', target: { brief: 'b-0001' }, result: 'ok' })).not.toBeNull();
    const outside = { actor: { kind: 'external' as const }, via: 'file' as const, action: 'brief.file-restored', target: { brief: 'b-0001' }, result: 'restored' as const };
    expect(activity.record(project, outside, 'restored:b-0001:abc')).not.toBeNull();
    expect(activity.record(project, outside, 'restored:b-0001:abc')).toBeNull();
    enabled = false;
    expect(activity.record(project, { actor: { kind: 'person' }, via: 'ui', action: 'brief.done', result: 'ok' })).toBeNull();
    enabled = true;
    now = new Date('2027-01-02T08:00:00Z');
    activity.record(project, { actor: { kind: 'person' }, via: 'ui', action: 'annotation.add', target: { media: 'm1', annotation: 'a-1' }, result: 'ok', detail: { note: `x ${TOKEN}` } });
    await activity.flush();

    expect((await readdir(join(project, '.aulve', 'activity'))).sort()).toEqual(['2026-12.jsonl', '2027-01.jsonl']);
    const all = await activity.read(project);
    expect(all.map((e) => `${e.action}:${e.target?.brief ?? e.target?.annotation ?? ''}`)).toEqual([
      'brief.send:b-0001',
      'brief.read:b-0001',
      'brief.read:b-0002',
      'brief.read:b-0001',
      'brief.file-restored:b-0001',
      'annotation.add:a-1',
    ]);
    expect(JSON.stringify(all)).not.toContain(TOKEN);
    expect((await activity.read(project, { from: '2027-01-01T00:00:00Z' })).map((e) => e.action)).toEqual(['annotation.add']);

    await activity.clear(project);
    expect(await activity.read(project)).toEqual([]);
  });

  it('never throws when the history cannot be written, and tells once', async () => {
    const blocked = join(dir, 'file');
    await writeFile(blocked, 'x');
    const errors: string[] = [];
    const activity = new ActivityLog({ run: 'r1', enabled: () => true, redact: () => ({}), onError: (d) => errors.push(d) });
    expect(() => activity.record(blocked, { actor: { kind: 'person' }, via: 'ui', action: 'brief.send', result: 'ok' })).not.toThrow();
    activity.record(blocked, { actor: { kind: 'person' }, via: 'ui', action: 'brief.done', result: 'ok' });
    await activity.flush();
    expect(errors).toEqual([blocked]);
  });

  it('keeps analysis parameters without file paths', () => {
    expect(paramsForHistory({ other: 'D:\\v\\replica.mp4', otherDir: '/home/a/x', otherFp: 'abc', threshold: 0.8, label: 'm1@' })).toEqual({ otherFp: 'abc', threshold: 0.8, label: 'm1@' });
  });
});

describe('MCP calls in the run log and the activity history', () => {
  const call = (over: Partial<McpCallEntry>): McpCallEntry => ({ kind: 'tool', method: 'tools/call', ok: true, durationMs: 4, httpStatus: 200, client: { name: 'cli', version: '2' }, ...over });

  it('keeps ids and numbers but not free text at the standard detail, everything when detailed', () => {
    const e = call({
      tool: 'aulve_write_interpretation',
      rpcId: 7,
      args: { brief: 'b-0001', summary: 'make the cut land on the beat', elements: [{ at: 'm1@02s15f', label: '推近', x: 0.5 }], questions: ['why?'], note: 'ok' },
      result: { content: [{ type: 'text', chars: 40, text: 'Interpretation written: revision 2' }] },
    });
    const standard = mcpLogFields(e, false);
    expect(standard.args).toEqual({ brief: 'b-0001', summary: '[text 29]', elements: [{ at: 'm1@02s15f', label: '[text 2]', x: 0.5 }], questions: '[1 items]', note: '[text 2]' });
    expect(standard.result).toEqual({ content: [{ type: 'text', chars: 40 }] });
    expect(JSON.stringify(standard)).not.toContain('beat');
    expect(mcpLogFields(e, true).args).toEqual(e.args);
  });

  it('maps calls to activity: connects once, reads, writes; analysis tools only when no task was started; lookups not at all', () => {
    expect(mcpActivity(call({ kind: 'initialize', method: 'initialize' }))).toMatchObject({ input: { action: 'agent.connect', actor: { kind: 'agent', client: { name: 'cli' } } }, once: 'connect:cli@2' });
    expect(mcpActivity(call({ tool: 'aulve_get_brief', args: { id: 'b-0001' }, rpcId: 3 }))).toMatchObject({ input: { action: 'brief.read', target: { brief: 'b-0001' }, request: 3, result: 'ok' }, analysisTool: false });
    expect(mcpActivity(call({ tool: 'aulve_add_annotation', args: { media: 'm1', at: '2s', text: 'faster here' } }))!.input).toMatchObject({ action: 'annotation.add', target: { media: 'm1', at: '2s' } });
    expect(JSON.stringify(mcpActivity(call({ tool: 'aulve_add_annotation', args: { media: 'm1', text: 'faster here' } })))).not.toContain('faster');
    expect(mcpActivity(call({ tool: 'aulve_scan', args: { media: 'm1' }, ok: false, error: { code: 'E_UNKNOWN_MEDIA', message: 'x' } }))).toMatchObject({ input: { action: 'analysis.request', result: 'error', error: { code: 'E_UNKNOWN_MEDIA' }, detail: { tool: 'aulve_scan' } }, analysisTool: true });
    expect(mcpActivity(call({ kind: 'resource', method: 'resources/read', uri: 'aulve://analysis/m1/abc/scan.v1.json' }))!.input).toMatchObject({ action: 'analysis.read', target: { media: 'm1', file: 'analysis/m1/abc/scan.v1.json' } });
    expect(mcpActivity(call({ tool: 'aulve_task_status', args: { task_id: 't-1' } }))).toBeNull();
    expect(mcpActivity(call({ tool: 'aulve_resolve_address' }))).toBeNull();
    expect(mcpActivity(call({ kind: 'list', method: 'tools/list' }))).toBeNull();
    expect(mcpActivity(call({ tool: 'aulve_import_media', args: { paths: ['C:\\a.mp4', 'C:\\b.mp4'] } }))!.input).toMatchObject({ action: 'media.import', target: { count: 2 } });
  });
});

describe('diagnostics: each operation recorded once', () => {
  const task = (over: Partial<AnalysisTask>): AnalysisTask => ({
    taskId: 't-1',
    kind: 'compare',
    title: 'Compare',
    params: { other: 'D:\\v\\replica.mp4', otherFp: 'fp2', otherDir: 'D:\\p\\analysis\\m2', otherLabel: 'm2@', threshold: 0.9 },
    meta: { project: '', media: 'm1', source: 'agent' },
    state: 'running',
    progress: { fraction: null, message: null },
    cached: false,
    createdAt: 1,
    startedAt: 1000,
    finishedAt: null,
    ...over,
  });

  it('records an agent analysis once (by its task, with parameters and the result file), refused requests, window actions and outside changes', async () => {
    const project = join(dir, 'p');
    await mkdir(join(project, 'analysis', 'm1', 'fp1'), { recursive: true });
    const resultFile = join(project, 'analysis', 'm1', 'fp1', 'compare.v1.json');
    await writeFile(resultFile, '{"ssim":0.97}');
    const started = new Set<string | number>([11]);
    let enabled = true;
    const options: DiagnosticsOptions = {
      logDir: join(dir, 'logs'),
      facts: () => FACTS,
      settings: () => ({}),
      detail: () => 'standard',
      activityEnabled: () => enabled,
      currentProject: () => project,
      taskLink: (id) => (id === 't-1' ? { request: 11, client: { name: 'cli', version: '2' } } : undefined),
      requestStartedTask: (id) => started.delete(id),
      secret: () => TOKEN,
      run: 'abcdef',
    };
    const diag = new Diagnostics(options);
    await diag.init();

    // The call that started the task, then the task's updates (twice finished): one entry.
    diag.mcpCall({ kind: 'tool', method: 'tools/call', tool: 'aulve_compare', rpcId: 11, args: { media: 'm1', other: 'm2' }, client: { name: 'cli', version: '2' }, ok: true, durationMs: 9, httpStatus: 200 });
    const t = task({ meta: { project, media: 'm1', source: 'agent' } });
    diag.task(t);
    const done = { ...t, state: 'done' as const, finishedAt: 4000, result: { summary: {}, file: resultFile, files: {} } };
    diag.task(done);
    diag.task(done);
    // A refused analysis request (no task): recorded as the request.
    diag.mcpCall({ kind: 'tool', method: 'tools/call', tool: 'aulve_scan', rpcId: 12, args: { media: 'm9' }, client: { name: 'cli' }, ok: false, error: { code: 'E_UNKNOWN_MEDIA', message: 'No media "m9"' }, durationMs: 1, httpStatus: 200 });
    // The person in the window; an outside change seen twice; then the history is off.
    diag.ui('brief.done', { brief: 'b-0001' }, { detail: { fields: ['status'], status: 'done' } });
    diag.observed(project, 'brief.file-restored', { brief: 'b-0001' }, 'restored', 'restored:b-0001:1');
    diag.observed(project, 'brief.file-restored', { brief: 'b-0001' }, 'restored', 'restored:b-0001:1');
    await new Promise((r) => setTimeout(r, 50)); // the task's entry waits for the hash of its result file
    enabled = false;
    diag.ui('brief.reopen', { brief: 'b-0001' });
    diag.task({ ...done, taskId: 't-2' });
    await new Promise((r) => setTimeout(r, 50));
    await diag.flush();

    const entries = await diag.activity.read(project);
    expect(entries.map((e) => `${e.actor.kind}:${e.action}:${e.result}`)).toEqual(['agent:analysis.request:error', 'person:brief.done:ok', 'external:brief.file-restored:restored', 'agent:analysis.run:ok']);
    const run = entries[3]!;
    expect(run).toMatchObject({ run: 'abcdef', via: 'mcp', request: 11, actor: { client: { name: 'cli', version: '2' } }, target: { media: 'm1', other: 'm2', task: 't-1' } });
    expect(run.analysis).toMatchObject({ kind: 'compare', cached: false, durationMs: 3000, params: { other: 'm2', otherFp: 'fp2', threshold: 0.9 }, result: { file: 'analysis/m1/fp1/compare.v1.json' } });
    expect(run.analysis!.result!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(run)).not.toContain('replica.mp4');

    // The run log has every call and the task, at the standard detail.
    const log = await diag.log.read({ runs: ['abcdef'] });
    expect(log.map((e) => `${e.cat}:${e.event}`)).toEqual(expect.arrayContaining(['app:start', 'mcp:tool', 'task:done', 'project:brief.file-restored']));
    expect(log.filter((e) => e.cat === 'task' && e.task === 't-1')).toHaveLength(1);
    expect(log.find((e) => e.cat === 'task')).toMatchObject({ request: 11, task: 't-1' });
  });
});

describe('MCP call log entries', () => {
  it('records tool calls, errors, resource reads and clients without copying picture data', () => {
    const image = 'A'.repeat(4000);
    const entries = callEntries(
      {
        requests: [
          { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'cli', version: '2' } } },
          { method: 'notifications/initialized' },
          { id: 2, method: 'tools/call', params: { name: 'aulve_frames', arguments: { media: 'm1', range: '0..1s' } } },
          { id: 3, method: 'tools/call', params: { name: 'aulve_get_brief', arguments: { id: 'b-9' } } },
          { id: 4, method: 'resources/read', params: { uri: 'aulve://analysis/m1/abc/scan.v1.json' } },
          { id: 5, method: 'tools/list' },
          { id: 6, method: 'tools/call', params: { name: 'nope' } },
        ],
        responses: [
          { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'aulve', version: '0.9.0' } } },
          { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'Contact sheet of m1' }, { type: 'image', mimeType: 'image/jpeg', data: image }] } },
          { jsonrpc: '2.0', id: 3, result: { isError: true, content: [{ type: 'text', text: 'E_UNKNOWN_BRIEF: No brief b-9\nList the briefs first.' }] } },
          { jsonrpc: '2.0', id: 4, result: { contents: [{ uri: 'aulve://analysis/m1/abc/scan.v1.json', mimeType: 'application/json', text: '{"cuts":[]}' }] } },
          { jsonrpc: '2.0', id: 5, result: { tools: [{}, {}, {}] } },
          { jsonrpc: '2.0', id: 6, error: { code: -32602, message: 'Tool nope not found' } },
        ],
        status: 200,
        durationMs: 12,
      },
      { name: 'cli', version: '2' },
    );
    expect(entries.map((e) => [e.kind, e.ok])).toEqual([
      ['initialize', true],
      ['tool', true],
      ['tool', false],
      ['resource', true],
      ['list', true],
      ['tool', false],
    ]);
    expect(entries[0]).toMatchObject({ client: { name: 'cli', version: '2' }, protocolVersion: '2025-06-18', result: { serverVersion: '0.9.0' } });
    expect(entries[1]).toMatchObject({ tool: 'aulve_frames', args: { media: 'm1', range: '0..1s' }, client: { name: 'cli' }, durationMs: 12, rpcId: 2 });
    expect(entries[1]!.result).toEqual({ content: [{ type: 'text', chars: 19, text: 'Contact sheet of m1' }, { type: 'image', mimeType: 'image/jpeg', bytes: 3000 }] });
    expect(JSON.stringify(entries)).not.toContain(image);
    expect(entries[2]!.error).toEqual({ code: 'E_UNKNOWN_BRIEF', message: 'No brief b-9' });
    expect(entries[3]).toMatchObject({ uri: 'aulve://analysis/m1/abc/scan.v1.json', result: { contents: [{ mimeType: 'application/json', chars: 11 }] } });
    expect(entries[4]!.result).toEqual({ tools: 3 });
    expect(entries[5]!.error).toEqual({ code: 'RPC_-32602', message: 'Tool nope not found' });

    // An answer that could not be read back (too large): the call is listed without a verdict on it.
    expect(callEntries({ requests: [{ id: 9, method: 'tools/call', params: { name: 'x' } }], responses: null, status: 200, durationMs: 1 }, undefined)[0]).toMatchObject({ ok: true, tool: 'x' });
  });
});

describe('diagnostics package', () => {
  it('gathers the run log of a range, versions and notes ticked, the project records unticked, redacted, and zips what is kept', async () => {
    const home = join(dir, 'home');
    const project = join(home, 'Videos', 'my project');
    const write = async (rel: string, data: string | Buffer) => {
      await mkdir(join(project, rel, '..'), { recursive: true });
      await writeFile(join(project, rel), data);
    };
    await write('aulve.json', JSON.stringify({ name: 'my project', media: [{ id: 'm1', path: join(home, 'Videos', 'a.mp4') }] }));
    await write('briefs/b-0001.brief.json', JSON.stringify({ id: 'b-0001', intent: 'mail me at ann@example.com', apiKey: 'k' }));
    await write('interpretations/b-0001.interp.json', JSON.stringify({ revisions: [] }));
    await write('annotations/m1.annotations.json', JSON.stringify({ items: [] }));
    await write('analysis/m1/abc/scan.v1.json', JSON.stringify({ cuts: [] }));
    await write('analysis/m1/abc/frames.v1.sheet.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await write('analysis/m1/.partial/x/tmp.json', '{}');
    await write('out/camera.json', JSON.stringify({ moves: [1, 2] }));
    await write('out/notes.md', `see ${join(home, 'Desktop')}`);
    await write('out/render.mp4', Buffer.alloc(16));
    await write('media/a.mp4', Buffer.alloc(16));

    // An earlier run, then this one.
    const logs = join(dir, 'logs');
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, 'aulve-20261209-070000-111111.jsonl'), `${JSON.stringify({ t: '2026-12-09T07:00:01.000Z', level: 'error', cat: 'app', run: '111111', event: 'uncaught-exception', message: 'boom' })}\n`);
    const now = new Date('2026-12-09T08:00:00Z');
    const diag = new Diagnostics({
      logDir: logs,
      facts: () => FACTS,
      settings: () => ({ language: 'zh-CN', recentProjects: 2 }),
      detail: () => 'standard',
      activityEnabled: () => true,
      currentProject: () => project,
      taskLink: () => undefined,
      requestStartedTask: () => false,
      secret: () => TOKEN,
      home,
      now: () => now,
      run: '222222',
    });
    await diag.init();
    diag.mcpCall({ kind: 'tool', method: 'tools/call', tool: 'aulve_get_brief', args: { brief: 'b-0001', path: join(project, 'x') }, client: { name: 'cli' }, ok: false, error: { code: 'E_X', message: `bad ${TOKEN}` }, durationMs: 3, httpStatus: 200 });
    diag.ui('brief.send', { brief: 'b-0001' });
    await diag.flush();

    const prepared = await diag.exports.prepare({ range: 'current', projects: [{ dir: project, name: 'my project' }], language: 'zh', now });
    expect(prepared).toMatchObject({ range: 'current', from: '2026-12-09T08:00:00.000Z', to: now.toISOString() });
    const root = 'project-1-my_project';
    const byPath = new Map(prepared.items.map((i) => [i.path, i]));
    expect([...byPath.keys()]).toEqual(
      expect.arrayContaining([
        'notes.md',
        'system.json',
        'logs/aulve-20261209-080000-222222.jsonl',
        `${root}/activity.jsonl`,
        `${root}/aulve.json`,
        `${root}/briefs/b-0001.brief.json`,
        `${root}/interpretations/b-0001.interp.json`,
        `${root}/annotations/m1.annotations.json`,
        `${root}/analysis/m1/abc/scan.v1.json`,
        `${root}/analysis/m1/abc/frames.v1.sheet.jpg`,
        `${root}/out/camera.json`,
        `${root}/out/notes.md`,
      ]),
    );
    expect([...byPath.keys()].some((p) => p.includes('111111'))).toBe(false);
    expect([...byPath.keys()].some((p) => p.endsWith('.mp4') || p.includes('.partial'))).toBe(false);
    expect(prepared.skipped.some((x) => x.includes('out/render.mp4'))).toBe(true);
    // Ticked: the notes, versions and the run log; everything of the project is not.
    expect(prepared.items.filter((i) => i.included).map((i) => i.group).sort()).toEqual(['logs', 'notes', 'system']);
    expect(byPath.get(`${root}/activity.jsonl`)).toMatchObject({ group: 'activity', included: false });
    expect(byPath.get(`${root}/analysis/m1/abc/frames.v1.sheet.jpg`)).toMatchObject({ group: 'images', included: false, binary: true });

    const text = (path: string) => {
      const p = diag.exports.preview(prepared.id, path);
      if (p.kind !== 'text') throw new Error('not text');
      return p.text;
    };
    const log = text('logs/aulve-20261209-080000-222222.jsonl');
    expect(log).toContain('aulve_get_brief');
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain(home.replace(/\\/g, '\\\\'));
    expect(text(`${root}/activity.jsonl`)).toContain('brief.send');
    expect(text(`${root}/briefs/b-0001.brief.json`)).toContain('[email]');
    expect(text(`${root}/briefs/b-0001.brief.json`)).toContain(`"apiKey": "${REDACTED}"`);
    expect(text(`${root}/aulve.json`)).not.toContain(home.replace(/\\/g, '\\\\'));
    expect(text(`${root}/out/notes.md`)).toBe(`see ${join('~', 'Desktop')}`.replace(/\//g, process.platform === 'win32' ? '\\' : '/'));
    expect(text('system.json')).toContain('"recentProjects": 2');
    expect(text('notes.md')).toContain('怎么重现');
    expect(text('notes.md')).not.toMatch(/模型|推理/);

    // The run before this one (after a crash).
    const previous = await diag.exports.prepare({ range: 'previous', projects: [], language: 'en', now });
    expect(previous.items.map((i) => i.path)).toEqual(expect.arrayContaining(['logs/aulve-20261209-070000-111111.jsonl']));
    expect(previous.items.some((i) => i.path.includes('222222'))).toBe(false);
    expect(previous).toMatchObject({ from: '2026-12-09T07:00:00.000Z', to: '2026-12-09T08:00:00.000Z' });

    const keep = [...prepared.items.filter((i) => i.included).map((i) => i.id), `${root}/briefs/b-0001.brief.json`];
    const built = diag.exports.build(prepared.id, keep);
    expect(built.name).toBe('aulve-diagnostics-20261209-0800.zip');
    const files = unzip(built.data);
    expect([...files.keys()].sort()).toEqual(['logs/aulve-20261209-080000-222222.jsonl', 'manifest.json', 'notes.md', `${root}/briefs/b-0001.brief.json`, 'system.json'].sort());
    const manifest = JSON.parse(files.get('manifest.json')!.toString('utf8'));
    expect(manifest).toMatchObject({ schema: 'aulve.diagnostics/1', range: 'current', runs: ['222222'] });
    expect(manifest.leftOut).toEqual(expect.arrayContaining([`${root}/activity.jsonl`, `${root}/out/notes.md`]));
    expect(() => diag.exports.preview('gone', 'x')).toThrow(/no longer prepared/);
  });
});
