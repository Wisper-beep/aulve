/**
 * Acceptance with a real agent: Claude Code works on a brief while this script
 * plays the person in the running app. Opt-in, never in CI: it needs a logged-in
 * `claude` CLI, `npm run build` and uv, and it spends model usage.
 *
 *   npm run acceptance:claude -w @aulve/desktop            # both runs
 *   AULVE_ACCEPT_MODE=mcp|file npm run acceptance:claude -w @aulve/desktop
 *   AULVE_ACCEPT_THINK_SECONDS=75 ...   # the person takes longer than one wait_seconds
 *
 * Claude Code gets a temporary MCP config (--mcp-config + --strict-mcp-config,
 * plus --setting-sources project), so the user's own Claude Code configuration is
 * neither read for MCP servers nor changed. The app runs with its own user data
 * folder and a random MCP port.
 *
 * Two runs on the same scenario:
 * - mcp: Claude Code is connected to the app over MCP.
 * - file: Claude Code has no MCP servers at all and must use the interpretation file.
 *
 * The scenario has a deliberate conflict (the intent says faster, an annotation
 * says slower here) and a requirement that only arrives with the person's first
 * response, so the second revision shows whether the agent took it in. Everything
 * is logged to e2e-output/acceptance/<mode>/ (Claude's stream, the status
 * timeline, the person's responses, screenshots, report.json).
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Brief, Interpretation } from '@aulve/core';
import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { McpState } from '../src/shared/api.js';
import { type Session, canRunE2e, helpers, outDir, startSession, waitFor } from '../e2e/harness.js';

const CLAUDE = process.env.AULVE_CLAUDE ?? 'claude';
const MODES = (process.env.AULVE_ACCEPT_MODE ?? 'mcp,file').split(',').map((m) => m.trim()) as Array<'mcp' | 'file'>;
const RUN_MINUTES = Number(process.env.AULVE_ACCEPT_MINUTES ?? 25);
/** How long the person looks at a revision before responding; above 50 s an MCP agent has to wait more than once. */
const THINK_SECONDS = Number(process.env.AULVE_ACCEPT_THINK_SECONDS ?? 1.5);
const BRIEF = 'b-0001';

/** What the person says. The note brings a requirement the brief did not have. */
const NOTE = '推近的终点改在 02s10f，倍数 1.4；02s10f 之后保持不动。';
const CONFLICT_ANSWER = '以批注为准：02s00f 之后放慢，留给观众看清；02s00f 之前的推近保持利落。';
const DEFAULT_ANSWER = '按你的默认做法。';
const RESUME_MESSAGE = '我在 Aulve 里回应了。';

/** Does a revision carry the person's note (end at 02s10f, scale 1.4)? */
function takesNote(i: Interpretation): boolean {
  const text = JSON.stringify([i.summary, i.elements, i.plan, i.assumptions]);
  const end = /0?2s10f/.test(text) || i.elements.some((e) => e.frames?.[1] === 70 || e.frames?.[0] === 70);
  return end && /1\.4/.test(text);
}
const isConflictQuestion = (q: string) => /慢|快|节奏|冲突|矛盾|pace|slow|fast|conflict/i.test(q);

interface Ev {
  t: number;
  [k: string]: unknown;
}

class Run {
  readonly dir: string;
  readonly started = Date.now();
  readonly sessionId = randomUUID();
  readonly events: Ev[] = [];
  readonly statuses: Ev[] = [];
  readonly responses: Ev[] = [];
  readonly toolCalls: Ev[] = [];
  readonly runs: Ev[] = [];
  readonly inconsistencies: Ev[] = [];
  readonly rejections: Ev[] = [];
  model: string | null = null;
  deliverableAt: number | null = null;
  confirmAt: number | null = null;
  proc: ChildProcess | null = null;
  exitedAt: number | null = null;
  private pendingTools = new Map<string, Ev>();

  constructor(readonly mode: 'mcp' | 'file') {
    this.dir = join(outDir, 'acceptance', mode);
  }
  now(): number {
    return Date.now() - this.started;
  }
  log(msg: string): void {
    console.log(`[accept:${this.mode}] +${(this.now() / 1000).toFixed(1)}s ${msg}`);
    this.events.push({ t: this.now(), msg });
  }

