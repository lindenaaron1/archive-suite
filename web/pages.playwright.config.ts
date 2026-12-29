import path from 'node:path';
import { defineConfig } from '@playwright/test';
import all from '../playwright.config';

// More tests of the pages against the real program in its local mode: npm run build, then npx playwright test -c web/pages.playwright.config.ts
const root = path.resolve(import.meta.dirname, '..');
const server = all.webServer as Exclude<typeof all.webServer, undefined | readonly unknown[]>;

export default defineConfig({
  ...all,
  testDir: './e2e/pages',
  outputDir: path.join(root, 'test-results'),
  globalTeardown: path.join(root, 'e2e/clean.ts'),
  projects: [
    // The first visit makes the password that all others sign in with.
    { name: 'first', testDir: path.join(root, 'e2e'), testMatch: 'first.spec.ts' },
    { name: 'pages', dependencies: ['first'] },
  ],
  webServer: { ...server, cwd: root },
});
