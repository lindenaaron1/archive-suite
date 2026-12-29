// The licence text of a package for the list that goes with the program. A package that ships no licence file gets the
// standard text of the licence it names, with its author as the holder, because MIT, ISC and Apache-2.0 ask for the
// text and the copyright line to go along.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const ISC = `Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.`;

const read = (...file) => readFileSync(path.join(...file), 'utf8').replace(/\r\n/g, '\n').trim();
const ours = (name) => read(import.meta.dirname, 'licence-texts', name);
const apache = () => ours('Apache-2.0.txt');

/** The licences that packages keep only in their source code, word for word. They ship no licence file. */
const KEPT = { saxes: 'saxes.txt' };

/** The licence in the README of a package, when it stands there with its copyright line and its whole text. */
function licenceInReadme(dir, files) {
  const file = files.find((f) => /^readme/i.test(f));
  const part = file && /^#+ *licen[cs]e.*\n([\s\S]*?)(?=^#+ |(?![\s\S]))/im.exec(read(dir, file))?.[1];
  if (!part || !/copyright \(c\)/i.test(part) || !/permission (is hereby granted|to use, copy)/i.test(part) || !/as is/i.test(part)) return null;
  return part.replaceAll('&lt;', '<').replaceAll('&gt;', '>').trim();
}

/** What a package brings along from others and tells somewhere else than in its own licence file. */
const BROUGHT = {
  mailparser: (dir) => read(dir, 'dist/vendor/html.LICENSES.txt'),
  // The package names none of the libraries inside its wasm files. Look at them again when its version changes.
  'tesseract.js-core': () => ours('tesseract.js-core.txt'),
};

/** The standard texts, by the name a package gives its licence. */
const STANDARD = {
  MIT: (holder) => `MIT License\n\nCopyright (c) ${holder}\n\n${MIT}`,
  ISC: (holder) => `ISC License\n\nCopyright (c) ${holder}\n\n${ISC}`,
  'Apache-2.0': (holder) => `Copyright ${holder}\n\n${apache()}`,
};

/** The licence a package names. */
export function licenceNameOf(pkg) {
  return typeof pkg.license === 'string' ? pkg.license : pkg.license?.type ?? 'see its text';
}

/** The author of a package by name, without address. */
export function holderOf(pkg) {
  const name = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
  return String(name ?? '').replace(/\s*[<(].*$/, '').trim() || `the authors of ${pkg.name}`;
}

/** The licence of the package in `dir`, then its notices and those of what it brings along. A package without a licence stops the build. */
export function licenceTextOf(dir, pkg) {
  const files = existsSync(dir) ? readdirSync(dir) : [];
  return [ownLicence(dir, pkg, files), ...files.filter((f) => /^notice/i.test(f)).map((f) => read(dir, f)), ...(BROUGHT[pkg.name] ? [BROUGHT[pkg.name](dir)] : [])].join('\n\n');
}

/** Its own file, the text kept here, the one in its README, else the standard text. */
function ownLicence(dir, pkg, files) {
  const own = files.filter((f) => /^(licen[cs]e|copying)/i.test(f));
  // A package under "MIT or another one" is used under MIT, and has a file for each.
  const file = (/\bMIT\b.*\bOR\b|\bOR\b.*\bMIT\b/.test(licenceNameOf(pkg)) && own.find((f) => /(^|[^a-z])mit([^a-z]|$)/i.test(f))) || own[0];
  if (file) return read(dir, file);
  if (KEPT[pkg.name]) return ours(KEPT[pkg.name]);
  const inReadme = licenceInReadme(dir, files);
  if (inReadme) return inReadme;
  const standard = STANDARD[licenceNameOf(pkg)];
  if (!standard) throw new Error(`${pkg.name} ${pkg.version} ships no licence file and names a licence without a standard text here (${licenceNameOf(pkg)}). Add its text to scripts/licence-text.mjs.`);
  return standard(holderOf(pkg));
}

/** Notices that stand only in the code of a package. The build takes all comments out, so they have to go into the list. */
export function noticesInside(files, text) {
  const found = new Set();
  for (const file of files) {
    for (const [block] of read(file).matchAll(/\/\*[\s\S]*?\*\/|(?:^[ \t]*\/\/.*\n?)+/gm)) {
      if (!/copyright|\(c\) *\d{4}/i.test(block)) continue;
      const plain = block.split('\n').map((l) => l.replace(/^\s*(\/\*+!?|\*+\/|\*|\/\/+)/, '').replace(/\*\/\s*$/, '').trimEnd()).join('\n').trim();
      if (!text.includes(plain)) found.add(plain);
    }
  }
  return [...found];
}

/** The name and the whole text of every package that one of these files belongs to, in the order of their folders. */
export function packageTexts(files) {
  const packages = new Map();
  for (const file of files.map((f) => f.replaceAll('\\', '/').replace(/^\0/, '').replace(/\?.*$/, '')).sort()) {
    const folder = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(`${file}/`)?.[1];
    if (!folder) continue;
    const pkg = JSON.parse(read(folder, 'package.json'));
    // The same version can lie in two folders.
    const id = `${pkg.name} ${pkg.version}`;
    if (!packages.has(id)) packages.set(id, { folder, pkg, code: new Set() });
    if (/\.[cm]?[jt]sx?$/.test(file) && existsSync(file)) packages.get(id).code.add(file);
  }
  return new Map([...packages].map(([id, { folder, pkg, code }]) => {
    const text = licenceTextOf(folder, pkg);
    return [id, `${id} (${licenceNameOf(pkg)})\n\n${[text, ...noticesInside(code, text)].join('\n\n')}\n`];
  }));
}
