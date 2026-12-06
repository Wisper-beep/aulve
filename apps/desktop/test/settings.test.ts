import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SettingsStore, defaultLanguage } from '../src/main/settings.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aulve-settings-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('settings', () => {
  it('picks the language from the system locale', () => {
    expect(defaultLanguage('zh-CN')).toBe('zh-CN');
    expect(defaultLanguage('zh-TW')).toBe('zh-CN');
    expect(defaultLanguage('en-US')).toBe('en');
    expect(defaultLanguage('de')).toBe('en');
  });

  it('falls back to defaults for missing or invalid values and persists updates', async () => {
    const file = join(dir, 'settings.json');
    await writeFile(file, JSON.stringify({ theme: 'purple', language: 'zh-CN', recentProjects: 'nope' }));
    const store = await SettingsStore.load(file, 'en-US');
    expect(store.get()).toEqual({ language: 'zh-CN', theme: 'dark', recentProjects: [], engine: {}, mcp: { enabled: true, port: 47821 } });

    await store.update({ theme: 'light', engine: { defaultIndex: 'https://mirror.example/simple' } });
    await store.addRecent('C:\\a');
    await store.addRecent('C:\\b');
    await store.addRecent('C:\\a');
    const reloaded = await SettingsStore.load(file, 'en-US');
    expect(reloaded.get()).toEqual({
      language: 'zh-CN',
      theme: 'light',
      recentProjects: ['C:\\a', 'C:\\b'],
      engine: { defaultIndex: 'https://mirror.example/simple' },
      mcp: { enabled: true, port: 47821 },
    });
    expect(JSON.parse(await readFile(file, 'utf8')).theme).toBe('light');
  });

  it('keeps valid MCP settings and repairs invalid ones', async () => {
    const file = join(dir, 'settings.json');
    await writeFile(file, JSON.stringify({ mcp: { enabled: false, port: 80 } }));
    const store = await SettingsStore.load(file, 'en-US');
    expect(store.get().mcp).toEqual({ enabled: false, port: 47821 });
    await store.update({ mcp: { port: 50123 } });
    expect((await SettingsStore.load(file, 'en-US')).get().mcp).toEqual({ enabled: false, port: 50123 });
  });
});
