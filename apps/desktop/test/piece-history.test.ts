import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createProject } from '../src/main/project/project-store.js';
import { MERGE_MS, PieceHistory, lineDiff } from '../src/main/templates/history.js';
import { createPiece, setPieceParams } from '../src/main/templates/piece-store.js';
import type { HistoryStepInfo, OpenProject } from '../src/shared/api.js';

const BUILTIN = resolve(__dirname, '..', 'resources', 'templates');
let base: string;
let project: OpenProject;
let clock: number;
let told: Array<[string, number]>;
let history: PieceHistory;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'aulve 历史 '));
  project = await createProject(join(base, '我的 项目'));
  clock = Date.parse('2026-12-15T10:00:00Z');
  told = [];
  history = new PieceHistory(project.dir, { now: () => new Date(clock), onStep: (id, s) => told.push([id, s.n]) });
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const pieceFile = (...p: string[]) => join(project.dir, 'templates', 'starter', ...p);
const make = async () => {
  await createPiece(project, BUILTIN, 'starter');
  return history.created('starter', { by: 'person' });
};
const set = (values: Record<string, unknown>, by: HistoryStepInfo['by'] = 'person', extra: { client?: string; brief?: string } = {}) =>
  history.change('starter', { by, ...extra }, () => setPieceParams(project, 'starter', { values }));
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

