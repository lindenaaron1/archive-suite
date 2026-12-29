import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector from './index.js';

type Row = Record<string, any> & { sid: string };
const AC = 'AC00000000000000000000000000000001';
const SK = 'SK00000000000000000000000000000001';
const SECRET = 'made-up-twilio-secret';
const id = (kind: string, n: number) => `${kind}${String(n).padStart(32, '0')}`;
const rfc = (d: Date) => d.toUTCString().replace('GMT', '+0000');

/** Answers like the API of 2010-04-01: newest first, whole seconds, the address of the next page with a mark. */
class Twilio implements World {
  now = new Date(0);
  data = fixtureJson(import.meta.dirname, 'twilio.json') as { messages: Row[]; media: Record<string, Row[]>; calls: Row[]; recordings: Row[]; transcriptions: Record<string, Row[]> };
  audio: string | Uint8Array = 'sounds';
  host = 'api.twilio.com';
  size = 2;
  private marks = new Map<string, { sid: string; at: number }>();
  private n = 100;

  add(): string {
    const sid = id('SM', ++this.n);
    this.data.messages.push({ ...this.data.messages[1], sid, body: sid, date_sent: rfc(this.now), date_created: rfc(this.now) });
    return sid;
  }
  list(r: FakeRequest, key: string, all: Row[], time?: string, size = Math.max(this.size, 2)): FakeAnswer {
    let rows = all;
    if (time) {
      const [field, name] = time.split(' ');
      const [from, to] = [r.query[`${name}>`], r.query[`${name}<`]];
      if (from && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(from)) return answerJson({ code: 20001, message: 'Invalid date', status: 400 }, 400);
      rows = all.filter((x) => x[field] && (!from || Date.parse(x[field]) >= Date.parse(from)) && (!to || Date.parse(x[field]) <= Date.parse(to))).sort((a, b) => Date.parse(b[field]) - Date.parse(a[field]));
    }
    if (Number(r.query.PageSize ?? 50) > 1000) return answerJson({ code: 20001, status: 400 }, 400);
    // The mark names the last entry of the page before.
    const last = r.query.PageToken && this.marks.get(r.query.PageToken);
    const rest = last && time ? rows.filter((x) => Date.parse(x[time.split(' ')[0]]) <= last.at && x.sid !== last.sid) : rows;
    const part = rest.slice(0, size);
    const u = new URL(r.url);
    const page = Number(r.query.Page ?? 0);
    if (rest.length > size) {
      const token = `PA${part.at(-1)!.sid}`;
      this.marks.set(token, { sid: part.at(-1)!.sid, at: Date.parse(part.at(-1)![time!.split(' ')[0]]) });
      u.searchParams.set('Page', String(page + 1));
      u.searchParams.set('PageToken', token);
    }
    return answerJson({ [key]: part, page, page_size: size, next_page_uri: rest.length > size ? u.pathname + u.search : null, uri: r.url.pathname + r.url.search });
  }
  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.url.host !== this.host) return undefined;
    if (r.headers.authorization !== `Basic ${Buffer.from(`${SK}:${SECRET}`).toString('base64')}`) return answerJson({ code: 20003, message: 'Authenticate', status: 401 }, 401);
    const at = r.path.replace(`/2010-04-01/Accounts/${AC}/`, '');
    const gone = answerJson({ code: 20404, message: 'The requested resource was not found', status: 404 }, 404);
    if (at === 'Messages.json') return this.list(r, 'messages', this.data.messages, 'date_sent DateSent');
    if (at === 'Calls.json') return this.list(r, 'calls', this.data.calls, 'start_time StartTime');
    if (at === 'Recordings.json') return this.list(r, 'recordings', this.data.recordings, 'date_created DateCreated');
    let m = /^Messages\/(\w+)\/Media\.json$/.exec(at);
    if (m) return this.list(r, 'media_list', this.data.media[m[1]] ?? [], undefined, 50);
    m = /^Messages\/(\w+)\/Media\/(\w+)$/.exec(at);
    if (m) return this.data.media[m[1]]?.some((x) => x.sid === m![2]) ? answerFile(`file ${m[2].slice(-1)}`) : gone;
    m = /^(Messages|Recordings)\/(\w+)\.json$/.exec(at);
    if (m) return ((x) => (x ? answerJson(x) : gone))(this.data[m[1].toLowerCase() as 'messages'].find((x) => x.sid === m![2]));
    m = /^Calls\/(\w+)\.json$/.exec(at);
    if (m) return ((c) => (c ? answerJson(c) : gone))(this.data.calls.find((x) => x.sid === m![1]));
    m = /^Recordings\/(\w+)\/Transcriptions\.json$/.exec(at);
    if (m) return this.list(r, 'transcriptions', this.data.transcriptions[m[1]] ?? [], undefined, 50);
    m = /^Recordings\/(\w+)\.mp3$/.exec(at);
    if (m) return ((x) => (x?.status === 'completed' && String(r.query.RequestedChannels ?? 1) === String(x.channels) ? answerFile(this.audio, 'audio/mpeg') : gone))(this.data.recordings.find((x) => x.sid === m![1]));
    return undefined;
  }
}

