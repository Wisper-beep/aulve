/**
 * The diagnostics package (docs/01-DESIGN.md section 8.5). `prepare` gathers, redacted, what helps
 * find a problem: the run log of a range (this run, the run before it, the last 24 hours or 7 days),
 * the versions and settings, a notes.md to fill in, and, unticked, the open project's activity
 * history, briefs, interpretations, annotations, analysis results and the agent's text files in
 * out/ (they hold the person's own wording). Nothing leaves the machine: the person looks through
 * the list (and any file in it) and the files they keep are written to one zip. Video files are
 * never included. Plain Node.
 */
import { randomUUID } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import { ANNOTATIONS_DIR, AulveError, BRIEFS_DIR, INTERPRETATIONS_DIR, PROJECT_MANIFEST_FILE } from '@aulve/core';
import type { ExportItem, ExportPreview, ExportRange, PreparedExport } from '../../shared/api.js';
import type { ActivityLog } from './activity.js';
import type { RunLog } from './log.js';
import { type RedactOptions, redactText, redactValue } from './redact.js';
import { zip } from './zip.js';

export const EXPORT_SCHEMA = 'aulve.diagnostics/1';
/** Text files an agent may have written in out/ (scripts, data, notes); larger ones are skipped. */
const OUT_TEXT = new Set(['.json', '.jsonl', '.md', '.txt', '.csv', '.yaml', '.yml', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.css', '.html', '.py', '.srt', '.vtt', '.ass']);
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE = new Set(['.jpg', '.jpeg', '.png']);
const MAX_ITEMS = 2000;
const PREVIEW_CHARS = 200_000;

export interface ExportFacts {
  aulve: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  arch: string;
  engine: Record<string, unknown> | null;
}

export interface ExportRequest {
  range: ExportRange;
  /** The open project, if any (its records are listed unticked). */
  projects: Array<{ dir: string; name: string }>;
  language: 'zh' | 'en';
  now?: Date;
}

const SPAN_MS: Record<'24h' | '7d', number> = { '24h': 86_400_000, '7d': 7 * 86_400_000 };

interface Staged extends ExportItem {
  data: Buffer;
}

const posix = (p: string) => p.split(/[\\/]+/).join('/');
const safe = (s: string) => s.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 40) || 'project';

async function walk(dir: string, depth = 0): Promise<string[]> {
  if (depth > 6) return [];
  let names: import('node:fs').Dirent[];
  try {
    names = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const d of names) {
    if (d.name.startsWith('.')) continue; // .partial work folders, dot files
    const full = join(dir, d.name);
    if (d.isDirectory()) out.push(...(await walk(full, depth + 1)));
    else if (d.isFile()) out.push(full);
  }
  return out;
}

export class DiagnosticExports {
  private readonly staged = new Map<string, { name: string; items: Staged[]; skipped: string[]; meta: Record<string, unknown> }>();

  constructor(
    private readonly o: {
      log: RunLog;
      activity: ActivityLog;
      facts: () => ExportFacts;
      /** The settings worth knowing (no recent project paths). */
      settings: () => Record<string, unknown>;
      /** Read when preparing (the token can change). */
      redact: () => RedactOptions;
    },
  ) {}

  async prepare(req: ExportRequest): Promise<PreparedExport> {
    const now = req.now ?? new Date();
    const redact = { ...this.o.redact(), maxString: undefined };
    const items: Staged[] = [];
    const skipped: string[] = [];
    const add = (path: string, group: ExportItem['group'], data: Buffer, binary = false, included = true) => {
      if (items.length >= MAX_ITEMS) {
        skipped.push(`${path} (more than ${MAX_ITEMS} files)`);
        return;
      }
      items.push({ id: path, path, group, bytes: data.length, included, binary, data });
    };
    const json = (v: unknown) => Buffer.from(`${JSON.stringify(redactValue(v, redact), null, 2)}\n`, 'utf8');

    // The span: this run, the run before it, or the last 24 hours / 7 days.
    const runs = await this.o.log.runs();
    let from: string | null;
    let to = now.toISOString();
    let runIds: string[] | undefined;
    if (req.range === 'current' || req.range === 'previous') {
      const run = req.range === 'current' ? runs.find((r) => r.run === this.o.log.run) : runs.find((r) => r.run !== this.o.log.run);
      runIds = run ? [run.run] : [];
      from = run?.startedAt ?? (req.range === 'current' ? to : null);
      if (req.range === 'previous') {
        if (!run) skipped.push('logs (there is no earlier run)');
        else to = runs.find((r) => r.startedAt > run.startedAt)?.startedAt ?? to;
      }
    } else {
      from = new Date(now.getTime() - SPAN_MS[req.range]).toISOString();
    }

    add('notes.md', 'notes', Buffer.from(notesTemplate(req.language), 'utf8'));
    add('system.json', 'system', json({ ...this.o.facts(), settings: this.o.settings() }));
    const entries = runIds && runIds.length === 0 ? [] : await this.o.log.read({ ...(runIds ? { runs: runIds } : { from: from ?? to, to }) });
    const byRun = new Map<string, string[]>();
    for (const e of entries) byRun.set(e.run, [...(byRun.get(e.run) ?? []), JSON.stringify(redactValue(e, redact))]);
    for (const r of runs) {
      const lines = byRun.get(r.run);
      if (lines) add(`logs/aulve-${r.startedAt.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${r.run}.jsonl`, 'logs', Buffer.from(`${lines.join('\n')}\n`, 'utf8'));
    }
    const projects = req.projects;

    for (const [i, p] of projects.entries()) {
      const root = `project-${i + 1}-${safe(p.name)}`;
      try {
        if (!(await stat(p.dir)).isDirectory()) throw new Error('not a folder');
      } catch {
        skipped.push(`${redactText(p.dir, redact)} (the project folder is gone)`);
        continue;
      }
      const readJson = async (file: string, group: ExportItem['group']) => {
        const rel = posix(relative(p.dir, file));
        try {
          const info = await stat(file);
          if (info.size > MAX_TEXT_BYTES * 8) return skipped.push(`${root}/${rel} (${info.size} bytes)`);
          add(`${root}/${rel}`, group, json(JSON.parse(await readFile(file, 'utf8'))), false, false);
        } catch {
          skipped.push(`${root}/${rel} (unreadable)`);
        }
      };
      const activity = await this.o.activity.read(p.dir, { ...(from && { from }), to });
      if (activity.length > 0) {
        const text = activity.map((e) => JSON.stringify(redactValue(e, redact))).join('\n');
        add(`${root}/activity.jsonl`, 'activity', Buffer.from(`${text}\n`, 'utf8'), false, false);
      }
      await readJson(join(p.dir, PROJECT_MANIFEST_FILE), 'project');
      for (const [dir, suffix] of [
        [BRIEFS_DIR, '.brief.json'],
        [INTERPRETATIONS_DIR, '.interp.json'],
        [ANNOTATIONS_DIR, '.json'],
      ] as const) {
        for (const file of (await walk(join(p.dir, dir))).filter((f) => f.endsWith(suffix)).sort()) await readJson(file, 'project');
      }
      for (const file of (await walk(join(p.dir, 'analysis'))).sort()) {
        const rel = posix(relative(p.dir, file));
        const ext = extname(file).toLowerCase();
        if (ext === '.json') await readJson(file, 'analysis');
        else if (IMAGE.has(ext)) {
          const info = await stat(file);
          if (info.size > MAX_IMAGE_BYTES) skipped.push(`${root}/${rel} (${info.size} bytes)`);
          else add(`${root}/${rel}`, 'images', await readFile(file), true, false);
        }
      }
      for (const file of (await walk(join(p.dir, 'out'))).sort()) {
        const rel = posix(relative(p.dir, file));
        const ext = extname(file).toLowerCase();
        if (!OUT_TEXT.has(ext)) {
          skipped.push(`${root}/${rel} (not a text file)`);
          continue;
        }
        const info = await stat(file);
        if (info.size > MAX_TEXT_BYTES) {
          skipped.push(`${root}/${rel} (${info.size} bytes)`);
          continue;
        }
        const text = await readFile(file, 'utf8');
        let data: Buffer;
        try {
          data = ext === '.json' ? json(JSON.parse(text)) : Buffer.from(redactText(text, redact), 'utf8');
        } catch {
          data = Buffer.from(redactText(text, redact), 'utf8');
        }
        add(`${root}/${rel}`, 'project', data, false, false);
      }
    }

    const id = randomUUID();
    const stamp = now.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
    const name = `aulve-diagnostics-${stamp}.zip`;
    this.staged.set(id, { name, items, skipped, meta: { range: req.range, from, to, runs: [...byRun.keys()] } });
    while (this.staged.size > 3) this.staged.delete(this.staged.keys().next().value!);
    return { id, name, range: req.range, from, to, items: items.map(({ data: _data, ...rest }) => rest), skipped };
  }

  private get(id: string) {
    const x = this.staged.get(id);
    if (!x) throw new AulveError('E_EXPORT_EXPIRED', 'This export is no longer prepared', 'Prepare the export again.');
    return x;
  }

  /** A file of a prepared export as it would be written: text (cut for display) or a picture. */
  preview(id: string, itemId: string): ExportPreview {
    const item = this.get(id).items.find((i) => i.id === itemId);
    if (!item) throw new AulveError('E_EXPORT_ITEM', `No file ${itemId} in this export`, 'Pick one from the list.');
    if (item.binary) return { kind: 'image', dataUrl: `data:image/${extname(item.path).toLowerCase() === '.png' ? 'png' : 'jpeg'};base64,${item.data.toString('base64')}` };
    const text = item.data.toString('utf8');
    return { kind: 'text', text: text.slice(0, PREVIEW_CHARS), truncated: text.length > PREVIEW_CHARS };
  }

  /** The zip of the files kept, with a manifest of what was kept and left out. */
  build(id: string, included: readonly string[]): { name: string; data: Buffer; files: number } {
    const x = this.get(id);
    const keep = new Set(included);
    const chosen = x.items.filter((i) => keep.has(i.id));
    const manifest = {
      schema: EXPORT_SCHEMA,
      createdAt: new Date().toISOString(),
      ...x.meta,
      redaction: 'Tokens, passwords, keys and cookies removed; the home folder written as ~; e-mail addresses replaced. Video files are never exported. The person chose every file.',
      files: chosen.map((i) => ({ path: i.path, group: i.group, bytes: i.bytes })),
      leftOut: x.items.filter((i) => !keep.has(i.id)).map((i) => i.path),
      skipped: x.skipped,
    };
    const files = [{ path: 'manifest.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') }, ...chosen.map((i) => ({ path: i.path, data: i.data }))];
    return { name: x.name, data: zip(files), files: files.length };
  }
}

function notesTemplate(language: 'zh' | 'en'): string {
  if (language === 'zh') {
    return `# 问题说明

## 发生了什么

## 怎么重现

每步写：做了什么 / 期望 / 实际 / 帧地址（如 m1@02s15f）

1.

## 当时在用的 agent 客户端（可选）

## 其他
`;
  }
  return `# About the problem

## What happened

## How to make it happen again

Each step: what I did / what I expected / what happened / frame address (such as m1@02s15f)

1.

## The agent client in use (optional)

## Other
`;
}
