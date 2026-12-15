/** Where things live, in development and in the packaged app. */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { app } from 'electron';

const uvExe = process.platform === 'win32' ? 'uv.exe' : 'uv';

/**
 * Development only: the repository root, found by walking up from the app path
 * (which is apps/desktop for `electron .` but out/main for `electron out/main/index.js`).
 */
function repoRoot(): string | undefined {
  let dir = resolve(app.getAppPath());
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'engine', 'pyproject.toml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

export function engineDir(): string {
  if (process.env.AULVE_ENGINE_DIR) return resolve(process.env.AULVE_ENGINE_DIR);
  // Packaged: electron-builder copies engine/ to resources/engine (see electron-builder.yml).
  if (app.isPackaged) return join(process.resourcesPath, 'engine');
  return join(repoRoot() ?? resolve(app.getAppPath(), '..', '..'), 'engine');
}

/** Templates that come with Aulve (resources/templates; copied into a project to make a piece). */
export function builtinTemplatesDir(): string {
  if (process.env.AULVE_TEMPLATES_DIR) return resolve(process.env.AULVE_TEMPLATES_DIR);
  if (app.isPackaged) return join(process.resourcesPath, 'templates');
  const root = repoRoot();
  return root ? join(root, 'apps', 'desktop', 'resources', 'templates') : resolve(app.getAppPath(), 'resources', 'templates');
}

/** uv binaries to try before PATH: explicit override, then the copy shipped with the app. */
export function uvCandidates(): string[] {
  const root = repoRoot();
  const bundled = app.isPackaged
    ? join(process.resourcesPath, 'bin', uvExe)
    : root
      ? join(root, 'apps', 'desktop', 'resources', 'bin', uvExe) // filled by `npm run fetch-uv`
      : '';
  return [process.env.AULVE_UV ?? '', bundled].filter(Boolean);
}

export function engineEnvDir(): string {
  return join(app.getPath('userData'), 'engine', 'venv');
}

export function pythonInstallDir(): string {
  return join(app.getPath('userData'), 'engine', 'python');
}

export function settingsFile(): string {
  return join(app.getPath('userData'), 'settings.json');
}

/** The MCP token, kept apart from settings.json (which the window reads). */
export function mcpTokenFile(): string {
  return join(app.getPath('userData'), 'mcp-token');
}

/** The run log, one file per run (diagnostics/log.ts). */
export function logDir(): string {
  return join(app.getPath('userData'), 'logs');
}
