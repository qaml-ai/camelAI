import { defineConfig } from 'vitest/config';

// Standalone Node/Miniflare tests. Keep these outside the jsdom unit-test pool.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/integration/*rpc*.test.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