describe('piece history', () => {
  it('records who changed what; a person’s changes close together are one step', async () => {
    expect((await make())?.kind).toBe('create');
    await set({ title: '一' });
    clock += 2000;
    await set({ size: 90 });
    clock += 2000;
    await set({ title: '二' }); // same step: within MERGE_MS of the last
    clock += MERGE_MS + 1;
    await set({ color: '#ff0000' }); // a new step
    clock += 1000;
    await set({ size: 100 }, 'agent', { client: 'claude-code', brief: 'b-0001' }); // an agent: its own step

    const steps = await history.list('starter');
    expect(steps.map((s) => [s.n, s.by, s.kind, s.changes.values])).toEqual([
      [1, 'person', 'create', []],
      [2, 'person', 'params', ['size', 'title']],
      [3, 'person', 'params', ['color']],
      [4, 'agent', 'params', ['size']],
    ]);
    expect(steps[3]).toMatchObject({ client: 'claude-code', brief: 'b-0001' });
    expect(told.map(([, n]) => n)).toEqual([1, 2, 2, 2, 3, 4]);

    // Changing a value and back in one step leaves no step.
    clock += MERGE_MS + 1;
    await set({ color: '#00ff00' });
    clock += 1000;
    await set({ color: '#ff0000' });
    expect((await history.list('starter')).map((s) => s.n)).toEqual([1, 2, 3, 4]);
  });

  it('keeps the state before the first change of a piece it has not seen; sees outside edits as steps of their own', async () => {
    await createPiece(project, BUILTIN, 'starter'); // made before the history existed
    await set({ title: 'A' });
    let steps = await history.list('starter');
    expect(steps.map((s) => [s.by, s.kind])).toEqual([
      ['aulve', 'baseline'],
      ['person', 'params'],
    ]);

    // An edit of the template's page, seen in the files.
    await writeFile(pieceFile('index.html'), (await readFile(pieceFile('index.html'), 'utf8')).replace('</body>', '<!-- 改 -->\n</body>'));
    expect((await history.observe('starter'))?.changes.files).toEqual(['index.html']);
    expect(await history.observe('starter')).toBeNull(); // nothing new

    // One save seen as several events, the file half written at the first: one step, of the whole file.
    const page = await readFile(pieceFile('index.html'), 'utf8');
    await writeFile(pieceFile('index.html'), '');
    const first = history.observe('starter');
    await writeFile(pieceFile('index.html'), page.replace('<!-- 改 -->', '<!-- 再改 -->'));
    const second = history.observe('starter');
    expect(await first).toBe(await second);
    const all = await history.list('starter');
    expect(all).toHaveLength(4);
    expect((await history.diff('starter', 3, 4)).files[0]!.lines!.filter((l) => l.op !== ' ' && l.op !== '@').map((l) => l.op + l.text.trim())).toEqual(['-<!-- 改 -->', '+<!-- 再改 -->']);

    // An outside edit nobody observed is kept before Aulve's next change.
    await writeFile(pieceFile('extra.css'), 'body { color: red }\n');
    clock += MERGE_MS + 1;
    await set({ title: 'B' });
    steps = await history.list('starter');
    expect(steps.slice(2).map((s) => [s.by, s.kind, s.changes.files.join() || s.changes.values.join()])).toEqual([
      ['file', 'files', 'index.html'],
      ['file', 'files', 'index.html'],
      ['file', 'files', 'extra.css'],
      ['person', 'params', 'title'],
    ]);
  });

  it('shows differences: values, format, sound and the lines of text files', async () => {
    await make();
    await history.change('starter', { by: 'agent' }, () => setPieceParams(project, 'starter', { values: { title: '新标题' }, format: { width: 1080, height: 1920 } }));
    const page = await readFile(pieceFile('index.html'), 'utf8');
    const bodyEnd = page.split('\n').find((l) => l.includes('</body>'))!;
    await writeFile(pieceFile('index.html'), page.replace('</body>', '<p>新</p></body>'));
    await writeFile(pieceFile('logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]));
    await history.observe('starter');

    const d = await history.diff('starter', 1, 3);
    expect(d.values).toEqual([{ key: 'title', after: '新标题' }]); // absent before: the default
    expect(d.format).toEqual({ before: null, after: { width: 1080, height: 1920 } });
    expect(d.audio).toBeNull();
    const html = d.files.find((f) => f.path === 'index.html')!;
    expect(html.change).toBe('changed');
    expect(html.lines!.filter((l) => l.op !== ' ').map((l) => `${l.op}${l.text}`)).toEqual([`-${bodyEnd}`, `+${bodyEnd.replace('</body>', '<p>新</p></body>')}`]);
    expect(d.files.find((f) => f.path === 'logo.png')).toEqual({ path: 'logo.png', change: 'added', binary: true });
    expect(await codeOf(history.diff('starter', 1, 99))).toBe('E_NO_STEP');
  });

  it('restores any step as a new step; nothing is lost', async () => {
    await make();
    await set({ title: '第一版' });
    clock += MERGE_MS + 1;
    await writeFile(pieceFile('extra.css'), 'a {}\n');
    await set({ title: '第二版' });

    const step = await history.restore('starter', 2, { by: 'person' });
    expect(step).toMatchObject({ kind: 'restore', from: 2, by: 'person' });
    expect(JSON.parse(await readFile(pieceFile('params.json'), 'utf8')).values.title).toBe('第一版');
    expect(await readdir(pieceFile())).not.toContain('extra.css'); // it came later
    // The step restored from is still there, and so is the one undone.
    const steps = await history.list('starter');
    expect(steps.map((s) => s.kind)).toEqual(['create', 'params', 'files', 'params', 'restore']);
    await history.restore('starter', 4, { by: 'person' });
    expect(JSON.parse(await readFile(pieceFile('params.json'), 'utf8')).values.title).toBe('第二版');
    expect(await readFile(pieceFile('extra.css'), 'utf8')).toBe('a {}\n');
    expect(await codeOf(history.restore('starter', 4, { by: 'person' }))).toBe('E_NOTHING_TO_RESTORE');
    // Aulve's own writes are not seen again as outside changes.
    expect(await history.observe('starter')).toBeNull();
  });

  it('starts again for a new piece of the same id; ignores missing pieces and bad ids', async () => {
    await make();
    await set({ title: '旧' });
    await rm(pieceFile(), { recursive: true });
    expect(await history.observe('starter')).toBeNull();
    expect((await make())?.n).toBe(1);
    expect((await history.list('starter')).length).toBe(1);
    expect(await codeOf(history.list('../x'))).toBe('E_PIECE_ID');
  });

  it('compares lines with context and gaps', () => {
    const a = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    const b = [...a];
    b[2] = 'changed 2';
    b.splice(15, 1);
    const d = lineDiff(a, b)!;
    expect(d.map((l) => l.op).join('')).toBe('  -+   @   -   ');
    expect(lineDiff([], ['x'])).toEqual([{ op: '+', text: 'x' }]);
  });
});
