/** What the contract promises a connector beyond the test kit: webhooks that wait, parts with a problem, the end of a run. */
import { describe, expect, it } from 'vitest';
import { isKnown, keep, readItem, versionsOf } from './archive.js';
import { Problem, WrongSignature, type Captured, type Connector, type Ctx, type Cursor, type HookRequest, type Json } from './contract.js';
import { answerJson } from './fake.js';
import { hooksDue, removeHooks } from './hooks.js';
import { TIME_UP, TOO_LARGE, TRIED_AGAIN } from './http.js';
import { sourceKey } from './item.js';
import { markRanOut, walkTime, type TimeRange } from './paging.js';
import { MemoryFiles, MemoryTable } from './store/memory.js';
import { Bench, copyRealSize } from './testkit.js';
import { bodyJson, bodyText } from './webhook.js';
import { dispatch } from './work.js';

const KEY = 'tiny-secret-key-1';
const msg = (id: string, o: Partial<Captured> = {}): Captured => ({ sourceId: id, version: '1', kind: 'message', account: 'acct', sentAt: '2026-03-01T10:00:00Z', text: `text ${id}`, original: { name: 'm.json', type: 'application/json', data: JSON.stringify({ id }) }, ...o });

interface Sent {
  ids?: string[];
  lookSoon?: boolean;
  fail?: 'format' | 'service' | 'crash' | 'gone' | 'time';
}

/** A small connector. `state` is the made-up service: what it holds, and whether it is down. */
function tiny(more: Partial<Connector> = {}) {
  const state = { down: false, crash: true, inbox: [] as string[], received: 0 };
  const connector: Connector = {
    id: 'tiny',
    name: 'Tiny',
    group: 'chat',
    fields: [{ id: 'key', label: 'Key', kind: 'secret' }],
    setup: [{ text: 'Copy the key.' }],
    test: async () => ({ ok: true, message: 'Works.' }),
    check: (ctx, r) => {
      if (r.headers['x-key'] !== ctx.field('key')) throw new WrongSignature();
      return bodyText(r) === 'ping' ? { reply: { status: 200, body: 'pong' }, skip: true } : {};
    },
    receive: async (_ctx, r) => {
      state.received += 1;
      const sent = bodyJson<Sent>(r);
      if (!sent || sent.fail === 'format') throw new Problem('format', 'This is not a list of messages.');
      if (sent.fail === 'crash' && state.crash) throw new TypeError('made-up fault of the program');
      if (sent.fail === 'gone') throw new Problem('gone', 'The service no longer has it.');
      if (sent.fail === 'time') throw new Problem('limit', 'The time of this run is over.', { code: TIME_UP });
      if (state.down) throw new Problem('service', 'The service has a fault at the moment.');
      return { items: (sent.ids ?? []).map((id) => msg(id)), lookSoon: sent.lookSoon };
    },
    ...more,
  };
  const b = new Bench({ connector, fields: { key: KEY } }, { answer: () => answerJson({}) });
  const request = (sent: Sent | string): HookRequest => ({ method: 'POST', path: '', query: {}, headers: { 'x-key': KEY, 'content-type': 'application/json' }, body: Buffer.from(typeof sent === 'string' ? sent : JSON.stringify(sent)) });
  const ids = () => b.items().map((i) => i.sourceId).sort();
  return { b, state, request, ids };
}

