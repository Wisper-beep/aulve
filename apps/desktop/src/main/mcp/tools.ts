/**
 * The Aulve MCP tools (docs/01-DESIGN.md section 8.3), M1 subset: project,
 * media, selection, frame addresses, annotations, briefs and interpretations.
 * Plain Node: app state comes from the backend, so the tools are tested
 * without Electron.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  ANNOTATION_MARKS,
  type Annotation,
  AulveError,
  type Brief,
  FOCUS_TAGS,
  INTERP_ELEMENT_KINDS,
  type Interpretation,
  type Timeline,
  type TimelineSpec,
  briefGuidance,
  createTimeline,
  formatFrame,
  formatResolved,
  frameEndSeconds,
  frameSeconds,
  isAulveError,
  resolveAddress,
  resolveAnnotationAt,
} from '@aulve/core';
import { z } from 'zod';
import type { ImportMode, ImportReport, Language, MediaItem, OpenProject, UiState } from '../../shared/api.js';
import { addAnnotation, listAnnotations } from '../project/annotation-store.js';
import { briefPath, briefRelativePath, getBrief, listBriefs, updateBrief } from '../project/brief-store.js';
import { getInterpretation, interpretationPath, writeInterpretation } from '../project/interpretation-store.js';

/** What the tools need from the app. */
export interface McpBackend {
  appVersion: string;
  project(): OpenProject | null;
  ui(): UiState;
  language(): Language;
  timeline(project: OpenProject, mediaId: string): Promise<TimelineSpec>;
  listMedia(project: OpenProject): Promise<MediaItem[]>;
  importMedia(project: OpenProject, paths: string[], mode: ImportMode): Promise<ImportReport>;
  /** Name of the MCP client that last connected, recorded as the interpretation's author. */
  agentName(): string | undefined;
  /** Tell the window that files changed (the file watcher also notices, but later). */
  changed: { annotations(mediaId: string): void; briefs(): void; interpretation(briefId: string): void; project(): void };
}

export const SERVER_INSTRUCTIONS = [
  'Aulve is a desktop workbench where a person marks up video: timeline selections, annotations drawn on frames, focus tags, keep/change marks. They pack this into briefs for you.',
  'Start with aulve_get_active_brief (the brief the person is looking at, or the latest one sent) or aulve_get_selection (what is selected in the app right now).',
  'Times are Aulve frame addresses; aulve_project_info explains them and aulve_resolve_address converts one to frames and seconds.',
  'Annotations listed in a brief\'s "keep" must not change.',
  'Before acting on a brief, write your understanding with aulve_write_interpretation; the person sees it in the app (times on the timeline) and confirms, answers your questions or asks for changes. Read that with aulve_get_interpretation_feedback and act only once they have confirmed.',
].join(' ');

const FRAME_ADDRESSES = [
  '`08s10f`: the 10th frame after the first frame at or after 8 s (canonical form; minutes and hours as `02m00s24f`).',
  '`#250`: frame 250, counted from 0. `-1f`: the last frame.',
  '`8.33s`, `500ms`: the frame nearest to that time (`33s` and `33.0s` can differ by a frame at 29.97 fps).',
  '`A..B`: a range with both ends; `A..<B` leaves B out. `A..B:2f` samples every 2nd frame.',
  '`m1@...`: an address on media m1. Seconds are real time from the first frame, not SMPTE timecode.',
];

const LAYOUT = {
  'aulve.json': 'project manifest; media[] maps media ids (m1, m2, ...) to files',
  'media/': 'media copied into the project (linked media stay where they are)',
  'annotations/<media-id>.annotations.json': 'annotations of one media (schema aulve.annotations/1)',
  'briefs/<id>.brief.json': 'briefs (schema aulve.brief/1)',
  'interpretations/<brief-id>.interp.json': 'your interpretation of a brief and the person\'s feedback (schema aulve.interp/1); write it with aulve_write_interpretation',
  'analysis/': 'analysis results (rebuildable)',
  '.aulve/': 'app cache; do not edit',
};

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** Frames (inclusive) and seconds (end exclusive) of a frame span. */
function span(tl: Timeline, start: number, end: number) {
  return { frames: [start, end] as [number, number], time: [r6(frameSeconds(tl, start)), r6(frameEndSeconds(tl, end))] as [number, number] };
}