/** 700 texts and 450 calls on pages of 200, and 120 recordings of these calls, with pages of 50. */
function large(): Twilio {
  const w = new Twilio();
  w.size = 200;
  const list = w.list.bind(w);
  w.list = (r, key, all, time, size) => list(r, key, all, time, size ?? Math.min(w.size, Number(r.query.PageSize ?? 50)));
  const at = (i: number) => rfc(new Date(Date.parse('2026-02-20T00:00:00Z') + i * 60_000));
  const { messages, calls, recordings } = w.data;
  w.data.messages = Array.from({ length: 700 }, (_x, i) => ({ ...messages[1], sid: id('SM', 1000 + i), date_sent: at(i), date_created: at(i) }));
  w.data.calls = Array.from({ length: 450 }, (_x, i) => ({ ...calls[0], sid: id('CA', 1000 + i), start_time: at(i), date_created: at(i) }));
  w.data.recordings = Array.from({ length: 120 }, (_x, i) => ({ ...recordings[0], sid: id('RE', 1000 + i), call_sid: id('CA', 1000 + i), start_time: at(i), date_created: at(i) }));
  return w;
}

const spec: ConnectorSpec<Twilio> = {
  connector,
  fields: { accountSid: AC, keySid: SK, keySecret: SECRET },
  world: () => new Twilio(),
  items: [id('MM', 1), id('SM', 2), id('SM', 3), id('CA', 1), id('CA', 2), id('CA', 3), id('RE', 1), id('RE', 2), id('RE', 3)],
  addNew: (w) => w.add(),
  edit: { none: 'A message can only be blanked or deleted.' },
  remove: { none: 'Twilio doesn\'t report deletions.' },
  attachment: { item: id('MM', 1), name: 'attachment 2.pdf', data: 'file 2' },
  real: () => ({ world: large(), items: 1270 }),
  look: (items) => {
    expect(items.get(id('MM', 1))).toMatchObject({ account: AC, direction: 'in', sender: { address: '+15555550123' }, recipients: [{ address: '+15555550100' }], sentAt: '2026-03-02T11:30:00.000Z' });
    expect(items.get(id('SM', 2))!.conversation?.id).toBe(items.get(id('MM', 1))!.conversation?.id);
    expect(items.get(id('SM', 3))).toMatchObject({ sender: { address: 'whatsapp:+15555550124' }, conversation: { name: '+15555550124' } });
    expect(items.get(id('CA', 1))).toMatchObject({ title: 'Incoming call, 3:05, completed', sender: { name: 'SAM EXAMPLE' }, extra: { forwardedFrom: '+15555550199' } });
    expect(items.get(id('CA', 2))).toMatchObject({ direction: 'out', conversation: { id: id('CA', 1) } });
    expect(items.get(id('RE', 1))).toMatchObject({ kind: 'recording', title: 'Recording, 3:04', text: 'Hello, the door is broken.', conversation: { id: id('CA', 1) }, sender: { address: '+15555550123' } });
    expect(items.get(id('RE', 2))).toMatchObject({ extra: { encrypted: true }, missing: [{ name: 'caller and called number' }] });
    expect(items.get(id('RE', 3))).toMatchObject({ missing: [{ name: 'recording.mp3', reason: 'Twilio has no audio for this recording.' }] });
  },
};
describeConnector(import.meta.dirname, spec);

const start = async (world = new Twilio(), fields = spec.fields) => {
  const b = new Bench(spec, world);
  const k = await b.connect(fields);
  return { b, k, world, versions: (sid: string) => b.items().filter((i) => i.sourceId === sid).sort((x, y) => x.versionNumber - y.versionNumber) };
};

