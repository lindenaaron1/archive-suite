import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { addConnection, changeConnection } from '../../core/connections.js';
import { Problem, type Ctx } from '../../core/contract.js';
import { newKeyPair, startFakeSftp, type FakeSftp } from '../../core/fake-sftp.js';
import type { RemoteFile, RemoteFolder } from '../../core/sftp.js';
import { answerFile, answerJson, Bench, describeConnector, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import connector, { freepbx, readName } from './index.js';
import { isFull } from './pbx.js';

const ROOT = '/var/spool/asterisk/monitor';
const LISTS = '/var/spool/asterisk/call-lists';
const MINUTE = 60_000;
const DAY = 86_400_000;
const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, 'fixtures', name));

const IN = 'in-15555550100-15555550123-20260302-040000-1772442000.42.wav';
const OUT = 'out-15555550123-101-20260227-090000-1772204400.50.wav';
const QUEUE = 'q-600-15555550123-20260115-100000-1768489200.7.wav';
const OLD = 'exten-102-101-20240229-110000-1709222400.3.WAV';
const FLAT = '20100131-101112-1264950672.1.wav';
const at = (t: string) => new Date(t);
const files = (): Map<string, { data: Buffer; modified: Date }> =>
  new Map([
    [`${ROOT}/2026/03/02/${IN}`, { data: Buffer.from('sounds of the morning'), modified: at('2026-03-02T09:03:05Z') }],
    [`${ROOT}/2026/02/27/${OUT}`, { data: Buffer.from('sounds of Friday'), modified: at('2026-02-27T15:01:00Z') }],
    [`${ROOT}/2026/01/15/${QUEUE}`, { data: Buffer.from('sounds of the queue'), modified: at('2026-01-15T15:01:00Z') }],
    [`${ROOT}/2024/02/29/${OLD}`, { data: Buffer.from('sounds of a leap day'), modified: at('2024-02-29T16:01:00Z') }],
    [`${ROOT}/${FLAT}`, { data: Buffer.from('sounds of long ago'), modified: at('2010-01-31T15:12:12Z') }],
    [`${ROOT}/2026/01/15/notes.txt`, { data: Buffer.from('not a recording'), modified: at('2026-01-15T15:01:00Z') }],
    [`${LISTS}/calls-2026-03-01.csv`, { data: fixture('calls-tabs.csv'), modified: at('2026-03-01T03:00:00Z') }],
    [`${LISTS}/calls-2026-03-02.csv`, { data: fixture('calls.csv'), modified: at('2026-03-02T10:00:00Z') }],
  ]);

/** A PBX for the kit: the same questions as over SFTP, carried by the kit's own made-up network. */
class Pbx implements World {
  now = new Date(0);
  files = files();
  closed = new Set<string>();
  asked: string[] = [];
  /** A folder with more files can't be listed. */
  most = 20_000;
  private n = 0;