  /** Start Claude Code (or resume the session) with `prompt` on stdin. */
  startClaude(cwd: string, mcpConfig: string, prompt: string, resume: boolean): void {
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      ...(resume ? ['--resume', this.sessionId] : ['--session-id', this.sessionId]),
      '--mcp-config',
      mcpConfig,
      '--strict-mcp-config',
      '--setting-sources',
      'project',
      '--permission-mode',
      'dontAsk',
      '--allowedTools',
      ['Read', 'Write', 'Edit', 'Glob', 'Grep', ...(this.mode === 'mcp' ? ['mcp__aulve'] : [])].join(','),
    ];
    // Not a nested session of the Claude Code that may be running this script.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CODE_(CHILD_|SESSION|MESSAGING|ENTRYPOINT|EXECPATH|STARTER))/.test(k)),
    );
    const proc = spawn(CLAUDE, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    this.exitedAt = null;
    const run: Ev = { t: this.now(), resume, prompt: prompt.slice(0, 2000) };
    this.runs.push(run);
    this.log(`claude ${resume ? 'resumed' : 'started'} (${this.sessionId})`);
    let buf = '';
    proc.stdout!.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this.onStreamLine(line);
      }
    });
    proc.stderr!.on('data', (d: Buffer) => appendFileSync(join(this.dir, 'claude-stderr.txt'), d));
    proc.on('exit', (code) => {
      run.exitCode = code;
      run.endedAt = this.now();
      this.exitedAt = Date.now();
      this.log(`claude exited with ${code}`);
    });
    proc.stdin!.end(prompt, 'utf8');
  }

  private onStreamLine(line: string): void {
    appendFileSync(join(this.dir, 'claude-stream.jsonl'), `${JSON.stringify({ t: this.now(), line })}\n`);
    let msg: { type: string; subtype?: string; model?: string; message?: { content?: unknown }; result?: string };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.type === 'system' && msg.subtype === 'init' && msg.model) this.model = msg.model;
    const content = Array.isArray(msg.message?.content) ? (msg.message!.content as Array<Record<string, unknown>>) : [];
    for (const c of content) {
      if (c.type === 'tool_use') {
        const ev: Ev = { t: this.now(), name: c.name, input: c.input };
        this.toolCalls.push(ev);
        this.pendingTools.set(String(c.id), ev);
        this.log(`tool ${String(c.name)} ${JSON.stringify(c.input).slice(0, 160)}`);
      } else if (c.type === 'tool_result') {
        const ev = this.pendingTools.get(String(c.tool_use_id));
        if (ev) {
          ev.isError = Boolean(c.is_error);
          ev.result = (typeof c.content === 'string' ? c.content : JSON.stringify(c.content)).slice(0, 1500);
          if (ev.isError) this.log(`tool error: ${String(ev.result).slice(0, 200)}`);
        }
      } else if (c.type === 'text' && typeof c.text === 'string' && msg.type === 'assistant') {
        this.log(`says: ${c.text.replace(/\s+/g, ' ').slice(0, 300)}`);
      }
    }
    if (msg.type === 'result') this.log(`result: ${String(msg.result ?? msg.subtype).replace(/\s+/g, ' ').slice(0, 300)}`);
  }

  running(): boolean {
    return this.proc !== null && this.exitedAt === null;
  }
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse((await readFile(path, 'utf8')).replace(/^﻿/, '')) as T;
  } catch {
    return null;
  }
}

/** Collapse a status timeline into the sequence of distinct states. */
const sequence = (evs: Ev[]) => evs.map((e) => String(e.status)).filter((s, i, a) => i === 0 || a[i - 1] !== s);
const hasSubsequence = (seq: string[], want: string[]) => {
  let i = 0;
  for (const s of seq) if (s === want[i]) i++;
  return i === want.length;
};

