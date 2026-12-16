import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TimelineSpec } from '@aulve/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MediaItem, OpenProject, UiState } from '../src/shared/api.js';
import { EMPTY_UI } from '../src/main/ui-state.js';
import { type McpBackend, createAulveMcpServer } from '../src/main/mcp/tools.js';
import { AnalysisTasks } from '../src/main/analysis/tasks.js';
import { FakeTaskEngine } from './fake-task-engine.js';
import { addAnnotation } from '../src/main/project/annotation-store.js';
import { createBrief, getBrief, markBriefSent, updateBrief } from '../src/main/project/brief-store.js';
import { writeFeedback } from '../src/main/project/interpretation-store.js';
import { createProject, writeManifest } from '../src/main/project/project-store.js';

let base: string;
let project: OpenProject | null;
let ui: UiState;
let client: Client;
const changes: string[] = [];
const timelines: Record<string, TimelineSpec> = {
  m1: { kind: 'cfr', fps: [30, 1], frameCount: 90 },
  m2: { kind: 'cfr', fps: [30000, 1001], frameCount: 1200 },
};
const opts = { timeline: async (id: string) => timelines[id] as TimelineSpec };
/** Scan markers per media, as the scan result would give them. */
let markers: Record<string, Record<string, number>> = {};
let engine: FakeTaskEngine;
let tasks: AnalysisTasks;

function backend(): McpBackend {
  return {
    appVersion: '0.0.1-test',
    project: () => project,
    ui: () => ui,
    language: () => 'en',
    timeline: async (_p, id) => {
      const t = timelines[id];
      if (!t) throw Object.assign(new Error(`no timeline for ${id}`), { code: 'ENOENT' });
      return t;
    },
    listMedia: async (p) =>
      p.manifest.media.map((ref): MediaItem => ({ ref, absPath: join(p.dir, ref.path), status: 'ok', summary: { fingerprint: `fp-${ref.id}`, format: 'webm', duration: [3, 1], hasVideo: true, hasAudio: true, width: 320, height: 180, frameCount: 90, nominalFps: [30, 1], vfr: false } })),
    importMedia: async () => ({ added: [], duplicates: [], failed: [] }),
    agentName: () => 'test-agent',
    tasks,
    probe: async (p, id) => ({ media: id, path: join(p.dir, 'media', `${id}.webm`), streams: [{ index: 0, type: 'video', codec: 'vp9' }] }),
    markers: async (_p, id) => markers[id],
    changed: {
      annotations: (id) => changes.push(`annotations:${id}`),
      briefs: () => changes.push('briefs'),
      interpretation: (id) => changes.push(`interpretation:${id}`),
      project: () => changes.push('project'),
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

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'aulve mcp 测试 '));
  const created = await createProject(join(base, 'p'));
  const manifest = { ...created.manifest, media: [{ id: 'm1', path: 'media/a.webm' }, { id: 'm2', path: 'media/b.webm' }] };
  await writeManifest(created.dir, manifest);
  project = { ...created, manifest };
  ui = { ...EMPTY_UI };
  changes.length = 0;
  markers = {};
  engine = new FakeTaskEngine();
  tasks = new AnalysisTasks(engine);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createAulveMcpServer(backend()).connect(a);
  client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(b);
});

afterEach(async () => {
  await client.close();
  await rm(base, { recursive: true, force: true });
});

