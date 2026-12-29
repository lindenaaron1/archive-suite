// Builds the computer helper: one script, and around it what a person downloads.
//   node device/build.mjs            everything this computer can build
//   node device/build.mjs program    only the script, dist/program/helper.mjs
//   node device/build.mjs mac        the script and the installer for a Mac (a shell script; it can be built anywhere)
//   node device/build.mjs windows    the script and the installer for Windows (only on Windows)
//
// The helper brings Node.js along as its makers ship it, unchanged and with their signature, so that nobody has to
// install anything. Every download is compared with a SHA-256 written down here before it is used.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const at = (...p) => path.join(here, ...p);
const dist = at('dist');
const cache = at('.cache');
const version = JSON.parse(readFileSync(at('package.json'), 'utf8')).version;
const what = process.argv[2] ?? 'all';
if (!['all', 'program', 'mac', 'windows'].includes(what)) throw new Error('Use: node device/build.mjs [program | mac | windows]');

/** Node.js, from https://nodejs.org/dist/v24.24.0/SHASUMS256.txt */
const NODE = {
  version: '24.24.0',
  from: 'https://nodejs.org/dist/v24.24.0',
  windows: { name: 'node-v24.24.0-win-x64.zip', sha256: '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc', exe: '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e' },
  macArm: { name: 'node-v24.24.0-darwin-arm64.tar.gz', sha256: 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14' },
  macIntel: { name: 'node-v24.24.0-darwin-x64.tar.gz', sha256: '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272' },
};
/** NSIS makes the installer for Windows. The zip of its own site; the size and MD5 that site gives were compared too. */
const NSIS = { name: 'nsis-3.13.zip', folder: 'nsis-3.13', from: 'https://downloads.sourceforge.net/project/nsis/NSIS%203/3.13/nsis-3.13.zip', sha256: 'ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8' };

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const say = (text) => process.stdout.write(`${text}\n`);

/** A download, kept for the next build. It is used only if it is the file that was written down. */
async function fetched(name, from, sha) {
  const file = path.join(cache, 'downloads', name);
  if (existsSync(file) && sha256(file) === sha) return file;
  mkdirSync(path.dirname(file), { recursive: true });
  say(`Downloading ${name}`);
  const r = await fetch(from, { redirect: 'follow' });
  if (!r.ok || !r.body) throw new Error(`${from} answered ${r.status}.`);
  await pipeline(Readable.fromWeb(r.body), createWriteStream(`${file}.part`));
  const got = sha256(`${file}.part`);
  if (got !== sha) {
    rmSync(`${file}.part`, { force: true });
    throw new Error(`${name} is not the file that was expected (SHA-256 ${got}). Nothing of it was used.`);
  }
  renameSync(`${file}.part`, file);
  return file;
}

/** Unpacks into a new, empty folder of its own. Windows brings a tar that reads zip files. */
function unpacked(archive, folder, only = []) {
  const to = path.join(cache, folder);
  const done = path.join(to, '.unpacked');
  if (existsSync(done) && readFileSync(done, 'utf8') === sha256(archive)) return to;
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xf', archive, '-C', to, ...only], { stdio: ['ignore', 'ignore', 'inherit'] });
  writeFileSync(done, sha256(archive));
  return to;
}

async function program() {
  const out = path.join(dist, 'program', 'helper.mjs');
  rmSync(path.dirname(out), { recursive: true, force: true });
  const result = await build({
    entryPoints: [at('src', 'main.ts')],
    outfile: out,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // Readable when somebody opens it: names stay, only empty space goes.
    minifyWhitespace: true,
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
    define: { HELPER_VERSION: JSON.stringify(version) },
    banner: { js: `// Archive Suite Helper ${version}. Open source under the MIT licence. Made from the files in device/src of the Archive Suite repository.` },
  });
  // The helper runs on Node.js alone: no package is built into it, and nothing of the AWS code.
  const inputs = Object.keys(result.metafile.inputs);
  const foreign = inputs.filter((i) => i.includes('node_modules'));
  if (foreign.length) throw new Error(`The helper must not build in packages, but it holds: ${foreign.slice(0, 5).join(', ')}`);
  say(`helper.mjs: ${Math.round(statSync(out).size / 1024)} KB from ${inputs.length} files`);
  return out;
}

/** The helper's own licence is the one text at the root of the repository. Nothing is built without it. */
function ownLicence() {
  const file = path.join(here, '..', 'LICENSE');
  if (!existsSync(file)) throw new Error('The file LICENSE is missing at the root of the repository. The helper is not built without its licence.');
  return file;
}

/** The licences that go with the program. */
function notices(to, nodeLicence) {
  copyFileSync(ownLicence(), path.join(to, 'LICENSE.txt'));
  if (nodeLicence) copyFileSync(nodeLicence, path.join(to, 'LICENSE-Node.js.txt'));
  writeFileSync(
    path.join(to, 'NOTICES.txt'),
    [
      `Archive Suite Helper ${version}`,
      '',
      'The helper is open source under the MIT licence (LICENSE.txt). Its source is in the folder "device" of the Archive Suite repository.',
      '',
      `This folder also holds Node.js ${NODE.version}, unchanged, as published at ${NODE.from}/ .`,
      'Node.js and the software inside it are under the licences in LICENSE-Node.js.txt.',
      'Node.js also holds SQLite, which is in the public domain.',
      '',
      'The installer for Windows was made with NSIS (Nullsoft Scriptable Install System), which is under the zlib/libpng licence;',
      'its LZMA compression is under the Common Public License 1.0. See https://nsis.sourceforge.io/License .',
      '',
    ].join('\r\n'),
  );
}

/** A PNG picture from RGBA bytes. */
function png(size, rgba) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 6, 0, 0, 0], 8);
  const lines = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(lines, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(lines, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
let crcTable;
function crc32(data) {
  crcTable ??= Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  let c = 0xffffffff;
  for (const b of data) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * The picture of the helper, drawn here so that the repository needs no picture file for it: a blue square with round
 * corners and a white speech bubble. Each point is measured sixteen times, so that the edges come out smooth.
 */
function picture(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const round = (x, y, cx, cy, w, h, r) => {
    const dx = Math.max(Math.abs(x - cx) - (w / 2 - r), 0);
    const dy = Math.max(Math.abs(y - cy) - (h / 2 - r), 0);
    return Math.hypot(dx, dy) <= r && Math.abs(x - cx) <= w / 2 && Math.abs(y - cy) <= h / 2;
  };
  const inTail = (x, y) => y >= 0.62 && y <= 0.8 && x >= 0.3 && x <= 0.3 + (0.8 - y) * 1.1;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let square = 0;
      let bubble = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          const x = (px + (sx + 0.5) / 4) / size;
          const y = (py + (sy + 0.5) / 4) / size;
          if (round(x, y, 0.5, 0.5, 0.94, 0.94, 0.2)) square += 1;
          if (round(x, y, 0.5, 0.44, 0.58, 0.4, 0.12) || inTail(x, y)) bubble += 1;
        }
      }
      const white = bubble / 16;
      const i = (py * size + px) * 4;
      rgba[i] = Math.round(0x0b + (0xff - 0x0b) * white);
      rgba[i + 1] = Math.round(0x5c + (0xff - 0x5c) * white);
      rgba[i + 2] = Math.round(0xab + (0xff - 0xab) * white);
      rgba[i + 3] = Math.round((square / 16) * 255);
    }
  }
  return rgba;
}

