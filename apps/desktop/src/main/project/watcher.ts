/**
 * Watches a project's annotations/, briefs/ and interpretations/ folders so that
 * files an agent writes directly show up in the window (docs/01-DESIGN.md
 * section 8.2, item 5).
 * Plain Node. The app's own writes notify the window directly; the watcher
 * catches the rest, debounced.
 */
import { type FSWatcher, mkdirSync, watch } from 'node:fs';
import { join } from 'node:path';
import { ANNOTATIONS_DIR, BRIEFS_DIR, INTERPRETATIONS_DIR } from '@aulve/core';

const ANNOTATIONS_SUFFIX = '.annotations.json';
const BRIEF_SUFFIX = '.brief.json';
const INTERP_SUFFIX = '.interp.json';

export interface ProjectWatcher {
  close(): void;
}

export interface WatchCallbacks {
  /** `null` when the platform did not say which file changed. */
  annotations(mediaId: string | null): void;
  briefs(): void;
  /** `null` when the platform did not say which file changed. */
  interpretations(briefId: string | null): void;
}

export function watchProject(dir: string, on: WatchCallbacks, debounceMs = 120): ProjectWatcher {
  const watchers: FSWatcher[] = [];
  const timers = new Map<string, NodeJS.Timeout>();
  const later = (key: string, fn: () => void) => {
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        fn();
      }, debounceMs),
    );
  };
  const watchFolder = (name: string, onFile: (file: string | null) => void) => {
    const folder = join(dir, name);
    try {
      mkdirSync(folder, { recursive: true });
      const w = watch(folder, { persistent: false }, (_event, file) => onFile(file ? String(file) : null));
      w.on('error', () => w.close()); // folder removed or unwatchable: the app still updates after its own writes
      watchers.push(w);
    } catch {
      // e.g. some network drives cannot be watched
    }
  };

  // Temp files of atomic writes (`<name>.<pid>.<hex>.tmp`) end differently and are ignored.
  watchFolder(ANNOTATIONS_DIR, (file) => {
    if (file !== null && !file.endsWith(ANNOTATIONS_SUFFIX)) return;
    const mediaId = file === null ? null : file.slice(0, -ANNOTATIONS_SUFFIX.length);
    later(`a:${mediaId}`, () => on.annotations(mediaId));
  });
  watchFolder(BRIEFS_DIR, (file) => {
    if (file !== null && !file.endsWith(BRIEF_SUFFIX)) return;
    later('b', () => on.briefs());
  });
  watchFolder(INTERPRETATIONS_DIR, (file) => {
    if (file !== null && !file.endsWith(INTERP_SUFFIX)) return;
    const briefId = file === null ? null : file.slice(0, -INTERP_SUFFIX.length);
    later(`i:${briefId}`, () => on.interpretations(briefId));
  });

  return {
    close() {
      for (const w of watchers) w.close();
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
