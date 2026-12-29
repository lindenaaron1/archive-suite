import { expect, it } from 'vitest';
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector } from '../../core/contract.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';
import { answerJson, Bench, type World } from '../../core/testkit.js';
import { alone } from './meta.js';
import { partOf } from './part.js';

const URL = 'https://api.example.com';

it.each<[string, (care: Care, s: Stream, probe: () => Promise<unknown>) => Stream]>([
  ['any service', partOf],
  ['Meta', (care, s, probe) => alone(care, probe, s)],
])('one part that is refused is told as one part, also when there is nothing new in the others (%s)', async (_who, part) => {
  const connector = defineConnector({
    id: 'made-up',
    name: 'Made up',
    group: 'notes',
    fields: [],
    setup: [],
    test: async () => ({ ok: true, message: 'Works.' }),
    async *pull(ctx, cursor) {
      const probe = () => ctx.http.json(`${URL}/me`);
      yield* careful(ctx, cursor, {
        probe,
        walk: (care, at) => walkMany(ctx, at, ['one', 'two'].map((n) => part(care, timeStream(ctx, n, `List ${n}`, { page: async () => ({ items: await ctx.http.json<never[]>(`${URL}/${n}`) }), each: async () => undefined }), probe))),
      });
    },
  });
  const world: World = { now: new Date(0), answer: (r) => (r.path === '/two' ? answerJson({}, 403) : answerJson([])) };
  const b = new Bench({ connector, fields: {} }, world);
  const { id } = await b.connect();
  for (let i = 0; i < 24; i++) {
    expect((await b.run(id)).state).toBe('done');
    expect((await b.connection(id)).partError?.part).toBe('List two');
    b.pass(3_600_000);
  }
  expect(b.mails.filter((m) => /doesn't work|works again/i.test(m.subject))).toEqual([]);
  // Nothing works at all: that is the whole connection.
  world.answer = (r) => (r.path === '/me' ? answerJson([]) : answerJson({}, 403));
  expect((await b.run(id)).state).toBe('failed');
});

it('one part with a fault is the trouble of the whole connection when the service itself doesn\'t answer', async () => {
  const connector = defineConnector({
    id: 'made-up',
    name: 'Made up',
    group: 'notes',
    fields: [],
    setup: [],
    test: async () => ({ ok: true, message: 'Works.' }),
    async *pull(ctx, cursor) {
      const probe = () => ctx.http.json(`${URL}/me`);
      yield* careful(ctx, cursor, {
        walk: (care, at) => walkMany(ctx, at, ['one', 'two'].map((n) => partOf(care, timeStream(ctx, n, `List ${n}`, { page: async () => ({ items: await ctx.http.json<never[]>(`${URL}/${n}`) }), each: async () => undefined }), probe))),
      });
    },
  });
  const world: World = { now: new Date(0), answer: (r) => (r.path === '/two' ? answerJson({}, 500) : answerJson([])) };
  const b = new Bench({ connector, fields: {} }, world);
  const { id } = await b.connect();
  expect((await b.run(id)).state).toBe('done');
  expect((await b.connection(id)).partError?.part).toBe('List two');
  world.answer = (r) => (r.path === '/one' ? answerJson([]) : answerJson({}, 503));
  b.pass(3_600_000);
  expect((await b.run(id)).state).toBe('failed');
});