/** A Windows icon with the usual sizes. The small ones are plain bitmaps, the large one a PNG, as Windows wants them. */
function icon() {
  const entries = [16, 24, 32, 48, 64, 256].map((size) => {
    const rgba = picture(size);
    if (size === 256) return { size, data: png(size, rgba) };
    const head = Buffer.alloc(40);
    head.writeUInt32LE(40, 0);
    head.writeInt32LE(size, 4);
    head.writeInt32LE(size * 2, 8);
    head.writeUInt16LE(1, 12);
    head.writeUInt16LE(32, 14);
    const pixels = Buffer.alloc(size * size * 4);
    // Bottom line first, and blue before red.
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const from = ((size - 1 - y) * size + x) * 4;
        pixels.set([rgba[from + 2], rgba[from + 1], rgba[from], rgba[from + 3]], (y * size + x) * 4);
      }
    }
    const mask = Buffer.alloc(Math.ceil(size / 32) * 4 * size);
    return { size, data: Buffer.concat([head, pixels, mask]) };
  });
  const head = Buffer.alloc(6);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);
  let place = 6 + entries.length * 16;
  const list = entries.map((e) => {
    const b = Buffer.alloc(16);
    b[0] = e.size === 256 ? 0 : e.size;
    b[1] = e.size === 256 ? 0 : e.size;
    b.writeUInt16LE(1, 4);
    b.writeUInt16LE(32, 6);
    b.writeUInt32LE(e.data.length, 8);
    b.writeUInt32LE(place, 12);
    place += e.data.length;
    return b;
  });
  return Buffer.concat([head, ...list, ...entries.map((e) => e.data)]);
}