describe('webhook requests wait and are worked off in a run', () => {
  it('never writes down a fixed key that came in a header', async () => {
    const { b, request, ids } = tiny();
    const c = await b.connect();
    expect(await b.hook(c.id, request({ ids: ['a'] }))).toMatchObject({ status: 200, body: '{"ok":true,"kept":true}' });
    expect(b.kept()).toHaveLength(1);
    expect(b.kept()[0]).not.toContain(KEY);
    expect(b.kept()[0]).toContain('"x-key":"left out"');
    expect(b.items()).toHaveLength(0);
    expect(await b.workHooks(c.id)).toMatchObject({ state: 'done', stored: 1 });
    expect(ids()).toEqual(['a']);
    expect(b.items()[0]).toMatchObject({ way: 'webhook' });
    expect(b.everythingWritten()).not.toContain(KEY);
    expect((await b.connection(c.id)).hooksAt).toBeUndefined();
  });

  it('answers the service\'s test of the address and keeps nothing of it', async () => {
    const { b, request } = tiny();
    const c = await b.connect();
    expect(await b.hook(c.id, request('ping'))).toMatchObject({ status: 200, body: 'pong' });
    expect(b.waiting()).toBe(0);
    expect(b.kept()).toHaveLength(0);
    expect(b.started).toHaveLength(0);
  });

  it('keeps a request it can\'t read as it came, shows that as a problem of one part, and goes on with the next', async () => {
    const { b, request, ids } = tiny();
    const c = await b.connect();
    const odd = request({ fail: 'format', ids: ['lost?'] });
    await b.hook(c.id, odd);
    b.pass(1000);
    await b.hook(c.id, request({ ids: ['b1'] }));
    expect(await b.workHooks(c.id)).toMatchObject({ state: 'done', stored: 2, parts: 1 });
    expect(b.waiting()).toBe(0);
    const unread = b.items().find((i) => i.kind === 'file')!;
    expect(unread).toMatchObject({ title: 'A message to the webhook that could not be read', extra: { unread: true } });
    expect(Buffer.from(b.file(unread, 'body.json')!).equals(odd.body)).toBe(true);
    expect(Buffer.from(b.file(unread, 'request.json')!).toString()).not.toContain(KEY);
    expect(ids()).toContain('b1');
    const after = await b.connection(c.id);
    expect(after.partError).toMatchObject({ part: 'A message to the webhook', kind: 'format' });
    expect(after.failures ?? 0).toBe(0);
    expect(after.lastError).toBeUndefined();
  });

  it('writes no key down, wherever it stands in a request: only names, and values that hold none', async () => {
    const { b, ids } = tiny({ check: () => ({}) });
    const c = await b.connect();
    const own = b.secrets.all.get(`connection/${c.id}`)!.webhookKey;
    const inBase64 = Buffer.from(`archive:${own}`).toString('base64');
    const foreign = ['Zm9yZWlnbjprZXk', 'foreign-cookie-7', 'foreign-token-8', 'foreign-key-9', 'foreign-pass-10', 'foreign-11'];
    const [basic, cookie, token, key, pass, bare] = foreign;
    const sent: HookRequest = {
      method: 'POST',
      path: `/in/${own}`,
      query: { key, token, eventType: 'message.sent', subscription: pass, u: own, [bare]: '', topic: `new ${own}` },
      headers: { authorization: `Basic ${basic}`, cookie: `session=${cookie}`, 'x-service-token': token, 'x-odd': pass, 'x-user': `Basic ${inBase64}`, 'content-type': 'application/json', 'x-service-event': 'message', 'user-agent': 'Service/1.0' },
      body: Buffer.concat([Buffer.from(JSON.stringify({ fail: 'format', token: own, login: `Basic ${inBase64}`, words: 'Grüße, the key stays with us' })), Buffer.from([0xff, 0x00, 0x80])]),
    };
    await b.hook(c.id, sent);
    // While it waits, the body is as it came, for the connector. Nothing else of it holds a key.
    const { body, ...rest } = JSON.parse(b.kept()[0]);
    expect(Buffer.from(body, 'base64').equals(sent.body)).toBe(true);
    for (const k of [own, inBase64, ...foreign]) expect(JSON.stringify(rest)).not.toContain(k);
    expect(await b.workHooks(c.id)).toMatchObject({ state: 'done', stored: 1, parts: 1 });

    const unread = b.items()[0];
    const request = JSON.parse(Buffer.from(b.file(unread, 'request.json')!).toString());
    expect(request).toMatchObject({
      path: '/in/(hidden)',
      query: { key: 'left out', token: 'left out', eventType: 'message.sent', subscription: 'left out', u: 'left out', 'left out': '', topic: 'new (hidden)' },
      headers: { authorization: 'left out', cookie: 'left out', 'x-service-token': 'left out', 'x-odd': 'left out', 'x-user': 'left out', 'content-type': 'application/json', 'x-service-event': 'message', 'user-agent': 'Service/1.0' },
      changed: expect.stringContaining('A key of the connection stood in the body'),
    });
    // Of the body only the key is gone; bytes that are no text stay as they are.
    const kept = Buffer.from(b.file(unread, 'body.json')!);
    expect(kept.subarray(-3)).toEqual(Buffer.from([0xff, 0x00, 0x80]));
    expect(kept.toString()).toContain('Grüße, the key stays with us');
    const all = b.everythingWritten();
    for (const k of [own, inBase64, inBase64.slice(14, -4), ...foreign]) expect(all).not.toContain(k);

    // Sent once more with another key in the address, it is the same request.
    await b.hook(c.id, { ...sent, query: { ...sent.query, key: 'another-one' } });
    expect(await b.workHooks(c.id)).toMatchObject({ stored: 0 });
    expect(ids()).toHaveLength(1);
  });

  it('finds a key in what a connector keeps as JSON, such as a finished sign-in, and leaves the names of people beside it', async () => {
    const { b } = tiny({ check: () => ({}) });
    const c = await b.connect();
    const signIn = { access: 'made-up-access-1', refresh: 'made-up-refresh-1', person: 'kim@example.net', pages: [{ name: 'Example Bakery', token: 'made-up-page-token' }], tokenUrl: 'https://acme.example.com/token' };
    b.secrets.all.get(`connection/${c.id}`)!['keep.sign-in'] = JSON.stringify(signIn);
    const body = JSON.stringify({ fail: 'format', used: signIn.access, page: signIn.pages[0].token, from: signIn.person, to: 'Example Bakery', at: signIn.tokenUrl });
    await b.hook(c.id, { method: 'POST', path: `/in/${signIn.refresh}`, query: {}, headers: { 'content-type': 'application/json' }, body: Buffer.from(body) });
    expect(await b.workHooks(c.id)).toMatchObject({ state: 'done', stored: 1 });
    const kept = b.file(b.items()[0], 'body.json')!;
    expect(JSON.parse(Buffer.from(kept).toString())).toEqual({ fail: 'format', used: '(hidden)', page: '(hidden)', from: 'kim@example.net', to: 'Example Bakery', at: 'https://acme.example.com/token' });
    for (const k of ['made-up-access-1', 'made-up-refresh-1', 'made-up-page-token']) expect(b.everythingWritten()).not.toContain(k);
  });

  it('leaves a request the program stumbles over for the next run, and sets it aside after five tries', async () => {
    const { b, request, ids } = tiny();
    const c = await b.connect();
    await b.hook(c.id, request({ fail: 'crash' }));
    b.pass(1000);
    await b.hook(c.id, request({ ids: ['behind'] }));
    expect(await b.workHooks(c.id)).toMatchObject({ state: 'done', stored: 1, parts: 1 });
    expect(ids()).toEqual(['behind']);
    expect(b.waiting()).toBe(1);
    expect((await b.connection(c.id)).hooksAt, 'the mark stays while a request waits').toBeDefined();
    for (let i = 2; i <= 4; i++) {
      b.pass(60_000);
      await b.workHooks(c.id);
      expect(b.waiting(), `after ${i} tries`).toBe(1);
    }
    b.pass(60_000);
    await b.workHooks(c.id);
    expect(b.waiting()).toBe(0);
    expect(b.items().filter((i) => i.extra?.unread)).toHaveLength(1);
    // The log names the kind of fault and the place in the program, never the words of it: they may quote a message.
    expect(b.logs.filter((l) => /"(part|hook)-error"/.test(l) && l.includes('TypeError'))).toHaveLength(5);
    expect(b.logs.join('\n')).not.toContain('made-up fault of the program');
  });

  it('works a stumbled request off when the fault is repaired in the meantime', async () => {
    const { b, state, request, ids } = tiny();
    const c = await b.connect();
    await b.hook(c.id, request({ fail: 'crash', ids: ['late'] }));
    await b.workHooks(c.id);
    expect(b.waiting()).toBe(1);
    state.crash = false;
    b.pass(60_000);
    expect((await b.connection(c.id)).partError).toMatchObject({ part: 'A message to the webhook', kind: 'program', hooks: true });
    expect(await b.workHooks(c.id)).toMatchObject({ stored: 1, parts: 0 });
    expect(ids()).toEqual(['late']);
    expect((await b.connection(c.id)).partError).toBeUndefined();
  });

  it('keeps taking requests while the service has a fault, and tries again with growing breaks', async () => {
    const { b, state, request, ids } = tiny();
    const c = await b.connect();
    state.down = true;
    await b.hook(c.id, request({ ids: ['one'] }));
    expect(b.started).toEqual([{ do: 'capture', connection: c.id, hooksOnly: true }]);
    expect((await b.workHooks(c.id)).state).toBe('failed');
    expect(b.waiting()).toBe(1);
    expect(await b.connection(c.id)).toMatchObject({ failures: 1, lastError: { kind: 'service' } });
    // Right after a failure a new request is kept but starts nothing.
    b.started.length = 0;
    b.pass(10_000);
    expect((await b.hook(c.id, request({ ids: ['two'] }))).status).toBe(200);
    expect(b.started).toHaveLength(0);
    expect((await dispatch(b.deps, b.services)).started).toBe(0);
    // Two minutes after the first failure the clock starts it again.
    b.pass(2 * 60_000);
    state.down = false;
    await dispatch(b.deps, b.services);
    expect(b.started).toContainEqual({ do: 'capture', connection: c.id, hooksOnly: true });
    expect(await b.workHooks(c.id)).toMatchObject({ state: 'done', stored: 2 });
    expect(ids()).toEqual(['one', 'two']);
    expect(await b.connection(c.id)).toMatchObject({ failures: 0 });
    // After many failures the break is an hour at most.
    const at = new Date('2026-03-02T12:00:00Z');
    const failing = { state: 'on' as const, hooksAt: at.toISOString(), lastRunAt: at.toISOString(), failures: 20 };
    expect(hooksDue(failing, new Date(at.getTime() + 59 * 60_000))).toBe(false);
    expect(hooksDue(failing, new Date(at.getTime() + 60 * 60_000))).toBe(true);
  });

  it('drops a request about something the service no longer has', async () => {
    const { b, request } = tiny();
    const c = await b.connect();
    await b.hook(c.id, request({ fail: 'gone' }));
    expect(await b.workHooks(c.id)).toMatchObject({ state: 'done', stored: 0, parts: 0 });
    expect(b.waiting()).toBe(0);
    expect(b.items()).toHaveLength(0);
  });

  it('lets the same request wait only once', async () => {
    const { b, state, request } = tiny();
    const c = await b.connect();
    await b.hook(c.id, request({ ids: ['same'] }));
    b.pass(500);
    await b.hook(c.id, request({ ids: ['same'] }));
    expect(b.kept()).toHaveLength(1);
    expect(await b.workHooks(c.id)).toMatchObject({ stored: 1, known: 0 });
    expect(state.received).toBe(1);
    expect(b.waiting()).toBe(0);
  });

  it('asks the service right away only when a request says so, and leaves the time of the usual look alone', async () => {
    const pulls: number[] = [];
    const { b, request } = tiny({
      async *pull(): AsyncGenerator<Captured | Cursor> {
        pulls.push(1);
        yield msg('from-pull');
        yield { cursor: 1, done: true };
      },
    });
    const c = await b.connect();
    await b.notDue(c.id);
    const due = (await b.connection(c.id)).nextRunAt;
    await b.hook(c.id, request({ ids: ['h1'] }));
    expect(await b.workHooks(c.id)).toMatchObject({ state: 'done', stored: 1, asked: false });
    expect(pulls).toHaveLength(0);
    expect((await b.connection(c.id)).nextRunAt).toBe(due);
    await b.hook(c.id, request({ ids: [], lookSoon: true }));
    expect(await b.workHooks(c.id)).toMatchObject({ state: 'done', stored: 1, asked: true });
    expect(pulls).toHaveLength(1);
    expect(Date.parse((await b.connection(c.id)).nextRunAt)).toBeLessThan(Date.parse(due));
  });

  it('takes nothing for a connector that has no check', async () => {
    const { b, request } = tiny({ check: undefined });
    const c = await b.connect();
    expect((await b.hook(c.id, request({ ids: ['a'] }))).status).toBe(500);
    expect(b.waiting()).toBe(0);
    expect(b.kept()).toHaveLength(0);
    expect(b.logs.join('\n')).toContain('hook-without-check');
  });

  it('works a request that came during a run off afterwards', async () => {
    const { b, request, ids } = tiny();
    const c = await b.connect();
    await b.table.change('CONNECTIONS', c.id, { set: { runningUntil: new Date(b.deps.now().getTime() + 60_000).toISOString() }, mustExist: true });
    expect((await b.hook(c.id, request({ ids: ['during'] }))).status).toBe(200);
    expect(b.started).toHaveLength(0);
    expect((await b.workHooks(c.id)).state).toBe('busy');
    b.pass(61_000);
    await dispatch(b.deps, b.services);
    expect(b.started).toContainEqual({ do: 'capture', connection: c.id, hooksOnly: true });
    await b.workHooks(c.id);
    expect(ids()).toEqual(['during']);
  });

  it('finds a waiting request whose mark got lost, every quarter of an hour', async () => {
    const { b, request } = tiny();
    const c = await b.connect();
    await b.hook(c.id, request({ ids: ['stranded'] }));
    await b.table.change('CONNECTIONS', c.id, { remove: ['hooksAt'], mustExist: true });
    b.started.length = 0;
    b.pass(61_000); // 12:01
    await dispatch(b.deps, b.services);
    expect(b.started).toHaveLength(0);
    b.pass(14 * 60_000); // 12:15
    await dispatch(b.deps, b.services);
    expect(b.started).toEqual([{ do: 'capture', connection: c.id, hooksOnly: true }]);
  });

  it('takes the waiting requests away with the connection', async () => {
    const { b, request } = tiny();
    const c = await b.connect();
    for (const id of ['a', 'b', 'c']) await b.hook(c.id, request({ ids: [id] }));
    expect(b.waiting()).toBe(3);
    await removeHooks(b.deps, c.id);
    expect(b.waiting()).toBe(0);
    expect(b.kept()).toHaveLength(0);
  });

  it('goes on at once when its time ran out in the middle, and tells the owner if that leads nowhere', async () => {
    const { b, request } = tiny();
    const c = await b.connect();
    await b.notDue(c.id);
    await b.hook(c.id, request({ fail: 'time' }));
    expect((await b.workHooks(c.id)).state).toBe('more');
    expect((await b.workHooks(c.id)).state).toBe('more');
    expect(await b.connection(c.id)).toMatchObject({ stuck: 2 });
    expect((await b.workHooks(c.id)).state).toBe('failed');
    expect((await b.connection(c.id)).lastError?.message).toContain('takes longer than a whole run');
    expect(b.waiting()).toBe(1);
  });
});

