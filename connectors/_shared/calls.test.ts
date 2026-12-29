import { expect, it } from 'vitest';
import { isCursor, Problem, type Bytes, type Captured, type Ctx, type Json } from '../../core/contract.js';
import { walkTime } from '../../core/paging.js';
import { TOO_LARGE, TRIED_AGAIN } from '../../core/http.js';
import { aPage, Calls, callTitle, clock, endingOf, faultOf, foundAt, fromLast, oneFile, phone, spoken, withCalls, withoutProof } from './calls.js';

const NOW = '2026-03-02T12:00:00.000Z';
const context = (known: Set<string> = new Set()) => ({ now: () => new Date(NOW), known: async (i: { version?: string }) => known.has(i.version ?? ''), problemWith: (part: string, err: Problem) => void told.push(`${part}: ${err.message}`) }) as unknown as Ctx;
const told: string[] = [];
const call = (sentAt = '2026-03-01T12:00:00Z'): Omit<Captured, 'version' | 'attachments'> => ({ sourceId: '1', account: 'a', kind: 'call', sentAt, original: { name: 'call.json', type: 'application/json', data: '{}' } });
const part = (key: string, open: () => Promise<Bytes> = async () => Buffer.from(key)) => ({ name: `${key}.mp3`, key, open });
const refuse = (kind: Problem['kind'], status: number) => () => Promise.reject(new Problem(kind, `Not this one (${status}).`, { status }));
const reasons = async (c: Captured | undefined) => Promise.all((c?.attachments ?? []).map(async (a) => (a.data as () => Promise<Bytes>)().then(() => 'there', (e: Error) => e.message)));

it('never asks again in the same run for what is new on the list, however long the run takes', async () => {
  let now = Date.parse(NOW);
  const calls = new Calls({ ...context(), now: () => new Date(now), timeLeft: () => 600_000 } as unknown as Ctx, async () => 0);
  await calls.item(call(), {}, [part('one', refuse('service', 503))]);
  now += 3 * 3_600_000;
  const asked: string[] = [];
  for await (const x of calls.again(async (id) => void asked.push(id))) void x;
  expect(asked).toEqual([]);
  const next = new Calls({ ...context(), now: () => new Date(now), timeLeft: () => 600_000 } as unknown as Ctx, async () => 0, calls.place());
  for await (const x of next.again(async (id) => void asked.push(id))) void x;
  expect(asked).toEqual(['1']);
});

it('saves the list when the walk breaks off, also when no item came since the last place', async () => {
  const places: Json[] = [];
  const read = async () => {
    const walk = async function* (calls: Calls) {
      yield { cursor: 'page 1', done: false };
      calls.later('late', call(), { name: 'recording', reason: 'Not yet.', again: 3 });
      throw new Problem('service', 'The second page is broken.', { status: 500 });
    };
    for await (const x of withCalls({ ...context(), timeLeft: () => 600_000 } as unknown as Ctx, null, { probe: async () => 0, walk, again: async () => undefined })) if (isCursor(x)) places.push(x.cursor);
  };
  await expect(read()).rejects.toThrow('The second page is broken.');
  expect(places.at(-1)).toMatchObject({ at: 'page 1', files: { again: { late: { files: ['recording'] } } } });
});

it('asks for nothing when the call is known with all its parts, and makes another version when one more comes', async () => {
  const first = await new Calls(context(), async () => 0).item(call(), {}, [part('one')]);
  const asked: string[] = [];
  const again = new Calls(context(new Set([first!.version!])), async () => 0);
  expect(await again.item(call(), {}, [part('one', async () => (asked.push('one'), Buffer.alloc(1)))])).toBeUndefined();
  expect(asked).toEqual([]);
  expect((await again.item(call(), {}, [part('one'), part('two')]))!.version).not.toBe(first!.version);
});

it('keeps a call without a file that is gone, once, and closes what it opened', async () => {
  let closed = 0;
  const open = async () => Object.assign((async function* () {})(), { cancel: async () => void closed++ });
  const parts = [part('one', open), part('two', refuse('gone', 404))];
  const known = new Set<string>();
  const calls = new Calls(context(known), async () => 0);
  const first = await calls.item(call(), {}, parts);
  expect(await reasons(first)).toEqual(['there', 'Not this one (404).']);
  known.add(first!.version!);
  expect(await calls.item(call(), {}, parts)).toBeUndefined();
  expect(closed).toBe(1);
});

