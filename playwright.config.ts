import { tmpdir } from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

// The pages against the real program in its local mode, with a made-up service beside it: npm run build, then npm run test:browser.
// Every run starts with an empty archive in a folder of its own, which is deleted at the end.
const PORT = 4660;
const MADE_UP = 4661;
process.env.E2E_FOLDER ??= path.join(tmpdir(), `archive-suite-e2e-${process.pid}`);

const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

export default defineConfig({
  testDir: './e2e',
  outputDir: './test-results',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  // One archive for all tests, so they run one after the other.
  workers: 1,
  reporter: [['list']],
  globalTeardown: './e2e/clean.ts',
  // A request that goes past the worker of the installed app can escape the holding back of files (page.route). The tests of the worker switch it on.
  use: { serviceWorkers: 'block', baseURL: `http://127.0.0.1:${PORT}`, channel: process.env.CI ? undefined : 'chrome', viewport: { width: 1280, height: 860 }, acceptDownloads: true, actionTimeout: 15_000, trace: 'off', permissions: ['clipboard-read', 'clipboard-write'] },
  projects: [
    { name: 'first', testMatch: 'first.spec.ts' },
    { name: 'pages', testMatch: ['work.spec.ts', 'signin.spec.ts', 'stay.spec.ts', 'trouble.spec.ts'], dependencies: ['first'] },
    { name: 'phone', testMatch: 'phone.spec.ts', dependencies: ['first'], use: phone },
    ...(process.env.SHOTS ? [{ name: 'shots', testMatch: 'shots.spec.ts', dependencies: ['first'] }] : []),
  ],
  webServer: {
    command: 'npm run local',
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: { LOCAL_FOLDER: process.env.E2E_FOLDER, LOCAL_PORT: String(PORT), LOCAL_MADE_UP_PORT: String(MADE_UP), LOCAL_TICK: '1', NODE_ENV: 'test' },
  },
});