describe('the end of a run', () => {
  /** Yields `pages` pages of two items; `cut` says at which page the run's own time ends, and how often. */
  function slow(cut: { at: number; times: number }) {
    const calls = { n: 0 };
    return tiny({
      receive: undefined,
      check: undefined,
      async *pull(_ctx: Ctx, cursor: Json): AsyncGenerator<Captured | Cursor> {
        for (let page = (cursor as number | null) ?? 0; page < 3; page++) {
          if (page === cut.at && calls.n++ < cut.times) throw new Problem('limit', 'The time of this run is over. It goes on by itself.', { code: TIME_UP });
          yield msg(`p${page}a`);
          yield msg(`p${page}b`);
          yield { cursor: page + 1, done: page === 2 };
        }
      },
    });
  }

  it('is "more" and not a failure when the run\'s own time cut a call, and goes on at once', async () => {
    const { b, ids } = slow({ at: 1, times: 1 });
    const c = await b.connect();
    expect(await b.run(c.id)).toMatchObject({ state: 'more', stored: 2 });
    const after = await b.connection(c.id);
    expect(after.failures ?? 0).toBe(0);
    expect(after.lastError).toBeUndefined();
    expect(after.waitUntil).toBeUndefined();
    expect(Date.parse(after.nextRunAt)).toBeLessThanOrEqual(b.deps.now().getTime());
    expect((await b.run(c.id)).state).toBe('done');
    expect(ids()).toEqual(['p0a', 'p0b', 'p1a', 'p1b', 'p2a', 'p2b']);
    expect(b.mails).toHaveLength(0);
  });

  it('becomes a failure that is told when three runs in a row end that way without getting anywhere', async () => {
    const { b } = slow({ at: 0, times: 99 });
    const c = await b.connect();
    expect((await b.run(c.id)).state).toBe('more');
    expect((await b.run(c.id)).state).toBe('more');
    expect((await b.run(c.id)).state).toBe('failed');
    const after = await b.connection(c.id);
    expect(after).toMatchObject({ failures: 1, lastError: { kind: 'service' } });
    expect(after.lastError!.message).toContain('takes longer than a whole run');
  });

  it('becomes a failure too when runs end as "more" where they began, with nothing copied', async () => {
    const { b } = tiny({
      receive: undefined,
      check: undefined,
      // Something at the service fails each time. The connector puts it off and wants the next run at once.
      async *pull(): AsyncGenerator<Captured | Cursor> {
        yield { cursor: { open: ['folder 1'] } };
      },
    });
    const c = await b.connect();
    expect((await b.run(c.id)).state).toBe('more'); // from nothing to the first place
    expect((await b.run(c.id)).state).toBe('more');
    expect((await b.run(c.id)).state).toBe('more');
    expect((await b.run(c.id)).state).toBe('failed');
    const after = await b.connection(c.id);
    expect(after).toMatchObject({ failures: 1, lastError: { kind: 'service' } });
    expect(after.lastError!.message).toContain('ended where they began');
    expect(Date.parse(after.nextRunAt)).toBeGreaterThan(b.deps.now().getTime());
  });

  it('does not count runs that got somewhere', async () => {
    const { b } = slow({ at: 1, times: 2 });
    const c = await b.connect();
    expect((await b.run(c.id)).state).toBe('more'); // stored page 0
    expect((await b.run(c.id)).state).toBe('more'); // nothing new
    expect((await b.connection(c.id)).stuck).toBe(1);
    expect((await b.run(c.id)).state).toBe('done');
    expect((await b.connection(c.id)).stuck).toBeUndefined();
  });

  it('reads the cursor only when the items before it are stored', async () => {
    const seen: number[] = [];
    const { b } = tiny({
      receive: undefined,
      check: undefined,
      async *pull(): AsyncGenerator<Captured | Cursor> {
        for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) yield msg(id);
        yield {
          get cursor() {
            seen.push(b.items().length);
            return 'after-six';
          },
        };
        yield msg('g');
        yield {
          get cursor() {
            seen.push(b.items().length);
            return 'after-seven';
          },
          done: true,
        };
      },
    });
    const c = await b.connect();
    expect((await b.run(c.id)).state).toBe('done');
    expect(seen).toEqual([6, 7]);
  });

  it('goes on when the service no longer has the original of one item', async () => {
    const { b, ids } = tiny({
      receive: undefined,
      check: undefined,
      async *pull(): AsyncGenerator<Captured | Cursor> {
        yield msg('here');
        yield msg('lost', { original: { name: 'm.json', type: 'application/json', data: async () => Promise.reject(new Problem('gone', 'The service doesn\'t find this any more.')) } });
        yield msg('here-too');
        yield { cursor: 1, done: true };
      },
    });
    const c = await b.connect();
    expect(await b.run(c.id)).toMatchObject({ state: 'done', stored: 2, gone: 1 });
    expect(ids()).toEqual(['here', 'here-too']);
    expect(await b.connection(c.id)).toMatchObject({ complete: true, count: 2 });
    // Nothing half-made is left of the lost one.
    expect([...b.table.rows.values()].filter((r) => String(r.pk).startsWith('SRC#') && String(r.sk).startsWith('V#'))).toHaveLength(2);
    expect([...b.archive.all.keys()].filter((k) => k.endsWith('/item.json'))).toHaveLength(2);
  });
});

