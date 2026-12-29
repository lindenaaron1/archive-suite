import { describe, expect, it } from 'vitest';
import example from '../connectors/_example/index.js';
import { MadeUpService } from '../connectors/_example/service.js';
import { changeConnection, FieldsWrong, listConnections, readCursor, removeConnection } from './connections.js';
import { makeCtx } from './context.js';
import { defineConnector, Problem, type Captured, type Connector } from './contract.js';
import { checkQuiet, dueConnections } from './run.js';
import { answerJson, Bench } from './testkit.js';

const bench = () => new Bench({ connector: example, fields: { workspace: 'sample', key: 'made-up-key-1234' } }, new MadeUpService());

describe('a connection that fails', () => {
  it('tells at the next look when a notice could not be sent, and loses none for good', async () => {
    const b = bench();
    const c = await b.connect();
    let down = true;
    const send = b.mails.push.bind(b.mails);
    b.mails.push = (...m) => {
      if (down) throw Object.assign(new Error('The notice could not be sent.'), { name: 'ServiceUnavailable' });
      return send(...m);
    };
    b.disturb = () => answerJson({}, 401);
    for (let i = 1; i <= 4; i++) {
      expect((await b.run(c.id)).state).toBe('failed');
      b.pass(7 * 3_600_000);
    }
    // Two notices could not be sent. Nothing says "told", so the next failure tells.
    expect(b.mails).toHaveLength(0);
    expect((await b.connection(c.id)).told).toBeUndefined();
    expect(b.logs.filter((l) => l.includes('notice-not-sent'))).toHaveLength(2);
    down = false;
    expect((await b.run(c.id)).state).toBe('failed');
    expect(b.mails.map((m) => m.subject)).toEqual([expect.stringContaining("doesn't work")]);
    expect((await b.connection(c.id)).told).toBe('failing');
    b.pass(7 * 3_600_000);
    expect((await b.run(c.id)).state).toBe('failed');
    expect(b.mails).toHaveLength(1);

    // The same for a connection that has gone silent.
    const q = bench();
    const quiet = await q.connect();
    await q.runToEnd(quiet.id);
    const sendQ = q.mails.push.bind(q.mails);
    let downQ = true;
    q.mails.push = (...m) => {
      if (downQ) throw new Error('The notice could not be sent.');
      return sendQ(...m);
    };
    q.pass(8 * 86_400_000);
    expect(await checkQuiet(q.deps, q.entry, await q.connection(quiet.id))).toBe(false);
    expect((await q.connection(quiet.id)).told).toBeUndefined();
    downQ = false;
    expect(await checkQuiet(q.deps, q.entry, await q.connection(quiet.id))).toBe(true);
    expect(q.mails.map((m) => m.subject)).toEqual([expect.stringContaining('nothing new')]);
  });

  it('writes one e-mail after three failures in a row and one when it works again', async () => {
    const b = bench();
    const c = await b.connect();
    b.disturb = () => answerJson({}, 401);
    for (let i = 1; i <= 5; i++) {
      expect((await b.run(c.id)).state).toBe('failed');
      expect(b.mails, `after ${i} failures`).toHaveLength(i >= 3 ? 1 : 0);
      b.pass(7 * 3_600_000);
    }
    expect(b.mails[0].text).toContain('3 times');
    expect(JSON.stringify(b.mails)).not.toContain('made-up-key-1234');
    expect((await b.connection(c.id)).failures).toBe(5);
    b.disturb = undefined;
    await b.runToEnd(c.id);
    expect(b.mails).toHaveLength(2);
    expect(b.mails[1].subject).toContain('works again');
    b.pass(3_600_000);
    await b.runToEnd(c.id);
    expect(b.mails).toHaveLength(2);
    expect(await b.connection(c.id)).toMatchObject({ failures: 0, count: 7, complete: true });
  });
  it('counts a run that died without a word, tells the owner after three, and then waits longer', async () => {
    // Out of time or memory: the run has taken its turn and is gone before it could write anything down.
    const service = new MadeUpService();
    let hangs = true;
    const b = new Bench({ connector: example, fields: { workspace: 'sample', key: 'made-up-key-1234' } }, { answer: (r) => (hangs ? new Promise<never>(() => undefined) : service.answer(r)) });
    const c = await b.connect();
    const start = () => Promise.race([b.run(c.id).then((r) => r.state), new Promise<string>((done) => setTimeout(() => done('at work'), 50))]);
    expect(await start()).toBe('at work');
    expect(await start()).toBe('busy');
    for (let died = 1; died <= 3; died++) {
      b.pass(20 * 60_000);
      expect(await start(), `after ${died}`).toBe('at work');
      expect(await b.connection(c.id)).toMatchObject({ failures: died, lastError: { kind: 'service', message: expect.stringContaining('stopped before it was finished') } });
      expect(b.mails, `after ${died}`).toHaveLength(died >= 3 ? 1 : 0);
    }
    expect(b.mails[0]).toMatchObject({ subject: expect.stringContaining('doesn\'t work'), text: expect.stringContaining('stopped before it was finished') });
    // From the fourth on the next try waits, and this start does nothing more.
    b.pass(20 * 60_000);
    expect(await start()).toBe('failed');
    const waits = await b.connection(c.id);
    expect(waits.failures).toBe(4);
    expect(waits.runningUntil).toBeUndefined();
    expect(Date.parse(waits.nextRunAt) - b.deps.now().getTime()).toBe(30 * 60_000);
    expect(b.logs.filter((l) => l.includes('capture-died'))).toHaveLength(4);
    hangs = false;
    b.pass(31 * 60_000);
    await b.runToEnd(c.id);
    expect(b.mails.map((m) => m.subject)).toEqual([expect.stringContaining('doesn\'t work'), expect.stringContaining('works again')]);
    expect(await b.connection(c.id)).toMatchObject({ failures: 0, count: 7 });
  });
  it('looks less often while it keeps failing', async () => {
    const b = bench();
    const c = await b.connect();
    b.disturb = () => answerJson({}, 401);
    const gaps: number[] = [];
    for (let i = 0; i < 9; i++) {
      await b.run(c.id);
      const gap = Date.parse((await b.connection(c.id)).nextRunAt) - b.deps.now().getTime();
      gaps.push(Math.round(gap / 60_000));
      b.pass(gap);
    }
    expect(gaps[0]).toBeLessThanOrEqual(15);
    expect(gaps.at(-1)).toBeGreaterThan(300);
    expect(Math.max(...gaps)).toBeLessThan(400);
  });
});

