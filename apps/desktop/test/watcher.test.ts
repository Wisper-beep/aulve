import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  watcher = watchProject(
    dir,
    { annotations: (id) => events.push(`a:${id}`), briefs: () => events.push('b'), interpretations: (id) => events.push(`i:${id}`), pieces: (id, kind) => events.push(`p:${id}:${kind}`) },
    150,
  );
  // macOS (FSEvents) can miss writes made in the first moments after a watch starts (each new watch
  // restarts the stream it shares with the others); in the app the watcher runs long before anyone
  // writes, so give it that moment here too.
  await new Promise((r) => setTimeout(r, 600));
});

afterEach(async () => {
  watcher?.close();
  await rm(dir, { recursive: true, force: true });
});

describe('project watcher', () => {
  it('reports annotation and brief files written from outside, ignoring temp files', async () => {
    await writeTextAtomic(join(dir, 'annotations', 'm2.annotations.json'), '{}');
    await writeFile(join(dir, 'briefs', 'b-0001.brief.json'), '{}');
    expect(await until(() => events.includes('b') && events.some((e) => e.startsWith('a:')))).toBe(true);
    await new Promise((r) => setTimeout(r, 400));
    // Some platforms report no file name; then the window reloads whatever it shows.
    expect(events.filter((e) => e.startsWith('a:')).every((e) => e === 'a:m2' || e === 'a:null')).toBe(true);
  });

  it('reports interpretation files by brief id', async () => {
    await writeTextAtomic(join(dir, 'interpretations', 'b-0003.interp.json'), '{}');
    expect(await until(() => events.some((e) => e.startsWith('i:')))).toBe(true);
    await new Promise((r) => setTimeout(r, 400));
    expect(events.every((e) => e === 'i:b-0003' || e === 'i:null')).toBe(true);
  });

  it("reports a piece's params.json apart from its other files, in subfolders too", async () => {
    await mkdir(join(dir, 'templates', 'intro', 'assets'), { recursive: true });
    await new Promise((r) => setTimeout(r, 400));
    events.length = 0;
    await writeTextAtomic(join(dir, 'templates', 'intro', 'params.json'), '{}');
    expect(await until(() => events.some((e) => e.endsWith(':params')))).toBe(true);
    await writeFile(join(dir, 'templates', 'intro', 'assets', 'logo.svg'), '<svg/>');
    expect(await until(() => events.some((e) => e.endsWith(':files')))).toBe(true);
    await new Promise((r) => setTimeout(r, 400));
    // Some platforms report no file name; then every piece is reloaded.
    expect(events.every((e) => ['p:intro:params', 'p:intro:files', 'p:null:files'].includes(e))).toBe(true);
  });

  it('ignores files that are not briefs, annotations or interpretations', async () => {
    await writeFile(join(dir, 'briefs', 'notes.txt'), 'x');
    await writeFile(join(dir, 'interpretations', 'b-0001.interp.json.9.cd.tmp'), 'x');
    await writeFile(join(dir, 'annotations', 'm1.annotations.json.123.ab.tmp'), 'x');
    await new Promise((r) => setTimeout(r, 600));
    expect(events).toEqual([]);
  });

  it('coalesces a burst of writes into a few reloads', async () => {
    for (let i = 1; i <= 10; i++) await writeFile(join(dir, 'briefs', `b-${String(i).padStart(4, '0')}.brief.json`), '{}');
    expect(await until(() => events.includes('b'))).toBe(true);
    await new Promise((r) => setTimeout(r, 600));
    // macOS (FSEvents) may deliver one write in two batches, so allow a little slack.
    const reloads = events.filter((e) => e === 'b').length;
    expect(reloads).toBeGreaterThanOrEqual(1);
    expect(reloads).toBeLessThanOrEqual(3);
  });

  it('stops reporting once closed', async () => {
    watcher?.close();
    await writeFile(join(dir, 'briefs', 'b-0002.brief.json'), '{}');
    await new Promise((r) => setTimeout(r, 300));
    expect(events).toEqual([]);
  });
});
