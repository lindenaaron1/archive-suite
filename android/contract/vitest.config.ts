import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/** `npx vitest run --config android/contract/vitest.config.ts`: the contract with the Android app alone. */
export default defineConfig({ root: path.join(path.dirname(fileURLToPath(import.meta.url)), '../..'), test: { include: ['android/contract/*.test.ts'], testTimeout: 60_000, maxWorkers: 2 } });
