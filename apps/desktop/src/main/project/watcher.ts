/**
 * Watches a project's annotations/, briefs/ and interpretations/ folders, and
 * templates/ with its subfolders, so that files an agent writes directly show up
 * in the window (docs/01-DESIGN.md section 8.2, item 5; section 9.2).
 * Plain Node. The app's own writes notify the window directly; the watcher
 * catches the rest, debounced.
 */
import { type FSWatcher, existsSync, mkdirSync, watch } from 'node:fs';
import { join } from 'node:path';
import { ANNOTATIONS_DIR, BRIEFS_DIR, INTERPRETATIONS_DIR, PARAMS_FILE, TEMPLATES_DIR } from '@aulve/core';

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
  /** A piece's params.json (`params`) or any other of its files (`files`); id `null` when not known. */
  pieces?(pieceId: string | null, kind: 'params' | 'files'): void;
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
  const watchFolder = (name: string, onFile: (file: string | null, event: string) => void, recursive = false) => {
    const folder = join(dir, name);
    try {
      mkdirSync(folder, { recursive: true });
      const w = watch(folder, { persistent: false, recursive }, (event, file) => onFile(file ? String(file) : null, event));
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
  if (on.pieces) {
    const pieces = on.pieces;
    watchFolder(
      TEMPLATES_DIR,
      (file, event) => {
        if (file === null) {
          later('p:', () => pieces(null, 'files'));
          return;
        }
        const parts = file.split(/[\\/]/).filter(Boolean);
        const name = parts[parts.length - 1] ?? '';
        if (parts.length === 0 || name.endsWith('.tmp') || parts[0]!.startsWith('.')) return;
        const id = parts[0]!;
        // The piece's own folder: made or removed ('rename') changes its files; a 'change' is only its
        // time stamp moving because a file in it changed, which has its own event.
        if (parts.length === 1 && event !== 'rename') return;
        // macOS (FSEvents) can report the watched folder itself under its own name, e.g. when it was
        // just made: not a piece unless one is really called that.
        if (parts.length === 1 && id === TEMPLATES_DIR && !existsSync(join(dir, TEMPLATES_DIR, id))) return;
        const kind = parts.length === 2 && name === PARAMS_FILE ? 'params' : 'files';
        later(`p:${id}:${kind}`, () => pieces(id, kind));
      },
      true,
    );
  }

  return {
    close() {
      for (const w of watchers) w.close();
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
