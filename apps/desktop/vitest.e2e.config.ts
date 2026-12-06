import { defineConfig } from 'vitest/config';

// End-to-end tests drive the built app (npm run build first) with Playwright's Electron support.
export default defineConfig({
  test: {
    include: ['e2e/**/*.e2e.test.ts'],
    testTimeout: 600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
  },
});