describe('silence', () => {
  it('tells the owner once, and again when something comes', async () => {
    const b = bench();
    const c = await b.connect();
    await b.runToEnd(c.id);
    b.pass(6.9 * 86_400_000);
    expect(await checkQuiet(b.deps, b.entry, await b.connection(c.id))).toBe(false);
    b.pass(0.2 * 86_400_000);
    expect(await checkQuiet(b.deps, b.entry, await b.connection(c.id))).toBe(true);
    expect(await checkQuiet(b.deps, b.entry, await b.connection(c.id))).toBe(false);
    expect(b.mails[0].subject).toContain('nothing new');
    await b.runToEnd(c.id);
    expect(b.mails).toHaveLength(1);
    b.world.add();
    b.pass(3_600_000);
    await b.runToEnd(c.id);
    expect(b.mails[1].subject).toContain('works again');
  });
  it('is not counted when the person set it to 0 or paused it', async () => {
    const b = bench();
    const c = await b.connect();
    b.pass(400 * 86_400_000);
    expect(await checkQuiet(b.deps, b.entry, { ...c, quietDays: 0 })).toBe(false);
    expect(await checkQuiet(b.deps, b.entry, { ...c, state: 'paused' })).toBe(false);
  });
});

describe('the local mode with its made-up service', () => {
  it('lets only the example ask an address on this computer', async () => {
    const b = bench();
    const c = await b.connect();
    const deps = { ...b.deps, allowLocal: true };
    const entry = { ...b.entry, connector: example };
    const ctxOf = async (demo: boolean) => (await makeCtx(deps, { ...entry, about: { ...entry.about, demo } }, c, b.deps.now().getTime() + 60_000)).ctx;
    const before = b.requests.length;
    await (await ctxOf(true)).http.send('http://127.0.0.1:9/messages', { also: [400, 401, 404] }).catch(() => undefined);
    expect(b.requests.length).toBe(before + 1);
    // Any other connection of the local mode is on the internet like in AWS.
    for (const address of ['http://127.0.0.1:9/messages', 'https://127.0.0.1/', 'https://192.168.1.1/', 'http://example.com/']) {
      await expect((await ctxOf(false)).http.send(address), address).rejects.toMatchObject({ kind: 'setup' });
    }
    expect(b.requests.length).toBe(before + 1);
  });
});

