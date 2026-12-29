/**
 * Opens pages with the built function "capture-browser" in the image that Lambda itself uses, as an ordinary user, with
 * a file system that can't be written to but for /tmp, and with the memory the function has: npm run test:lambda
 * Needs Docker and npm run build. Uses no AWS account and no page on the internet: the pages are made up and served
 * inside the container. (Lambda shares no memory between processes under /dev/shm; --ipc=none does the same here.)
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const IMAGE = process.env.LAMBDA_IMAGE ?? 'amazon/aws-lambda-nodejs:24-x86_64';
const root = path.join(import.meta.dirname, '..');
const built = path.join(root, 'dist/functions/capture-browser');
if (!existsSync(path.join(built, 'index.mjs'))) throw new Error('Run npm run build first.');

const made = { ARCHIVE_BUCKET: 'made-up', INTAKE_BUCKET: 'made-up', INDEX_BUCKET: 'made-up', TABLE: 'made-up', SECRETS_PREFIX: 'made-up/', TOPIC: 'made-up', ADDRESS_PARAM: '/made-up', SITE_PARAM: '/made-up', WORK_PREFIX: 'made-up-', AWS_REGION: 'us-east-1', AWS_EXECUTION_ENV: 'AWS_Lambda_nodejs24.x' };
const r = spawnSync(
  'docker',
  [
    'run', '--rm', '--platform', 'linux/amd64', '--network=none', '--memory=3008m', '--ipc=none', '--read-only', '--tmpfs', '/tmp:rw,exec,size=2g',
    '--cap-drop=ALL', '--security-opt', 'no-new-privileges', '--user', '993:990',
    ...Object.entries(made).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    '-v', `${built}:/var/task:ro`, '-v', `${path.join(root, 'scripts/lambda-pages.mjs')}:/opt/lambda-pages.mjs:ro`,
    '--entrypoint', '/var/lang/bin/node', IMAGE, '/opt/lambda-pages.mjs',
  ],
  { stdio: 'inherit' },
);
if (r.error) throw r.error;
process.exitCode = r.status ?? 1;
