/**
 * Local edits against reloads from disk.
 *
 * The window shows an edit at once and writes it in the background, and every
 * write (and every change the file watcher sees) makes the window reload the
 * list. A list read before a write lands can arrive after the edit and would
 * undo it on screen; the next edit would then be computed from the old value
 * and undo it on disk too. So a reload keeps the local copy of an item that
 * has an edit in flight, or was edited after the reload started.
 */
export class LocalEdits {
  /** Ticks when an edit starts and when its reply arrives. */
  private clock = 0;
  private readonly lastTick = new Map<string, number>();
  private readonly pending = new Map<string, number>();
  private readonly seq = new Map<string, number>();

  /** An edit of `id` starts; returns its number for {@link isLatest}. */
  begin(id: string): number {
    this.lastTick.set(id, ++this.clock);
    this.pending.set(id, (this.pending.get(id) ?? 0) + 1);
    const n = (this.seq.get(id) ?? 0) + 1;
    this.seq.set(id, n);
    return n;
  }

  /** The reply to an edit of `id` arrived, or the edit failed. */
  end(id: string): void {
    this.pending.set(id, Math.max(0, (this.pending.get(id) ?? 1) - 1));
    this.lastTick.set(id, ++this.clock);
  }

  /** Whether edit `n` is the newest of `id`: only its reply may replace the local copy. */
  isLatest(id: string, n: number): boolean {
    return this.seq.get(id) === n;
  }

  /** Call when a reload starts and pass the result to {@link merge}. */
  reloadStarted(): number {
    return this.clock;
  }

  /** The reloaded list, keeping the local copy where an edit is newer than the reload. */
  merge<T extends { id: string }>(local: readonly T[], loaded: readonly T[], since: number): T[] {
    const keepLocal = (id: string) => (this.pending.get(id) ?? 0) > 0 || (this.lastTick.get(id) ?? 0) > since;
    return loaded.map((item) => (keepLocal(item.id) ? (local.find((x) => x.id === item.id) ?? item) : item));
  }
}
