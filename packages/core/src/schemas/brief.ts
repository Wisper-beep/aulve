import { z } from 'zod';
import { AnnotationIdSchema, TagSchema } from './annotation.js';
import { IdSchema } from './project.js';

/**
 * Briefs (docs/01-DESIGN.md section 6.3): `briefs/b-0001.brief.json`, one per
 * request to an agent. Harness-independent: any agent that reads files can act
 * on one. Times are frame addresses; each source also carries its frame range
 * and seconds so an agent does not have to resolve addresses itself.
 */
export const BRIEF_SCHEMA_ID = 'aulve.brief/1';
export const BRIEFS_DIR = 'briefs';

export const BRIEF_GOALS = ['replicate', 'adapt', 'analyze', 'sync', 'fix', 'generate'] as const;
export type BriefGoal = (typeof BRIEF_GOALS)[number];

/** draft -> sent (handed to an agent) -> interpreted (agent wrote back) -> confirmed (human) -> done. */
export const BRIEF_STATUSES = ['draft', 'sent', 'interpreted', 'confirmed', 'done'] as const;
export type BriefStatus = (typeof BRIEF_STATUSES)[number];

/**
 * Status changes a person makes on a brief directly: hand a draft to an agent,
 * mark it done (from any state), reopen a done brief. `interpreted` and
 * `confirmed`, and the way back to `sent` after a response, come only from the
 * interpretation flow; editing `status` in a brief file changes nothing.
 */
export function canChangeBriefStatus(from: BriefStatus, to: BriefStatus): boolean {
  if (from === to || to === 'done') return true;
  if (from === 'done') return to === 'sent' || to === 'draft';
  return from === 'draft' && to === 'sent';
}

/** Fields of a brief file that only Aulve changes; edits made to them outside Aulve are undone. */
export const BRIEF_OWNED_FIELDS = ['status', 'sent_at', 'skip_confirmation'] as const;

/** Why an agent may not change the project for a brief yet, or null when it may. */
export type BriefGateBlock = 'draft' | 'not-confirmed' | 'done';

/**
 * Whether Aulve's tools that change the project (set parameters, make a piece, render) may act for
 * a brief: once the person confirmed the agent's interpretation, or, for a brief marked
 * `skip_confirmation`, once it was handed over. Drafts and briefs marked done never.
 */
export function briefGate(brief: { status: BriefStatus; skip_confirmation?: boolean | undefined }): BriefGateBlock | null {
  if (brief.status === 'draft') return 'draft';
  if (brief.status === 'done') return 'done';
  if (brief.status === 'confirmed' || brief.skip_confirmation === true) return null;
  return 'not-confirmed';
}

export const BriefIdSchema = z.string().regex(/^b-\d{4,}$/, 'brief ids look like b-0001');

const isoTime = z.iso.datetime({ offset: true });

export const BriefSourceSchema = z.looseObject({
  media: IdSchema,
  /** Canonical frame address in that media (`01s00f..02s00f` or `01s00f`). */
  range: z.string().min(1),
  /** First and last frame, inclusive (filled in by Aulve). */
  frames: z.tuple([z.number().int().min(0), z.number().int().min(0)]).optional(),
  /** Start and end in seconds from the first frame; the end is exclusive (filled in by Aulve). */
  time: z.tuple([z.number().min(0), z.number().min(0)]).optional(),
});
export type BriefSource = z.infer<typeof BriefSourceSchema>;

export const BriefTargetSchema = z.looseObject({
  template: z.string().optional(),
  range: z.string().optional(),
});

/**
 * An analysis result attached to a brief (docs/01-DESIGN.md section 6.3): a one-line summary, then
 * where the result is, pinned to the version that existed when the brief was sent. Cache files carry
 * their versions in their names (`scan.v1.json`), so a later analysis writes a new file and this one
 * stays; `sha256` tells whether the file is still the one that was sent.
 */
