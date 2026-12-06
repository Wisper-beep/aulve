import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';

// electron-vite conventions: src/main, src/preload, src/renderer -> out/main, out/preload, out/renderer.
// Everything is bundled (all packages are devDependencies), so the packaged app needs no node_modules.
// The preload script is CommonJS because sandboxed preloads cannot be ES modules.
export default defineConfig({
  main: {
    build: { sourcemap: true },
  },
  preload: {
    build: { sourcemap: true },
  },
  renderer: {
    build: { sourcemap: true },
    plugins: [react()],
  },
});
