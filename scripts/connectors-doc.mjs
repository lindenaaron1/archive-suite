// Writes CONNECTORS.md out of the about.json files and the rows in connectors/, the same data the page shows.
//   node scripts/connectors-doc.mjs           writes it
//   node scripts/connectors-doc.mjs --check   ends with 1 if CONNECTORS.md is not what the data say
//   node scripts/connectors-doc.mjs --count   prints how many services are reached and how
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const folder = path.join(root, 'connectors');
const read = (...p) => JSON.parse(readFileSync(path.join(folder, ...p), 'utf8'));

const direct = readdirSync(folder, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('_') && existsSync(path.join(folder, d.name, 'about.json')))
  .map((d) => ({ ...read(d.name, 'about.json'), type: 'direct' }));
const rows = readdirSync(path.join(folder, '_rows')).filter((f) => f.endsWith('.json')).map((f) => read('_rows', f));
const all = [...direct, ...rows].filter((a) => !a.demo);

/** All ways of one service, the most automatic first. */
const services = new Map();
for (const a of all) services.set(a.service, [...(services.get(a.service) ?? []), a]);
for (const ways of services.values()) ways.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
const byName = (a, b) => a[0].localeCompare(b[0], 'en');
const reached = [...services].filter(([, w]) => w.some((a) => a.type !== 'not-possible')).sort(byName);
const direct1 = reached.filter(([, w]) => w.some((a) => a.type === 'direct'));
const byFile = reached.filter(([, w]) => !w.some((a) => a.type === 'direct'));
const not = [...services].filter(([, w]) => w.every((a) => a.type === 'not-possible')).sort(byName);

if (process.argv.includes('--count')) {
  console.log(JSON.stringify({ services: services.size, direct: direct1.length, fileOrFeed: byFile.length, notPossible: not.length, ways: all.length }));
  process.exit(0);
}

const GROUPS = { email: 'E-mail', text: 'Texts', chat: 'Chat and meetings', social: 'Social media', voice: 'Calls and recordings', web: 'Websites and files', notes: 'Notes, CRM and AI' };
const MARK = { automatic: 'Automatic', 'one-click': 'One click now and then', 'by-hand': 'By hand' };
const cell = (t) => String(t ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
const links = (a) => (a.official.length ? a.official.map((l) => `[${cell(l.label)}](${l.url})`).join(', ') : 'No official page was found');
const sure = (a) => (a.sure === 'A' ? `read on ${a.readOn}` : a.readOn ? `partly read on ${a.readOn}` : 'not read, or it did not open');
const tested = (a) => (a.tested === 'real account' ? 'with a real account' : 'with made-up data only');

const out = [];
const say = (...l) => out.push(...l);
say('# Services', '');
say('Every service Archive Suite knows, how a copy is made, what is copied and what is missed. The page under **Connections** shows the same, with the steps for setting each one up.', '');
say(`**${direct1.length}** services are copied directly. **${byFile.length}** more come in as files or feeds, which the service sends or you export. **${not.length}** can't be reached; they are at the end, with the reason.`, '');
say('- **Automatic:** after the setup nothing has to be done again. **One click now and then:** you start it. **By hand:** you export and upload a file.');
say('- **Tested:** the connections were tested with made-up answers, written after the official pages linked here, and not yet with real accounts, unless it says so. The AWS setup was checked by building its templates, and has not yet been run in a real account.');
say('- Anything else can be kept by picture (a public page by itself, any open page with the browser button) or with **Upload**.');
say('- Connect only accounts that you own or have the right to archive.', '');

for (const [group, title] of Object.entries(GROUPS)) {
  const here = reached.filter(([, w]) => w[0].group === group);
  if (!here.length) continue;
  say(`## ${title}`, '');
  if (group === 'voice') say("Archive Suite records no calls itself. It copies recordings that another service made. In some states everyone on the call has to agree before it is recorded. Check that your phone or meeting service tells people.", '');
  for (const [name, ways] of here) {
    say(`### ${name}`, '');
    for (const a of ways.filter((w) => w.type !== 'not-possible')) {
      say(`**${cell(a.way)}** (${MARK[a.mark]})`, '');
      say(`- Copied: ${cell(a.copies)}`, `- Missed: ${cell(a.misses)}`, `- Needed: ${cell(a.needs)}`);
      if (a.review && a.mark !== 'by-hand') say("- The service has to review your app first. Until then, keep it by picture or upload.");
      if (a.cost) say(`- The service charges: ${cell(a.cost)}`);
      if (a.limits) say(`- Limits: ${cell(a.limits)}`);
      say(`- Tested ${tested(a)}. Sources (${sure(a)}): ${links(a)}`, '');
    }
  }
}
say('## Not possible', '', '| Service | Reason | What to do instead | Official page |', '|---|---|---|---|');
for (const [name, [a]] of not) say(`| ${cell(name)} | ${cell(a.reason)} | ${cell(a.instead)} | ${links(a)} |`);
say('');

const text = out.join('\n');
const file = path.join(root, 'CONNECTORS.md');
if (process.argv.includes('--check')) {
  const now = existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';
  if (now !== text) {
    console.error('CONNECTORS.md is not what connectors/ says. Run: node scripts/connectors-doc.mjs');
    process.exit(1);
  }
} else {
  writeFileSync(file, text);
  console.log(`CONNECTORS.md: ${services.size} services, ${direct1.length} directly, ${byFile.length} by file or feed, ${not.length} not possible.`);
}
