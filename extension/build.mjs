// Builds the browser button.
//   node extension/build.mjs
// Writes extension/dist/unpacked/ (to load while working on it) and extension/dist/archive-suite-extension.zip (for the
// release). The same state gives the same bytes each time: nothing in the ZIP is packed, and every file has the same date.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const at = (...p) => path.join(here, ...p);
const version = JSON.parse(readFileSync(at('package.json'), 'utf8')).version;

/** Name in the extension -> bytes. */
const files = new Map();
const text = (file) => Buffer.from(readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));

for (const e of readdirSync(at('static'), { recursive: true, withFileTypes: true })) {
  if (!e.isFile()) continue;
  const file = path.join(e.parentPath, e.name);
  files.set(path.relative(at('static'), file).replaceAll('\\', '/'), /\.(png)$/.test(e.name) ? readFileSync(file) : text(file));
}
if (JSON.parse(files.get('manifest.json').toString()).version !== version) throw new Error('manifest.json and package.json name different versions.');
const licence = at('..', 'LICENSE');
if (existsSync(licence)) files.set('LICENSE.txt', text(licence));

const { outputFiles } = await build({
  absWorkingDir: here,
  entryPoints: ['worker', 'page', 'popup', 'setup'].map((n) => `src/${n}.ts`),
  outdir: at('dist', 'unpacked'),
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: 'chrome121',
  charset: 'utf8',
  legalComments: 'none',
});
for (const f of outputFiles) files.set(path.basename(f.path), Buffer.from(f.contents));

/** A plain ZIP without packing. */
function zip(entries) {
  const DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const parts = [];
  const list = [];
  let place = 0;
  for (const [name, data] of entries) {
    const n = Buffer.from(name);
    const head = Buffer.alloc(26);
    head.writeUInt16LE(20, 0); // version needed
    head.writeUInt16LE(0x0800, 2); // names are UTF-8
    head.writeUInt16LE(DATE, 8);
    head.writeUInt32LE(crc32(data), 10);
    head.writeUInt32LE(data.length, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt16LE(n.length, 22);
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), head, n, data);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(place, 10);
    list.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), head, rest, n);
    place += 30 + n.length + data.length;
  }
  const names = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(names.length, 12);
  end.writeUInt32LE(place, 16);
  return Buffer.concat([...parts, names, end]);
}

const entries = [...files].sort(([a], [b]) => (a < b ? -1 : 1));
rmSync(at('dist'), { recursive: true, force: true });
for (const [name, data] of entries) {
  const file = at('dist', 'unpacked', ...name.split('/'));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);
}
const packed = zip(entries);
writeFileSync(at('dist', 'archive-suite-extension.zip'), packed);
process.stdout.write(`extension/dist/archive-suite-extension.zip, version ${version}, ${entries.length} files, ${packed.length} bytes\nSHA-256 ${createHash('sha256').update(packed).digest('hex')}\n`);
