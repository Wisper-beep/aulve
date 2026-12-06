/** Where things live, in development and in the packaged app. */
import { join, resolve } from 'node:path';
import { app } from 'electron';

const uvExe = process.platform === 'win32' ? 'uv.exe' : 'uv';

export function engineDir(): string {
  if (process.env.AULVE_ENGINE_DIR) return resolve(process.env.AULVE_ENGINE_DIR);
  // Packaged: electron-builder copies engine/ to resources/engine (see electron-builder.yml).
  // Development: app.getAppPath() is apps/desktop.
  return app.isPackaged ? join(process.resourcesPath, 'engine') : resolve(app.getAppPath(), '..', '..', 'engine');
}

/** uv binaries to try before PATH: explicit override, then the copy shipped with the app. */
export function uvCandidates(): string[] {
  const bundled = app.isPackaged
    ? join(process.resourcesPath, 'bin', uvExe)
    : join(app.getAppPath(), 'resources', 'bin', uvExe); // filled by `npm run fetch-uv`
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
