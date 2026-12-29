/** Whole things that can't be fetched, such as one e-mail of a mailbox: tried again, told by name, never dropped without a word. */
import { describe, expect, it } from 'vitest';
import { defineConnector, type Captured } from '../contract.js';
import { readCursor } from '../connections.js';
import { answerJson, Bench, type FakeAnswer, type FakeRequest, type World } from '../testkit.js';
import { careful, type Care } from './care.js';

const [HOUR, DAY] = [3_600_000, 86_400_000];

const off = (): never => {
  throw new Error('made-up break');
};

class Mails implements World {
  now = new Date(0);
  mails: string[] = [];
  bad = new Map<string, number>();
  answer(r: FakeRequest): FakeAnswer | undefined {
    const [, what, id] = r.path.split('/');
    if (what === 'me') return answerJson({});
    if (id) return this.bad.has(id) ? answerJson({}, this.bad.get(id)) : answerJson({ id });
    const from = Number(r.query.from);
    return answerJson({ ids: this.mails.slice(from, from + 50), more: this.mails.length > from + 50 });
  }
}

const begin = async (n: number, o: { always?: string; set?: (w: Mails) => void } = {}) => {
  const world = new Mails();
  world.mails = Array.from({ length: n }, (_x, i) => `m${i}`);
  o.set?.(world);
  const connector = defineConnector({
    id: 'mails',
    name: 'Mails',
    group: 'email',
    fields: [],
    setup: [{ text: 'Nothing.' }],
    test: async () => ({ ok: true, message: 'Works.' }),
    async *pull(ctx, cursor) {
      const http = ctx.http.with({ base: 'https://mails.example.com', headers: { authorization: 'Bearer made-up' } });
      const fetchMail = async (id: string): Promise<Captured> => ({ sourceId: id, account: 'pat', kind: 'message', version: '1', original: { name: 'm.json', type: 'application/json', data: JSON.stringify(await http.json(`/mails/${id}`)) } });
      const each = async (care: Care, id: string): Promise<Captured | undefined> => {
        try {
          const mail = await fetchMail(id);
          care.works(id);
          return mail;
        } catch (err) {
          if ((await care.own(err)).kind !== 'gone') await care.miss(id, `Mail ${id}`, err);
          return undefined;
        }
      };
      yield* careful(ctx, cursor, {
        probe: () => http.json('/me'),
        async *walk(care, at) {
          // One that the walk comes to in each run.
          if (o.always && !(await ctx.known({ account: 'pat', sourceId: o.always, version: '1' }))) {
            const x = await each(care, o.always);
            if (x) yield x;
          }
          for (let from = Number(at ?? 0); ; ) {
            const r = await http.json<{ ids: string[]; more: boolean }>('/mails', { query: { from } });
            for (const id of r.ids) {
              if (id === o.always) continue;
              const x = await each(care, id);
              if (x) yield x;
            }
            from += r.ids.length;
            yield { cursor: from, done: !r.more };
            if (!r.more) return;
          }
        },
        again: (id) => fetchMail(id),
      });
    },
  });
  const b = new Bench({ connector, fields: {} }, world);
  const { id } = await b.connect();
  const look = async (ms: number) => {
    b.pass(ms);
    const r = await b.runToEnd(id);
    expect((await b.connection(id)).failures ?? 0).toBe(0);
    return r;
  };
  return { b, id, world, look, have: () => b.items().map((i) => i.sourceId), part: async () => (await b.connection(id)).partError?.message, list: async () => ((await readCursor(b.deps, id))?.cursor as { care?: { again?: object; gave?: string[] } }).care ?? {} };
};

