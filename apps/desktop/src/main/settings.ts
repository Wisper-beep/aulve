/** App settings in `<userData>/settings.json`. Plain Node; invalid or missing files fall back to defaults. */
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { Language, Settings, SettingsPatch } from '../shared/api.js';
import { toJsonText, writeTextAtomic } from './project/project-store.js';

const MAX_RECENT = 10;
/** Default port of the local MCP server; unassigned by IANA. */
export const DEFAULT_MCP_PORT = 47821;

const SettingsSchema = z.object({
  language: z.enum(['zh-CN', 'en']).catch('en'),
  theme: z.enum(['dark', 'light']).catch('dark'),
  recentProjects: z.array(z.string()).catch([]),
  engine: z
    .object({
      pythonInstallMirror: z.string().optional().catch(undefined),
      defaultIndex: z.string().optional().catch(undefined),
    })
    .catch({}),
  mcp: z
    .object({
      enabled: z.boolean().catch(true),
      port: z.number().int().min(1024).max(65535).catch(DEFAULT_MCP_PORT),
    })
    .catch({ enabled: true, port: DEFAULT_MCP_PORT }),
  logging: z.object({ detail: z.enum(['standard', 'verbose']).catch('standard') }).catch({ detail: 'standard' }),
  activity: z.object({ enabled: z.boolean().catch(true) }).catch({ enabled: true }),
  motion: z.enum(['system', 'reduced']).catch('system'),
});

export function defaultLanguage(locale: string): Language {
  return locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

export class SettingsStore {
  private settings: Settings;

  private constructor(
    private readonly file: string,
    initial: Settings,
    /** Read the file but never write it (the smoke run must not touch the person's recent projects). */
    private readonly readOnly = false,
  ) {
    this.settings = initial;
  }

  static async load(file: string, locale: string, options: { readOnly?: boolean } = {}): Promise<SettingsStore> {
    const defaults: Settings = {
      language: defaultLanguage(locale),
      theme: 'dark',
      recentProjects: [],
      engine: {},
      mcp: { enabled: true, port: DEFAULT_MCP_PORT },
      logging: { detail: 'standard' },
      activity: { enabled: true },
      motion: 'system',
    };
    let loaded = defaults;
    try {
      const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
      const r = raw as { mcp?: object; logging?: object; activity?: object };
      const parsed = SettingsSchema.safeParse({
        ...defaults,
        ...(raw as object),
        mcp: { ...defaults.mcp, ...(r.mcp ?? {}) },
        logging: { ...defaults.logging, ...(r.logging ?? {}) },
        activity: { ...defaults.activity, ...(r.activity ?? {}) },
      });
      if (parsed.success) loaded = stripUndefined(parsed.data);
    } catch {
      // first run or unreadable file: keep defaults
    }
    return new SettingsStore(file, loaded, options.readOnly ?? false);
  }

  get(): Settings {
    return structuredClone(this.settings);
  }

  async update(patch: SettingsPatch): Promise<Settings> {
    const next: Settings = { ...this.settings, engine: { ...this.settings.engine }, mcp: { ...this.settings.mcp }, logging: { ...this.settings.logging }, activity: { ...this.settings.activity } };
    if (patch.language) next.language = patch.language;
    if (patch.theme) next.theme = patch.theme;
    if (patch.motion) next.motion = patch.motion;
    if (patch.engine) next.engine = stripUndefined({ ...next.engine, ...patch.engine });
    if (patch.mcp) next.mcp = SettingsSchema.shape.mcp.parse({ ...next.mcp, ...patch.mcp });
    if (patch.logging) next.logging = SettingsSchema.shape.logging.parse({ ...next.logging, ...patch.logging });
    if (patch.activity) next.activity = SettingsSchema.shape.activity.parse({ ...next.activity, ...patch.activity });
    return this.replace(next);
  }

  async addRecent(dir: string): Promise<Settings> {
    const rest = this.settings.recentProjects.filter((d) => !samePath(d, dir));
    return this.replace({ ...this.settings, recentProjects: [dir, ...rest].slice(0, MAX_RECENT) });
  }

  async removeRecent(dir: string): Promise<Settings> {
    return this.replace({ ...this.settings, recentProjects: this.settings.recentProjects.filter((d) => !samePath(d, dir)) });
  }

  private async replace(next: Settings): Promise<Settings> {
    this.settings = next;
    if (this.readOnly) return this.get();
    await mkdir(dirname(this.file), { recursive: true });
    await writeTextAtomic(this.file, toJsonText(next));
    return this.get();
  }
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function stripUndefined<T extends object>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