describe('MCP tools', () => {
  it('lists the tools with instructions for the agent', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'aulve_add_annotation',
      'aulve_audio',
      'aulve_cancel_task',
      'aulve_compare',
      'aulve_create_piece',
      'aulve_edit_style',
      'aulve_frames',
      'aulve_get_active_brief',
      'aulve_get_brief',
      'aulve_get_interpretation_feedback',
      'aulve_get_selection',
      'aulve_get_template_schema',
      'aulve_import_media',
      'aulve_link_annotations',
      'aulve_list_analysis',
      'aulve_list_annotations',
      'aulve_list_briefs',
      'aulve_list_media',
      'aulve_list_templates',
      'aulve_probe',
      'aulve_project_info',
      'aulve_render',
      'aulve_render_preview',
      'aulve_resolve_address',
      'aulve_scan',
      'aulve_set_params',
      'aulve_sync_report',
      'aulve_task_status',
      'aulve_track',
      'aulve_write_interpretation',
    ]);
    expect(tools.find((t) => t.name === 'aulve_list_media')?.annotations?.readOnlyHint).toBe(true);
    expect(client.getInstructions()).toContain('keep');
  });

  it('describes the project, its media and frame addresses', async () => {
    const info = await call<{ dir: string; media_count: number; frame_addresses: string[]; manifest: { name: string } }>('aulve_project_info');
    expect(info).toMatchObject({ dir: project!.dir, media_count: 2, manifest: { name: 'p' } });
    expect(info.frame_addresses.join(' ')).toContain('#250');
    const { media } = await call<{ media: Array<Record<string, unknown>> }>('aulve_list_media');
    expect(media[0]).toMatchObject({ id: 'm1', fps: '30/1', frame_count: 90, duration_s: 3, has_audio: true });
  });

  it('reports what is selected in the app, in frames and seconds', async () => {
    expect(await call('aulve_get_selection')).toMatchObject({ media: null, current: null, selection: null });
    const a = await addAnnotation(project!, { media: 'm1', kind: 'point', at: '1s', geometry: { x: 0.5, y: 0.5 } }, opts);
    ui = { ...ui, mediaId: 'm1', frame: 45, selection: { start: 30, end: 59 }, selectedAnnotation: a.id, panel: 'media' };
    const sel = await call('aulve_get_selection');
    expect(sel).toMatchObject({
      media: { id: 'm1' },
      current: { address: 'm1@01s15f', frame: 45, time: 1.5 },
      selection: { range: 'm1@01s00f..01s29f', frames: [30, 59], time: [1, 2] },
      selected_annotation: { id: 'a-0001', frames: [30, 30] },
    });
  });

  it('resolves frame addresses on the open media or a prefixed one', async () => {
    ui = { ...ui, mediaId: 'm1' };
    expect(await call('aulve_resolve_address', { address: '00s48f' })).toMatchObject({ canonical: 'm1@01s18f', frames: [48, 48], kind: 'point' });
    const r = await call<{ canonical: string; frames: number[]; time: number[] }>('aulve_resolve_address', { address: 'm2@07s30f..<10s' });
    expect(r.canonical).toBe('m2@08s00f..09s29f');
    expect(r.frames).toEqual([240, 299]);
    expect(await callError('aulve_resolve_address', { address: '10s' })).toMatch(/^E_OUT_OF_RANGE/);
    ui = { ...EMPTY_UI };
    expect(await callError('aulve_resolve_address', { address: '1s' })).toMatch(/^E_NO_MEDIA/);
  });

  it('resolves scan markers in addresses, tools and stored annotations', async () => {
    expect(await callError('aulve_resolve_address', { address: 'm1@@cut1' })).toMatch(/^E_UNKNOWN_MARKER/);
    markers = { m1: { cut1: 30, shot1: 0, shot2: 30, peak1: 45 } };
    expect(await call('aulve_resolve_address', { address: 'm1@@cut1' })).toMatchObject({ canonical: 'm1@01s00f', frames: [30, 30] });
    expect(await call('aulve_resolve_address', { address: 'm1@@shot1..@cut1-1f' })).toMatchObject({ frames: [0, 29] });
    const { annotation } = await call<{ annotation: { at: string; frames: number[] } }>('aulve_add_annotation', { media: 'm1', at: '@peak1+2f', kind: 'comment', text: 'here' });
    expect(annotation).toMatchObject({ at: '01s17f', frames: [47, 47] });
  });

  it('adds annotations as the agent and lists them with their span', async () => {
    ui = { ...ui, mediaId: 'm1' };
    const { annotation } = await call<{ annotation: Record<string, unknown> }>('aulve_add_annotation', { kind: 'region', at: '1s..<2s', text: '推镜头从这里开始', geometry: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, tags: ['camera'] });
    expect(annotation).toMatchObject({ id: 'a-0001', media: 'm1', created_by: 'agent', at: '01s00f..01s29f', frames: [30, 59], time: [1, 2] });
    expect(changes).toEqual(['annotations:m1']);
    expect(await callError('aulve_add_annotation', { kind: 'region', at: '1s' })).toMatch(/geometry/);
    expect(await callError('aulve_add_annotation', { media: 'm9', kind: 'comment', at: '1s' })).toMatch(/^E_UNKNOWN_MEDIA/);
    const { annotations } = await call<{ annotations: unknown[] }>('aulve_list_annotations', { media: 'm1' });
    expect(annotations).toHaveLength(1);
  });

  it('links annotations across media; lists links with their targets and back-links', async () => {
    const ref = await addAnnotation(project!, { media: 'm2', kind: 'region', at: '1s', geometry: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, text: '参考的推镜' }, opts);
    const mine = await addAnnotation(project!, { media: 'm1', kind: 'range', at: '1s..2s', mark: 'change' }, opts);
    const { annotation } = await call<{ annotation: Record<string, unknown> }>('aulve_link_annotations', { from: mine.id, to: ref.id, rel: 'like', note: '照这个推' });
    expect(annotation).toMatchObject({ id: mine.id, links: [{ to: { media: 'm2', id: ref.id }, rel: 'like', note: '照这个推', target: { media: 'm2', at: '01s00f', text: '参考的推镜' } }] });
    expect(changes).toContain('annotations:m1');

    const { annotations } = await call<{ annotations: Array<{ id: string; linked_from?: unknown[] }> }>('aulve_list_annotations', { media: 'm2' });
    expect(annotations[0]?.linked_from).toEqual([{ from: expect.objectContaining({ id: mine.id, media: 'm1', at: '01s00f..02s00f' }), rel: 'like', note: '照这个推' }]);
    expect(await callError('aulve_link_annotations', { from: mine.id, to: 'a-0099', rel: 'see' })).toMatch(/^E_UNKNOWN_ANNOTATION/);
    expect(await callError('aulve_link_annotations', { from: mine.id, to: mine.id, rel: 'see' })).toMatch(/^E_BAD_LINK/);

    const removed = await call<{ annotation: Record<string, unknown> }>('aulve_link_annotations', { from: mine.id, to: ref.id, rel: 'like', remove: true });
    expect(removed.annotation.links).toBeUndefined();
  });

  it('reads briefs with their annotations, picks the active one and leaves status to the person', async () => {
    expect(await call('aulve_get_active_brief')).toMatchObject({ brief: null });
    await addAnnotation(project!, { media: 'm1', kind: 'range', at: '1s..2s', mark: 'keep' }, opts);
    await addAnnotation(project!, { media: 'm1', kind: 'comment', at: '1s05f', text: '慢一点' }, opts);
    const b1 = await createBrief(project!, { title: '第一个', goal: 'fix', sources: [{ media: 'm1', range: '1s..2s' }], annotations: ['a-0002'], keep: ['a-0001'] }, opts);
    const b2 = await createBrief(project!, { title: '第二个', goal: 'analyze' }, opts);
    await markBriefSent(project!, b1.id, opts);

    const latest = await call<{ chosen_by: string; brief: { id: string }; annotations: Array<{ id: string; frames: number[] }>; guidance: string }>('aulve_get_active_brief');
    expect(latest.chosen_by).toBe('most recently sent');
    expect(latest.brief.id).toBe('b-0001');
    expect(latest.annotations.map((a) => [a.id, a.frames])).toEqual([
      ['a-0001', [30, 60]],
      ['a-0002', [35, 35]],
    ]);
    expect(latest.guidance).toContain('b-0001');

    ui = { ...ui, activeBrief: b2.id };
    expect(await call('aulve_get_active_brief')).toMatchObject({ chosen_by: 'open in the app', brief: { id: 'b-0002' } });
    const { briefs } = await call<{ briefs: Array<{ id: string; status: string }> }>('aulve_list_briefs');
    expect(briefs.map((x) => `${x.id}:${x.status}`)).toEqual(['b-0001:sent', 'b-0002:draft']);

    // No tool changes a brief's status: the person marks it done in the app, and it is no longer picked up.
    expect(await callError('aulve_update_brief_status', { id: 'b-0001', status: 'done' })).toMatch(/not found/i);
    await updateBrief(project!, 'b-0001', { status: 'done' }, opts);
    ui = { ...ui, activeBrief: null };
    expect(await call('aulve_get_active_brief')).toMatchObject({ brief: null });
    expect(await call('aulve_get_brief', { id: 'b-0001' })).toMatchObject({ brief: { status: 'done' } });
    expect(await callError('aulve_get_brief', { id: 'b-0042' })).toMatch(/^E_UNKNOWN_BRIEF/);
  });

  it('writes an interpretation, waits for the person and reports their answers', async () => {
    await createBrief(project!, { title: '推镜头', goal: 'replicate', sources: [{ media: 'm1', range: '1s..2s' }] }, opts);
    await markBriefSent(project!, 'b-0001', opts);
    expect(await call('aulve_get_interpretation_feedback', { brief: 'b-0001' })).toMatchObject({ status: 'no_interpretation' });

    const written = await call<{ interpretation: Record<string, unknown>; brief_status: string; next: string }>('aulve_write_interpretation', {
      brief: 'b-0001',
      summary: '0.8 s 推近到 1.2×',
      elements: [{ kind: 'camera_path', at: '1s..1s24f', from: { scale: 1 }, to: { scale: 1.2 }, easing: 'ease-out', extra: 'kept' }],
      questions: ['逐字出现吗？', '保留配色吗？'],
    });
    expect(written.interpretation).toMatchObject({ revision: 1, agent: 'test-agent', elements: [{ media: 'm1', at: '01s00f..01s24f', frames: [30, 54], extra: 'kept' }] });
    expect(written.brief_status).toBe('interpreted');
    expect(written.next).toContain('aulve_get_interpretation_feedback');
    expect(changes).toEqual(['interpretation:b-0001', 'briefs']);
    expect(await call('aulve_get_brief', { id: 'b-0001' })).toMatchObject({ interpretation: { revision: 1, summary: '0.8 s 推近到 1.2×', feedback: null } });

    expect(await call('aulve_get_interpretation_feedback', { brief: 'b-0001' })).toMatchObject({ status: 'waiting', revision: 1, questions: ['逐字出现吗？', '保留配色吗？'] });

    // The person answers while the agent waits.
    const started = Date.now();
    const waiting = call<Record<string, unknown>>('aulve_get_interpretation_feedback', { brief: 'b-0001', wait_seconds: 10 });
    await new Promise((r) => setTimeout(r, 300));
    await writeFeedback(project!, 'b-0001', { revision: 1, decision: 'revise', note: '慢一点', answers: [{ question: 1, text: '保留' }] }, opts);
    const fb = await waiting;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(fb).toMatchObject({
      status: 'answered',
      decision: 'revise',
      note: '慢一点',
      brief_status: 'sent',
      answers: [{ question: 1, question_text: '保留配色吗？', answer: '保留' }],
      unanswered_questions: ['逐字出现吗？'],
    });
    expect(fb.next).toContain('revision 2');

    const second = await call<{ interpretation: { revision: number; history: unknown[] } }>('aulve_write_interpretation', { brief: 'b-0001', summary: '1.2 s 推近到 1.2×' });
    expect(second.interpretation.revision).toBe(2);
    expect(second.interpretation.history).toHaveLength(1);
    expect(await call('aulve_get_interpretation_feedback', { brief: 'b-0001' })).toMatchObject({ status: 'waiting', revision: 2 });
    await writeFeedback(project!, 'b-0001', { revision: 2, decision: 'confirmed' }, opts);
    expect(await call('aulve_get_interpretation_feedback', { brief: 'b-0001' })).toMatchObject({ status: 'answered', decision: 'confirmed', brief_status: 'confirmed' });
    expect((await getBrief(project!, 'b-0001')).status).toBe('confirmed');
  });

  it('gives up waiting after wait_seconds and explains bad interpretations', async () => {
    await createBrief(project!, { title: '推镜头', goal: 'replicate', sources: [{ media: 'm1', range: '1s..2s' }] }, opts);
    await call('aulve_write_interpretation', { brief: 'b-0001', summary: 'x' });
    const started = Date.now();
    expect(await call('aulve_get_interpretation_feedback', { brief: 'b-0001', wait_seconds: 0.5 })).toMatchObject({ status: 'waiting' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(450);
    expect(await callError('aulve_write_interpretation', { brief: 'b-0001', summary: 'x', elements: [{ kind: 'marker', at: '9s' }] })).toMatch(/^E_BAD_INTERPRETATION: elements\[0\]/);
    expect(await callError('aulve_write_interpretation', { brief: 'b-0042', summary: 'x' })).toMatch(/^E_UNKNOWN_BRIEF/);
    expect(await callError('aulve_get_interpretation_feedback', { brief: 'b-0001', wait_seconds: 120 })).toMatch(/50/);
  });

  it('tells an agent that its direct write to the file was not taken', async () => {
    await createBrief(project!, { title: '推镜头', goal: 'replicate', sources: [{ media: 'm1', range: '1s..2s' }] }, opts);
    await call('aulve_write_interpretation', { brief: 'b-0001', summary: 'x' });
    await writeFile(join(project!.dir, 'interpretations', 'b-0001.interp.json'), JSON.stringify({ schema: 'aulve.interp/1', brief: 'b-0001', summary: 'y', elements: [{ kind: 'marker', at: '9s' }] }));
    const err = await callError('aulve_get_interpretation_feedback', { brief: 'b-0001' });
    expect(err).toMatch(/^E_BAD_INTERPRETATION: elements\[0\]/);
    expect(err).toContain('revision 1 is still current');
    expect(await call('aulve_get_brief', { id: 'b-0001' })).toMatchObject({ interpretation: { rejected: expect.stringContaining('E_BAD_INTERPRETATION') } });
    // A good write over MCP replaces it.
    expect(await call('aulve_write_interpretation', { brief: 'b-0001', summary: 'z' })).toMatchObject({ interpretation: { revision: 2, via: 'mcp' } });
    expect(await call('aulve_get_interpretation_feedback', { brief: 'b-0001' })).toMatchObject({ status: 'waiting', revision: 2 });
  });

  it('probes a media, by default the one open in the app', async () => {
    expect(await call('aulve_probe', { media: 'm2' })).toMatchObject({ media: 'm2', streams: [{ codec: 'vp9' }] });
    expect(await callError('aulve_probe')).toContain('E_NO_MEDIA');
    ui = { ...ui, mediaId: 'm1' };
    expect(await call('aulve_probe')).toMatchObject({ media: 'm1' });
    expect(await callError('aulve_probe', { media: 'm9' })).toContain('E_UNKNOWN_MEDIA');
  });

  it('follows, waits for and cancels background tasks of the open project', async () => {
    const a = await tasks.start(project!, { media: 'm1', kind: 'scan' }, 'app');
    const b = await tasks.start(project!, { media: 'm2', kind: 'scan' }, 'agent');
    engine.emit(a.taskId, { state: 'running', progress: { fraction: 0.256, message: 'frame 23/90' } });

    const running = await call<Record<string, unknown>>('aulve_task_status', { task_id: a.taskId });
    expect(running).toMatchObject({ task_id: a.taskId, kind: 'scan', media: 'm1', started_by: 'app', state: 'running', progress: 25.6, progress_message: 'frame 23/90' });
    expect(running.next).toContain('wait_seconds');

    setTimeout(() => engine.finish(a.taskId, { cuts: 4 }), 30);
    const done = await call<Record<string, unknown>>('aulve_task_status', { task_id: a.taskId, wait_seconds: 5 });
    expect(done).toMatchObject({ state: 'done', result: { summary: { cuts: 4 } } });
    expect(done.next).toContain('result.file');

    const all = await call<{ tasks: Array<{ task_id: string }> }>('aulve_task_status');
    expect(all.tasks.map((t) => t.task_id)).toEqual([a.taskId, b.taskId]);

    expect(await call('aulve_cancel_task', { task_id: b.taskId })).toMatchObject({ task_id: b.taskId, state: 'cancelled' });
    expect(await callError('aulve_task_status', { task_id: 't-nope' })).toContain('E_TASK_NOT_FOUND');

    // A task of another project is not this project's business.
    const other = await tasks.start({ ...project!, dir: join(base, 'other') }, { media: 'm1', kind: 'scan' }, 'app');
    expect(await callError('aulve_task_status', { task_id: other.taskId })).toContain('another project');
    expect(await callError('aulve_cancel_task', { task_id: other.taskId })).toContain('another project');
  });

  it('scans a media as the agent and lists the markers it found', async () => {
    ui = { ...ui, mediaId: 'm1' };
    engine.beforeStartAnswer = (task) => {
      markers = { m1: { shot1: 0, cut1: 30, shot2: 30, peak1: 45 } };
      setTimeout(() => engine.finish(task.taskId, { shots: 2, cuts: 1 }), 20);
    };
    const r = await call<Record<string, unknown>>('aulve_scan', { wait_seconds: 5 });
    expect(r).toMatchObject({ kind: 'scan', media: 'm1', started_by: 'agent', state: 'done', result: { summary: { shots: 2, cuts: 1 } } });
    expect(r.markers).toEqual({ '@shot1': 'm1@00s00f', '@cut1': 'm1@01s00f', '@shot2': 'm1@01s00f', '@peak1': 'm1@01s15f' });
    expect(r.next).toContain('@cut1');
    expect(engine.calls.find((c) => c.method === 'task.start')?.params).toMatchObject({ kind: 'scan', meta: { media: 'm1', source: 'agent' } });

    // Not finished within wait_seconds: the task, to follow with aulve_task_status.
    engine.beforeStartAnswer = null;
    const pending = await call<Record<string, unknown>>('aulve_scan', { media: 'm2', wait_seconds: 0, params: { minScore: 30 } });
    expect(pending).toMatchObject({ media: 'm2', state: 'queued', params: { minScore: 30 } });
    expect(pending.markers).toBeUndefined();
    expect(pending.next).toContain('aulve_task_status');
    expect(await callError('aulve_scan', { media: 'm9' })).toContain('E_UNKNOWN_MEDIA');
  });

  it('analyzes audio as the agent and lists bars, beats and onsets, apart from the scan markers', async () => {
    ui = { ...ui, mediaId: 'm1' };
    engine.beforeStartAnswer = (task) => {
      markers = { m1: { shot1: 0, cut1: 30, beat1: 0, beat2: 15, beat10: 15, bar1: 0, onset1: 2, onset2: 16 } };
      setTimeout(() => engine.finish(task.taskId, { bpm: 120, beats: 2, bars: 1, onsets: 2 }), 20);
    };
    const r = await call<Record<string, unknown>>('aulve_audio', { wait_seconds: 5 });
    expect(r).toMatchObject({ kind: 'audio', media: 'm1', started_by: 'agent', state: 'done', result: { summary: { bpm: 120 } } });
    expect(Object.entries(r.markers as Record<string, string>)).toEqual([
      ['@bar1', 'm1@00s00f'],
      ['@beat1', 'm1@00s00f'],
      ['@beat2', 'm1@00s15f'],
      ['@beat10', 'm1@00s15f'],
      ['@onset1', 'm1@00s02f'],
      ['@onset2', 'm1@00s16f'],
    ]);
    expect(r.next).toContain('@bar2..@bar3-1f');
    expect(engine.calls.find((c) => c.method === 'task.start' && (c.params as { kind: string }).kind === 'audio')).toBeDefined();

    // The scan lists only its own markers.
    engine.beforeStartAnswer = (task) => setTimeout(() => engine.finish(task.taskId, { shots: 2 }), 20);
    const scanned = await call<{ markers: Record<string, string> }>('aulve_scan', { wait_seconds: 5 });
    expect(Object.keys(scanned.markers)).toEqual(['@shot1', '@cut1']);

    // No steady beat: said so, onsets still listed.
    engine.beforeStartAnswer = (task) => {
      markers = { m2: { onset1: 4 } };
      setTimeout(() => engine.finish(task.taskId, { bpm: null, beats: 0, bars: 0, onsets: 1 }), 20);
    };
    const free = await call<Record<string, unknown>>('aulve_audio', { media: 'm2', wait_seconds: 5 });
    expect(free.markers).toEqual({ '@onset1': 'm2@00s04f' });
    expect(free.next).toContain('No steady beat');
  });

  it('reports sync: flagged events worst first, ambiguous ones, and what to do', async () => {
    ui = { ...ui, mediaId: 'm1' };
    const file = join(base, 'sync.json');
    const event = (index: number, at: string, offsetMs: number | null, extra: Record<string, unknown> = {}) => ({
      index,
      kind: 'cut',
      name: `cut${index}`,
      frame: index * 30,
      ms: index * 1000,
      at,
      frameMs: 33.333,
      sound: offsetMs === null ? null : { ms: index * 1000 + offsetMs, onset: index, attackDb: -3, offsetMs, offsetFrames: Math.round((offsetMs / 33.333) * 100) / 100 },
      ambiguous: false,
      flagged: false,
      ...extra,
    });
    await writeFile(
      file,
      JSON.stringify({
        events: [
          event(1, '01s00f', 0),
          event(2, '02s00f', 66.7, { flagged: true, beat: { index: 3, ms: 2000, offsetMs: 0, offsetFrames: 0, onBeat: true } }),
          event(3, '03s00f', -100, { flagged: true }),
          event(4, '04s00f', 50, { ambiguous: true }),
          event(5, '05s00f', null),
        ],
      }),
    );
    const finishWith = (summary: Record<string, unknown>) => (task: { taskId: string }) =>
      setTimeout(() => engine.emit(task.taskId, { state: 'done', finishedAt: Date.now(), progress: { fraction: 1, message: null }, result: { summary, file, files: {} } }), 20);
    engine.beforeStartAnswer = finishWith({ events: 5, measured: 3, flagged: 2, systematicOffsetMs: null });
    const r = await call<Record<string, unknown>>('aulve_sync_report', { wait_seconds: 5 });
    expect(r).toMatchObject({ kind: 'sync', media: 'm1', started_by: 'agent', state: 'done' });
    expect(r.flagged).toEqual([
      { at: 'm1@03s00f', event: 'cut3', sound_offset_frames: -3, sound_offset_ms: -100 },
      { at: 'm1@02s00f', event: 'cut2', sound_offset_frames: 2, sound_offset_ms: 66.7, beat_offset_frames: 0 },
    ]);
    expect(r.ambiguous).toEqual(['m1@04s00f']);
    expect(r.next).toContain('Move the picture event or its sound');

    // One shift of the audio fixes everything: said so.
    engine.beforeStartAnswer = finishWith({ events: 5, measured: 3, flagged: 2, systematicOffsetMs: 66.7 });
    const shifted = await call<Record<string, unknown>>('aulve_sync_report', { media: 'm2', wait_seconds: 5 });
    expect(shifted.next).toContain('shift the whole audio by -66.7 ms');
    expect(engine.calls.filter((c) => c.method === 'task.start').map((c) => (c.params as { kind: string }).kind)).toEqual(['sync', 'sync']);
  });

  it('describes the edit style: shot lengths, pace, transitions and the cuts against the beat', async () => {
    ui = { ...ui, mediaId: 'm1' };
    const file = join(base, 'style.json');
    await writeFile(
      file,
      JSON.stringify({
        summary: { shots: 9, averageShotS: 0.89, medianShotS: 1, cutsPerMinute: 60, pace: 'steady', cutsOnBeatShare: 1, chanceShare: 0.2 },
        distribution: { minS: 0.5, maxS: 1.5, p50: 1 },
        pace: { trend: 'steady', quarters: [], fastest: { shots: [3, 7], range: '03s00f..05s14f', averageShotS: 0.7 }, slowest: null },
        transitions: { hardCuts: 8, dissolves: 0, fades: 0 },
        music: { bpm: 120, cutsOnBeatShare: 1, chanceShare: 0.2, commonShotBeats: [{ beats: 2, shots: 5 }] },
        shots: [],
      }),
    );
    const finish = (summary: Record<string, unknown>) => (task: { taskId: string }) =>
      setTimeout(() => engine.emit(task.taskId, { state: 'done', finishedAt: Date.now(), progress: { fraction: 1, message: null }, result: { summary, file, files: {} } }), 20);
    engine.beforeStartAnswer = finish({ shots: 9, averageShotS: 0.89, medianShotS: 1, cutsPerMinute: 60, pace: 'steady' });
    const r = await call<Record<string, unknown>>('aulve_edit_style', { wait_seconds: 5 });
    expect(r).toMatchObject({ kind: 'style', media: 'm1', started_by: 'agent', state: 'done', transitions: { hardCuts: 8 } });
    expect((r.pace as { fastest: unknown }).fastest).toEqual({ range: 'm1@03s00f..05s14f', shots: [3, 7], average_shot_s: 0.7 });
    expect(r.next).toContain('Cuts follow the beat (100% on a beat against 20% by chance)');
    expect(r.next).toContain('every 2 beats');
    expect(engine.calls.filter((c) => c.method === 'task.start').map((c) => (c.params as { kind: string }).kind)).toEqual(['style']);
  });

  it('gives the frames as images with their addresses, resolving ranges and frames to numbers', async () => {
    ui = { ...ui, mediaId: 'm1' };
    markers = { m1: { cut2: 60 } };
    const file = join(base, 'frames-x.json');
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
    await writeFile(join(base, 'x.sheet1.jpg'), jpeg);
    await writeFile(
      file,
      JSON.stringify({
        range: { at: '01s00f..03s00f' },
        frames: [
          { frame: 30, at: '01s00f', reason: 'start', image: 'sheet1', tile: [4, 4, 100, 56] },
          { frame: 60, at: '02s00f', reason: 'cut', image: 'sheet1', tile: [108, 4, 100, 56] },
        ],
        dropped: [{ frame: 45, at: '01s15f', sameAs: 30 }],
        images: [{ name: 'sheet1', file: 'x.sheet1.jpg', width: 212, height: 96, tokens: 27 }],
        about: 'picked frames',
      }),
    );
    engine.beforeStartAnswer = (task: { taskId: string }) =>
      setTimeout(
        () =>
          engine.emit(task.taskId, {
            state: 'done',
            finishedAt: Date.now(),
            progress: { fraction: 1, message: null },
            result: { summary: { view: 'sheet', frames: 2 }, file, files: { sheet1: join(base, 'x.sheet1.jpg') } },
          }),
        20,
      );
    const r = (await client.callTool({ name: 'aulve_frames', arguments: { range: '01s00f..@cut2+20f', wait_seconds: 5 } })) as {
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
    expect(r.content.map((c) => c.type)).toEqual(['text', 'image']);
    expect(r.content[1]).toMatchObject({ mimeType: 'image/jpeg', data: jpeg.toString('base64') });
    const answer = JSON.parse(r.content[0]!.text!) as Record<string, unknown>;
    expect(answer).toMatchObject({ kind: 'frames', state: 'done', range: 'm1@01s00f..03s00f', dropped_near_duplicates: ['m1@01s15f'] });
    expect(answer.frames).toEqual([
      { at: 'm1@01s00f', reason: 'start', image: 'sheet1' },
      { at: 'm1@02s00f', reason: 'cut', image: 'sheet1' },
    ]);
    const params = () => (engine.calls.filter((c) => c.method === 'task.start').at(-1)!.params as { params: Record<string, unknown> }).params;
    expect(params()).toEqual({ view: 'sheet', count: 0, label: 'm1@', start: 30, end: 80, pick: 'auto' });

    // Exact frames (a sampled range gives its frames), and no pictures when not wanted.
    const numbers = (await client.callTool({ name: 'aulve_frames', arguments: { at: ['@cut2', '00s00f..00s20f:10f'], include_images: false, wait_seconds: 5 } })) as {
      content: Array<{ type: string }>;
    };
    expect(numbers.content.map((c) => c.type)).toEqual(['text']);
    expect(params()).toMatchObject({ pick: 'at', frames: [0, 10, 20, 60] });
    // A range is not a frame.
    expect(await callError('aulve_frames', { at: ['01s00f..02s00f'] })).toMatch(/^E_BAD_ADDRESS/);
  });

  it('compares with a replica: resolves the replica, the range and its start, and returns the rows and pictures', async () => {
    ui = { ...ui, mediaId: 'm1' };
    const saved = timelines.m2!;
    timelines.m2 = { kind: 'cfr', fps: [60, 1], frameCount: 180 };
    // The replica has no fingerprint yet: refused with the reason.
    expect(await callError('aulve_compare', { other: 'm2' })).toMatch(/^E_MEDIA_NOT_PROBED/);
    project = { ...project!, manifest: { ...project!.manifest, media: project!.manifest.media.map((m) => ({ ...m, fingerprint: `fp-${m.id}` })) } };
    const file = join(base, 'compare-x.json');
    await writeFile(join(base, 'x.compare1.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await writeFile(
      file,
      JSON.stringify({
        range: { at: '01s00f..01s29f' },
        segments: [{ start: 40, end: 44, at: 'm1@01s10f..m1@01s14f', otherAt: 'm2@00s20f..m2@00s28f', ssimMin: 0.71, areaMax: 0.08 }],
        regions: [{ box: [10, 20, 30, 40], share: 0.9 }],
        rows: [{ frame: 40, at: '01s10f', otherFrame: 20, otherAt: '00s20f', ssim: 0.71, reason: 'worst', image: 'compare1' }],
        images: [{ name: 'compare1', file: 'x.compare1.jpg', width: 976, height: 216, tokens: 281 }],
        about: 'original and replica',
      }),
    );
    engine.beforeStartAnswer = (task: { taskId: string }) =>
      setTimeout(
        () =>
          engine.emit(task.taskId, {
            state: 'done',
            finishedAt: Date.now(),
            progress: { fraction: 1, message: null },
            result: { summary: { compared: 30, differing: 5, unmatched: 0 }, file, files: { compare1: join(base, 'x.compare1.jpg') } },
          }),
        20,
      );
    const r = (await client.callTool({ name: 'aulve_compare', arguments: { other: 'm2', range: '01s00f..01s29f', other_start: '00s00f', wait_seconds: 5 } })) as {
      content: Array<{ type: string; text?: string }>;
    };
    expect(r.content.map((c) => c.type)).toEqual(['text', 'image']);
    const answer = JSON.parse(r.content[0]!.text!) as Record<string, unknown>;
    expect(answer).toMatchObject({ kind: 'compare', state: 'done', range: 'm1@01s00f..01s29f' });
    expect(answer.segments).toEqual([{ at: 'm1@01s10f..m1@01s14f', other_at: 'm2@00s20f..m2@00s28f', ssim_min: 0.71, area_max: 0.08 }]);
    expect(answer.rows).toEqual([{ at: 'm1@01s10f', other_at: 'm2@00s20f', ssim: 0.71, reason: 'worst', image: 'compare1' }]);
    expect(answer.next).toContain('1 stretch(es) differ');
    expect(JSON.stringify(answer)).not.toContain('b.webm'); // the replica's file path stays out of the answer
    // The engine got the replica's file, fingerprint and cache folder; the replica starts 1 s earlier.
    const sent = engine.calls.filter((c) => c.method === 'task.start').at(-1)!.params as { params: Record<string, unknown> };
    expect(sent.params).toMatchObject({ other: join(project!.dir, 'media', 'b.webm'), otherFp: 'fp-m2', otherLabel: 'm2@', start: 30, end: 59, offsetMs: -1000, label: 'm1@' });
    expect(String(sent.params.otherDir)).toContain('m2');
    expect(await callError('aulve_compare', { other: 'm1' })).toMatch(/^E_BAD_COMPARE/);
    expect(await callError('aulve_compare', { other: 'm2', offset_ms: 5, other_start: '00s00f' })).toMatch(/^E_BAD_COMPARE/);
    timelines.m2 = saved;
  });

  it('tracks a region annotation: its box and frames go to the engine, measured and fitted come back apart', async () => {
    const region = await addAnnotation(project!, { media: 'm1', kind: 'region', at: '00s15f', geometry: { x: 0.1, y: 0.2, w: 0.3, h: 0.25 } }, opts);
    const point = await addAnnotation(project!, { media: 'm1', kind: 'point', at: '1s', geometry: { x: 0.5, y: 0.5 } }, opts);
    const file = join(base, 'track-x.json');
    const rows = [15, 16].map((frame) => ({ frame, at: `00s${frame}f`, ms: frame * 33.3, x: 32, y: 36, w: 96, h: 45, cx: 80, cy: 58.5, score: 0.99, inside: 1, state: 'ok' }));
    await writeFile(join(base, 'x.path.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await writeFile(join(base, 'x.curves.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await writeFile(
      file,
      JSON.stringify({
        range: { start: 15, end: 89, at: '00s15f..02s29f' },
        picture: { width: 320, height: 180 },
        measured: { frames: rows, lost: { frame: 17, at: '00s17f' }, about: 'measured' },
        fitted: {
          properties: {
            x: [
              {
                at: '00s15f..00s16f',
                status: 'fitted',
                from: 80,
                to: 200,
                suggested: 'ease-out',
                quality: 'good',
                candidates: [
                  { type: 'ease-out', css: 'ease-out', startMs: 500, durationMs: 1500, rms: 0.3, max: 0.6 },
                  { type: 'spring', spring: { stiffness: 6, damping: 4, mass: 1 }, startMs: 480, rms: 1.2, max: 3 },
                ],
              },
            ],
            y: [],
            width: [],
            height: [],
          },
          about: 'fitted models',
        },
        images: [
          { name: 'path', file: 'x.path.jpg', width: 640, height: 388, tokens: 331 },
          { name: 'curves', file: 'x.curves.jpg', width: 1200, height: 360, tokens: 576 },
        ],
      }),
    );
    engine.beforeStartAnswer = (task: { taskId: string }) =>
      setTimeout(
        () =>
          engine.emit(task.taskId, {
            state: 'done',
            finishedAt: Date.now(),
            progress: { fraction: 1, message: null },
            result: { summary: { tracked: 2 }, file, files: { path: join(base, 'x.path.jpg'), curves: join(base, 'x.curves.jpg') } },
          }),
        20,
      );
    const r = (await client.callTool({ name: 'aulve_track', arguments: { annotation: region.id, wait_seconds: 5 } })) as { content: Array<{ type: string; text?: string }> };
    expect(r.content.map((c) => c.type)).toEqual(['text', 'image', 'image']);
    const answer = JSON.parse(r.content[0]!.text!) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(answer).toMatchObject({ kind: 'track', state: 'done', range: 'm1@00s15f..02s29f' });
    expect(answer.measured).toMatchObject({ tracked: 2, lost: 'm1@00s17f', first: { at: 'm1@00s15f', box_px: [32, 36, 96, 45] } });
    expect(answer.moves).toEqual([
      expect.objectContaining({ property: 'x', at: 'm1@00s15f..00s16f', status: 'fitted', suggested: 'ease-out', from: 80, to: 200 }),
    ]);
    expect(answer.moves[0].candidates[0]).toEqual({ type: 'ease-out', css: 'ease-out', start_ms: 500, duration_ms: 1500, rms_px: 0.3, max_px: 0.6 });
    expect(answer.about).toEqual({ measured: 'measured', fitted: 'fitted models' });
    expect(answer.next).toContain('lost at m1@00s17f');
    // The region's box, from its frame to the end of the media (a single-frame annotation).
    const sent = engine.calls.filter((c) => c.method === 'task.start').at(-1)!.params as { kind: string; params: Record<string, unknown> };
    expect(sent.kind).toBe('track');
    expect(sent.params).toMatchObject({ box: [0.1, 0.2, 0.3, 0.25], start: 15, end: 89, fit: true, label: 'm1@' });
    // A box and a range instead.
    await client.callTool({ name: 'aulve_track', arguments: { media: 'm1', box: { x: 0.2, y: 0.2, w: 0.1, h: 0.1 }, range: '01s..02s', fit: false, wait_seconds: 0 } });
    const sent2 = engine.calls.filter((c) => c.method === 'task.start').at(-1)!.params as { params: Record<string, unknown> };
    expect(sent2.params).toMatchObject({ box: [0.2, 0.2, 0.1, 0.1], start: 30, end: 60, fit: false });
    expect(await callError('aulve_track', { annotation: point.id })).toMatch(/^E_BAD_TRACK/);
    expect(await callError('aulve_track', { media: 'm1' })).toMatch(/^E_BAD_TRACK/);
    expect(await callError('aulve_track', { annotation: 'a-9999' })).toMatch(/^E_UNKNOWN_ANNOTATION/);
  });

  it('lists analysis results, serves their files as resources byte for byte, and tells a brief whether its results are the ones sent', async () => {
    const p = project!;
    p.manifest.media[0]!.fingerprint = 'fp1';
    const dir = join(p.dir, 'analysis', 'm1', 'fp1');
    await mkdir(dir, { recursive: true });
    const scan = { schema: 'aulve.scan/1', fingerprint: 'fp1', kindVersion: 1, params: {}, summary: { frames: 90, shots: 2, cuts: 1 }, cuts: [{ frame: 45, at: '01s15f' }], markers: { cut1: 45 } };
    await writeFile(join(dir, 'scan.v1.json'), JSON.stringify(scan, null, 1));
    await writeFile(join(dir, 'probe.json'), '{}');

    const listed = await call<{ results: Array<Record<string, unknown>> }>('aulve_list_analysis', { media: 'm1' });
    expect(listed.results).toEqual([{ media: 'm1', kind: 'scan', line: '2 shots, 1 cut', file: 'analysis/m1/fp1/scan.v1.json', uri: 'aulve://analysis/m1/fp1/scan.v1.json', images: [], version: 1 }]);
    expect((await call<{ results: unknown[] }>('aulve_list_analysis')).results).toHaveLength(1);
    expect(await callError('aulve_list_analysis', { media: 'm9' })).toMatch(/^E_UNKNOWN_MEDIA/);

    // The resource is the file, byte for byte.
    const { resources } = await client.listResources();
    expect(resources).toEqual([expect.objectContaining({ uri: 'aulve://analysis/m1/fp1/scan.v1.json', description: '2 shots, 1 cut', mimeType: 'application/json' })]);
    const read = await client.readResource({ uri: 'aulve://analysis/m1/fp1/scan.v1.json' });
    expect(read.contents).toEqual([{ uri: 'aulve://analysis/m1/fp1/scan.v1.json', mimeType: 'application/json', text: await readFile(join(dir, 'scan.v1.json'), 'utf8') }]);
    await expect(client.readResource({ uri: 'aulve://analysis/m1/fp1/nope.v1.json' })).rejects.toThrow(/E_ANALYSIS_NOT_FOUND|No analysis file/);
    await expect(client.readResource({ uri: 'aulve://analysis/m1/fp1/..%2F..%2F..%2Faulve.json' })).rejects.toThrow();

    // A brief refers to the result it was sent with; a newer one is pointed out, not swapped in.
    await createBrief(p, { title: 't', goal: 'replicate', sources: [{ media: 'm1', range: '01s00f..02s00f' }], analysis: ['analysis/m1/fp1/scan.v1.json'] }, opts);
    await markBriefSent(p, 'b-0001', opts);
    await writeFile(join(dir, 'scan.v2.json'), JSON.stringify({ ...scan, kindVersion: 2 }));
    const got = await call<{ brief: { analysis: Array<Record<string, unknown>> }; guidance: string }>('aulve_get_brief', { id: 'b-0001' });
    expect(got.brief.analysis).toEqual([
      expect.objectContaining({ kind: 'scan', file: 'analysis/m1/fp1/scan.v1.json', status: 'ok', newer: 'analysis/m1/fp1/scan.v2.json', summary: 'in m1@01s00f..02s00f: 1 cut, 0 transitions, 0 flashes (@cut1 01s15f); whole media: 2 shots, 1 cut' }),
    ]);
    expect(got.guidance).toContain('analysis attaches 1 analysis result(s)');
  });

  it('says when no project is open', async () => {
    project = null;
    expect(await callError('aulve_project_info')).toMatch(/^E_NO_PROJECT/);
    expect(await call('aulve_get_selection')).toMatchObject({ project: null, media: null });
  });
});
