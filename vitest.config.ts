import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['core/**/*.test.ts', 'connectors/**/*.test.ts', 'functions/**/*.test.ts', 'infra/**/*.test.ts', 'web/**/*.test.{ts,tsx}', 'extension/**/*.test.ts', 'device/**/*.test.ts', 'scripts/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/cdk.out/**'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    maxWorkers: 4,
    globalSetup: ['./scripts/test-setup.ts'],
    setupFiles: ['./scripts/no-aws-signin.ts'],
  },
});
