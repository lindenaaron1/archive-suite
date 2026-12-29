/**
 * A rehearsal: `npm run setup:try`, `npm run remove:try` and `npm run delete-item:try` do every step of the setup and the removals with a made-up
 * AWS account. The choices, the questions, the build of the program and the templates are the real ones; in the place
 * of the two commands that change an account stands a note of what they would have made. Nothing is asked of AWS.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { main } from './lib/desk.js';
import { MadeUpAws } from './lib/made-up-aws.js';
import type { Options } from './lib/options.js';
import { deleteItem, remove, setup } from './lib/steps.js';
import { withoutAws } from './lib/without-aws.js';

const root = path.join(import.meta.dirname, '..');
const [what, ...flags] = process.argv.slice(2);
const commands: Readonly<Record<string, typeof setup>> = { setup, remove, 'delete-item': deleteItem };
if (!Object.hasOwn(commands, what ?? '')) {
  console.error('npm run setup:try    or    npm run remove:try    or    npm run delete-item:try');
  process.exit(1);
}
// Every way to an AWS sign-in is closed for this process and for what it starts.
const closed = withoutAws(process.env);
for (const name of Object.keys(process.env)) if (!(name in closed)) delete process.env[name];
Object.assign(process.env, closed);
const aws = new MadeUpAws();
console.log('This is a rehearsal with a made-up AWS account. Nothing is asked of AWS, and nothing is made or removed there.\n');

// A copy of the program without its page can still be rehearsed: a stand-in page takes its place, and this is said.
let standInPage: string | undefined;
if (what === 'setup' && !flags.includes('--help') && !existsSync(path.join(root, 'web/vite.config.ts'))) {
  standInPage = mkdtempSync(path.join(tmpdir(), 'archive-suite-try-page-'));
  writeFileSync(path.join(standInPage, 'index.html'), '<!doctype html><title>Archive Suite</title><p>A stand-in page for the rehearsal.</p>\n');
  console.log('This copy of the program has no page yet (web/ holds none). The rehearsal puts a stand-in page in its place.\n');
}

await main(
  commands[what],
  {
    cloud: (region) => aws.cloud(region),
    web: standInPage,
    // In the place of the CDK command. Before a "deploy" is noted, the templates are built for the choices, as CDK would.
    cdk: async (args, env) => {
      if (args[0] === 'bootstrap') aws.bootstrapped();
      if (args[0] !== 'deploy') return 0;
      const built = await new Promise<number>((ok) => {
        spawn(process.execPath, ['--import', 'tsx', path.join(root, 'infra/synth.ts')], { cwd: root, stdio: 'inherit', env: { ...process.env, ARCHIVE_SUITE_OPTIONS: env.ARCHIVE_SUITE_OPTIONS } }).once('close', (code) => ok(code ?? 1));
      });
      if (built === 0) aws.deployed(JSON.parse(env.ARCHIVE_SUITE_OPTIONS) as Options);
      return built;
    },
  },
  flags,
);
if (standInPage) rmSync(standInPage, { recursive: true, force: true });
if (!process.exitCode && !flags.includes('--help')) console.log('\nThis was the rehearsal. Every address and name above is made up; no AWS account was touched.');
