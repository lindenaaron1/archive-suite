/**
 * Builds the templates for two regions, without an AWS account: npm run synth
 * Every way to an AWS sign-in is closed for the CDK command, so nothing on this computer is used and nothing is asked.
 * With choices in ARCHIVE_SUITE_OPTIONS it builds the templates for those choices alone, as the rehearsal of the setup does.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Options } from './lib/options.js';
import { BUILT } from './lib/suite.js';
import { withoutAws } from './lib/without-aws.js';

const root = path.join(import.meta.dirname, '..');
if (!existsSync(BUILT)) throw new Error('Run npm run build first.');
const cdk = path.join(path.dirname(createRequire(import.meta.url).resolve('aws-cdk/package.json')), 'bin/cdk');

const plain = { name: 'sample', email: 'owner@example.com' };
const chosen = process.env.ARCHIVE_SUITE_OPTIONS ? (JSON.parse(process.env.ARCHIVE_SUITE_OPTIONS) as Options) : undefined;
const all: Record<string, Options> = chosen
  ? { [`try-${chosen.name}`]: chosen }
  : {
      'us-east-1': { ...plain, region: 'us-east-1' },
      'eu-central-1': { ...plain, region: 'eu-central-1' },
      'eu-central-1-everything': { ...plain, region: 'eu-central-1', mailDomain: 'archive.example.com', sftp: [{ name: 'export', connection: 'abcdefghjk', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexamplekeyexamplekeyexamplekeyexamplekey1' }] },
    };
for (const [folder, options] of Object.entries(all)) {
  const r = spawnSync(process.execPath, [cdk, 'synth', '--quiet', '--no-staging', '--output', path.join(root, 'cdk.out', folder)], { cwd: root, stdio: 'inherit', env: { ...withoutAws(process.env), ARCHIVE_SUITE_OPTIONS: JSON.stringify(options) } });
  if (r.status !== 0) process.exit(r.status ?? 1);
  console.log(`${folder}: the templates are in cdk.out/${folder}`);
}
