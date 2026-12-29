import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import example from '../../connectors/_example/index.js';
import { filtersOf } from '../api/archive.js';
import { sha256 } from '../ids.js';
import { Bench } from '../testkit.js';
import { zonedToUtc } from '../time.js';
import type { SegmentInfo } from './indexer.js';
import { known, mayHold, numbersOf } from './numbers.js';
import { Searcher } from './search.js';
import { Segment, type Doc, type Filters } from './segment.js';

const doc = (name: string, at: string, onDay?: string): Doc => ({ id: sha256(name), connector: 'example', service: 'Example', connection: 'c1', account: 'pat@example.com', kind: 'message', at, atKnown: true, capturedAt: at, title: name, people: 'Kim Muster', body: `Message ${name} about the garden`, source: name, version: 1, byHand: false, files: 0, unread: [], readByComputer: false, ...(onDay ? { onDay } : {}) });
const noon = (day: string, zone: string) => { const [y, m, d] = day.split('-').map(Number); return zonedToUtc(y, m, d, 12, 0, 0, 0, zone).toISOString(); };
const between = (from: string | undefined, to: string | undefined, zone: string) => filtersOf((n) => [n === 'from' ? from : n === 'to' ? to : undefined].filter((x) => x !== undefined), zone);

describe('a search by days, over items with a time and items with only a day', () => {
  let b: Bench<{ answer(): undefined }>;
  let folder: string;
  let made = 0;
  const open: Searcher[] = [];
  beforeEach(() => { b = new Bench({ connector: example, fields: {} }, { answer: () => undefined }); folder = mkdtempSync(path.join(tmpdir(), 'days-')); });
  afterEach(() => { for (const s of open.splice(0)) s.close(); rmSync(folder, { recursive: true, force: true }); });
  /** An index of these files, as the indexer leaves it. */
  async function stock(files: readonly Doc[][]): Promise<{ s: Searcher; segments: SegmentInfo[] }> {
    const segments: SegmentInfo[] = [];
    for (const [i, docs] of files.entries()) {
      const file = path.join(folder, `${++made}.db`);
      const s = new Segment(file);
      s.put(docs);
      const numbers = numbersOf(s);
      s.close();
      const data = readFileSync(file);
      const key = `search/f${i}-${made}.db`;
      const put = await b.index.put(key, data, { type: 'application/vnd.sqlite3' });
      segments.push({ id: `f${i}`, key, docs: docs.length, bytes: data.length, full: true, numbers, stored: put.size, changedAt: '2024-01-01T00:00:00.000Z' });
    }
    const list = `search/list-${++made}.json.gz`;
    await b.index.put(list, gzipSync(JSON.stringify(segments)), { type: 'application/gzip' });
    await b.table.put({ pk: 'INDEX', sk: 'MANIFEST', lastAt: '2024-01-01T00:00:00.000Z', old: [], list });
    const s = new Searcher({ index: b.index, table: b.table });
    open.push(s);
    return { s, segments };
  }

  it('counts nothing of the day before that lies at the edge, in a file that wasn\'t opened', async () => {
    // Noon of March 1 in Honolulu is 22:00 in UTC: after midnight in Kiritimati, where the person looks now.
    const day = doc('only the day before', noon('2026-03-01', 'Pacific/Honolulu'), '2026-03-01');
    const { s, segments } = await stock([[day], [doc('a moment', '2026-03-02T10:00:00.000Z')]]);
    const f = between('2026-03-02', undefined, 'Pacific/Kiritimati');
    expect(day.at >= f.from!).toBe(true);
    expect(known(segments[0].numbers, f)).toMatchObject({ exact: false, count: 0 });
    expect(await s.search(f)).toMatchObject({ total: 1, items: [{ title: 'a moment' }] });
  });

  // Each stretch holds an end of a month, of a year or a change of the clocks.
  it.each(['2026-02-25', '2026-12-28', '2028-02-26', '2026-10-30'])('finds and counts exactly what belongs around %s, however it is spread over files', async (start) => {
    // The same numbers in each run.
    let seed = Date.parse(start) / 1000;
    const rnd = (n: number) => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n; };
    const zones = ['Pacific/Kiritimati', 'Etc/GMT+12', 'Pacific/Auckland', 'America/New_York', 'UTC', 'Asia/Kathmandu', 'Pacific/Honolulu', 'Europe/Berlin'];
    const dayAfter = (day: string, n: number) => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);
    const wrong: string[] = [];
    for (let round = 0; round < 2; round++) {
      const docs = Array.from({ length: 60 }, (_x, i) => {
        const day = dayAfter(start, rnd(9));
        return rnd(2) ? doc(`day ${round} ${i}`, noon(day, zones[rnd(zones.length)]), day) : doc(`time ${round} ${i}`, new Date(Date.parse(day) + rnd(86_400) * 1000).toISOString());
      });
      const belongs = (d: Doc, f: Filters) => (d.onDay ? (!f.fromDay || d.onDay >= f.fromDay) && (!f.toDay || d.onDay <= f.toDay) : (!f.from || d.at >= f.from) && (!f.to || d.at < f.to));
      const n = 2 + rnd(5);
      const files: Doc[][] = Array.from({ length: n }, () => []);
      [...docs].sort((x, y) => (x.at < y.at ? -1 : 1)).forEach((d, i) => files[rnd(4) ? Math.floor((i * n) / docs.length) : rnd(n)].push(d));
      const filled = files.filter((x) => x.length);
      const { s, segments } = await stock(filled);
      for (let q = 0; q < 15; q++) {
        const from = dayAfter(start, rnd(9));
        const to = dayAfter(from, rnd(4));
        const pick = rnd(4);
        const f = between(pick === 1 ? undefined : from, pick === 2 ? undefined : to, zones[rnd(zones.length)]);
        const want = docs.filter((d) => belongs(d, f)).map((d) => d.title).sort();
        const said = (what: string) => wrong.push(`${what}: ${JSON.stringify(f)}`);
        for (const order of ['newest', 'oldest'] as const) {
          const got: string[] = [];
          let r = await s.search(f, { order, limit: 1 + rnd(7) });
          if (r.atLeast ? r.total > want.length : r.total !== want.length) said(`${r.total} counted on the first page, not ${want.length}`);
          got.push(...r.items.map((i) => i.title));
          while (r.next) { r = await s.search(f, { order, after: r.next, limit: 1 + rnd(7) }); got.push(...r.items.map((i) => i.title)); }
          if (r.total !== want.length) said(`${r.total} counted at the end, not ${want.length}`);
          if (JSON.stringify([...got].sort()) !== JSON.stringify(want)) said(`${order}: found ${got.length}, not ${want.length}`);
        }
        for (const [i, info] of segments.entries()) {
          const holds = filled[i].filter((d) => belongs(d, f)).length;
          const k = known(info.numbers, f);
          if (holds && !mayHold(info.numbers, f)) said('a file with something in it is left closed');
          if (k.exact ? k.count !== holds : k.count > holds) said(`the list says ${k.count} for a file that holds ${holds}`);
        }
      }
    }
    expect([wrong.length, ...wrong.slice(0, 5)]).toEqual([0]);
  }, 120_000);

  it('names the first and the last day as they were given, and gives a time where it is known', async () => {
    const { s } = await stock([[doc('b', '2026-03-02T10:00:00.000Z')], [doc('a', noon('2026-01-02', 'America/Winnipeg'), '2026-01-02')]]);
    const c = await s.counts();
    expect(c).toMatchObject({ earliestDay: '2026-01-02', latest: '2026-03-02T10:00:00.000Z' });
    expect(c.latestDay).toBeUndefined();
  });

  it('refuses a day that doesn\'t exist, whichever program made the address', () => {
    for (const day of ['2026-02-30', '2026-02-29', '2026-13-45', '2026-04-31']) {
      expect(() => between(day, undefined, 'UTC'), day).toThrow(`There is no day "${day}".`);
      expect(() => between(undefined, day, 'UTC'), day).toThrow('Choose another one under From or To.');
    }
    expect(between('2028-02-29', '2028-02-29', 'UTC')).toMatchObject({ from: '2028-02-29T00:00:00.000Z', fromDay: '2028-02-29', to: '2028-03-01T00:00:00.000Z', toDay: '2028-02-29' });
    expect(between('2026-03-02T10:00:00Z', undefined, 'UTC')).toMatchObject({ from: '2026-03-02T10:00:00.000Z' });
    expect(() => between('yesterday', undefined, 'UTC')).toThrow('Enter a date.');
  });
});