  add(name = `out-15555550199-101-20260302-130000-17724564${String(++this.n).padStart(2, '0')}.9.wav`, folder = '2026/03/02', data = 'new sounds'): string {
    this.files.set(`${ROOT}/${folder}/${name}`, { data: Buffer.from(data), modified: this.now });
    return `recording ${name}`;
  }
  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.path === '/login') return r.headers.authorization === 'Bearer made-up-pbx-password' ? answerJson({ key: 'made-up-server' }) : answerJson({}, 401);
    const p = r.query.path;
    if (r.path === '/file') {
      this.asked.push(p.split('/').pop()!);
      const f = this.files.get(p);
      return f && !this.closed.has(p) ? answerFile(f.data, 'audio/wav') : answerJson({}, 404);
    }
    const inside = [...this.files].filter(([k]) => k.startsWith(`${p}/`)).map(([k, f]) => ({ k, name: k.slice(p.length + 1), f }));
    const deep = Number(r.query.deep);
    if (!inside.length || inside.some(({ k, name }) => [...this.closed].some((c) => k.startsWith(`${c}/`) && (c === p || c.slice(p.length + 1).split('/').length <= deep) && name))) return answerJson({}, 404);
    const seen = inside.filter(({ name }) => name.split('/').length <= deep + 1);
    if (seen.length > this.most) return answerJson({}, 409);
    return answerJson(seen.map(({ k, name, f }) => ({ name, path: k, size: f.data.length, modified: f.modified.toISOString() })).sort((a, b) => (a.name < b.name ? -1 : 1)));
  }
}
const overKit = async (login: { password?: string }, ctx: Ctx): Promise<RemoteFolder> => {
  const http = ctx.http.with({ base: 'https://pbx.example.com', auth: { bearer: login.password ?? '' } });
  let broken = false;
  const get = async <T>(ask: () => Promise<T>, why: string): Promise<T> => {
    if (broken) throw new Problem('network', 'The SFTP server ended the connection.');
    try {
      return await ask();
    } catch (err) {
      if (err instanceof Problem && err.kind === 'gone') throw new Problem('setup', why);
      if (err instanceof Problem && err.more.status === 409) throw new Problem('setup', 'The folder on the SFTP server holds more than 20000 files. Choose a smaller folder.');
      // A broken answer ends a real connection too.
      if (err instanceof Problem && (err.kind === 'format' || err.kind === 'service' || err.kind === 'network')) broken = true;
      throw err;
    }
  };
  const { key } = await http.json<{ key: string }>('/login');
  return {
    serverKey: key,
    list: (folder, deep = 3) => get(() => http.json<RemoteFile[]>('/list', { query: { path: folder, deep } }), `The folder "${folder}" can't be opened on the SFTP server.`),
    stream: async function* (p) {
      yield* await get(() => http.stream('/file', { query: { path: p } }), 'The SFTP server broke off while a file was read.');
    },
    close: () => undefined,
  };
};

/** Half of the real bytes of these files, and then the connection is gone. */
function halfway(b: Bench<Pbx>, is: (name: string) => boolean): { on: boolean; times: number } {
  const state = { on: true, times: 0 };
  const own = b.deps.fetch!;
  Object.assign(b.deps, {
    fetch: async (address: string, init: RequestInit) => {
      const r = await own(address, init);
      const url = new URL(address);
      if (!state.on || r.status !== 200 || url.pathname !== '/file' || !is(url.searchParams.get('path')!)) return r;
      const data = new Uint8Array(await r.arrayBuffer());
      state.times += 1;
      return new Response(new ReadableStream({ start: (c) => c.enqueue(data.subarray(0, data.length / 2)), pull: (c) => c.error(new Error('socket')) }), { headers: r.headers });
    },
  });
  return state;
}

/** 30 days with 20 recordings each. */
function large(): Pbx {
  const w = new Pbx();
  w.files.clear();
  for (let d = 0; d < 30; d++) {
    const day = new Date(Date.parse('2026-01-31T00:00:00Z') + d * DAY);
    const name = day.toISOString().slice(0, 10);
    for (let i = 0; i < 20; i++) w.files.set(`${ROOT}/${name.replaceAll('-', '/')}/in-15555550100-15555550123-${name.replaceAll('-', '')}-1000${10 + i}-${day.getTime() / 1000 + 36_000 + i}.1.wav`, { data: Buffer.from('sounds'), modified: new Date(day.getTime() + 36_100_000) });
  }
  return w;
}