it('leaves a new call with an unfinished part for the next look, but not for ever', async () => {
  const soon = [{ name: 'recording', reason: 'Not ready.', soon: true }];
  const calls = new Calls(context(), async () => 0);
  expect(await calls.item(call('2026-03-02T11:30:00Z'), {}, soon)).toBeUndefined();
  expect(await reasons(await calls.item(call('2026-03-02T10:30:00Z'), {}, soon))).toEqual(['Not ready.']);
});

it('goes on after a fault with one file, stops when the whole service is down', async () => {
  const fault = part('one', refuse('service', 500));
  const up = new Calls(context(), async () => 0);
  expect(await reasons(await up.item(call(), {}, [fault, part('two')]))).toEqual(['there', 'Not this one (500). It is asked for again until 2026-03-16.']);
  const down = new Calls(context(), refuse('service', 503));
  await expect(down.item(call(), {}, [fault])).rejects.toThrow('Not this one (503).');
});

const [HOUR, DAY] = [3_600_000, 86_400_000];
const problem = (kind: Problem['kind'], status?: number, code?: string) => new Problem(kind, `Not now (${status ?? kind}).`, { status, code });

/** A connection over many runs: ten calls with their files, the saved place, and what was stored, asked and told. */
class World {
  now = Date.parse(NOW);
  cursor: Json = null;
  files = new Map(Array.from({ length: 10 }, (_, i): [string, string[]] => [`2026-02-0${i}T12:00Z`.replace('-00T', '-10T'), [`f${i}`]]));
  /** What the service answers for these files, and for everything. */
  bad = new Map<string, Problem>();
  down: Problem | undefined;
  stored: Array<[string, string[]]> = [];
  told: string[] = [];
  asked: string[] = [];
  questions = 0;
  private known = new Set<string>();
  /** What is left of the time of a run. */
  left = 600_000;
  private ctx = {
    now: () => new Date(this.now),
    timeLeft: () => this.left,
    known: async (i: { sourceId: string; version?: string }) => this.known.has(`${i.sourceId} ${i.version}`),
    problemWith: (what: string, err: Problem) => void this.told.push(`${what}: ${err.message}`),
  } as unknown as Ctx;

  private async item(calls: Calls, id: string): Promise<Captured | undefined> {
    if (!this.files.has(id)) throw problem('gone', 404);
    return calls.item({ ...call(id.replace('Z', ':00Z')), sourceId: id }, {}, this.files.get(id)!.map((f) => part(f, async () => {
      this.asked.push(f);
      if (this.down) throw this.down;
      const p = this.bad.get(f);
      if (p) throw p;
      return Buffer.from(f);
    })));
  }
  private async *walk(calls: Calls, cursor: Json): AsyncGenerator<Captured | { cursor: Json; done?: boolean }> {
    const ids = [...this.files.keys()];
    for (let i = Number(cursor ?? 0); i < ids.length; i++) {
      const x = await this.item(calls, ids[i]);
      if (x) yield x;
      if (i % 3 === 2) yield { cursor: i + 1 };
    }
    yield { cursor: ids.length, done: true };
  }
  async run(hours = 0): Promise<void> {
    this.now += hours * HOUR;
    this.told = [];
    this.asked = [];
    const probe = async () => {
      this.questions += 1;
      if (this.down) throw this.down;
    };
    for await (const x of withCalls(this.ctx, this.cursor, { probe, walk: (calls, at) => this.walk(calls, at), again: (id, calls) => this.item(calls, id) })) {
      if (isCursor(x)) {
        this.cursor = JSON.parse(JSON.stringify(x.cursor)) as Json;
        continue;
      }
      const notes = await reasons(x);
      // Whoever cuts off the run right here finds the call on the list.
      if (notes.some((n) => n.includes('asked for again until'))) expect(this.waiting()).toContain(x.sourceId);
      this.known.add(`${x.sourceId} ${x.version}`);
      this.stored.push([x.sourceId, notes]);
    }
  }
  waiting(): string[] {
    return Object.keys((this.cursor as { files?: { again?: object } } | null)?.files?.again ?? {});
  }
}
const FIRST = '2026-02-01T12:00Z';

