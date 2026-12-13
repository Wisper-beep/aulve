/**
 * The Aulve MCP tools (docs/01-DESIGN.md section 8.3): project, media,
 * selection, frame addresses, annotations, briefs, interpretations, and (M2)
 * analyses with their background tasks.
 * Plain Node: app state comes from the backend, so the tools are tested
 * without Electron.
 */
import { readFile } from 'node:fs/promises';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  ANNOTATION_MARKS,
  type Annotation,
  AulveError,
  type Brief,
  FOCUS_TAGS,
  INTERP_ELEMENT_KINDS,
  LINK_RELS,
  type Interpretation,
  type Timeline,
  type TimelineSpec,
  backLinks,
  briefGuidance,
  createTimeline,
  formatFrame,
  formatResolved,
  frameEndSeconds,
  frameSeconds,
  isAulveError,
  resolveAddress,
  resolveAnnotationAt,
  resolveLinks,
} from '@aulve/core';
import { z } from 'zod';
import type { AnalysisTask, ImportMode, ImportReport, Language, MediaItem, OpenProject, SyncEvent, UiState } from '../../shared/api.js';
import { analysisResourceFile, currentFileOf, listAnalysisResults, refStatus } from '../analysis/catalog.js';
import type { MarkerTable } from '../analysis/results.js';
import type { AnalysisTasks } from '../analysis/tasks.js';
import { addAnnotation, listAnnotations, updateAnnotation } from '../project/annotation-store.js';
import { briefPath, briefRelativePath, getBrief, listBriefs } from '../project/brief-store.js';
import { type InterpretationStoreOptions, getInterpretation, interpretationPath, writeInterpretation } from '../project/interpretation-store.js';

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
  /** The client that last connected, as it named itself (for the activity history). */
  agentClient?(): { name: string; version?: string } | undefined;
  /** Told about direct writes to interpretation files that Aulve took in or put back. */
  observeInterpretation?: InterpretationStoreOptions['observe'];
  /** Background analyses (shared with the window). */
  tasks: Pick<AnalysisTasks, 'start' | 'get' | 'list' | 'cancel' | 'wait'>;
  /** Probe facts of one media: summary, streams, analysis files. */
  probe(project: OpenProject, mediaId: string): Promise<unknown>;
  /** Marker names of a media for frame addresses (@cut3), from its scan; undefined before one. */
  markers(project: OpenProject, mediaId: string): Promise<MarkerTable | undefined>;
  /** Tell the window that files changed (the file watcher also notices, but later). */
  changed: { annotations(mediaId: string): void; briefs(): void; interpretation(briefId: string): void; project(): void };
}

export const SERVER_INSTRUCTIONS = [
  'Aulve is a desktop workbench where a person marks up video: timeline selections, annotations drawn on frames, focus tags, keep/change marks. They pack this into briefs for you.',
  'Start with aulve_get_active_brief (the brief the person is looking at, or the latest one sent) or aulve_get_selection (what is selected in the app right now).',
  'Times are Aulve frame addresses; aulve_project_info explains them and aulve_resolve_address converts one to frames and seconds.',
  'Annotations listed in a brief\'s "keep" must not change.',
  'Annotations can link to each other, also across media: rel "same" (the same place or shot), "like" (make this one like that one: the target is the look to reach), "see" (a plain reference). Each annotation lists its links with the target address and text, and linked_from for links that point at it; aulve_link_annotations adds or removes one.',
  'Before acting on a brief, write your understanding with aulve_write_interpretation; the person sees it in the app (times on the timeline) and confirms, answers your questions or asks for changes. Read that with aulve_get_interpretation_feedback and act only once they have confirmed.',
  'Long analyses run in the background as tasks that the person also sees in the app: follow one with aulve_task_status (wait_seconds keeps the call open until it finishes). Results are cached, so asking again is cheap.',
  'aulve_scan finds shots, cuts, dissolves, fades, flashes and motion peaks; after it, frame addresses can name them (@cut3, @shot2+10f).',
  'aulve_audio finds onsets, tempo, beats, bars and loudness; after it, addresses can name beats and bars (@beat8, @bar3+2f). An unknown tempo or meter is reported as unknown, not guessed.',
  'aulve_sync_report measures how far each cut, flash and jump is from its sound (and its nearest beat), and says whether one shift of the whole audio would fix it.',
  'aulve_edit_style describes how a piece is cut: shot lengths and their spread, pace over time, transitions, and how the cuts sit on the music; use it on a reference to borrow its style and on your own render to compare.',
  'aulve_track follows a region you give (a box or a region annotation) and fits easing curves and springs to how it moves: measured values and fitted models, kept apart.',
  'aulve_compare compares an original with its replica (matched by time): where and when they differ, with pictures side by side.',
  'aulve_frames returns pictures to look at: a contact sheet labelled with frame addresses (frames picked where the picture changes), an onion view of a movement, or a heat map of where the picture changes. The numbers come with them; read those first.',
  'aulve_list_analysis lists the results that already exist (one line each, with the file and its aulve://analysis/... resource). The "analysis" list of a brief attaches the results that existed when it was sent: read the summary first, the file or resource only for detail.',
].join(' ');

const FRAME_ADDRESSES = [
  '`08s10f`: the 10th frame after the first frame at or after 8 s (canonical form; minutes and hours as `02m00s24f`).',
  '`#250`: frame 250, counted from 0. `-1f`: the last frame.',
  '`8.33s`, `500ms`: the frame nearest to that time (`33s` and `33.0s` can differ by a frame at 29.97 fps).',
  '`A..B`: a range with both ends; `A..<B` leaves B out. `A..B:2f` samples every 2nd frame.',
  '`m1@...`: an address on media m1. Seconds are real time from the first frame, not SMPTE timecode.',
  '`@cut3`, `@shot2+10f`, `@peak1-0.5s` (on media m2: `m2@@cut3`): markers from aulve_scan (cutN, shotN, dissolveN, fadeN, flashN, peakN, numbered from 1 in time order), with an optional offset.',
  '`@beat8`, `@bar3`, `@onset12`: markers from aulve_audio (the frame on screen when the beat, bar or onset sounds).',
  '`@jump2`: picture jumps (motion spikes that are not cuts) from aulve_sync_report.',
];