const fields = { host: 'pbx.example.com', port: '22', user: 'archive', password: 'made-up-pbx-password', folder: ROOT, calls: LISTS };
const spec: ConnectorSpec<Pbx> = {
  connector: freepbx(overKit),
  fields,
  world: () => new Pbx(),
  items: [`recording ${IN}`, `recording ${OUT}`, `recording ${QUEUE}`, `recording ${OLD}`, `recording ${FLAT}`, 'call 1772442000.42 77', 'call 1772443200.44 79', 'call 1772204400.50 85'],
  addNew: (w) => w.add(),
  edit: (w) => {
    w.files.set(`${ROOT}/2026/03/02/${IN}`, { data: Buffer.from('sounds of the morning, and more'), modified: w.now });
    return `recording ${IN}`;
  },
  remove: { none: 'The PBX keeps no list of deleted recordings.' },
  attachment: { item: `recording ${IN}`, name: IN, data: 'sounds of the morning' },
  real: () => ({ world: large(), items: 600 }),
  look: (items) => {
    expect(items.get(`recording ${IN}`)).toMatchObject({ kind: 'recording', account: '15555550100', direction: 'in', title: 'Recording: Incoming call', sender: { address: '+15555550123' }, recipients: [{ address: '+15555550100' }], sentAt: '2026-03-02T09:00:00.000Z', conversation: { id: '1772442000.42' } });
    expect(items.get(`recording ${OUT}`)).toMatchObject({ account: '101', direction: 'out', sender: { address: '101' }, recipients: [{ address: '+15555550123' }] });
    expect(items.get(`recording ${QUEUE}`)).toMatchObject({ account: '600', title: 'Recording: Queue 600' });
    expect(items.get(`recording ${OLD}`)).toMatchObject({ direction: 'internal', title: 'Recording: Internal call', sentAt: '2024-02-29T16:00:00.000Z' });
    expect(items.get(`recording ${FLAT}`)).toMatchObject({ sentAt: '2010-01-31T15:11:12.000Z' });
    expect(items.get('call 1772442000.42 77')).toMatchObject({ kind: 'call', account: '101', title: 'Incoming call, 3:05', sender: { name: 'Sam Sample', address: '+15555550123' }, recipients: [{ name: 'Pat Example', address: '101' }], conversation: { id: '1772442000.42' }, extra: { recording: IN, rang: 15 } });
    expect(items.get('call 1772443200.44 79')).toMatchObject({ account: '101', direction: 'internal', title: 'Internal call, no answer', recipients: [{ name: 'Kim, Example', address: '102' }] });
    expect(items.get('call 1772204400.50 85')).toMatchObject({ direction: 'out', title: 'Outgoing call, 1:00', sender: { name: 'Pat "P\tE" Example', address: '101' } });
  },
};
describeConnector(import.meta.dirname, spec);

const start = async (world = new Pbx(), more: Record<string, string> = {}) => {
  const b = new Bench(spec, world);
  const k = await b.connect({ ...fields, ...more });
  const all = async () => {
    let r = await b.run(k.id);
    for (let i = 0; r.state === 'more' && i < 60; i++) r = await b.run(k.id);
    return r.state;
  };
  return { b, k, world, all, versions: (id: string) => b.items().filter((i) => i.sourceId === id).sort((x, y) => x.versionNumber - y.versionNumber) };
};

it('leaves a call that is still going on, and takes it complete, also after midnight', async () => {
  const { b, k, world, versions } = await start();
  await b.runToEnd(k.id);
  b.pass(11.9 * 60 * MINUTE);
  const name = 'out-15555550199-101-20260302-235500-1772495700.9.wav';
  const id = world.add(name, '2026/03/02', 'half');
  await b.runToEnd(k.id);
  expect(versions(id)).toHaveLength(0);
  b.pass(20 * MINUTE);
  world.add(name, '2026/03/02', 'half and half');
  await b.runToEnd(k.id);
  expect(versions(id)).toHaveLength(0);
  b.pass(20 * MINUTE);
  await b.runToEnd(k.id);
  expect(versions(id)).toHaveLength(1);
  expect(Buffer.from(b.file(versions(id)[0], name)!).toString()).toBe('half and half');
});

it('compares the whole week once a day, for files that were copied back with an old date', async () => {
  const { b, k, world, versions } = await start();
  await b.runToEnd(k.id);
  const name = 'out-15555550199-101-20260228-100000-1772294400.9.wav';
  world.files.set(`${ROOT}/2026/02/28/${name}`, { data: Buffer.from('restored'), modified: at('2026-02-28T16:00:00Z') });
  b.pass(20 * MINUTE);
  await b.runToEnd(k.id);
  expect(versions(`recording ${name}`)).toHaveLength(0);
  b.pass(DAY);
  await b.runToEnd(k.id);
  expect(versions(`recording ${name}`)).toHaveLength(1);
});

