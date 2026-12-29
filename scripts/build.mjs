// Builds the functions for AWS and, once web/ holds a page, the page. Needs no Docker.
//   node scripts/build.mjs               both
//   node scripts/build.mjs functions     only the functions, into dist/functions/<name>/
//   node scripts/build.mjs web           only the page, into dist/web/
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageTexts } from './licence-text.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = (...p) => path.join(root, ...p);
const require = createRequire(import.meta.url);
const pkg = (name, ...p) => {
  for (const dir of require.resolve.paths(name)) if (existsSync(path.join(dir, name))) return path.join(dir, name, ...p);
  throw new Error(`The package ${name} is missing. Run npm ci.`);
};
const what = process.argv[2];

const NAMES = ['api', 'hook', 'dispatch', 'capture', 'capture-browser', 'index', 'read-text', 'work', 'intake', 'mail'];
/** These do the same work with different rights, time and memory. */
const SOURCE = { capture: 'work', index: 'work', 'read-text': 'work' };
/** Files a function reads while it runs. */
const BESIDE = {
  index: [[pkg('pdf-parse', 'dist/worker/pdf.worker.mjs'), 'pdf.worker.mjs']],
  'capture-browser': [[pkg('@sparticuz/chromium', 'bin'), 'chromium']],
  'read-text': [
    [pkg('@tesseract.js-data/eng', '4.0.0_best_int/eng.traineddata.gz'), 'eng.traineddata.gz'],
    [pkg('tesseract.js-core', 'tesseract-core-simd-lstm.wasm'), 'tesseract-core-simd-lstm.wasm'],
    [pkg('tesseract.js-core', 'tesseract-core-lstm.wasm'), 'tesseract-core-lstm.wasm'],
  ],
};
const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  // Names stay readable in the log.
  minifySyntax: true,
  minifyWhitespace: true,
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
  // Optional parts in machine code; each package goes on without them.
  external: ['*.node', 'cpu-features', '@napi-rs/canvas', 'canvas'],
};

async function functions() {
  const out = at('dist/functions');
  rmSync(out, { recursive: true, force: true });
  const built = await Promise.all(
    NAMES.map(async (name) => {
      const to = path.join(out, name);
      mkdirSync(to, { recursive: true });
      const { metafile } = await build({
        ...common,
        entryPoints: [at('functions', `${SOURCE[name] ?? name}.ts`)],
        outfile: path.join(to, 'index.mjs'),
        format: 'esm',
        // Packages in the older module format ask for "require" and the name of their folder. The names here are ours
        // alone: a package that declares a "require" or "__dirname" of its own would clash with one at the top.
        define: { __filename: '__suiteFile', __dirname: '__suiteFolder' },
        banner: { js: "import{createRequire as __suiteRequire}from'node:module';import{fileURLToPath as __suitePath}from'node:url';import{dirname as __suiteDir}from'node:path';globalThis.require??=__suiteRequire(import.meta.url);const __suiteFile=__suitePath(import.meta.url);const __suiteFolder=__suiteDir(__suiteFile);" },
      });
      for (const [from, as] of BESIDE[name] ?? []) cpSync(from, path.join(to, as), { recursive: true });
      return metafile;
    }),
  );
  const worker = await build({ ...common, entryPoints: [pkg('tesseract.js', 'src/worker-script/node/index.js')], outfile: path.join(out, 'read-text/tesseract-worker.cjs'), format: 'cjs' });
  writeLicences([...built, worker.metafile].flatMap((m) => Object.keys(m.inputs)).map((file) => path.resolve(file)).concat(Object.values(BESIDE).flatMap((list) => list.map(([from]) => from))));
  // A bundle can be put together without a fault and still not be a program.
  for (const file of [...NAMES.map((name) => path.join(out, name, 'index.mjs')), path.join(out, 'read-text/tesseract-worker.cjs')]) execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  const size = (p) => (statSync(p).isDirectory() ? readdirSync(p).reduce((n, f) => n + size(path.join(p, f)), 0) : statSync(p).size);
  for (const name of NAMES) {
    const mb = size(path.join(out, name)) / 1024 / 1024;
    console.log(`${name.padEnd(16)} ${mb.toFixed(1)} MB`);
    if (mb > 240) throw new Error(`${name} is too large for Lambda (250 MB).`);
  }
}

/** The licences of all packages whose code or files are in the functions, into dist/functions-licences.txt. */
function writeLicences(files) {
  const texts = packageTexts(files);
  writeFileSync(at('dist/functions-licences.txt'), `The functions of this program contain these packages.\n\n${[...texts.values()].join(`\n${'-'.repeat(80)}\n\n`)}`);
  console.log(`${texts.size} packages in the functions`);
}

async function web() {
  if (!existsSync(at('web/vite.config.ts'))) return console.log('web/ has no page yet.');
  const { build: vite } = await import('vite');
  await vite({ root: at('web'), configFile: at('web/vite.config.ts'), build: { outDir: at('dist/web'), emptyOutDir: true } });
}

if (what !== 'web') await functions();
if (what !== 'functions') await web();