describe('a problem of one part', () => {
  /** Copies one new item at each run and tells of a problem with one part while `broken` holds. */
  function partly() {
    const state = { broken: true, n: 0 };
    const t = tiny({
      receive: undefined,
      check: undefined,
      async *pull(ctx: Ctx): AsyncGenerator<Captured | Cursor> {
        yield msg(`m${++state.n}`);
        if (state.broken) ctx.problemWith('kim@example.com', new Problem('permission', `The service doesn't let the key ${KEY} read this mailbox.`));
        yield { cursor: state.n, done: true };
      },
    });
    return { ...t, state };
  }

  it('is no failure: the rest is copied, the waits stay as they are, and the page says which part', async () => {
    const { b } = partly();
    const c = await b.connect();
    const gaps: number[] = [];
    for (let i = 0; i < 6; i++) {
      expect(await b.run(c.id)).toMatchObject({ state: 'done', stored: 1, parts: 1 });
      const gap = Date.parse((await b.connection(c.id)).nextRunAt) - b.deps.now().getTime();
      gaps.push(gap / 60_000);
      b.pass(gap);
    }
    expect(new Set(gaps)).toEqual(new Set([15]));
    const after = await b.connection(c.id);
    expect(after).toMatchObject({ failures: 0, count: 6, complete: true, partError: { part: 'kim@example.com', kind: 'permission', runs: 6 } });
    expect(after.lastError).toBeUndefined();
    expect(after.partError!.message).toBe('kim@example.com: The service doesn\'t let the key (hidden) read this mailbox.');
    const { statusOf } = await import('./api/connections.js');
    expect(statusOf(after, b.entry, b.deps.now(), true)).toMatchObject({ status: 'part', text: expect.stringMatching(/^Copied, but one part has a problem\. kim@example\.com: /) });
  });

  it('is told once after three looks in a row, and once more when it works again', async () => {
    const { b, state } = partly();
    const c = await b.connect();
    for (let i = 1; i <= 5; i++) {
      await b.run(c.id);
      expect(b.mails, `after ${i} looks`).toHaveLength(i >= 3 ? 1 : 0);
      b.pass(15 * 60_000);
    }
    expect(b.mails[0].subject).toContain('has a problem with one part');
    expect(b.mails[0].text).toContain('kim@example.com');
    expect(b.mails[0].text).toContain('Everything else of this connection is copied as usual');
    expect(JSON.stringify(b.mails)).not.toContain(KEY);
    state.broken = false;
    await b.run(c.id);
    expect(b.mails).toHaveLength(2);
    expect(b.mails[1].subject).toContain('works again');
    const after = await b.connection(c.id);
    expect(after.partError).toBeUndefined();
    expect(after.told).toBeUndefined();
    // The list of errors shows it once, not at every look.
    expect([...b.table.rows.values()].filter((r) => r.pk === `ERR#${c.id}`)).toHaveLength(1);
  });

  it('is something else than a remark, which is written down once and is no trouble', async () => {
    const state = { n: 0, bad: false };
    const t = tiny({
      receive: undefined,
      check: undefined,
      async *pull(ctx: Ctx): AsyncGenerator<Captured | Cursor> {
        if (!state.n++) for (let i = 0; i < 2; i++) ctx.remark('Texts', `Of 3 numbers no texts are copied with ${KEY}.`);
        if (state.bad) throw new Problem('service', 'made up');
        yield { cursor: state.n, done: true };
      },
    });
    const c = await t.b.connect();
    const notes = () => [...t.b.table.rows.values()].filter((r) => r.pk === `ERR#${c.id}`);
    for (let i = 0; i < 4; i++) {
      expect(await t.b.run(c.id)).toMatchObject({ state: 'done', parts: 0 });
      t.b.pass(15 * 60_000);
    }
    expect(notes()).toMatchObject([{ kind: 'remark', message: 'Texts: Of 3 numbers no texts are copied with (hidden).' }]);
    const after = await t.b.connection(c.id);
    expect(after.partError).toBeUndefined();
    const { statusOf } = await import('./api/connections.js');
    expect(statusOf(after, t.b.entry, t.b.deps.now(), true).status).toBe('works');
    expect(t.b.mails).toEqual([]);
    // Told in a run that fails after it: beside the failure, and not in its place.
    Object.assign(state, { n: 0, bad: true });
    await t.b.run(c.id);
    expect(notes().map((r) => r.kind)).toEqual(expect.arrayContaining(['remark', 'remark', 'service']));
  });

  it('names the others too, ten of them, and says how many more there are', async () => {
    const t = tiny({
      receive: undefined,
      check: undefined,
      async *pull(ctx: Ctx): AsyncGenerator<Captured | Cursor> {
        for (let i = 0; i < 80; i++) ctx.problemWith(`Room ${i}`, new Problem('permission', 'The key may not read this room.'));
        yield { cursor: 1, done: true };
      },
    });
    const c = await t.b.connect();
    await t.b.run(c.id);
    const names = Array.from({ length: 10 }, (_x, i) => `"Room ${i + 1}"`).join(', ');
    expect((await t.b.connection(c.id)).partError!.message).toBe(`Room 0: The key may not read this room. Also: ${names} and 69 more.`);
  });

  it('starts counting again after a look without the problem', async () => {
    const { b, state } = partly();
    const c = await b.connect();
    await b.run(c.id);
    b.pass(15 * 60_000);
    await b.run(c.id);
    b.pass(15 * 60_000);
    state.broken = false;
    await b.run(c.id);
    b.pass(15 * 60_000);
    state.broken = true;
    await b.run(c.id);
    expect((await b.connection(c.id)).partError).toMatchObject({ runs: 1 });
    expect(b.mails).toHaveLength(0);
  });

  it('keeps a fault of the program in the log and says it plainly', async () => {
    const t = tiny({
      receive: undefined,
      check: undefined,
      async *pull(ctx: Ctx): AsyncGenerator<Captured | Cursor> {
        ctx.problemWith('Calendar', new RangeError('made-up fault 77'));
        ctx.problemWith('Calendar', new RangeError('told twice'));
        ctx.problemWith('Notes', new Problem('gone', 'There are no notes.'));
        yield { cursor: 1, done: true };
      },
    });
    const c = await t.b.connect();
    expect(await t.b.run(c.id)).toMatchObject({ state: 'done', parts: 2 });
    const after = await t.b.connection(c.id);
    expect(after.partError!.message).toMatch(/^Calendar: .* Also: "Notes"\.$/);
    expect(after.partError!.message).not.toContain('made-up fault 77');
    expect(t.b.logs.filter((l) => l.includes('"part-error"') && l.includes('RangeError'))).toHaveLength(2);
    expect(t.b.logs.join('\n')).not.toContain('made-up fault 77');
  });
});