it('says that a folder can\'t be read, copies everything else, and doesn\'t take a day without calls for a fault', async () => {
  const world = new Pbx();
  world.closed.add(`${ROOT}/2026/01/15`);
  const { b, k, all } = await start(world);
  expect(await all()).toBe('done');
  expect((await b.connection(k.id)).partError).toMatchObject({ kind: 'permission', message: expect.stringContaining('2026/01.') });
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(spec.items.filter((i) => !i.includes(QUEUE)).sort());
  // It is told as long as it is so, and made up for a day after the right is there.
  b.pass(20 * MINUTE);
  expect(await all()).toBe('done');
  expect((await b.connection(k.id)).partError).toBeDefined();
  world.closed.clear();
  b.pass(DAY);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('makes up for a whole year that was closed', async () => {
  const world = new Pbx();
  world.closed.add(`${ROOT}/2024`);
  const { b, k, versions } = await start(world);
  await b.runToEnd(k.id);
  expect(versions(`recording ${OLD}`)).toHaveLength(0);
  expect((await b.connection(k.id)).partError?.message).toContain('2024');
  world.closed.clear();
  b.pass(DAY);
  await b.runToEnd(k.id);
  expect(versions(`recording ${OLD}`)).toHaveLength(1);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('says which folder has too many files, copies the others, and takes it when there are fewer', async () => {
  const world = new Pbx();
  for (let i = 0; i < 9; i++) world.add(`in-15555550100-15555550123-20260110-10000${i}-176804640${i}.1.wav`, '2026/01/10');
  for (const f of world.files.values()) if (f.modified.getTime() === 0) f.modified = at('2026-01-10T15:00:00Z');
  world.most = 8;
  const { b, k } = await start(world);
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'Folders with too many files', message: expect.stringContaining('2026/01/10') });
  expect(b.items()).toHaveLength(spec.items.length);
  world.most = 20_000;
  b.pass(DAY);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length + 9);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('says that too many files lie outside of the folders of days, and copies the days', async () => {
  const world = new Pbx();
  for (let i = 0; i < 4; i++) world.files.set(`${ROOT}/20100131-10111${i}-126495067${i}.1.wav`, { data: Buffer.from('x'), modified: at('2010-01-31T15:12:12Z') });
  world.most = 3;
  const { b, k } = await start(world);
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).partError?.message).toContain(ROOT);
  expect(b.items()).toHaveLength(spec.items.length - 1);
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('20,000') });
});

it('keeps a note of a recording that is not given out or is empty, and goes on', async () => {
  const world = new Pbx();
  world.closed.add(`${ROOT}/2026/02/27/${OUT}`);
  world.files.get(`${ROOT}/2026/01/15/${QUEUE}`)!.data = Buffer.alloc(0);
  const { b, all, versions } = await start(world);
  await all();
  expect(versions(`recording ${OUT}`)).toMatchObject([{ missing: [{ reason: expect.stringContaining('right to read it') }] }]);
  expect(versions(`recording ${QUEUE}`)).toMatchObject([{ missing: [{ reason: 'The file on the PBX is empty.' }] }]);
  expect(b.items()).toHaveLength(8);
});

