/** Files and webhook requests in trouble: nothing else waits for them, and nothing is given up without a word. */
import { describe, expect, it } from 'vitest';
import { isStored, keep, readItem, versionsOf } from './archive.js';
import { LATER, WITHOUT_IT } from './careful/sturdy.js';
import { Problem, type Captured, type Connector, type Ctx, type Cursor, type HookRequest } from './contract.js';
import { answerJson } from './fake.js';
import { hooksDue } from './hooks.js';
import { TRIED_AGAIN, WAITS_FOR_RIGHT } from './http.js';
import { sourceKey } from './item.js';
import { MemoryFiles, MemoryTable } from './store/memory.js';
import { Bench } from './testkit.js';
import { bodyJson } from './webhook.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
type File = { name: string; bad?: () => Problem | undefined };
const down = () => new Problem('service', 'The server of this file has a fault.', { status: 503 });
const message = (id: string, files: readonly File[] = [], o: Partial<Captured> = {}): Captured => ({
  sourceId: id,
  version: '1',
  kind: 'message',
  account: 'acct',
  sentAt: '2026-03-01T10:00:00Z',
  text: `text ${id}`,
  original: { name: 'm.json', type: 'application/json', data: JSON.stringify({ id }) },
  attachments: files.map((f) => ({
    name: f.name,
    data: async () => {
      const err = f.bad?.();
      if (err) throw err;
      return Buffer.from(`the file ${f.name}`);
    },
  })),
  ...o,
});
const files = (i: { files: ReadonlyArray<{ role: string; name: string }> }) => i.files.filter((f) => f.role === 'attachment').map((f) => f.name);

function made(more: Partial<Connector>) {
  const connector: Connector = { id: 'tiny', name: 'Tiny', group: 'chat', fields: [], setup: [{ text: 'Nothing.' }], test: async () => ({ ok: true, message: 'Works.' }), ...more };
  return new Bench({ connector, fields: {} }, { answer: () => answerJson({}) });
}

describe('a file in trouble, in a connector without a list of its own', () => {
  const start = async (o: { list?: boolean; bad: () => Problem | undefined }) => {
    const b = made({
      async *pull(ctx: Ctx): AsyncGenerator<Captured | Cursor> {
        if (o.list) ctx.onBreak!(() => ({ at: 'break' }));
        yield message('a', [{ name: 'good.txt' }, { name: 'bad.txt', bad: o.bad }]);
        yield { cursor: 1 };
        yield message('b');
        yield { cursor: 2, done: true };
      },
    });
    return { b, id: (await b.connect()).id };
  };

  it('holds the copy up for a day at most. Then the message is kept without it, and that is told', async () => {
    let bad = true;
    const { b, id } = await start({ bad: () => (bad ? down() : undefined) });
    // Many tries within a few hours aren't enough: the server may only be away for the night.
    for (let i = 0; i < 8; i++) {
      expect((await b.run(id)).state).toBe('failed');
      b.pass(2 * HOUR);
    }
    expect(b.items()).toEqual([]);
    b.pass(9 * HOUR);
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 2, parts: 1 });
    const a = b.items().find((i) => i.sourceId === 'a')!;
    expect(files(a)).toEqual(['good.txt']);
    expect(a.missing).toEqual([{ name: 'bad.txt', reason: 'This file couldn\'t be fetched in more than a day of trying, and is not asked for any more. The server of this file has a fault.' }]);
    expect((await b.connection(id)).partError).toMatchObject({ part: 'Files that were given up', message: expect.stringContaining('bad.txt') });
    expect((await b.connection(id)).failures ?? 0).toBe(0);
  });

  it('is waited for when there were only a few tries, however long ago the first one was', async () => {
    let bad = true;
    const { b, id } = await start({ bad: () => (bad ? down() : undefined) });
    for (let i = 0; i < 4; i++) {
      expect((await b.run(id)).state).toBe('failed');
      b.pass(24 * HOUR);
    }
    bad = false;
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 2, parts: 0 });
    expect(files(b.items().find((i) => i.sourceId === 'a')!)).toEqual(['good.txt', 'bad.txt']);
  });

  it('is never given up over the head of a connector with its own list, nor when the key is wrong', async () => {
    for (const o of [{ list: true, bad: down }, { bad: () => new Problem('key', 'No.', { status: 401 }) }]) {
      const { b, id } = await start(o);
      for (let i = 0; i < 12; i++) {
        expect((await b.run(id)).state).toBe('failed');
        b.pass(6 * HOUR);
      }
      expect(b.items()).toEqual([]);
    }
  });

  it('leaves an item that is nothing without its file for later, and copies the others', async () => {
    const { b, id } = await start({ bad: () => new Problem('network', 'It broke off.', { code: LATER }) });
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 1, known: 0, gone: 0 });
    expect(b.items().map((i) => i.sourceId)).toEqual(['b']);
  });

  it('keeps a message with two files that both broke off', async () => {
    const broke = () => {
      let asked = 0;
      return () => (asked++ ? new Problem('gone', 'Tried again.', { code: TRIED_AGAIN }) : new Problem('network', 'It broke off.', { code: WITHOUT_IT }));
    };
    const m = message('a', [{ name: '1.txt', bad: broke() }, { name: '2.txt' }, { name: '3.txt', bad: broke() }]);
    const b = made({
      async *pull(): AsyncGenerator<Captured | Cursor> {
        yield m;
        yield { cursor: 1, done: true };
      },
    });
    const { id } = await b.connect();
    expect(await b.run(id)).toMatchObject({ state: 'done', stored: 1 });
    expect(files(b.items()[0])).toEqual(['2.txt']);
    expect(b.items()[0].missing?.map((x) => x.name)).toEqual(['1.txt', '3.txt']);
  });
});

