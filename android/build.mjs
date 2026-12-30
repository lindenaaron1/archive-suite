/**
 * Builds the Android app without anything installed but Docker and Node:
 *   node android/build.mjs                       tests and the debug file
 *   node android/build.mjs assembleRelease       the release file; signed if ANDROID_KEYSTORE names a key file
 *   node android/build.mjs bundleRelease         the file for the Play Store, signed the same way
 * Any other Gradle task works too. What comes out lies in android/build/out.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IMAGE = 'archive-suite-android:1';
const CACHE = 'archive-suite-android-cache';
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'build', 'out');
const tasks = process.argv.slice(2);
if (!tasks.length) tasks.push('testDebugUnitTest', 'lintDebug', 'assembleDebug', 'assembleDebugAndroidTest');

const docker = (args, env = {}) => {
  const r = spawnSync('docker', args, { stdio: 'inherit', env: { ...process.env, ...env } });
  if (r.error) throw r.error;
  if (r.status) process.exit(r.status);
};

docker(['build', '-q', '-t', IMAGE, here]);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const run = ['run', '--rm', '-v', `${here}:/source:ro`, '-v', `${out}:/out`, '-v', `${CACHE}:/cache`];
const env = {};
const keystore = process.env.ANDROID_KEYSTORE;
if (keystore) {
  if (!existsSync(keystore)) throw new Error('The file in ANDROID_KEYSTORE is not there.');
  run.push('-v', `${path.dirname(path.resolve(keystore))}:/key:ro`);
  env.ANDROID_KEYSTORE = `/key/${path.basename(keystore)}`;
  // Passed on by name only, so that no password stands in a command line.
  run.push('-e', 'ANDROID_KEYSTORE');
  for (const name of ['ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD']) if (process.env[name]) run.push('-e', name);
}
// The source is copied first: a build inside a folder shared with Windows or a Mac is slow.
const script = `
set -e
mkdir -p /cache/work/app /cache/gradle /cache/home
cd /cache/work
find . -mindepth 1 -maxdepth 1 ! -name .gradle ! -name app -exec rm -rf {} +
find app -mindepth 1 -maxdepth 1 ! -name build -exec rm -rf {} +
tar cf - -C /source --exclude=./build --exclude=./app/build --exclude=./.gradle . | tar xf -
cd /cache/work && export HOME=/cache/home && sed -i 's/\\r$//' gradlew && chmod +x gradlew
code=0; ./gradlew --no-daemon --console=plain "$@" || code=$?
find app/build/outputs \\( -name '*.apk' -o -name '*.aab' \\) -exec cp {} /out/ \\; 2>/dev/null || true
[ -d app/build/test-results ] && cp -r app/build/test-results /out/ || true
[ -d app/build/contract ] && cp -r app/build/contract /out/ || true
[ -d app/build/screens ] && cp -r app/build/screens /out/ || true
[ -d app/build/reports ] && cp -r app/build/reports /out/ || true
exit $code`;
docker([...run, IMAGE, 'bash', '-c', script, 'build', ...tasks], env);