it('isn\'t stopped by recordings in a row that the user can\'t read, and fetches them when the right is there', async () => {
  const world = new Pbx();
  const names = [1, 2, 3, 4, 5].map((i) => `in-15555550100-15555550123-20260110-10000${i}-176804640${i}.1.wav`);
  for (const name of names) {
    world.files.set(`${ROOT}/2026/01/10/${name}`, { data: Buffer.from(name), modified: at('2026-01-10T15:00:00Z') });
    world.closed.add(`${ROOT}/2026/01/10/${name}`);
  }
  const { b, k, versions } = await start(world);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length + names.length);
  expect((await b.connection(k.id)).lastError).toBeUndefined();
  expect((await b.connection(k.id)).partError).toMatchObject({ kind: 'permission' });
  world.closed.clear();
  for (let i = 0; i < 4; i++) {
    b.pass(12 * 60 * MINUTE);
    await b.runToEnd(k.id);
  }
  for (const name of names) expect(Buffer.from(b.file(versions(`recording ${name}`).at(-1)!, name)!).toString()).toBe(name);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('isn\'t stopped by a call list the user can\'t read, says so, and reads it when the right is there', async () => {
  const world = new Pbx();
  world.closed.add(`${LISTS}/calls-2026-03-01.csv`);
  const { b, k, versions } = await start(world);
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(spec.items.filter((i) => i !== 'call 1772204400.50 85').sort());
  for (let i = 0; i < 2; i++) {
    expect((await b.connection(k.id)).lastError).toBeUndefined();
    expect((await b.connection(k.id)).partError).toMatchObject({ part: 'Call lists', kind: 'permission' });
    b.pass(20 * MINUTE);
    await b.runToEnd(k.id);
  }
  world.closed.clear();
  b.pass(20 * MINUTE);
  await b.runToEnd(k.id);
  expect(versions('call 1772204400.50 85')).toHaveLength(1);
  expect((await b.connection(k.id)).partError).toBeUndefined();
  // Read once, like the others.
  world.asked = [];
  b.pass(20 * MINUTE);
  await b.runToEnd(k.id);
  expect(world.asked).toEqual([]);
});

/** One run a day, and none of them may fail. */
const days = async (b: Bench<Pbx>, id: string, n: number) => {
  for (let d = 0; d < n; d++) {
    b.pass(DAY);
    await b.runToEnd(id);
    const c = await b.connection(id);
    expect([c.lastError, c.failures ?? 0]).toEqual([undefined, 0]);
  }
};
const theList = (rows: number) => {
  const [head, line] = fixture('calls.csv').toString().trim().split('\n');
  return Buffer.from(`${head}\n${Array.from({ length: rows }, (_x, i) => line.replace(/,77$/, `,${i}`)).join('\n')}\n`);
};

it('isn\'t stopped by a call list that breaks off in the middle each time, copies the rest of it once, and says so', async () => {
  const world = new Pbx();
  world.files.set(`${LISTS}/calls-2026-02-15.csv`, { data: theList(40), modified: at('2026-02-15T03:00:00Z') });
  const { b, k } = await start(world);
  const cut = halfway(b, (p) => p.endsWith('calls-2026-02-15.csv'));
  await b.runToEnd(k.id);
  const calls = () => b.items().filter((i) => /^call 1772442000\.42 /.test(i.sourceId)).map((i) => i.sourceId);
  // Everything else: the other lists, and the recordings of all years.
  const others = () => b.items().map((i) => i.sourceId).filter((i) => spec.items.includes(i)).sort();
  expect(others()).toEqual([...spec.items].sort());
  const half = calls().length;
  expect(half).toBeGreaterThan(5);
  expect(half).toBeLessThan(40);
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'Call lists', message: expect.stringContaining('The call list "calls-2026-02-15.csv" can\'t be read to its end.') });
  const id = world.add();
  await days(b, k.id, 3);
  expect(cut.times).toBeGreaterThan(3);
  expect(calls()).toHaveLength(half);
  expect(b.items().some((i) => i.sourceId === id)).toBe(true);
  // The rows before the break aren't gone through again.
  b.pass(86_400_000);
  expect((await b.runToEnd(k.id)).known).toBe(0);
  cut.on = false;
  await days(b, k.id, 2);
  expect(new Set(calls()).size).toBe(41);
  expect(calls()).toHaveLength(41);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('isn\'t stopped by a wrong call list that breaks off in the middle, and keeps it when it comes', async () => {
  const world = new Pbx();
  const wrong = `name;color\n${'map;green\n'.repeat(200)}`;
  world.files.set(`${LISTS}/calls-2026-02-20.csv`, { data: Buffer.from(wrong), modified: at('2026-02-20T03:00:00Z') });
  const { b, k, versions } = await start(world);
  const cut = halfway(b, (p) => p.endsWith('calls-2026-02-20.csv'));
  await b.runToEnd(k.id);
  await days(b, k.id, 2);
  expect(cut.times).toBeGreaterThan(0);
  expect(new Set(b.items().map((i) => i.sourceId))).toEqual(new Set([...spec.items, 'list calls-2026-02-20.csv']));
  cut.on = false;
  await days(b, k.id, 3);
  const list = versions('list calls-2026-02-20.csv').filter((i) => i.files.some((f) => f.name === 'calls-2026-02-20.csv'));
  expect(list).toHaveLength(1);
  expect(Buffer.from(b.file(list[0], 'calls-2026-02-20.csv')!).toString()).toBe(wrong);
});

it('isn\'t stopped by a recording that breaks off in the middle each time, and gets it once later', async () => {
  const { b, k, versions } = await start();
  const cut = halfway(b, (p) => p.endsWith(QUEUE));
  await b.runToEnd(k.id);
  await days(b, k.id, 3);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...spec.items].sort());
  expect(versions(`recording ${QUEUE}`)[0].missing).toMatchObject([{ reason: expect.stringContaining('asked for again') }]);
  cut.on = false;
  await days(b, k.id, 4);
  expect(versions(`recording ${QUEUE}`).map((i) => b.file(i, QUEUE)?.length)).toEqual([undefined, 'sounds of the queue'.length]);
});

