import { defineConfig } from 'vitest/config';

/**
 * Repository and queue tests against real Postgres and Redis (#1199).
 * See src/__tests__/containers/globalSetup.ts.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.db.test.ts', 'src/**/*.container.test.ts'],
    exclude: ['dist/**', 'node_modules/**'],
    globalSetup: ['src/__tests__/containers/globalSetup.ts'],
    // Image pulls and container start-up count against the first test otherwise.
    hookTimeout: 120_000,
    testTimeout: 60_000,
    // Each file makes its own databases and queue names, so files can run in
    // parallel against the one pair of containers.
    fileParallelism: true,
  },
});
