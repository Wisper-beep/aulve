import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createProject, folderContents, openProject, renameWithRetry, writeManifest, writeTextAtomic } from '../src/main/project/project-store.js';

let base: string;

beforeEach(async () => {
  // Chinese characters and spaces on purpose (docs/01-DESIGN.md section 13).
  base = await mkdtemp(join(tmpdir(), 'aulve 测试 '));
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

describe('project store', () => {
  it('creates the project layout in a new folder with a non-ASCII path', async () => {
    const dir = join(base, '我的 项目');
    const created = await createProject(dir, { appVersion: '0.0.1', now: new Date('2026-12-05T10:00:00Z') });
    expect(created.manifest.name).toBe('我的 项目');

    const entries = (await readdir(dir)).sort();
    expect(entries).toEqual(
      ['.aulve', '.gitignore', 'analysis', 'annotations', 'aulve.json', 'briefs', 'interpretations', 'media', 'refs', 'renders', 'templates'].sort(),
    );
    const raw = await readFile(join(dir, 'aulve.json'));
    expect(raw[0]).toBe(0x7b); // "{" - no BOM
    expect(raw.toString('utf8').endsWith('}\n')).toBe(true);
    expect(await readFile(join(dir, '.gitignore'), 'utf8')).toContain('renders/');

    const opened = await openProject(dir);
    expect(opened.manifest).toEqual(created.manifest);
  });

  it('accepts an empty folder that only has hidden entries such as .git', async () => {
    const dir = join(base, 'repo');
    await mkdir(join(dir, '.git'), { recursive: true });
    await expect(createProject(dir)).resolves.toMatchObject({ manifest: { name: 'repo' } });
  });

  it('creates a project in a folder that holds files only when allowed, and leaves those files alone', async () => {
    const dir = join(base, '我的 视频');
    await mkdir(join(dir, 'media'), { recursive: true });
    await writeFile(join(dir, '成片.MP4'), 'video');
    await writeFile(join(dir, 'notes.txt'), 'mine');
    await writeFile(join(dir, 'media', 'old.txt'), 'kept');
    await writeFile(join(dir, '.gitignore'), 'my rules\n');
    await writeFile(join(dir, '.hidden.mp4'), 'x');

    const before = await folderContents(dir, ['mp4', 'mov']);
    expect(before.isProject).toBe(false);
    expect(before.visible.sort()).toEqual(['media', 'notes.txt', '成片.MP4'].sort());
    expect(before.media).toEqual([join(dir, '成片.MP4')]);

    expect(await codeOf(createProject(dir))).toBe('E_DIR_NOT_EMPTY');
    const created = await createProject(dir, { allowExisting: true });
    expect(created.manifest.name).toBe('我的 视频');
    expect(await readFile(join(dir, 'notes.txt'), 'utf8')).toBe('mine');
    expect(await readFile(join(dir, 'media', 'old.txt'), 'utf8')).toBe('kept');
    expect(await readFile(join(dir, '.gitignore'), 'utf8')).toBe('my rules\n');
    expect((await folderContents(dir, ['mp4'])).isProject).toBe(true);
    expect(await codeOf(createProject(dir, { allowExisting: true }))).toBe('E_PROJECT_EXISTS');
    expect((await folderContents(join(base, 'missing'), ['mp4'])).visible).toEqual([]);
  });

  it('refuses a non-empty folder and an existing project', async () => {
    const dir = join(base, 'busy');
    await mkdir(dir);
    await writeFile(join(dir, 'notes.txt'), 'x');
    expect(await codeOf(createProject(dir))).toBe('E_DIR_NOT_EMPTY');

    const proj = join(base, 'proj');
    await createProject(proj);
    expect(await codeOf(createProject(proj))).toBe('E_PROJECT_EXISTS');
  });

  it('reports missing and broken manifests with stable codes', async () => {
    expect(await codeOf(openProject(base))).toBe('E_NOT_A_PROJECT');
    await writeFile(join(base, 'aulve.json'), '{ broken');
    expect(await codeOf(openProject(base))).toBe('E_BAD_MANIFEST');
    await writeFile(join(base, 'aulve.json'), JSON.stringify({ schema: 'aulve.project/1', name: '' }));
    expect(await codeOf(openProject(base))).toBe('E_BAD_MANIFEST');
  });

  it('tolerates a BOM, keeps unknown fields and recreates deleted folders', async () => {
    const dir = join(base, 'p');
    const { manifest } = await createProject(dir);
    await writeFile(join(dir, 'aulve.json'), '﻿' + JSON.stringify({ ...manifest, future: 1 }), 'utf8');
    await rm(join(dir, 'renders'), { recursive: true });
    const opened = await openProject(dir);
    expect((opened.manifest as Record<string, unknown>).future).toBe(1);
    expect(await readdir(dir)).toContain('renders');

    await writeManifest(dir, opened.manifest);
    expect(JSON.parse(await readFile(join(dir, 'aulve.json'), 'utf8')).future).toBe(1);
    expect((await readdir(dir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});

describe('atomic writes', () => {
  const failing = (codes: string[]) => {
    const calls: string[] = [];
    const renameFile = async (from: string, to: string) => {
      calls.push(`${from}->${to}`);
      const code = codes.shift();
      if (code) throw Object.assign(new Error(code), { code });
    };
    return { calls, renameFile };
  };

  it('retries a rename while the target is briefly locked', async () => {
    const f = failing(['EPERM', 'EBUSY', 'EACCES']);
    await renameWithRetry('a', 'b', { renameFile: f.renameFile });
    expect(f.calls).toHaveLength(4);
  });

  it('gives up after the last attempt and does not retry other errors', async () => {
    const locked = failing(Array(5).fill('EPERM'));
    await expect(renameWithRetry('a', 'b', { attempts: 3, renameFile: locked.renameFile })).rejects.toMatchObject({ code: 'EPERM' });
    expect(locked.calls).toHaveLength(3);
    const missing = failing(['ENOENT']);
    await expect(renameWithRetry('a', 'b', { renameFile: missing.renameFile })).rejects.toMatchObject({ code: 'ENOENT' });
    expect(missing.calls).toHaveLength(1);
  });

  it('replaces the file and leaves no temp files', async () => {
    const file = join(base, '标注.json');
    await writeTextAtomic(file, 'one');
    await writeTextAtomic(file, 'two');
    expect(await readFile(file, 'utf8')).toBe('two');
    expect((await readdir(base)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});
