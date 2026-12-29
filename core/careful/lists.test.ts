import { expect, it } from 'vitest';
import { isCursor, Problem, type Captured, type Ctx, type Json } from '../contract.js';
import { lookAgain, newestFirst } from './lists.js';

interface Row {
  id: string;
  at: string;
  text: string;
}
let now = Date.parse('2026-03-02T12:00:00Z');
const ctx = { now: () => new Date(now), timeLeft: () => 600_000 } as unknown as Ctx;
const iso = (ms: number) => new Date(ms).toISOString();
const item = (r: Row): Captured => ({ sourceId: r.id, account: 'a', kind: 'message', text: r.text, original: { name: 'x.json', type: 'application/json', data: r.text } });

/** Two entries a page, and marks that can run out. */
class List {
  mark = 'a';
  asked = 0;
  constructor(public rows: Row[]) {}
  page(all: Row[], next?: string) {
    this.asked += 1;
    if (next && next[0] !== this.mark) throw new Problem('format', 'Bad mark.', { status: 400 });
    const from = next ? Number(next.slice(1)) : 0;
    return { items: all.slice(from, from + 2), next: from + 2 < all.length ? `${this.mark}${from + 2}` : undefined };
  }
}

/** Runs as walkMany does it: new ones first, then older ones. Stops after `most` places. */
async function run(stream: ReturnType<typeof lookAgain>, at: Json, most = 1000) {
  const got: string[] = [];
  let done = false;
  let places = 0;
  for (const older of at === null ? [true] : [false, true]) {
    for await (const x of stream.walk(at, older)) {
      if (!isCursor(x)) got.push(x.sourceId);
      else {
        at = JSON.parse(JSON.stringify(x.cursor)) as Json;
        done = x.done === true;
        if (++places >= most) return { got, at, done };
      }
    }
  }
  return { got, at, done };
}

const rows = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, at: iso(now - i * 5 * 3_600_000), text: 'x' }));

it('reads a newest-first list to its end, then only the new ones, and passes over a mark that ran out', async () => {
  now = Date.parse('2026-03-02T12:00:00Z');
  const list = new List(rows(9));
  const stream = newestFirst<Row>(ctx, 'k', 'List', { page: async (next) => list.page(list.rows, next), time: (r) => r.at, each: async (r) => item(r) });
  let r = await run(stream, null, 2);
  expect(r.got).toEqual(['r0', 'r1', 'r2', 'r3']);
  list.mark = 'b';
  now += 3_600_000;
  list.rows.unshift({ id: 'new', at: iso(now - 1000), text: 'x' });
  r = await run(stream, r.at);
  expect(r.got[0]).toBe('new');
  expect(new Set(r.got)).toEqual(new Set(list.rows.map((x) => x.id)));
  expect(r.done).toBe(true);
  now += 2 * 3_600_000;
  r = await run(stream, r.at);
  expect(r.got, 'the last hour before the run before').toEqual(['new', 'r0']);
  now += 60_000;
  list.asked = 0;
  expect((await run(stream, r.at)).got).toEqual([]);
  expect(list.asked).toBe(1);
});

it('misses nothing of many new ones when a run ends between two pages', async () => {
  now = Date.parse('2026-03-02T12:00:00Z');
  const list = new List(rows(2));
  const stream = newestFirst<Row>(ctx, 'k', 'List', { page: async (next) => list.page(list.rows, next), time: (r) => r.at, each: async (r) => item(r) });
  let r = await run(stream, null);
  const from = now;
  now += 10 * 3_600_000;
  for (let i = 1; i <= 7; i++) list.rows.unshift({ id: `n${i}`, at: iso(from + i * 3_600_000), text: 'x' });
  r = await run(stream, r.at, 1);
  expect(r.got).toEqual(['n7', 'n6']);
  r = await run(stream, r.at);
  expect(r.got).toEqual(expect.arrayContaining(['n5', 'n4', 'n3', 'n2', 'n1']));
});

it('looks at the last days again once a day, also when this takes two runs', async () => {
  now = Date.parse('2026-03-02T12:00:00Z');
  const list = new List(rows(12));
  const stream = lookAgain<Row>(
    ctx,
    'k',
    'List',
    { overlapMinutes: 60, page: async ({ from, to, next }) => list.page(list.rows.filter((x) => x.at >= from && x.at <= to), next), each: async (r) => item(r) },
    { days: 2, everyHours: 24 },
  );
  let r = await run(stream, null);
  expect(new Set(r.got).size).toBe(12);
  now += 3_600_000;
  r = await run(stream, r.at);
  expect(r.got.filter((x) => x !== 'r0')).toEqual([]);
  now += 13 * 3_600_000;
  r = await run(stream, r.at);
  now += 60_000;
  r = await run(stream, r.at);
  expect(r.got).toEqual([]);
  now += 10.5 * 3_600_000;
  r = await run(stream, r.at, 2);
  expect(r.done).toBe(false);
  list.mark = 'b';
  r = await run(stream, r.at);
  expect(r.done).toBe(true);
  now += 60_000;
  expect((await run(stream, r.at)).got).toEqual([]);
});