describe('versions', () => {
  const origin = { connector: 'tiny', service: 'Tiny', connection: { id: 'c1', name: 'Mine' }, way: 'connection' as const };
  const source = sourceKey('tiny', 'acct', 'm');
  const fresh = () => {
    let at = Date.parse('2026-03-02T12:00:00Z');
    return { archive: new MemoryFiles(), table: new MemoryTable(), now: () => new Date((at += 1000)) };
  };

  it('are put in the order of the service\'s own time, whichever came first', async () => {
    const deps = fresh();
    const second = await keep(deps, origin, msg('m', { version: 'b', versionAt: '2026-03-01T11:00:00Z', text: 'second' }));
    const first = await keep(deps, origin, msg('m', { version: 'a', versionAt: '2026-03-01T10:00:00Z', text: 'first' }));
    const third = await keep(deps, origin, msg('m', { version: 'c', versionAt: '2026-03-01T12:00:00Z', text: 'third' }));
    expect([second, first, third].map((k) => k.versionNumber)).toEqual([1, 2, 3]);
    const item = async (id: string) => (await readItem(deps, id))!.item;
    // The one that came first has no older one before it at that moment; the late arrival is the first version.
    expect(await item(first.id)).toMatchObject({ kind: 'message', versionAt: '2026-03-01T10:00:00.000Z' });
    expect((await item(first.id)).previousVersion).toBeUndefined();
    expect(await item(third.id)).toMatchObject({ kind: 'edit', previousVersion: second.id });
    const all = await versionsOf(deps, source);
    expect(all.versions.map((v) => v.id)).toEqual([first.id, second.id, third.id]);
    expect(all.versions.map((v) => v.kind)).toEqual(['message', 'edit', 'edit']);
  });

  it('stay in the order of arrival when the service gives no time for them', async () => {
    const deps = fresh();
    const a = await keep(deps, origin, msg('m', { version: 'a' }));
    const b = await keep(deps, origin, msg('m', { version: 'b' }));
    expect((await readItem(deps, b.id))!.item).toMatchObject({ kind: 'edit', previousVersion: a.id });
    expect((await versionsOf(deps, source)).versions.map((v) => v.id)).toEqual([a.id, b.id]);
  });

  it('leave nothing behind when the original is gone, and the same item can be kept later', async () => {
    const deps = fresh();
    const lost = msg('m', { original: { name: 'm.json', type: 'application/json', data: async () => Promise.reject(new Problem('gone', 'No longer there.')) } });
    expect(await keep(deps, origin, lost)).toMatchObject({ result: 'gone' });
    expect(deps.archive.all.size).toBe(0);
    expect([...deps.table.rows.values()]).toHaveLength(0);
    expect(await isKnown(deps, 'tiny', lost)).toBe(false);
    expect(await keep(deps, origin, msg('m'))).toMatchObject({ result: 'stored', versionNumber: 1 });
  });

  it('keep a copy that completes an earlier one beside it, as what that one is and never as an edit', async () => {
    const deps = fresh();
    const notYet = () => Promise.reject(new Problem('gone', 'It is tried again.', { code: TRIED_AGAIN }));
    const first = await keep(deps, origin, msg('m', { attachments: [{ name: 'a.txt', data: Buffer.from('a') }, { name: 'film.mp4', data: notYet }] }));
    expect((await readItem(deps, first.id))!.item.missing).toMatchObject([{ name: 'film.mp4' }]);
    // Still not to be had: nothing is stored, and nothing counts as a version.
    expect(await keep(deps, origin, msg('m', { completes: true, attachments: [{ name: 'a.txt', data: Buffer.from('a') }, { name: 'film.mp4', data: notYet }] }))).toMatchObject({ result: 'incomplete', versionNumber: 0 });
    expect((await versionsOf(deps, source)).versions).toHaveLength(1);
    const edit = await keep(deps, origin, msg('m', { version: '2', text: 'changed' }));
    // Now the file is there. The other one was stored by the try before and isn't fetched a second time.
    let fetched = 0;
    const again = async () => {
      fetched += 1;
      return Buffer.from('a');
    };
    const whole = msg('m', { completes: true, attachments: [{ name: 'a.txt', data: again }, { name: 'film.mp4', data: Buffer.from('film') }] });
    const done = await keep(deps, origin, whole);
    expect([done.result, fetched]).toEqual(['stored', 0]);
    const { item } = (await readItem(deps, done.id))!;
    expect(item).toMatchObject({ kind: 'message', completes: first.id, version: '1 complete' });
    expect(item.files.map((f) => f.name)).toEqual(['m.json', 'a.txt', 'film.mp4']);
    expect(item.missing).toBeUndefined();
    // It stands right behind the copy it completes, before the edit that came in between.
    const all = await versionsOf(deps, source);
    expect(all.versions.map((v) => [v.id, v.kind, v.completes ?? false])).toEqual([[first.id, 'message', false], [done.id, 'message', true], [edit.id, 'edit', false]]);
    expect(await keep(deps, origin, whole)).toMatchObject({ result: 'known', id: done.id });
    // Where the first copy misses nothing, or where there is none, it changes nothing.
    expect(await keep(deps, origin, msg('n', { completes: true }))).toMatchObject({ result: 'stored', versionNumber: 1 });
    expect(await keep(deps, origin, msg('n', { completes: true }))).toMatchObject({ result: 'known', versionNumber: 1 });
  });

  it('store an attachment that is too large as missing, and nothing else that way', async () => {
    const deps = fresh();
    const big = () => Promise.reject(new Problem('format', 'The answer is larger than 100 MB (files.example.com/1).', { code: TOO_LARGE }));
    const r = await keep(deps, origin, msg('m', { attachments: [{ name: 'small.txt', data: Buffer.from('one') }, { name: 'film.mp4', type: 'video/mp4', data: big }] }));
    expect(r.result).toBe('stored');
    const { item } = (await readItem(deps, r.id))!;
    expect(item.files.find((f) => f.name === 'small.txt')).toMatchObject({ size: 3 });
    expect(item.missing).toMatchObject([{ name: 'film.mp4', reason: expect.stringContaining('larger than 100 MB') }]);
    // A file that only can't be read at the moment is no reason to store the item without it.
    const broken = () => Promise.reject(new Problem('service', 'The service has a fault at the moment.'));
    await expect(keep(deps, origin, msg('m2', { attachments: [{ name: 'a.bin', data: broken }] }))).rejects.toMatchObject({ kind: 'service' });
  });
});