it.each([['the day', '2026/01/15', ROOT], ['the month', '2026/01', ROOT], ['the year', '2026', ROOT], ['the month, with a folder that begins without a slash', '2026/01', ROOT.slice(1)]])('waits for a recording without the right although the folder of %s is closed too by then', async (_what, folder, root) => {
  const world = new Pbx();
  if (root !== ROOT) world.files = new Map([...world.files].map(([p, f]) => [p.replace(ROOT, root), f]));
  world.closed.add(`${root}/2026/01/15/${QUEUE}`);
  const { b, k, versions } = await start(world, { folder: root });
  await b.runToEnd(k.id);
  world.closed.add(`${root}/${folder}`);
  await days(b, k.id, 6);
  expect(versions(`recording ${QUEUE}`)).toMatchObject([{ missing: [{ reason: expect.stringContaining('once a day') }] }]);
  world.closed.clear();
  await days(b, k.id, 3);
  expect(versions(`recording ${QUEUE}`).map((i) => b.file(i, QUEUE)?.length)).toEqual([undefined, 'sounds of the queue'.length]);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it.each([['alone', () => false], ['with its whole month', (p: string) => p.includes('/2026/01/')], ['with its whole year', (p: string) => p.includes('/2026/')]] as const)('doesn\'t wait for a recording without the right that was deleted %s', async (_what, also) => {
  const world = new Pbx();
  const file = `${ROOT}/2026/01/15/${QUEUE}`;
  world.closed.add(file);
  const { b, k } = await start(world);
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).partError).toBeDefined();
  for (const p of [...world.files.keys()]) if (p === file || (p.startsWith(ROOT) && also(p))) world.files.delete(p);
  await days(b, k.id, 5);
  expect((await b.connection(k.id)).partError).toBeUndefined();
  world.asked = [];
  await days(b, k.id, 2);
  expect(world.asked).not.toContain(QUEUE);
});

