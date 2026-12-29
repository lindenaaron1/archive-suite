import { expect, it } from 'vitest';
import { readCursor } from '../../core/connections.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile, older } from '../_shared/bad-file.test-help.js';
import connector from './index.js';

type Row = Record<string, any> & { id: string; createdAt: string };
const KEY = 'made-up-quo-key-1';

/** Answers like the API of version 2026-03-30: newest first, bounds as the page says, marks that run out. */
class Quo implements World {
  now = new Date(0);
  data = fixtureJson(import.meta.dirname, 'quo.json') as { lines: Row[]; users: Row[]; messages: Row[]; calls: Row[]; recordings: Record<string, Row[]>; transcripts: Record<string, Row[]> };
  files: Record<string, string | Uint8Array> = { '/map.jpg': 'a map', '/vm1.mp3': 'voicemail sounds', '/cr1.mp3': 'first sounds', '/cr2.mp3': 'second sounds' };
  /** Marks of pages, by name. Emptied: they have run out. */
  marks = new Map<string, number>();
  size = 2;
  private n = 0;

  add(more: object = {}): string {
    const id = `AC9${++this.n}`;
    this.data.messages.push({ ...this.data.messages[1], id, text: id, createdAt: this.now.toISOString(), ...more });
    return id;
  }
  list(r: FakeRequest, all: readonly object[], size = Math.min(this.size, Number(r.query.limit))): FakeAnswer {
    if (Number(r.query.limit) > 50) return answerJson({ title: 'Bad Request', message: 'Validation failed for 1 field.', errors: [{ path: '/query/limit' }] }, 400);
    const from = r.query.after === undefined ? 0 : this.marks.get(r.query.after);
    if (from === undefined) return answerJson({ title: 'Bad Request', message: 'Invalid cursor.' }, 400);
    const next = from + size < all.length ? `mark-${r.path}-${++this.n}` : null;
    if (next) this.marks.set(next, from + size);
    return answerJson({ data: all.slice(from, from + size), nextCursor: next });
  }
  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.at.startsWith('files.example.com/')) {
      if (r.headers.authorization) return answerJson({}, 400);
      const f = this.files[r.path];
      return f === undefined ? answerJson({}, 404) : answerFile(f);
    }
    if (r.url.host !== 'api.quo.com') return undefined;
    if (r.headers.authorization !== KEY) return answerJson({ title: 'Unauthorized' }, 401);
    if (r.headers['quo-api-version'] !== '2026-03-30') return answerJson({ title: 'Bad Request' }, 400);
    if (r.path === '/phone-numbers') return this.list(r, this.data.lines);
    if (r.path === '/users') return this.list(r, this.data.users);
    const newest = (l: Row[]) => [...l].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (r.path === '/messages') return this.list(r, newest(this.data.messages).filter((m) => (!r.query['createdAt[gt]'] || m.createdAt > r.query['createdAt[gt]']) && (!r.query['createdAt[lt]'] || m.createdAt < r.query['createdAt[lt]'])));
    if (r.path === '/calls') return this.list(r, newest(this.data.calls).filter((m) => (!r.query['createdAt[gte]'] || m.createdAt >= r.query['createdAt[gte]']) && (!r.query['createdAt[lte]'] || m.createdAt <= r.query['createdAt[lte]'])).map(({ summary, voicemail, ...c }) => ({ ...c, ...(r.query.include?.includes('summary') ? { summary } : {}), ...(voicemail && r.query.include?.includes('voicemail') ? { voicemail } : {}) })));
    const m = /^\/calls\/(\w+)\/(recordings|transcripts)$/.exec(r.path);
    if (m) return this.data.calls.some((c) => c.id === m[1]) ? this.list(r, this.data[m[2] as 'recordings'][m[1]] ?? []) : answerJson({ title: 'Not Found' }, 404);
    return undefined;
  }
}

/** 200 texts, and 150 calls with a recording and a transcript each. */
function large(): Quo {
  const w = new Quo();
  w.size = 50;
  const at = (i: number) => new Date(Date.parse('2026-02-20T00:00:00Z') + i * 60_000).toISOString();
  const [text, call] = [w.data.messages[1], w.data.calls.find((c) => c.id === 'AC11')!];
  const [recording, transcript] = [w.data.recordings.AC11[0], w.data.transcripts.AC11[0]];
  w.data.messages = Array.from({ length: 200 }, (_x, i) => ({ ...text, id: `ACT${i}`, createdAt: at(i) }));
  w.data.calls = Array.from({ length: 150 }, (_x, i) => ({ ...call, id: `ACC${i}`, createdAt: at(i), answeredAt: at(i), completedAt: at(i + 3) }));
  for (const c of w.data.calls) [w.data.recordings[c.id], w.data.transcripts[c.id]] = [[{ ...recording, id: `CR${c.id}` }], [transcript]];
  return w;
}

