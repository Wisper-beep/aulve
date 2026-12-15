/**
 * How one MCP call (call-log.ts) goes into the run log and into the activity history
 * (docs/01-DESIGN.md section 8.5). The run log gets the technical view: at the standard detail the
 * arguments keep ids, addresses, numbers and switches, and free text is replaced by its length (a
 * brief's intent or an interpretation's wording stays in the project, not in the log); detailed
 * logs keep everything, redacted and cut. The activity history gets the business view: who did
 * what to which object. Plain Node.
 */
import type { McpCallEntry } from '../mcp/call-log.js';
import type { ActivityInput, ActivityTarget } from './activity.js';

/** Argument names that hold someone's wording. */
const FREE_TEXT = new Set([
  'text',
  'summary',
  'intent',
  'goal',
  'note',
  'notes',
  'title',
  'label',
  'question',
  'questions',
  'answer',
  'answers',
  'comment',
  'message',
  'description',
  'body',
  'assumptions',
  'plan',
  'reason',
]);
/** Ids, frame addresses, enum values, numbers as text: ASCII without spaces. */
const TOKEN = /^[A-Za-z0-9_@.:+\-/\\#=,~%]*$/;
const MAX_ITEMS = 20;

function shape(value: unknown, key?: string): unknown {
  const free = key !== undefined && FREE_TEXT.has(key);
  if (typeof value === 'string') return !free && value.length <= 80 && TOKEN.test(value) ? value : `[text ${value.length}]`;
  if (Array.isArray(value)) {
    if (free) return `[${value.length} items]`;
    const out = value.slice(0, MAX_ITEMS).map((v) => shape(v));
    return value.length > MAX_ITEMS ? [...out, `[${value.length - MAX_ITEMS} more]`] : out;
  }
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v, k)]));
  return value;
}

/** Arguments with free text replaced by its length (the standard detail of the run log). */
export function argsForLog(args: unknown): unknown {
  return shape(args);
}

/** The fields of a run log entry for an MCP call. */
export function mcpLogFields(e: McpCallEntry, verbose: boolean): Record<string, unknown> {
  if (verbose) return { ...e };
  const { args, result, ...rest } = e;
  const out: Record<string, unknown> = { ...rest };
  if (args !== undefined) out.args = argsForLog(args);
  if (result !== undefined) {
    const r = result as { content?: unknown[] };
    // Tool answers: the kind and size of each part, not the text.
    out.result = Array.isArray(r.content) ? { content: r.content.map((c) => Object.fromEntries(Object.entries(c as object).filter(([k]) => k !== 'text'))) } : result;
  }
  return out;
}

/** Tools that start an analysis task: the task's own entry is the record (when one was started). */
export const ANALYSIS_TOOLS = new Set(['aulve_scan', 'aulve_audio', 'aulve_sync_report', 'aulve_edit_style', 'aulve_frames', 'aulve_compare', 'aulve_track']);

/** The activity of each tool; null: not an operation of its own (a lookup, or covered by the task). */
const TOOL_ACTIONS: Record<string, string | null> = {
  aulve_project_info: 'project.read',
  aulve_list_media: 'media.list',
  aulve_import_media: 'media.import',
  aulve_get_selection: 'selection.read',
  aulve_resolve_address: null,
  aulve_list_annotations: 'annotation.list',
  aulve_add_annotation: 'annotation.add',
  aulve_probe: 'media.probe',
  aulve_task_status: null,
  aulve_cancel_task: null,
  aulve_list_analysis: 'analysis.list',
  aulve_list_briefs: 'brief.list',
  aulve_get_brief: 'brief.read',
  aulve_get_active_brief: 'brief.read',
  aulve_write_interpretation: 'interpretation.write',
  aulve_get_interpretation_feedback: 'feedback.read',
};

const str = (v: unknown) => (typeof v === 'string' && v.length <= 80 && TOKEN.test(v) ? v : undefined);

function targetOf(args: unknown): ActivityTarget | undefined {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const t: ActivityTarget = {};
  const media = str(a.media);
  const other = str(a.other);
  const brief = str(a.brief);
  const annotation = str(a.annotation);
  const task = str(a.task_id);
  const at = str(a.range) ?? str(a.at);
  if (media) t.media = media;
  if (other) t.other = other;
  if (brief) t.brief = brief;
  // aulve_get_brief names the brief `id`.
  const id = str(a.id);
  if (id && /^b-\d+$/.test(id) && !t.brief) t.brief = id;
  if (annotation) t.annotation = annotation;
  const piece = str(a.piece);
  if (piece) t.piece = piece;
  if (task) t.task = task;
  if (at) t.at = at;
  if (Array.isArray(a.paths)) t.count = a.paths.length;
  return Object.keys(t).length > 0 ? t : undefined;
}

/**
 * The activity of an MCP call, or null when it is not one (lists of tools, notifications, lookups).
 * `analysisTool` calls are recorded only when no task was started for them (a refused request).
 */
export function mcpActivity(e: McpCallEntry): { input: ActivityInput; analysisTool: boolean; once?: string } | null {
  const actor = { kind: 'agent' as const, ...(e.client && { client: e.client }) };
  const outcome = {
    result: e.ok ? ('ok' as const) : ('error' as const),
    ...(e.error && { error: { code: e.error.code } }),
    ...(e.rpcId !== undefined && { request: e.rpcId }),
  };
  if (e.kind === 'initialize') {
    if (!e.client) return null;
    return { input: { actor, via: 'mcp', action: 'agent.connect', ...outcome }, analysisTool: false, once: `connect:${e.client.name}@${e.client.version ?? ''}` };
  }
  if (e.kind === 'resource') {
    const m = /^aulve:\/\/analysis\/([^/]+)\/([^/]+)\/([^/?#]+)/.exec(e.uri ?? '');
    const target: ActivityTarget = m ? { media: m[1]!, file: `analysis/${m[1]}/${m[2]}/${m[3]}` } : { file: e.uri ?? '' };
    return { input: { actor, via: 'mcp', action: m ? 'analysis.read' : 'resource.read', target, ...outcome }, analysisTool: false };
  }
  if (e.kind !== 'tool' || !e.tool) return null;
  const analysisTool = ANALYSIS_TOOLS.has(e.tool);
  const action = analysisTool ? 'analysis.request' : e.tool in TOOL_ACTIONS ? TOOL_ACTIONS[e.tool] : `tool.${e.tool}`;
  if (!action) return null;
  const target = targetOf(e.args);
  return {
    input: { actor, via: 'mcp', action, ...(target && { target }), ...outcome, ...(analysisTool && { detail: { tool: e.tool } }) },
    analysisTool,
  };
}