it('goes on in the middle of a long call list instead of reading it from its start in every run', async () => {
  const world = new Pbx();
  world.files.clear();
  world.add();
  const [head, line] = fixture('calls.csv').toString().trim().split('\n');
  world.files.set(`${LISTS}/calls-2026-03-02.csv`, { data: Buffer.from(`${head}\n${Array.from({ length: 3000 }, (_x, i) => line.replace(/,77$/, `,${i}`)).join('\n')}\n`), modified: at('2026-03-02T10:00:00Z') });
  const { b, k } = await start(world);
  const put = b.archive.put.bind(b.archive);
  b.archive.put = async (...a: Parameters<typeof put>) => {
    b.pass(100);
    return put(...a);
  };
  const r = await b.runToEnd(k.id, 60_000);
  expect(r.runs).toBeGreaterThan(3);
  expect(b.items().filter((i) => i.kind === 'call')).toHaveLength(3000);
  // After a break only what came since the last saved place is read once more.
  expect(r.known).toBeLessThan(500 * r.runs);
});

it('keeps a wrong call list as it is, says so once, and reads the others', async () => {
  const world = new Pbx();
  world.files.set(`${LISTS}/calls-2026-02-20.csv`, { data: Buffer.from('name;color\nmap;green\n'), modified: at('2026-02-20T03:00:00Z') });
  const { b, k, all, versions } = await start(world);
  expect(await all()).toBe('done');
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'Call lists', message: expect.stringContaining('isn\'t a call list') });
  expect(versions('list calls-2026-02-20.csv')).toHaveLength(1);
  b.pass(60 * MINUTE);
  expect(await all()).toBe('done');
  expect(b.items()).toHaveLength(9);
});

it('goes on in the middle of a day and of a list, and asks for each file once', async () => {
  const world = new Pbx();
  world.now = at('2026-02-01T00:00:00Z');
  for (let i = 0; i < 45; i++) world.add(`in-15555550100-15555550123-20251103-100000-17621928${String(i).padStart(2, '0')}.1.wav`, '2025/11/03');
  const line = fixture('calls.csv').toString().trim().split('\n');
  world.files.set(`${LISTS}/calls-2026-03-02.csv`, { data: Buffer.from(`${line[0]}\n${Array.from({ length: 1200 }, (_x, i) => line[1].replace(/,77$/, `,${i}`)).join('\n')}\n`), modified: at('2026-03-02T10:00:00Z') });
  const { b, k } = await start(world);
  b.requestMs = 2000;
  const r = await b.runToEnd(k.id, 60_000);
  expect(r.runs).toBeGreaterThan(2);
  expect(b.items()).toHaveLength(5 + 45 + 1201);
  expect(world.asked.filter((n) => n.includes('20251103'))).toHaveLength(45);
});

it('starts at the chosen day', async () => {
  const b = new Bench(spec, new Pbx());
  const k = await addConnection(b.deps, b.entry, { fields, since: '2026-02-01' });
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sentAt).sort()[0] >= '2026-02-01').toBe(true);
  expect(b.requests.some((r) => r.includes('2025'))).toBe(false);
});

it('reads the names FreePBX gives its files', () => {
  expect(readName('exten-102-101-20240229-110000-pbx1-1709222400.3.wav')).toEqual({ way: 'exten', to: '102', from: '101', uniqueid: 'pbx1-1709222400.3' });
  expect(readName('out-*98-unknown-20240229-110000-1709222400.3.mp3')).toMatchObject({ to: '*98', from: 'unknown' });
  expect(readName('meeting.wav')).toBeUndefined();
  // A conference and a paging have no word in front.
  expect(readName('8000-8000-always-20260302-090000-1772442000.42.wav')).toEqual({ way: 'conf', to: '8000', from: '', uniqueid: '1772442000.42' });
  expect(readName('600-101-always-20260302-090000-pbx1-1772442000.42.wav')).toEqual({ way: 'page', to: '600', from: '101', uniqueid: 'pbx1-1772442000.42' });
  expect(readName(FLAT)).toBeUndefined();
});