describe('a message whose files come one after the other', () => {
  const origin = { connector: 'tiny', service: 'Tiny', connection: { id: 'c1', name: 'My tiny' }, way: 'connection' as const };
  const begin = () => {
    const deps = { archive: new MemoryFiles(), table: new MemoryTable(), now: () => new Date('2026-03-02T12:00:00Z') };
    const store = async (c: Captured) => {
      const r = await keep(deps, origin, c);
      return { ...r, item: r.versionNumber ? (await readItem(deps, r.id))!.item : undefined };
    };
    return { deps, store, shown: async () => (await versionsOf(deps, sourceKey('tiny', 'acct', 'a'))).versions };
  };
  const problem = (code: string) => () => new Problem('gone', 'Not now.', { code });

  it('gets a completion with each of them, and none while nothing comes', async () => {
    const { store, shown } = begin();
    const waits: Record<string, (() => Problem) | undefined> = { '1.txt': problem(TRIED_AGAIN), '2.txt': problem(WAITS_FOR_RIGHT), '3.txt': problem(TRIED_AGAIN) };
    const opened: string[] = [];
    const now = (completes: boolean) => message('a', ['0.txt', '1.txt', '2.txt', '3.txt'].map((name) => ({ name, bad: () => (opened.push(name), waits[name]?.()) })), completes ? { completes: true } : {});
    const first = await store(now(false));
    expect(files(first.item!)).toEqual(['0.txt']);
    expect(await store(now(true))).toMatchObject({ result: 'incomplete' });
    waits['2.txt'] = undefined;
    const second = await store(now(true));
    expect(second.item).toMatchObject({ kind: 'message', completes: first.id, missing: [{ name: '1.txt' }, { name: '3.txt' }] });
    expect(files(second.item!)).toEqual(['0.txt', '2.txt']);
    expect(await store(now(true))).toMatchObject({ result: 'incomplete' });
    waits['1.txt'] = undefined;
    const third = await store(now(true));
    expect(third.item).toMatchObject({ completes: second.id, missing: [{ name: '3.txt' }] });
    waits['3.txt'] = undefined;
    opened.length = 0;
    const last = await store(now(true));
    expect(files(last.item!)).toEqual(['0.txt', '1.txt', '2.txt', '3.txt']);
    expect(last.item!.missing ?? []).toEqual([]);
    // What the copy before had was taken from there.
    expect(opened).toEqual(['3.txt']);
    expect(await store(now(true))).toMatchObject({ result: 'known', id: last.id });
    // All of it is one state of the message, and no edit.
    expect((await shown()).map((v) => [v.id, v.kind, v.completes ?? false])).toEqual([[first.id, 'message', false], [second.id, 'message', true], [third.id, 'message', true], [last.id, 'message', true]]);
  });

  it('gets what comes under another name than the one it was missed by, and is stored no further time for nothing', async () => {
    const { store } = begin();
    const first = await store(message('a', [{ name: 'film.mp4', bad: problem(TRIED_AGAIN) }, { name: 'transcript', bad: problem(TRIED_AGAIN) }]));
    const second = await store(message('a', [{ name: 'film.mp4' }, { name: 'transcript', bad: problem(TRIED_AGAIN) }], { completes: true }));
    expect(files(second.item!)).toEqual(['film.mp4']);
    const third = await store(message('a', [{ name: 'film.mp4' }, { name: 'transcript.vtt' }], { completes: true }));
    expect(third.item).toMatchObject({ completes: second.id });
    expect(files(third.item!)).toEqual(['film.mp4', 'transcript.vtt']);
    // One that is no longer spoken of adds nothing.
    const other = begin();
    await other.store(message('a', [{ name: 'film.mp4', bad: problem(TRIED_AGAIN) }, { name: 'transcript', bad: problem(TRIED_AGAIN) }]));
    const film = await other.store(message('a', [{ name: 'film.mp4' }, { name: 'transcript', bad: problem(TRIED_AGAIN) }], { completes: true }));
    expect(await other.store(message('a', [{ name: 'film.mp4' }], { completes: true }))).toMatchObject({ result: 'known', id: film.id });
    expect(first.id).not.toBe(film.id);
  });

  it('says once that a file is gone for good', async () => {
    const { deps, store } = begin();
    let bad: () => Problem | undefined = problem(TRIED_AGAIN);
    const now = (completes: boolean) => message('a', [{ name: '1.txt', bad: () => bad() }], completes ? { completes: true } : {});
    const first = await store(now(false));
    bad = () => new Problem('gone', 'It was deleted.');
    const second = await store(now(true));
    expect(second.item).toMatchObject({ completes: first.id, missing: [{ name: '1.txt', reason: 'It was deleted.' }] });
    expect(await store(now(true))).toMatchObject({ result: 'known', id: second.id });
    // An export that is read again and again asks this first: it has to hear that there is nothing to do.
    expect(await isStored(deps, 'tiny', now(true))).toBe(true);
    bad = () => undefined;
    expect(await isStored(deps, 'tiny', now(true))).toBe(false);
    expect((await store(now(true))).item).toMatchObject({ completes: second.id });
    expect(await isStored(deps, 'tiny', now(true))).toBe(true);
  });

  it('shows a version of its own that only adds a file as a completion, and a changed one as an edit', async () => {
    const { store, shown } = begin();
    const first = await store(message('a', [{ name: '1.txt', bad: problem(TRIED_AGAIN) }], { version: 'words' }));
    const second = await store(message('a', [{ name: '1.txt' }], { version: 'words and file', completes: 'before' }));
    const third = await store(message('a', [{ name: '1.txt' }], { version: 'other words', text: 'changed' }));
    expect([first, second, third].map((r) => [r.item!.kind, r.item!.completes])).toEqual([['message', undefined], ['message', first.id], ['edit', undefined]]);
    expect((await shown()).map((v) => [v.kind, v.completes ?? false])).toEqual([['message', false], ['message', true], ['edit', false]]);
  });
});