it('is never stopped by files that can\'t be had, however many come one after the other', async () => {
  const w = new World();
  const faults = [problem('service', 500), problem('permission', 403), problem('key', 401), problem('network'), problem('service', 503), problem('format')];
  [...w.files.keys()].slice(0, 9).forEach((id, i) => {
    w.files.set(id, [`a${i}`, `b${i}`, `c${i}`]);
    for (const f of w.files.get(id)!) w.bad.set(f, faults[i % faults.length]);
  });
  await w.run();
  expect(w.stored).toHaveLength(10);
  expect(w.stored.at(-1)![1]).toEqual(['there']);
  expect(w.stored[2][1][0]).toBe('The service refused this one file (401), although it takes the key of the connection. It is asked for again once a day until 2027-03-02, and comes by itself once the right is there.');
  expect(w.waiting()).toHaveLength(9);
  // Not a question for each of them.
  expect(w.questions).toBe(1);
});

it('ends the run and keeps its place when the service itself refuses the key, is down or can\'t be reached', async () => {
  for (const [file, all] of [['key', problem('key', 401)], ['service', problem('service', 503)], ['network', problem('network')], ['permission', problem('limit', 429)]] as const) {
    const w = new World();
    w.bad.set('f1', problem(file, 401));
    w.down = all;
    await expect(w.run(), file).rejects.toBe(all);
    expect([w.stored, w.waiting()]).toEqual([[], []]);
    w.down = undefined;
    w.bad.clear();
    await w.run();
    expect(w.stored).toHaveLength(10);
  }
});

it('goes on when only the small question is refused, because then the service answers', async () => {
  const calls = new Calls(context(), refuse('permission', 403));
  expect(await reasons(await calls.item(call(), {}, [part('one', refuse('service', 500))]))).toEqual([expect.stringContaining('Not this one (500).')]);
});

it('asks again for a file in trouble, less and less often, and stores the call once more when it comes', async () => {
  const w = new World();
  w.bad.set('f1', problem('service', 503));
  await w.run();
  expect(w.stored).toHaveLength(10);
  await w.run(0.2);
  expect(w.asked).toEqual([]);
  await w.run(0.4);
  expect(w.asked).toEqual(['f1']);
  await w.run(0.5);
  expect(w.asked).toEqual([]);
  await w.run(1);
  expect([w.asked, w.told, w.stored.length]).toEqual([['f1'], [], 10]);
  w.bad.clear();
  await w.run(5);
  expect(w.stored.slice(10)).toEqual([[FIRST, ['there']]]);
  expect(w.waiting()).toEqual([]);
  await w.run(24 * 20);
  expect([w.asked, w.told, w.stored.length]).toEqual([[], [], 11]);
});

it('gives a file up after 14 days, and says so by name for three days', async () => {
  const w = new World();
  w.bad.set('f1', problem('service', 500));
  await w.run();
  let tries = 0;
  for (let h = 0; h < 13 * 24; h += 6) {
    await w.run(6);
    tries += w.asked.length;
    expect(w.told).toEqual([]);
  }
  expect(tries).toBeGreaterThan(12);
  expect(tries).toBeLessThan(25);
  await w.run(36);
  expect(w.told).toEqual([expect.stringMatching(/^Files that were given up: .*f1\.mp3 of the call of 2026-02-01 12:00 UTC\. /)]);
  expect(w.waiting()).toEqual([]);
  await w.run(48);
  expect([w.asked, w.told.length]).toEqual([[], 1]);
  await w.run(48);
  expect(w.told).toEqual([]);
  expect(w.stored).toHaveLength(10);
});

it('says by name what is gone for good when it is asked for again', async () => {
  const w = new World();
  w.bad.set('f1', problem('service', 500)).set('f2', problem('service', 500));
  await w.run();
  w.bad.set('f1', problem('gone', 404));
  w.files.delete('2026-02-02T12:00Z');
  await w.run(1);
  expect(w.waiting()).toEqual([]);
  expect(w.told).toEqual([expect.stringMatching(/f1\.mp3 of the call of 2026-02-01 12:00 UTC; f2\.mp3 of the call of 2026-02-02 12:00 UTC/)]);
});