describe('page marks that ran out', () => {
  const ctx = { now: () => new Date('2026-03-02T12:00:00Z'), since: '2026-01-01T00:00:00Z' } as unknown as Ctx;
  const gone = (status: number) => new Problem('gone', 'made-up', { status });
  async function walk(cursor: Json, page: (r: TimeRange) => Promise<{ items: string[]; next?: string }>, more = {}) {
    const out: string[] = [];
    let last: Json = null;
    for await (const x of walkTime<string>(ctx, cursor, { page, each: (id) => msg(id), ...more })) {
      if ('cursor' in x) last = x.cursor;
      else out.push(x.sourceId);
    }
    return { out, last };
  }

  it('reads the step again from its start, for older items too, after a run in between', async () => {
    // A run stopped in the middle of an older step, with the mark "old-mark". Days later the mark has run out.
    const cursor = { newTo: '2026-03-01T12:00:00.000Z', old: { to: '2026-02-01T00:00:00.000Z', days: 30, from: '2026-01-02T00:00:00.000Z', next: 'old-mark' } };
    const asked: TimeRange[] = [];
    const r = await walk(cursor as unknown as Json, async (range) => {
      asked.push(range);
      if (range.next === 'old-mark') throw gone(410);
      if (range.from === '2026-01-02T00:00:00.000Z') return { items: ['old-1', 'old-2'] };
      return { items: range.from > '2026-03-01' ? ['new-1'] : [] };
    });
    expect(r.out).toEqual(['new-1', 'old-1', 'old-2']);
    expect(asked.filter((a) => a.from === '2026-01-02T00:00:00.000Z')).toEqual([{ from: '2026-01-02T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z', next: 'old-mark' }, { from: '2026-01-02T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' }]);
    expect(r.last).toMatchObject({ newTo: '2026-03-02T12:00:00.000Z' });
    expect((r.last as { old?: unknown }).old).toBeUndefined();
  });

  it('does not take a mark of this very run for one that ran out', async () => {
    const e = await walk(null, async (range) => {
      if (range.next === 'fresh-mark') throw gone(400);
      return { items: ['a'], next: 'fresh-mark' };
    }).catch((x: unknown) => x);
    expect(e).toMatchObject({ kind: 'gone', more: { status: 400 } });
  });

  it('lets a connector say how its service refuses an old mark', async () => {
    const cursor = { newTo: '2026-03-02T11:59:00.000Z', old: { to: '2026-02-01T00:00:00.000Z', days: 30, from: '2026-01-02T00:00:00.000Z', next: 'old-mark' } };
    const page = async (range: TimeRange) => {
      if (range.next === 'old-mark') throw new Problem('service', 'made-up', { status: 422, code: 'cursor_expired' });
      return { items: range.from === '2026-01-02T00:00:00.000Z' ? ['old-1'] : [] };
    };
    await expect(walk(cursor as unknown as Json, page)).rejects.toMatchObject({ more: { status: 422 } });
    expect((await walk(cursor as unknown as Json, page, { markRanOut: (p: Problem) => p.more.code === 'cursor_expired' })).out).toEqual(['old-1']);
    expect(markRanOut(gone(404))).toBe(true);
    expect(markRanOut(new Problem('service', 'x', { status: 500 }))).toBe(false);
  });
});

