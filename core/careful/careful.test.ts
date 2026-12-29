import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { versionsOf } from '../archive.js';
import { answerFile, answerJson, Bench, type FakeAnswer, type FakeRequest, type World } from '../testkit.js';
import { defineConnector, Problem, type Captured, type Ctx, type Cursor, type Json } from '../contract.js';
import { readCursor } from '../connections.js';
import { sourceKey } from '../item.js';
import { bytesOf, CARE_BYTES, PLACE_BYTES, WALK_BYTES } from '../place.js';
import { ownHost } from './address.js';
import { breaking } from './breaking.test-help.js';
import { Care, careful } from './care.js';
import { sturdy } from './sturdy.js';
import { sweep } from './sweep.js';
import { walkMany, type Stream } from '../many.js';

const DAY = 86_400_000;

/** A made-up service with a list of notes, each with one file. */
class Notes implements World {
  now = new Date();
  notes = new Map<string, { text: string; file?: number; more?: number; page?: number }>();
  /** The page mark that is still good. */
  marks = new Set<string>();
  /** The key ran out: the small question is refused too, and not only a file. */
  out = false;
  perPage = 2;
  answer(r: FakeRequest): FakeAnswer | undefined {
    const [, what, id] = r.path.split('/');
    if (what === 'me') return this.out ? answerJson({}, 401) : answerJson({});
    if (what === 'file' || what === 'more') {
      const status = this.notes.get(id)?.[what] ?? 200;
      return status === 200 ? answerFile(`${what} of ${id}`, 'text/plain') : answerJson({}, status);
    }
    const n = this.notes.get(id);
    if (id) return n ? answerJson({ id, text: n.text }) : answerJson({}, 404);
    const all = [...this.notes].map(([k, v]) => ({ id: k, text: v.text }));
    const from = r.query.page ? Number(r.query.page.split('-')[1]) : 0;
    if (r.query.page && !this.marks.has(r.query.page)) return answerJson({}, 400);
    const next = from + this.perPage < all.length ? `p-${from + this.perPage}` : undefined;
    if (next) this.marks.add(next);
    return answerJson({ notes: all.slice(from, from + this.perPage), next });
  }
}

const connector = defineConnector({
  id: 'notes',
  name: 'Notes',
  group: 'notes',
  fields: [],
  setup: [{ text: 'Nothing.' }],
  test: async () => ({ ok: true, message: 'Works.' }),
  async *pull(ctx, cursor) {
    // With a sign-in: only then a 401 is the fault of the key.
    const http = ctx.http.with({ base: 'https://notes.example.com', headers: { authorization: 'Bearer made-up' } });
    type Note = { id: string; text: string };
    const item = (care: Care, n: Note): Captured => ({
      sourceId: n.id,
      account: 'pat',
      kind: 'message',
      version: n.text,
      sentAt: '2026-01-01T00:00:00Z',
      text: n.text,
      original: { name: 'note.json', type: 'application/json', data: JSON.stringify(n) },
      // A note that begins with "double" has two files.
      attachments: [care.file(n.id, 'file.txt', 'text/plain', () => http.stream(`/file/${n.id}`)), ...(n.text.startsWith('double') ? [care.file(n.id, 'more.txt', 'text/plain', () => http.stream(`/more/${n.id}`))] : [])],
    });
    const get = (id: string) => http.json<Note>(`/notes/${id}`);
    yield* careful(ctx, cursor, {
      probe: () => http.json('/me'),
      walk: (care, at) =>
        sweep<Note>(ctx, care, at, {
          one: 'A note',
          page: async (page) => {
            const r = await http.json<{ notes: Note[]; next?: string }>('/notes', { query: { page } });
            return { items: r.notes, next: r.next };
          },
          id: (n) => n.id,
          mark: (n) => n.text,
          each: async (n) => {
            if (n.text === 'broken') throw new Problem('service', 'This note is broken.', { status: 500 });
            return [item(care, n)];
          },
          left: async (id) => {
            try {
              await get(id);
              return undefined;
            } catch (err) {
              if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
              return { sourceId: id, account: 'pat', kind: 'deletion', version: 'deleted', sentAt: ctx.now().toISOString(), original: { name: 'deletion.json', type: 'application/json', data: '{}' } };
            }
          },
        }),
      again: async (id, care) => item(care, await get(id)),
    });
  },
});

async function begin(texts: Record<string, string>) {
  const world = new Notes();
  for (const [id, text] of Object.entries(texts)) world.notes.set(id, { text });
  const b = new Bench({ connector, fields: {} }, world);
  const { id } = await b.connect();
  const versions = (of: string) => b.items().filter((i) => i.sourceId === of).sort((x, y) => x.versionNumber - y.versionNumber);
  return { b, id, world, versions, error: async () => (await b.connection(id)).lastError?.message, part: async () => (await b.connection(id)).partError?.message, cursor: async () => JSON.stringify([...b.table.rows.values()].find((r) => JSON.stringify(r).includes('"seen"'))) };
}