it('asks for a file the service is still working on for three days', async () => {
  const w = new World();
  w.bad.set('f1', problem('gone', 404, TRIED_AGAIN)).set('f2', problem('gone', 413, TOO_LARGE));
  await w.run();
  expect(w.stored.slice(1, 3).map(([, n]) => n)).toEqual([[expect.stringContaining('It is asked for again until 2026-03-05.')], ['Not now (413).']]);
  expect(w.waiting()).toEqual([FIRST]);
  await w.run(48);
  expect([w.asked, w.told]).toEqual([['f1'], []]);
  await w.run(25);
  expect(w.told).toHaveLength(1);
});

it('says in each run that a right is missing, until the files are there', async () => {
  const w = new World();
  w.bad.set('f1', problem('permission', 403));
  await w.run();
  expect(w.told).toEqual(['Recordings and other files of calls: One file is missing, and fetched by itself once the right is there: f1.mp3 of the call of 2026-02-01 12:00 UTC. Not now (403).']);
  await w.run(0.1);
  expect([w.asked, w.told]).toEqual([[], ['Recordings and other files of calls: One file is missing, and fetched by itself once the right is there: f1.mp3 of the call of 2026-02-01 12:00 UTC. Not now (403).']]);
  // The first ones by name, and how many more.
  const many = new World();
  for (let i = 0; i < 10; i++) many.bad.set(`f${i}`, problem('permission', 403));
  await many.run();
  expect(many.told).toEqual([expect.stringMatching(/10 files are missing, .* once the right is there: f\d\.mp3 of the call of 2026-02-\d\d 12:00 UTC; f\d\.mp3 of [^;]+; f\d\.mp3 of [^;]+; and files of 7 more\. Not now/)]);
  w.bad.clear();
  await w.run(1);
  expect([w.stored.at(-1), w.told]).toEqual([[FIRST, ['there']], []]);
});

it('writes a try down before it is made, so that the next run doesn\'t begin with what broke this one off', async () => {
  const w = new World();
  w.bad.set('f1', problem('service', 500));
  await w.run();
  w.down = problem('service', 503);
  await expect(w.run(1)).rejects.toThrow('503');
  expect(w.asked).toEqual(['f1']);
  w.down = undefined;
  await w.run(0.1);
  expect([w.asked, w.waiting()]).toEqual([[], [FIRST]]);
  await w.run(4);
  expect(w.asked).toEqual(['f1']);
});

it('asks for nothing again when the run has little time left', async () => {
  const w = new World();
  w.bad.set('f1', problem('service', 500));
  await w.run();
  w.bad.clear();
  w.left = 80_000;
  await w.run(5);
  expect([w.asked, w.waiting()]).toEqual([[], [FIRST]]);
  w.left = 600_000;
  await w.run(0.1);
  expect([w.asked, w.waiting()]).toEqual([['f1'], []]);
});

it('keeps a call on the list whose files the service is still making', async () => {
  let t = Date.parse(NOW);
  const ctx = { now: () => new Date(t), timeLeft: () => 600_000, known: async () => false, problemWith: () => undefined } as unknown as Ctx;
  const first = new Calls(ctx, async () => 0);
  first.later('1', call('2026-03-02T11:50:00Z'), { name: 'recording', reason: 'Not ready.', again: 3 });
  const list = first.place();
  t += 35 * 60_000;
  const second = new Calls(ctx, async () => 0, list);
  let asked = 0;
  // Its call is less than an hour old, so nothing is stored yet. It is asked for once more.
  for await (const x of second.again(() => (asked++, second.item(call('2026-03-02T11:50:00Z'), {}, [{ name: 'recording', reason: 'Not ready.', soon: true }])))) if (x === 'place') second.place();
  expect(asked).toBe(1);
  expect(Object.keys((second.place() as { again?: object } | null)?.again ?? {})).toEqual(['1']);
});

it('looks again whether the service works when some time went by since the last answer', async () => {
  let t = 0;
  let asked = 0;
  let up = true;
  const fault = faultOf({ now: () => new Date(t) }, async () => {
    asked += 1;
    if (!up) throw problem('service', 503);
  });
  for (let i = 0; i < 5; i++) expect(await fault(problem('service', 500))).toMatchObject({ kind: 'service' });
  expect(asked).toBe(1);
  up = false;
  t += 2 * 60_000;
  await expect(fault(problem('service', 500))).rejects.toThrow('503');
});

