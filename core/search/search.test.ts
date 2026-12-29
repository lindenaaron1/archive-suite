import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { beforeEach, describe, expect, it } from 'vitest';
import { keep, readItem } from '../archive.js';
import type { Captured } from '../contract.js';
import { makeZip } from '../parts.test-help.js';
import { Bench } from '../testkit.js';
import { archiveRoutes, filtersOf } from '../api/archive.js';
import type { Call } from '../api/router.js';
import { dispatch } from '../work.js';
import example from '../../connectors/_example/index.js';
import { kindOf, textOf } from './extract.js';
import { indexNeedsCare, readManifest, rebuildStep, runIndexer } from './indexer.js';
import { PictureReader, pixelsOf, runPictures } from './pictures.js';
import { notUsed, phoneForms, readQuery } from './query.js';
import { Searcher } from './search.js';

const file = (n: string) => readFileSync(path.join(import.meta.dirname, 'fixtures', n));

const queryToFts = (typed: string) => readQuery(typed).fts;

describe('what a person types', () => {
  it('becomes a question that is never an error', () => {
    expect(queryToFts('lunch "blue umbrella" -garden bake*')).toBe('("lunch" AND "blue umbrella") NOT "garden"');
    expect(readQuery('lunch bake* -garden').begins).toBe('"bake"*');
    expect(queryToFts('a OR b')).toBe('("a" OR "b")');
    expect(queryToFts('OR a OR OR -b OR')).toBe('("a") NOT "b"');
    expect(queryToFts('call (555) 555-0100 now')).toBe('"call" AND ("5555550100" OR "15555550100" OR "555 555 0100") AND "now"');
    expect(queryToFts('+1 555-555-0100')).toBe('("5555550100" OR "15555550100" OR "555 555 0100" OR "1 555 555 0100")');
    expect(queryToFts('+44 5555 550100')).toContain(`"44${'5555550100'}"`);
    expect(queryToFts('2026-03-02')).toBe('"2026-03-02"');
    expect(queryToFts('-- "" * ( ) NEAR(a')).toBe('"NEAR(a"');
    expect(queryToFts('and')).toBe('"and"');
  });
  it('says what it left out', () => {
    expect(notUsed('-garden lunch')).toEqual([]);
    expect(notUsed('-garden')).toEqual([expect.stringContaining('leave out')]);
    expect(notUsed('lunch -garden')).toEqual([]);
    expect(notUsed('***')).toEqual(['There is no word in this search.']);
    expect(notUsed('lunch', '***')).toEqual(['There is no name or number under Person.']);
    expect(notUsed('', 'NOT kim')).toEqual([expect.stringContaining('nothing can be left out')]);
    expect(notUsed('', 'Mary Smith-Jones')).toEqual([]);
    expect(phoneForms('+1 (555) 555-0100')).toEqual(['15555550100', '5555550100']);
  });
});

describe('words of files', () => {
  const sheet = async () => makeZip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="Bread"/></sheets></workbook>',
    'xl/sharedStrings.xml': '<sst><si><t>Rolls</t></si><si><r><t>Poppy </t></r><r><t>seed</t></r></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c t="s"><v>0</v></c><c><v>12</v></c></row><row><c t="s"><v>1</v></c><c t="inlineStr"><is><t>Friday</t></is></c></row></sheetData></worksheet>',
  });
  const word = async () => makeZip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Recipe for plum cake</w:t></w:r></w:p></w:body></w:document>',
  });
  it('come out of PDF, Word, Excel, web page, e-mail and text', async () => {
    expect((await textOf('a.pdf', undefined, file('note.pdf'))).text).toContain('poppy seed rolls');
    expect((await textOf('a.docx', undefined, await word())).text).toBe('Recipe for plum cake');
    expect((await textOf('a.xlsx', undefined, await sheet())).text).toBe('Bread\nRolls\t12\nPoppy seed\tFriday');
    expect((await textOf('a', 'text/html; charset=utf-8', Buffer.from('<p>Hi</p>'))).text).toBe('Hi');
    expect((await textOf('x.eml', undefined, Buffer.from('From: Kim <kim@example.net>\r\nSubject: Walk\r\n\r\nAt three.'))).text).toContain('At three.');
    expect((await textOf('a.txt', undefined, Buffer.from('plain'))).text).toBe('plain');
  });
  it('say why there are none', async () => {
    expect((await textOf('a.pdf', undefined, Buffer.from('%PDF-1.4 broken'))).unread).toBe('damaged');
    expect((await textOf('a.docx', undefined, Buffer.from('nothing'))).unread).toBe('damaged');
    expect((await textOf('a.xyz', undefined, Buffer.from('nothing'))).unread).toBe('not-supported');
    expect((await textOf('a.txt', undefined, Buffer.alloc(16 * 1024 * 1024))).unread).toBe('too-large');
    expect((await textOf('a.txt', undefined, Buffer.from(' '))).unread).toBe('no-text');
    expect((await textOf('a.txt', undefined, Buffer.alloc(3_000_000, 'word '))).unread).toBe('cut');
    const bomb = await makeZip({ 'word/document.xml': Buffer.alloc(120 * 1024 * 1024) });
    expect((await textOf('a.docx', undefined, bomb)).unread).toBe('too-large');
    expect(kindOf('x', 'application/pdf')).toBe('pdf');
  });
});