describe('a file that can\'t be fetched', () => {
  it('stops nothing, is told as a problem of one part, and completes the message when the right is there', async () => {
    const { b, id, world, versions, error, part } = await begin({ a: 'one', b: 'two', c: 'three' });
    world.notes.get('a')!.file = 403;
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 3, parts: 1 });
    expect(await error()).toBeUndefined();
    expect(await part()).toContain('Some files: One file is missing');
    expect(b.items()).toHaveLength(3);
    expect(versions('a')[0].missing?.[0].reason).toContain('tried again once a day until 2027-03-02. It comes by itself once the right is there.');
    world.notes.get('a')!.file = 200;
    b.pass(2 * 3_600_000);
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 1, parts: 0 });
    expect(await part()).toBeUndefined();
    const both = versions('a');
    expect(both.map((i) => i.files.map((f) => f.name))).toEqual([['note.json'], ['note.json', 'file.txt']]);
    // The second copy completes the first one. It is no edit, on the item and in the list of versions.
    expect(both.map((i) => i.kind)).toEqual(['message', 'message']);
    expect(both[1].completes).toBe(both[0].id);
    const shown = (await versionsOf(b.deps, sourceKey('notes', 'pat', 'a'))).versions;
    expect(shown.map((v) => [v.id, v.kind, v.completes ?? false])).toEqual([[both[0].id, 'message', false], [both[1].id, 'message', true]]);
    b.pass(DAY);
    expect(await b.runToEnd(id)).toMatchObject({ stored: 0 });
  });

  it('is no failure, slows nothing down, and says "works again" only when the file is there', async () => {
    const { b, id, world } = await begin({ a: 'one', b: 'two' });
    world.notes.get('a')!.file = 403;
    for (let hour = 0; hour < 60; hour++) {
      expect((await b.run(id)).state).toBe('done');
      const c = await b.connection(id);
      expect(c.failures ?? 0).toBe(0);
      expect(c.lastError).toBeUndefined();
      expect(c.partError?.message).toContain('One file is missing');
      expect(Date.parse(c.nextRunAt) - b.deps.now().getTime()).toBeLessThanOrEqual(15 * 60_000);
      b.pass(3_600_000);
    }
    expect(b.mails.map((m) => m.subject)).toEqual(['Archive Suite: Notes has a problem with one part']);
    world.notes.get('a')!.file = 200;
    b.pass(DAY);
    await b.run(id);
    expect(b.mails.map((m) => m.subject)).toEqual(['Archive Suite: Notes has a problem with one part', 'Archive Suite: Notes works again']);
  });

  it('says what it gives up after two weeks, and then leaves it', async () => {
    const { b, id, world, part } = await begin({ a: 'one', b: 'two' });
    world.notes.get('a')!.file = 409;
    await b.run(id);
    for (let day = 1; day < 14; day++) {
      b.pass(DAY + 60_000);
      await b.run(id);
      expect(await part()).toBeUndefined();
    }
    b.pass(DAY + 60_000);
    await b.run(id);
    expect(await part()).toBe('Files that were given up: One file couldn\'t be fetched in 14 days of trying, and is not asked for any more. The messages they belong to say which.');
    b.requests.length = 0;
    b.pass(DAY);
    await b.run(id);
    expect(b.requests).toEqual(['GET https://notes.example.com/notes']);
    expect(await part()).toContain('given up');
    b.pass(3 * DAY);
    await b.run(id);
    await b.run(id);
    expect(await part()).toBeUndefined();
    expect(b.items()).toHaveLength(2);
  });

  it('waits a year for a missing right, is asked for once a day, and is told all the time', async () => {
    const { b, id, world, part, versions } = await begin({ a: 'one', b: 'two', c: 'three' });
    for (const n of ['a', 'b', 'c']) world.notes.get(n)!.file = 403;
    await b.run(id);
    const asked = (n: string) => b.requests.filter((r) => r.endsWith(`/file/${n}`)).length;
    for (let day = 1; day <= 60; day++) {
      b.pass(DAY + 60_000);
      expect((await b.run(id)).state).toBe('done');
      expect(await part()).toContain('3 files are missing, and fetched by itself once the right is there.');
    }
    expect(asked('a')).toBe(61);
    // The right is there for one, another is gone by now, and the third stays closed.
    world.notes.get('a')!.file = 200;
    world.notes.get('b')!.file = 404;
    b.pass(DAY + 60_000);
    await b.run(id);
    expect(versions('a').map((i) => i.files.length)).toEqual([1, 2]);
    expect(await part()).toContain('One file is missing');
    for (let day = 62; day <= 366; day++) {
      b.pass(DAY + 60_000);
      await b.run(id);
    }
    expect(await part()).toBe('Files that were given up: One file couldn\'t be fetched in 365 days of trying, and is not asked for any more. The messages they belong to say which.');
    expect(asked('b')).toBe(62);
  });

  it('has the days of other files again once the right is there, and something else is in the way', async () => {
    const { b, id, world, part } = await begin({ a: 'one', b: 'two' });
    world.notes.get('a')!.file = 403;
    await b.run(id);
    for (let day = 0; day < 40; day++) {
      if (day === 20) world.notes.get('a')!.file = 409;
      b.pass(DAY + 60_000);
      await b.run(id);
      if (day < 20) expect(await part()).toContain('One file is missing');
      else if (day < 33) expect(await part()).toBeUndefined();
    }
    expect(b.requests.filter((r) => r.endsWith('/file/a')).length).toBe(1 + 20 + 15);
  });

  it('is asked for after the new things, never before them', async () => {
    const { b, id, world } = await begin({ a: 'one', b: 'two' });
    world.notes.get('a')!.file = 403;
    await b.run(id);
    world.notes.set('n', { text: 'new' });
    b.pass(2 * 3_600_000);
    b.requests.length = 0;
    await b.run(id);
    const at = (end: string) => b.requests.findIndex((r) => r.endsWith(end));
    expect(at('/file/n')).toBeGreaterThan(-1);
    expect(at('/notes/a')).toBeGreaterThan(at('/file/n'));
  });

  it('is not the first thing of the next run when a run broke off at it', async () => {
    const { b, id, world, versions } = await begin({ a: 'one', b: 'two' });
    world.notes.get('a')!.file = 403;
    await b.run(id);
    b.pass(2 * 3_600_000);
    b.disturb = (r) => {
      // The whole service is gone just then.
      if (r.path === '/notes/a' || r.path === '/me') throw new Error('made-up crash');
      return undefined;
    };
    expect((await b.run(id)).state).toBe('failed');
    b.disturb = undefined;
    world.notes.get('a')!.file = 200;
    b.requests.length = 0;
    await b.run(id);
    expect(b.requests).toEqual(['GET https://notes.example.com/notes']);
    b.pass(3 * 3_600_000);
    await b.run(id);
    expect(versions('a').map((i) => i.files.length)).toEqual([1, 2]);
  });

  it('is still asked for when the item beside it breaks the run off before a place is saved', async () => {
    const { b, id, world, versions } = await begin({ a: 'one', b: 'two' });
    world.notes.get('a')!.file = 403;
    // The key ran out just then: that stops the run.
    world.notes.get('b')!.file = 401;
    world.out = true;
    expect(await b.run(id)).toMatchObject({ state: 'failed', stored: 1 });
    world.out = false;
    world.notes.get('a')!.file = 200;
    world.notes.get('b')!.file = 200;
    b.pass(DAY);
    await b.runToEnd(id);
    b.pass(DAY);
    await b.runToEnd(id);
    expect(versions('a').map((i) => i.files.length)).toEqual([1, 2]);
    expect(versions('b').map((i) => i.files.length)).toEqual([2]);
  });

  it('stays on the list when the run breaks off while its completion is stored', async () => {
    const { b, id, world, versions } = await begin({ a: 'one', b: 'two' });
    world.notes.get('a')!.file = 403;
    world.notes.get('b')!.file = 403;
    await b.run(id);
    b.pass(2 * 3_600_000);
    world.notes.get('a')!.file = 401;
    world.out = true;
    expect((await b.run(id)).state).toBe('failed');
    world.out = false;
    world.notes.get('a')!.file = 200;
    world.notes.get('b')!.file = 200;
    for (let i = 0; i < 3; i++) {
      b.pass(DAY + 3_600_000);
      await b.runToEnd(id);
    }
    expect(versions('a').map((i) => i.files.length)).toEqual([1, 2]);
    expect(versions('b').map((i) => i.files.length)).toEqual([1, 2]);
  });

  it('is opened only when its turn comes, and not fetched a second time once it is stored', async () => {
    const { b, id, world, versions } = await begin({ d: 'double one', b: 'two' });
    Object.assign(world.notes.get('d')!, { file: 409, more: 409 });
    await b.run(id);
    expect(versions('d')[0].missing?.map((m) => m.name)).toEqual(['file.txt', 'more.txt']);
    // The first file can be had now. The second one still can't.
    world.notes.get('d')!.file = 200;
    b.pass(2 * 3_600_000);
    const stored = () => [...b.archive.all.keys()].filter((k) => k.endsWith('/files/file.txt')).length;
    const before = stored();
    let whenSecondWasAsked = -1;
    b.disturb = (r) => void (r.path === '/more/d' && (whenSecondWasAsked = stored()));
    // What came doesn't wait for the other one.
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 1 });
    expect(versions('d').map((i) => i.files.map((f) => f.name))).toEqual([['note.json'], ['note.json', 'file.txt']]);
    expect(versions('d')[1].missing?.map((m) => m.name)).toEqual(['more.txt']);
    expect(whenSecondWasAsked, 'the first file is in the archive before the second one is opened').toBe(before + 1);
    b.pass(3 * 3_600_000);
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 0 });
    world.notes.get('d')!.more = 200;
    b.requests.length = 0;
    b.pass(9 * 3_600_000);
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 1 });
    expect(b.requests.filter((r) => r.includes('/file/d'))).toEqual([]);
    expect(b.requests.filter((r) => r.includes('/more/d'))).toHaveLength(1);
    expect(versions('d').map((i) => i.files.map((f) => f.name))).toEqual([['note.json'], ['note.json', 'file.txt'], ['note.json', 'file.txt', 'more.txt']]);
    expect(Buffer.from(b.file(versions('d')[2], 'file.txt')!).toString()).toBe('file of d');
  });

  it('doesn\'t hold up another file of its message while it lacks a right', async () => {
    const { b, id, world, versions, part } = await begin({ d: 'double one', b: 'two' });
    Object.assign(world.notes.get('d')!, { file: 409, more: 403 });
    await b.run(id);
    world.notes.get('d')!.file = 200;
    b.pass(DAY);
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 1 });
    // Nothing is stored again and again meanwhile, and nothing that is there is fetched again.
    b.requests.length = 0;
    for (let day = 0; day < 20; day++) {
      b.pass(DAY);
      expect((await b.run(id)).stored).toBe(0);
    }
    expect(b.requests.filter((r) => r.endsWith('/file/d'))).toEqual([]);
    expect(await part()).toContain('One file is missing');
    world.notes.get('d')!.more = 200;
    b.pass(DAY);
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 1 });
    expect(versions('d').map((i) => i.files.map((f) => f.name))).toEqual([['note.json'], ['note.json', 'file.txt'], ['note.json', 'file.txt', 'more.txt']]);
    expect(versions('d').map((i) => [i.kind, (i.missing ?? []).length])).toEqual([['message', 2], ['message', 1], ['message', 0]]);
    expect(await part()).toBeUndefined();
    b.pass(DAY);
    expect((await b.runToEnd(id)).stored).toBe(0);
  });

  it.each(['401', 'a server that is silent'])('is one file in trouble when it alone answers %s, also when its item is asked for again', async (what) => {
    const { b, id, world, versions, error } = await begin({ a: 'one', b: 'two', c: 'three', d: 'four' });
    let closed = ['/file/b'];
    const fetch = b.world.answer.bind(b.world);
    b.world.answer = (r) => {
      if (!closed.includes(r.path)) return fetch(r);
      if (what === '401') return answerJson({}, 401);
      throw new TypeError('fetch failed');
    };
    await b.runToEnd(id);
    expect(await error()).toBeUndefined();
    expect(['a', 'b', 'c', 'd'].map((n) => versions(n)[0].files.length)).toEqual([2, 1, 2, 2]);
    // Now the whole entry is like that, and another one waits behind it.
    world.notes.set('e', { text: 'five', file: 409 });
    b.pass(DAY);
    await b.runToEnd(id);
    closed = ['/notes/b'];
    world.notes.get('e')!.file = 200;
    b.pass(DAY);
    await b.runToEnd(id);
    expect(await error()).toBeUndefined();
    expect(versions('e').at(-1)!.files).toHaveLength(2);
    closed = [];
    b.pass(DAY);
    await b.runToEnd(id);
    expect(versions('b').map((i) => i.files.length)).toEqual([1, 2]);
    expect(world.out).toBe(false);
  });

  it('goes on with the other waiting ones when an entry breaks off each time while it is asked for again', async () => {
    const { b, id, world, versions, error } = await begin({ a: 'one', b: 'two', c: 'three' });
    for (const n of world.notes.values()) n.file = 409;
    await b.runToEnd(id);
    for (const n of world.notes.values()) n.file = 200;
    breaking(b, (path) => path === '/notes/a');
    b.pass(DAY);
    await b.runToEnd(id);
    expect(await error()).toBeUndefined();
    expect(['a', 'b', 'c'].map((n) => versions(n).length)).toEqual([1, 2, 2]);
  });

  it('is told apart from a broken service', async () => {
    const { b, id, world, versions } = await begin({ a: 'one', b: 'two' });
    world.notes.get('a')!.file = 500;
    expect((await b.run(id)).state).toBe('done');
    expect(versions('a')[0].missing).toHaveLength(1);

    const other = await begin({ a: 'one', b: 'two' });
    other.world.notes.get('a')!.file = 500;
    other.b.disturb = (r) => (r.path === '/me' ? answerJson({}, 503) : undefined);
    expect((await other.b.run(other.id)).state).toBe('failed');
    expect(other.versions('a')).toHaveLength(0);
  });

  it('and so is a whole entry, at its first fault: one part is told as a problem only while the service works', async () => {
    const { b, id, part, error } = await begin({ a: 'one', b: 'broken' });
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 1, parts: 1 });
    expect(await part()).toContain('This note is broken.');
    expect(await error()).toBeUndefined();

    const other = await begin({ a: 'one', b: 'broken' });
    other.b.disturb = (r) => (r.path === '/me' ? answerJson({}, 503) : undefined);
    expect((await other.b.run(other.id)).state).toBe('failed');
    expect(await other.part()).toBeUndefined();
    expect(await other.error()).toContain('503');
  });

  it.each([403, 404])('stays one thing in trouble when the probe itself is refused: %s', async (status) => {
    const { b, id, world, versions, part } = await begin({ a: 'one', b: 'broken', c: 'three', d: 'four' });
    const cut = breaking(b, (path) => path === '/file/c');
    world.notes.get('a')!.file = 500;
    b.disturb = (r) => (r.path === '/me' ? answerJson({}, status) : undefined);
    // A file with a fault, an entry with one, and a file that breaks off in the middle.
    expect(await b.runToEnd(id)).toMatchObject({ stored: 3 });
    expect(await part()).toContain('This note is broken.');
    expect(cut.times).toBe(3);
    expect(versions('d')[0].files).toHaveLength(2);
    // And one that can't be asked for again.
    world.notes.get('a')!.file = 200;
    cut.when = () => false;
    b.disturb = (r) => (r.path === '/me' ? answerJson({}, status) : r.path === '/notes/a' ? answerJson({}, 500) : undefined);
    b.pass(DAY);
    await b.runToEnd(id);
    expect(versions('a')).toHaveLength(1);
    expect(versions('c').at(-1)!.files).toHaveLength(2);
  });

  it.each([401, 429, 503])('counts as the whole service when the probe says %s', async (status) => {
    const { b, id, world, versions } = await begin({ a: 'one', b: 'two' });
    world.notes.get('a')!.file = 500;
    b.disturb = (r) => (r.path === '/me' ? answerJson({}, status, status === 429 ? { 'retry-after': '7200' } : {}) : undefined);
    expect((await b.run(id)).state).toBe(status === 429 ? 'pause' : 'failed');
    expect(versions('a')).toHaveLength(0);
  });

  it('without a probe, three faults in a row count as the whole service', async () => {
    const told: string[] = [];
    const care = new Care({ now: () => new Date(), problemWith: (part: string) => void told.push(part) } as unknown as Ctx, null);
    const fault = new Problem('service', 'A fault.', { status: 500 });
    await care.only('1', 'One', fault);
    await care.only('2', 'Two', fault);
    care.works('3');
    await care.only('4', 'Four', fault);
    await care.only('5', 'Five', fault);
    await expect(care.only('6', 'Six', fault)).rejects.toBe(fault);
    expect(told).toEqual(['One', 'Two', 'Four', 'Five']);
  });

  it('is not asked for again when it is really gone', async () => {
    const { b, id, world, versions } = await begin({ a: 'one' });
    world.notes.get('a')!.file = 404;
    expect((await b.run(id)).state).toBe('done');
    expect(versions('a')[0].missing).toHaveLength(1);
    b.requests.length = 0;
    b.pass(DAY);
    await b.run(id);
    expect(b.requests).toHaveLength(1);
  });

  it('holds up nothing when there are far too many, and all of them come', async () => {
    const { b, id, world, error } = await begin(Object.fromEntries(Array.from({ length: 420 }, (_x, i) => [`n${i}`, 'x'])));
    for (const n of world.notes.values()) n.file = 403;
    await b.runToEnd(id);
    expect(await error()).toBeUndefined();
    expect(b.items()).toHaveLength(420);
    for (const n of world.notes.values()) n.file = 200;
    b.pass(DAY);
    for (let i = 0; i < 10; i++) {
      await b.run(id);
      b.pass(DAY);
    }
    expect(new Set(b.items().filter((i) => i.files.length === 2).map((i) => i.sourceId)).size).toBe(420);
  });
});

