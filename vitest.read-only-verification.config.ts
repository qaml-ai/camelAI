import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'tests/integration/read-only-wrapper-runtime.test.ts',
      'tests/integration/read-only-facet-runtime.test.ts',
      'tests/integration/dispatcher-wrangler-wrapper.test.ts',
    ],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
