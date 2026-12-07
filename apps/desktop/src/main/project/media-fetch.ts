/**
 * Download a video from a web page link into the project's media/ folder and import it.
 * The engine's `fetch` command does the download (yt-dlp, merged with PyAV) in its own
 * process, so the JSON-RPC engine stays free and cancelling is just killing that process.
 * Plain Node: the process is started by the caller, so tests can use a fake one.
 */
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { AulveError, type AulveErrorInfo } from '@aulve/core';
import type { FetchOptions, FetchProgress, FetchReport, OpenProject } from '../../shared/api.js';
import { type EngineRequest, importMedia } from './media-store.js';

/** Starts `aulve-engine <args>` in the engine's environment. */
export type RunEngineTool = (args: string[], env: Record<string, string>) => ChildProcess;

export interface FetchDeps {
  run: RunEngineTool;
  engine: EngineRequest;
  /** Executable that runs as Node 22+ with ELECTRON_RUN_AS_NODE=1 (the app itself), for YouTube. */
  node: string;
  onProgress: (p: FetchProgress) => void;
  log: (line: string) => void;
  signal: AbortSignal;
}

interface EngineResult {
  path: string;
  title: string;
  site?: string;
  url?: string;
}

type EngineEvent =
  | ({ event: 'progress' } & FetchProgress)
  | { event: 'done'; result: EngineResult }
  | { event: 'error'; error: AulveErrorInfo };

/** Move into media/ without overwriting: name.mp4, name-1.mp4, ... */
async function moveIntoMedia(projectDir: string, file: string): Promise<string> {
  const dir = join(projectDir, 'media');
  await mkdir(dir, { recursive: true });
  const ext = extname(file);
  const stem = basename(file, ext);
  for (let n = 0; n < 1000; n++) {
    const target = join(dir, n === 0 ? `${stem}${ext}` : `${stem}-${n}${ext}`);
    try {
      // rename overwrites on POSIX, so claim the name first with an exclusive create.
      await (await open(target, 'wx')).close();
      await rename(file, target);
      return target;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new AulveError('E_FETCH_FAILED', `Could not find a free file name for ${basename(file)} in media/`);
}

/** Run the engine's download and wait for its result. */
function download(project: OpenProject, options: FetchOptions, jobDir: string, deps: FetchDeps): Promise<EngineResult> {
  const args = ['fetch', options.url, '--out', jobDir, '--max-height', String(options.maxHeight ?? 0), '--node', deps.node];
  if (options.proxy) args.push('--proxy', options.proxy);
  return new Promise<EngineResult>((resolve, reject) => {
    const child = deps.run(args, { ELECTRON_RUN_AS_NODE: '1' });
    let outcome: { ok: true; result: EngineResult } | { ok: false; error: AulveError } | undefined;
    const stderrTail: string[] = [];
    const abort = () => {
      outcome = { ok: false, error: new AulveError('E_FETCH_CANCELLED', 'The download was cancelled') };
      child.kill();
    };
    if (deps.signal.aborted) abort();
    deps.signal.addEventListener('abort', abort, { once: true });

    createInterface({ input: child.stdout! }).on('line', (line) => {
      let event: EngineEvent;
      try {
        event = JSON.parse(line) as EngineEvent;
      } catch {
        deps.log(`[fetch stdout] ${line}`);
        return;
      }
      if (outcome) return;
      if (event.event === 'progress') {
        const { event: _drop, ...progress } = event;
        deps.onProgress(progress);
      } else if (event.event === 'done') outcome = { ok: true, result: event.result };
      else if (event.event === 'error') outcome = { ok: false, error: new AulveError(event.error.code, event.error.message, event.error.hint) };
    });
    createInterface({ input: child.stderr! }).on('line', (line) => {
      deps.log(line);
      stderrTail.push(line);
      if (stderrTail.length > 5) stderrTail.shift();
    });
    child.on('error', (e) => {
      outcome ??= { ok: false, error: new AulveError('E_FETCH_FAILED', `Could not start the download: ${e.message}`) };
    });
    child.on('close', (code) => {
      deps.signal.removeEventListener('abort', abort);
      if (outcome?.ok) resolve(outcome.result);
      else if (outcome) reject(outcome.error);
      else reject(new AulveError('E_FETCH_FAILED', `The download stopped (code ${code})`, stderrTail.join(' | ') || undefined));
    });
  });
}

/** Download `options.url` into media/ and import it. The job folder in .aulve/downloads/ is always removed. */
export async function fetchIntoProject(project: OpenProject, options: FetchOptions, deps: FetchDeps): Promise<FetchReport> {
  const jobDir = join(project.dir, '.aulve', 'downloads', randomUUID());
  try {
    const result = await download(project, options, jobDir, deps);
    if (deps.signal.aborted) throw new AulveError('E_FETCH_CANCELLED', 'The download was cancelled');
    deps.onProgress({ phase: 'importing', title: result.title });
    const file = await moveIntoMedia(project.dir, result.path);
    const report = await importMedia(project, [file], 'link', deps.engine);
    // Already in the project (same content): keep the existing media, drop the new copy.
    if (report.added.length === 0) await rm(file, { force: true });
    return { ...report, title: result.title, site: result.site ?? null, url: result.url ?? options.url };
  } finally {
    await rm(jobDir, { recursive: true, force: true });
  }
}