describe('a file whose connection breaks off in the middle each time', () => {
  const texts = { a: 'one', b: 'two', c: 'three', d: 'four', e: 'five' };

  it('stops nothing, is tried again for its days, and is then told as given up', async () => {
    const { b, id, versions, part } = await begin(texts);
    const cut = breaking(b, (path) => path === '/file/c');
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 5, parts: 0 });
    expect(cut.times).toBe(3);
    expect(versions('c')[0]).toMatchObject({ files: [{ name: 'note.json' }], missing: [{ name: 'file.txt', reason: 'This file couldn\'t be fetched, and is tried again until 2026-03-16. The connection broke off while a file was being fetched.' }] });
    expect(['a', 'b', 'd', 'e'].map((n) => versions(n)[0].files.length)).toEqual([2, 2, 2, 2]);
    for (let day = 1; day < 14; day++) {
      b.pass(DAY + 60_000);
      expect((await b.run(id)).state).toBe('done');
      expect(await part()).toBeUndefined();
    }
    b.pass(DAY + 60_000);
    expect((await b.run(id)).state).toBe('done');
    expect(await part()).toBe('Files that were given up: One file couldn\'t be fetched in 14 days of trying, and is not asked for any more. The messages they belong to say which.');
    expect((await b.connection(id)).failures ?? 0).toBe(0);
    const before = cut.times;
    for (let day = 0; day < 5; day++) {
      b.pass(DAY + 60_000);
      await b.run(id);
    }
    expect(cut.times).toBe(before);
    expect(versions('c')).toHaveLength(1);
  });

  it('may also change each time it is read, and is then the trouble of this file too', async () => {
    const { b, id, versions, part } = await begin(texts);
    const deps = b.deps as { fetch: typeof fetch };
    const own = deps.fetch;
    let n = 0;
    // It breaks off, and begins with something else the next time.
    deps.fetch = async (address, init) => {
      const r = await own(address, init);
      if (!String(address).endsWith('/file/c')) return r;
      const begin = Buffer.from(`state ${++n} of a file`);
      return new Response(new ReadableStream({ start: (c) => c.enqueue(begin), pull: (c) => c.error(new Error('socket')) }), { status: 200, headers: r.headers });
    };
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 5, parts: 0 });
    expect(versions('c')[0].missing?.[0].reason).toBe('This file couldn\'t be fetched, and is tried again until 2026-03-16. A file changed while it was being fetched.');
    expect(n).toBeGreaterThan(1);
    deps.fetch = own;
    b.pass(2 * 3_600_000);
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 1 });
    expect(await part()).toBeUndefined();
    expect(versions('c').map((i) => i.files.length)).toEqual([1, 2]);
  });

  it('completes its message when it comes after all', async () => {
    const { b, id, versions } = await begin(texts);
    const cut = breaking(b, (path) => path === '/file/c');
    await b.run(id);
    cut.when = () => false;
    b.pass(2 * 3_600_000);
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 1 });
    expect(versions('c').map((i) => i.files.length)).toEqual([1, 2]);
    expect(Buffer.from(b.file(versions('c')[1], 'file.txt')!).toString()).toBe('file of c');
  });

  it('is no longer told as missing a right when the right is there, and ends after its days', async () => {
    const { b, id, world, part } = await begin(texts);
    world.notes.get('c')!.file = 403;
    await b.run(id);
    expect(await part()).toContain('once the right is there');
    world.notes.get('c')!.file = 200;
    const cut = breaking(b, (path) => path === '/file/c');
    // Its days begin when the right is there.
    for (let day = 0; day < 14; day++) {
      b.pass(DAY + 60_000);
      expect((await b.run(id)).state).toBe('done');
      expect(await part()).toBeUndefined();
    }
    b.pass(DAY + 60_000);
    await b.run(id);
    expect(await part()).toContain('given up');
    const before = cut.times;
    b.pass(5 * DAY);
    await b.run(id);
    expect(cut.times).toBe(before);
  });

  it('counts as the whole service when that is down too, and nothing is passed over', async () => {
    const { b, id, versions, error } = await begin(texts);
    const cut = breaking(b, (path) => path.startsWith('/file/'));
    b.disturb = (r) => (r.path === '/me' ? answerJson({}, 503) : undefined);
    expect((await b.run(id)).state).toBe('failed');
    expect(await error()).toContain('503');
    expect(b.items()).toHaveLength(0);
    cut.when = () => false;
    b.disturb = undefined;
    b.pass(DAY);
    await b.runToEnd(id);
    expect(Object.keys(texts).map((n) => versions(n).map((i) => i.files.length))).toEqual([[2], [2], [2], [2], [2]]);
  });

  it('takes nothing from the other files of its message', async () => {
    const { b, id, versions } = await begin({ d: 'double one', b: 'two' });
    const cut = breaking(b, (path) => path === '/more/d');
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 2 });
    expect(versions('d')[0]).toMatchObject({ files: [{ name: 'note.json' }, { name: 'file.txt' }], missing: [{ name: 'more.txt' }] });
    cut.when = () => false;
    b.pass(2 * 3_600_000);
    await b.run(id);
    expect(versions('d').map((i) => i.files.length)).toEqual([2, 3]);
  });

  it('holds up nothing when it is so with all files and there is no room for more', async () => {
    const { b, id, versions, error } = await begin(Object.fromEntries(Array.from({ length: 410 }, (_x, i) => [`n${i}`, 'x'])));
    const cut = breaking(b, (path) => path.startsWith('/file/'));
    await b.runToEnd(id);
    expect(await error()).toBeUndefined();
    expect(b.items()).toHaveLength(410);
    cut.when = () => false;
    for (let i = 0; i < 10; i++) {
      b.pass(DAY);
      await b.runToEnd(id);
    }
    expect(Array.from({ length: 410 }, (_x, i) => versions(`n${i}`).at(-1)?.files.length)).toEqual(Array(410).fill(2));
  });
});

