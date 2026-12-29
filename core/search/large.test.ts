/** An index with many files: what is opened, what is said when the time is over, and that nothing is ever missed. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keep } from '../archive.js';
import { sha256 } from '../ids.js';
import { Bench } from '../testkit.js';
import example from '../../connectors/_example/index.js';
import { Copies } from './copies.js';
import { indexNeedsCare, readManifest, runIndexer, type SegmentInfo } from './indexer.js';
import { known, mayHold, nextIn, numbersOf } from './numbers.js';
import { Searcher, type SearchAnswer } from './search.js';
import { Segment, type Doc, type Filters } from './segment.js';
import { ownFolder } from './temporary.js';

const HOUR = 3_600_000;
const time = (hours: number) => new Date(Date.UTC(2024, 0, 1) + hours * HOUR).toISOString();
const doc = (name: string, at: string, o: Partial<Doc> = {}): Doc => ({ id: sha256(name), connector: 'example', service: 'Example', connection: 'c1', account: 'pat@example.com', kind: 'message', at, atKnown: true, capturedAt: at, title: name, people: 'Kim Muster', body: `Message ${name} about the garden`, source: name, version: 1, byHand: false, files: 0, unread: [], readByComputer: false, ...o });

let b: Bench<{ answer(): undefined }>;
let folder: string;
/** The names of the index files that were fetched. */
let fetched: string[];
const open: Searcher[] = [];
const searcher = (limits?: { time: number; last: number; deepest?: number }): Searcher => {
  const stream: typeof b.index.stream = (key, ...rest) => (fetched.push(key.replace(/^search\/([a-z0-9]+)-.*/, '$1')), b.index.stream(key, ...rest));
  const index = new Proxy(b.index, { get: (x, name) => (name === 'stream' ? stream : typeof x[name as keyof typeof x] === 'function' ? (x[name as keyof typeof x] as Function).bind(x) : x[name as keyof typeof x]) });
  const s = new Searcher({ index, table: b.table }, limits);
  open.push(s);
  return s;
};
beforeEach(() => {
  b = new Bench({ connector: example, fields: {} }, { answer: () => undefined });
  folder = mkdtempSync(path.join(tmpdir(), 'archive-large-'));
  fetched = [];
});
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  rmSync(folder, { recursive: true, force: true });
});

/** Makes an index of these files, f0, f1 and so on. `old`: as an earlier version of the program left it. */
let made = 0;
async function stock(files: readonly Doc[][], o: { old?: boolean; packed?: boolean; at?: string } = {}): Promise<SegmentInfo[]> {
  const segments: SegmentInfo[] = [];
  for (const [i, docs] of files.entries()) {
    const file = path.join(folder, `${++made}.db`);
    const s = new Segment(file);
    s.put(docs);
    const numbers = numbersOf(s);
    s.close();
    const data = readFileSync(file);
    const key = `search/f${i}-${made}.db${o.packed ? '.gz' : ''}`;
    const put = await b.index.put(key, o.packed ? gzipSync(data) : data, { type: 'application/vnd.sqlite3' });
    segments.push({ id: `f${i}`, key, docs: docs.length, bytes: data.length, full: true, ...(o.old ? {} : { numbers, stored: put.size, changedAt: o.at ?? time(0) }) });
    for (const d of docs) if (!(await b.table.change(`ITEM#${d.id}`, 'META', { set: { segment: `f${i}` } }))) throw new Error('no row');
  }
  await list(segments, o);
  return segments;
}
async function list(segments: readonly SegmentInfo[], o: { old?: boolean; at?: string } = {}): Promise<void> {
  const row = { pk: 'INDEX', sk: 'MANIFEST', lastAt: o.at ?? time(0), old: [] };
  if (o.old) return b.table.put({ ...row, segments });
  const key = `search/list-${++made}.json.gz`;
  await b.index.put(key, gzipSync(JSON.stringify(segments)), { type: 'application/gzip' });
  await b.table.put({ ...row, list: key });
}