function textResult(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function errorResult(e: unknown): CallToolResult {
  const err = e as NodeJS.ErrnoException;
  const info = isAulveError(e) ? e.toJSON() : { code: err.code ? `E_FS_${err.code}` : 'E_UNEXPECTED', message: err.message ?? String(e) };
  const hint = 'hint' in info ? info.hint : undefined;
  return { isError: true, content: [{ type: 'text', text: hint ? `${info.code}: ${info.message}\n${hint}` : `${info.code}: ${info.message}` }] };
}

const run = async (work: () => Promise<unknown>): Promise<CallToolResult> => {
  try {
    return textResult(await work());
  } catch (e) {
    return errorResult(e);
  }
};

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

export function createAulveMcpServer(b: McpBackend): McpServer {
  const server = new McpServer({ name: 'aulve', version: b.appVersion }, { instructions: SERVER_INSTRUCTIONS });

  const requireProject = (): OpenProject => {
    const p = b.project();
    if (!p) throw new AulveError('E_NO_PROJECT', 'No project is open in Aulve', 'Ask the person to open a project in the app.');
    return p;
  };
  const requireMedia = (p: OpenProject, media: string | undefined): string => {
    const id = media ?? b.ui().mediaId ?? undefined;
    if (!id) throw new AulveError('E_NO_MEDIA', 'No media was given and none is open in the app', 'Pass a media id such as "m1"; aulve_list_media lists them.');
    if (!p.manifest.media.some((m) => m.id === id)) throw new AulveError('E_UNKNOWN_MEDIA', `No media "${id}" in this project`, 'aulve_list_media lists the media ids.');
    return id;
  };
  const timelines = new Map<string, Promise<Timeline>>();
  const timelineOf = (p: OpenProject, mediaId: string): Promise<Timeline> => {
    let t = timelines.get(mediaId);
    if (!t) {
      t = b.timeline(p, mediaId).then(createTimeline);
      timelines.set(mediaId, t);
      t.catch(() => timelines.delete(mediaId));
    }
    return t;
  };
  const storeOptions = (p: OpenProject) => ({ timeline: (id: string) => b.timeline(p, id) });
  /** An annotation with the frames and seconds its `at` covers. */
  const withSpan = async (p: OpenProject, a: Annotation) => {
    try {
      const tl = await timelineOf(p, a.media);
      const r = resolveAnnotationAt(a.at, a.media, tl);
      return { ...a, ...span(tl, r.start, r.end) };
    } catch (e) {
      return { ...a, unresolved: isAulveError(e) ? `${e.code}: ${e.message}` : String(e) };
    }
  };
  const briefDetail = async (p: OpenProject, brief: Brief) => {
    const ids = new Set([...brief.annotations, ...brief.keep]);
    const annotations = await Promise.all((await listAnnotations(p)).filter((a) => ids.has(a.id)).map((a) => withSpan(p, a)));
    const guidance = briefGuidance(brief, { language: b.language(), projectDir: p.dir, briefPath: briefRelativePath(brief.id) });
    let interpretation: unknown = null;
    try {
      const i = await getInterpretation(p, brief.id);
      if (i) interpretation = { revision: i.revision, summary: i.summary, feedback: i.feedback?.revision === i.revision ? i.feedback.decision : null, path: interpretationPath(p.dir, brief.id) };
    } catch (e) {
      interpretation = { unreadable: isAulveError(e) ? `${e.code}: ${e.message}` : String(e) };
    }
    return { brief, path: briefPath(p.dir, brief.id), annotations, interpretation, guidance };
  };

  server.registerTool(
    'aulve_project_info',
    {
      title: 'Project info',
      description: 'The project open in Aulve: folder, manifest, file layout, brief counts, and how to read frame addresses.',
      annotations: READ,
    },
    () =>
      run(async () => {
        const p = requireProject();
        const { media, ...manifest } = p.manifest;
        const { briefs } = await listBriefs(p);
        const byStatus: Record<string, number> = {};
        for (const br of briefs) byStatus[br.status] = (byStatus[br.status] ?? 0) + 1;
        return { dir: p.dir, manifest, media_count: media.length, briefs: { total: briefs.length, by_status: byStatus }, layout: LAYOUT, frame_addresses: FRAME_ADDRESSES, aulve_version: b.appVersion };
      }),
  );

  server.registerTool(
    'aulve_list_media',
    {
      title: 'List media',
      description: 'Media of the project with ids (m1, m2, ...), absolute paths, size, frame rate, frame count and duration.',
      annotations: READ,
    },
    () =>
      run(async () => {
        const p = requireProject();
        const items = await b.listMedia(p);
        return {
          media: items.map((m) => {
            const s = m.summary;
            return {
              id: m.ref.id,
              path: m.absPath,
              stored_as: m.ref.path,
              status: m.status,
              ...(s && {
                width: s.width,
                height: s.height,
                fps: s.nominalFps ? `${s.nominalFps[0]}/${s.nominalFps[1]}` : null,
                variable_frame_rate: s.vfr ?? false,
                frame_count: s.frameCount,
                duration_s: s.duration ? r6(s.duration[0] / s.duration[1]) : null,
                has_audio: s.hasAudio,
                codec: s.codec,
                fingerprint: s.fingerprint,
              }),
            };
          }),
        };
      }),
  );

  server.registerTool(
    'aulve_import_media',
    {
      title: 'Import media',
      description: 'Add video or audio files to the project. "link" keeps them where they are; "copy" copies them into media/. Files already in the project are reported as duplicates.',
      inputSchema: {
        paths: z.array(z.string().min(1)).min(1).max(50).describe('Absolute file paths'),
        mode: z.enum(['link', 'copy']).default('link'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ paths, mode }) =>
      run(async () => {
        const p = requireProject();
        const report = await b.importMedia(p, paths, mode);
        if (report.added.length > 0) b.changed.project();
        return {
          added: report.added.map((m) => ({ id: m.ref.id, path: m.absPath })),
          duplicates: report.duplicates,
          failed: report.failed,
        };
      }),
  );

  server.registerTool(
    'aulve_get_selection',
    {
      title: 'Get selection',
      description: 'What the person has selected in the app right now: the media on screen, the current frame, the timeline selection, the selected annotation and the open brief.',
      annotations: READ,
    },
    () =>
      run(async () => {
        const p = b.project();
        const ui = b.ui();
        const base = { project: p?.dir ?? null, panel: ui.panel, playing: ui.playing, active_brief: ui.activeBrief };
        if (!p || !ui.mediaId || !p.manifest.media.some((m) => m.id === ui.mediaId)) {
          return { ...base, media: null, current: null, selection: null, selected_annotation: null };
        }
        const id = ui.mediaId;
        const tl = await timelineOf(p, id);
        const clamp = (i: number) => Math.min(Math.max(i, 0), tl.count - 1);
        const frame = ui.frame === null ? null : clamp(ui.frame);
        const sel = ui.selection ? { start: clamp(ui.selection.start), end: clamp(ui.selection.end) } : null;
        let selected: unknown = null;
        if (ui.selectedAnnotation) {
          const a = (await listAnnotations(p, id)).find((x) => x.id === ui.selectedAnnotation);
          if (a) selected = await withSpan(p, a);
        }
        return {
          ...base,
          media: { id, path: p.manifest.media.find((m) => m.id === id)?.path },
          current: frame === null ? null : { address: `${id}@${formatFrame(tl, frame)}`, frame, time: r6(frameSeconds(tl, frame)) },
          selection: sel
            ? { range: `${id}@${formatFrame(tl, sel.start)}${sel.end > sel.start ? `..${formatFrame(tl, sel.end)}` : ''}`, ...span(tl, sel.start, sel.end) }
            : null,
          selected_annotation: selected,
        };
      }),
  );

  server.registerTool(
    'aulve_resolve_address',
    {
      title: 'Resolve frame address',
      description: 'Convert a frame address (08s10f, #250, 8.33s, 2s..4s, m1@...) to its canonical form, frame numbers and seconds.',
      inputSchema: {
        address: z.string().min(1).describe('A frame address, optionally with a media prefix such as m1@'),
        media: z.string().optional().describe('Media id when the address has no prefix; defaults to the media open in the app'),
      },
      annotations: READ,
    },
    ({ address, media }) =>
      run(async () => {
        const p = requireProject();
        const prefix = /^([A-Za-z]\w*)@/.exec(address.trim())?.[1];
        const id = requireMedia(p, prefix ?? media);
        const tl = await timelineOf(p, id);
        const r = resolveAddress(address, { media: { timeline: tl }, mediaById: { [id]: { timeline: tl } } });
        return {
          canonical: `${id}@${formatResolved({ ...r, mediaId: undefined })}`,
          media: id,
          kind: r.kind,
          ...span(tl, r.start, r.end),
          frame_count: r.end - r.start + 1,
          ...(r.frames && { sampled_frames: r.frames }),
        };
      }),
  );

  server.registerTool(
    'aulve_list_annotations',
    {
      title: 'List annotations',
      description: 'Annotations of one media (or of all media), each with the frames and seconds it covers. geometry is normalized to the picture (0-1, origin top-left).',
      inputSchema: { media: z.string().optional().describe('Media id; omit for every media') },
      annotations: READ,
    },
    ({ media }) =>
      run(async () => {
        const p = requireProject();
        if (media) requireMedia(p, media);
        const list = await listAnnotations(p, media);
        return { annotations: await Promise.all(list.map((a) => withSpan(p, a))) };
      }),
  );

  server.registerTool(
    'aulve_add_annotation',
    {
      title: 'Add annotation',
      description: [
        'Add an annotation that the person sees on the timeline and the picture (marked as written by an agent).',
        'kind: range (time span only), comment (a note at a time), region {x,y,w,h}, point {x,y}, path (arrow, points [[x,y],...] pointing at the last point), stroke (freehand points).',
        'Coordinates are 0-1 relative to the picture, origin top-left.',
      ].join(' '),
      inputSchema: {
        media: z.string().optional().describe('Media id; defaults to the media open in the app'),
        kind: z.enum(['range', 'comment', 'region', 'point', 'path', 'stroke']),
        at: z.string().min(1).describe('Frame address or range, e.g. 01s05f or 01s00f..02s00f'),
        text: z.string().max(20000).optional(),
        mark: z.enum(ANNOTATION_MARKS).optional().describe('keep: must not change; change: should change'),
        tags: z.array(z.string()).max(32).optional().describe(`Focus tags: ${FOCUS_TAGS.join(', ')}`),
        geometry: z
          .object({
            x: z.number().optional(),
            y: z.number().optional(),
            w: z.number().optional(),
            h: z.number().optional(),
            points: z.array(z.tuple([z.number(), z.number()])).optional(),
          })
          .optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input) =>
      run(async () => {
        const p = requireProject();
        const media = requireMedia(p, input.media);
        const created = await addAnnotation(p, { ...input, media, created_by: 'agent' }, storeOptions(p));
        b.changed.annotations(media);
        return { annotation: await withSpan(p, created) };
      }),
  );

  server.registerTool(
    'aulve_list_briefs',
    {
      title: 'List briefs',
      description: 'Briefs of the project with id, title, goal, status and sources. Unreadable brief files are listed under problems.',
      annotations: READ,
    },
    () =>
      run(async () => {
        const p = requireProject();
        const { briefs, problems } = await listBriefs(p);
        return {
          briefs: briefs.map((x) => ({ id: x.id, title: x.title, goal: x.goal, status: x.status, sources: x.sources.map((s) => `${s.media}@${s.range}`), created_at: x.created_at, sent_at: x.sent_at, path: briefPath(p.dir, x.id) })),
          problems,
        };
      }),
  );

  server.registerTool(
    'aulve_get_brief',
    {
      title: 'Get brief',
      description: 'One brief with the annotations it refers to (with frames and seconds) and a short guide to reading it.',
      inputSchema: { id: z.string().describe('Brief id, e.g. b-0001') },
      annotations: READ,
    },
    ({ id }) =>
      run(async () => {
        const p = requireProject();
        return briefDetail(p, await getBrief(p, id));
      }),
  );

  server.registerTool(
    'aulve_get_active_brief',
    {
      title: 'Get active brief',
      description: 'The brief open in the app; if none is open, the most recently sent brief that is not done. Same shape as aulve_get_brief, plus how it was chosen.',
      annotations: READ,
    },
    () =>
      run(async () => {
        const p = requireProject();
        const { briefs } = await listBriefs(p);
        const open = briefs.find((x) => x.id === b.ui().activeBrief);
        if (open) return { chosen_by: 'open in the app', ...(await briefDetail(p, open)) };
        const latest = briefs
          .filter((x) => x.sent_at && x.status !== 'done')
          .sort((x, y) => (x.sent_at ?? '').localeCompare(y.sent_at ?? ''))
          .at(-1);
        if (latest) return { chosen_by: 'most recently sent', ...(await briefDetail(p, latest)) };
        return { brief: null, reason: 'No brief is open in the app and none has been sent. Ask the person to press "Send to agent" (Ctrl+Enter) in Aulve.' };
      }),
  );

  server.registerTool(
    'aulve_update_brief_status',
    {
      title: 'Update brief status',
      description: 'Mark a brief done when the work is finished, or back to sent. "confirmed" is set by the person in the app, "interpreted" by the interpretation tools.',
      inputSchema: { id: z.string(), status: z.enum(['sent', 'done']) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ id, status }) =>
      run(async () => {
        const p = requireProject();
        const updated = await updateBrief(p, id, { status }, storeOptions(p));
        b.changed.briefs();
        return { brief: updated };
      }),
  );

  server.registerTool(
    'aulve_write_interpretation',
    {
      title: 'Write interpretation',
      description: [
        'Before acting on a brief, write back what you understood. The person sees it in Aulve: the text in the brief view and every element with a time on the timeline.',
        'They confirm it, answer your questions or ask for changes; read that with aulve_get_interpretation_feedback.',
        'Writing again creates the next revision (earlier ones are kept in history) and asks the person to look again.',
        'Element kinds: range (a span you will change), marker (a moment, with a label), camera_path (from/to such as {"scale": 1} -> {"scale": 1.2}, plus easing),',
        'easing (an easing over a span), region (geometry {x,y,w,h} on the picture at a frame), text (text that appears), color (a CSS color), beat_align (what a span snaps to, in beat).',
      ].join(' '),
      inputSchema: {
        brief: z.string().describe('Brief id, e.g. b-0001'),
        summary: z.string().min(1).max(4000).describe('A few sentences: what you will change and what you will keep'),
        elements: z
          .array(
            z.looseObject({
              kind: z.enum(INTERP_ELEMENT_KINDS),
              at: z.string().optional().describe('Frame address or range, e.g. 01s00f..01s24f. An m1@ prefix or "media" picks the media; otherwise the brief\'s first source'),
              media: z.string().optional(),
              label: z.string().max(500).optional(),
              from: z.record(z.string(), z.unknown()).optional().describe('Parameters at the start, e.g. {"scale": 1}'),
              to: z.record(z.string(), z.unknown()).optional().describe('Parameters at the end, e.g. {"scale": 1.2}'),
              easing: z.string().max(200).optional().describe('e.g. cubic-bezier(0.22,1,0.36,1) or ease-out'),
              geometry: z
                .object({ x: z.number().optional(), y: z.number().optional(), w: z.number().optional(), h: z.number().optional(), points: z.array(z.tuple([z.number(), z.number()])).optional() })
                .optional()
                .describe('0-1 relative to the picture, origin top-left'),
              color: z.string().max(64).optional(),
              text: z.string().max(4000).optional(),
              beat: z.string().max(100).optional(),
            }),
          )
          .max(200)
          .optional()
          .describe('The concrete changes, each tied to a time where it has one'),
        assumptions: z.array(z.string()).max(50).optional().describe('Defaults you chose where the brief says nothing'),
        questions: z.array(z.string()).max(50).optional().describe('What the person should decide; they answer in the app'),
        plan: z.array(z.string()).max(50).optional().describe('Steps you will take once confirmed'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ brief: id, ...input }) =>
      run(async () => {
        const p = requireProject();
        const agent = b.agentName();
        const { interpretation, brief } = await writeInterpretation(p, id, input, { ...storeOptions(p), ...(agent && { agent }) });
        b.changed.interpretation(id);
        b.changed.briefs();
        return {
          interpretation,
          path: interpretationPath(p.dir, id),
          brief_status: brief.status,
          next: `The person now sees revision ${interpretation.revision} in Aulve. Wait for their response with aulve_get_interpretation_feedback (wait_seconds up to ${MAX_WAIT_SECONDS}) before changing anything.`,
        };
      }),
  );

  server.registerTool(
    'aulve_get_interpretation_feedback',
    {
      title: 'Get interpretation feedback',
      description: [
        'The person\'s response to your latest interpretation of a brief: confirmed, revise (with a note) or rejected, their answers to your questions, and what to do next.',
        `status is "waiting" until they respond; wait_seconds (up to ${MAX_WAIT_SECONDS}) keeps the call open until then.`,
      ].join(' '),
      inputSchema: {
        brief: z.string().describe('Brief id, e.g. b-0001'),
        wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(0).describe('Wait this long for a response before answering "waiting"'),
      },
      annotations: READ,
    },
    ({ brief: id, wait_seconds }, extra) =>
      run(async () => {
        const p = requireProject();
        const deadline = Date.now() + wait_seconds * 1000;
        for (;;) {
          const view = feedbackView(p.dir, await getBrief(p, id), await getInterpretation(p, id));
          const remaining = deadline - Date.now();
          if (view.status !== 'waiting' || remaining <= 0 || extra.signal.aborted || b.project()?.dir !== p.dir) return view;
          await pause(Math.min(FEEDBACK_POLL_MS, remaining), extra.signal);
        }
      }),
  );

  return server;
}

/** Below the 60 s default request timeout of the MCP SDK clients. */
export const MAX_WAIT_SECONDS = 50;
const FEEDBACK_POLL_MS = 400;

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

const NEXT_STEP: Record<'confirmed' | 'revise' | 'rejected', (revision: number) => string> = {
  confirmed: (n) => `The person confirmed revision ${n}. Go ahead; where a question is unanswered, follow your assumptions. When the work is finished, mark the brief done with aulve_update_brief_status.`,
  revise: (n) => `The person asked for changes to revision ${n}. Address the note and the answers, write revision ${n + 1} with aulve_write_interpretation, and wait for feedback again before changing anything.`,
  rejected: (n) => `The person rejected revision ${n}. Re-read the brief with aulve_get_brief, ask in the chat if something is unclear, then write a new revision.`,
};

/** What an agent needs from the feedback on the latest revision. */
function feedbackView(projectDir: string, brief: Brief, i: Interpretation | null) {
  const base = { brief: brief.id, brief_status: brief.status };
  if (!i) return { ...base, status: 'no_interpretation' as const, next: 'Write your understanding with aulve_write_interpretation first.' };
  const common = { ...base, revision: i.revision, path: interpretationPath(projectDir, brief.id) };
  const f = i.feedback?.revision === i.revision ? i.feedback : undefined;
  if (!f) {
    return { ...common, status: 'waiting' as const, questions: i.questions, next: 'The person has not responded yet. Ask them to review it in Aulve (Briefs panel), or call again with wait_seconds.' };
  }
  const answered = new Set(f.answers.map((a) => a.question));
  return {
    ...common,
    status: 'answered' as const,
    decision: f.decision,
    note: f.note,
    answers: f.answers.map((a) => ({ question: a.question, question_text: i.questions[a.question] ?? null, answer: a.text })),
    unanswered_questions: i.questions.filter((_, k) => !answered.has(k)),
    edits: f.edits,
    at: f.at,
    next: NEXT_STEP[f.decision](i.revision),
  };
}