describe('the place that a connector gives for a break', () => {
  const start = async (pull: Connector['pull']) => {
    const b = new Bench({ connector: defineConnector({ ...example, pull }), fields: { workspace: 'sample', key: 'made-up-key-1234' } }, new MadeUpService());
    const { id } = await b.connect();
    return { b, id, row: () => [...b.table.rows.values()].find((r) => r.sk === 'CURSOR') };
  };
  const note = (file: () => Promise<Uint8Array>): Captured => ({ sourceId: 'a', account: 'pat', kind: 'message', version: '1', original: { name: 'a.json', type: 'application/json', data: '{}' }, attachments: [{ name: 'a.txt', data: file }] });

  it('is saved when storing failed, and never as the end of the copy', async () => {
    const { b, id, row } = await start(async function* (ctx) {
      ctx.onBreak!(() => ({ at: 'break' }));
      yield { cursor: { at: 'page' } };
      yield note(() => Promise.reject(new Problem('key', 'No.')));
      yield { cursor: { at: 'end' }, done: true };
    });
    expect((await b.run(id)).state).toBe('failed');
    expect(await readCursor(b.deps, id)).toMatchObject({ cursor: { at: 'break' } });
    expect(row()).toMatchObject({ done: false });
  });

  it('is left alone when the service failed and everything that came is stored', async () => {
    const { b, id } = await start(async function* (ctx) {
      ctx.onBreak!(() => ({ at: 'break' }));
      yield { cursor: { at: 'page' } };
      yield note(async () => Buffer.from('a'));
      throw new Problem('service', 'Down.');
    });
    expect((await b.run(id)).state).toBe('failed');
    expect(b.items()).toHaveLength(1);
    expect(await readCursor(b.deps, id)).toMatchObject({ cursor: { at: 'page' } });
  });
});

describe('taking turns', () => {
  it('lets only one run work at a time, and the next one in after its time', async () => {
    const b = bench();
    const c = await b.connect();
    const both = await Promise.all([b.run(c.id), b.run(c.id)]);
    expect(both.map((r) => r.state).sort()).toEqual(['busy', 'done']);
    expect(b.items()).toHaveLength(7);
    await b.table.change('CONNECTIONS', c.id, { set: { runningUntil: new Date(b.deps.now().getTime() + 60_000).toISOString() } });
    expect((await b.run(c.id)).state).toBe('busy');
    b.pass(61_000);
    expect((await b.run(c.id)).state).toBe('done');
  });
  it('leaves the turn of another run alone when a run took longer than its time, and still counts what it stored', async () => {
    for (const fails of [false, true]) {
      const b = bench();
      const c = await b.connect();
      // While this run waits for the service, its time ends and another run takes the turn.
      const until = new Date(b.deps.now().getTime() + 3_600_000).toISOString();
      let asked = 0;
      b.disturb = () => {
        asked += 1;
        if (asked === 2) void b.table.change('CONNECTIONS', c.id, { set: { runningUntil: until, runBy: 'other' } });
        return fails && asked > 2 ? answerJson({}, 401) : undefined;
      };
      const r = await b.run(c.id);
      expect(r.state).toBe(fails ? 'failed' : 'done');
      const after = await b.connection(c.id);
      expect(after).toMatchObject({ runningUntil: until, runBy: 'other' });
      expect(after.count ?? 0).toBe(r.stored);
      // How the connection is, is for the other run to say.
      expect([after.failures, after.lastError]).toEqual([undefined, undefined]);
      expect((await b.run(c.id)).state).toBe('busy');
    }
  });
  it('finds what is due, longest waiting first', async () => {
    const b = bench();
    const one = await b.connect();
    b.pass(1000);
    const two = await b.connect();
    b.pass(1000);
    const paused = await b.connect();
    await b.table.change('CONNECTIONS', paused.id, { set: { state: 'paused' } });
    expect(dueConnections(await listConnections(b.deps), b.services, b.deps.now()).map((d) => d.connection.id)).toEqual([one.id, two.id]);
    await b.runToEnd(one.id);
    expect(dueConnections(await listConnections(b.deps), b.services, b.deps.now()).map((d) => d.connection.id)).toEqual([two.id]);
  });
});