/** Everything some weeks old, so that only the list of files in trouble can bring a file. */
const old = (): Twilio => {
  const w = new Twilio();
  w.data.media[id('MM', 1)].push({ ...w.data.media[id('MM', 1)][0], sid: id('ME', 3) });
  w.data.messages[0].num_media = '3';
  for (const x of [w.data.messages[0], ...w.data.recordings]) for (const f of ['date_created', 'date_sent', 'start_time']) if (x[f]) x[f] = rfc(new Date(Date.parse(x[f]) - 30 * 86_400_000));
  return w;
};
describeBadFile('three files of one message', spec, { world: old, is: (r) => /\/Media\/ME/.test(r.path), item: id('MM', 1), name: 'attachment 2.pdf', data: 'file 2' });
describeBadFile('the list of the files of a message', spec, { world: old, is: (r) => r.path.endsWith('/Media.json'), item: id('MM', 1), name: 'attachment 2.pdf', data: 'file 2' });
describeBadFile('a recording', spec, { world: old, is: (r) => r.path.endsWith(`${id('RE', 1)}.mp3`), item: id('RE', 1), name: 'recording.mp3', data: 'sounds' });

it('adds a transcript that comes hours after the recording', async () => {
  const { b, k, world, versions } = await start();
  const at = 'Mon, 02 Mar 2026 09:00:00 +0000';
  world.data.recordings.push({ ...world.data.recordings[0], sid: id('RE', 7), start_time: at, date_created: at });
  await b.runToEnd(k.id);
  expect(versions(id('RE', 7)).map((i) => i.text ?? '')).toEqual(['']);
  world.data.transcriptions[id('RE', 7)] = world.data.transcriptions[id('RE', 1)];
  for (let i = 0; i < 6; i++) {
    b.pass(6 * 3_600_000);
    await b.runToEnd(k.id);
  }
  expect(versions(id('RE', 7)).map((i) => i.text ?? '')).toEqual(['', 'Hello, the door is broken.']);
});

it('names the missing permission of a restricted key', async () => {
  const { b, k } = await start();
  b.disturb = (r) => (r.path.endsWith('/Recordings.json') ? answerJson({ code: 70051, message: 'Authorization Error', status: 401 }, 401) : undefined);
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('list and read of calls, recordings') });
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(6);
  const c = await b.connection(k.id);
  expect(c.lastError).toBeUndefined();
  expect(c.partError).toMatchObject({ part: 'Recordings', kind: 'permission', message: expect.stringContaining('list and read of calls, recordings') });
});

it('uses the address of the region the key belongs to', async () => {
  const world = new Twilio();
  world.host = 'api.dublin.ie1.twilio.com';
  const { b, k } = await start(world, { ...spec.fields, region: 'ie1' });
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
});

it('asks for no messages in Australia, where Twilio has only calls', async () => {
  const world = new Twilio();
  world.host = 'api.sydney.au1.twilio.com';
  const { b, k } = await start(world, { ...spec.fields, region: 'au1' });
  b.disturb = (r) => (r.path.includes('/Messages') ? answerJson({ code: 20404, message: 'The requested resource was not found', status: 404 }, 404) : undefined);
  expect(await b.test(k.id)).toMatchObject({ ok: true, message: expect.not.stringContaining('messages') });
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(spec.items.filter((i) => /^(CA|RE)/.test(i)).sort());
  const c = await b.connection(k.id);
  expect([c.lastError, c.partError]).toEqual([undefined, undefined]);
});

it('takes a recording in one channel when Twilio can\'t give both', async () => {
  const { b, k, world, versions } = await start();
  Object.assign(world.data.recordings[0], { channels: 2 });
  b.disturb = (r) => {
    if (!r.path.endsWith(`${id('RE', 1)}.mp3`)) return undefined;
    return r.query.RequestedChannels === '2' ? answerJson({ code: 21220, message: 'Requested channels not available', status: 400 }, 400) : answerFile('one channel', 'audio/mpeg');
  };
  await b.runToEnd(k.id);
  const [one] = versions(id('RE', 1));
  expect(one.missing ?? []).toEqual([]);
  expect(Buffer.from(b.file(one, 'recording.mp3')!).toString()).toBe('one channel');
});

