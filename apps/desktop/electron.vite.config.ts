import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import { type Plugin, build } from 'vite';

const RUNTIME_ID = 'virtual:aulve-template-runtime';
const RUNTIME_ENTRY = resolve(__dirname, 'src/template-runtime/runtime.ts');

/**
 * The template runtime (src/template-runtime) is served to template pages, not loaded by the app:
 * it is built on its own into one script without imports and handed to the main process as text.
 */
function templateRuntime(): Plugin {
  return {
    name: 'aulve-template-runtime',
    resolveId: (source) => (source === RUNTIME_ID ? `\0${RUNTIME_ID}` : undefined),
    async load(id) {
      if (id !== `\0${RUNTIME_ID}`) return undefined;
      const out = await build({
        configFile: false,
        logLevel: 'warn',
        build: {
          write: false,
          minify: true,
          target: 'chrome120',
          lib: { entry: RUNTIME_ENTRY, formats: ['iife'], name: 'AulveRuntime', fileName: () => 'runtime.js' },
        },
      });
      const output = (Array.isArray(out) ? out[0]! : out) as { output: { type: string; code?: string; moduleIds?: string[] }[] };
      const chunk = output.output.find((o) => o.type === 'chunk');
      if (!chunk?.code) throw new Error('template runtime: the build produced no code');
      for (const m of chunk.moduleIds ?? []) if (!m.startsWith('\0')) this.addWatchFile(m);
      return `export default ${JSON.stringify(chunk.code)};`;
    },
  };
}

// electron-vite conventions: src/main, src/preload, src/renderer -> out/main, out/preload, out/renderer.
// Everything is bundled (all packages are devDependencies), so the packaged app needs no node_modules.
// The preload script is CommonJS because sandboxed preloads cannot be ES modules.
export default defineConfig({
  main: {
    build: { sourcemap: true },
    plugins: [templateRuntime()],
  },
  preload: {
    build: { sourcemap: true },
  },
  renderer: {
    build: { sourcemap: true },
    plugins: [react()],
  },
});