describe('changing a connection', () => {
  it('keeps a secret that isn\'t sent, takes a new one, and never shows either', async () => {
    const b = bench();
    let c = await b.connect({ workspace: 'sample', key: 'wrong-key-0000' });
    expect((await b.test(c.id)).ok).toBe(false);
    c = await changeConnection(b.deps, b.entry, c, { name: 'Office', fields: { workspace: 'sample' } });
    expect((await b.test(c.id)).ok).toBe(false);
    c = await changeConnection(b.deps, b.entry, c, { fields: { key: ' made-up-key-1234 ' } });
    expect((await b.test(c.id)).ok).toBe(true);
    expect(c).toMatchObject({ name: 'Office', filled: ['key'] });
    expect(JSON.stringify([...b.table.rows.values()])).not.toContain('made-up-key');
    await expect(changeConnection(b.deps, b.entry, c, { fields: { key: '' } })).rejects.toBeInstanceOf(FieldsWrong);
    await expect(changeConnection(b.deps, b.entry, c, { everyMinutes: 1 })).rejects.toBeInstanceOf(FieldsWrong);
  });
  it('removes the keys and the saved place, and leaves the copies', async () => {
    const b = bench();
    const c = await b.connect();
    await b.runToEnd(c.id);
    const files = b.archive.all.size;
    await removeConnection(b.deps, c.id);
    expect(b.secrets.all.size).toBe(0);
    expect(await readCursor(b.deps, c.id)).toBeUndefined();
    expect(await listConnections(b.deps)).toHaveLength(0);
    expect(b.archive.all.size).toBe(files);
    expect((await b.run(c.id)).state).toBe('off');
    // Added again, nothing is stored twice.
    const again = await b.connect();
    expect((await b.runToEnd(again.id)).stored).toBe(0);
  });
  it('leaves no key behind when it is removed while a run renews its sign-in', async () => {
    let remove = async (): Promise<void> => undefined;
    const connector: Connector = {
      ...example,
      async *pull(ctx) {
        await ctx.keep.set('sign-in', 'made-up-sign-in-1');
        await remove();
        await ctx.keep.set('sign-in', 'made-up-sign-in-2');
      },
    };
    const b = new Bench({ connector, fields: { workspace: 'sample', key: 'made-up-key-1234' } }, new MadeUpService());
    const c = await b.connect();
    expect((await b.run(c.id)).state).toBe('done');
    expect(b.secrets.all.get(`connection/${c.id}`)!['keep.sign-in']).toBe('made-up-sign-in-2');
    remove = () => removeConnection(b.deps, c.id);
    expect((await b.run(c.id)).state).toBe('failed');
    expect(b.secrets.all.size).toBe(0);
    expect(JSON.stringify([...b.table.rows.values()])).not.toContain(c.id);
    expect(b.mails).toEqual([]);
  });
});