const spec: ConnectorSpec<Quo> = {
  connector,
  fields: { key: KEY },
  world: () => new Quo(),
  items: ['AC01', 'AC02', 'AC03', 'AC11', 'AC12', 'AC13'],
  addNew: (w) => w.add(),
  edit: { none: 'Texts and calls can\'t be changed at Quo.' },
  remove: { none: 'Quo doesn\'t report deletions.' },
  attachment: { item: 'AC01', name: 'attachment 1.jpg', data: 'a map' },
  real: () => ({ world: large(), items: 350 }),
  look: (items) => {
    expect(items.get('AC01')).toMatchObject({ account: 'PN100', direction: 'out', sender: { name: 'Pat Example', address: '+15555550100' }, recipients: [{ address: '+15555550123' }], conversation: { id: 'CN1' } });
    expect(items.get('AC02')).toMatchObject({ direction: 'in', text: 'Thank you!', recipients: [{ name: 'Front desk', address: '+15555550100' }] });
    expect(items.get('AC03')).toMatchObject({ account: 'PN101', conversation: { name: '+15555550125, +15555550124' } });
    expect(items.get('AC11')).toMatchObject({ kind: 'call', title: 'Incoming call, 3:05, completed', sender: { address: '+15555550123' }, recipients: [{ name: 'Pat Example', address: '+15555550100' }], text: 'Sam asked for the map.\n\nNext steps:\nSend the map\n\nPat Example: Hello, this is Pat.\n+15555550123: Hello. Where is the map?\nPat Example: I will send it.' });
    expect(items.get('AC11')!.files.map((f) => f.name)).toEqual(['call.json', 'recording.mp3', 'recording 2.mp3']);
    expect(items.get('AC12')).toMatchObject({ direction: 'out', title: 'Outgoing call, no answer', sender: { name: 'sam@example.com' } });
    expect(items.get('AC13')).toMatchObject({ text: 'Voicemail: Please call me back.', sender: { address: 'anonymous' } });
  },
};
describeConnector(import.meta.dirname, spec);

const HOUR = 3_600_000;
const start = async (world = new Quo()) => {
  const b = new Bench(spec, world);
  const k = await b.connect();
  return { b, k, world, versions: (id: string) => b.items().filter((i) => i.sourceId === id).sort((x, y) => x.versionNumber - y.versionNumber) };
};
const recent = (world: Quo, hoursAgo: number, more: object = {}) => {
  const at = new Date(Date.parse('2026-03-02T12:00:00Z') - hoursAgo * HOUR).toISOString();
  world.data.calls.push({ ...world.data.calls[0], id: 'AC20', createdAt: at, answeredAt: at, completedAt: at, ...more });
};

const old = () => {
  const w = new Quo();
  w.data = older(w.data);
  w.data.recordings.AC11.push({ ...w.data.recordings.AC11[0], id: 'CR3', url: 'https://files.example.com/cr3.mp3' });
  w.files['/cr3.mp3'] = 'third sounds';
  return w;
};
const elsewhere = (path: RegExp) => (r: FakeRequest) => r.url.host === 'files.example.com' && path.test(r.path);
describeBadFile('a picture', spec, { world: old, is: elsewhere(/map/), item: 'AC01', name: 'attachment 1.jpg', data: 'a map' });
describeBadFile('three recordings of one call', spec, { world: old, is: elsewhere(/cr\d/), item: 'AC11', name: 'recording.mp3', data: 'first sounds' });
describeBadFile('a voicemail', spec, { world: old, is: elsewhere(/vm1/), item: 'AC13', name: 'voicemail.mp3', data: 'voicemail sounds' });

it('keeps no address that opens a file without a sign-in', async () => {
  const { b, k, versions } = await start();
  await b.runToEnd(k.id);
  expect(b.requests.some((r) => r.includes('proof='))).toBe(true);
  expect(Buffer.from(b.file(versions('AC11')[0], 'call.json')!).toString()).toContain('files.example.com/cr1.mp3');
  expect(b.everythingWritten()).not.toContain('proof=');
});

it('leaves a call that is still going on for the next look, and stores it once when it is finished', async () => {
  const { b, k, world, versions } = await start();
  recent(world, 0.1, { status: 'in-progress', completedAt: null, duration: 0 });
  await b.runToEnd(k.id);
  expect(versions('AC20')).toHaveLength(0);
  Object.assign(world.data.calls.at(-1)!, { status: 'completed', duration: 300, completedAt: '2026-03-02T12:10:00.000Z' });
  world.data.recordings.AC20 = [world.data.recordings.AC11[0]];
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(versions('AC20').map((i) => i.files.length)).toEqual([2]);
});

