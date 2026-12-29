import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { licenceTextOf, noticesInside, packageTexts, type PackageFacts } from './licence-text.mjs';

const root = path.resolve(import.meta.dirname, '..');
const file = (...p: string[]) => readFileSync(path.join(root, ...p), 'utf8').replace(/\r\n/g, '\n');
const folder = (name: string) => path.join(root, 'node_modules', name);
const facts = (name: string) => JSON.parse(file('node_modules', name, 'package.json')) as PackageFacts;
const textOf = (name: string) => licenceTextOf(folder(name), facts(name));

const made = mkdtempSync(path.join(tmpdir(), 'licence-text-'));
afterAll(() => rmSync(made, { recursive: true, force: true }));
/** A made-up package with these files. */
function madeUp(name: string, license: string, files: Record<string, string>) {
  const dir = path.join(made, 'node_modules', name);
  mkdirSync(dir, { recursive: true });
  for (const [as, text] of Object.entries({ ...files, 'package.json': JSON.stringify({ name, version: '1.2.3', license, author: 'Pat Example' }) })) writeFileSync(path.join(dir, as), text);
  return dir;
}

it('takes the MIT text of a package that may be used under MIT or another licence', () => {
  expect(textOf('@zone-eu/mailsplit')).toBe(file('node_modules/@zone-eu/mailsplit/LICENSE.MIT').trim());
  const dir = madeUp('either', '(EUPL-1.2 OR MIT)', { 'LICENSE.EUPL': 'the other one', 'LICENSE_MIT.txt': 'the MIT one' });
  expect(licenceTextOf(dir, { name: 'either', version: '1.2.3', license: '(EUPL-1.2 OR MIT)' })).toBe('the MIT one');
});

it('takes the licence of a package without a licence file from what is kept here or from its README', () => {
  expect(textOf('saxes')).toContain('Copyright (c) Isaac Z. Schlueter and Contributors');
  expect(textOf('isarray')).toMatch(/Copyright \(c\) 2013 Julian Gruber <[\s\S]+Permission is hereby granted[\s\S]+SOFTWARE\.$/);
  // A README that only names the licence is no licence text.
  const dir = madeUp('named', 'MIT', { 'README.md': '# Named\n\n## License\n\nMIT\n' });
  expect(licenceTextOf(dir, { name: 'named', version: '1.2.3', license: 'MIT', author: 'Pat Example' })).toMatch(/^MIT License\n\nCopyright \(c\) Pat Example\n/);
});

it('brings the notices of a package and of what it holds from others', () => {
  const cognito = textOf('amazon-cognito-identity-js');
  expect(cognito).toContain(file('node_modules/amazon-cognito-identity-js/NOTICE.txt').trim());
  expect(cognito).toContain('Tom Wu');
  expect(textOf('mailparser')).toContain(file('node_modules/mailparser/dist/vendor/html.LICENSES.txt').trim());
  // Without a licence file the standard text stands first, and the notice still comes along.
  const dir = madeUp('bare', 'MIT', { NOTICE: 'Holds a part by Sam Example.' });
  expect(licenceTextOf(dir, { name: 'bare', version: '1.2.3', license: 'MIT', author: 'Pat Example' })).toMatch(/^MIT License\n\nCopyright \(c\) Pat Example\n[\s\S]+\n\nHolds a part by Sam Example\.$/);
});

it('names every library inside the files that read words in pictures', () => {
  const text = textOf('tesseract.js-core');
  for (const holder of ['Leptonica.  All rights reserved.', 'Thomas G. Lane, Guido Vollbeding', 'this software is based in part on the work of the Independent JPEG Group', 'The PNG Reference Library Authors', 'Sam Leffler', '2010, Google Inc.', 'Eric S. Raymond', 'Jean-loup Gailly and Mark Adler', 'The Julia Project', 'Rich Felker', 'Emscripten authors']) expect(text).toContain(holder);
  // The list was made for this version. With another one, look at third_party/ in its repository, then change the number.
  expect(facts('tesseract.js-core').version).toBe('6.1.2');
});

it('finds the notices that stand only in the code', () => {
  const dir = madeUp('inside', 'MIT', {
    LICENSE: 'Copyright (c) 2020 Pat Example\nDo what you like.',
    'index.js': '/*!\n * Copyright (c) 2011 Sam Example\n * Under the MIT licence.\n */\nconst a = 1; /* no notice */\n// Copyright (c) 2020 Pat Example\n// (c) 2009 Kim Example\n// All rights kept.\nexport default a;\n',
  });
  const index = path.join(dir, 'index.js');
  expect(noticesInside([index], '')).toEqual(['Copyright (c) 2011 Sam Example\n Under the MIT licence.', ' Copyright (c) 2020 Pat Example\n (c) 2009 Kim Example\n All rights kept.'].map((t) => t.trim()));
  expect(noticesInside([index, index], 'Copyright (c) 2011 Sam Example\n Under the MIT licence.')).toHaveLength(1);
});

it('puts each package into the list once, with the notices of the files that are used', () => {
  const texts = packageTexts([path.join(folder('qrcode'), 'lib/core/qrcode.js'), `\0${folder('qrcode')}/lib/browser.js?commonjs-module`, path.join(folder('puppeteer-core'), 'lib/third_party/mitt/mitt.js'), path.join(folder('@tesseract.js-data/eng'), '4.0.0_best_int/eng.traineddata.gz'), path.join(root, 'core/jobs.ts')]);
  expect([...texts.keys()].map((k) => k.replace(/ [^ ]+$/, ''))).toEqual(['@tesseract.js-data/eng', 'puppeteer-core', 'qrcode']);
  const qrcode = [...texts.values()][2];
  for (const holder of ['Ryan Day', 'Kazuhiko Arase']) expect(qrcode).toContain(holder);
});

it('holds the list of the Android app in the notices, with the notices of its libraries', () => {
  const app = file('android/app/src/main/res/raw/licences.txt');
  for (const holder of ['Jeremias Märki', 'Dietmar Bürkle', 'Copyright 2016-2024 JetBrains', 'Copyright 2010-2024 JetBrains']) expect(app).toContain(holder);
  // Red? Run "npm run build" and "npm run notices".
  expect(file('THIRD_PARTY_NOTICES.md').includes(app.slice(app.indexOf('The app also holds these libraries')).trim())).toBe(true);
});