describe('a list of waiting files that is full', () => {
  const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_x, i) => [`n${i}`, 'x']));

  it('doesn\'t stop the copy when one more file always fails, and says so with the true reason', async () => {
    const { b, id, world, error, part, versions } = await begin({ ...many(400), broken: 'x', last: 'x' });
    for (const [k, n] of world.notes) if (k.startsWith('n')) n.file = 409;
    world.notes.get('broken')!.file = 500;
    await b.runToEnd(id);
    expect(await error()).toBeUndefined();
    expect(b.items()).toHaveLength(402);
    expect(versions('broken')[0].missing?.[0].reason).toMatch(/is full\. It is tried again as soon as there is room\. .*500/);
    expect(versions('last')[0].missing).toBeUndefined();
    expect(await part()).toBe('Files that wait for room: The list of files that are tried again is full. One more file is missing, and asked for by themselves as soon as there is room. Everything new is copied as usual.');
    for (const n of world.notes.values()) n.file = 200;
    b.pass(DAY);
    await b.runToEnd(id);
    expect(b.items().filter((i) => i.files.length === 2)).toHaveLength(402);
    expect(await part()).toBeUndefined();
  });

  it('doesn\'t stop the copy when files are refused one by one while others come', async () => {
    const { b, id, world, error } = await begin(many(900));
    [...world.notes.values()].forEach((n, i) => (n.file = i % 2 ? 403 : 200));
    await b.runToEnd(id);
    expect(await error()).toBeUndefined();
    expect(b.items()).toHaveLength(900);
  });

  it('goes before the walk, with fifty tries at most', async () => {
    const { b, id, world } = await begin(many(400));
    for (const n of world.notes.values()) n.file = 409;
    await b.runToEnd(id);
    b.requests.length = 0;
    b.pass(12 * 3_600_000);
    await b.run(id);
    const asked = b.requests.map((r) => new URL(r.slice(4)).pathname);
    const walk = asked.indexOf('/notes');
    const before = asked.slice(0, walk).filter((p) => p.startsWith('/notes/'));
    expect(before).toHaveLength(50);
  });

  it('asks for hundreds of files in turns, tells how many wait, and copies what is new meanwhile', { timeout: 120_000 }, async () => {
    const { b, id, world, error, part, versions } = await begin(many(700));
    world.perPage = 500;
    for (const n of world.notes.values()) n.file = 409;
    await b.runToEnd(id);
    expect(b.items()).toHaveLength(700);
    expect(await part()).toContain('300 more files are missing');
    const asked = () => new Set(b.requests.filter((r) => r.includes('/file/')).map((r) => r.split('/').at(-1)));
    b.requests.length = 0;
    // Each one has its fourteen days, and is told as given up after them.
    for (let day = 0; day < 50; day++) {
      if (day % 5 === 0) world.notes.set(`new${day}`, { text: 'x' });
      b.pass(DAY);
      await b.runToEnd(id);
      expect(await error()).toBeUndefined();
      if (day % 5 === 0) expect(versions(`new${day}`)[0].files).toHaveLength(2);
    }
    expect([...asked()].filter((n) => n!.startsWith('n') && !n!.startsWith('new'))).toHaveLength(700);
    for (let day = 0; day < 6; day++) {
      b.pass(DAY);
      await b.runToEnd(id);
    }
    expect(await part()).toBeUndefined();
    expect(JSON.stringify([...b.table.rows.values()].find((r) => r.sk === 'CURSOR'))).not.toContain('behind');
    expect(b.items().filter((i) => i.completes)).toEqual([]);
  });

  it('keeps half of its room for faults that pass while very many files lack a right', { timeout: 120_000 }, async () => {
    const { b, id, world, error, part, versions } = await begin(many(700));
    world.perPage = 500;
    for (const n of world.notes.values()) n.file = 403;
    await b.runToEnd(id);
    expect(await part()).toMatch(/^Some files: At least 200 files are missing/);
    b.requests.length = 0;
    for (let i = 0; i < 90; i++) world.notes.set(`new${i}`, { text: 'x', file: 500 });
    for (let hour = 0; hour < 6; hour++) {
      b.pass(3_600_000);
      await b.runToEnd(id);
    }
    for (let i = 0; i < 90; i++) world.notes.get(`new${i}`)!.file = 200;
    b.pass(DAY);
    await b.runToEnd(id);
    expect(await error()).toBeUndefined();
    for (let i = 0; i < 90; i++) expect(versions(`new${i}`).map((v) => v.files.length)).toEqual([1, 2]);
    expect(b.requests.some((r) => r.endsWith('/file/n699')), 'what is beyond the half isn\'t asked for all the time').toBe(false);
  });

  it('makes room when a right is lost for files that filled the whole list, and forgets none of them', { timeout: 120_000 }, async () => {
    const { b, id, world, versions } = await begin(many(400));
    world.perPage = 100;
    for (const n of world.notes.values()) n.file = 409;
    await b.runToEnd(id);
    for (const n of world.notes.values()) n.file = 403;
    b.pass(DAY);
    await b.runToEnd(id);
    for (let i = 0; i < 120; i++) world.notes.set(`new${i}`, { text: 'x', file: 500 });
    b.pass(3_600_000);
    await b.runToEnd(id);
    for (let i = 0; i < 120; i++) world.notes.get(`new${i}`)!.file = 200;
    b.pass(DAY);
    await b.runToEnd(id);
    for (let i = 0; i < 120; i++) expect(versions(`new${i}`).map((v) => v.files.length)).toEqual([1, 2]);
    for (const n of world.notes.values()) n.file = 200;
    for (let day = 0; day < 4; day++) {
      b.pass(DAY);
      await b.runToEnd(id);
    }
    expect(b.items().filter((i) => i.files.length === 2)).toHaveLength(520);
    expect(b.items()).toHaveLength(1040);
  });

  it('fetches all of them once the right is there, also those that found no room', { timeout: 120_000 }, async () => {
    const { b, id, world, part } = await begin(many(700));
    world.perPage = 500;
    for (const n of world.notes.values()) n.file = 403;
    await b.runToEnd(id);
    for (let day = 0; day < 30; day++) {
      b.pass(DAY);
      await b.runToEnd(id);
    }
    for (const n of world.notes.values()) n.file = 200;
    for (let day = 0; day < 4; day++) {
      b.pass(DAY);
      await b.runToEnd(id);
    }
    expect(new Set(b.items().filter((i) => i.files.length === 2).map((i) => i.sourceId)).size).toBe(700);
    expect(b.items()).toHaveLength(1400);
    expect(await part()).toBeUndefined();
  });
});

