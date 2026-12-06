import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeTextAtomic } from '../src/main/project/project-store.js';
import { type ProjectWatcher, watchProject } from '../src/main/project/watcher.js';

let dir: string;
let watcher: ProjectWatcher | undefined;
const events: string[] = [];

const until = async (ok: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return ok();
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aulve 监听 '));
  events.length = 0;
  watcher = watchProject(dir, { annotations: (id) => events.push(`a:${id}`), briefs: () => events.push('b') }, 50);
});

afterEach(async () => {
  watcher?.close();
  await rm(dir, { recursive: true, force: true });
});

describe('project watcher', () => {
  it('reports annotation and brief files written from outside, debounced, ignoring temp files', async () => {
    await writeTextAtomic(join(dir, 'annotations', 'm2.annotations.json'), '{}');
    await writeFile(join(dir, 'briefs', 'b-0001.brief.json'), '{}');
    await writeFile(join(dir, 'briefs', 'notes.txt'), 'x');
    expect(await until(() => events.includes('b') && events.some((e) => e.startsWith('a:')))).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    // Some platforms report no file name; then the window reloads whatever it shows.
    expect(events.filter((e) => e.startsWith('a:')).every((e) => e === 'a:m2' || e === 'a:null')).toBe(true);
    expect(events.filter((e) => e === 'b')).toHaveLength(1);
  });

  it('stops reporting once closed', async () => {
    watcher?.close();
    await writeFile(join(dir, 'briefs', 'b-0002.brief.json'), '{}');
    await new Promise((r) => setTimeout(r, 300));
    expect(events).toEqual([]);
  });
});