it('holds up nothing with a full list, tells how many wait, and asks for them by itself when files come again', async () => {
  const w = new World();
  w.files = new Map(Array.from({ length: 3000 }, (_, i) => [new Date(Date.parse('2026-01-01T00:00:00Z') + i * 60_000).toISOString().slice(0, 16) + 'Z', [`f${i}`]]));
  for (let i = 0; i < 3000; i++) w.bad.set(`f${i}`, problem('service', 500));
  await w.run();
  expect(w.stored).toHaveLength(3000);
  const first = w.waiting().length;
  expect(first).toBeGreaterThan(200);
  expect(first).toBeLessThan(3000);
  expect(w.told).toEqual([expect.stringContaining(`${3000 - first} more files are missing`)]);
  expect(w.stored.at(-1)![1][0]).toBe('Not now (500). The list of files that are asked for again is full. It is asked for again as soon as there is room.');
  w.bad.clear();
  for (let n = 0; n < 5; n++) await w.run(25);
  expect(w.waiting()).toEqual([]);
  expect(w.told).toEqual([]);
  const last = new Map(w.stored);
  expect(last.size).toBe(3000);
  expect([...last.values()].every((n) => n[0] === 'there')).toBe(true);
});

it('puts what the item doesn\'t know yet on the list too', async () => {
  const calls = new Calls(context(), async () => 0);
  calls.later('7', { kind: 'message', sentAt: '2026-03-01T12:00:00Z' }, { name: 'words', reason: 'Not now.', again: 14 });
  expect(calls.changed).toBe(true);
  expect(calls.place()).toMatchObject({ again: { 7: { what: 'the message of 2026-03-01 12:00 UTC', files: ['words'] } } });
  expect(calls.changed).toBe(false);
});

it('makes a refusal of one file this file\'s trouble, for connectors with their own list', async () => {
  const get = (probe: () => Promise<unknown>, err: unknown) => oneFile(context(), probe)(() => Promise.reject(err));
  const ok = async () => 0;
  await expect(get(ok, problem('key', 401))).rejects.toMatchObject({ kind: 'permission', more: { status: 401 } });
  await expect(get(ok, problem('network'))).rejects.toMatchObject({ kind: 'service' });
  await expect(get(refuse('key', 401), problem('key', 401))).rejects.toMatchObject({ kind: 'key', message: 'Not this one (401).' });
  await expect(get(ok, problem('limit', 429))).rejects.toMatchObject({ kind: 'limit' });
  expect(await oneFile(context(), ok)(async () => 'there')).toBe('there');
});

it('finds one entry again by its time, and says when it is gone', async () => {
  const rows = [1, 2, 3].map((id) => ({ id, at: '2026-02-01T00:00:00.000Z' }));
  const asked: unknown[] = [];
  const page = async (r: { from: string; to: string; next?: string }) => {
    asked.push([r.from, r.to]);
    const n = Number(r.next ?? 0);
    return { items: rows.slice(n, n + 1), ...(n < 2 ? { next: `${n + 1}` } : {}) };
  };
  expect(await foundAt(page, rows[0].at, (r) => r.id === 3)).toBe(rows[2]);
  expect(asked[0]).toEqual(['2026-01-31T23:59:59.000Z', '2026-02-01T00:00:01.000Z']);
  await expect(foundAt(page, rows[0].at, (r) => r.id === 4)).rejects.toMatchObject({ kind: 'gone' });
});

it('leaves the proof out of a file address, and nothing else', () => {
  expect(withoutProof({ id: 1, url: 'https://files.example.com/a.mp3?sig=made-up', more: [{ url: 'https://files.example.com/b.mp3' }], text: 'Why?' }, /^url$/)).toBe('{"id":1,"url":"https://files.example.com/a.mp3","more":[{"url":"https://files.example.com/b.mp3"}],"text":"Why?"}');
});

it('tells that a file was refused, and goes on', async () => {
  told.length = 0;
  const calls = new Calls(context(), async () => 0);
  await calls.item(call(), {}, [part('one', refuse('permission', 403))]);
  calls.tell();
  expect(told).toEqual(['Recordings and other files of calls: One file is missing, and fetched by itself once the right is there: one.mp3 of the call of 2026-03-01 12:00 UTC. Not this one (403).']);
  told.length = 0;
  // Something that isn't on the list of files, such as the words of a call.
  const other = new Calls(context(), async () => 0);
  expect(await other.attempt(refuse('permission', 403))).toMatchObject({ reason: 'Not this one (403).', right: true });
  other.tell();
  expect(told).toEqual(['Recordings and other files of calls: Not this one (403).']);
});