export const AnalysisRefSchema = z.looseObject({
  /** The analysis: scan, audio, sync, frames, compare, track. */
  kind: z.string().regex(/^[a-z][a-z0-9.]*$/),
  media: IdSchema,
  /** The request it answers: the kind, plus a hash of its parameters when they are not the defaults. */
  stem: z.string().min(1),
  /** One line, written by Aulve when the brief was sent (scoped to the brief's range where it helps). */
  summary: z.string().max(2000),
  /** The frames it covers when not the whole media (canonical frame address). */
  range: z.string().optional(),
  /** The result file, relative to the project folder (forward slashes). */
  file: z.string().min(1),
  /** The same file through the MCP server. */
  uri: z.string().min(1),
  /** Images that come with it, relative to the project folder. */
  images: z.array(z.string().min(1)).default([]),
  fingerprint: z.string().min(1),
  version: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type AnalysisRef = z.infer<typeof AnalysisRefSchema>;

/** Analysis results to attach, by result file (relative to the project folder); Aulve pins them. */
const analysisPicks = z.array(z.string().min(1).max(400)).max(50);

export const PreferenceSchema = z.looseObject({
  choice: AnnotationIdSchema,
  chose: z.string().min(1),
  over: z.array(z.string().min(1)).default([]),
  why: z.string().optional(),
});

const lines = z.array(z.string().trim().min(1).max(2000)).max(50);

function checkLists(b: { focus?: string[]; avoid?: string[]; annotations?: string[]; keep?: string[] }, ctx: z.RefinementCtx): void {
  const avoid = new Set(b.avoid ?? []);
  for (const tag of b.focus ?? []) if (avoid.has(tag)) ctx.addIssue({ code: 'custom', message: `"${tag}" is in both focus and avoid`, path: ['avoid'] });
  const keep = new Set(b.keep ?? []);
  for (const id of b.annotations ?? []) if (keep.has(id)) ctx.addIssue({ code: 'custom', message: `${id} is in both annotations and keep`, path: ['keep'] });
}

export const BriefSchema = z
  .looseObject({
    schema: z.literal(BRIEF_SCHEMA_ID),
    id: BriefIdSchema,
    title: z.string().trim().min(1).max(200),
    goal: z.enum(BRIEF_GOALS),
    sources: z.array(BriefSourceSchema).max(20).default([]),
    target: BriefTargetSchema.optional(),
    /** What the person wants, in their own words. */
    intent: z.string().max(20000).default(''),
    focus: z.array(TagSchema).max(32).default([]),
    avoid: z.array(TagSchema).max(32).default([]),
    /** Annotations to act on. */
    annotations: z.array(AnnotationIdSchema).max(500).default([]),
    /** Annotations marking what must not change. */
    keep: z.array(AnnotationIdSchema).max(500).default([]),
    preferences: z.array(PreferenceSchema).default([]),
    references: z.array(z.string().min(1)).default([]),
    /** Analysis results attached when the brief was sent: summary, then where the result is. */
    // Older files may hold the placeholder object of earlier versions: read as none.
    analysis: z.preprocess((v) => (Array.isArray(v) ? v : undefined), z.array(AnalysisRefSchema).max(50).default([])),
    /** Soft acceptance checks. */
    acceptance: lines.default([]),
    status: z.enum(BRIEF_STATUSES),
    /** A small change: the agent may act once the brief is handed over, without a confirmed interpretation. */
    skip_confirmation: z.boolean().optional(),
    created_at: isoTime,
    updated_at: isoTime.optional(),
    sent_at: isoTime.optional(),
  })
  .superRefine(checkLists);
export type Brief = z.infer<typeof BriefSchema>;

const newSource = z.strictObject({ media: IdSchema, range: z.string().min(1) });

/** What the composer (or an agent) supplies; the store assigns id, times and resolves sources. */
export const NewBriefSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    goal: z.enum(BRIEF_GOALS),
    sources: z.array(newSource).max(20).default([]),
    target: BriefTargetSchema.optional(),
    intent: z.string().max(20000).default(''),
    focus: z.array(TagSchema).max(32).default([]),
    avoid: z.array(TagSchema).max(32).default([]),
    annotations: z.array(AnnotationIdSchema).max(500).default([]),
    keep: z.array(AnnotationIdSchema).max(500).default([]),
    references: z.array(z.string().min(1)).default([]),
    /** Result files to attach (Aulve pins them and writes their summaries). */
    analysis: analysisPicks.default([]),
    acceptance: lines.default([]),
    skip_confirmation: z.boolean().optional(),
  })
  .superRefine(checkLists);
export type NewBrief = z.input<typeof NewBriefSchema>;

export const BriefPatchSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    goal: z.enum(BRIEF_GOALS).optional(),
    sources: z.array(newSource).max(20).optional(),
    target: BriefTargetSchema.optional(),
    intent: z.string().max(20000).optional(),
    focus: z.array(TagSchema).max(32).optional(),
    avoid: z.array(TagSchema).max(32).optional(),
    annotations: z.array(AnnotationIdSchema).max(500).optional(),
    keep: z.array(AnnotationIdSchema).max(500).optional(),
    references: z.array(z.string().min(1)).optional(),
    analysis: analysisPicks.optional(),
    acceptance: lines.optional(),
    status: z.enum(BRIEF_STATUSES).optional(),
    skip_confirmation: z.boolean().optional(),
  })
  .superRefine(checkLists);