it('waits for a recording that is still being made', async () => {
  const { b, k, world, versions } = await start();
  world.data.recordings.push({ ...world.data.recordings[0], sid: id('RE', 7), start_time: 'Mon, 02 Mar 2026 11:50:00 +0000', date_created: 'Mon, 02 Mar 2026 11:50:00 +0000', status: 'processing' });
  await b.runToEnd(k.id);
  expect(versions(id('RE', 7))).toHaveLength(0);
  world.data.recordings.at(-1)!.status = 'completed';
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(versions(id('RE', 7)).map((i) => i.files.map((f) => f.name))).toEqual([['recording.json', 'recording.mp3']]);
});

it('says that a file is no longer there, and copies the rest', async () => {
  const { b, k, world, versions } = await start();
  world.data.media[id('MM', 1)].pop();
  await b.runToEnd(k.id);
  expect(versions(id('MM', 1))[0].missing).toEqual([{ name: '1 attached file', reason: 'No longer at Twilio.' }]);
});

it('skips nothing when a message is deleted between two pages', async () => {
  const { b, k, world } = await start();
  for (let i = 0; i < 6; i++) world.data.messages.push({ ...world.data.messages[1], sid: id('SM', 50 + i), date_sent: rfc(new Date(Date.UTC(2026, 1, 20, i))) });
  let once = true;
  b.disturb = (r) => {
    if (once && r.query.PageToken && r.path.endsWith('/Messages.json')) {
      once = false;
      world.data.messages.splice(1, 1); // on the page that was read already
    }
    return undefined;
  };
  await b.runToEnd(k.id);
  const got = b.items().map((i) => i.sourceId);
  for (let i = 0; i < 6; i++) expect(got).toContain(id('SM', 50 + i));
});

it('takes a very large recording piece by piece', async () => {
  const { b, k, world, versions } = await start();
  world.audio = new Uint8Array(110 * 1024 * 1024);
  await b.runToEnd(k.id);
  expect(versions(id('RE', 1))[0].files.find((f) => f.name === 'recording.mp3')?.size).toBe(110 * 1024 * 1024);
}, 60_000);

it('fetches the pictures of a message within a day after a short fault, although hundreds of recordings lack a right', async () => {
  const w = old();
  const [first] = w.data.recordings;
  w.data.recordings = Array.from({ length: 400 }, (_x, i) => {
    const at = rfc(new Date(Date.parse(first.date_created) - i * 60_000));
    return { ...first, sid: id('RE', 1000 + i), date_created: at, start_time: at };
  });
  w.data.messages = [];
  const { b, k, world, versions } = await start(w);
  let [refused, fault] = [true, false];
  b.disturb = (r) => (refused && r.path.endsWith('.mp3') ? answerJson({ code: 20003, status: 403 }, 403) : fault && /\/Media\/ME/.test(r.path) ? answerJson({}, 503) : undefined);
  const hours = async (n: number) => {
    b.pass(n * 3_600_000);
    await b.runToEnd(k.id);
    expect((await b.connection(k.id)).lastError).toBeUndefined();
  };
  await hours(0);
  expect((await b.connection(k.id)).partError?.message, 'what the owner has to do stands first').toMatch(/^Recordings and other files of calls: At least \d+ files are missing, and fetched by itself once the right is there/);
  const at = rfc(world.now);
  world.data.messages.push({ ...new Twilio().data.messages[0], num_media: '3', date_sent: at, date_created: at });
  world.data.media = old().data.media;
  fault = true;
  for (let h = 0; h < 6; h++) await hours(1);
  const pictures = () => versions(id('MM', 1)).at(-1)!.files.filter((f) => f.name.startsWith('attachment')).length;
  expect(pictures()).toBe(0);
  fault = false;
  for (let h = 0; h < 24; h += 3) await hours(3);
  expect(pictures()).toBe(3);
  refused = false;
  for (let d = 0; d < 4; d++) await hours(24);
  expect(new Set(b.items().filter((i) => i.files.some((f) => f.name === 'recording.mp3')).map((i) => i.sourceId)).size).toBe(400);
  expect(b.items().filter((i) => i.kind === 'recording')).toHaveLength(800);
  for (let d = 0; d < 4; d++) await hours(24);
  expect((await b.connection(k.id)).partError).toBeUndefined();
}, 120_000);
