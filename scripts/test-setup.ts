import { execFileSync } from 'node:child_process';

/** The list of connectors is made new before every test run. */
export default function setup(): void {
  execFileSync(process.execPath, ['scripts/generate.mjs'], { stdio: 'inherit' });
}