it('adds a recording and a transcript that come hours later, as a second version', async () => {
  const { b, k, world, versions } = await start();
  recent(world, 3);
  world.data.recordings.AC20 = [{ ...world.data.recordings.AC11[0], id: 'CR9', status: 'processing', url: null, type: null }];
  await b.runToEnd(k.id);
  expect(versions('AC20')).toMatchObject([{ missing: [{ name: 'recording.mp3', reason: 'Quo has no file for this recording (processing).' }] }]);
  world.data.recordings.AC20 = [{ ...world.data.recordings.AC11[0], id: 'CR9' }];
  world.data.transcripts.AC20 = [world.data.transcripts.AC11[0]];
  for (let i = 0; i < 34; i++) {
    b.pass(HOUR);
    await b.runToEnd(k.id);
  }
  expect(versions('AC20')).toHaveLength(2);
  expect(versions('AC20')[1].text).toContain('Pat Example: Hello, this is Pat.');
  expect(versions('AC20')[1].files.map((f) => f.name)).toEqual(['call.json', 'recording.mp3']);
});

it('keeps a call whose recording was deleted, and says so', async () => {
  const { b, k, world, versions } = await start();
  world.data.recordings.AC11[1] = { ...world.data.recordings.AC11[1], status: 'deleted', url: null, type: null };
  delete world.files['/cr1.mp3'];
  await b.runToEnd(k.id);
  expect(versions('AC11')[0].missing).toMatchObject([{ name: 'recording 2.mp3', reason: 'The recording was deleted at Quo.' }, { name: 'recording.mp3', reason: expect.stringContaining('404') }]);
});

it('goes on with the older ones when the mark of a page has run out', async () => {
  const { b, k, world } = await start();
  for (let i = 0; i < 9; i++) world.add({ createdAt: new Date(Date.parse('2026-02-20T00:00:00Z') + i * HOUR).toISOString() });
  b.requestMs = 4000;
  // In the middle of a list, and hours later the mark is no longer good.
  for (let i = 0; i < 30 && !/"next":"mark/.test(JSON.stringify((await readCursor(b.deps, k.id))?.cursor ?? '')); i++) await b.run(k.id, 60_000);
  expect(JSON.stringify((await readCursor(b.deps, k.id))!.cursor)).toContain('"next":"mark');
  world.marks.clear();
  b.requestMs = 40;
  b.pass(6 * HOUR);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length + 9);
});

it('one recording that is refused doesn\'t stop the others, and is told', async () => {
  const { b, k } = await start();
  b.disturb = (r) => (r.path === '/calls/AC11/recordings' ? answerJson({ title: 'Forbidden' }, 403) : undefined);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
  const c = await b.connection(k.id);
  expect(c.lastError).toBeUndefined();
  expect(c.partError?.message).toMatch(/owner or an administrator/);
});

it('takes a very large recording piece by piece', async () => {
  const { b, k, world, versions } = await start();
  world.files['/cr1.mp3'] = new Uint8Array(120 * 1024 * 1024);
  await b.runToEnd(k.id);
  expect(versions('AC11')[0].files.find((f) => f.name === 'recording.mp3')?.size).toBe(120 * 1024 * 1024);
}, 60_000);

it('calls a complete text always by the same word, with or without a picture, and never stores it again', async () => {
  const { b, k, versions } = await start();
  await b.runToEnd(k.id);
  expect(['AC01', 'AC02', 'AC03'].map((id) => versions(id).map((i) => i.version))).toEqual([['text'], ['text'], ['text']]);
  // Everything is read anew, as after a new start of the connection.
  await b.table.change('CONNECTIONS', k.id, { set: { cursor: undefined }, mustExist: true });
  const other = await b.connect();
  b.requests.length = 0;
  expect((await b.runToEnd(other.id)).stored).toBe(0);
  expect(b.requests.some((r) => r.includes('/map.jpg'))).toBe(false);
});

it('stores a text without its picture under another word, and as the complete one when the picture comes', async () => {
  const { b, k, world, versions } = await start(old());
  b.disturb = (r) => (elsewhere(/map/)(r) ? answerJson({}, 500) : undefined);
  await b.runToEnd(k.id);
  expect(versions('AC01')).toHaveLength(1);
  expect(versions('AC01')[0].version).not.toBe('text');
  b.disturb = undefined;
  for (let d = 0; d < 4; d++) {
    b.pass(24 * HOUR);
    await b.runToEnd(k.id);
  }
  expect(versions('AC01').map((i) => [i.version === 'text', i.files.length])).toEqual([[false, 1], [true, 2]]);
  world.marks.clear();
  const other = await b.connect();
  expect((await b.runToEnd(other.id)).stored).toBe(0);
});