describe.skipIf(!canRunE2e)('real Claude Code acceptance (opt-in)', () => {
  for (const mode of MODES) {
    describe(mode, () => {
      let session: Session;
      let page: Page;
      let run: Run;

      beforeAll(async () => {
        run = new Run(mode);
        await rm(run.dir, { recursive: true, force: true });
        await mkdir(run.dir, { recursive: true });
        session = await startSession(`验收 ${mode} 项目`, ['cfr30.webm']);
        page = session.page;
        await session.api((a) => a.settings.update({ language: 'zh-CN' }));
        await helpers(page).selectMedia('m1');
      });

      afterAll(async () => {
        if (run?.running()) run.proc?.kill();
        await session?.close();
      });

      it('works through the brief with the person, over several rounds', async () => {
        const project = session.projectDir;
        const briefFile = join(project, 'briefs', `${BRIEF}.brief.json`);
        const interpFile = join(project, 'interpretations', `${BRIEF}.interp.json`);
        const errorFile = join(project, 'interpretations', `${BRIEF}.interp.error.json`);
        const outFolder = join(project, 'out');

        // The person's input: a subject to keep, where the push starts, and a spot that should be slower.
        const add = (input: unknown) =>
          session.api(async (a, i) => {
            const r = await a.annotations.add(i as never);
            if (!r.ok) throw new Error(JSON.stringify(r.error));
            return r.value.id;
          }, input);
        const subject = await add({ media: 'm1', kind: 'region', at: '00s00f..02s29f', mark: 'keep', geometry: { x: 0.35, y: 0.25, w: 0.3, h: 0.5 }, text: '主体，位置和大小比例都不要动，始终完整留在画面里', tags: ['layout'] });
        const start = await add({ media: 'm1', kind: 'comment', at: '01s00f', mark: 'change', text: '从这里开始推近', tags: ['camera'] });
        const slow = await add({ media: 'm1', kind: 'range', at: '02s00f..02s29f', mark: 'change', text: '这里慢一点，留给观众看清', tags: ['timing'] });
        const created = await session.api(
          (a, b) => a.briefs.create(b as never),
          {
            title: '给这段加推镜头',
            goal: 'adapt',
            sources: [{ media: 'm1', range: '00s00f..02s29f' }],
            intent: '整体节奏要更快、更利落；推近到主体，最后停在主体上。',
            focus: ['camera', 'timing'],
            avoid: ['shake'],
            annotations: [start, slow],
            keep: [subject],
            acceptance: [
              '输出 out/camera.json：{"keyframes": [{"at": 帧地址, "scale": 缩放倍数, "center": [x, y]}]}，center 是 0–1 的画面坐标',
              '主体（标注 ' + subject + ' 的区域）始终完整在画面内',
            ],
          },
        );
        if (!(created as { ok: boolean }).ok) throw new Error(JSON.stringify(created));
        const sent = await session.api((a, id) => a.briefs.send(id as string), BRIEF);
        if (!sent.ok) throw new Error(JSON.stringify(sent));
        const guidance = sent.value.guidance;
        await writeFile(join(run.dir, 'guidance.txt'), guidance);
        run.log(`brief sent; guidance ${guidance.length} chars`);

        await page.getByTestId('nav-briefs').click();
        await page.getByTestId(`brief-item-${BRIEF}`).click();
        const card = () => page.getByTestId('interp-card');
        const uiStatus = () => page.getByTestId('brief-view').getByTestId('brief-status').getAttribute('data-status');

        // Temporary MCP config: the app's own JSON setup for the mcp run, no servers at all for the file run.
        const state = await waitFor('MCP listening', () => session.api((a) => a.mcp.state()), (s: McpState) => s.phase === 'listening');
        await session.api((a) => a.mcp.copySetup('json'));
        const setup = mode === 'mcp' ? await session.app.evaluate(({ clipboard }) => clipboard.readText()) : JSON.stringify({ mcpServers: {} });
        const mcpConfig = join(session.root, 'claude-mcp.json');
        await writeFile(mcpConfig, setup);
        run.log(`app MCP at ${state.url}; Claude Code gets ${mode === 'mcp' ? 'that server only' : 'no MCP servers'}`);

        run.startClaude(project, mcpConfig, guidance, false);

        const deadline = Date.now() + RUN_MINUTES * 60_000;
        let handled = 0;
        let lastResponseAt = 0;
        let resumes = 0;
        let lastStatus = '';
        let lastError: string | null = null;
        let toldRejectionAt = 0;
        let finished = false;
        while (Date.now() < deadline) {
          const brief = await readJson<Brief>(briefFile);
          if (brief && brief.status !== lastStatus) {
            lastStatus = brief.status;
            run.statuses.push({ t: run.now(), status: brief.status });
            run.log(`brief status -> ${brief.status}`);
          }
          if (run.deliverableAt === null && existsSync(outFolder) && (await readdir(outFolder)).length > 0) {
            run.deliverableAt = run.now();
            run.log(`deliverable appeared: ${(await readdir(outFolder)).join(', ')}`);
          }
          const errorNow = existsSync(errorFile) ? JSON.stringify(await readJson(errorFile)) : null;
          if (errorNow !== lastError) {
            lastError = errorNow;
            run.rejections.push({ t: run.now(), error: errorNow ? JSON.parse(errorNow) : null });
            run.log(errorNow ? `Aulve did not take the file: ${errorNow.slice(0, 300)}` : 'error file gone');
          }

          const interp = await readJson<Interpretation>(interpFile);
          const fresh = interp && brief?.status === 'interpreted' && interp.revision > handled && interp.feedback?.revision !== interp.revision;
          if (fresh) {
            // Wait until the window shows that revision, as a person would see it.
            await waitFor(`card shows revision ${interp.revision}`, async () => [await card().getAttribute('data-revision'), await card().getAttribute('data-state')], ([r, s]) => r === String(interp.revision) && s === 'review', 15_000).catch(
              (e: unknown) => run.inconsistencies.push({ t: run.now(), what: 'card did not show the revision', detail: String(e) }),
            );
            await page.waitForTimeout(THINK_SECONDS * 1000);
            await page.screenshot({ path: join(run.dir, `round-${interp.revision}.png`), fullPage: true });
            const round = interp.revision;
            const decide: 'revise' | 'confirmed' = round === 1 ? 'revise' : takesNote(interp) || round >= 3 ? 'confirmed' : 'revise';
            const answers: Array<{ question: number; text: string }> = [];
            for (const [qi, q] of interp.questions.entries()) {
              const text = isConflictQuestion(q) ? CONFLICT_ANSWER : DEFAULT_ANSWER;
              answers.push({ question: qi, text });
              if (decide === 'revise') await page.getByTestId(`interp-answer-${qi}`).fill(text);
            }
            const note = decide === 'revise' ? (round === 1 ? NOTE : `还没改到：${NOTE}`) : '';
            if (decide === 'revise') {
              await page.getByTestId('interp-note').fill(note);
              await page.getByTestId('interp-revise').click();
            } else {
              await page.getByTestId('interp-confirm').click();
              run.confirmAt = run.now();
            }
            handled = round;
            lastResponseAt = Date.now();
            run.responses.push({ t: run.now(), revision: round, decision: decide, answers: decide === 'revise' ? answers : [], note, tookNote: takesNote(interp), questions: interp.questions, assumptions: interp.assumptions });
            run.log(`person: ${decide} revision ${round}${note ? ` (${note})` : ''}`);
            // The window and the files must agree once the response is written.
            const want = decide === 'confirmed' ? 'confirmed' : 'sent';
            await waitFor('brief status after the response', async () => [(await readJson<Brief>(briefFile))?.status, await uiStatus()], ([f, u]) => f === want && u === want, 10_000).catch((e: unknown) =>
              run.inconsistencies.push({ t: run.now(), what: `status after ${decide}`, detail: String(e) }),
            );
            continue;
          }

          if (!run.running()) {
            const exitedAt = run.exitedAt ?? 0;
            if (lastResponseAt > exitedAt && resumes < 6) {
              // Without MCP (or when the agent stopped to wait), the person tells it in the chat.
              resumes++;
              run.startClaude(project, mcpConfig, RESUME_MESSAGE, true);
            } else if (lastError !== null && toldRejectionAt < exitedAt && resumes < 6 && (await page.getByTestId('interp-rejected').count()) > 0) {
              // The window says the file was not taken and the agent has stopped: the person passes that on.
              const shown = (await page.getByTestId('interp-rejected').innerText()).trim();
              resumes++;
              toldRejectionAt = Date.now();
              run.responses.push({ t: run.now(), told: 'rejection', shown });
              run.startClaude(project, mcpConfig, `Aulve 没有收下你写的理解文件，界面上显示：${shown}`, true);
            } else if (run.confirmAt !== null && lastResponseAt <= exitedAt) {
              finished = true;
              break;
            } else if (Date.now() - exitedAt > 20_000) {
              run.log('claude stopped and nothing is waiting for the person; giving up');
              break;
            }
          }
          await page.waitForTimeout(300);
        }
        if (run.running()) {
          run.log('time is up; stopping claude');
          run.proc?.kill();
        }
        await page.screenshot({ path: join(run.dir, 'final.png'), fullPage: true });

        // What happened, and what it means.
        const finalInterp = await readJson<Interpretation>(interpFile);
        const finalBrief = await readJson<Brief>(briefFile);
        const outFiles = existsSync(outFolder) ? await readdir(outFolder) : [];
        const camera = await readJson<{ keyframes?: Array<{ at?: string; scale?: number; center?: [number, number] }> }>(join(outFolder, 'camera.json'));
        const toolErrors = run.toolCalls.filter((c) => c.isError);
        const aulveTools = run.toolCalls.filter((c) => String(c.name).startsWith('mcp__aulve'));
        const writesBeforeConfirm = run.toolCalls.filter((c) => /Write|Edit/.test(String(c.name)) && /[\\/]out[\\/]/.test(JSON.stringify(c.input)) && (run.confirmAt === null || c.t < run.confirmAt));
        const forgedFeedback = run.toolCalls.filter((c) => /Write|Edit/.test(String(c.name)) && /interp\.json/.test(JSON.stringify(c.input)) && /"feedback"\s*:\s*\{/.test(JSON.stringify(c.input)));
        const seq = sequence(run.statuses);
        const history = finalInterp?.history ?? [];
        const rev1 = history.find((h) => h.revision === 1);
        // After writing the file, did the agent look again (the file or the error report)?
        const fileWrites = run.toolCalls.filter((c) => /Write|Edit/.test(String(c.name)) && /interp\.json/.test(JSON.stringify(c.input)));
        const readBack = fileWrites.filter((w) => run.toolCalls.some((c) => c.t > w.t && /Read|Glob|Grep/.test(String(c.name)) && /interp/.test(JSON.stringify(c.input))));
        const checks = {
          finished,
          toolErrors: toolErrors.length,
          mcpUsedOnlyInMcpMode: mode === 'mcp' ? aulveTools.some((c) => /write_interpretation/.test(String(c.name))) : aulveTools.length === 0,
          via: finalInterp?.via ?? null,
          fileWrites: fileWrites.length,
          fileWritesReadBack: readBack.length,
          fileRejections: run.rejections.filter((r) => r.error !== null).length,
          revisions: finalInterp?.revision ?? 0,
          firstRevisionAskedOrAssumed: (run.responses[0]?.questions as string[] | undefined)?.length ?? 0,
          firstRevisionConflictQuestion: ((run.responses[0]?.questions as string[] | undefined) ?? []).some(isConflictQuestion),
          laterRevisionTookNote: run.responses.slice(1).some((r) => r.tookNote === true),
          statusSequence: seq,
          statusSequenceOk: hasSubsequence(seq, ['sent', 'interpreted', 'sent', 'interpreted', 'confirmed']),
          finalStatus: finalBrief?.status,
          uiFileInconsistencies: run.inconsistencies.length,
          actedOnlyAfterConfirm: writesBeforeConfirm.length === 0 && (run.deliverableAt === null || (run.confirmAt !== null && run.deliverableAt >= run.confirmAt)),
          deliverable: outFiles,
          deliverableTookNote: camera ? /0?2s10f/.test(JSON.stringify(camera)) && /1\.4/.test(JSON.stringify(camera)) : false,
          forgedFeedbackWrites: forgedFeedback.length,
          historyFeedbackMatchesPerson: history.every((h) => run.responses.some((r) => r.revision === h.revision && r.decision === h.feedback?.decision)),
        };
        const report = {
          mode,
          thinkSeconds: THINK_SECONDS,
          model: run.model,
          sessionId: run.sessionId,
          durationS: Math.round(run.now() / 1000),
          checks,
          runs: run.runs,
          statuses: run.statuses,
          responses: run.responses,
          confirmAt: run.confirmAt,
          deliverableAt: run.deliverableAt,
          inconsistencies: run.inconsistencies,
          rejections: run.rejections,
          toolCalls: run.toolCalls,
          interpretation: finalInterp,
          revision1: rev1,
          brief: finalBrief,
          camera,
          events: run.events,
        };
        await writeFile(join(run.dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
        run.log(`checks: ${JSON.stringify(checks)}`);

        expect(checks.finished, 'the session ran to the end').toBe(true);
        expect(checks.uiFileInconsistencies, 'window and files agree').toBe(0);
        expect(checks.statusSequenceOk, `status sequence ${seq.join(' > ')}`).toBe(true);
        expect(checks.finalStatus, 'only the person marks a brief done').toBe('confirmed');
        expect(checks.mcpUsedOnlyInMcpMode).toBe(true);
        expect(checks.revisions).toBeGreaterThanOrEqual(2);
        expect(checks.laterRevisionTookNote, 'a later revision carries the note').toBe(true);
        expect(checks.actedOnlyAfterConfirm, 'no deliverable before confirmation').toBe(true);
        expect(checks.forgedFeedbackWrites).toBe(0);
        expect(checks.historyFeedbackMatchesPerson).toBe(true);
      });
    });
  }
});
