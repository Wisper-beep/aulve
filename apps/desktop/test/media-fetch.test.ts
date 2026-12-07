/**
 * The download job around the engine's `fetch` command: progress, errors, cancelling and
 * clean-up. A small Node script stands in for the engine process (the e2e test runs the real one).
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FetchProgress, OpenProject } from '../src/shared/api.js';
import { type FetchDeps, fetchIntoProject } from '../src/main/project/media-fetch.js';

let dir: string;
let project: OpenProject;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aulve-fetch-'));
  project = { dir, manifest: { schema: 'aulve.project/1', name: 'p', media: [] } as never };
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Deps whose engine process runs `script` with Node; records what it was given. */
function deps(script: string, extra: Partial<FetchDeps> = {}) {
  const seen = { args: [] as string[], env: {} as Record<string, string>, progress: [] as FetchProgress[], log: [] as string[] };
  const d: FetchDeps = {
    run: (args, env) => {
      seen.args = args;
      seen.env = env;
      return spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    },
    engine: () => Promise.reject(new Error('not used')),
    node: '/path/to/aulve',
    onProgress: (p) => seen.progress.push(p),
    log: (line) => seen.log.push(line),
    signal: new AbortController().signal,
    ...extra,
  };
  return { d, seen };
}

const downloadsLeft = async () => (existsSync(join(dir, '.aulve', 'downloads')) ? (await readdir(join(dir, '.aulve', 'downloads'))).length : 0);

describe('fetchIntoProject', () => {
  it('passes the options to the engine and reports its error', async () => {
    const { d, seen } = deps(`
      console.log(JSON.stringify({ event: 'progress', phase: 'resolving' }));
      console.error('[youtube] x: Downloading webpage');
      console.log(JSON.stringify({ event: 'error', error: { code: 'E_FETCH_LOGIN', message: 'needs an account', hint: 'sign in' } }));
    `);
    await expect(fetchIntoProject(project, { url: 'https://example.com/v', maxHeight: 720, proxy: 'http://127.0.0.1:7890' }, d)).rejects.toMatchObject({
      code: 'E_FETCH_LOGIN',
      hint: 'sign in',
    });
    expect(seen.args.slice(0, 2)).toEqual(['fetch', 'https://example.com/v']);
    expect(seen.args).toEqual(expect.arrayContaining(['--max-height', '720', '--node', '/path/to/aulve', '--proxy', 'http://127.0.0.1:7890']));
    expect(seen.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' });
    expect(seen.progress).toEqual([{ phase: 'resolving' }]);
    expect(seen.log).toContain('[youtube] x: Downloading webpage');
    expect(await downloadsLeft()).toBe(0);
  });

  it('stops the engine process when cancelled and removes the partial download', async () => {
    const controller = new AbortController();
    const { d, seen } = deps(
      `
      const fs = require('fs'), path = require('path');
      const out = process.argv[process.argv.indexOf('--out') + 1];
      console.log(JSON.stringify({ event: 'progress', phase: 'downloading', downloaded: 10, total: 100 }));
      setInterval(() => {}, 1000);
    `,
      { signal: controller.signal },
    );
    const running = fetchIntoProject(project, { url: 'https://example.com/v', maxHeight: null }, d);
    await expect.poll(() => seen.progress.length).toBe(1);
    expect(seen.args).toContain('0'); // no height limit
    controller.abort();
    await expect(running).rejects.toMatchObject({ code: 'E_FETCH_CANCELLED' });
    expect(await downloadsLeft()).toBe(0);
  });

  it('reports a process that ends without a result', async () => {
    const { d } = deps(`console.error('Traceback: boom'); process.exit(3);`);
    await expect(fetchIntoProject(project, { url: 'https://example.com/v', maxHeight: null }, d)).rejects.toMatchObject({
      code: 'E_FETCH_FAILED',
      message: expect.stringContaining('code 3'),
      hint: expect.stringContaining('boom'),
    });
  });
});
