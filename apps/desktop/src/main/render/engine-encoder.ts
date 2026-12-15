/**
 * The engine's encoder (engine/src/aulve_engine/encode.py) as a render Encoder: `encode` reads raw
 * frames on stdin and writes one segment, `join` puts segments together without encoding again.
 * Both print JSON lines; the last one says done or carries the error.
 */
import type { ChildProcess } from 'node:child_process';
import { AulveError } from '@aulve/core';
import type { Encoder, SegmentWriter } from './render-service.js';

export type SpawnTool = (args: string[], opts: { stdin: boolean }) => ChildProcess;

interface ToolEnd {
  code: number | null;
  last: Record<string, unknown> | null;
  stderr: string;
}

/** Collect a tool's JSON lines and its exit; the last JSON line is its answer. */
function follow(proc: ChildProcess, log?: (line: string) => void): Promise<ToolEnd> {
  return new Promise((resolve, reject) => {
    let last: Record<string, unknown> | null = null;
    let buffered = '';
    let stderr = '';
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      buffered += chunk;
      let nl: number;
      while ((nl = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, nl).trim();
        buffered = buffered.slice(nl + 1);
        if (!line) continue;
        try {
          last = JSON.parse(line) as Record<string, unknown>;
        } catch {
          log?.(line);
        }
      }
    });
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    proc.on('error', reject);
    proc.on('close', (code) => resolve({ code, last, stderr }));
  });
}

function toolError(what: string, end: ToolEnd): AulveError {
  const err = end.last?.event === 'error' ? (end.last.error as { code?: string; message?: string; hint?: string } | undefined) : undefined;
  if (err?.code) return new AulveError(err.code, err.message ?? what, err.hint);
  const tail = end.stderr.trim().split(/\r?\n/).slice(-3).join(' | ');
  return new AulveError('E_ENCODE_FAILED', `${what} stopped (exit code ${end.code})`, tail || undefined);
}

export function engineEncoder(spawnTool: SpawnTool, log?: (line: string) => void): Encoder {
  return {
    segment(args): SegmentWriter {
      const proc = spawnTool(
        ['encode', '--out', args.out, '--width', String(args.width), '--height', String(args.height), '--fps', args.fps, '--frames', String(args.frames), '--codec', args.codec, '--quality', args.quality, ...(args.alpha ? ['--alpha'] : [])],
        { stdin: true },
      );
      const ended = follow(proc, log);
      // exitCode stays null when the process was killed; "closed" covers both ways of ending.
      let closed = false;
      void ended.then(
        () => (closed = true),
        () => (closed = true),
      );
      let broken: Error | null = null;
      // A write after the encoder died fails with EPIPE; the exit tells why.
      proc.stdin!.on('error', (e) => {
        broken = e;
      });
      return {
        write(frame) {
          if (broken || closed || proc.stdin!.destroyed) return ended.then((end) => Promise.reject(toolError('The encoder', end)));
          if (proc.stdin!.write(frame)) return Promise.resolve();
          // Wait for the pipe to drain, or for the encoder to end (also if it already has).
          return new Promise<void>((resolve, reject) => {
            let settled = false;
            const onDrain = () => {
              settled = true;
              resolve();
            };
            proc.stdin!.once('drain', onDrain);
            void ended.then(
              (end) => {
                if (settled) return;
                proc.stdin!.off('drain', onDrain);
                reject(toolError('The encoder', end));
              },
              (e: unknown) => {
                if (!settled) reject(e instanceof Error ? e : new Error(String(e)));
              },
            );
          });
        },
        async finish() {
          proc.stdin!.end();
          const end = await ended;
          if (end.code !== 0 || end.last?.event !== 'done') throw toolError('The encoder', end);
        },
        abort() {
          if (closed) return;
          proc.stdin!.destroy();
          proc.kill();
        },
      };
    },
    async join(args) {
      const proc = spawnTool(['join', '--out', args.out, '--fps', args.fps, '--parts', ...args.parts, '--frames', ...args.frames.map(String)], { stdin: false });
      const end = await follow(proc, log);
      if (end.code !== 0 || end.last?.event !== 'done') throw toolError('Joining the segments', end);
    },
  };
}
