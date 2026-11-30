import { defineConfig } from 'vitest/config';

// Real KV and SQLite backends; separate from jsdom and other Miniflare files.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/integration/export-shim-freeze-runtime.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
