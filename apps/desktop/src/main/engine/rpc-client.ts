/** JSON-RPC 2.0 client over newline-delimited JSON (the engine's stdio protocol). */
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { AulveError, type AulveErrorInfo } from '@aulve/core';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export type NotificationListener = (method: string, params: unknown) => void;

export class JsonRpcLineClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<NotificationListener>();
  private closed: Error | undefined;

  constructor(
    private readonly input: Writable,
    output: Readable,
    private readonly onProtocolNoise: (line: string) => void = () => {},
  ) {
    const rl = createInterface({ input: output, crlfDelay: Infinity });
    rl.on('line', (line) => this.handleLine(line));
    rl.on('close', () => this.close(new AulveError('E_ENGINE_CLOSED', 'The engine closed its output')));
  }

  onNotification(listener: NotificationListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  request<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AulveError('E_ENGINE_TIMEOUT', `The engine did not answer "${method}" within ${timeoutMs} ms`, 'Restart the engine; see the engine log for details.'));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, 'utf8');
    });
  }

  close(reason: Error): void {
    if (this.closed) return;
    this.closed = reason;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(reason);
      this.pending.delete(id);
    }
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let msg: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
    try {
      msg = JSON.parse(line);
    } catch {
      this.onProtocolNoise(line);
      return;
    }
    if (typeof msg.method === 'string' && msg.id === undefined) {
      for (const l of this.listeners) l(msg.method, msg.params);
      return;
    }
    if (typeof msg.id !== 'number') {
      this.onProtocolNoise(line);
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) {
      const data = msg.error.data as Partial<AulveErrorInfo> | undefined;
      p.reject(
        data && typeof data.code === 'string'
          ? new AulveError(data.code, data.message ?? msg.error.message, data.hint)
          : new AulveError('E_ENGINE_RPC', `${msg.error.message} (JSON-RPC ${msg.error.code})`),
      );
    } else {
      p.resolve(msg.result);
    }
  }
}