describe('a walk that breaks off', () => {
  /** The walk stores one message with a file that isn't there yet, and then stops with this error. */
  const breaking = async (stop: Problem) => {
    const world = new Notes();
    world.notes.set('a', { text: 'one', file: 409 });
    const mine = defineConnector({
      ...connector,
      async *pull(ctx, cursor) {
        const http = ctx.http.with({ base: 'https://notes.example.com' });
        const item = (care: Care): Captured => ({ sourceId: 'a', account: 'pat', kind: 'message', version: '1', original: { name: 'note.json', type: 'application/json', data: '{}' }, attachments: [care.file('a', 'file.txt', 'text/plain', () => http.stream('/file/a'))] });
        yield* careful(ctx, cursor, {
          probe: () => http.json('/me'),
          walk: async function* (care) {
            if (!(await ctx.known({ sourceId: 'a', account: 'pat', version: '1' }))) yield item(care);
            throw stop;
          },
          again: async (_id, care) => item(care),
        });
      },
    });
    const b = new Bench({ connector: mine, fields: {} }, world);
    return { b, world, id: (await b.connect()).id, files: () => b.items().flatMap((i) => i.files.map((f) => f.name)).filter((n) => n === 'file.txt').length };
  };

  it('still gives waiting files their turn, and says what stopped it', async () => {
    const { b, world, id, files } = await breaking(new Problem('service', 'The list is broken.', { status: 500 }));
    expect((await b.run(id)).state).toBe('failed');
    world.notes.get('a')!.file = 200;
    b.pass(2 * 3_600_000);
    expect((await b.run(id)).state).toBe('failed');
    expect(files()).toBe(1);
    expect((await b.connection(id)).lastError?.message).toBe('The list is broken.');
  });

  it('forgets no file, also when the service asks for a pause every time', async () => {
    const { b, world, id, files } = await breaking(new Problem('limit', 'A pause.'));
    expect((await b.run(id)).state).toBe('pause');
    world.notes.get('a')!.file = 200;
    b.pass(DAY + 2 * 3_600_000);
    await b.run(id);
    expect(files()).toBe(1);
  });
});

