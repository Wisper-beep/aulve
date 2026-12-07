import { defineConfig } from 'vitest/config';

// Acceptance with a real agent (acceptance/README in the test file header). Opt-in: never part of npm test, e2e or CI.
export default defineConfig({
  test: {
    include: ['acceptance/**/*.acceptance.test.ts'],
    testTimeout: 60 * 60_000,
    hookTimeout: 15 * 60_000,
    fileParallelism: false,
  },
});
