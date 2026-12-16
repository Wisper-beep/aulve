/** The piece tools of the MCP server (M3, docs/01-DESIGN.md section 9.6): templates, parameters, history, previews, renders, and the brief gate. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TimelineSpec } from '@aulve/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AnalysisTasks } from '../src/main/analysis/tasks.js';
import { type McpBackend, createAulveMcpServer } from '../src/main/mcp/tools.js';
import { createBrief, getBrief, markBriefSent, updateBrief } from '../src/main/project/brief-store.js';
import { writeInterpretation, writeFeedback } from '../src/main/project/interpretation-store.js';
import { createProject } from '../src/main/project/project-store.js';
import type { PreviewResult } from '../src/main/render/render-service.js';
import { PieceHistory } from '../src/main/templates/history.js';
import { createPiece } from '../src/main/templates/piece-store.js';
import { EMPTY_UI } from '../src/main/ui-state.js';
import type { AnalysisTask, OpenProject, UiState } from '../src/shared/api.js';
import { FakeTaskEngine } from './fake-task-engine.js';

const BUILTIN = resolve(__dirname, '..', 'resources', 'templates');
const opts = { timeline: async () => ({ kind: 'cfr', fps: [30, 1], frameCount: 90 }) as TimelineSpec };

let base: string;
let project: OpenProject;
let ui: UiState;
let client: Client;
let history: PieceHistory;
const changes: string[] = [];
const renders: Array<{ piece: string; options: Record<string, unknown>; brief: string }> = [];
const previews: Array<{ piece: string; frames: number[]; maxWidth?: number }> = [];
let sheet: string;

function backend(): McpBackend {
  const tasks = new AnalysisTasks(new FakeTaskEngine());
  return {
    appVersion: '0.0.1-test',
    project: () => project,
    ui: () => ui,
    language: () => 'en',
    timeline: async () => ({ kind: 'cfr', fps: [30, 1], frameCount: 90 }),
    listMedia: async () => [],
    importMedia: async () => ({ added: [], duplicates: [], failed: [] }),
    agentName: () => 'test-agent',
    tasks,
    probe: async () => ({}),
    markers: async () => undefined,
    changed: { annotations: () => undefined, briefs: () => undefined, interpretation: () => undefined, project: () => changes.push('project') },
    pieces: {
      builtinDir: () => BUILTIN,
      history: () => history,
      render: async (_p, piece, options, _link, brief) => {
        renders.push({ piece, options, brief });
        const task: AnalysisTask = {
          taskId: 'render-1',
          kind: 'render',
          title: 'Render',
          params: { piece, ...options },
          meta: { piece, source: 'agent', brief },
          state: 'queued',
          progress: { fraction: null, message: null },
          cached: false,
          createdAt: 0,
          startedAt: null,
          finishedAt: null,
        };
        return task;
      },
      preview: async (_p, piece, frames, o): Promise<PreviewResult> => {
        previews.push({ piece, frames, ...(o.maxWidth !== undefined && { maxWidth: o.maxWidth }) });
        return {
          piece,
          frames: frames.map((f) => ({ frame: f, at: `#${f}`, file: join(base, `f${f}.png`) })),
          sheet: { file: sheet, width: 10, height: 10 },
          format: { width: 1920, height: 1080 },
          still: { width: 480, height: 270 },
          ms: 5,
        };
      },
      changed: (id, kind) => changes.push(`piece:${id}:${kind}`),
    },
  };
}

async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ type: string; text: string }> };
  if (r.isError) throw new Error(r.content[0]?.text);
  return JSON.parse(r.content[0]!.text) as T;
}
async function callError(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  expect(r.isError).toBe(true);
  return r.content[0]!.text;
}

/** A brief that the agent's interpretation of has been confirmed. */
async function confirmedBrief(): Promise<string> {
  const b = await createBrief(project, { title: '标题动效', goal: 'fix' }, opts);
  await markBriefSent(project, b.id, opts);
  await writeInterpretation(project, b.id, { summary: '改标题' }, { ...opts, agent: 'test-agent' });
  await writeFeedback(project, b.id, { revision: 1, decision: 'confirmed' }, opts);
  return b.id;
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'aulve 作品 mcp '));
  project = await createProject(join(base, '我的 项目'));
  ui = { ...EMPTY_UI };
  history = new PieceHistory(project.dir, {});
  changes.length = 0;
  renders.length = 0;
  previews.length = 0;
  sheet = join(base, 'sheet.jpg');
  await writeFile(sheet, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createAulveMcpServer(backend()).connect(a);
  client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(b);
});