describe('the place after a break', () => {
  const at = async (b: Bench<Notes>, id: string) => (await readCursor(b.deps, id)) as { cursor: { at: Json; open?: boolean }; done?: boolean } | undefined;
  /** A walk with one cursor that it changes itself. The second message can't be stored: the key ran out just then. */
  const stepping = async (o: { readonly walk?: (item: (id: string) => Captured, before: Json) => AsyncGenerator<Captured | Cursor> } = {}) => {
    const world = new Notes();
    for (const id of ['a', 'b', 'c']) world.notes.set(id, { text: id });
    const mine = defineConnector({
      ...connector,
      async *pull(ctx, cursor) {
        const http = ctx.http.with({ base: 'https://notes.example.com', headers: { authorization: 'Bearer made-up' } });
        const item = (care: Care, id: string): Captured => ({ sourceId: id, account: 'pat', kind: 'message', version: '1', original: { name: 'note.json', type: 'application/json', data: '{}' }, attachments: [care.file(id, 'file.txt', 'text/plain', () => http.stream(`/file/${id}`))] });
        yield* careful(ctx, cursor, {
          probe: () => http.json('/me'),
          walk: async function* (care, before) {
            if (o.walk) return yield* o.walk((id) => item(care, id), before);
            const s = (before ?? { next: 0 }) as { next: number };
            for (; s.next < 3; ) {
              const id = 'abc'[s.next];
              s.next += 1;
              yield item(care, id);
              yield { cursor: s, done: s.next === 3 };
            }
          },
          again: async (id, care) => item(care, id),
        });
      },
    });
    const b = new Bench({ connector: mine, fields: {} }, world);
    return { b, world, id: (await b.connect()).id };
  };

  it('is the last one that was sure, also when the walk writes on in its own cursor', async () => {
    const { b, world, id } = await stepping();
    world.notes.get('b')!.file = 401;
    world.out = true;
    expect((await b.run(id)).state).toBe('failed');
    expect(await at(b, id)).toMatchObject({ cursor: { at: { next: 1 }, open: true }, done: false });
    world.out = false;
    world.notes.get('b')!.file = 200;
    b.pass(DAY);
    await b.runToEnd(id);
    expect(b.items().map((i) => i.sourceId).sort()).toEqual(['a', 'b', 'c']);
  });

  it('is the end when a walk has nothing and only files were tried before it', async () => {
    const { b, world, id } = await stepping({
      walk: async function* (item, before) {
        if (before) return;
        yield item('a');
        yield { cursor: { next: 1 }, done: true };
      },
    });
    world.notes.get('a')!.file = 409;
    expect((await b.run(id)).state).toBe('done');
    b.pass(3 * DAY);
    // The file waits more than a day too long, so it goes before the walk.
    b.requests.length = 0;
    expect((await b.run(id)).state).toBe('done');
    expect(b.requests.some((r) => r.endsWith('/file/a'))).toBe(true);
  });

  it('is saved too when a walk gives a message and no place behind it, so its file is not forgotten', async () => {
    const { b, world, id } = await stepping({ walk: async function* (item, before) { if (!before) yield item('a'); } });
    world.notes.get('a')!.file = 409;
    expect((await b.run(id)).state).toBe('done');
    world.notes.get('a')!.file = 200;
    b.pass(DAY);
    await b.runToEnd(id);
    expect(b.items().flatMap((i) => i.files).filter((f) => f.name === 'file.txt')).toHaveLength(1);
  });
});