const origin = { connector: 'example', service: 'Example', connection: { id: 'c1', name: 'x' }, way: 'connection' as const };
const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString();
const msg = (n: number, o: Partial<Captured> = {}): Captured => ({ sourceId: `m${n}`, version: '1', kind: 'message', account: 'pat@example.com', sentAt: day(n), sender: { name: 'Kim Muster', address: '+15555550100' }, title: `Note ${n}`, text: `Message number ${n} about the garden`, original: { name: 'm.json', type: 'application/json', data: `{"n":${n}}` }, ...o });

describe('the index', () => {
  let b: Bench<{ answer(): undefined }>;
  let s: Searcher;
  beforeEach(() => {
    b = new Bench({ connector: example, fields: {} }, { answer: () => undefined });
    s = new Searcher(b.deps);
    return () => s.close();
  });
  const put = async (...items: Captured[]) => { for (const i of items) await keep(b.deps, origin, i); };
  const run = () => runIndexer(b.deps, 600_000);
  const titles = async (f: Parameters<Searcher['search']>[0], o?: Parameters<Searcher['search']>[1]) => (await s.search(f, o)).items.map((i) => i.title.replace(/[\u0001\u0002]/g, ''));

  it('finds an item with only a day by its day, also after the time zone was changed', async () => {
    await put(msg(1, { title: 'Day', sentAt: '2026-03-02T17:00:00.000Z', onDay: '2026-03-02' }), msg(2, { title: 'Moment', sentAt: '2026-03-02T17:00:00.000Z' }));
    await run();
    const on = (d: string, zone: string) => titles(filtersOf((n) => (n === 'from' || n === 'to' ? [d] : []), zone));
    expect((await on('2026-03-02', 'America/New_York')).sort()).toEqual(['Day', 'Moment']);
    expect(await on('2026-03-02', 'Pacific/Auckland')).toEqual(['Day']);
    expect(await on('2026-03-03', 'Pacific/Auckland')).toEqual(['Moment']);
    // A month that doesn't exist is no fault of the program, and is said.
    expect(() => on('2026-13-45', 'America/New_York')).toThrow('There is no day "2026-13-45".');
  });

  it('finds words, people, numbers and files, newest first, page by page', async () => {
    await put(...Array.from({ length: 12 }, (_x, i) => msg(i)), msg(20, { title: 'Order', text: undefined, kind: 'message', sender: { address: 'robin@example.org' }, attachments: [{ name: 'list.pdf', data: file('note.pdf') }] }));
    expect((await s.search({})).waiting).toBe(true);
    expect(await run()).toEqual({ state: 'done', indexed: 13 });
    const first = await s.search({ q: 'gardens' }, { limit: 5 });
    expect(first).toMatchObject({ total: 12, waiting: false });
    expect(first.items[0].snippet).toContain('\u0001garden\u0002');
    const seen = first.items.map((i) => i.id);
    for (let next = first.next; next; ) { const r = await s.search({ q: 'gardens' }, { limit: 5, after: next }); seen.push(...r.items.map((i) => i.id)); next = r.next; }
    expect(new Set(seen).size).toBe(12);
    expect(first.items.map((i) => i.title)).toEqual(['Note 11', 'Note 10', 'Note 9', 'Note 8', 'Note 7']);
    expect(await titles({ q: 'poppy' })).toEqual(['Order']);
    expect(await titles({ q: 'list.pdf' })).toEqual(['Order']);
    expect((await s.search({ q: '(555) 555-0100' })).total).toBe(12);
    expect((await s.search({ person: 'muster' })).total).toBe(12);
    expect(await titles({ person: 'garden' })).toEqual([]);
    expect(await titles({ from: day(10), to: day(12) }, { order: 'oldest' })).toEqual(['Note 10', 'Note 11']);
    expect(await titles({ withFiles: true })).toEqual(['Order']);
    expect(await titles({ q: 'number 3' }, { order: 'best' })).toEqual(['Note 3']);
    expect((await s.search({ connectors: ['other'] })).total).toBe(0);
    await expect(s.search({}, { after: 'nonsense' })).rejects.toMatchObject({ kind: 'gone' });
    const all = [];
    for await (const id of s.ids({ q: 'garden' })) all.push(id);
    expect(all).toHaveLength(12);
    expect(await s.counts()).toMatchObject({ total: 13, earliest: day(0), latest: day(20), services: [{ connector: 'example', count: 13, accounts: [{ account: 'pat@example.com', count: 13 }] }] });
  });

  it('shows one hit alone when others match as well', async () => {
    await put(msg(1), msg(2), msg(3));
    await run();
    expect(await titles({ q: 'garden' }, { limit: 1 })).toEqual(['Note 3']);
    expect(await titles({ q: 'garden' }, { limit: 1, order: 'best' })).toHaveLength(1);
  });

  it('finds a number in a text however it is written, and leaves out a word wherever the minus stands', async () => {
    await put(msg(1, { title: 'A', text: 'Ring (555) 555-0123' }), msg(2, { title: 'B', text: 'Ring +15555550123' }), msg(3, { title: 'C', text: 'Policy 555-01-0199, news' }), msg(4, { title: 'D', text: 'Ring about the news' }));
    await run();
    for (const q of ['(555) 555-0123', '555-555-0123', '+1 555 555 0123', '5555550123']) expect((await titles({ q })).sort(), q).toEqual(['A', 'B']);
    expect(await titles({ q: '555-01-0199' })).toEqual(['C']);
    expect(await titles({ q: '"555-01-0199"' })).toEqual(['C']);
    expect(await titles({ q: 'ring -news about' })).toEqual([]);
    expect((await titles({ q: 'policy OR ring -news' })).sort()).toEqual(['A', 'B']);
    expect(await titles({ q: 'ring -555-555-0123' })).toEqual(['D']);
    expect(await titles({ q: '\u201cabout the news\u201d' })).toEqual(['D']);
  });

  it('finds every word by its beginning, also one longer than its stem', async () => {
    await put(
      msg(1, { title: 'A', text: 'The contract was terminated by the organization.' }), msg(2, { title: 'B', text: 'Negotiation of the regulation at two universities' }),
      msg(3, { title: 'C', text: 'Running a meeting in the café, 2024-03-15' }), msg(4, { title: 'D', text: 'The terminal of the airport', sender: { name: 'José Muster', address: 'jose.muster@example.net' } }),
    );
    await run();
    const found = async (q: string, o?: Parameters<Searcher['search']>[1]) => (await titles({ q }, o)).sort().join('');
    for (const [q, want] of Object.entries({
      'terminat*': 'A', 'termin*': 'AD', 'Organiz*': 'A', 'organi*': 'A', 'negotiat*': 'B', 'regulat*': 'B', 'universit*': 'B', 'meetin*': 'C', 'runn*': 'C', 'caf*': 'C', 'CAFÉ*': 'C', 'erminat*': '',
      'contract terminat*': 'A', 'terminat* OR meeting': 'AC', 'terminat* OR runn*': 'AC', 'the -terminat*': 'BCD', 'the -termin*': 'BC', 'termin* -airport': 'A', '2024-03*': 'C', 'jose.mus*': 'D', '2024*': 'C',
    })) expect(await found(q), q).toBe(want);
    expect(await found('termin*', { order: 'best' })).toBe('AD');
    expect((await s.search({ q: 'terminat*' })).items[0].snippet).toContain('\u0001terminated\u0002');
    expect((await s.search({ q: 'contract terminat*' })).items[0].snippet).toContain('\u0001terminated\u0002');
    expect(await titles({ person: 'jos*' })).toEqual(['D']);
    const all: string[] = [];
    for await (const id of s.ids({ q: 'terminat*' })) all.push(id);
    expect(all).toHaveLength(1);
  });

  it('finds two numbers beside one another, and one number in groups', async () => {
    await put(msg(1, { title: 'A', text: 'The fees for 2024 were higher than the budget of 2025 said.' }), msg(2, { title: 'B', text: 'Order 10234 was sent in March 2026 to room 101' }), msg(3, { title: 'C', text: 'Ring 555 555 0123 about the fees' }), msg(4, { title: 'D', text: 'The fees of 2024' }));
    await run();
    for (const [q, want] of Object.entries({ 'fees 2024 2025': 'A', '2024 2025': 'A', 'budget 2025 2024': 'A', '10234 2026': 'B', 'order 10234 2026': 'B', '101 10234': 'B', '555 555 0123': 'C', 'fees -555 555 0123': 'AD', 'fees -2025 2024': 'D' })) expect((await titles({ q })).sort().join(''), q).toBe(want);
  });

  it('takes a part of a number under Person, and never everybody for signs alone', async () => {
    await put(msg(1), msg(2, { sender: { name: 'Robin' } }));
    await run();
    for (const person of ['555-0100', '5550100', '(555) 555-0100']) expect(await titles({ person }), person).toEqual(['Note 1']);
    for (const person of ['?', '-', '***']) expect(await s.search({ person }), person).toMatchObject({ items: [], total: 0, notes: [expect.stringContaining('no name or number')] });
    const all: string[] = [];
    for await (const id of s.ids({ person: '***' })) all.push(id);
    expect(all).toEqual([]);
  });

  it('shows the first of thousands of people, so that a page stays small', async () => {
    await put(msg(1, { recipients: Array.from({ length: 2600 }, (_x, i) => ({ name: `Person${i} Example`, address: `person${i}@example.com` })) }));
    await run();
    const { people } = (await s.search({ person: 'person2599@example.com' })).items[0];
    expect(people.length).toBeLessThan(2001);
    expect(people).toMatch(/Kim Muster.* · person\d+@example\.com$|Example$/);
  });

  it('says when pictures still wait to be read, in a search for words', async () => {
    await put(msg(1));
    await run();
    await b.table.put({ pk: 'PICQ', sk: 'x', id: 'x' });
    expect((await s.search({ q: 'garden' })).notes).toEqual([expect.stringContaining('pictures are still being read')]);
    expect((await s.search({})).notes).toEqual([]);
  });

  it('finds words of a writing without spaces, alone and beside others', async () => {
    await put(
      msg(1, { title: '明日の会議', text: '明日の会議は十時です。The budget is attached.', sender: { name: '田中 太郎' } }), msg(2, { title: 'B', text: '我们明天开会讨论基金费用' }),
      msg(3, { title: 'C', text: 'ประชุมพรุ่งนี้เวลาสิบโมง' }), msg(4, { title: 'D', text: '내일 회의는 열 시입니다' }), msg(5, { title: 'E', text: 'The budget of the garden, 100% sure' }),
    );
    await run();
    expect(await titles({ q: '会議' })).toEqual(['明日の会議']);
    expect((await s.search({ q: '会議' })).items[0]).toMatchObject({ title: '明日の\u0001会議\u0002', snippet: expect.stringContaining('\u0001会議\u0002は十時です') });
    expect(await titles({ q: '费用' })).toEqual(['B']);
    expect(await titles({ q: 'พรุ่งนี้' })).toEqual(['C']);
    expect(await titles({ q: '회의' })).toEqual(['D']);
    expect(await titles({ q: 'budgets 会議' })).toEqual(['明日の会議']);
    expect(await titles({ q: 'budget 会議' }, { order: 'best' })).toEqual(['明日の会議']);
    expect(await titles({ q: 'budget -会議' })).toEqual(['E']);
    expect(await titles({ q: '会議 -budget' })).toEqual([]);
    expect(await titles({ q: '费用 -budget -会議' })).toEqual(['B']);
    expect((await titles({ q: '费用 OR garden' })).sort()).toEqual(['B', 'E']);
    expect(await titles({ q: '费%' })).toEqual([]);
    expect(await titles({ q: '"会議は十時"' })).toEqual(['明日の会議']);
    expect(await titles({ person: '田中' })).toEqual(['明日の会議']);
    expect(await titles({ person: '会議' })).toEqual([]);
    expect(notUsed('会議')).toEqual([]);
    const all: string[] = [];
    for await (const id of s.ids({ q: '会議' })) all.push(id);
    expect(all).toHaveLength(1);
  });

  it('says so when the words of an item or a file are not all in the search', async () => {
    await put(
      msg(1, { title: 'Long', text: `${'garden '.repeat(70_000)}umbrella` }),
      msg(2, { title: 'Files', attachments: [{ name: 'old.csv', data: Buffer.from('Name;Ort\r\nM\xfcller;K\xf6ln\r\n', 'latin1') }, { name: 'data.json', type: 'application/json', data: Buffer.from('{"fruit":"quince"}') }] }),
      msg(3, { title: 'Many', recipients: Array.from({ length: 900 }, (_x, i) => ({ name: `Person${i} Example`, address: `person${i}@example.com` })) }),
    );
    await run();
    expect(await titles({ unread: true })).toEqual(['Long']);
    expect(await titles({ q: 'Müller' })).toEqual(['Files']);
    expect(await titles({ q: 'quince' })).toEqual(['Files']);
    expect(await titles({ person: 'person899@example.com' })).toEqual(['Many']);
  });

  it('takes in what is new, keeps searching while it changes, and holds each item once', async () => {
    await put(msg(1));
    await run();
    expect((await s.search({ q: 'garden' })).total).toBe(1);
    await put(msg(2), msg(1, { version: '2', text: 'Changed garden' }));
    await run();
    expect((await s.search({ q: 'garden' })).total).toBe(3);
    expect((await readManifest(b.deps)).segments).toHaveLength(1);
    // Everything once more: nothing is there twice.
    await rebuildStep(b.deps, {}, 60_000);
    await run();
    expect((await s.search({ q: 'garden' })).total).toBe(3);
    // Files of the index that nobody needs any more go away after an hour.
    b.pass(2 * 3_600_000);
    await put(msg(3));
    await run();
    const left = [...b.index.all.keys()].filter((k) => k.startsWith('search/'));
    expect(left.filter((k) => k.includes('/list-'))).toHaveLength(2);
    expect(left.filter((k) => !k.includes('/list-'))).toHaveLength(2);
  });

  it('made new, forgets an item whose folder is gone, and its old files go also when nothing new comes in', async () => {
    const one = await keep(b.deps, origin, msg(1, { text: 'Tulips' }));
    await put(msg(2));
    await run();
    expect((await s.search({ q: 'tulips' })).total).toBe(1);
    // The owner deleted the folder of the item in the archive bucket.
    for (const k of [...b.archive.all.keys()]) if (k.includes(one.id)) b.archive.all.delete(k);
    let after: string | undefined;
    do after = (await rebuildStep(b.deps, { after, fresh: 'j1' }, 0)).next; while (after);
    // As long as the new one isn't complete the old one answers, whole, and that is said.
    expect(await s.search({ q: 'garden' })).toMatchObject({ total: 1, waiting: false, notes: [expect.stringContaining('the one before answers')] });
    expect(await indexNeedsCare(b.deps)).toBe(true);
    await run();
    expect(await s.search({ q: 'tulips' })).toMatchObject({ total: 0, notes: [] });
    expect((await s.search({ q: 'garden' })).total).toBe(1);
    // The catalogue still knows it, so the service's next answer doesn't bring it back.
    expect((await keep(b.deps, origin, msg(1, { text: 'Tulips' }))).result).toBe('known');
    const files = () => [...b.index.all.keys()].filter((k) => k.startsWith('search/') && !k.includes('/list-')).length;
    expect(files()).toBe(2);
    expect(await indexNeedsCare(b.deps)).toBe(false);
    b.pass(2 * 3_600_000);
    expect(await indexNeedsCare(b.deps)).toBe(true);
    const { lastAt } = await readManifest(b.deps);
    await run();
    expect(files()).toBe(1);
    expect(await indexNeedsCare(b.deps)).toBe(false);
    expect((await readManifest(b.deps)).lastAt).toBe(lastAt);
    expect((await s.search({ q: 'garden' })).total).toBe(1);
  });

  it('is made new from the archive alone, rows and all', async () => {
    await put(msg(1), msg(1, { version: '2', text: 'Second garden' }), msg(1, { version: undefined, kind: 'deletion', text: undefined }), msg(2));
    const before = [...b.table.rows.values()].filter((r) => /^(ITEM|SRC)#/.test(r.pk)).map((r) => JSON.stringify({ ...r, segment: undefined })).sort();
    b.table.rows.clear();
    b.index.all.clear();
    const fresh = new Bench({ connector: example, fields: {} }, { answer: () => undefined });
    for (const [k, v] of b.archive.all) fresh.archive.all.set(k, v);
    let after: string | undefined;
    do after = (await rebuildStep(fresh.deps, { after, fresh: 'j1' }, 0)).next; while (after);
    await runIndexer(fresh.deps, 600_000);
    const now = [...fresh.table.rows.values()].filter((r) => /^(ITEM|SRC)#/.test(r.pk)).map((r) => JSON.stringify({ ...r, segment: undefined })).sort();
    const same = (l: string[]) => l.map((x) => JSON.stringify(Object.entries(JSON.parse(x) as object).sort())).sort();
    expect(same(now)).toEqual(same(before));
    const again = new Searcher(fresh.deps);
    expect((await again.search({ q: 'garden' })).total).toBe(3);
    again.close();
  });

  it('keeps both of two versions that carry the same number in their item.json', async () => {
    await put(msg(1), msg(1, { version: '2', text: 'Second garden' }));
    // Two versions that arrived at the same moment could once get the same number.
    for (const [k, v] of b.archive.all) {
      if (!k.endsWith('/item.json')) continue;
      const item = JSON.parse(Buffer.from(v.data).toString('utf8')) as { versionNumber: number };
      if (item.versionNumber === 2) b.archive.all.set(k, { ...v, data: Buffer.from(JSON.stringify({ ...item, versionNumber: 1 })) });
    }
    b.table.rows.clear();
    let after: string | undefined;
    do after = (await rebuildStep(b.deps, { after, fresh: 'j1' }, 0)).next; while (after);
    const rows = [...b.table.rows.values()].filter((r) => r.pk.startsWith('SRC#') && r.sk.startsWith('V#'));
    expect(rows.map((r) => r.sk).sort()).toEqual(['V#000001', 'V#000002']);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
    const { versionsOf } = await import('../archive.js');
    expect((await versionsOf(b.deps, String(rows[0].pk).slice(4))).versions).toHaveLength(2);
  });

  it('misses nothing when it is made new while the indexer is just finishing', async () => {
    await put(msg(1), msg(2));
    let making: Promise<unknown> | undefined;
    const inner = b.deps.table;
    const table = new Proxy(inner, {
      get: (x, name) => name !== 'change' ? (typeof x[name as keyof typeof x] === 'function' ? (x[name as keyof typeof x] as Function).bind(x) : x[name as keyof typeof x]) : async (...a: Parameters<typeof x.change>) => {
        const ok = await x.change(...a);
        if (a[1] !== 'MANIFEST' || !a[2].set?.list || making) return ok;
        // The list of files is stored, the waiting list isn't cleared yet. A person presses the button now.
        making = rebuildStep(b.deps, { fresh: 'j1' }, 60_000);
        await Promise.race([making, new Promise((r) => setTimeout(r, 300))]);
        return ok;
      },
    });
    await runIndexer({ ...b.deps, table }, 600_000);
    await making;
    await run();
    expect(making).toBeDefined();
    expect((await s.search({ q: 'garden' })).total).toBe(2);
    // An indexer that is at work all the time: nothing is touched, and the caller comes back.
    const files = (await readManifest(b.deps)).segments;
    await b.table.put({ pk: 'INDEX', sk: 'LEASE', until: new Date(b.deps.now().getTime() + 600_000).toISOString() });
    expect(await rebuildStep(b.deps, { fresh: 'j1' }, 300)).toEqual({ items: 0, busy: true });
    expect((await readManifest(b.deps)).segments).toEqual(files);
  });

  /** Everything of a rebuild but the last step of its walk, for an archive of more than a thousand files. */
  const many = (n: number) => put(...Array.from({ length: n }, (_x, i) => msg(i, { sourceId: `m${i}`, sentAt: day(i / 24) })));

  it('made new, goes on answering from the old index until the new one is whole, with new items in both', async () => {
    await many(700);
    await run();
    const step = async (after?: string) => (await rebuildStep(b.deps, { after, fresh: 'j1' }, 0)).next;
    await b.table.put({ pk: 'JOBS', sk: 'j1', state: 'working', done: 0 });
    const after = await step();
    expect(after).toBeDefined();
    await put(msg(900));
    // Cut in the middle: the indexer is through with what was walked.
    expect(await run()).toMatchObject({ state: 'done' });
    const middle = await s.search({ q: 'garden' });
    expect(middle).toMatchObject({ total: 701, waiting: false, notes: [expect.stringContaining('the one before answers')] });
    expect(middle.atLeast ?? middle.part).toBeUndefined();
    expect((await s.counts()).total).toBe(701);
    for (let next = after; next; ) next = await step(next);
    await run();
    expect(await s.search({ q: 'garden' })).toMatchObject({ total: 701, notes: [] });
    // It is the new one: the first page of the old one goes on at its place in time.
    expect((await readManifest(b.deps)).field).toBe('segment2');
    expect(await s.unreadOf(middle.items[0].id)).toEqual([]);
    // And made new once more, each item is still there once.
    for (let next = await step(); next; ) next = await step(next);
    await put(msg(901));
    await run();
    expect(await s.search({ q: 'garden' })).toMatchObject({ total: 702, notes: [] });
    expect((await readManifest(b.deps)).field).toBe('segment');
    // Files nobody needs go away, also those of the new index that were replaced while it grew.
    b.pass(2 * 3_600_000);
    await run();
    const m = await readManifest(b.deps);
    expect([...b.index.all.keys()].filter((k) => k.startsWith('search/')).sort()).toEqual([m.list!, ...m.segments.map((x) => x.key)].sort());
  }, 60_000);

  it('made new, doesn\'t take the new index into use when the last items come while it looks', async () => {
    await many(700);
    await run();
    let next = (await rebuildStep(b.deps, { fresh: 'j1' }, 0)).next;
    const table = new Proxy(b.deps.table, {
      get: (x, name) => name !== 'query' ? (typeof x[name as keyof typeof x] === 'function' ? (x[name as keyof typeof x] as Function).bind(x) : x[name as keyof typeof x]) : async (...a: Parameters<typeof x.query>) => {
        const r = await x.query(...a);
        // It has the last of what waits, and at this moment the walk finds the rest.
        if (a[0] === 'NEXTQ' && !r.next) while (next) next = (await rebuildStep(b.deps, { after: next, fresh: 'j1' }, 0)).next;
        return r;
      },
    });
    await runIndexer({ ...b.deps, table }, 600_000);
    expect(next).toBeUndefined();
    expect((await s.search({ q: 'garden' })).total).toBe(700);
    await run();
    expect(await s.search({ q: 'garden' })).toMatchObject({ total: 700, notes: [] });
  }, 60_000);

  it('without an old index to answer from, says with every answer that it is a part, how far it is and what to do', async () => {
    await many(700);
    await run();
    b.index.all.delete((await readManifest(b.deps)).segments[0].key);
    await b.table.put({ pk: 'JOBS', sk: 'j1', state: 'working', done: 0 });
    const step = async (after?: string) => (await rebuildStep(b.deps, { after, fresh: 'j1' }, 0)).next;
    let next = await step();
    // Right after the start nothing is in it yet.
    expect(await s.search({ q: 'garden' })).toMatchObject({ items: [], total: 0, part: true, atLeast: true, notes: [expect.stringContaining('only a part of the archive: 0 items so far')] });
    await run();
    const half = await s.search({ q: 'garden' });
    expect(half).toMatchObject({ part: true, atLeast: true, waiting: false, notes: [expect.stringMatching(/only a part of the archive: \d+ items so far/)] });
    expect(half.total).toBeLessThan(700);
    expect(await s.counts()).toMatchObject({ total: half.total, atLeast: true });
    // The job broke off for good.
    await b.table.change('JOBS', 'j1', { set: { state: 'failed' } });
    expect((await s.search({})).notes).toEqual([`Making the search new broke off. The search holds ${half.total} items, which is only a part of the archive. Choose Settings, then Make the search new.`]);
    // Pressed again: what is there stays and answers until the new one is whole.
    for (next = await step(); next; ) next = await step(next);
    await b.table.change('JOBS', 'j1', { set: { state: 'done', done: 700 } });
    expect(await s.search({})).toMatchObject({ total: half.total, part: true, atLeast: true, notes: [`The search is being made new. Until that is done it holds only a part of the archive: ${half.total} items. What isn't found now can be there all the same.`] });
    await run();
    const whole = await s.search({ q: 'garden' });
    expect(whole).toMatchObject({ total: 700, notes: [] });
    expect(whole.part ?? whole.atLeast).toBeUndefined();
  }, 60_000);

  it('made new while it holds only a part, forgets an item that was deleted since', async () => {
    await many(700);
    await run();
    b.index.all.delete((await readManifest(b.deps)).segments[0].key);
    await b.table.put({ pk: 'JOBS', sk: 'j1', state: 'working', done: 0 });
    await rebuildStep(b.deps, { fresh: 'j1' }, 0);
    await run();
    const gone = (await s.search({}, { limit: 1 })).items[0];
    for (const k of [...b.archive.all.keys()]) if (k.includes(gone.id)) b.archive.all.delete(k);
    let after: string | undefined;
    do after = (await rebuildStep(b.deps, { after, fresh: 'j2' }, 0)).next; while (after);
    expect((await s.search({})).part).toBe(true);
    await run();
    expect(await s.search({}, { limit: 200 })).toMatchObject({ total: 699, notes: [] });
    expect((await s.search({})).items.map((i) => i.id)).not.toContain(gone.id);
    b.pass(2 * 3_600_000);
    await run();
    await onlyNamed();
  }, 60_000);

  it('with nothing to answer from, says how many items the archive has as soon as they are counted', async () => {
    await put(msg(1), msg(2));
    await b.table.put({ pk: 'JOBS', sk: 'j1', state: 'done', done: 2 });
    let after: string | undefined;
    do after = (await rebuildStep(b.deps, { after, fresh: 'j1' }, 0)).next; while (after);
    expect((await s.search({})).notes[0]).toContain('0 items so far of 2 items');
  });

  /** The bucket holds the files of the index and nothing else of it. */
  const onlyNamed = async () => {
    const m = await readManifest(b.deps);
    expect([...b.index.all.keys()].filter((k) => k.startsWith('search/')).sort()).toEqual([m.list!, ...m.segments.map((x) => x.key)].sort());
  };
  const withOther = <T extends object>(x: T, change: Partial<T>): T => new Proxy(x, { get: (of, name) => change[name as keyof T] ?? (typeof of[name as keyof T] === 'function' ? (of[name as keyof T] as Function).bind(of) : of[name as keyof T]) });

  it('leaves no file behind that nobody names, wherever a run is cut off, and says what was wrong', async () => {
    await put(msg(1));
    await run();
    await b.index.put('exports/j/a.zip', Buffer.from('a ZIP of a person'), { type: 'application/zip' });
    const archived = [...b.archive.all.keys()];
    const lost = () => { throw new Error('the store has a fault'); };
    /** The files are stored, the row doesn't name them. The second time also the replaced ones are named no more, and still there. */
    const cuts: Array<Partial<typeof b.deps>> = [
      { index: withOther(b.index, { put: async (key, ...rest) => (key.includes('/list-') ? lost() : b.index.put(key, ...rest)) }) },
      { table: withOther(b.table, { change: async (pk, sk, c) => (c.set?.list ? lost() : b.table.change(pk, sk, c)) }) },
    ];
    for (const [n, cut] of cuts.entries()) {
      await put(msg(10 + n));
      const before = b.index.all.size;
      await expect(runIndexer({ ...b.deps, ...cut }, 600_000)).rejects.toThrow('the store has a fault');
      expect(b.index.all.size).toBeGreaterThan(before);
      expect(await indexNeedsCare(b.deps)).toBe(true);
      await run();
      expect((await s.search({ q: 'garden' })).total).toBe(2 + n);
      b.pass(2 * 3_600_000);
      await run();
      await onlyNamed();
    }
    // Cut off while it takes away what is due to go.
    await put(msg(20));
    await run();
    b.pass(2 * 3_600_000);
    await expect(runIndexer({ ...b.deps, index: withOther(b.index, { remove: async () => lost() }) }, 600_000)).rejects.toThrow('the store has a fault');
    expect(await indexNeedsCare(b.deps)).toBe(true);
    await run();
    b.pass(2 * 3_600_000);
    await run();
    await onlyNamed();
    expect(await indexNeedsCare(b.deps)).toBe(false);
    expect((await s.search({ q: 'garden' })).total).toBe(4);
    // Nothing but files of the index was ever taken away.
    expect(b.index.all.has('exports/j/a.zip')).toBe(true);
    expect([...b.archive.all.keys()]).toEqual(expect.arrayContaining(archived));
  });

  it('takes no file from under a run that is still at work after its time', async () => {
    await put(msg(1));
    await run();
    await put(msg(2));
    let other = false;
    // The computer slept while the first one stored its file. Another one has done the same work meanwhile.
    const index = withOther(b.index, {
      put: async (key, ...rest) => {
        const done = await b.index.put(key, ...rest);
        if (!other) {
          other = true;
          await b.table.change('INDEX', 'LEASE', { remove: ['until'] });
          await run();
          expect(b.index.all.has(key)).toBe(true);
        }
        return done;
      },
    });
    await expect(runIndexer({ ...b.deps, index }, 600_000)).rejects.toThrow('another indexer');
    expect((await s.search({ q: 'garden' })).total).toBe(2);
    b.pass(2 * 3_600_000);
    await run();
    expect((await s.search({ q: 'garden' })).total).toBe(2);
    await put(msg(3));
    await run();
    b.pass(2 * 3_600_000);
    await run();
    expect((await s.search({ q: 'garden' })).total).toBe(3);
    await onlyNamed();
  });

  it('gives no item a file of its own because its row names a file of an index before', async () => {
    await put(...Array.from({ length: 6 }, (_x, n) => msg(n)));
    await run();
    const rows = [...b.table.rows.values()].filter((r) => r.pk.startsWith('ITEM#'));
    for (const [n, r] of rows.entries()) await b.table.change(r.pk, 'META', { set: { segment2: `before${n}` } });
    let after: string | undefined;
    do after = (await rebuildStep(b.deps, { after, fresh: 'j1' }, 0)).next; while (after);
    await run();
    const m = await readManifest(b.deps);
    expect(m.field).toBe('segment2');
    expect(m.segments).toHaveLength(1);
    expect(await s.search({ q: 'garden' })).toMatchObject({ total: 6, notes: [] });
  });

  it('holds each item once, also when a run is cut off while a full file is stored', async () => {
    await put(msg(1), msg(2));
    // The list of files is stored, and nothing after it happens.
    let cut = false;
    const table = new Proxy(b.deps.table, {
      get: (x, name) => name !== 'change' && name !== 'remove' && name !== 'put' ? (typeof x[name as keyof typeof x] === 'function' ? (x[name as keyof typeof x] as Function).bind(x) : x[name as keyof typeof x]) : async (...a: unknown[]) => {
        if (cut && a[0] !== 'INDEX') throw new Error('cut off');
        const r = await (x[name as keyof typeof x] as Function).apply(x, a);
        if (a[1] === 'MANIFEST' && (a[2] as { set?: { list?: string } }).set?.list) cut = true;
        return r;
      },
    });
    await expect(runIndexer({ ...b.deps, table }, 600_000)).rejects.toThrow('cut off');
    // The file is full, so the next run begins another one for what is new.
    const m = await readManifest(b.deps);
    const list = 'search/list-full.json.gz';
    await b.index.put(list, gzipSync(JSON.stringify(m.segments.map((x) => ({ ...x, full: true })))), { type: 'application/gzip' });
    await b.table.change('INDEX', 'MANIFEST', { set: { list } });
    await run();
    expect((await s.search({ q: 'garden' })).total).toBe(2);
    expect((await s.counts()).total).toBe(2);
  });

  it('says what helps when a file of the search is damaged or gone, and opens the item all the same', async () => {
    const one = await keep(b.deps, origin, msg(1));
    await run();
    const { list, segments } = await readManifest(b.deps);
    const app = archiveRoutes(b.deps, b.services, s);
    const view = () => app['GET /api/items/:id']({ params: { id: one.id }, query: new URLSearchParams(), input: {} } as unknown as Call) as Promise<{ item: { id: string }; unread?: unknown }>;
    expect((await view()).unread).toEqual([]);
    for (const key of [segments[0].key, list!]) {
      const good = b.index.all.get(key)!;
      for (const data of [Buffer.from('12345'), undefined]) {
        if (data) b.index.all.set(key, { ...good, data });
        else b.index.all.delete(key);
        const fresh = new Searcher(b.deps);
        await expect(fresh.search({ q: 'garden' })).rejects.toMatchObject({ kind: 'setup', message: expect.stringContaining('Choose Settings, then Make the search new.') });
        await expect(fresh.ids({ q: 'garden' }).next()).rejects.toMatchObject({ kind: 'setup' });
        const routes = archiveRoutes(b.deps, b.services, fresh);
        const seen = (await routes['GET /api/items/:id']({ params: { id: one.id }, query: new URLSearchParams(), input: {} } as unknown as Call)) as { item: { id: string }; unread?: unknown };
        expect(seen.item.id).toBe(one.id);
        expect(seen.unread).toBeUndefined();
        fresh.close();
      }
      b.index.all.set(key, good);
    }
    // A fault of the store is no reason to make the search new.
    const fresh = new Searcher({ ...b.deps, index: new Proxy(b.deps.index, { get: (x, name) => (name === 'stream' ? async () => { throw new Error('busy'); } : typeof x[name as keyof typeof x] === 'function' ? (x[name as keyof typeof x] as Function).bind(x) : x[name as keyof typeof x]) }) });
    await expect(fresh.search({ q: 'garden' })).rejects.toThrow('busy');
    fresh.close();
  });

  it('takes a day whole where the clocks go forward at midnight', () => {
    const f = filtersOf((n) => ({ from: ['2026-04-24'], to: ['2026-04-23'] })[n] ?? [], 'Africa/Cairo');
    expect(f).toMatchObject({ from: '2026-04-23T22:00:00.000Z', to: '2026-04-23T22:00:00.000Z' });
    expect(filtersOf((n) => ({ from: ['2026-03-08'] })[n] ?? [], 'America/New_York')).toMatchObject({ from: '2026-03-08T05:00:00.000Z' });
  });

  it('lets only one indexer work, and goes on after one that broke down', async () => {
    await put(msg(1), msg(2));
    const both = await Promise.all([run(), run()]);
    expect(both.map((r) => r.state).sort()).toEqual(['busy', 'done']);
    await put(msg(3));
    const { rows } = await b.table.query<{ pk: string; sk: string; id: string }>('INDEXQ');
    await b.table.put({ pk: 'INDEX', sk: 'TRYING', ids: rows.map((r) => r.id), n: 3 });
    await run();
    expect((await s.search({ unread: true })).items.map((i) => i.title)).toEqual(['Note 3']);
    expect((await s.unreadOf(rows[0].id))[0].reason).toBe('damaged');
  });

  it('marks an item that says that its sender is in doubt, so that a list can show it', async () => {
    await keep(b.deps, origin, msg(1, { title: 'Doubted', extra: { senderDoubt: 'This e-mail may not come from your mail service.' } }));
    await keep(b.deps, origin, msg(2, { title: 'Plain', extra: { senderChecks: 'SPF pass' } }));
    await run();
    expect((await s.search({})).items.map((i) => [i.title, i.doubt, i.readByComputer]).sort()).toEqual([['Doubted', true, false], ['Plain', undefined, false]]);
  });

  it('reads the words in a picture without the internet, and says that a computer read them', async () => {
    const put1 = await keep(b.deps, origin, msg(1, { title: 'Photo', text: 'see picture', attachments: [{ name: 'note.png', data: file('note.png') }, { name: 'dot.png', data: Buffer.from('tiny') }] }));
    await run();
    expect((await s.search({ q: 'bakery' })).total).toBe(0);
    expect((await s.unreadOf(put1.id))[0].reason).toContain('hasn\'t been read yet');
    expect(b.started).toContainEqual({ do: 'read-text' });
    b.started.length = 0;
    expect(await runPictures(b.deps, 600_000)).toEqual({ read: 1, more: false });
    // It reads what strangers sent, so it starts nothing itself. The clock sees that there are words for the index.
    expect(b.started).toEqual([]);
    await dispatch(b.deps, b.services);
    expect(b.started).toContainEqual({ do: 'index' });
    await run();
    const r = await s.search({ q: 'bakery poppy' });
    expect(r.items).toMatchObject([{ title: 'Photo', readByComputer: true, unread: false }]);
    // The item in the archive stays as it was.
    expect((await readItem(b.deps, put1.id))!.item.text).toBe('see picture');
    // Once is enough.
    await rebuildStep(b.deps, {}, 60_000);
    await run();
    expect((await b.table.query('PICQ')).rows).toHaveLength(0);
  }, 120_000);
});

describe('the picture reader', () => {
  it('leaves out what is no picture, too small or too large', async () => {
    const r = new PictureReader();
    const png = file('note.png');
    expect(pixelsOf(png)).toEqual({ width: 640, height: 220 });
    const huge = Buffer.from(png);
    huge.writeUInt32BE(60_000, 16);
    expect(await r.read(huge)).toEqual({ text: '', sure: 0 });
    expect(await r.read(Buffer.from('no picture'))).toEqual({ text: '', sure: 0 });
    expect(await r.read(png.subarray(0, 2000))).toEqual({ text: '', sure: 0 });
    expect((await r.read(png)).text).toContain('12 poppy seed rolls');
    await r.close();
  }, 120_000);
});
