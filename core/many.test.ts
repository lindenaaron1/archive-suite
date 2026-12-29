import { expect, it } from 'vitest';
import { isCursor, Problem, type Captured, type Ctx, type Json } from './contract.js';
import { timeStream, walkMany, type Stream } from './many.js';
import { WALK_BYTES } from './place.js';

const item = (id: string): Captured => ({ sourceId: id, account: 'a', kind: 'message', original: { name: 'm', type: 'text/plain', data: id } });
/** A context by hand: the clock, and what is told about single parts. */
const clock = (at: string, told: string[] = []) => ({ now: () => new Date(at), problemWith: (part: string, p: Error) => void told.push(`${part}: ${p.message}`) }) as unknown as Ctx;

/** Runs up to `cursors` saved places, as a run that is cut short does. */
async function run(ctx: Ctx, cursor: Json, streams: Stream[], cursors = 1000): Promise<{ ids: string[]; cursor: Json; done: boolean; error?: Problem }> {
  const r = { ids: [] as string[], cursor, done: false, error: undefined as Problem | undefined };
  try {
    for await (const x of walkMany(ctx, cursor, streams)) {
      if (!isCursor(x)) r.ids.push(x.sourceId);
      else {
        r.cursor = x.cursor;
        r.done = x.done === true;
        if (--cursors <= 0) break;
      }
    }
  } catch (err) {
    r.error = err as Problem;
  }
  return r;
}

const days = (key: string, ctx: Ctx, asked: string[] = []): Stream =>
  timeStream(ctx, key, key, {
    earliest: '2026-01-01T00:00:00Z',
    page: async ({ from, to }) => {
      asked.push(key);
      return { items: ['2026-02-20', '2026-01-10', '2026-03-02'].filter((d) => `${d}T00:00:00Z` >= from && `${d}T00:00:00Z` < to) };
    },
    each: (d) => item(`${key} ${d}`),
  });

it('copies several streams in turns and goes on with the next one after a short run', async () => {
  const ctx = clock('2026-03-01T00:00:00Z');
  const a = await run(ctx, null, [days('a', ctx), days('b', ctx)], 1);
  expect(a.ids).toEqual(['a 2026-02-20']);
  const all = await run(ctx, a.cursor, [days('a', ctx), days('b', ctx)]);
  expect([all.done, all.ids]).toEqual([true, ['a 2026-01-10', 'b 2026-02-20', 'b 2026-01-10']]);

  // Two days later: a run that ends after the first stream is followed by one that starts with the second.
  const later = clock('2026-03-03T00:00:00Z');
  const one = await run(later, all.cursor, [days('a', later), days('b', later)], 1);
  expect(one.ids).toEqual(['a 2026-03-02']);
  const asked: string[] = [];
  const two = await run(later, one.cursor, [days('a', later, asked), days('b', later, asked)]);
  expect(asked[0]).toBe('b');
  expect([two.done, two.ids[0]]).toEqual([true, 'b 2026-03-02']);
});

it('copies the others when one is refused, and says that this part has a problem', async () => {
  const told: string[] = [];
  const ctx = clock('2026-03-01T00:00:00Z', told);
  const bad: Stream = { key: 'x', name: 'pat@example.com', walk: async function* () { throw new Problem('permission', 'No right.'); } };
  const r = await run(ctx, null, [bad, days('b', ctx)]);
  expect(r.ids).toHaveLength(2);
  expect([r.error, r.done]).toEqual([undefined, true]);
  expect(told).toEqual(['pat@example.com: No right.']);
  // It is asked again in the next run.
  let asked = 0;
  const better: Stream = { key: 'x', name: 'pat@example.com', walk: async function* () { asked += 1; yield { cursor: null, done: true }; } };
  await run(clock('2026-03-01T01:00:00Z'), r.cursor, [better, days('b', ctx)]);
  expect(asked).toBe(1);
});

it('fails as a whole when every stream is refused, or when the key is wrong', async () => {
  const told: string[] = [];
  const ctx = clock('2026-03-01T00:00:00Z', told);
  const bad = (name: string): Stream => ({ key: name, name, walk: async function* () { throw new Problem('permission', 'No right.'); } });
  expect((await run(ctx, null, [bad('pat@example.com'), bad('kim@example.com')])).error?.message).toBe('pat@example.com: No right.');
  const key: Stream = { key: 'x', name: 'x', walk: async function* () { throw new Problem('key', 'Wrong key.'); } };
  const r = await run(ctx, null, [key, days('b', ctx)]);
  expect([r.ids, r.error?.kind]).toEqual([[], 'key']);
});

it('keeps to the room a walk has in the saved place', async () => {
  const ctx = clock('2026-03-01T00:00:00Z');
  const wide: Stream = { key: 'w', name: 'w', walk: async function* () { yield { cursor: { old: {}, text: 'x'.repeat(WALK_BYTES) } }; } };
  expect((await run(ctx, null, [wide])).error?.message).toContain('This is too much for one connection.');
});