describe('a full list', () => {
  it('goes on when a page mark ran out', async () => {
    const { b, id, world } = await begin({ a: '1', b: '2', c: '3', d: '4', e: '5' });
    b.requestMs = 9000;
    expect((await b.run(id, 60_000)).state).toBe('more');
    world.marks.clear();
    b.requestMs = 40;
    await b.runToEnd(id);
    expect(b.items()).toHaveLength(5);
  });

  it('loses nothing when an entry is deleted while it reads', async () => {
    const { b, id, world, versions } = await begin({ a: '1', b: '2', c: '3', d: '4', e: '5' });
    await b.runToEnd(id);
    world.notes.set('f', { text: '6' });
    b.pass(DAY);
    // "a" goes between the first and the second page: "c" slips to the first page and isn't seen.
    b.disturb = (r) => void (r.query.page === 'p-2' && world.notes.delete('a'));
    await b.runToEnd(id);
    b.disturb = undefined;
    b.pass(DAY);
    await b.runToEnd(id);
    expect(versions('a').map((i) => i.kind)).toEqual(['message', 'deletion']);
    expect(versions('c').map((i) => i.kind)).toEqual(['message']);
    expect(versions('f')).toHaveLength(1);
    b.pass(DAY);
    expect((await b.runToEnd(id)).stored).toBe(0);
  });

  it('takes new entries first while the first copy still runs', async () => {
    const texts = Object.fromEntries(Array.from({ length: 12 }, (_x, i) => [`n${i}`, 'x']));
    const { b, id, world } = await begin(texts);
    b.requestMs = 9000;
    await b.run(id, 60_000);
    await b.run(id, 60_000);
    world.notes = new Map([['new', { text: 'n' }], ...world.notes]);
    b.requests.length = 0;
    await b.run(id, 60_000);
    expect(b.requests.findIndex((r) => r.includes('/file/new'))).toBeLessThan(3);
    b.requestMs = 40;
    await b.runToEnd(id);
    expect(b.items()).toHaveLength(13);
  });

  it('isn\'t stopped by one broken entry, and says so as long as it is broken', async () => {
    const { b, id, world, error, part, versions } = await begin({ a: 'broken', b: '2', c: '3' });
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 2, parts: 1 });
    expect(await error()).toBeUndefined();
    expect(await part()).toBe('A note: This note is broken.');
    b.pass(3 * DAY);
    expect((await b.run(id)).state).toBe('done');
    expect(await part()).toBe('A note: This note is broken.');
    world.notes.get('a')!.text = 'good';
    b.pass(DAY);
    await b.run(id);
    expect(versions('a')).toHaveLength(1);
    expect(await part()).toBeUndefined();
  });

  it('fails as a whole when nothing at all works', async () => {
    const { b, id, error } = await begin({ a: 'broken', b: 'broken' });
    b.disturb = (r) => (r.path === '/notes' ? answerJson({ notes: [{ id: 'a', text: 'broken' }, { id: 'b', text: 'broken' }] }) : undefined);
    const only = defineConnector({
      ...connector,
      id: 'notes',
      async *pull(ctx, cursor) {
        yield* careful(ctx, cursor, {
          walk: async function* (care) {
            await care.only('one', 'The first table', new Problem('permission', 'No right.'));
            await care.only('two', 'The second table', new Problem('permission', 'No right.'));
            yield { cursor: null, done: true };
          },
        });
      },
    });
    const other = new Bench({ connector: only, fields: {} }, new Notes());
    const c = await other.connect();
    expect((await other.run(c.id)).state).toBe('failed');
    expect((await other.connection(c.id)).lastError?.message).toBe('The first table: No right.');
    expect((await b.run(id)).state).toBe('done');
    expect(await error()).toBeUndefined();
  });
});

describe('one part of many', () => {
  it('that is refused is no trouble of the whole connection when the others only have nothing new', async () => {
    const told: string[] = [];
    const ctx = { now: () => new Date('2026-03-02T12:00:00Z'), timeLeft: () => 600_000, problemWith: (part: string) => void told.push(part) } as unknown as Ctx;
    const quiet = (key: string): Stream => ({ key, name: key, async *walk() { yield { cursor: 1, done: true }; } });
    const refused: Stream = { key: 'closed', name: 'closed', async *walk() { throw new Problem('permission', 'No right to this one.', { status: 403 }); } };
    const read = async (streams: Stream[]) => {
      for await (const x of careful(ctx, null, { probe: async () => 0, walk: (care, at) => walkMany(ctx, at, streams.map((s) => care.part(s))) })) if ('cursor' in x) void x.cursor;
    };
    await read([quiet('one'), refused, quiet('two')]);
    await read([refused, quiet('one')]);
    expect(told).toEqual(['closed', 'closed']);
    await expect(read([refused])).rejects.toThrow('No right to this one.');
  });
});

