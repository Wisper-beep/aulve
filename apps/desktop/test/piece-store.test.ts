import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TemplateManifestSchema } from '@aulve/core';
import { createProject } from '../src/main/project/project-store.js';
import { createPiece, listBuiltinTemplates, listPieces, readPiece, setPieceParams } from '../src/main/templates/piece-store.js';
import type { OpenProject } from '../src/shared/api.js';

const BUILTIN = resolve(__dirname, '..', 'resources', 'templates');
let base: string;
let project: OpenProject;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'aulve 作品 '));
  project = await createProject(join(base, '我的 项目'));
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
const paramsOf = async (id: string) => JSON.parse(await readFile(join(project.dir, 'templates', id, 'params.json'), 'utf8')) as Record<string, unknown>;

describe('built-in templates', () => {
  it('are all valid and listed', async () => {
    const list = await listBuiltinTemplates(BUILTIN);
    expect(list.map((t) => t.template)).toContain('starter');
    for (const t of list) {
      const manifest = JSON.parse(await readFile(join(BUILTIN, t.template, 'template.json'), 'utf8'));
      expect(TemplateManifestSchema.safeParse(manifest).success, t.template).toBe(true);
      expect(manifest.template, 'folder name is the template id').toBe(t.template);
      // Every parameter is labelled in both languages.
      for (const p of manifest.params) expect(Object.keys(p.label ?? {}).sort(), `${t.template}.${p.key}`).toEqual(['en', 'zh-CN']);
    }
  });
});

describe('piece store', () => {
  it('makes pieces from a built-in template under free ids', async () => {
    const a = await createPiece(project, BUILTIN, 'starter');
    const b = await createPiece(project, BUILTIN, 'starter');
    expect([a.id, b.id]).toEqual(['starter', 'starter-2']);
    expect(a.error).toBeUndefined();
    expect(a.values?.title).toBe('Hello, Aulve');
    expect(await paramsOf('starter')).toEqual({ schema: 'aulve.params/1', values: {} });
    expect((await listPieces(project)).map((p) => p.id)).toEqual(['starter', 'starter-2']);

    expect(await codeOf(createPiece(project, BUILTIN, 'starter', 'starter'))).toBe('E_PIECE_EXISTS');
    expect(await codeOf(createPiece(project, BUILTIN, 'starter', 'Bad_Id'))).toBe('E_PIECE_ID');
    expect(await codeOf(createPiece(project, BUILTIN, 'nothing'))).toBe('E_TEMPLATE_NOT_FOUND');
    expect(await codeOf(createPiece(project, BUILTIN, '../starter'))).toBe('E_TEMPLATE_NOT_FOUND');
    expect((await createPiece(project, BUILTIN, 'starter', 'intro')).id).toBe('intro');
  });

  it('checks every value before writing, and keeps what it does not know', async () => {
    await createPiece(project, BUILTIN, 'starter');
    const file = join(project.dir, 'templates', 'starter', 'params.json');
    await writeFile(file, JSON.stringify({ schema: 'aulve.params/1', values: {}, note: 'kept' }));

    const p = await setPieceParams(project, 'starter', { values: { title: '标题', size: 200 }, format: { durationInFrames: 120 } });
    expect(p.values).toMatchObject({ title: '标题', size: 200 });
    expect(p.format).toMatchObject({ width: 1920, durationInFrames: 120 });
    expect(await paramsOf('starter')).toEqual({ schema: 'aulve.params/1', values: { title: '标题', size: 200 }, format: { durationInFrames: 120 }, note: 'kept' });

    // One bad value: nothing is written.
    expect(await codeOf(setPieceParams(project, 'starter', { values: { title: 'x', size: 9999 } }))).toBe('E_PARAM_INVALID');
    expect(await codeOf(setPieceParams(project, 'starter', { values: { nope: 1 } }))).toBe('E_PARAM_INVALID');
    expect(await codeOf(setPieceParams(project, 'starter', { format: { width: 1001 } }))).toBe('E_PARAM_INVALID');
    expect(await codeOf(setPieceParams(project, 'starter', { reset: ['nope'] }))).toBe('E_PARAM_INVALID');
    expect((await paramsOf('starter')).values).toEqual({ title: '标题', size: 200 });

    const r = await setPieceParams(project, 'starter', { reset: ['size'] });
    expect(r.values?.size).toBe(120);
    expect((await paramsOf('starter')).values).toEqual({ title: '标题' });

    expect(await codeOf(setPieceParams(project, 'missing', { values: {} }))).toBe('E_PIECE_NOT_FOUND');
  });

  it('reports broken pieces without failing the list', async () => {
    await createPiece(project, BUILTIN, 'starter');
    const dir = join(project.dir, 'templates');
    await mkdir(join(dir, 'empty'));
    await mkdir(join(dir, 'Upper'));
    await mkdir(join(dir, 'bad-json'));
    await writeFile(join(dir, 'bad-json', 'template.json'), '{ nope');
    await mkdir(join(dir, 'bad-schema'));
    await writeFile(join(dir, 'bad-schema', 'template.json'), JSON.stringify({ schema: 'aulve.template/1', template: 'x', name: 'x', format: { width: 10, height: 10, fps: '30', durationInFrames: 1 } }));
    await mkdir(join(dir, '.hidden'));
    // Values that do not fit are reported; the defaults are used.
    await writeFile(join(dir, 'starter', 'params.json'), JSON.stringify({ schema: 'aulve.params/1', values: { size: 'big', extra: 1 } }));

    const list = await listPieces(project);
    const byId = Object.fromEntries(list.map((p) => [p.id, p]));
    expect(Object.keys(byId).sort()).toEqual(['Upper', 'bad-json', 'bad-schema', 'empty', 'starter']);
    expect(byId.empty!.error?.code).toBe('E_TEMPLATE_MISSING');
    expect(byId.Upper!.error?.code).toBe('E_PIECE_ID');
    expect(byId['bad-json']!.error?.code).toBe('E_TEMPLATE_INVALID');
    expect(byId['bad-schema']!.error?.code).toBe('E_TEMPLATE_INVALID');
    expect(byId.starter!.error).toBeUndefined();
    expect(byId.starter!.values?.size).toBe(120);
    expect(byId.starter!.issues).toEqual(['size: must be a number; using the default', 'extra: the template has no such parameter']);

    // A params.json that is not JSON: reported, defaults used.
    await writeFile(join(dir, 'starter', 'params.json'), 'nope');
    const p = await readPiece(project, 'starter');
    expect(p.error).toBeUndefined();
    expect(p.issues[0]).toMatch(/not valid JSON/);
    expect(await codeOf(setPieceParams(project, 'empty', { values: {} }))).toBe('E_TEMPLATE_MISSING');
  });
});