/** Asks on and on until there is no more. */
async function toTheEnd(s: Searcher, f: Filters, o: { order?: 'newest' | 'oldest' | 'best'; limit?: number }, between?: (n: number) => Promise<void>): Promise<{ titles: string[]; answers: SearchAnswer[] }> {
  const answers: SearchAnswer[] = [];
  const titles: string[] = [];
  for (let after: string | undefined, n = 0; ; n++) {
    const a = await s.search(f, { ...o, after });
    answers.push(a);
    titles.push(...a.items.map((i) => i.title.replace(/[\u0001\u0002]/g, '')));
    if (!a.next) return { titles, answers };
    if (n > 2000) throw new Error('it never ends');
    after = a.next;
    await between?.(n);
  }
}

describe('what is known of a file without opening it', () => {
  it('has the stretches of time, cut at the widest gaps', async () => {
    const [f] = await stock([[doc('old', '1970-01-01T00:00:00.000Z'), doc('a', time(0)), doc('b', time(0.5)), doc('c', time(300)), doc('late', '2038-01-19T00:00:00.000Z')]]);
    const n = f.numbers!;
    expect(n.times).toEqual([['1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z', 1], [time(0), time(0.5), 2], [time(300), time(300), 1], ['2038-01-19T00:00:00.000Z', '2038-01-19T00:00:00.000Z', 1]]);
    expect(mayHold(n, { from: time(1), to: time(299) })).toBe(false);
    expect(mayHold(n, { from: time(1), to: time(301) })).toBe(true);
    expect(mayHold(n, { accounts: ['other'] })).toBe(false);
    expect(mayHold(n, { unread: true })).toBe(false);
    expect(known(n, { from: time(0), to: time(200) })).toEqual({ count: 2, exact: true });
    expect(known(n, { from: time(0.2), to: time(301) })).toEqual({ count: 1, exact: false });
    expect(known(n, { connectors: ['example'] })).toEqual({ count: 5, exact: true });
    expect(known(n, { q: 'garden' })).toEqual({ count: 0, exact: false });
    expect(nextIn(n, {}, 'newest', time(200))).toBe(time(0.5));
    expect(nextIn(n, {}, 'oldest', time(200))).toBe(time(300));
    expect(nextIn(n, { to: time(0.2) }, 'newest')).toBe(time(0.2));
    expect(nextIn(n, {}, 'newest', '1969-01-01T00:00:00.000Z')).toBeUndefined();
    expect(numbersOf(new Segment(':memory:')).times).toEqual([]);
  });

  it('leaves room for items with only a day, which count by their day in every time zone', async () => {
    // Noon of March 2 at the two ends of the world, and a search for that day at the other end.
    for (const [at, from, to] of [
      ['2026-03-01T22:00:00.000Z', '2026-03-02T12:00:00.000Z', '2026-03-03T12:00:00.000Z'],
      ['2026-03-03T00:00:00.000Z', '2026-03-01T10:00:00.000Z', '2026-03-02T10:00:00.000Z'],
    ]) {
      const [f] = await stock([[doc('d', at)]]);
      const days = { from, to, fromDay: '2026-03-02', toDay: '2026-03-02' };
      expect(mayHold(f.numbers, { from, to })).toBe(false);
      expect(mayHold(f.numbers, days)).toBe(true);
      expect(nextIn(f.numbers, days, 'newest')).toBe(at);
      expect(nextIn(f.numbers, days, 'oldest')).toBe(at);
      expect(known(f.numbers, days)).toEqual({ count: 0, exact: false });
      // Far enough from the edges nothing has to be opened.
      expect(known(f.numbers, { ...days, from: '2026-02-01T00:00:00.000Z', fromDay: '2026-02-01', to: '2026-04-01T00:00:00.000Z', toDay: '2026-03-31' })).toEqual({ count: 1, exact: true });
      expect(mayHold(f.numbers, { from: '2026-03-05T00:00:00.000Z', fromDay: '2026-03-05' })).toBe(false);
    }
  });
});

