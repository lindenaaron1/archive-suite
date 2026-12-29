// Makes connectors/generated.ts out of the folders in connectors/ and the readers, so that nobody edits a shared list.
//   node scripts/generate.mjs          writes the file if something changed; ends with 1 if an about.json is wrong
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = (...p) => path.join(root, ...p);
const wrong = [];
const GROUPS = ['email', 'text', 'social', 'chat', 'voice', 'web', 'notes'];
const DOORS = ['email', 's3', 'sftp', 'webhook', 'upload', 'phone', 'computer', 'browser-button'];
const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function check(file, id, isRow) {
  let a;
  try {
    a = JSON.parse(readFileSync(at(file), 'utf8'));
  } catch (e) {
    wrong.push(`${file}: can't be read (${e.message})`);
    return undefined;
  }
  const need = (ok, what) => ok || wrong.push(`${file}: ${what}`);
  const text = (k) => need(typeof a[k] === 'string' && a[k].trim() !== '', `"${k}" is missing`);
  need(a.id === id, `"id" has to be "${id}"`);
  for (const k of ['service', 'way', 'copies', 'misses', 'needs']) text(k);
  need(GROUPS.includes(a.group), `"group" is one of ${GROUPS.join(', ')}`);
  need(Number.isInteger(a.order) && a.order > 0, '"order" is 1, 2, 3 ...');
  need(['automatic', 'one-click', 'by-hand'].includes(a.mark), '"mark" is automatic, one-click or by-hand');
  need(a.sure === 'A' || a.sure === 'B', '"sure" is A or B');
  need(a.sure !== 'A' || /^\d{4}-\d{2}-\d{2}$/.test(a.readOn ?? ''), '"readOn" is the day the official page was read, 2026-12-27');
  need((isRow && a.type === 'not-possible' && a.tested === undefined) || a.tested === 'made-up data' || a.tested === 'real account', '"tested" is "made-up data" or "real account"');
  need(Array.isArray(a.official) && a.official.every((l) => l.label && /^https:\/\//.test(l.url)), '"official" is a list of { label, url } with https addresses');
  if (isRow) {
    need(['feed', 'files', 'recordings', 'not-possible'].includes(a.type), '"type" is feed, files, recordings or not-possible');
    if (a.type === 'not-possible') text('reason'), text('instead');
    else {
      need(Array.isArray(a.doors) && a.doors.length > 0 && a.doors.every((d) => DOORS.includes(d)), `"doors" is a list out of ${DOORS.join(', ')}`);
      need(a.quietDays === undefined || (Number.isInteger(a.quietDays) && a.quietDays >= 0), '"quietDays" is a number of days, 0 for never');
      need(a.mark !== 'by-hand' || !a.doors.some((d) => d === 's3' || d === 'sftp') || a.quietDays === 0, '"quietDays" is 0 where files are laid down by hand: nobody can say when the next one comes');
      need(Array.isArray(a.steps) && a.steps.length > 0 && a.steps.every((s) => s.text), '"steps" is a list of { text, link? }');
    }
  } else need(a.official?.length > 0, '"official" needs at least one link');
  return a;
}

const folders = readdirSync(at('connectors'), { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== '_rows').map((d) => d.name).filter((n) => existsSync(at('connectors', n, 'index.ts'))).sort();
const rows = existsSync(at('connectors/_rows')) ? readdirSync(at('connectors/_rows')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort() : [];
const abouts = [];
for (const n of folders) {
  if (n !== '_example' && !ID.test(n)) wrong.push(`connectors/${n}: a folder name has small letters, digits and hyphens`);
  if (!existsSync(at('connectors', n, 'about.json'))) wrong.push(`connectors/${n}: about.json is missing`);
  else abouts.push(check(`connectors/${n}/about.json`, n === '_example' ? 'example' : n, false));
}
for (const n of rows) {
  if (!ID.test(n)) wrong.push(`connectors/_rows/${n}.json: a file name has small letters, digits and hyphens`);
  if (folders.includes(n)) wrong.push(`connectors/_rows/${n}.json: there is a connector with this name`);
  abouts.push(check(`connectors/_rows/${n}.json`, n, true));
}
const readers = [
  ...readdirSync(at('core/readers')).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('_')).sort().map((f) => ({ id: f.slice(0, -3), from: `../core/readers/${f.slice(0, -3)}.js` })),
  ...readdirSync(at('connectors'), { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(at('connectors', d.name, 'reader.ts'))).map((d) => ({ id: d.name, from: `./${d.name}/reader.js` })),
];
const readerIds = new Set(readers.map((r) => r.id));
for (const a of abouts) for (const r of a?.readers ?? []) if (!readerIds.has(r)) wrong.push(`${a.id}: there is no reader "${r}" (core/readers/${r}.ts or connectors/${r}/reader.ts)`);

if (wrong.length) {
  console.error(wrong.join('\n'));
  process.exit(1);
}

const lines = [
  '// Made by scripts/generate.mjs. Not kept in Git; don\'t edit.',
  "import type { About, Connector } from '../core/contract.js';",
  "import type { Reader } from '../core/readers/_reader.js';",
  ...folders.flatMap((n, i) => [`import c${i} from './${n}/index.js';`, `import a${i} from './${n}/about.json' with { type: 'json' };`]),
  ...rows.map((n, i) => `import r${i} from './_rows/${n}.json' with { type: 'json' };`),
  ...readers.map((r, i) => `import d${i} from '${r.from}';`),
  '',
  `export const connectors: ReadonlyArray<{ connector: Connector; about: About }> = [${folders.map((_n, i) => `\n  { connector: c${i}, about: a${i} as About },`).join('')}\n];`,
  `export const rows: readonly About[] = [${rows.map((_n, i) => `\n  r${i} as About,`).join('')}\n];`,
  `export const readers: readonly Reader[] = [${readers.map((_r, i) => `d${i}`).join(', ')}];`,
  '',
];
const out = at('connectors/generated.ts');
const text = lines.join('\n');
if (!existsSync(out) || readFileSync(out, 'utf8') !== text) writeFileSync(out, text);
console.log(`${folders.length} connectors, ${rows.length} other rows, ${readers.length} readers`);