describe('a problem of one part and the webhooks', () => {
  it('stays written down while only webhook requests are worked off, and goes when the service was asked again', async () => {
    const state = { broken: true };
    const { b, request } = tiny({
      async *pull(ctx: Ctx): AsyncGenerator<Captured | Cursor> {
        if (state.broken) ctx.problemWith('Calendar', new Problem('permission', 'The key may not read the calendar.'));
        yield { cursor: 1, done: true };
      },
    });
    const c = await b.connect();
    await b.run(c.id);
    expect((await b.connection(c.id)).partError).toMatchObject({ part: 'Calendar', runs: 1 });
    await b.hook(c.id, request({ ids: ['h'] }));
    expect(await b.workHooks(c.id)).toMatchObject({ stored: 1, asked: false });
    // A request that can't be read doesn't push the calendar's problem aside either.
    await b.hook(c.id, request({ fail: 'format' }));
    await b.workHooks(c.id);
    expect((await b.connection(c.id)).partError).toMatchObject({ part: 'Calendar', runs: 1 });
    state.broken = false;
    b.pass(15 * 60_000);
    await b.run(c.id);
    expect((await b.connection(c.id)).partError).toBeUndefined();
  });
});

describe('what a person changes while a run is at work', () => {
  it('is seen by a look right after: the run does not put its own time over it', async () => {
    let during: (() => Promise<void>) | undefined;
    const { b, request } = tiny({
      async *pull(): AsyncGenerator<Captured | Cursor> {
        await during?.();
        yield { cursor: 1, done: true };
      },
    });
    const c = await b.connect();
    // A new key, "look now" and going on after a pause all set the time of the next look to this moment.
    const pressed = new Date(b.deps.now().getTime() + 5000).toISOString();
    during = async () => {
      b.pass(5000);
      await b.table.change('CONNECTIONS', c.id, { set: { nextRunAt: pressed }, mustExist: true });
    };
    expect((await b.run(c.id)).state).toBe('done');
    expect((await b.connection(c.id)).nextRunAt).toBe(pressed);
    // Without that the next look comes at the usual time.
    during = undefined;
    await b.run(c.id);
    expect(Date.parse((await b.connection(c.id)).nextRunAt) - b.deps.now().getTime()).toBe(15 * 60_000);
    // A run for webhooks only never touches the time.
    const before = (await b.connection(c.id)).nextRunAt;
    await b.hook(c.id, request({ ids: ['x'] }));
    b.pass(1000);
    await b.workHooks(c.id);
    expect((await b.connection(c.id)).nextRunAt).toBe(before);
  });
});