afterEach(async () => {
  await client.close();
  await rm(base, { recursive: true, force: true });
});

describe('MCP piece tools', () => {
  it('lists the templates and pieces and describes their parameters', async () => {
    await createPiece(project, BUILTIN, 'starter');
    ui = { ...ui, pieceId: 'starter' };
    const list = await call<{ templates: Array<{ template: string; parameters: number }>; pieces: Array<{ piece: string; path: string }>; open_in_app: string }>('aulve_list_templates');
    expect(list.templates.map((t) => t.template)).toContain('starter');
    expect(list.pieces).toEqual([expect.objectContaining({ piece: 'starter', path: 'templates/starter', template: 'starter' })]);
    expect(list.open_in_app).toBe('starter');

    // The piece open in the app, when none is given.
    const schema = await call<{ piece: string; params: Array<{ key: string; type: string; label?: string }>; values: Record<string, unknown>; files: string[]; history: { steps: number } }>('aulve_get_template_schema');
    expect(schema.piece).toBe('starter');
    expect(schema.params.find((p) => p.key === 'title')).toMatchObject({ type: 'text', label: expect.any(String) });
    expect(schema.values.title).toBe('Hello, Aulve');
    expect(schema.files).toEqual(expect.arrayContaining(['index.html', 'params.json', 'template.json']));
    expect(schema.history.steps).toBe(1); // the baseline it was first seen as

    const tpl = await call<{ template: string; params: unknown[] }>('aulve_get_template_schema', { template: 'starter' });
    expect(tpl.params.length).toBeGreaterThan(0);
    expect(await callError('aulve_get_template_schema', { piece: 'nope' })).toContain('E_PIECE_NOT_FOUND');
  });

  it('changes nothing for a brief that is not confirmed', async () => {
    await createPiece(project, BUILTIN, 'starter');
    const draft = await createBrief(project, { title: 'd', goal: 'fix' }, opts);
    expect(await callError('aulve_set_params', { piece: 'starter', brief: draft.id, values: { title: 'x' } })).toMatch(/^E_NOT_CONFIRMED: .*draft/);

    await markBriefSent(project, draft.id, opts);
    const sent = await callError('aulve_set_params', { piece: 'starter', brief: draft.id, values: { title: 'x' } });
    expect(sent).toMatch(/^E_NOT_CONFIRMED: Brief b-0001 is sent/);
    expect(sent).toContain('aulve_write_interpretation');
    expect(await callError('aulve_render', { piece: 'starter', brief: draft.id })).toContain('E_NOT_CONFIRMED');
    expect(await callError('aulve_create_piece', { template: 'starter', brief: draft.id })).toContain('E_NOT_CONFIRMED');
    expect(await callError('aulve_set_params', { piece: 'starter', brief: 'b-0099', values: { title: 'x' } })).toContain('E_UNKNOWN_BRIEF');
    expect(JSON.parse(await readFile(join(project.dir, 'templates', 'starter', 'params.json'), 'utf8')).values).toEqual({});
    expect(renders).toEqual([]);

    // A preview needs no confirmation.
    expect((await call<{ frames: unknown[] }>('aulve_render_preview', { piece: 'starter', frames: [0] })).frames).toHaveLength(1);

    // Marked by the person as not needing confirmation: a sent brief is enough.
    const quick = await createBrief(project, { title: 'q', goal: 'fix', skip_confirmation: true }, opts);
    expect(await callError('aulve_set_params', { piece: 'starter', brief: quick.id, values: { title: 'x' } })).toContain('draft');
    await markBriefSent(project, quick.id, opts);
    expect(await call('aulve_set_params', { piece: 'starter', brief: quick.id, values: { title: 'x' } })).toMatchObject({ changed: [{ key: 'title', after: 'x' }] });

    // Done is done, even when confirmation was not needed.
    await updateBrief(project, quick.id, { status: 'done' }, opts);
    expect(await callError('aulve_set_params', { piece: 'starter', brief: quick.id, values: { title: 'y' } })).toMatch(/^E_NOT_CONFIRMED: Brief b-0002 is done/);
  });

  it('makes a piece, sets values as history steps, and rejects wrong values whole', async () => {
    const brief = await confirmedBrief();
    const made = await call<{ piece: string; step: number }>('aulve_create_piece', { template: 'starter', brief, piece: 'opening' });
    expect(made).toMatchObject({ piece: 'opening', path: 'templates/opening', step: 1 });
    expect(changes).toEqual(['piece:opening:files', 'project']);

    const set = await call<{ changed: Array<{ key: string; before: unknown; after: unknown }>; step: number }>('aulve_set_params', { piece: 'opening', brief, values: { title: '新标题' } });
    expect(set.changed).toEqual([{ key: 'title', before: 'Hello, Aulve', after: '新标题' }]);
    expect(set.step).toBe(2);
    expect(changes.at(-1)).toBe('piece:opening:params');
    const saved = JSON.parse(await readFile(join(project.dir, 'templates', 'opening', 'params.json'), 'utf8')) as { values: Record<string, unknown> };
    expect(saved.values.title).toBe('新标题');

    // The same values again: no new step.
    expect(await call('aulve_set_params', { piece: 'opening', brief, values: { title: '新标题' } })).toMatchObject({ changed: [], step: null });

    const bad = await callError('aulve_set_params', { piece: 'opening', brief, values: { title: 'ok', nope: 1 } });
    expect(bad).toContain('E_PARAM_INVALID');
    expect(bad).toContain('nope');
    expect(JSON.parse(await readFile(join(project.dir, 'templates', 'opening', 'params.json'), 'utf8')).values.title).toBe('新标题');
    expect(await callError('aulve_set_params', { piece: 'opening', brief })).toContain('Nothing to change');

    const steps = await history.list('opening');
    expect(steps.map((s) => [s.n, s.by, s.kind, s.client, s.brief])).toEqual([
      [1, 'agent', 'create', 'test-agent', brief],
      [2, 'agent', 'params', 'test-agent', brief],
    ]);
    const schema = await call<{ history: { latest: Array<{ step: number; by: string; changed: string[] }> } }>('aulve_get_template_schema', { piece: 'opening' });
    expect(schema.history.latest[0]).toMatchObject({ step: 2, by: 'agent (test-agent)', changed: ['title'] });

    // Format changes too.
    expect(await call('aulve_set_params', { piece: 'opening', brief, format: { durationInFrames: 60 } })).toMatchObject({ format: { durationInFrames: 60 } });
  });

  it('previews frames given as numbers, addresses or a sampled range, with the sheet as an image', async () => {
    await createPiece(project, BUILTIN, 'starter'); // 30 fps, 90 frames
    const r = (await client.callTool({ name: 'aulve_render_preview', arguments: { piece: 'starter', frames: [0, '01s15f', '-1f', '#10'], max_width: 320 } })) as { content: Array<{ type: string; text?: string; mimeType?: string }> };
    expect(r.content.map((c) => c.type)).toEqual(['text', 'image']);
    expect(r.content[1]!.mimeType).toBe('image/jpeg');
    expect(previews.at(-1)).toEqual({ piece: 'starter', frames: [0, 45, 89, 10], maxWidth: 320 });
    expect(JSON.parse(r.content[0]!.text!)).toMatchObject({ piece: 'starter', drawn_at: '1920x1080', still_size: '480x270' });

    await call('aulve_render_preview', { piece: 'starter', range: '00s00f..01s00f', step: 10 });
    expect(previews.at(-1)!.frames).toEqual([0, 10, 20, 30]);
    // Without frames: eight frames spread over the piece, the last one included.
    await call('aulve_render_preview', { piece: 'starter' });
    expect(previews.at(-1)!.frames).toEqual([0, 12, 24, 36, 48, 60, 72, 84, 89]);
    expect(await callError('aulve_render_preview', { piece: 'starter', frames: [1], range: '0s..1s' })).toContain('not both');
  });

  it('starts a render for a confirmed brief, with the range on the piece\'s timeline', async () => {
    await createPiece(project, BUILTIN, 'starter');
    const brief = await confirmedBrief();
    const t = await call<{ task_id: string; kind: string; state: string; next: string }>('aulve_render', { piece: 'starter', brief, codec: 'prores', alpha: true, range: '00s15f..01s00f' });
    expect(t).toMatchObject({ task_id: 'render-1', kind: 'render', state: 'queued' });
    expect(t.next).toContain('aulve_task_status');
    expect(renders).toEqual([{ piece: 'starter', brief, options: { codec: 'prores', quality: 'standard', alpha: true, range: { start: 15, end: 30 } } }]);
    expect((await getBrief(project, brief)).status).toBe('confirmed');
  });
});
