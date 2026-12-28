import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['tests/e2e/**/*.e2e.ts'], testTimeout: 120000, hookTimeout: 120000, fileParallelism: false,
  // The app saves 0.8 s after the last key.
  expect: { poll: { timeout: 5000 } } } });
