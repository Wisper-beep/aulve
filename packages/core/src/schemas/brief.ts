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
    /** Paths of analysis artifacts (M2). */
    analysis: z.looseObject({}).optional(),
    /** Soft acceptance checks. */
    acceptance: lines.default([]),
    status: z.enum(BRIEF_STATUSES),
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
    acceptance: lines.default([]),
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
    acceptance: lines.optional(),
    status: z.enum(BRIEF_STATUSES).optional(),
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
  if (o.language === 'zh-CN') {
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
      ...(o.mcpUrl ? [`- Aulve 的 MCP 服务正在运行（${o.mcpUrl}）。如果已连接，可以用 aulve_get_brief 读取需求包（附带引用的标注），用 aulve_get_selection 读取界面上当前的选区。`] : []),
      '',
      ...(o.mcpUrl
        ? [
            '动手之前，如果已连接 Aulve 的 MCP 服务，请用 aulve_write_interpretation 写回你的理解：summary 用几句话说要改什么、保留什么；不确定的写进 questions，自行决定的默认做法写进 assumptions，步骤写进 plan，涉及具体时间的写进 elements（带帧地址，会画在时间轴上）。然后用 aulve_get_interpretation_feedback 读取我的确认、回答或修改意见（可以用 wait_seconds 等待），确认后再修改。',
            '如果没有连接，请先用几句话复述你的理解：要改什么、保留什么、还有哪些不确定。等我确认后再修改。',
          ]
        : ['动手之前，请先用几句话复述你的理解：要改什么、保留什么、还有哪些不确定。等我确认后再修改。']),
    ].join('\n');
  }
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
    ...(o.mcpUrl ? [`- The Aulve MCP server is running (${o.mcpUrl}). If you are connected, aulve_get_brief reads the brief with the annotations it refers to, and aulve_get_selection reads what is selected in the app.`] : []),
    '',
    ...(o.mcpUrl
      ? [
          'Before changing anything, if you are connected to the Aulve MCP server, write your understanding back with aulve_write_interpretation: a few sentences in summary on what you will change and what you will keep; open points in questions, defaults you chose in assumptions, steps in plan, and anything tied to a time in elements (with frame addresses; they are drawn on the timeline). Then read my confirmation, answers or requested changes with aulve_get_interpretation_feedback (wait_seconds lets you wait), and make changes only once I have confirmed.',
          'If you are not connected, restate your understanding in a few sentences: what you will change, what you will keep, and what is unclear. Wait for my confirmation before making changes.',
        ]
      : ['Before changing anything, restate your understanding in a few sentences: what you will change, what you will keep, and what is unclear. Wait for my confirmation before making changes.']),
  ].join('\n');
}