describe('over real SFTP', () => {
  let server: FakeSftp | undefined;
  afterEach(() => server?.close());
  const pair = newKeyPair();

  const ready = async (more: Record<string, string> = {}) => {
    server = await startFakeSftp({ user: 'archive', password: 'made-up-pbx-password', publicKey: pair.public });
    for (const [k, v] of files()) server.files.set(k, v);
    const b = new Bench({ ...spec, connector }, new Pbx());
    const k = await b.connect({ ...fields, host: '127.0.0.1', port: String(server.port), ...more });
    return { b, k };
  };

  it('copies everything with an SSH key, and nothing twice', async () => {
    const { b, k } = await ready({ password: '', sshKey: pair.private });
    expect(await b.test(k.id)).toMatchObject({ ok: true, message: expect.stringMatching(/2 recordings.*calls-2026-03-02\.csv/) });
    await b.runToEnd(k.id);
    expect(b.items().map((i) => i.sourceId).sort()).toEqual([...spec.items].sort());
    b.pass(20 * MINUTE);
    expect((await b.runToEnd(k.id)).stored).toBe(0);
  });

  it('takes a very large recording piece by piece', async () => {
    const { b, k } = await ready();
    server!.files.set(`${ROOT}/2026/02/27/${OUT}`, { data: Buffer.alloc(110 * 1024 * 1024, 7), modified: at('2026-02-27T15:01:00Z') });
    await b.runToEnd(k.id);
    const item = b.items().find((i) => i.sourceId === `recording ${OUT}`)!;
    expect(item.files.find((f) => f.name === OUT)?.size).toBe(110 * 1024 * 1024);
  }, 60_000);

  it('says what is wrong: password, folder, another server', async () => {
    const { b, k } = await ready({ password: 'a wrong one' });
    expect((await b.test(k.id)).message).toMatch(/refused the user name, password or key/);
    const k2 = await b.connect({ ...fields, host: '127.0.0.1', port: String(server!.port), folder: '/nowhere' });
    expect((await b.test(k2.id)).message).toMatch(/"\/nowhere" can't be opened/);
    const k3 = await b.connect({ ...fields, host: '127.0.0.1', port: String(server!.port) });
    await b.runToEnd(k3.id);
    const port = server!.port;
    await server!.close();
    server = await startFakeSftp({ user: 'archive', password: 'made-up-pbx-password' }, undefined, port);
    for (const [n, v] of files()) server.files.set(n, v);
    b.pass(20 * MINUTE);
    expect((await b.run(k3.id)).state).toBe('failed');
    expect((await b.connection(k3.id)).lastError?.message).toMatch(/"Yes" at "Take the new key of the PBX"/);
    // A new key is taken when the person says so, and only this one.
    const say = async (newKey: string) => changeConnection(b.deps, b.entry, await b.connection(k3.id), { fields: { newKey } });
    await say('yes');
    expect(await b.test(k3.id)).toMatchObject({ ok: true });
    await b.runToEnd(k3.id);
    await server!.close();
    server = await startFakeSftp({ user: 'archive', password: 'made-up-pbx-password' }, undefined, port);
    for (const [n, v] of files()) server.files.set(n, v);
    expect((await b.test(k3.id)).ok).toBe(false);
    await say('yes');
    expect(await b.test(k3.id)).toMatchObject({ ok: false, message: expect.stringContaining('choose "No"') });
    await say('no');
    expect((await b.test(k3.id)).ok).toBe(false);
    await say('yes');
    expect((await b.test(k3.id)).ok).toBe(true);
  });

  it('knows the words with which the core says that a folder has too many files', () => {
    const said = /`(The folder on the SFTP server holds more than [^`]*)`/.exec(readFileSync(path.join(import.meta.dirname, '../../core/sftp.ts'), 'utf8'))?.[1];
    expect(isFull(new Problem('setup', said!.replace('${MOST_FILES}', '20000')))).toBe(true);
  });

  it('tells of a wrong key only what helps', async () => {
    const { b } = await ready();
    const k = await b.connect({ ...fields, host: '127.0.0.1', port: String(server!.port), password: '', sshKey: '' });
    expect((await b.test(k.id)).message).toMatch(/password or an SSH key/);
  });
});