describe('the list of what is tried again', () => {
  const t = Date.parse('2026-03-02T12:00:00Z');
  const hand = (told: string[] = []) => ({ now: () => new Date(t), timeLeft: () => 600_000, problemWith: (part: string, p: Error) => void told.push(`${part}: ${p.message}`) }) as unknown as Ctx;
  const item = (id: string): Captured => ({ sourceId: id, account: 'pat', kind: 'message', original: { name: 'm.txt', type: 'text/plain', data: id } });

  it('never takes more than its part of the saved place, and says what it has no room for', () => {
    const told: string[] = [];
    const care = new Care(hand(told), null);
    let refused = 0;
    for (let i = 0; i < 3000; i++) if (!care.later(`thing-${i}-${'x'.repeat(40)}`)) refused += 1;
    expect(refused).toBeGreaterThan(0);
    expect(bytesOf(care.place())).toBeLessThanOrEqual(CARE_BYTES);
    care.tell();
    expect(told).toEqual([`Things to look at again: The list of things to look at again was full. ${refused} things that may get more later are not looked at again.`]);
    // The walk and the list together always fit into one saved place.
    expect(bytesOf({ at: 'x'.repeat(WALK_BYTES - 2), care: 'y'.repeat(CARE_BYTES - 2), open: true })).toBeLessThanOrEqual(PLACE_BYTES);
  });

  /** A list with one message on it, whose file was refused. */
  const waiting = async () => {
    const care = new Care({ ...hand(), http: undefined } as unknown as Ctx, null, { probe: async () => undefined });
    let good = false;
    const message = (): Captured => ({
      ...item('m'),
      completes: true,
      attachments: [care.file('m', 'plan.pdf', undefined, async () => {
        if (!good) throw new Problem('service', 'Not now.', { status: 409 });
        return new Uint8Array(3);
      })],
    });
    const first = message();
    await expect((first.attachments![0].data as () => Promise<unknown>)()).rejects.toMatchObject({ kind: 'gone' });
    care.kept(first, 'stored');
    const on = (place: Json) => Object.keys((place as { again?: object } | null)?.again ?? {});
    expect(on(care.place())).toEqual(['m']);
    return { care, message, on, comes: () => void (good = true) };
  };

  it('holds a message that is whole now, but not stored since the last place, when the run breaks off', async () => {
    const { care, message, on, comes } = await waiting();
    comes();
    const whole = message();
    await (whole.attachments![0].data as () => Promise<unknown>)();
    care.done('m');
    // It was given out, and the run broke off before it was stored. That another copy was stored before doesn't count.
    expect(on(care.asItIs())).toEqual(['m']);
    care.kept(whole, 'stored');
    expect(on(care.asItIs())).toEqual([]);
  });

  it('lets a message go that the archive has as a whole already, without a look at its files', async () => {
    const { care, on } = await waiting();
    const next = new Care({ ...hand(), http: undefined } as unknown as Ctx, care.asItIs(), { probe: async () => undefined });
    const file = next.file('m', 'plan.pdf', undefined, async () => new Uint8Array(3));
    next.kept({ ...item('m'), attachments: [file] }, 'known');
    expect(on(next.place())).toEqual(['m']);
    next.kept({ ...item('m'), completes: true, attachments: [file] }, 'known');
    expect(on(next.place())).toEqual([]);
  });

  it('has no more room when the numbers are long, although fewer than 400 files wait', async () => {
    const told: string[] = [];
    const care = new Care({ ...hand(told), http: undefined } as unknown as Ctx, null, { probe: async () => undefined });
    const no = () => Promise.reject(new Problem('service', 'Not now.', { status: 409 }));
    const id = (i: number) => `/chats/19:${String(i).padStart(4, '0')}${'x'.repeat(120)}@thread.v2/messages/1772359200001`;
    let i = 0;
    for (; care.hasRoom(id(i)); i++) await expect((care.file(id(i), 'f', undefined, no).data as () => Promise<unknown>)()).rejects.toThrow('tried again until 2026-03-16');
    expect(i).toBeGreaterThan(100);
    expect(i).toBeLessThan(400);
    expect(care.urgent).toBe(true);
    await expect((care.file(id(i), 'f', undefined, no).data as () => Promise<unknown>)()).rejects.toThrow('no room to try it again');
    care.tell();
    expect(told).toEqual(['Files that were given up: One file couldn\'t be fetched while the list of waiting files was full, so there was no room to try it again. The messages they belong to say which.']);
  });

  it('refuses a walk that wants more room than there is, in plain words', async () => {
    const walk = async function* () {
      yield { cursor: 'x'.repeat(WALK_BYTES) as Json };
    };
    const read = async () => {
      for await (const x of careful(hand(), null, { walk })) void ('cursor' in x && x.cursor);
    };
    await expect(read()).rejects.toThrow('This is too much for one connection.');
  });

  it.each([
    [2, 'in 2 days of trying'],
    [0, 'in less than a day of trying'],
  ])('says for how long a file was really tried: %i days', async (days, text) => {
    const told: string[] = [];
    const care = new Care(hand(told), { again: { a: { until: t + (2 - days) * DAY, days: 2, next: t, tries: 3, why: 'file' } } } as unknown as Json);
    for await (const x of care.again(() => Promise.reject(new Problem('gone', 'Gone.')))) void x;
    care.tell();
    expect(told).toEqual([`Files that were given up: One file couldn't be fetched ${text}, and is not asked for any more. The messages they belong to say which.`]);
  });

  it('takes many things for one number one by one, with a place after each hundred', async () => {
    const care = new Care(hand(), { again: { box: { until: t + DAY, next: t - 1, tries: 0 } } } as unknown as Json);
    let made = 0;
    const seen: string[] = [];
    const many = async function* () {
      for (let i = 0; i < 250; i++) {
        made += 1;
        yield item(`n${i}`);
      }
    };
    for await (const x of care.again(() => many())) {
      if (x !== 'place') continue;
      seen.push(`place after ${made}`);
      care.place();
    }
    expect(seen).toEqual(['place after 0', 'place after 100', 'place after 200', 'place after 250']);
    expect(care.waits('box')).toBe(false);
  });

  it('tries nothing again when the run has little time left', async () => {
    const ctx = { ...hand(), timeLeft: () => 60_000 } as unknown as Ctx;
    const care = new Care(ctx, { again: { a: { until: t + DAY, next: t - 1, tries: 0 } } } as unknown as Json);
    let asked = 0;
    for await (const x of care.again(async () => void (asked += 1))) void x;
    expect(asked).toBe(0);
    expect(care.waits('a')).toBe(true);
  });
});

describe('a large file', () => {
  const content = Buffer.from(Array.from({ length: 5000 }, (_x, i) => i % 251));
  const parts = async function* (data: Uint8Array, breakAt = Infinity) {
    for (let i = 0; i < data.length; i += 700) {
      if (i >= breakAt) throw new TypeError('terminated');
      yield data.subarray(i, i + 700);
    }
  };
  const read = async (b: Uint8Array | AsyncIterable<Uint8Array>) => {
    const h = createHash('sha256');
    for await (const p of b instanceof Uint8Array ? [b] : b) h.update(p);
    return h.digest('hex');
  };
  const right = createHash('sha256').update(content).digest('hex');

  it('goes on after the connection broke off', async () => {
    let n = 0;
    expect(await read(await sturdy(async () => parts(content, ++n < 3 ? 1500 * n : Infinity)))).toBe(right);
    expect(n).toBe(3);
  });
  it('is given back to the next run when it breaks each time, or changes', async () => {
    await expect(read(await sturdy(async () => parts(content, 1500)))).rejects.toMatchObject({ kind: 'network' });
    let n = 0;
    await expect(read(await sturdy(async () => (n++ ? parts(Buffer.alloc(5000)) : parts(content, 1500))))).rejects.toMatchObject({ kind: 'network' });
  });
  it('is not begun again when the run has no time left for it, and waits a little before it is', async () => {
    let now = 0;
    const waits: number[] = [];
    const ctx = (left: number) => ({ now: () => new Date(now), timeLeft: () => left - now, wait: async (ms: number) => void waits.push(ms) });
    let n = 0;
    // Each try takes five minutes and breaks off.
    const slow = async () => {
      n += 1;
      now += 300_000;
      return parts(content, 1500);
    };
    await expect(read(await sturdy(slow, undefined, ctx(3_600_000)))).rejects.toMatchObject({ kind: 'network' });
    expect([n, waits]).toEqual([3, [2000, 10_000]]);
    n = now = 0;
    const late = async () => {
      n += 1;
      return (async function* () {
        yield content.subarray(0, 700);
        now += 300_000;
        throw new TypeError('terminated');
      })();
    };
    await expect(read(await sturdy(late, undefined, ctx(600_000)))).rejects.toMatchObject({ kind: 'network' });
    expect(n).toBe(1);
  });
  it('is asked for once more when it is shorter than the service says', async () => {
    let n = 0;
    expect(await read(await sturdy(async () => parts(n++ ? content : content.subarray(0, 2000)), 5000))).toBe(right);
    expect(await read(await sturdy(async () => parts(content), 5001))).toBe(right);
  });
});

it('takes only addresses of the service itself', () => {
  const o = { end: '.crm.example', example: 'https://garden.crm.example' };
  for (const good of ['garden.crm.example', 'https://garden.crm.example/start?x=1', ' HTTPS://Garden.CRM.example ']) expect(ownHost(good, o)).toBe('garden.crm.example');
  for (const bad of ['', 'http://garden.crm.example', 'https://crm.example', 'https://garden.crm.example.evil.test', 'https://evil.test/#.crm.example', 'https://a:b@garden.crm.example', 'https://garden.crm.example:8443', '10.0.0.1', 'https://.crm.example']) expect(() => ownHost(bad, o)).toThrow('not an address');
});

