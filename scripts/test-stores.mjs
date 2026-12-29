/** Runs the checks of core/store against stand-ins for S3 and DynamoDB in Docker, on this computer. Uses no AWS account. */
import { execFileSync, spawn, spawnSync } from 'node:child_process';

/** Their names are always the same, so that the next run finds what an earlier one had to leave behind, and takes it away. */
const STAND_INS = {
  'archive-suite-test-dynamodb': ['-p', '127.0.0.1:18000:8000', 'amazon/dynamodb-local:3.1.0'],
  'archive-suite-test-s3': ['-e', 'SERVICES=s3', '-e', 'S3_SKIP_SIGNATURE_VALIDATION=0', '-p', '127.0.0.1:19000:4566', 'localstack/localstack:4.4'],
  'archive-suite-test-s3-conditions': ['-p', '127.0.0.1:19090:9090', 'adobe/s3mock:5.2.3'],
};
const takeAway = () => spawnSync('docker', ['rm', '--force', '--volumes', ...Object.keys(STAND_INS)], { stdio: 'ignore' });

let tests;
// Ended from outside: the containers would go on running and hold their ports.
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(signal, () => {
    tests?.kill();
    takeAway();
    process.exit(code);
  });
}

takeAway();
try {
  for (const [name, what] of Object.entries(STAND_INS)) execFileSync('docker', ['run', '-d', '--rm', '--name', name, ...what]);
  for (let i = 0; ; i++) {
    const ok = (await Promise.all(['19000/_localstack/health', '19090/'].map((at) => fetch(`http://127.0.0.1:${at}`).then((r) => r.ok, () => false)))).every(Boolean);
    if (ok) break;
    if (i > 60) throw new Error('The stand-in for S3 did not start.');
    await new Promise((r) => setTimeout(r, 1000));
  }
  tests = spawn('npx vitest run core/store infra/test/lock.test.ts', { stdio: 'inherit', shell: true, env: { ...process.env, TEST_S3: 'http://127.0.0.1:19000', TEST_S3_CONDITIONS: 'http://127.0.0.1:19090', TEST_DYNAMODB: 'http://127.0.0.1:18000' } });
  process.exitCode = await new Promise((done, fail) => tests.on('error', fail).on('exit', (code) => done(code ?? 1)));
} finally {
  takeAway();
}