describe('an index of many files', () => {
  /** 30 files, one after the other in time, 20 items each, an hour apart. */
  const inARow = (o: (n: number) => Partial<Doc> = () => ({})) => Array.from({ length: 30 }, (_x, i) => Array.from({ length: 20 }, (_y, k) => doc(`n${i * 20 + k}`, time(i * 20 + k), o(i * 20 + k))));

  it('opens one file for one item, and none for the counts', async () => {
    await stock(inARow((n) => ({ account: n < 40 ? 'kim@example.com' : 'pat@example.com', unread: n === 101 ? [{ name: 'a.xyz', reason: 'damaged' }] : [] })), { packed: true });
    const s = searcher();
    expect(await s.unreadOf(sha256('n101'))).toEqual([{ name: 'a.xyz', reason: 'damaged' }]);
    expect(fetched).toEqual(['f5']);
    expect(await s.unreadOf(sha256('unknown'))).toEqual([]);
    expect(await s.counts()).toEqual({ total: 600, earliest: time(0), latest: time(599), withUnread: 1, services: [{ connector: 'example', service: 'Example', count: 600, accounts: [{ account: 'pat@example.com', count: 560 }, { account: 'kim@example.com', count: 40 }] }] });
    expect(fetched).toEqual(['f5']);
  });

  it('opens only the files a page needs, the newest first', async () => {
    await stock(inARow((n) => ({ account: n < 40 ? 'kim@example.com' : 'pat@example.com', body: n === 3 ? 'the umbrella' : 'garden' })));
    const s = searcher();
    const first = await s.search({}, { limit: 10 });
    expect(first.items.map((i) => i.title)).toEqual(['n599', 'n598', 'n597', 'n596', 'n595', 'n594', 'n593', 'n592', 'n591', 'n590']);
    expect(first).toMatchObject({ total: 600, notes: [] });
    expect(first.atLeast ?? first.stopped).toBeUndefined();
    expect(fetched).toEqual(['f29']);
    // Words: the page is full after the first file, so nobody knows how many there are in all.
    expect(await s.search({ q: 'garden' }, { limit: 10 })).toMatchObject({ total: 20, atLeast: true, next: expect.any(String) });
    expect(fetched).toEqual(['f29']);
    expect((await s.search({}, { order: 'oldest', limit: 10 })).items[0].title).toBe('n0');
    expect(fetched).toEqual(['f29', 'f0']);
    fetched = [];
    expect(await s.search({ from: time(200), to: time(210) })).toMatchObject({ total: 10 });
    expect(fetched).toEqual(['f10']);
    fetched = [];
    expect(await s.search({ accounts: ['kim@example.com'], q: 'umbrella' })).toMatchObject({ total: 1, items: [{ id: sha256('n3') }] });
    expect(fetched).toEqual(['f1']); // f0 is there already
    expect(await s.search({ accounts: ['nobody'] })).toMatchObject({ total: 0, items: [] });
    // A word that is rare: everything is looked through, and only then it says that this is all.
    const all = await searcher().search({ q: 'umbrella' });
    expect(all).toMatchObject({ total: 1, items: [{ id: sha256('n3') }] });
    expect(all.next ?? all.stopped ?? all.atLeast).toBeUndefined();
  });

  it('says how far it came when the time is over, and goes on there', async () => {
    await stock(inARow((n) => ({ body: n === 3 ? 'the umbrella' : 'garden' })));
    const s = searcher({ time: 0, last: 10_000 });
    const first = await s.search({ q: 'umbrella' }, { timeZone: 'America/New_York' });
    // The next file ends at hour 579: January 25, 2024 at 3:00 in UTC, and still the 24th in New York.
    expect(first).toMatchObject({ items: [], total: 0, atLeast: true, next: expect.any(String), stopped: { reached: time(579), read: 1, of: 30 } });
    expect(first.notes).toEqual(['The search isn\'t through yet: it has looked at everything back to January 24, 2024. Go on to look further back.']);
    const { answers, titles } = await toTheEnd(s, { q: 'umbrella' }, {});
    expect(answers).toHaveLength(30);
    expect(titles).toEqual(['n3']);
    for (const a of answers.slice(0, -1)) expect(a.stopped).toBeDefined();
    expect(answers.at(-1)).toMatchObject({ total: 1, notes: [] });
    expect(answers.at(-1)!.atLeast).toBeUndefined();
    await expect(s.search({ q: 'garden' }, { after: first.next })).rejects.toMatchObject({ kind: 'gone' }); // the place of another search
  });

  it('gives every item once and in order, whatever lies where and however short the time is', async () => {
    let seed = 11;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (const old of [false, true]) {
      for (let round = 0; round < 4; round++) {
        // Files that overlap, items of the same moment, single items far away.
        const files = Array.from({ length: 9 }, (_x, i) => Array.from({ length: 1 + random(25) }, (_y, k) => doc(`${old}-${round}-${i}-${k}`, time(random(12) === 0 ? random(90_000) : i * 30 + random(80)), { account: `a${random(3)}`, connection: `c${i % 2}`, body: random(4) ? 'garden' : 'garden umbrella' })));
        await stock(files, { old });
        const all = files.flat();
        for (const f of [{}, { q: 'umbrella' }, { accounts: ['a1'] }, { q: 'garden', from: time(50), to: time(200) }, { connections: ['c1'], q: 'umbrella' }] as Filters[]) {
          const want = all
            .filter((d) => (!f.q || d.body.includes(f.q)) && (!f.accounts || f.accounts.includes(d.account)) && (!f.connections || f.connections.includes(d.connection)) && (!f.from || d.at >= f.from) && (!f.to || d.at < f.to))
            .sort((a, c) => (a.at === c.at ? (a.id < c.id ? -1 : 1) : a.at < c.at ? -1 : 1))
            .map((d) => d.title);
          for (const order of ['newest', 'oldest', 'best'] as const) {
            const limit = 1 + random(20);
            const { titles, answers } = await toTheEnd(searcher({ time: round % 2 ? 0 : 5000, last: 10_000 }), f, { order, limit });
            if (order === 'best' && f.q) expect([...titles].sort()).toEqual([...want].sort());
            else expect(titles).toEqual(order === 'oldest' ? want : [...want].reverse());
            expect(answers.at(-1)!.total).toBe(want.length);
            expect(answers.at(-1)!.atLeast).toBeUndefined();
            for (const a of answers) expect(a.total).toBeLessThanOrEqual(want.length);
          }
          const ids: string[] = [];
          for await (const id of searcher().ids(f)) ids.push(id);
          expect(ids).toEqual(want.map(sha256));
        }
      }
    }
  }, 120_000);

  it('looks again at a file that changed on the way', async () => {
    const files = inARow((n) => ({ body: n % 20 === 0 ? 'umbrella' : 'garden' })).slice(0, 5);
    const before = await stock(files);
    const s = searcher({ time: 0, last: 10_000 });
    const { titles } = await toTheEnd(s, { q: 'umbrella' }, { limit: 1 }, async (n) => {
      if (n !== 1) return;
      // Older items come into the last file, which was looked at already.
      const changed = await stock([...files.slice(0, 4), [...files[4], doc('new', time(5), { body: 'umbrella' })]], { at: time(9000) });
      await list([...before.slice(0, 4), changed[4]], { at: time(9000) });
    });
    expect(titles).toEqual(['n80', 'n60', 'n40', 'n20', 'new', 'n0']);
  });

  it('says no exact number, and by best match that rows can be missing, when new items came in on the way', async () => {
    const files = Array.from({ length: 3 }, (_x, i) => Array.from({ length: 10 }, (_y, k) => doc(`n${i * 10 + k}`, time(i * 10 + k))));
    for (const order of ['newest', 'best'] as const) {
      const before = await stock(files);
      const s = searcher();
      const first = await s.search({ q: 'garden' }, { order, limit: 5 });
      const second = await s.search({ q: 'garden' }, { order, limit: 5, after: first.next });
      expect(second.notes).toEqual([]);
      const changed = await stock([...files.slice(0, 2), [...files[2], doc('new', time(29.5), { body: 'garden garden garden' })]], { at: time(9000) });
      await list([...before.slice(0, 2), changed[2]], { at: time(9000) });
      const third = await s.search({ q: 'garden' }, { order, limit: 5, after: second.next });
      expect(third.atLeast).toBe(true);
      expect(third.notes).toEqual(order === 'best' ? [expect.stringContaining('New items came in since the first page')] : []);
    }
  });

  it('goes on at its place in time when the index was made new between two pages', async () => {
    const files = inARow().slice(0, 4);
    await stock(files);
    const s = searcher();
    const { titles } = await toTheEnd(s, { q: 'garden' }, { limit: 7 }, async (n) => {
      if (n !== 3) return;
      // The same items in other files. The numbers of the files read so far, the last two, stand for unread ones now.
      const all = await stock([...files].reverse());
      await list(all.map((x, i) => ({ ...x, id: `other${i}` })));
    });
    expect(titles).toEqual(files.flat().map((d) => d.title).reverse());
  });

  it('by best match says so when the index was made new between two pages, and begins no second time', async () => {
    const files = inARow().slice(0, 2);
    await stock(files);
    const s = searcher();
    const first = await s.search({ q: 'garden' }, { order: 'best', limit: 7 });
    const all = await stock(files);
    await list(all.map((x, i) => ({ ...x, id: `other${i}` })));
    await expect(s.search({ q: 'garden' }, { order: 'best', limit: 7, after: first.next })).rejects.toMatchObject({ kind: 'gone', message: 'The search was made new since the first page. Search again.' });
  });

  it('by best match says with every later page what holds since an earlier one', async () => {
    const files = [3, 10, 10].map((n, i) => Array.from({ length: n }, (_y, k) => doc(`n${i}-${k}`, time(i * 10 + k))));
    // One file for each request. The last page comes from the oldest file, which has all its rows on it.
    const onePerRequest = { time: 0, last: 10_000 };
    await stock(files);
    const cut = await toTheEnd(searcher({ ...onePerRequest, deepest: 5 }), { q: 'garden' }, { order: 'best', limit: 5 });
    expect(cut.titles).toHaveLength(13);
    expect(cut.answers.map((a) => a.notes.filter((n) => n.includes('no more than 5')).length)).toEqual([1, 1, 1]);
    const before = await stock(files);
    const moved = await toTheEnd(searcher(onePerRequest), { q: 'garden' }, { order: 'best', limit: 5 }, async (n) => {
      if (n) return;
      const changed = await stock([...files.slice(0, 2), [...files[2], doc('new', time(29.5))]], { at: time(9000) });
      await list([...before.slice(0, 2), changed[2]], { at: time(9000) });
    });
    expect(moved.answers.length).toBeGreaterThan(4);
    expect(moved.answers.map((a) => a.notes.some((n) => n.startsWith('New items came in since the first page')))).toEqual(moved.answers.map((_a, i) => i > 0));
  });

  it('by best match shows many pages, says where it ends, and gives no page without one of its files', async () => {
    // The first file is the best one throughout, so a page without it would leave its rows out.
    await stock([Array.from({ length: 450 }, (_x, i) => doc(`a${i}`, time(i), { body: `garden ${'garden '.repeat(i % 5)}` })), [doc('b', time(1), { body: 'garden' })]]);
    const { titles, answers } = await toTheEnd(searcher(), { q: 'garden' }, { order: 'best', limit: 200 });
    expect(new Set(titles).size).toBe(451);
    expect(titles).toHaveLength(451);
    expect(answers.flatMap((a) => a.notes)).toEqual([]);
    const short = await toTheEnd(searcher({ time: 5000, last: 10_000, deepest: 300 }), { q: 'garden' }, { order: 'best', limit: 200 });
    expect(short.titles).toEqual(titles.slice(0, 300));
    expect(short.answers.at(-1)!.notes).toEqual([expect.stringContaining('no more than 300')]);
    // One file doesn't come for the second page.
    const s = searcher({ time: 5000, last: 10_000 });
    const first = await s.search({ q: 'garden' }, { order: 'best', limit: 50 });
    const [, small] = (await readManifest(b.deps)).segments;
    const whole = b.index.stream.bind(b.index);
    b.index.stream = async (key, ...rest) => (key === small.key ? (async function* () { await new Promise((r) => setTimeout(r, 20_000).unref()); yield* await whole(key, ...rest); })() : whole(key, ...rest));
    await expect(searcher({ time: 100, last: 1500 }).search({ q: 'garden' }, { order: 'best', limit: 50, after: first.next })).rejects.toMatchObject({ kind: 'network' });
  }, 60_000);

  it('gets on with more open files than an address can name, one file for each request', async () => {
    const files = Array.from({ length: 60 }, (_x, i) => Array.from({ length: 3 }, (_y, k) => doc(`f${i}-${k}`, time(k * 100 + i / 100))));
    await stock(files);
    const want = files.flat().sort((a, c) => (a.at < c.at ? 1 : -1)).map((d) => d.title);
    const { titles, answers } = await toTheEnd(searcher({ time: 0, last: 10_000 }), { q: 'garden' }, { limit: 50 });
    expect(titles).toEqual(want);
    expect(answers.length).toBeLessThan(700);
    expect(Math.max(...answers.map((a) => a.next?.length ?? 0))).toBeLessThan(6000);
  }, 60_000);

  it('never names a day it is not through with', async () => {
    // f1 is open and has the next rows; f0 was looked at before and can't be fetched again.
    const files = [Array.from({ length: 10 }, (_x, i) => doc(`a${i}`, time(1000 - i * 24))), Array.from({ length: 10 }, (_x, i) => doc(`b${i}`, time(990 - i * 24))), [doc('c', time(0))]];
    await stock(files);
    const shown = new Set<string>();
    for (let after: string | undefined, n = 0; !n || after; n++) {
      const a: SearchAnswer = await searcher({ time: 0, last: 10_000 }).search({ q: 'garden' }, { limit: 4, after });
      if (a.stopped?.reached && a.items.length) expect(a.items.at(-1)!.sentAt >= a.stopped.reached).toBe(true);
      const left = files.flat().filter((d) => a.stopped?.reached && d.at > a.stopped.reached);
      for (const i of a.items) shown.add(i.title.replace(/[\u0001\u0002]/g, ''));
      expect(left.filter((d) => !shown.has(d.title)).map((d) => d.title)).toEqual([]);
      after = a.next;
    }
    expect(shown.size).toBe(21);
  });

  it('begins with no further file when the time is over, however many are there already', async () => {
    await stock(inARow().slice(0, 4));
    const limits = { time: 5000, last: 10_000 };
    const s = searcher(limits);
    expect((await s.search({ q: 'nowhere' })).stopped).toBeUndefined();
    limits.last = -1;
    expect(await s.search({ q: 'nowhere' })).toMatchObject({ atLeast: true, stopped: { read: 1, of: 4 } });
  });

  it('answers when the store hardly does', async () => {
    await stock(inARow().slice(0, 3));
    const limits = { time: 50, last: 200 };
    const s = searcher(limits);
    const whole = b.index.stream.bind(b.index);
    let stuck = true;
    b.index.stream = async (key, ...rest) => (stuck ? (async function* () { await new Promise((r) => setTimeout(r, 20_000).unref()); yield* await whole(key, ...rest); })() : whole(key, ...rest));
    const began = Date.now();
    await expect(s.search({ q: 'garden' })).rejects.toMatchObject({ kind: 'network', message: expect.stringContaining('Try again') });
    expect(Date.now() - began).toBeLessThan(15_000);
    stuck = false;
    limits.last = 10_000;
    expect((await s.search({ q: 'garden' })).total).toBeGreaterThan(0);
  });

  it('keeps the address of the next page short with a thousand files', async () => {
    const [f] = await stock([[doc('one', time(0), { body: 'garden' }), doc('two', time(5000), { body: 'garden' })]]);
    await list(Array.from({ length: 1000 }, (_x, i) => ({ ...f, id: `f${i}` })));
    const s = searcher({ time: 1500, last: 10_000 });
    const first = await s.search({ q: 'garden' }, { limit: 1 });
    expect(first.next!.length).toBeLessThan(5000);
    expect((await s.search({ q: 'garden' }, { limit: 1, after: first.next })).next?.length ?? 0).toBeLessThan(5000);
  }, 30_000);

  it('refuses a ZIP that one piece of work can\'t do, before it begins', async () => {
    const [f] = await stock([[doc('one', time(0))]]);
    const s = searcher();
    await s.fits({});
    const years = Array.from({ length: 40 }, (_x, i): SegmentInfo => ({ ...f, id: `f${i}`, stored: 1024 ** 3, numbers: { ...f.numbers!, times: [[time(i * 9000), time(i * 9000), 1]] } }));
    await list(years);
    await expect(s.fits({ q: 'garden' })).rejects.toMatchObject({ kind: 'setup', message: expect.stringContaining('shorter time') });
    await s.fits({ q: 'garden', to: time(200_000) });
    await list([{ ...f, numbers: { ...f.numbers!, groups: [{ ...f.numbers!.groups[0], count: 1_000_001 }] } }]);
    await expect(s.fits({})).rejects.toMatchObject({ kind: 'setup', message: expect.stringContaining('1,000,000') });
    expect(await s.ids({ q: '***' }).next()).toEqual({ done: true, value: undefined });
  });
});