async function windows(script) {
  if (process.platform !== 'win32') throw new Error('The installer for Windows is built on Windows.');
  const node = unpacked(await fetched(NODE.windows.name, `${NODE.from}/${NODE.windows.name}`, NODE.windows.sha256), 'node-windows', ['node-v24.24.0-win-x64/node.exe', 'node-v24.24.0-win-x64/LICENSE']);
  const exe = path.join(node, 'node-v24.24.0-win-x64', 'node.exe');
  if (sha256(exe) !== NODE.windows.exe) throw new Error('node.exe is not the file that was expected.');
  const nsis = unpacked(await fetched(NSIS.name, NSIS.from, NSIS.sha256), 'nsis');

  const stage = path.join(dist, 'windows');
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  copyFileSync(exe, path.join(stage, 'node.exe'));
  copyFileSync(script, path.join(stage, 'helper.mjs'));
  writeFileSync(path.join(stage, 'helper.ico'), icon());
  notices(stage, path.join(node, 'node-v24.24.0-win-x64', 'LICENSE'));

  const out = path.join(dist, 'Archive-Suite-Helper-Setup.exe');
  rmSync(out, { force: true });
  execFileSync(path.join(nsis, NSIS.folder, 'makensis.exe'), ['/V2', '/INPUTCHARSET', 'UTF8', `/DVERSION=${version}`, `/DPROGRAM=${stage}`, `/DOUT=${out}`, at('installer', 'windows.nsi')], { stdio: 'inherit' });
  say(`Archive-Suite-Helper-Setup.exe: ${(statSync(out).size / 1024 / 1024).toFixed(1)} MB`);
  return out;
}

/** The installer for a Mac is one shell script with the helper's script inside it. Node.js it fetches itself, from its makers. */
function mac(script) {
  const body = readFileSync(script, 'utf8');
  const end = 'END_OF_THE_SCRIPT_OF_ARCHIVE_SUITE_HELPER';
  if (body.split('\n').some((l) => l.trim() === end)) throw new Error('The script holds the line that marks its end.');
  const out = path.join(dist, 'archive-suite-helper-mac.sh');
  const whole = body.endsWith('\n') ? body : `${body}\n`;
  const licence = readFileSync(ownLicence(), 'utf8').replace(/\r\n/g, '\n').trim();
  if (licence.split('\n').some((l) => l.trim() === 'END_OF_LICENCE') || /@[A-Z_0-9]+@/.test(licence)) throw new Error('The licence holds a line or a mark that the installer for a Mac uses itself.');
  const frame = readFileSync(at('installer', 'mac-install.sh'), 'utf8')
    .replace(/\r\n/g, '\n')
    .replaceAll('@VERSION@', version)
    .replaceAll('@NODE_VERSION@', NODE.version)
    .replaceAll('@NODE_FROM@', NODE.from)
    .replaceAll('@SHA_ARM64@', NODE.macArm.sha256)
    .replaceAll('@SHA_X64@', NODE.macIntel.sha256)
    .replaceAll('@HELPER_SHA256@', createHash('sha256').update(whole).digest('hex'))
    .replaceAll('@LICENCE@', () => licence);
  if ((frame.match(/@[A-Z_0-9]+@/g) ?? []).join() !== '@HELPER_SCRIPT@') throw new Error('A place in the installer for a Mac was not filled in.');
  // The line after the script ends it; the shell adds the line break the fingerprint counts on.
  const text = frame.replace('@HELPER_SCRIPT@', () => whole.slice(0, -1));
  writeFileSync(out, text, { mode: 0o755 });
  say(`archive-suite-helper-mac.sh: ${Math.round(statSync(out).size / 1024)} KB`);
  return out;
}

mkdirSync(dist, { recursive: true });
const script = await program();
const made = [];
if (what === 'all' || what === 'mac') made.push(mac(script));
if (what === 'windows' || (what === 'all' && process.platform === 'win32')) made.push(await windows(script));
if (made.length) {
  // Whoever downloads a file can compare it with this list.
  const have = readdirSync(dist).filter((n) => n.endsWith('.exe') || n.endsWith('.sh')).sort();
  writeFileSync(path.join(dist, 'SHA256SUMS.txt'), have.map((n) => `${sha256(path.join(dist, n))}  ${n}\n`).join(''));
  say(readFileSync(path.join(dist, 'SHA256SUMS.txt'), 'utf8').trim());
}
