/** What `withCalls` does with recordings that can't be had, from the service to the archive. */
import { describe, expect, it } from 'vitest';
import { breaking } from '../../core/careful/breaking.test-help.js';
import { readCursor } from '../../core/connections.js';
import { defineConnector, Problem, type Captured, type Ctx, type Json } from '../../core/contract.js';
import { answerFile, answerJson, Bench, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { withCalls, type Calls } from './calls.js';

const [HOUR, DAY] = [3_600_000, 86_400_000];

/** A made-up phone service: calls with one, two or three recordings. */
class Phone implements World {
  now = new Date(0);
  calls = new Map<string, { at: string; files: string[]; kind?: 'message' }>();
  /** What these files answer instead of their sounds. */
  bad = new Map<string, number>();
  perPage = 3;
  answer(r: FakeRequest): FakeAnswer | undefined {
    const [, what, id] = r.path.split('/');
    if (what === 'me') return answerJson({});
    if (what === 'file') return this.bad.has(id) ? answerJson({}, this.bad.get(id)) : answerFile(`the sound ${id}`, 'audio/mpeg');
    const all = [...this.calls].map(([n, c]) => ({ id: n, ...c }));
    if (id) return this.calls.has(id) ? answerJson(all.find((c) => c.id === id)) : answerJson({}, 404);
    const from = Number(r.query.from ?? 0);
    return answerJson({ calls: all.slice(from, from + this.perPage), more: from + this.perPage < all.length });
  }
}
/** So many of the last calls are read again by each walk, as services do that give things late. */
let reads = 0;
type Call = { id: string; at: string; files: string[]; kind?: 'message' };

const phone = defineConnector({
  id: 'phone',
  name: 'Phone',
  group: 'notes',
  fields: [],
  setup: [{ text: 'Nothing.' }],
  test: async () => ({ ok: true, message: 'Works.' }),
  async *pull(ctx: Ctx, cursor: Json) {
    const http = ctx.http.with({ base: 'https://phone.example.com', headers: { authorization: 'Bearer made-up' } });
    const item = (calls: Calls, c: Call): Promise<Captured | undefined> =>
      calls.item(
        { sourceId: c.id, account: 'pat', kind: c.kind ?? 'call', sentAt: c.at, original: { name: 'call.json', type: 'application/json', data: JSON.stringify(c) } },
        {},
        c.files.map((f) => ({ name: `${f}.mp3`, key: f, open: () => http.stream(`/file/${f}`) })),
      );
    yield* withCalls(ctx, cursor, {
      probe: () => http.json('/me'),
      async *walk(calls, at) {
        for (let from = Math.max(0, Number(at ?? 0) - reads); ; ) {
          const r = await http.json<{ calls: Call[]; more: boolean }>('/calls', { query: { from } });
          for (const c of r.calls) {
            const x = await item(calls, c);
            if (x) yield x;
          }
          from += r.calls.length;
          yield { cursor: from, done: !r.more };
          if (!r.more) return;
        }
      },
      again: async (id, calls) => item(calls, await http.json<Call>(`/calls/${id}`)),
    });
  },
});

async function begin(files: Record<string, string[]>, set?: (w: Phone) => void) {
  const w = new Phone();
  Object.entries(files).forEach(([id, f], i) => w.calls.set(id, { at: new Date(Date.parse('2026-03-01T08:00:00Z') + i * HOUR).toISOString(), files: f }));
  set?.(w);
  const b = new Bench({ connector: phone, fields: {} }, w);
  const { id } = await b.connect();
  const of = (call: string) => b.items().filter((i) => i.sourceId === call).sort((x, y) => x.versionNumber - y.versionNumber);
  const list = async () => ((await readCursor(b.deps, id))?.cursor as { files?: { again?: Record<string, { files: string[]; right?: true }> } } | undefined)?.files?.again ?? {};
  /** One look, which may never fail. */
  const look = async (ms: number) => {
    b.pass(ms);
    const r = await b.runToEnd(id);
    const c = await b.connection(id);
    expect([c.lastError, c.failures ?? 0]).toEqual([undefined, 0]);
    return r;
  };
  const names = (call: string) => of(call).map((i) => i.files.filter((f) => f.role === 'attachment').map((f) => f.name));
  return { b, id, w, of, list, look, names, part: async () => (await b.connection(id)).partError?.message };
}
const three = { a: ['a1'], b: ['b1', 'b2', 'b3'], c: ['c1', 'c2'], d: ['d1'] };

describe('a recording that breaks off in the middle each time', () => {
  it.each([[['b1']], [['b2']], [['b3']], [['b1', 'b3']], [['b1', 'b2', 'b3']]])('stops nothing, and its call is complete when it comes: %j', async (bad) => {
    const { b, look, list, names, of } = await begin(three);
    const cut = breaking(b, (path) => bad.includes(path.slice(6)));
    await look(0);
    const without = three.b.filter((f) => !bad.includes(f)).map((f) => `${f}.mp3`);
    expect([names('a'), names('b'), names('c'), names('d')]).toEqual([[['a1.mp3']], [without], [['c1.mp3', 'c2.mp3']], [['d1.mp3']]]);
    expect(of('b')[0].missing).toEqual(bad.map((f) => ({ name: `${f}.mp3`, reason: 'The connection broke off while a file was being fetched. It is asked for again until 2026-03-16.' })));
    expect(await list()).toMatchObject({ b: { files: bad.map((f) => `${f}.mp3`) } });
    for (let i = 0; i < 5; i++) await look(DAY);
    expect(of('b')).toHaveLength(1);
    cut.when = () => false;
    await look(DAY);
    expect(names('b')).toEqual([without, ['b1.mp3', 'b2.mp3', 'b3.mp3']]);
    // The later copy only adds what came. It is no other call.
    expect(of('b')[1]).toMatchObject({ completes: of('b')[0].id, kind: 'call' });
    expect(await list()).toEqual({});
    expect((await look(DAY)).stored).toBe(0);
    expect(b.items()).toHaveLength(5);
  });

  it('is given up after its days, and told by name', async () => {
    const { b, look, list, part, names } = await begin(three);
    const cut = breaking(b, (path) => path === '/file/c2');
    await look(0);
    for (let day = 0; day < 13; day++) {
      await look(DAY);
      expect(await part()).toBeUndefined();
    }
    await look(DAY + HOUR);
    expect(await part()).toMatch(/^Files that were given up: .*c2\.mp3 of the call of 2026-03-01 10:00 UTC\. /);
    expect(await list()).toEqual({});
    const before = cut.times;
    await look(2 * DAY);
    expect(await part()).toContain('c2.mp3');
    await look(2 * DAY);
    expect(await part()).toBeUndefined();
    expect([cut.times, names('c')]).toEqual([before, [['c1.mp3']]]);
  });

  it('is not forgotten when the run breaks off before its place is saved', async () => {
    const more = Object.fromEntries(Array.from({ length: 12 }, (_x, i) => [`x${i}`, [`x${i}`]]));
    const { b, id, look, list, names } = await begin({ ...three, ...more, last: ['last'] }, (x) => (x.perPage = 50));
    const cut = breaking(b, (path) => path === '/file/b2');
    // The run ends while the page is still being worked on: the key runs out.
    let out = false;
    b.disturb = (r) => {
      if (r.path === '/file/last') {
        out = true;
        b.pass(2 * 60_000);
      }
      return out ? answerJson({}, 401) : undefined;
    };
    expect((await b.run(id)).state).toBe('failed');
    expect(await list()).toMatchObject({ b: { files: ['b2.mp3'] } });
    b.disturb = undefined;
    cut.when = () => false;
    b.pass(DAY);
    await b.runToEnd(id);
    expect([names('b'), names('d'), names('last')]).toEqual([[['b1.mp3', 'b3.mp3'], ['b1.mp3', 'b2.mp3', 'b3.mp3']], [['d1.mp3']], [['last.mp3']]]);
    expect(await list()).toEqual({});
    expect((await look(DAY)).stored).toBe(0);
  });

  it('ends the run when the whole service is away', async () => {
    const { b, id, names } = await begin(three);
    const cut = breaking(b, (path) => path === '/file/b2');
    b.disturb = (r) => (r.path === '/me' ? answerJson({}, 503) : undefined);
    expect((await b.run(id)).state).toBe('failed');
    expect(names('b')).toEqual([]);
    b.disturb = undefined;
    cut.when = () => false;
    b.pass(DAY);
    await b.runToEnd(id);
    expect(names('b')).toEqual([['b1.mp3', 'b2.mp3', 'b3.mp3']]);
  });
});

describe('the list of recordings that are asked for again', () => {
  it('keeps a call for the file that is still missing when another one comes, and names only that', async () => {
    const { w, look, list, names, of } = await begin({ b: ['b1', 'b2', 'b3'] }, (x) => x.bad.set('b1', 500).set('b2', 403));
    await look(0);
    expect(await list()).toMatchObject({ b: { files: ['b1.mp3', 'b2.mp3'], right: true } });
    // The one that lacks a right can take months. The other one doesn't wait for it.
    w.bad.delete('b1');
    await look(DAY);
    expect(names('b')).toEqual([['b3.mp3'], ['b1.mp3', 'b3.mp3']]);
    expect(await list()).toMatchObject({ b: { files: ['b2.mp3'], right: true } });
    w.bad.set('b2', 500);
    await look(DAY);
    expect((await list()).b.right).toBeUndefined();
    w.bad.clear();
    await look(DAY);
    expect(names('b')).toEqual([['b3.mp3'], ['b1.mp3', 'b3.mp3'], ['b1.mp3', 'b2.mp3', 'b3.mp3']]);
    expect(of('b').map((i) => i.kind)).toEqual(['call', 'call', 'call']);
    expect(await list()).toEqual({});
  });

  it('shows a message whose picture came later as completed, not as changed', async () => {
    const { w, look, of } = await begin({ m: ['picture'] }, (x) => {
      x.bad.set('picture', 500);
      x.calls.get('m')!.kind = 'message';
    });
    await look(0);
    w.bad.clear();
    await look(DAY);
    expect(of('m').map((i) => [i.kind, i.completes])).toEqual([['message', undefined], ['message', of('m')[0].id]]);
  });

  it('waits a year for a missing right, asks once a day, and says all the time what is missing', async () => {
    const { b, w, look, list, names, part } = await begin(three, (x) => x.bad.set('c1', 403).set('d1', 403));
    await look(0);
    for (let day = 0; day < 40; day++) {
      await look(DAY);
      expect(await part()).toMatch(/2 files are missing, and fetched by itself once the right is there|has no right/);
    }
    expect(b.requests.filter((r) => r.endsWith('/file/c1'))).toHaveLength(41);
    w.bad.delete('c1');
    await look(DAY);
    expect(names('c')).toEqual([['c2.mp3'], ['c1.mp3', 'c2.mp3']]);
    // The service says that the other one is gone: that ends it at once.
    w.bad.set('d1', 404);
    await look(DAY);
    expect(await part()).toContain('d1.mp3 of the call of 2026-03-01 11:00 UTC');
    expect(await list()).toEqual({});
  });

  it('gives a file its fourteen days when it had a real fault after the service was still working on it', async () => {
    const now = () => new Date(t);
    let t = Date.parse('2026-03-02T12:00:00Z');
    const { Calls: List } = await import('./calls.js');
    const ctx = { now, known: async () => false, timeLeft: () => 600_000, problemWith: () => undefined } as unknown as Ctx;
    let saved: Json = null;
    const call = { sourceId: '1', account: 'a', kind: 'call' as const, sentAt: '2026-03-01T12:00:00Z', original: { name: 'c.json', type: 'application/json', data: '{}' } };
    const until = async (parts: Parameters<Calls['item']>[2]) => {
      const calls = new List(ctx, async () => 0, saved);
      await calls.item(call, {}, parts);
      saved = calls.place();
      return new Date((saved as { again: Record<string, { until: number }> }).again['1'].until).toISOString().slice(0, 10);
    };
    expect(await until([{ name: 'recording', reason: 'Still working on it.', again: 3 }])).toBe('2026-03-05');
    t += 1.9 * DAY;
    const fault = { name: 'recording', key: 'r', open: () => Promise.reject(new Problem('service', 'Not now.', { status: 503 })) };
    expect(await until([fault])).toBe('2026-03-18');
    t += DAY;
    expect(await until([fault]), 'and no more than these').toBe('2026-03-18');
  });

  it('tries a few of the waiting ones also while the first copy takes many runs, and none that is new in this run', async () => {
    const files = Object.fromEntries(Array.from({ length: 60 }, (_x, i) => [`n${i}`, [`f${i}`]]));
    const { b, id, w } = await begin(files, (x) => x.bad.set('f0', 500));
    b.requestMs = 9000;
    let runs = 0;
    expect((await b.run(id, 4 * 60_000)).state).toBe('more');
    // Asked for in one place only, whatever the usual tries of one question are.
    const asked = b.requests.map((r, i) => (r.endsWith('/file/f0') ? i : -1)).filter((i) => i >= 0);
    expect(asked.at(-1)! - asked[0]).toBeLessThan(12);
    w.bad.clear();
    b.pass(HOUR);
    for (; b.items().filter((i) => i.sourceId === 'n0').length < 2; runs++) {
      expect(runs).toBeLessThan(2);
      expect((await b.run(id, 4 * 60_000)).state).toBe('more');
    }
    expect(new Set(b.items().map((i) => i.sourceId)).size).toBeLessThan(60);
  });

  it('comes to the end of a page where each file has a fault that takes long, over many runs and with a full list', async () => {
    const files = Object.fromEntries(Array.from({ length: 600 }, (_x, i) => [`n${i}`, i % 2 ? [`f${i}`] : [`f${i}`, `g${i}`]]));
    const { b, look, w } = await begin(files, (x) => {
      x.perPage = 600;
      for (let i = 0; i < 600; i++) x.bad.set(`f${i}`, 500);
    });
    expect((await look(0)).runs).toBeGreaterThan(3);
    expect(b.items()).toHaveLength(600);
    for (let i = 0; i < 40; i++) await look(HOUR);
    w.bad.clear();
    for (let i = 0; i < 40; i++) await look(3 * HOUR);
    expect(new Set(b.items().filter((i) => !i.missing?.length).map((i) => i.sourceId)).size).toBe(600);
    expect(b.items()).toHaveLength(1200);
  }, 120_000);

  it('gives files that lack a right half of the list at most, and the second walk goes past the others of them', async () => {
    const files = Object.fromEntries(Array.from({ length: 900 }, (_x, i) => [`n${i}`, [`f${i}`]]));
    const { b, id, w, look, list, part, names } = await begin(files, (x) => {
      x.perPage = 100;
      for (let i = 0; i < 900; i++) x.bad.set(`f${i}`, i % 3 ? 403 : 500);
    });
    await look(0);
    expect(b.items()).toHaveLength(900);
    const rights = async () => Object.values(await list()).filter((e) => e.right).length;
    expect(await rights()).toBeGreaterThan(80);
    expect(await rights()).toBeLessThan(170);
    // Hours later a new one has a short fault. There is room for it at any time.
    w.calls.set('new', { at: '2026-03-02T13:00:00.000Z', files: ['new1'] });
    w.bad.set('new1', 500);
    await look(HOUR);
    for (let i = 0; i < 900; i += 3) w.bad.delete(`f${i}`);
    w.bad.delete('new1');
    for (let day = 0; day < 3; day++) await look(DAY);
    const whole = () => new Set(b.items().filter((i) => !i.missing?.length).map((i) => i.sourceId)).size;
    expect(names('new').at(-1)).toEqual(['new1.mp3']);
    expect(whole()).toBe(301);
    expect(await part()).toMatch(/files are missing, and fetched by itself once the right is there/);
    expect(await part()).toContain('Files that wait for room');
    // Those beyond their half are asked for once a week only, as long as nothing changes.
    for (let day = 0; day < 4; day++) await look(DAY);
    b.requests.length = 0;
    for (let day = 0; day < 14; day++) await look(DAY);
    const asked = b.requests.filter((r) => r.includes('/file/')).length;
    expect(asked).toBeLessThan(14 * 170 + 3 * 600);
    expect((await readCursor(b.deps, id))?.cursor).toHaveProperty('behind');
    w.bad.clear();
    for (let day = 0; day < 6; day++) await look(DAY);
    expect(whole()).toBe(901);
    expect(b.items()).toHaveLength(1802);
    expect(await list()).toEqual({});
    expect(await part()).toBeUndefined();
  }, 120_000);

  it('asks for a file beyond their half no second time when the walk comes past its call again', async () => {
    const files = Object.fromEntries(Array.from({ length: 400 }, (_x, i) => [`n${i}`, [`f${i}`]]));
    const { b, look } = await begin(files, (x) => {
      x.perPage = 100;
      for (let i = 0; i < 400; i++) x.bad.set(`f${i}`, 403);
    });
    await look(0);
    reads = 20;
    b.requests.length = 0;
    for (let i = 0; i < 5; i++) await look(HOUR);
    reads = 0;
    expect(b.requests.filter((r) => r.includes('/calls?'))).toHaveLength(5);
    expect(b.requests.filter((r) => /\/file\/f3[89]\d$/.test(r))).toEqual([]);
    expect(b.items()).toHaveLength(400);
  }, 120_000);

  it('makes room when a right is lost for files that filled the whole list, and forgets none of them', async () => {
    const files = Object.fromEntries(Array.from({ length: 240 }, (_x, i) => [`n${i}`, [`f${i}`]]));
    const { b, w, look, list, names } = await begin(files, (x) => {
      x.perPage = 50;
      for (let i = 0; i < 240; i++) x.bad.set(`f${i}`, 500);
    });
    await look(0);
    expect(Object.keys(await list())).toHaveLength(240);
    for (let i = 0; i < 240; i++) w.bad.set(`f${i}`, 403);
    await look(DAY);
    expect(Object.values(await list()).filter((e) => e.right)).toHaveLength(240);
    for (let i = 0; i < 90; i++) {
      w.calls.set(`new${i}`, { at: '2026-03-03T13:00:00.000Z', files: [`new${i}`] });
      w.bad.set(`new${i}`, 500);
    }
    await look(HOUR);
    const waits = Object.keys(await list());
    expect(waits.filter((id) => id.startsWith('new'))).toHaveLength(90);
    expect(waits.length).toBeLessThan(330);
    for (let i = 0; i < 90; i++) w.bad.delete(`new${i}`);
    await look(DAY);
    for (let i = 0; i < 90; i++) expect(names(`new${i}`).at(-1)).toEqual([`new${i}.mp3`]);
    w.bad.clear();
    for (let day = 0; day < 5; day++) await look(DAY);
    expect(new Set(b.items().filter((i) => !i.missing?.length).map((i) => i.sourceId)).size).toBe(330);
    expect(b.items()).toHaveLength(660);
  }, 120_000);

  it('asks for the waiting ones before the walk while the list is full, fifty at most', async () => {
    const files = Object.fromEntries(Array.from({ length: 400 }, (_x, i) => [`n${i}`, [`f${i}`]]));
    const { b, id, look } = await begin(files, (x) => {
      x.perPage = 400;
      for (let i = 0; i < 400; i++) x.bad.set(`f${i}`, 409);
    });
    await look(0);
    b.requests.length = 0;
    b.pass(HOUR);
    await b.run(id);
    const paths = b.requests.map((r) => new URL(r.slice(4)).pathname);
    expect(paths.slice(0, paths.indexOf('/calls')).filter((p) => p.startsWith('/calls/'))).toHaveLength(50);
  });

  it('goes on behind the place where the list was full, page after page, and tells what never came', async () => {
    const files = Object.fromEntries(Array.from({ length: 900 }, (_x, i) => [`n${i}`, [`f${i}`]]));
    const { b, w, look, list, part, names } = await begin(files, (x) => {
      x.perPage = 700;
      for (let i = 0; i < 900; i++) x.bad.set(`f${i}`, 409);
    });
    await look(0);
    expect(new Set(b.items().map((i) => i.sourceId)).size).toBe(900);
    const room = Object.keys(await list()).length;
    expect(await part()).toContain(`${900 - room} more files are missing`);
    const asked = new Map<string, number>();
    for (let day = 0; day < 44; day++) {
      b.requests.length = 0;
      if (day === 5) w.calls.set('new', { at: '2026-03-07T08:00:00.000Z', files: ['new1'] });
      await look(DAY);
      if (day === 5) expect(names('new')).toEqual([['new1.mp3']]);
      for (const r of b.requests) if (r.includes('/file/')) asked.set(r.split('/').at(-1)!, (asked.get(r.split('/').at(-1)!) ?? 0) + 1);
    }
    // Each one had its days, not only the first ones.
    expect(Array.from({ length: 900 }, (_x, i) => (asked.get(`f${i}`) ?? 0) >= 12).every(Boolean)).toBe(true);
    expect(await list()).toEqual({});
    for (let day = 0; day < 6; day++) await look(DAY);
    expect(await part()).toBeUndefined();
    expect(b.items()).toHaveLength(901);
  }, 120_000);
});
