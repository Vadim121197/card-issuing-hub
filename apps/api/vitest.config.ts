import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Test files share one database in TEST_DATABASE_URL mode and each applies migrations,
    // so files run one after another.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