const LAYOUT = {
  'aulve.json': 'project manifest; media[] maps media ids (m1, m2, ...) to files',
  'media/': 'media copied into the project (linked media stay where they are)',
  'annotations/<media-id>.annotations.json': 'annotations of one media (schema aulve.annotations/1)',
  'briefs/<id>.brief.json': 'briefs (schema aulve.brief/1). status and sent_at belong to Aulve: the person and the interpretation tools move them, and editing them in the file is undone',
  'interpretations/<brief-id>.interp.json': 'your interpretation of a brief and the person\'s feedback (schema aulve.interp/1); write it with aulve_write_interpretation. Writing the file directly means the same (a new revision); if Aulve cannot take it, <brief-id>.interp.error.json says why',
  'analysis/<media-id>/<fingerprint>/': 'analysis results of one media (rebuildable, cached by content and parameters): probe.json, timeline.json, and one file per analysis request, <kind>[-<parameter hash>].v<version>[.<need><version>...].json (e.g. scan.v2.json, sync.v1.audio3.scan2.json), with the summary first, then the detail. A new version is a new file and the older one stays, so a brief keeps the results it was sent with; aulve_list_analysis names the current ones',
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

/** A JSON answer followed by images (JPEG files), for tools that return pictures. */
async function withImages(answer: unknown, files: string[]): Promise<CallToolResult> {
  const content: CallToolResult['content'] = [{ type: 'text', text: JSON.stringify(answer, null, 2) }];
  for (const file of files) content.push({ type: 'image', data: (await readFile(file)).toString('base64'), mimeType: 'image/jpeg' });
  return { content };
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
  const storeOptions = (p: OpenProject) => ({
    timeline: (id: string) => b.timeline(p, id),
    markers: (id: string) => b.markers(p, id),
    ...(b.observeInterpretation && { observe: b.observeInterpretation }),
  });
  // A task started by a call is tied to it, so the activity history records the task once.
  const link = (extra: { requestId: string | number }) => {
    const client = b.agentClient?.();
    return { request: extra.requestId, ...(client && { client }) };
  };
  /** The media's markers whose names match one of `groups` (listed group by group, each in time
   * order) with their addresses, at most MAX_LISTED_MARKERS; undefined before any analysis named some. */
  const listMarkers = async (p: OpenProject, id: string, groups: RegExp[]) => {
    const markers = await b.markers(p, id);
    if (!markers) return undefined;
    const tl = await timelineOf(p, id);
    const byTime = (a: [string, number], c: [string, number]) => a[1] - c[1] || a[0].localeCompare(c[0], 'en', { numeric: true });
    const entries = groups.flatMap((g) => Object.entries(markers).filter(([name]) => g.test(name)).sort(byTime));
    const shown = entries.slice(0, MAX_LISTED_MARKERS);
    return {
      markers: Object.fromEntries(shown.map(([name, frame]) => [`@${name}`, `${id}@${formatFrame(tl, frame)}`])),
      ...(entries.length > shown.length && { markers_not_listed: entries.length - shown.length }),
    };
  };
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
  /** withSpan, plus the annotation's links with their targets and the links that point at it. */
  const withLinks = async (p: OpenProject, a: Annotation, all: readonly Annotation[]) => {
    const linked_from = backLinks(a, all);
    return { ...(await withSpan(p, a)), ...(a.links && { links: resolveLinks(a, all) }), ...(linked_from.length > 0 && { linked_from }) };
  };
  const briefDetail = async (p: OpenProject, brief: Brief) => {
    const ids = new Set([...brief.annotations, ...brief.keep]);
    const all = await listAnnotations(p);
    const annotations = await Promise.all(all.filter((a) => ids.has(a.id)).map((a) => withLinks(p, a, all)));
    const guidance = briefGuidance(brief, { language: b.language(), projectDir: p.dir, briefPath: briefRelativePath(brief.id) });
    let interpretation: unknown = null;
    try {
      const i = await getInterpretation(p, brief.id, storeOptions(p));
      if (i) interpretation = { revision: i.revision, summary: i.summary, feedback: i.feedback?.revision === i.revision ? i.feedback.decision : null, path: interpretationPath(p.dir, brief.id) };
    } catch (e) {
      interpretation = { rejected: isAulveError(e) ? `${e.code}: ${e.message}` : String(e) };
    }
    // The results attached when it was sent: still that file (ok), changed since, or gone; and a newer one if any.
    const analysis = await Promise.all(
      brief.analysis.map(async (ref) => {
        const current = await currentFileOf(p, ref);
        return { ...ref, status: await refStatus(p, ref), ...(current && current !== ref.file && { newer: current }) };
      }),
    );
    return { brief: { ...brief, analysis }, path: briefPath(p.dir, brief.id), annotations, interpretation, guidance };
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
        const markers = await b.markers(p, id);
        const ctxOf = (timeline: Timeline) => (markers ? { timeline, markers } : { timeline });
        const r = resolveAddress(address, { media: ctxOf(tl), mediaById: { [id]: ctxOf(tl) } });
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
        const all = await listAnnotations(p);
        const list = media ? all.filter((a) => a.media === media) : all;
        return { annotations: await Promise.all(list.map((a) => withLinks(p, a, all))) };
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
        links: z
          .array(z.object({ to: z.object({ media: z.string(), id: z.string() }), rel: z.enum(LINK_RELS), note: z.string().max(2000).optional() }))
          .max(32)
          .optional()
          .describe('Links to other annotations: rel same / like / see (see aulve_link_annotations)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input) =>
      run(async () => {
        const p = requireProject();
        const media = requireMedia(p, input.media);
        const created = await addAnnotation(p, { ...input, media, created_by: 'agent' }, storeOptions(p));
        b.changed.annotations(media);
        return { annotation: await withLinks(p, created, await listAnnotations(p)) };
      }),
  );

  server.registerTool(
    'aulve_link_annotations',
    {
      title: 'Link two annotations',
      description: [
        'Add (or with remove: true, remove) a link from one annotation to another, of the same media or another.',
        'rel: same = the same place or shot (e.g. in an original and its replica); like = make "from" like "to" (the target is the look to reach); see = a plain reference.',
        'The person sees the link as a line between the two in the app. One link per pair and relation; adding it again replaces its note.',
      ].join(' '),
      inputSchema: {
        from: z.string().describe('Annotation id the link starts from, e.g. a-0002'),
        to: z.string().describe('Annotation id it points at'),
        rel: z.enum(LINK_RELS),
        note: z.string().max(2000).optional(),
        remove: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ from, to, rel, note, remove }) =>
      run(async () => {
        const p = requireProject();
        const all = await listAnnotations(p);
        const source = all.find((a) => a.id === from);
        if (!source) throw new AulveError('E_UNKNOWN_ANNOTATION', `Unknown annotation "${from}"`, 'aulve_list_annotations lists the ids that exist.');
        const target = all.find((a) => a.id === to);
        if (!remove && !target) throw new AulveError('E_UNKNOWN_ANNOTATION', `Unknown annotation "${to}"`, 'aulve_list_annotations lists the ids that exist.');
        const kept = (source.links ?? []).filter((l) => !(l.to.id === to && l.rel === rel));
        const links = remove || !target ? kept : [...kept, { to: { media: target.media, id: to }, rel, ...(note?.trim() && { note: note.trim() }) }];
        const updated = await updateAnnotation(p, from, { links }, storeOptions(p));
        b.changed.annotations(source.media);
        return { annotation: await withLinks(p, updated, await listAnnotations(p)) };
      }),
  );

  server.registerTool(
    'aulve_probe',
    {
      title: 'Probe media',
      description: 'Facts of one media: container, duration, frame rate (and whether it is variable), frame count, every stream (codec, size, pixel format, sample rate, channels), the first frame\'s timestamp (media time 0), and the analysis files probe.json / timeline.json.',
      inputSchema: { media: z.string().optional().describe('Media id; defaults to the media open in the app') },
      annotations: READ,
    },
    ({ media }) =>
      run(async () => {
        const p = requireProject();
        return b.probe(p, requireMedia(p, media));
      }),
  );

  server.registerTool(
    'aulve_task_status',
    {
      title: 'Task status',
      description: [
        'A background analysis task: state (queued, running, done, failed, cancelled), progress in percent, and when done the summary and result file.',
        `wait_seconds (up to ${MAX_WAIT_SECONDS}) keeps the call open until the task finishes.`,
        'Without task_id: every task of the open project, oldest first.',
      ].join(' '),
      inputSchema: {
        task_id: z.string().optional().describe('Task id, e.g. t-1a2b3c4d'),
        wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(0).describe('Wait this long for the task to finish'),
      },
      annotations: READ,
    },
    ({ task_id, wait_seconds }, extra) =>
      run(async () => {
        const p = requireProject();
        if (!task_id) return { tasks: b.tasks.list(p.dir).map(taskView) };
        const t = b.tasks.get(task_id);
        if (t.meta.project !== p.dir) throw new AulveError('E_TASK_NOT_FOUND', `Task "${task_id}" belongs to another project`, 'Tasks of a project that is no longer open were cancelled.');
        return taskView(await b.tasks.wait(task_id, wait_seconds * 1000, extra.signal));
      }),
  );

  server.registerTool(
    'aulve_cancel_task',
    {
      title: 'Cancel task',
      description: 'Stop a queued or running analysis task. Work it had done is kept where the analysis supports that, so starting it again continues from there.',
      inputSchema: { task_id: z.string().describe('Task id, e.g. t-1a2b3c4d') },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ task_id }) =>
      run(async () => {
        const p = requireProject();
        if (b.tasks.get(task_id).meta.project !== p.dir) throw new AulveError('E_TASK_NOT_FOUND', `Task "${task_id}" belongs to another project`);
        return taskView(await b.tasks.cancel(task_id));
      }),
  );

  server.registerTool(
    'aulve_scan',
    {
      title: 'Scan cuts and motion',
      description: [
        'Find the shots of one media: hard cuts, dissolves, fades (through black), flashes, and motion energy with its peaks. It runs as a background task the person sees in the app; results are cached by content, so a second call is instant.',
        'When done: counts, and the marker names with their addresses, usable in any frame address (@cut3, @shot2+10f). result.file has every event (frame, ms, address), each shot\'s motion, and the per-frame motion and cut-score curves.',
        `wait_seconds (up to ${MAX_WAIT_SECONDS}) waits for it; otherwise follow it with aulve_task_status.`,
      ].join(' '),
      inputSchema: {
        media: z.string().optional().describe('Media id; defaults to the media open in the app'),
        wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(30).describe('Wait this long for the scan to finish'),
        params: z
          .record(z.string(), z.union([z.number(), z.boolean()]))
          .optional()
          .describe(
            'Advanced; leave out for the defaults. minScore (15: a cut\'s content score at least), ratio (3: and this many times its neighbours\'), minShotSeconds (0.25), maxFlashSeconds (0.15), maxTransitionSeconds (2), dissolveChange (20), minDissolveSeconds (0.15), blackLevel (12)',
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ media, wait_seconds, params }, extra) =>
      run(async () => {
        const p = requireProject();
        const id = requireMedia(p, media);
        const started = await b.tasks.start(p, { media: id, kind: 'scan', ...(params && { params }) }, 'agent', link(extra));
        const t = await b.tasks.wait(started.taskId, wait_seconds * 1000, extra.signal);
        const view = taskView(t);
        if (t.state !== 'done') return view;
        // Marker names are those of the default-parameter scan (what addresses resolve against).
        const listed = params ? undefined : await listMarkers(p, id, [/^(cut|shot|dissolve|fade|flash|peak)\d+$/]);
        if (!listed) return view;
        return {
          ...view,
          ...listed,
          next: 'Use the marker names in frame addresses (e.g. @cut1..@cut2-1f is the shot that starts at the first cut); result.file has every event and the motion curve.',
        };
      }),
  );

  server.registerTool(
    'aulve_audio',
    {
      title: 'Analyze audio',
      description: [
        'Find the onsets (attacks, to the millisecond), tempo, beats, bars (downbeats) and EBU R128 loudness of the audio of one media, and draw a spectrogram. It runs as a background task the person sees in the app; results are cached by content.',
        'A tempo without a steady beat, or bars without a clear accent pattern, are reported as null with a reason, never guessed; check tempo.confidence and downbeats.confidence.',
        'When done: the summary and marker names with their addresses (@bar3, @beat8, @onset12). result.file has every onset, beat and bar (ms on the media clock, frame, address), the loudness curves and the onset envelope; result.files.spectrogram is a PNG.',
        `wait_seconds (up to ${MAX_WAIT_SECONDS}) waits for it; otherwise follow it with aulve_task_status.`,
      ].join(' '),
      inputSchema: {
        media: z.string().optional().describe('Media id; defaults to the media open in the app'),
        wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(30).describe('Wait this long for the analysis to finish'),
        params: z
          .record(z.string(), z.number())
          .optional()
          .describe('Advanced; leave out for the defaults. beatsPerBar (0: find 3 or 4; 2-12: assume), startBpm (120: centre of the tempo prior), tightness (100: how strictly beats keep the tempo), onsetDelta (0.07: onset threshold, envelope scaled to 0-1)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ media, wait_seconds, params }, extra) =>
      run(async () => {
        const p = requireProject();
        const id = requireMedia(p, media);
        const started = await b.tasks.start(p, { media: id, kind: 'audio', ...(params && { params }) }, 'agent', link(extra));
        const t = await b.tasks.wait(started.taskId, wait_seconds * 1000, extra.signal);
        const view = taskView(t);
        if (t.state !== 'done') return view;
        const listed = params ? undefined : await listMarkers(p, id, [/^bar\d+$/, /^beat\d+$/, /^onset\d+$/]);
        const s = t.result?.summary ?? {};
        const steady = typeof s.bpm === 'number';
        return {
          ...view,
          ...listed,
          next: steady
            ? 'Use the marker names in frame addresses (e.g. @bar2..@bar3-1f is the second bar); result.file has every onset, beat and bar to the millisecond and the loudness curves.'
            : 'No steady beat was found (see tempo.reason in result.file), so there are no beat or bar markers; onsets are still listed and usable (@onset3).',
        };
      }),
  );

  server.registerTool(
    'aulve_sync_report',
    {
      title: 'Sync report',
      description: [
        'Measure audio-picture sync on one media: for every hard cut, white flash and picture jump (a motion spike), the sound that goes with it (the nearest loud onset within windowMs) and its offset, plus the nearest beat when the music has a steady one.',
        'Offsets are sound time minus picture time (positive: the sound is late), in ms and frames. Events with the sound more than earlyMs (40) early or lateMs (60) late are flagged (EBU R37). Events with two candidate sounds about as near are ambiguous and, like events with no sound near, left out of the statistics.',
        'It runs scan and audio first when they have not run (as tasks of their own, cached). When done: the summary (median and worst offset in frames, systematic offset when one shift of the audio would fix everything), the flagged events and the ambiguous ones. result.file has every event.',
        `wait_seconds (up to ${MAX_WAIT_SECONDS}) waits for it; otherwise follow it with aulve_task_status.`,
      ].join(' '),
      inputSchema: {
        media: z.string().optional().describe('Media id; defaults to the media open in the app'),
        wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(30).describe('Wait this long for the report (and the scan and audio analysis it needs)'),
        params: z
          .record(z.string(), z.number())
          .optional()
          .describe('Advanced; leave out for the defaults. windowMs (250: how far a sound may be from its picture event), earlyMs (40), lateMs (60), jumpRatio (4) and jumpMin (0.015: how sudden a motion spike must be to count as a jump)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ media, wait_seconds, params }, extra) =>
      run(async () => {
        const p = requireProject();
        const id = requireMedia(p, media);
        const started = await b.tasks.start(p, { media: id, kind: 'sync', ...(params && { params }) }, 'agent', link(extra));
        const t = await b.tasks.wait(started.taskId, wait_seconds * 1000, extra.signal);
        const view = taskView(t);
        if (t.state !== 'done' || !t.result) return view;
        let events: SyncEvent[] = [];
        try {
          events = (JSON.parse(await readFile(t.result.file, 'utf8')) as { events?: SyncEvent[] }).events ?? [];
        } catch {
          return view;
        }
        const brief = (e: SyncEvent) => ({
          at: `${id}@${e.at}`,
          event: e.name,
          sound_offset_frames: e.sound?.offsetFrames ?? null,
          sound_offset_ms: e.sound?.offsetMs ?? null,
          ...(e.beat && { beat_offset_frames: e.beat.offsetFrames }),
        });
        const flagged = events.filter((e) => e.flagged).sort((a, c) => Math.abs(c.sound?.offsetMs ?? 0) - Math.abs(a.sound?.offsetMs ?? 0));
        const ambiguous = events.filter((e) => e.ambiguous);
        const s = t.result.summary;
        const systematic = typeof s.systematicOffsetMs === 'number' ? s.systematicOffsetMs : null;
        const next =
          systematic !== null
            ? `The sound is ${Math.abs(systematic)} ms ${systematic > 0 ? 'late' : 'early'} at nearly every event: shift the whole audio by ${-systematic} ms rather than moving events one by one.`
            : flagged.length
              ? 'Flagged events are further off than EBU R37 allows. Move the picture event or its sound by the offset (positive: the sound is later than the picture), then run this again.'
              : s.measured
                ? 'Every measured event is within tolerance.'
                : 'No picture event has a clear sound near it: nothing could be measured (see the events in result.file).';
        return {
          ...view,
          flagged: flagged.slice(0, MAX_LISTED_EVENTS).map(brief),
          ...(flagged.length > MAX_LISTED_EVENTS && { flagged_not_listed: flagged.length - MAX_LISTED_EVENTS }),
          ...(ambiguous.length && { ambiguous: ambiguous.slice(0, MAX_LISTED_EVENTS).map((e) => `${id}@${e.at}`) }),
          next,
        };
      }),
  );

  server.registerTool(
    'aulve_edit_style',
    {
      title: 'Edit style',
      description: [
        'Describe how one media is cut, from its shots and its music: the numbers to borrow the edit style of a reference, or to compare your render with it.',
        'Shots run from boundary to boundary (a hard cut, or the middle of a dissolve or fade), so their lengths add up to the duration: average and median shot length, spread (percentiles, buckets, variation), cuts per minute, pace per quarter and whether it gets faster or slower, the fastest and slowest runs of shots (frame ranges), transitions (hard cuts, dissolves, fades and their lengths, white flashes).',
        'With a steady beat in the audio: how many hard cuts land on a beat or a bar within beatToleranceMs (50), beside the share random cuts would get (chance), and shot lengths in beats. Media without an audio stream get the rest. Everything is measured, nothing fitted; the first and last shot may be cut short when the media is an excerpt.',
        'It runs scan (and audio) first when they have not run (cached). result.file has every shot with its length and frame address.',
        `wait_seconds (up to ${MAX_WAIT_SECONDS}) waits for it; otherwise follow it with aulve_task_status.`,
      ].join(' '),
      inputSchema: {
        media: z.string().optional().describe('Media id; defaults to the media open in the app'),
        wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(30).describe('Wait this long (and for the scan and audio analysis it needs)'),
        params: z
          .object({ music: z.boolean().optional(), beatToleranceMs: z.number().optional() })
          .optional()
          .describe('Advanced; leave out for the defaults. music (true: read the beats), beatToleranceMs (50: how close to a beat a cut must be to count as on it)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ media, wait_seconds, params }, extra) =>
      run(async () => {
        const p = requireProject();
        const id = requireMedia(p, media);
        const started = await b.tasks.start(p, { media: id, kind: 'style', ...(params && Object.keys(params).length && { params }) }, 'agent', link(extra));
        const t = await b.tasks.wait(started.taskId, wait_seconds * 1000, extra.signal);
        const view = taskView(t);
        if (t.state !== 'done' || !t.result) return view;
        let data: Record<string, unknown> = {};
        try {
          data = JSON.parse(await readFile(t.result.file, 'utf8')) as Record<string, unknown>;
        } catch {
          return view;
        }
        const pace = (data.pace ?? {}) as Record<string, unknown>;
        const stretch = (v: unknown) => {
          const x = v as { shots?: number[]; range?: string; averageShotS?: number } | null | undefined;
          return x?.range ? { range: `${id}@${x.range}`, shots: x.shots, average_shot_s: x.averageShotS } : null;
        };
        const music = (data.music ?? {}) as Record<string, unknown>;
        const s = t.result.summary;
        const onBeat = typeof music.cutsOnBeatShare === 'number' ? music.cutsOnBeatShare : null;
        const chance = typeof music.chanceShare === 'number' ? music.chanceShare : null;
        const parts = [`About ${s.averageShotS ?? '?'} s a shot on average (median ${s.medianShotS ?? '?'} s), ${s.cutsPerMinute ?? '?'} cuts a minute${s.pace ? `, pace ${String(s.pace)}` : ''}.`];
        if (onBeat !== null && chance !== null) {
          parts.push(
            onBeat >= Math.min(0.95, chance * 2 + 0.2)
              ? `Cuts follow the beat (${Math.round(onBeat * 100)}% on a beat against ${Math.round(chance * 100)}% by chance): cut on beats, typically every ${(music.commonShotBeats as Array<{ beats: number }> | undefined)?.[0]?.beats ?? '?'} beats.`
              : `Cuts do not follow the beat (${Math.round(onBeat * 100)}% on a beat against ${Math.round(chance * 100)}% by chance).`,
          );
        } else if (typeof music.reason === 'string') parts.push(`Music: ${music.reason}.`);
        parts.push('These are measurements of the piece, not rules its editor followed: run this on your own render to compare. Per-shot lengths are in result.file (shots).');
        return {
          ...view,
          distribution: data.distribution ?? null,
          pace: { trend: pace.trend ?? null, quarters: pace.quarters ?? [], fastest: stretch(pace.fastest), slowest: stretch(pace.slowest) },
          transitions: data.transitions ?? null,
          music,
          next: parts.join(' '),
        };
      }),
  );

  server.registerTool(
    'aulve_frames',
    {
      title: 'Frames to look at',
      description: [
        'Pictures of one media for you to look at, returned as images with the numbers behind them. Read the numbers first; look at the pictures when you need to see.',
        'view "sheet" (contact sheet): frames in a grid, at most 12 per image, each labelled with its frame address. By default the frames go where the picture changes (cuts and motion peaks always get one; it runs aulve_scan first when needed); pick "even" spaces them evenly; at lists exact frames (one address gives a single frame at full size). Near-duplicates of the frame before are dropped.',
        'view "onion": 2-12 frames of a range (6, evenly spaced, by default) over one picture, each moving part tinted by its time (blue early, red late): the path and spacing of a movement (bunched: slow, spread: fast). Lists the moving parts of each frame (box and centre in source pixels). Use it on still shots.',
        'view "diff": where the picture changes over a range (or between the two frames in at), as a heat map, with the changing regions as boxes (source pixels and 0-1) and their share of all the change.',
        'Each image is at most 1568 px on its longer side and about 1.15 MP (about 1,600 tokens or less); tokens tells the cost. Results are cached.',
      ].join(' '),
      inputSchema: {
        media: z.string().optional().describe('Media id; defaults to the media open in the app'),
        view: z.enum(['sheet', 'onion', 'diff']).default('sheet'),
        range: z.string().optional().describe('Frame range to cover, e.g. "02s..04s", "@shot2..@shot3-1f", "@cut2-10f..@cut2+10f"; defaults to the whole media'),
        at: z.array(z.string()).max(48).optional().describe('Exact frames instead of picking, e.g. ["08s10f", "@cut3", "#250"]; a sampled range such as "2s..4s:10f" gives its frames'),
        pick: z.enum(['auto', 'motion', 'even']).default('auto').describe('How to pick frames when at is not given (auto: motion for a sheet, even for an onion)'),
        count: z.number().int().min(0).max(48).default(0).describe('Frames to pick (0: 12 for a sheet, 6 for an onion)'),
        include_images: z.boolean().default(true).describe('Return the pictures; false gives only the numbers and the file paths'),
        wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(30),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ media, view, range, at, pick, count, include_images, wait_seconds }, extra) => {
      try {
        const p = requireProject();
        const prefixed = [range, ...(at ?? [])].map((a) => a && /^([A-Za-z]\w*)@(?!@)/.exec(a.trim())?.[1]).find(Boolean);
        const id = requireMedia(p, media ?? prefixed);
        const tl = await timelineOf(p, id);
        const markers = await b.markers(p, id);
        const ctxOf = (timeline: Timeline) => (markers ? { timeline, markers } : { timeline });
        const resolve = (address: string) => resolveAddress(address, { media: ctxOf(tl), mediaById: { [id]: ctxOf(tl) } });
        const params: Record<string, unknown> = { view, count, label: `${id}@` };
        if (range) {
          const r = resolve(range);
          params.start = r.start;
          params.end = r.end;
        }
        if (at?.length) {
          const frames = new Set<number>();
          for (const a of at) {
            const r = resolve(a);
            if (r.frames) r.frames.forEach((f) => frames.add(f));
            else if (r.start === r.end) frames.add(r.start);
            else throw new AulveError('E_BAD_ADDRESS', `"${a}" is a range, not a frame`, 'Give single frames in at (or a sampled range such as 2s..4s:10f), and the range to cover in range.');
          }
          if (frames.size > 48) throw new AulveError('E_BAD_ADDRESS', `at gives ${frames.size} frames; at most 48`);
          params.pick = 'at';
          params.frames = [...frames].sort((x, y) => x - y);
        } else params.pick = pick;
        const started = await b.tasks.start(p, { media: id, kind: 'frames', params }, 'agent', link(extra));
        const t = await b.tasks.wait(started.taskId, wait_seconds * 1000, extra.signal);
        const taskInfo = taskView(t);
        if (t.state !== 'done' || !t.result) return textResult(taskInfo);
        const detail = JSON.parse(await readFile(t.result.file, 'utf8')) as FramesDetail;
        const answer = {
          ...taskInfo,
          range: `${id}@${detail.range.at}`,
          frames: detail.frames.slice(0, MAX_LISTED_FRAMES).map((f) => ({
            at: `${id}@${f.at}`,
            ...(f.reason && { reason: f.reason }),
            ...(f.image && { image: f.image }),
            ...(f.parts && { moving_parts: f.parts }),
          })),
          ...(detail.frames.length > MAX_LISTED_FRAMES && { frames_not_listed: detail.frames.length - MAX_LISTED_FRAMES }),
          ...(detail.dropped?.length && { dropped_near_duplicates: detail.dropped.map((d) => `${id}@${d.at}`) }),
          ...(detail.regions && { regions: detail.regions, changed: detail.changed }),
          images: detail.images.map((i) => ({ name: i.name, file: t.result!.files[i.name], width: i.width, height: i.height, tokens: i.tokens })),
          about: detail.about,
          next: include_images
            ? 'The pictures follow, in the order of images. Frame addresses in them are the ones listed here.'
            : 'The pictures are at images[].file.',
        };
        return await withImages(answer, include_images ? detail.images.map((i) => t.result!.files[i.name]!) : []);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'aulve_compare',
    {
      title: 'Compare with a replica',
      description: [
        'Compare an original (media) with its replica (other): frames are matched by time (replica time = original time + offset_ms, so different frame rates line up), and each pair gets SSIM (1: identical) and the share of the picture that differs.',
        'A frame differs when SSIM is below threshold (0.9) or at least 0.5% of the picture differs. Returns the stretches that differ (worst first, with the frame addresses of both), the regions that differ (boxes in the original\'s pixels), and pictures: rows of original | replica | difference at the worst moments and evenly between them.',
        'These are measurements, not a verdict: whether a difference matters depends on the brief (keep annotations must not change; elsewhere a difference may be intended).',
      ].join(' '),
      inputSchema: {
        media: z.string().optional().describe('The original\'s media id; defaults to the media open in the app'),
        other: z.string().describe('The replica\'s media id (import it first with aulve_import_media)'),
        range: z.string().optional().describe('Frame range of the original to compare, e.g. "02s..04s" or "@shot2"; defaults to all of it'),
        offset_ms: z.number().optional().describe('Replica time minus original time, in ms (default 0: both start together)'),
        other_start: z.string().optional().describe('Instead of offset_ms: the replica frame that matches the start of range (or the original\'s first frame), e.g. "00s00f"'),
        count: z.number().int().min(1).max(12).default(6).describe('Rows of pictures'),
        threshold: z.number().gt(0).max(1).default(0.9).describe('SSIM below this makes a frame differ'),
        include_images: z.boolean().default(true),
        wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(30),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ media, other, range, offset_ms, other_start, count, threshold, include_images, wait_seconds }, extra) => {
      try {
        const p = requireProject();
        const id = requireMedia(p, media);
        const otherId = requireMedia(p, other);
        if (otherId === id) throw new AulveError('E_BAD_COMPARE', 'media and other are the same media', 'Pass the replica\'s media id as other.');
        const params: Record<string, unknown> = { other: otherId, count, threshold, label: `${id}@` };
        const tl = await timelineOf(p, id);
        let startSeconds = 0;
        if (range) {
          const markers = await b.markers(p, id);
          const ctx = markers ? { timeline: tl, markers } : { timeline: tl };
          const r = resolveAddress(range, { media: ctx, mediaById: { [id]: ctx } });
          params.start = r.start;
          params.end = r.end;
          startSeconds = frameSeconds(tl, r.start);
        }
        if (other_start !== undefined) {
          if (offset_ms !== undefined) throw new AulveError('E_BAD_COMPARE', 'Give offset_ms or other_start, not both');
          const otl = await timelineOf(p, otherId);
          const markers = await b.markers(p, otherId);
          const ctx = markers ? { timeline: otl, markers } : { timeline: otl };
          const r = resolveAddress(other_start, { media: ctx, mediaById: { [otherId]: ctx } });
          params.offsetMs = Math.round((frameSeconds(otl, r.start) - startSeconds) * 1e6) / 1e3;
        } else if (offset_ms !== undefined) params.offsetMs = offset_ms;
        const started = await b.tasks.start(p, { media: id, kind: 'compare', params }, 'agent', link(extra));
        const t = await b.tasks.wait(started.taskId, wait_seconds * 1000, extra.signal);
        const { params: _resolved, ...taskInfo } = taskView(t); // the resolved params carry file paths
        if (t.state !== 'done' || !t.result) return textResult({ ...taskInfo, params });
        const detail = JSON.parse(await readFile(t.result.file, 'utf8')) as CompareDetail;
        const s = t.result.summary as { differing?: number; unmatched?: number; shapeMismatch?: boolean; worst?: string; worstOther?: string; ssimMin?: number };
        const notes: string[] = [];
        if (!s.differing) notes.push('No compared frame differs: the replica matches the original here (by these measures).');
        else notes.push(`${detail.segments.length} stretch(es) differ; the most different is listed first. Look at the pictures and regions, then decide with the brief whether the difference is intended.`);
        if (s.unmatched) notes.push(`${s.unmatched} compared frame(s) of the original have no replica frame at that time: check offset_ms or other_start, or the range.`);
        if (s.shapeMismatch) notes.push('The two have different shapes; the replica was scaled to the original\'s size.');
        const answer = {
          ...taskInfo,
          params,
          range: `${id}@${detail.range.at}`,
          segments: detail.segments.map((g) => ({ at: g.at, other_at: g.otherAt, ssim_min: g.ssimMin, area_max: g.areaMax })),
          regions: detail.regions,
          rows: detail.rows.map((r) => ({ at: `${id}@${r.at}`, other_at: `${otherId}@${r.otherAt}`, ssim: r.ssim, reason: r.reason, image: r.image })),
          images: detail.images.map((i) => ({ name: i.name, file: t.result!.files[i.name], width: i.width, height: i.height, tokens: i.tokens })),
          about: detail.about,
          next: notes.join(' '),
        };
        return await withImages(answer, include_images ? detail.images.map((i) => t.result!.files[i.name]!) : []);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'aulve_track',
    {
      title: 'Track a region and fit easings',
      description: [
        'Follow one region through a range of frames and fit easing curves to how it moves. Give the region as a box on the first frame of the range (x, y, w, h: 0-1 of the picture, like annotations), or as the id of a region annotation (its box and its frames).',
        'Measured, per frame: the box and centre in the picture\'s pixels, the timestamp, and a confidence (match score; low when much of the box is outside the picture; tracking stops where the region is lost: no recovery after occlusion). Fitted, per move of each property (centre x, centre y, width, height): linear, the CSS presets, a free cubic-bezier and a damped spring, with their errors in px and the simplest one about as good as the best suggested.',
        'Fits are models, not the animation\'s real parameters: several curves can fit about equally well; choose with the pictures (the path, and each property over time) and the brief. Nothing is detected automatically: the box says what to follow.',
      ].join(' '),
      inputSchema: {
        media: z.string().optional().describe('Media id; defaults to the annotation\'s media, then to the media open in the app'),
        annotation: z.string().optional().describe('Id of a region annotation (e.g. "a-0003"): track its box from its frame (over its range, or to the end of the media)'),
        box: z
          .object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().gt(0).max(1), h: z.number().gt(0).max(1) })
          .optional()
          .describe('The region on the first frame of range, 0-1 of the picture; draw it a little larger than the element so its edges are inside'),
        range: z.string().optional().describe('Frames to track, e.g. "00s15f..02s00f" or "@shot2"; defaults to the annotation\'s frames, or all of the media'),
        fit: z.boolean().default(true).describe('Fit easings to the moves'),
        include_images: z.boolean().default(true),
        wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(30),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ media, annotation, box, range, fit, include_images, wait_seconds }, extra) => {
      try {
        const p = requireProject();
        let region = box;
        let annotated: Annotation | undefined;
        if (annotation !== undefined) {
          annotated = (await listAnnotations(p)).find((a) => a.id === annotation);
          if (!annotated) throw new AulveError('E_UNKNOWN_ANNOTATION', `No annotation "${annotation}"`, 'aulve_list_annotations lists them.');
          const g = annotated.geometry;
          if (annotated.kind !== 'region' || !g || g.x === undefined || g.y === undefined || g.w === undefined || g.h === undefined) {
            throw new AulveError('E_BAD_TRACK', `Annotation ${annotation} is a ${annotated.kind}, not a region`, 'Track a region annotation, or pass box.');
          }
          if (box) throw new AulveError('E_BAD_TRACK', 'Give annotation or box, not both');
          region = { x: g.x, y: g.y, w: g.w, h: g.h };
        }
        if (!region) throw new AulveError('E_BAD_TRACK', 'track needs a box or a region annotation', 'Pass box {x, y, w, h} (0-1 of the picture) on the first frame of range.');
        const id = requireMedia(p, media ?? annotated?.media);
        if (annotated && annotated.media !== id) throw new AulveError('E_BAD_TRACK', `Annotation ${annotated.id} is on ${annotated.media}, not ${id}`);
        const tl = await timelineOf(p, id);
        let start = 0;
        let end = tl.count - 1;
        if (range) {
          const markers = await b.markers(p, id);
          const ctx = markers ? { timeline: tl, markers } : { timeline: tl };
          const r = resolveAddress(range, { media: ctx, mediaById: { [id]: ctx } });
          [start, end] = [r.start, r.end];
        } else if (annotated) {
          const r = resolveAnnotationAt(annotated.at, annotated.media, tl);
          [start, end] = r.end > r.start ? [r.start, r.end] : [r.start, Math.min(tl.count - 1, r.start + MAX_TRACK_FRAMES - 1)];
        }
        if (end - start + 1 > MAX_TRACK_FRAMES) end = start + MAX_TRACK_FRAMES - 1;
        const params = { box: [region.x, region.y, region.w, region.h], start, end, fit, label: `${id}@` };
        const started = await b.tasks.start(p, { media: id, kind: 'track', params }, 'agent', link(extra));
        const t = await b.tasks.wait(started.taskId, wait_seconds * 1000, extra.signal);
        const taskInfo = taskView(t);
        if (t.state !== 'done' || !t.result) return textResult(taskInfo);
        const detail = JSON.parse(await readFile(t.result.file, 'utf8')) as TrackDetail;
        const rows = detail.measured.frames;
        const first = rows[0]!;
        const last = rows[rows.length - 1]!;
        const low = rows.filter((r) => r.state === 'low').length;
        const moves = Object.entries(detail.fitted.properties).flatMap(([property, list]) =>
          list.map((m) => ({
            property,
            at: `${id}@${m.at}`,
            status: m.status,
            ...(m.from !== undefined && { from: m.from, to: m.to }),
            ...(m.suggested && { suggested: m.suggested, quality: m.quality }),
            ...(m.candidates && {
              candidates: m.candidates.slice(0, 4).map((c) => ({
                type: c.type,
                ...(c.css && { css: c.css }),
                ...(c.spring && { spring: c.spring }),
                start_ms: c.startMs,
                ...(c.durationMs !== undefined && { duration_ms: c.durationMs }),
                rms_px: c.rms,
                max_px: c.max,
              })),
            }),
            ...(m.note && { note: m.note }),
          })),
        );
        const notes: string[] = [];
        if (detail.measured.lost) notes.push(`The region was lost at ${id}@${detail.measured.lost.at} (it left the picture, was covered or changed); tracking stopped there. Track again from after it with a new box if needed.`);
        if (low) notes.push(`${low} frame(s) have low confidence (state "low"); moves through them are not fitted.`);
        if (!moves.length) notes.push('The region does not move or resize in this range (beyond noise).');
        else notes.push('Fits are models: compare the candidates with the curves picture and the brief; "suggested" is the simplest one about as good as the best, not the true value.');
        const answer = {
          ...taskInfo,
          range: `${id}@${detail.range.at}`,
          measured: {
            frames: detail.range.end - detail.range.start + 1,
            tracked: rows.length,
            low,
            lost: detail.measured.lost ? `${id}@${detail.measured.lost.at}` : null,
            first: { at: `${id}@${first.at}`, box_px: [first.x, first.y, first.w, first.h] },
            last: { at: `${id}@${last.at}`, box_px: [last.x, last.y, last.w, last.h] },
            picture: detail.picture,
            per_frame: `${t.result.file} (measured.frames: frame, at, ms, x, y, w, h, cx, cy, score, inside, state)`,
          },
          moves,
          images: detail.images.map((i) => ({ name: i.name, file: t.result!.files[i.name], width: i.width, height: i.height, tokens: i.tokens })),
          about: { measured: detail.measured.about, fitted: detail.fitted.about },
          next: notes.join(' '),
        };
        return await withImages(answer, include_images ? detail.images.map((i) => t.result!.files[i.name]!) : []);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'aulve_list_analysis',
    {
      title: 'List analysis results',
      description: [
        'The analysis results that already exist for a media (or for every media when media is omitted), newest first: one line each, the frames it covers, its result file (relative to the project folder), its aulve://analysis/... resource (the same bytes as the file) and its images.',
        'Read the line first; read the file or the resource only for detail. Nothing is started: run aulve_scan, aulve_audio, aulve_sync_report, aulve_edit_style, aulve_frames, aulve_compare or aulve_track for what is missing.',
      ].join(' '),
      inputSchema: { media: z.string().optional().describe('Media id, e.g. "m1"; omitted: every media') },
      annotations: READ,
    },
    ({ media }) =>
      run(async () => {
        const p = requireProject();
        const id = media === undefined ? undefined : requireMedia(p, media);
        const results = await listAnalysisResults(p, id);
        return {
          results: results.map((r) => ({
            media: r.media,
            kind: r.kind,
            line: r.line,
            ...(r.range && { range: `${r.media}@${r.range.at}` }),
            ...(r.other && { replica: r.other }),
            file: r.file,
            uri: r.uri,
            images: Object.values(r.images),
            version: r.version,
          })),
          next: results.length
            ? 'For detail read the file or uri of a result (the summary comes first in the file).'
            : 'Nothing has been analysed yet: aulve_scan and aulve_audio are the usual first steps.',
        };
      }),
  );

  // The result files themselves, byte for byte: what an agent reads from the project folder.
  server.registerResource(
    'analysis',
    new ResourceTemplate('aulve://analysis/{media}/{fingerprint}/{name}', {
      list: async () => {
        const p = b.project();
        if (!p) return { resources: [] };
        return {
          resources: (await listAnalysisResults(p)).map((r) => ({ uri: r.uri, name: `${r.media} ${r.stem}`, description: r.line, mimeType: 'application/json' })),
        };
      },
    }),
    { title: 'Analysis result', description: 'An analysis result file (JSON, summary first) or one of its images, as stored in the project folder.' },
    async (uri, vars) => {
      const p = requireProject();
      const one = (v: string | string[] | undefined) => decodeURIComponent(String(Array.isArray(v) ? v[0] : (v ?? '')));
      const file = analysisResourceFile(p, one(vars.media), one(vars.fingerprint), one(vars.name));
      const bytes = await readFile(file).catch(() => {
        throw new AulveError('E_ANALYSIS_NOT_FOUND', `No analysis file ${uri.href}`, 'aulve_list_analysis lists the results and their uris.');
      });
      if (file.endsWith('.json')) return { contents: [{ uri: uri.href, mimeType: 'application/json', text: bytes.toString('utf8') }] };
      return { contents: [{ uri: uri.href, mimeType: file.endsWith('.png') ? 'image/png' : 'image/jpeg', blob: bytes.toString('base64') }] };
    },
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
              kind: z.enum(INTERP_ELEMENT_KINDS).optional().describe('Leave out for a plain span or moment: an "at" range becomes range, a single address marker'),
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
          const view = feedbackView(p.dir, await getBrief(p, id), await getInterpretation(p, id, storeOptions(p)));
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
/** Markers aulve_scan and aulve_audio list in their answers (the result file has all of them). */
const MAX_LISTED_MARKERS = 80;
/** Flagged and ambiguous events aulve_sync_report lists. */
const MAX_LISTED_EVENTS = 40;
/** Frames aulve_frames lists (a diff covers up to 600). */
const MAX_LISTED_FRAMES = 60;
/** The engine's track follows at most this many frames (analyses/track.py MAX_FRAMES). */
const MAX_TRACK_FRAMES = 1800;

/** The parts of a track result (engine/src/aulve_engine/analyses/track.py) aulve_track answers with. */
interface TrackDetail {
  range: { start: number; end: number; at: string };
  picture: { width: number; height: number };
  measured: {
    frames: Array<{ frame: number; at: string; x: number; y: number; w: number; h: number; state: string }>;
    lost: { at: string } | null;
    about: string;
  };
  fitted: {
    properties: Record<
      string,
      Array<{
        at: string;
        status: string;
        from?: number;
        to?: number;
        suggested?: string;
        quality?: string;
        note?: string;
        candidates?: Array<{ type: string; css?: string; spring?: Record<string, number>; startMs: number; durationMs?: number; rms: number; max: number }>;
      }>
    >;
    about: string;
  };
  images: Array<{ name: string; width: number; height: number; tokens: number }>;
}

/** The parts of a compare result (engine/src/aulve_engine/analyses/compare.py) aulve_compare answers with. */
interface CompareDetail {
  range: { at: string };
  segments: Array<{ at: string; otherAt: string; ssimMin: number; areaMax: number }>;
  regions: unknown[];
  rows: Array<{ at: string; otherAt: string; ssim: number; reason: string; image: string }>;
  images: Array<{ name: string; width: number; height: number; tokens: number }>;
  about: string;
}

/** The parts of a frames result (engine/src/aulve_engine/analyses/frames.py) aulve_frames answers with. */
interface FramesDetail {
  range: { at: string };
  frames: Array<{ frame: number; at: string; reason?: string; image?: string; parts?: unknown[] }>;
  dropped?: Array<{ at: string }>;
  regions?: unknown[];
  changed?: number;
  images: Array<{ name: string; width: number; height: number; tokens: number }>;
  about: string;
}

/** A task as the agent sees it, with what to do next. */
export function taskView(t: AnalysisTask) {
  const next =
    t.state === 'done'
      ? 'The summary is above; read result.file for the detail.'
      : t.state === 'failed'
        ? (t.error?.hint ?? 'See the error; the person can check the engine log in Aulve.')
        : t.state === 'cancelled'
          ? 'It was cancelled (by you or the person). Starting it again continues from where it stopped when the analysis supports that.'
          : `Still ${t.state}. Call aulve_task_status with this task_id and wait_seconds (up to ${MAX_WAIT_SECONDS}) to wait for it.`;
  return {
    task_id: t.taskId,
    kind: t.kind,
    title: t.title,
    media: t.meta.media ?? null,
    started_by: t.meta.source ?? null,
    params: t.params,
    state: t.state,
    progress: t.progress.fraction === null ? null : Math.round(t.progress.fraction * 1000) / 10,
    progress_message: t.progress.message,
    from_cache: t.cached,
    ...(t.result && { result: t.result }),
    ...(t.error && { error: t.error }),
    next,
  };
}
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
  confirmed: (n) => `The person confirmed revision ${n}. Go ahead; where a question is unanswered, follow your assumptions. When the work is finished, tell the person in the chat; they mark the brief done in Aulve.`,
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
