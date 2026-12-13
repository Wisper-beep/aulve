/**
 * Integration test: the same bootstrap the app runs (uv sync -> spawn -> ready -> health),
 * against the real engine sources. Skipped when uv is not installed.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EngineManager, locateUv } from '../src/main/engine/manager.js';
import { JsonRpcLineClient } from '../src/main/engine/rpc-client.js';

const engineDir = resolve(__dirname, '..', '..', '..', 'engine');
const uv = locateUv([process.env.AULVE_UV ?? '']);

describe('JsonRpcLineClient', () => {
  it('matches responses to requests and forwards notifications', async () => {
    const toServer = new PassThrough();
    const fromServer = new PassThrough();
    const noise: string[] = [];
    const client = new JsonRpcLineClient(toServer, fromServer, (l) => noise.push(l));
    const notes: string[] = [];
    client.onNotification((m) => notes.push(m));

    toServer.once('data', (chunk: Buffer) => {
      const req = JSON.parse(chunk.toString());
      fromServer.write('not json\n');
      fromServer.write('{"jsonrpc":"2.0","method":"engine.progress","params":{}}\n');
      fromServer.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'x', data: { code: 'E_OUT_OF_RANGE', message: 'bad', hint: 'h' } } })}\n`);
    });
    await expect(client.request('frame_address.resolve')).rejects.toMatchObject({ code: 'E_OUT_OF_RANGE', hint: 'h' });
    expect(notes).toEqual(['engine.progress']);
    expect(noise).toEqual(['not json']);
  });

  it('times out and rejects pending requests on close', async () => {
    const client = new JsonRpcLineClient(new PassThrough(), new PassThrough());
    await expect(client.request('x', {}, 20)).rejects.toMatchObject({ code: 'E_ENGINE_TIMEOUT' });
    const pending = client.request('y', {}, 10_000);
    client.close(Object.assign(new Error('closed'), { code: 'E_ENGINE_CLOSED' }));
    await expect(pending).rejects.toMatchObject({ code: 'E_ENGINE_CLOSED' });
  });
});

describe.skipIf(!uv)('EngineManager (needs uv)', () => {
  let envRoot: string;
  let manager: EngineManager;

  beforeAll(async () => {
    envRoot = await mkdtemp(join(tmpdir(), 'aulve engine 测试 '));
    manager = new EngineManager({
      engineDir,
      envDir: join(envRoot, 'venv'),
      uvCandidates: uv ? [uv] : [],
      // Allow a system Python here to keep the test fast; the app uses only-managed.
      pythonPreference: 'managed',
    });
  });

  afterAll(async () => {
    await manager?.stop();
    await rm(envRoot, { recursive: true, force: true });
  });

  it('bootstraps, answers requests, restarts and stops', { timeout: 600_000 }, async () => {
    const phases: string[] = [];
    manager.onState((s) => phases.push(s.phase));
    const state = await manager.start();
    expect(state.error).toBeUndefined();
    expect(state.phase).toBe('ready');
    expect(state.health?.protocol).toBe(1);
    expect(phases).toEqual(expect.arrayContaining(['locating-uv', 'preparing', 'starting', 'ready']));

    const r = await manager.request<{ canonical: string }>('frame_address.resolve', {
      address: '33s29f',
      timeline: { kind: 'cfr', fps: [30000, 1001], frameCount: 1200 },
    });
    expect(r.canonical).toBe('34s00f');
    // A whole Python: its standard library is its own.
    expect(await manager.checkPython()).toBeNull();
    await expect(manager.request('frame_address.resolve', { address: '1.5m', timeline: { kind: 'cfr', fps: [30, 1], frameCount: 10 } })).rejects.toMatchObject({
      code: 'E_SYNTAX',
    });

    const pid = state.health!.pid;
    const again = await manager.restart();
    expect(again.phase).toBe('ready');
    expect(again.health!.pid).not.toBe(pid);

    await manager.stop();
    expect(manager.getState().phase).toBe('stopped');
    await expect(manager.request('engine.health')).rejects.toMatchObject({ code: 'E_ENGINE_NOT_READY' });
  });

  it('says what is wrong when the environment has no Python', async () => {
    const m = new EngineManager({ engineDir, envDir: join(envRoot, 'nothing here'), uvCandidates: [] });
    expect(await m.checkPython()).toMatch(/^no /);
  });

  it('reports a missing uv with a hint', async () => {
    const m = new EngineManager({ engineDir, envDir: join(envRoot, 'unused'), uvCandidates: [] });
    const original = process.env.PATH;
    process.env.PATH = '';
    try {
      const s = await m.start();
      expect(s.phase).toBe('error');
      expect(s.error?.code).toBe('E_UV_NOT_FOUND');
      expect(s.error?.hint).toContain('AULVE_UV');
    } finally {
      process.env.PATH = original;
    }
  });
});