describe('the copies on the disk', () => {
  it('make room for one another', async () => {
    const files = await stock([[doc('a', time(0))], [doc('b', time(1))], [doc('c', time(2))]]);
    const copies = new Copies(b.index, files[0].bytes * 2);
    const at: string[] = [];
    const use = (n: number) => copies.use(files[n], Infinity, (s) => { at.push(s.file); return s.all<{ title: string }>('SELECT title FROM docs')[0].title; });
    expect([await use(0), await use(1), await use(0), await use(2)]).toEqual(['a', 'b', 'a', 'c']);
    expect(() => readFileSync(at[1])).toThrow(); // b was not used for the longest time
    expect(readFileSync(at[0]).length).toBe(files[0].bytes);
    expect(await use(1)).toBe('b');
    await expect(copies.use({ ...files[0], key: 'other', bytes: Number.MAX_SAFE_INTEGER }, Infinity, () => 0)).rejects.toMatchObject({ kind: 'setup', message: expect.stringContaining('disk') });
    copies.close();
  });
});

describe('what a stopped program left on the disk', () => {
  const gone = (kind: string) => { const f = path.join(tmpdir(), `${kind}999999999-abc`); mkdirSync(f, { recursive: true }); return f; };
  it('is cleared away when the next one begins, and not what one at work needs', async () => {
    const mine = path.join(tmpdir(), `archive-search-${process.ppid}-abc`);
    mkdirSync(mine, { recursive: true });
    const [search, index] = [gone('archive-search-'), gone('archive-index-')];
    try {
      searcher();
      expect([existsSync(search), existsSync(index), existsSync(mine)]).toEqual([false, true, true]);
      await runIndexer(b.deps, 600_000);
      expect(existsSync(index)).toBe(false);
      // In AWS nobody else uses the disk, and the number of the process says nothing.
      vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', 'made-up');
      const kept = path.join(tmpdir(), 'archive-try-');
      ownFolder('archive-try-' as 'archive-search-');
      mkdirSync(`${kept}${process.ppid}-abc`, { recursive: true });
      ownFolder('archive-try-' as 'archive-search-');
      expect(existsSync(`${kept}${process.ppid}-abc`)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      for (const f of [mine, search, index]) rmSync(f, { recursive: true, force: true });
    }
  });
});

describe('an index of an earlier version', () => {
  it('gets the whole words of its files as soon as something new comes into them', async () => {
    const f = path.join(folder, 'old.db');
    const s = new Segment(f);
    s.put([doc('a', time(0), { body: 'terminated' })]);
    s.close();
    const db = new DatabaseSync(f);
    db.exec("DROP TRIGGER docs_ai; DROP TRIGGER docs_ad; DROP TABLE whole; CREATE TRIGGER docs_ai AFTER INSERT ON docs BEGIN INSERT INTO fts(rowid, title, people, body) VALUES (new.n, new.title, new.people, new.body); END;");
    db.close();
    const old = new Segment(f, true);
    expect(() => old.total({ q: 'terminat*' })).toThrow(); // never a smaller answer
    old.close();
    const now = new Segment(f);
    now.put([doc('b', time(1), { body: 'terminating' })]);
    expect(now.total({ q: 'terminat*' })).toBe(2);
    now.close();
  });

  it('is completed by the indexer by itself', async () => {
    await stock([[doc('a', time(0))], [doc('b', time(1))]], { old: true });
    const s = searcher();
    expect(await s.counts()).toMatchObject({ total: 2, earliest: time(0) });
    expect((await s.search({ q: 'garden' })).items.map((i) => i.title)).toEqual(['b', 'a']);
    await keep(b.deps, { connector: 'example', service: 'Example', connection: { id: 'c1', name: 'x' }, way: 'connection' }, { sourceId: 'm1', version: '1', kind: 'message', account: 'pat@example.com', sentAt: time(2), title: 'c', text: 'garden', original: { name: 'm.json', type: 'application/json', data: '{}' } });
    expect(await runIndexer(b.deps, 600_000)).toEqual({ state: 'done', indexed: 1 });
    const m = await readManifest(b.deps);
    expect(m.segments.map((x) => [x.docs, !!x.numbers, x.key.endsWith('.gz')])).toEqual([[1, true, true], [1, true, true], [1, true, false]]);
    expect((b.table.rows.get('INDEX\u0000MANIFEST') as { segments?: unknown }).segments).toBeUndefined();
    fetched = [];
    expect(await searcher().counts()).toMatchObject({ total: 3 });
    expect(fetched).toEqual([]);
    expect((await s.search({ q: 'garden' })).items.map((i) => i.title)).toEqual(['c', 'b', 'a']);
  });

  it('a long list of files that nobody needs any more gets shorter sooner', async () => {
    const old = (n: number) => b.table.put({ pk: 'INDEX', sk: 'MANIFEST', segments: [], old: Array.from({ length: n }, (_x, i) => ({ key: `search/${i}.db`, at: new Date(b.deps.now().getTime() - 1_800_000).toISOString() })) });
    await old(1000);
    expect(await indexNeedsCare(b.deps)).toBe(false);
    await old(1200);
    expect(await indexNeedsCare(b.deps)).toBe(true);
    await runIndexer(b.deps, 600_000);
    expect((await readManifest(b.deps)).old).toHaveLength(1000);
  });

  it('leaves the rest for later when the time is short', async () => {
    await stock([[doc('a', time(0))], [doc('b', time(1))]], { old: true });
    expect(await runIndexer(b.deps, 59_000)).toEqual({ state: 'more', indexed: 0 });
    expect((await readManifest(b.deps)).segments.some((x) => x.numbers)).toBe(false);
    // The clock starts it again, also when nothing new comes in, until every file has its numbers.
    expect(await indexNeedsCare(b.deps)).toBe(true);
    const [first, second] = (await readManifest(b.deps)).segments;
    await list([first, { ...second, numbers: numbersOf(new Segment(':memory:')) }]);
    await b.table.change('INDEX', 'MANIFEST', { set: { unfinished: true } });
    expect(await indexNeedsCare(b.deps)).toBe(true);
    await runIndexer(b.deps, 600_000);
    expect((await readManifest(b.deps)).segments.every((x) => x.numbers)).toBe(true);
    expect((b.table.rows.get('INDEX\u0000MANIFEST') as { unfinished?: boolean }).unfinished).toBeUndefined();
  });
});