it('knows a web page that came instead of a file', () => {
  expect(['<!DOCTYPE html><html>', ' <html lang="en">', '<?xml version="1.0"?>', 'ID3 a sound', ''].map((t) => aPage(Buffer.from(t)))).toEqual([true, true, true, false, false]);
});

it('skips nothing when an entry is deleted between two pages', async () => {
  const at = (n: number) => `2026-02-0${n}T00:00:00.000Z`;
  let rows = [1, 2, 3, 4, 5, 6].map(at);
  const got: string[] = [];
  let cursor: Json = null;
  const page = fromLast<string>((t) => t, async ({ from, to, page: n }) => {
    const all = rows.filter((t) => t >= from && t <= to);
    return { items: all.slice((n - 1) * 2, n * 2), more: all.length > n * 2 };
  });
  for await (const x of walkTime(context(), cursor, { page, each: (t) => ({ ...call(t), sourceId: t }) })) {
    if (isCursor(x)) cursor = x.cursor;
    else {
      got.push(x.sourceId);
      rows = rows.filter((t) => t !== at(1));
    }
  }
  expect([...new Set(got)]).toEqual([1, 2, 3, 4, 5, 6].map(at));
});

it('goes through entries of the same second page by page', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ id: i, at: '2026-02-01T00:00:00.000Z' }));
  const page = fromLast<(typeof rows)[0]>((r) => r.at, async ({ page: n }) => ({ items: rows.slice((n - 1) * 2, n * 2), more: rows.length > n * 2 }));
  const ids: number[] = [];
  let next: string | undefined;
  do {
    const r = await page({ from: '2026-01-01T00:00:00.000Z', to: NOW, next });
    ids.push(...r.items.map((i) => i.id));
    next = r.next;
  } while (next && ids.length < 20);
  expect(new Set(ids)).toEqual(new Set([0, 1, 2, 3, 4]));
});

it('goes on from the last entry in a list with the newest first, too', async () => {
  const at = (n: number) => `2026-02-0${n}T00:00:00.000Z`;
  let rows = [7, 6, 5, 5, 5, 4, 3, 2, 1].map((n, id) => ({ id, at: at(n) }));
  const page = fromLast<(typeof rows)[0]>((r) => r.at, async ({ from, to, page: n }) => {
    const all = rows.filter((r) => r.at >= from && r.at <= to);
    return { items: all.slice((n - 1) * 2, n * 2), more: all.length > n * 2 };
  }, 'newest');
  const ids: number[] = [];
  let next: string | undefined;
  do {
    const r = await page({ from: '2026-01-01T00:00:00.000Z', to: NOW, next });
    ids.push(...r.items.map((i) => i.id));
    rows = rows.filter((x) => x.id !== 0);
    next = r.next;
  } while (next && ids.length < 40);
  expect(new Set(ids)).toEqual(new Set([0, 1, 2, 3, 4, 5, 6, 7, 8]));
});

it('writes phone numbers in one way', () => {
  expect(['+1 555-555-0100', '15555550100', 15555550100, '(555) 555-0100', '911', 'anonymous', '', null].map(phone)).toEqual(['+15555550100', '+15555550100', '+15555550100', '5555550100', '911', 'anonymous', undefined, undefined]);
});

it('writes calls and conversations for people', () => {
  expect([clock(5), clock(185), clock(3723)]).toEqual(['0:05', '3:05', '1:02:03']);
  expect(callTitle('in', 185, 'no-answer')).toBe('Incoming call, 3:05, no answer');
  expect(callTitle(undefined)).toBe('Call');
  expect(spoken([{ who: 'Pat', text: 'Hello.' }, { who: 'Pat', text: ' Is this Sam?' }, { who: 'Sam', text: '' }, { text: 'Yes.' }])).toBe('Pat: Hello. Is this Sam?\nYes.');
  expect([endingOf('image/jpeg; q=1'), endingOf(null, 'mp3')]).toEqual(['jpg', 'mp3']);
});