export type BriefPatch = z.input<typeof BriefPatchSchema>;

export function briefFileName(id: string): string {
  return `${id}.brief.json`;
}

/** `b-0001` -> 1; `null` for anything else. */
export function briefNumber(id: string): number | null {
  const m = /^b-(\d{4,})$/.exec(id);
  return m ? Number(m[1]) : null;
}

export function formatBriefId(n: number): string {
  return `b-${String(n).padStart(4, '0')}`;
}

export function briefJsonSchema(): unknown {
  return z.toJSONSchema(BriefSchema, { io: 'input' });
}

export interface GuidanceOptions {
  language: 'zh-CN' | 'en';
  /** Absolute project folder. */
  projectDir: string;
  /** Brief path relative to the project folder, with forward slashes. */
  briefPath: string;
  /** Set while the app's MCP server is running: mention its tools. */
  mcpUrl?: string;
}

/**
 * The short text handed to a harness with a brief (copied to the clipboard):
 * where the brief is, how to read its frame addresses, and to state an
 * understanding before acting.
 */
export function briefGuidance(brief: Brief, o: GuidanceOptions): string {
  const first = brief.sources[0];
  const example = first ? `${first.media}@${first.range}` : 'm1@01s00f..02s00f';
  // Same names as interpretationFileName / interpretationErrorFileName (interpretation.ts imports this module).
  const interp = `interpretations/${brief.id}.interp.json`;
  const errorFile = `interpretations/${brief.id}.interp.error.json`;
  const direct = brief.skip_confirmation === true;
  if (o.language === 'zh-CN') {
    const fileNote = `Aulve 打开时会把它当作新的一版（补全帧号、更新状态）。写完后再读一遍这个文件：被收下时会多出 revision 和 written_at；如果出现 ${errorFile}，按里面的原因改好再写。我的回应会写进这个文件的 feedback。`;
    const fileShape = `{"schema": "aulve.interp/1", "brief": "${brief.id}", "summary": 用几句话说要改什么、保留什么, "questions": [不确定的], "assumptions": [自行决定的默认做法], "plan": [步骤], "elements": [{"kind": "range | marker | camera_path | easing | region | text | color | beat_align", "at": 帧地址, "label": 说明}]}`;
    return [
      `请处理 Aulve 需求包 ${brief.id}「${brief.title}」。`,
      '',
      `项目文件夹：${o.projectDir}`,
      `需求包：${o.briefPath}`,
      '',
      '读法：',
      `- 时间用 Aulve 帧地址，例如 \`${example}\`。\`SSsFFf\` 表示从第 SS 秒的第一帧起再数 FF 帧；\`A..B\` 含两端。sources 里另给了帧号 frames（从 0 起，含两端）和秒数 time（结束不含）。`,
      '- 媒体文件路径在 aulve.json 的 media 列表里。',
      '- 标注在 annotations/<媒体id>.annotations.json，按 id 查找；geometry 是相对画面的 0–1 坐标，原点在左上角。',
      '- keep 里的标注是不能动的部分；focus 是用户关心的方面，avoid 是明确不要的方面；intent 是用户的原话。',
      ...(brief.analysis.length
        ? [`- analysis 附了 ${brief.analysis.length} 项发出时已有的分析结果（${[...new Set(brief.analysis.map((a) => a.kind))].join('、')}）：先看每项的 summary；要细节再读 file（相对项目文件夹，是发出时的那一版，sha256 可以核对）或它的 MCP 资源 uri，images 是配套的图。这些是测量结果，要不要按它改由需求决定。`]
        : []),
      ...(o.mcpUrl ? [`- Aulve 的 MCP 服务正在运行（${o.mcpUrl}）。如果已连接，可以用 aulve_get_brief 读取需求包（附带引用的标注），用 aulve_get_selection 读取界面上当前的选区。`] : []),
      '',
      ...(direct
        ? [
            '这是小改动，不用等我确认，可以直接修改。改完后在对话里用几句话说明改了什么、哪些没动。',
            ...(o.mcpUrl ? [`- 用 Aulve 的工具改作品参数、新建作品或渲染时（aulve_set_params、aulve_create_piece、aulve_render），带上 brief: "${brief.id}"。`] : []),
          ]
        : [
            '动手之前，请先写回你的理解，等我确认后再修改：',
            ...(o.mcpUrl
              ? [
                  '- 如果已连接 Aulve 的 MCP 服务：用 aulve_write_interpretation 写回。summary 用几句话说要改什么、保留什么；不确定的写进 questions，自行决定的默认做法写进 assumptions，步骤写进 plan，涉及具体时间的写进 elements（带帧地址，会画在时间轴上）。然后用 aulve_get_interpretation_feedback 读取我的确认、回答或修改意见（可以用 wait_seconds 等待）。',
                  `- 没有连接时：把理解写进 ${interp}，格式是 ${fileShape}，和 MCP 写入效果相同。${fileNote}`,
                  `- 确认后用 Aulve 的工具改作品参数、新建作品或渲染时（aulve_set_params、aulve_create_piece、aulve_render），带上 brief: "${brief.id}"；确认之前这些工具会拒绝（E_NOT_CONFIRMED）。`,
                ]
              : [
                  `- 把理解写进 ${interp}，格式是 ${fileShape}。${fileNote}`,
                ]),
            '- 也可以只在对话里用几句话复述你的理解：要改什么、保留什么、还有哪些不确定。',
          ]),
    ].join('\n');
  }
  const fileNoteEn = `While Aulve is open it takes the file as a new revision (fills in frames, updates the status). Read the file again after writing it: once taken it has revision and written_at; if ${errorFile} appears, fix what it says and write again. My response goes into the feedback field of this file.`;
  const fileShapeEn = `{"schema": "aulve.interp/1", "brief": "${brief.id}", "summary": what you will change and keep, "questions": [open points], "assumptions": [defaults you chose], "plan": [steps], "elements": [{"kind": "range | marker | camera_path | easing | region | text | color | beat_align", "at": frame address, "label": note}]}`;
  return [
    `Please work on Aulve brief ${brief.id} "${brief.title}".`,
    '',
    `Project folder: ${o.projectDir}`,
    `Brief: ${o.briefPath}`,
    '',
    'How to read it:',
    `- Times are Aulve frame addresses such as \`${example}\`. \`SSsFFf\` means FF frames after the first frame at second SS; \`A..B\` includes both ends. Each source also gives frames (0-based, inclusive) and time in seconds (end exclusive).`,
    '- Media file paths are in the media list of aulve.json.',
    '- Annotations are in annotations/<media-id>.annotations.json, looked up by id; geometry is normalized to the picture (0-1, origin top-left).',
    '- Annotations listed in keep must not change; focus is what the person cares about, avoid what they do not want; intent is in their own words.',
    ...(brief.analysis.length
      ? [`- analysis attaches ${brief.analysis.length} analysis result(s) that existed when the brief was sent (${[...new Set(brief.analysis.map((a) => a.kind))].join(', ')}): read each summary first; for detail read its file (relative to the project folder, the version sent; sha256 lets you check it) or its MCP resource uri; images are the pictures that come with it. They are measurements: whether to act on them is up to the brief.`]
      : []),
    ...(o.mcpUrl ? [`- The Aulve MCP server is running (${o.mcpUrl}). If you are connected, aulve_get_brief reads the brief with the annotations it refers to, and aulve_get_selection reads what is selected in the app.`] : []),
    '',
    ...(direct
      ? [
          'This is a small change: no need to wait for my confirmation, you may make it now. Afterwards tell me in the chat in a few sentences what you changed and what you left alone.',
          ...(o.mcpUrl ? [`- When you change a piece's parameters, make a piece or render with the Aulve tools (aulve_set_params, aulve_create_piece, aulve_render), pass brief: "${brief.id}".`] : []),
        ]
      : [
          'Before changing anything, write your understanding back and wait for my confirmation before making changes:',
          ...(o.mcpUrl
            ? [
                '- If you are connected to the Aulve MCP server: use aulve_write_interpretation. A few sentences in summary on what you will change and what you will keep; open points in questions, defaults you chose in assumptions, steps in plan, and anything tied to a time in elements (with frame addresses; they are drawn on the timeline). Then read my confirmation, answers or requested changes with aulve_get_interpretation_feedback (wait_seconds lets you wait).',
                `- If you are not connected: write it to ${interp} as ${fileShapeEn}; it means the same as the MCP tool. ${fileNoteEn}`,
                `- Once confirmed, pass brief: "${brief.id}" when you change a piece's parameters, make a piece or render with the Aulve tools (aulve_set_params, aulve_create_piece, aulve_render); before that they refuse (E_NOT_CONFIRMED).`,
              ]
            : [
                `- Write it to ${interp} as ${fileShapeEn}. ${fileNoteEn}`,
              ]),
          '- Or just restate your understanding in the chat in a few sentences: what you will change, what you will keep, and what is unclear.',
        ]),
  ].join('\n');
}
