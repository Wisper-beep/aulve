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
    expect(store.get()).toEqual({
      language: 'zh-CN',
      theme: 'dark',
      recentProjects: [],
      engine: {},
      mcp: { enabled: true, port: 47821 },
      logging: { detail: 'standard' },
      activity: { enabled: true },
      motion: 'system',
    });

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
      logging: { detail: 'standard' },
      activity: { enabled: true },
      motion: 'system',
    });
    expect(JSON.parse(await readFile(file, 'utf8')).theme).toBe('light');
  });

  it('read-only (the smoke run): reads the file, keeps changes in memory, never writes', async () => {
    const file = join(dir, 'settings.json');
    const before = JSON.stringify({ theme: 'light', recentProjects: ['C:\\mine'] });
    await writeFile(file, before);
    const store = await SettingsStore.load(file, 'en-US', { readOnly: true });
    expect(store.get().recentProjects).toEqual(['C:\\mine']);
    await store.addRecent('C:\\smoke');
    expect(store.get().recentProjects).toEqual(['C:\\smoke', 'C:\\mine']);
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  it('keeps valid MCP settings and repairs invalid ones', async () => {
    const file = join(dir, 'settings.json');
    await writeFile(file, JSON.stringify({ mcp: { enabled: false, port: 80 } }));
    const store = await SettingsStore.load(file, 'en-US');
    expect(store.get().mcp).toEqual({ enabled: false, port: 47821 });
    await store.update({ mcp: { port: 50123 } });
    expect((await SettingsStore.load(file, 'en-US')).get().mcp).toEqual({ enabled: false, port: 50123 });
  });

  it('keeps the log detail and the activity switch, repairing invalid values', async () => {
    const file = join(dir, 'settings.json');
    await writeFile(file, JSON.stringify({ logging: { detail: 'everything' }, activity: { enabled: 'yes' } }));
    const store = await SettingsStore.load(file, 'en-US');
    expect(store.get().logging).toEqual({ detail: 'standard' });
    expect(store.get().activity).toEqual({ enabled: true });
    await store.update({ logging: { detail: 'verbose' }, activity: { enabled: false } });
    const reloaded = (await SettingsStore.load(file, 'en-US')).get();
    expect(reloaded.logging).toEqual({ detail: 'verbose' });
    expect(reloaded.activity).toEqual({ enabled: false });
  });
});