describe('a webhook request in trouble', () => {
  /** `down`: the files of these messages can't be had. */
  const begin = async (more: Partial<Connector> = {}) => {
    const state = { down: new Set<string>(), all: false, tried: [] as string[], pulls: 0 };
    const b = made({
      check: () => ({}),
      receive: async (_ctx, r) => {
        const { id } = bodyJson<{ id: string }>(r)!;
        state.tried.push(id);
        return [message(id, [{ name: 'photo.jpg', bad: () => (state.all || state.down.has(id) ? down() : undefined) }])];
      },
      async *pull(): AsyncGenerator<Captured | Cursor> {
        state.pulls += 1;
        if (state.all) throw down();
        yield { cursor: 1, done: true };
      },
      ...more,
    });
    const { id } = await b.connect();
    await b.notDue(id);
    const send = async (...ids: string[]) => {
      for (const one of ids) {
        const request: HookRequest = { method: 'POST', path: '', query: {}, headers: {}, body: Buffer.from(JSON.stringify({ id: one })) };
        await b.hook(id, request);
        b.pass(1000);
      }
    };
    return { b, id, state, send, have: () => b.items().map((i) => i.sourceId).sort(), due: async () => hooksDue(await b.connection(id), b.deps.now()) };
  };

  it('doesn\'t hold up the ones behind it, is tried less and less often, and is stored when it works', async () => {
    const { b, id, state, send, have, due } = await begin();
    state.down.add('m1');
    await send('m0', 'm1', 'm2', 'm3');
    expect(await b.workHooks(id)).toMatchObject({ state: 'done', stored: 3, parts: 1, asked: false });
    expect(have()).toEqual(['m0', 'm2', 'm3']);
    expect(await b.connection(id)).toMatchObject({ partError: { part: 'A message to the webhook', message: expect.stringContaining('waits, and is tried again. The server of this file has a fault.') } });
    expect((await b.connection(id)).failures ?? 0).toBe(0);
    // After 2, 4, 8 … minutes, at most an hour, and never in between.
    state.tried.length = 0;
    const tries: number[] = [];
    for (let minute = 1; minute <= 300; minute++) {
      b.pass(MINUTE);
      if (await due()) await b.workHooks(id);
      if (state.tried.length) tries.push(minute);
      state.tried.length = 0;
    }
    expect(tries.length).toBeGreaterThan(6);
    expect(tries.length).toBeLessThan(11);
    expect(Math.max(...tries.slice(1).map((t, i) => t - tries[i]))).toBeLessThanOrEqual(61);
    // One that comes meanwhile isn't slowed down by it, and doesn't bring it forward.
    await send('m4');
    expect(await b.workHooks(id)).toMatchObject({ state: 'done', stored: 1 });
    expect(state.tried).toEqual(['m4']);
    state.down.clear();
    b.pass(61 * MINUTE);
    expect(await due()).toBe(true);
    expect(await b.workHooks(id)).toMatchObject({ state: 'done', stored: 1, parts: 0 });
    expect(have()).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
    expect(b.waiting()).toBe(0);
    expect((await b.connection(id)).partError).toBeUndefined();
    expect((await b.connection(id)).hooksAt).toBeUndefined();
  });

  it('lets good ones through also behind more than a page of them', async () => {
    const { b, id, state, send, have } = await begin();
    const bad = Array.from({ length: 40 }, (_x, i) => `bad${i}`);
    state.down = new Set(bad);
    await send(...bad);
    for (let i = 0; i < 12; i++) {
      await b.workHooks(id);
      b.pass(1000);
    }
    await send('good');
    await b.workHooks(id);
    expect(have()).toEqual(['good']);
    expect(b.waiting()).toBe(40);
  });

  it('asks the service itself when nothing works, and leaves the rest alone after five in a row', async () => {
    const { b, id, state, send, have } = await begin();
    state.all = true;
    await send(...Array.from({ length: 12 }, (_x, i) => `m${i}`));
    expect(await b.workHooks(id)).toMatchObject({ state: 'failed', asked: true });
    expect(state.tried).toHaveLength(5);
    expect(b.waiting()).toBe(12);
    state.all = false;
    for (let i = 0; i < 4; i++) {
      b.pass(HOUR);
      await b.workHooks(id);
    }
    expect(have()).toHaveLength(12);
    expect(b.waiting()).toBe(0);
  });

  it('is a failure of the whole connection when nothing works and there is no other way to ask', async () => {
    const { b, id, state, send } = await begin({ pull: undefined });
    state.all = true;
    await send('m1', 'm2');
    expect((await b.workHooks(id)).state).toBe('failed');
    expect((await b.connection(id)).lastError?.message).toContain('The server of this file has a fault');
    // With one that works it is the trouble of a part.
    state.all = false;
    state.down.add('m1');
    b.pass(HOUR);
    expect(await b.workHooks(id)).toMatchObject({ state: 'done', stored: 1, parts: 1 });
  });
});