describe('a whole thing that can\'t be fetched', () => {
  it('holds up nothing, and comes when it can be had', async () => {
    const { world, look, have, part, list } = await begin(5, { set: (w) => w.bad.set('m2', 500) });
    await look(0);
    expect(have().sort()).toEqual(['m0', 'm1', 'm3', 'm4']);
    expect(await part()).toContain('Mail m2');
    await look(5 * DAY);
    world.bad.clear();
    await look(DAY + HOUR);
    expect(have()).toContain('m2');
    expect(await list()).toEqual({});
    expect(await part()).toBeUndefined();
  });

  it.each([['breaks the connection', off], ['is refused with 401', () => answerJson({}, 401)]])('that %s each time is its own trouble as long as the service works', async (_what, fault) => {
    const { b, id, look, have, part } = await begin(5);
    const only = (r: FakeRequest) => (r.path === '/mails/m2' ? fault() : undefined);
    b.disturb = only;
    await look(0);
    expect(have().sort()).toEqual(['m0', 'm1', 'm3', 'm4']);
    expect(await part()).toContain('Mail m2');
    // The same with the whole service stops the run, and nothing is taken for missing.
    b.disturb = fault;
    b.pass(5 * DAY);
    expect((await b.run(id)).state).toBe('failed');
    b.disturb = undefined;
    await look(DAY + HOUR);
    expect(have()).toContain('m2');
    expect(await part()).toBeUndefined();
  });

  it('is its own trouble also when the service doesn\'t accept the question of the probe', async () => {
    const { b, look, have, part } = await begin(3, { set: (w) => w.bad.set('m1', 500) });
    b.disturb = (r) => (r.path === '/me' ? answerJson({}, 400) : undefined);
    await look(0);
    expect(have()).toEqual(['m0', 'm2']);
    expect(await part()).toContain('Mail m1');
  });

  it('is told by its name when its days are over', async () => {
    const { b, look, have, part, list } = await begin(8, { set: (w) => ['m1', 'm2', 'm3', 'm4', 'm5'].forEach((id) => w.bad.set(id, 500)) });
    await look(0);
    for (let day = 0; day < 15; day++) await look(DAY + 60_000);
    expect(have()).toHaveLength(3);
    expect(await part()).toBe('Files that were given up: Mail m1, Mail m2, Mail m3 and 2 more couldn\'t be fetched in 14 days of trying, and are not asked for any more.');
    expect((await list()).again).toBeUndefined();
    b.requests.length = 0;
    for (let day = 0; day < 5; day++) await look(DAY + 60_000);
    expect(b.requests.filter((r) => /\/mails\/m/.test(r))).toEqual([]);
    expect(await part()).toBeUndefined();
  });

  it('that lacks a right is named all the time, asked for once a day, and comes after months', async () => {
    const { b, world, look, have, part } = await begin(3, { set: (w) => w.bad.set('m1', 403) });
    await look(0);
    for (let day = 0; day < 60; day++) {
      await look(DAY + 60_000);
      expect(await part()).toMatch(/^Some files: Mail m1 is missing, and fetched by itself once the right is there\./);
    }
    expect(b.requests.filter((r) => r.includes('/mails/m1')).length).toBeLessThan(65);
    world.bad.clear();
    await look(DAY + HOUR);
    expect(have()).toContain('m1');
    expect(await part()).toBeUndefined();
  });

  it('that the walk comes to again and again gets its days only once', async () => {
    const { b, world, look, have, list } = await begin(3, { always: 'm1', set: (w) => w.bad.set('m1', 500) });
    await look(0);
    for (let day = 0; day < 15; day++) await look(DAY + 60_000);
    expect(await list()).toEqual(expect.objectContaining({ gave: ['m1'] }));
    b.requests.length = 0;
    for (let i = 0; i < 40; i++) await look(12 * HOUR);
    // Only by the walk itself, and never by the list too.
    expect(new Set(b.requests.filter((r) => r.includes('/mails/m1'))).size).toBe(1);
    expect((await list()).again).toBeUndefined();
    world.bad.clear();
    await look(DAY);
    expect(have()).toContain('m1');
    expect(await list()).toEqual({});
  });

  it('is found by the second walk when the list was full', async () => {
    const { world, look, have, part } = await begin(700, { set: (w) => { for (let i = 0; i < 700; i++) if (i % 7) w.bad.set(`m${i}`, 500); } });
    await look(0);
    expect(have()).toHaveLength(100);
    expect(await part()).toBeDefined();
    world.bad.clear();
    for (let i = 0; i < 20; i++) await look(DAY);
    expect(new Set(have()).size).toBe(700);
    expect(have()).toHaveLength(700);
    expect(await part()).toBeUndefined();
  }, 60_000);
});