describe('the check with pages of a real size', () => {
  /** A list of `count` entries in pages of 100, each entry with one more request. `every`: a place after so many entries. */
  function paged(count: number, every: number) {
    const connector: Connector = {
      id: 'tiny',
      name: 'Tiny',
      group: 'chat',
      fields: [],
      setup: [{ text: 'Nothing.' }],
      test: async () => ({ ok: true, message: 'Works.' }),
      async *pull(ctx: Ctx, cursor: Json): AsyncGenerator<Captured | Cursor> {
        const http = ctx.http.with({ base: 'https://tiny.example.com' });
        let at = (cursor as number | null) ?? 0;
        for (;;) {
          const page = await http.json<{ ids: string[] }>('/list', { query: { from: at, limit: 100 } });
          for (const id of page.ids) {
            await http.json(`/one/${id}`);
            yield msg(id);
            if (++at % every === 0) yield { cursor: at };
          }
          if (page.ids.length < 100) break;
        }
        yield { cursor: at, done: true };
      },
    };
    const world = () => ({ answer: (r: { path: string; query: Record<string, string> }) => answerJson(r.path === '/list' ? { ids: Array.from({ length: Math.min(Number(r.query.limit), count - Number(r.query.from)) }, (_x, i) => `m${Number(r.query.from) + i}`) } : {}) });
    return { spec: { connector, fields: {} }, real: () => ({ world: world(), items: count }) };
  }

  it('passes a connector that saves its place inside a page', async () => {
    const { spec, real } = paged(250, 20);
    await copyRealSize(spec, real);
  });

  it('fails one that saves its place only after a whole page that takes most of a run', async () => {
    const { spec, real } = paged(400, 190);
    await expect(copyRealSize(spec, real)).rejects.toThrow('requests lie between two saved places');
  });

  it('fails one that reaches no saved place in the time of a run', async () => {
    const { spec, real } = paged(900, 300);
    await expect(copyRealSize(spec, real)).rejects.toThrow('takes longer than a whole run');
  });

  it('fails a world that is no larger than one step', async () => {
    const { spec, real } = paged(30, 100);
    await expect(copyRealSize(spec, real)).rejects.toThrow('more than one saved place');
  });
});
