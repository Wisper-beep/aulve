/**
 * End-to-end: the brief <-> interpretation loop (docs/01-DESIGN.md section 6.4,
 * M1 minimal loop). An MCP client plays the agent against the running app; the
 * test plays the person in the window. Needs `npm run build` and uv.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Interpretation } from '@aulve/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { McpState } from '../src/shared/api.js';
import { type Session, canRunE2e, captureFailure, helpers, outDir, startSession, waitFor } from './harness.js';

let session: Session;
let page: Page;
let h: ReturnType<typeof helpers>;
let client: Client;

const clipboard = () => session.app.evaluate(({ clipboard: c }) => c.readText());

async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as { isError?: boolean; content: Array<{ text: string }> };
  if (r.isError) throw new Error(r.content[0]?.text);
  return JSON.parse(r.content[0]!.text) as T;
}

const interpFile = async (id: string): Promise<Interpretation> => JSON.parse(await readFile(join(session.projectDir, 'interpretations', `${id}.interp.json`), 'utf8')) as Interpretation;
const card = () => page.getByTestId('interp-card');
const briefStatus = () => page.getByTestId('brief-view').getByTestId('brief-status').getAttribute('data-status');
const marks = () => page.getByTestId('timeline').getAttribute('data-interp-marks');

describe.skipIf(!canRunE2e)('interpretation e2e (needs uv and a build)', () => {
  beforeAll(async () => {
    session = await startSession('理解回显 项目', ['cfr30.webm']);
    page = session.page;
    h = helpers(page);
    await h.selectMedia('m1');
    const state = await waitFor('MCP listening', () => session.api((a) => a.mcp.state()), (s: McpState) => s.phase === 'listening');
    const copied = await session.api((a) => a.mcp.copySetup('json'));
    if (!copied.ok) throw new Error(JSON.stringify(copied));
    const auth = (JSON.parse(await clipboard()) as { mcpServers: { aulve: { headers: { Authorization: string } } } }).mcpServers.aulve.headers.Authorization;
    client = new Client({ name: 'aulve-e2e-agent', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(state.url!), { requestInit: { headers: { Authorization: auth } } }));
  });

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await session?.close();
  });

  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail') await captureFailure(page, task.name);
  });

  it('runs the loop: interpretation, answers and requested changes, a new revision, confirmation', async () => {
    const created = await session.api((a) => a.briefs.create({ title: '复刻推镜头', goal: 'replicate', sources: [{ media: 'm1', range: '0s..2s' }], intent: '推近要慢' }));
    if (!created.ok) throw new Error(JSON.stringify(created));
    const sent = await session.api((a) => a.briefs.send('b-0001'));
    expect(sent.ok).toBe(true);
    expect(await clipboard()).toContain('aulve_write_interpretation');
    await page.getByTestId('nav-briefs').click();
    await page.getByTestId('brief-item-b-0001').click();
    await waitFor('waiting for the agent', () => card().getAttribute('data-state'), (v) => v === 'waiting');

    // The agent writes back what it understood.
    const written = await call<{ interpretation: Interpretation; brief_status: string }>('aulve_write_interpretation', {
      brief: 'b-0001',
      summary: '在 01s00f–01s20f 之间推近到 1.2×，缓出，02s00f 落定。',
      elements: [
        { kind: 'camera_path', at: '01s00f..01s20f', from: { scale: 1 }, to: { scale: 1.2 }, easing: 'cubic-bezier(0.22,1,0.36,1)' },
        { kind: 'marker', at: '02s00f', label: '落定' },
        { kind: 'color', color: '#ff8800', label: '强调色沿用原片' },
      ],
      assumptions: ['沿用模板字体'],
      questions: ['标题要逐字出现吗？', '保留原片配色吗？'],
      plan: ['修改 camera 参数', '渲染 0–3 s 预览'],
    });
    expect(written.brief_status).toBe('interpreted');
    await waitFor('revision 1 shown', () => card().getAttribute('data-revision'), (v) => v === '1');
    expect(await card().getAttribute('data-state')).toBe('review');
    expect(await page.getByTestId('interp-summary').innerText()).toContain('推近到 1.2×');
    expect(await page.getByTestId('interp-elements').innerText()).toContain('m1@01s00f..01s20f');
    await waitFor('brief status', briefStatus, (v) => v === 'interpreted');
    await waitFor('timeline lane', marks, (v) => v === '0:30-50,1:60-60');

    // Clicking an element goes to its frame; clicking the lane highlights the element.
    await page.getByTestId('interp-jump-1').click();
    await h.expectFrame(60);
    expect(await page.getByTestId('interp-element-1').getAttribute('data-focused')).toBe('true');
    const box = (await page.getByTestId('timeline').boundingBox())!;
    const scale = Number(await page.getByTestId('timeline').getAttribute('data-scale'));
    const scroll = Number(await page.getByTestId('timeline').getAttribute('data-scroll'));
    await page.mouse.click(box.x + (40.5 / 30 - scroll) * scale, box.y + 24 + 14 + 7); // inside the camera_path span, interpretation lane
    await h.expectFrame(30);
    expect(await page.getByTestId('interp-element-0').getAttribute('data-focused')).toBe('true');
    await page.mouse.move(1, 1);
    await page.getByTestId('brief-view').screenshot({ path: join(outDir, 'interpretation-review.png') });
    await page.screenshot({ path: join(outDir, 'interpretation-window.png') });

    expect(await call('aulve_get_interpretation_feedback', { brief: 'b-0001' })).toMatchObject({ status: 'waiting', revision: 1 });

    // The person answers one question and asks for changes.
    await page.getByTestId('interp-answer-1').fill('保留原片配色');
    expect(await page.getByTestId('interp-revise').isDisabled()).toBe(false);
    await page.getByTestId('interp-note').fill('推近再慢一点，到 02s00f 才到位');
    await page.getByTestId('interp-revise').click();
    await waitFor('feedback shown', () => card().getAttribute('data-state'), (v) => v === 'revise');
    await waitFor('handed back', briefStatus, (v) => v === 'sent');

    const fb = await call<Record<string, unknown>>('aulve_get_interpretation_feedback', { brief: 'b-0001', wait_seconds: 10 });
    expect(fb).toMatchObject({
      status: 'answered',
      decision: 'revise',
      note: '推近再慢一点，到 02s00f 才到位',
      answers: [{ question: 1, question_text: '保留原片配色吗？', answer: '保留原片配色' }],
      unanswered_questions: ['标题要逐字出现吗？'],
      brief_status: 'sent',
    });
    expect((await interpFile('b-0001')).feedback).toMatchObject({ revision: 1, decision: 'revise' });

    // The agent writes revision 2; the form starts empty and the history keeps revision 1.
    await call('aulve_write_interpretation', {
      brief: 'b-0001',
      summary: '在 01s00f–02s00f 之间推近到 1.2×，保留原片配色。',
      elements: [{ kind: 'camera_path', at: '01s00f..02s00f', from: { scale: 1 }, to: { scale: 1.2 } }],
      questions: ['标题要逐字出现吗？'],
    });
    await waitFor('revision 2 shown', () => card().getAttribute('data-revision'), (v) => v === '2');
    expect(await card().getAttribute('data-state')).toBe('review');
    expect(await page.getByTestId('interp-note').inputValue()).toBe('');
    await waitFor('lane follows', marks, (v) => v === '0:30-60');
    await page.getByTestId('interp-history-toggle').click();
    expect(await page.getByTestId('interp-history').innerText()).toContain('推近再慢一点');

    // The agent waits; the person confirms; the waiting call returns.
    const waiting = call<Record<string, unknown>>('aulve_get_interpretation_feedback', { brief: 'b-0001', wait_seconds: 30 });
    await page.getByTestId('interp-answer-0').fill('要，逐字出现');
    await page.getByTestId('interp-confirm').click();
    expect(await waiting).toMatchObject({ status: 'answered', decision: 'confirmed', revision: 2, brief_status: 'confirmed', answers: [{ question: 0, answer: '要，逐字出现' }] });
    await waitFor('confirmed', briefStatus, (v) => v === 'confirmed');
    expect(await card().getAttribute('data-state')).toBe('confirmed');

    // An agent rewriting the brief file cannot take the confirmation back: the status is put
    // back in the file, its other edits stay.
    const briefFile = join(session.projectDir, 'briefs', 'b-0001.brief.json');
    const brief = JSON.parse(await readFile(briefFile, 'utf8')) as Record<string, unknown>;
    await writeFile(briefFile, JSON.stringify({ ...brief, status: 'sent', intent: '代理改过的意图' }, null, 2));
    const restored = await waitFor(
      'status put back in the file',
      async () => JSON.parse(await readFile(briefFile, 'utf8')) as Record<string, unknown>,
      (b) => b.status === 'confirmed' && b.intent === '代理改过的意图',
    );
    expect(restored.sent_at).toBe(brief.sent_at);
    expect(await briefStatus()).toBe('confirmed');
    expect(await call('aulve_get_brief', { id: 'b-0001' })).toMatchObject({ brief: { status: 'confirmed' } });

    // The agent finishes and says so; the person marks the brief done and the response form goes away.
    await page.getByTestId('brief-done').click();
    await waitFor('done', briefStatus, (v) => v === 'done');
    await waitFor('no form', () => page.getByTestId('interp-confirm').count(), (n) => n === 0);
  });

  it('takes interpretation files an agent writes directly like MCP writes', async () => {
    const created = await session.api((a) => a.briefs.create({ title: '手写理解', goal: 'analyze', sources: [{ media: 'm1', range: '0s..1s' }] }));
    if (!created.ok) throw new Error(JSON.stringify(created));
    await session.api((a) => a.briefs.send('b-0002'));
    await page.getByTestId('brief-item-b-0002').click();
    await waitFor('view open', () => page.getByTestId('brief-view').getAttribute('data-id'), (v) => v === 'b-0002');
    await waitFor('waiting', () => card().getAttribute('data-state'), (v) => v === 'waiting');

    const dir = join(session.projectDir, 'interpretations');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'b-0002.interp.json');
    const write = (doc: unknown) => writeFile(file, typeof doc === 'string' ? doc : `${JSON.stringify(doc, null, 2)}\n`);

    // A first revision: shown, timed elements on the timeline, the brief moves like an MCP write.
    await write({ schema: 'aulve.interp/1', brief: 'b-0002', summary: '只分析，不修改。', questions: ['要导出联系表吗？'], elements: [{ kind: 'marker', at: '0.5s', label: '镜头切换' }] });
    await waitFor('hand-written shown', () => page.getByTestId('interp-summary').innerText().catch(() => ''), (t) => t.includes('只分析'));
    await waitFor('status follows', briefStatus, (v) => v === 'interpreted');
    await waitFor('timeline lane', marks, (v) => v === '0:15-15');
    expect(await interpFile('b-0002')).toMatchObject({ revision: 1, via: 'file', elements: [{ media: 'm1', at: '00s15f', frames: [15, 15] }] });

    // The agent rewrites the file (keeping the fields it read): the next revision.
    await write({ ...(await interpFile('b-0002')), summary: '只分析，顺便统计镜头数。' });
    await waitFor('revision 2', () => card().getAttribute('data-revision'), (v) => v === '2');
    expect(await page.getByTestId('interp-summary').innerText()).toContain('统计镜头数');

    // A file cannot confirm itself.
    await write({ ...(await interpFile('b-0002')), feedback: { revision: 2, decision: 'confirmed', at: new Date().toISOString() } });
    await waitFor('forged feedback removed', async () => (await interpFile('b-0002')).feedback === undefined, (v) => v);
    expect(await briefStatus()).toBe('interpreted');
    expect(await card().getAttribute('data-state')).toBe('review');

    // A write Aulve cannot take: the reason is shown and next to the file; responses wait.
    await write({ schema: 'aulve.interp/1', brief: 'b-0002', summary: '写错了', elements: [{ kind: 'marker', at: '9s' }] });
    await page.getByTestId('interp-rejected').waitFor();
    expect(await page.getByTestId('interp-rejected').innerText()).toContain('elements[0]');
    expect(await page.getByTestId('interp-confirm').count()).toBe(0);
    expect(await card().getAttribute('data-revision')).toBe('2');
    expect(JSON.parse(await readFile(join(dir, 'b-0002.interp.error.json'), 'utf8'))).toMatchObject({ error: { code: 'E_BAD_INTERPRETATION' } });

    // Fixed: revision 3, the person can respond again.
    await write({ schema: 'aulve.interp/1', brief: 'b-0002', summary: '只分析，统计镜头数并导出联系表。', questions: ['联系表每行几帧？'] });
    await waitFor('revision 3', () => card().getAttribute('data-revision'), (v) => v === '3');
    expect(await page.getByTestId('interp-rejected').count()).toBe(0);
    await page.getByTestId('interp-confirm').click();
    await waitFor('confirmed', briefStatus, (v) => v === 'confirmed');
    expect((await interpFile('b-0002')).feedback).toMatchObject({ revision: 3, decision: 'confirmed' });
  });
});
