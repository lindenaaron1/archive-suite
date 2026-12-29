import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { addConnection } from '../../core/connections.js';
import { describeBadFile, older } from '../_shared/bad-file.test-help.js';
import connector, { said, utc } from './index.js';

type Row = Record<string, any>;
const [KEY, SECRET, REFRESH] = ['made-up-consumer-key', 'made-up-consumer-secret', 'made-up-refresh-one'];
const API = '/t/vbc.prod';

/** Answers as developer.vonage.com describes them: counted pages, UTC times, refresh marks that work only once, no file without the sign-in. */
class Vonage implements World {
  now = new Date(0);
  data = fixtureJson(import.meta.dirname, 'vonage.json') as { logs: Row[]; company: Row[]; transcriptions: Row[]; own: Record<string, Row[]>; users: Row[]; words: Row };
  files: Record<string, string | Uint8Array> = { 193228: 'sounds', 193229: 'other sounds', 200001: 'own sounds' };
  /** A refresh mark works until the token it gave is used. The kit cuts the answer to it, too; then nobody has the next mark. */
  refresh = [REFRESH];
  token = '';
  size = 2;
  private n = 0;

  at(hoursAgo = 0): string {
    return new Date(this.now.getTime() - hoursAgo * 3_600_000).toISOString().slice(0, 19);
  }
  add(more: Row = {}): string {
    const id = `22222222-0000-4000-8000-${String(++this.n).padStart(12, '0')}`;
    this.data.logs.push({ ...this.data.logs[2], id, start: this.at().replace('T', ' '), ...more });
    return id;
  }
  page(name: string, r: FakeRequest, all: readonly Row[]): FakeAnswer {
    const [size, page] = [Math.min(this.size, Number(r.query.page_size ?? 10)), Number(r.query.page ?? 1)];
    return answerJson({ page, page_size: size, total_items: all.length, total_pages: Math.ceil(all.length / size), _embedded: { [name]: all.slice((page - 1) * size, page * size) } });
  }
  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.url.host !== 'api.vonage.com') return undefined;
    if (r.path === '/token') {
      if (r.headers.authorization !== `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString('base64')}`) return answerJson({ error: 'invalid_client' }, 401);
      if (r.form.grant_type !== 'refresh_token' || !this.refresh.includes(r.form.refresh_token)) return answerJson({ error: 'invalid_grant' }, 400);
      this.token = `made-up-access-${++this.n}x`;
      this.refresh.push(`made-up-refresh-${this.n}x`);
      return answerJson({ access_token: this.token, refresh_token: this.refresh.at(-1), scope: 'openid', token_type: 'Bearer', expires_in: 86400 });
    }
    if (r.headers.authorization !== `Bearer ${this.token}`) return answerJson({ fault: { code: 900901, message: 'Invalid Credentials' } }, 401);
    this.refresh = this.refresh.slice(-1);
    const path = r.path.replace(API, '');
    const [from, to] = [r.query['start:gte'], r.query['start:lte']];
    if (path === '/reports/accounts/913874/call-logs') {
      if (![from, to].every((t) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(t ?? ''))) return answerJson({ status: 400, invalid_parameters: [{ name: 'start' }] }, 400);
      return this.page('call_logs', r, this.data.logs.filter((l) => l.start >= from && l.start <= to));
    }
    if (path === '/provisioning/api/accounts/913874/users') return this.page('data', r, this.data.users);
    const list = /^\/call_recording\/api\/accounts\/913874\/(company_call_recordings|users\/(\d+)\/call_recordings)(\/transcriptions)?$/.exec(path);
    if (list) {
      if (![from, to].every((t) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+0000$/.test(t ?? ''))) return answerJson({ message: 'Bad time' }, 400);
      const inside = (t: string) => t >= from && t <= to;
      if (list[3]) return this.page('transcriptions', r, this.data.transcriptions.filter((t) => inside(t.call_date)));
      const rows = list[2] ? this.data.own[list[2]] : this.data.company;
      return rows ? this.page('recordings', r, rows.filter((x) => inside(x.start)).sort((a, b) => b.start.localeCompare(a.start))) : answerJson({}, 404);
    }
    const file = /^\/call_recording\/(?:v1\/)?api\/audio\/recording\/(\d+)$/.exec(path);
    if (file) return this.files[file[1]] === undefined ? answerJson({}, 404) : answerFile(this.files[file[1]], 'audio/mpeg');
    if (path.startsWith('/call_recording/v1/api/transcription/')) return answerJson(this.data.words);
    return undefined;
  }
}

/** 300 calls, 120 company recordings with transcripts, and 100 recordings of one employee. */
function large(): Vonage {
  const w = new Vonage();
  w.size = 100;
  const at = (i: number) => new Date(Date.parse('2026-02-20T00:00:00Z') + i * 60_000).toISOString().slice(0, 19);
  w.data.logs = Array.from({ length: 300 }, (_x, i) => ({ ...w.data.logs[2], id: `33333333-0000-4000-8000-${String(i).padStart(12, '0')}`, start: at(i).replace('T', ' ') }));
  w.data.transcriptions = Array.from({ length: 120 }, (_x, i) => ({ recording_id: 300_000 + i, call_date: `${at(i)}+0000`, transcription_ready: true }));
  w.data.company = Array.from({ length: 120 }, (_x, i) => ({ ...w.data.company[0], id: 300_000 + i, start: `${at(i)}+0000`, download_url: undefined }));
  w.data.own['745250'] = Array.from({ length: 100 }, (_x, i) => ({ ...w.data.own['745250'][0], id: 400_000 + i, start: `${at(i)}+0000`, download_url: undefined }));
  for (let i = 0; i < 120; i++) [w.files[300_000 + i], w.files[400_000 + i]] = ['sounds', 'sounds'];
  return w;
}

const [L1, L2, L3] = [1, 2, 3].map((n) => `11111111-0000-4000-8000-00000000000${n}`);
const spec: ConnectorSpec<Vonage> = {
  connector,
  fields: { account: '913874', clientId: KEY, clientSecret: SECRET, onDemand: 'yes' },
  keep: { 'sign-in': JSON.stringify({ refresh: REFRESH }) },
  world: () => new Vonage(),
  items: [L1, L2, L3, 'recording 193228', 'recording 193229', 'own recording 200001'],
  addNew: (w) => w.add(),
  edit: { none: 'Finished calls and recordings can\'t be changed at Vonage.' },
  remove: { none: 'Vonage doesn\'t report deletions.' },
  attachment: { item: 'recording 193228', name: 'recording.mp3', data: 'sounds' },
  real: () => ({ world: large(), items: 520 }),
  look: (items) => {
    expect(items.get(L1)).toMatchObject({ account: '913874', kind: 'call', title: 'Incoming call, 3:00', direction: 'in', sender: { address: '+15555550123' }, recipients: [{ name: 'Pat Example', address: '+15555550100' }], sentAt: '2026-03-02T09:00:00.000Z', conversation: { id: L1 } });
    expect(items.get(L2)).toMatchObject({ title: 'Internal call, missed', sender: { name: 'Pat Example', address: '101' }, recipients: [{ name: 'Kim Example', address: '102' }] });
    expect(items.get('recording 193228')).toMatchObject({ kind: 'recording', title: 'Recording: Incoming call, 3:00', conversation: { id: L1 }, sender: { name: 'SAM EXAMPLE', address: '+15555550123' }, text: 'Speaker 0: Hello, this is Pat.\nSpeaker 1: Hello. Where is the map?' });
    expect(items.get('recording 193228')!.files.map((f) => f.name)).toEqual(['recording.json', 'recording.mp3', 'transcript.json']);
    expect(items.get('own recording 200001')).toMatchObject({ direction: 'out', sender: { name: 'Kim Example', address: '+15555550101' }, recipients: [{ address: '+15555550125' }] });
  },
};
describeConnector(import.meta.dirname, spec);

const old = () => Object.assign(new Vonage(), { data: older(new Vonage().data) });
describeBadFile('a recording of the company', spec, { world: old, is: (r) => r.path.endsWith('/recording/193228'), item: 'recording 193228', name: 'recording.mp3', data: 'sounds' });
describeBadFile('a recording of an employee', spec, { world: old, is: (r) => r.path.endsWith('/recording/200001'), item: 'own recording 200001', name: 'recording.mp3', data: 'own sounds' });

const HOUR = 3_600_000;
const start = async (world = new Vonage(), fields?: Record<string, string>) => {
  const b = new Bench(spec, world);
  const k = await b.connect(fields && { ...spec.fields, ...fields });
  const all = async () => {
    let r = await b.run(k.id);
    for (let i = 0; r.state === 'more' && i < 60; i++) r = await b.run(k.id);
    return r.state;
  };
  return { b, k, world, all, versions: (id: string) => b.items().filter((i) => i.sourceId === id).sort((x, y) => x.versionNumber - y.versionNumber) };
};

it('reads times without a zone as UTC, and words out of any form of transcript', () => {
  expect(utc('2026-01-01 00:00:00')).toBe('2026-01-01T00:00:00.000Z');
  expect(utc('2026-01-01T02:00:00+0200')).toBe('2026-01-01T00:00:00.000Z');
  expect(said('Only words')).toBe('Only words');
  expect(said('"Only words"')).toBe('Only words');
  expect(said('{"a":{"transcript":"One."}}')).toBe('One.');
  expect(said('[{"speakerName":"Pat","content":"One."},{"speakerName":"Pat","content":"Two."}]')).toBe('Pat: One. Two.');
  expect(said('{"status":"done"}')).toBe('');
});

it('adds a transcript that comes later', async () => {
  const { b, k, world, versions } = await start();
  await b.runToEnd(k.id);
  b.pass(20 * 60_000);
  world.data.company.push({ ...world.data.company[0], id: 193300, start: `${world.at()}+0000` });
  world.data.transcriptions.push({ recording_id: 193300, call_date: `${world.at()}+0000`, transcription_ready: false });
  world.files[193300] = 'more sounds';
  await b.runToEnd(k.id);
  expect(versions('recording 193300')).toHaveLength(0);
  b.pass(90 * 60_000);
  await b.runToEnd(k.id);
  expect(versions('recording 193300')).toMatchObject([{ missing: [{ name: 'transcript', reason: expect.stringContaining('still writing') }] }]);
  world.data.transcriptions.at(-1)!.transcription_ready = true;
  for (let i = 0; i < 34; i++) {
    b.pass(HOUR);
    await b.runToEnd(k.id);
  }
  expect(versions('recording 193300')).toHaveLength(2);
  expect(versions('recording 193300')[1].text).toContain('Speaker 0: Hello');
});

it('a person whose recordings make trouble doesn\'t stop the others, and is made up for later', async () => {
  const { b, k, world, versions, all } = await start();
  b.disturb = (r) => (r.path.includes('/users/745250/') ? answerJson({}, 500) : undefined);
  world.data.own['745249'] = [{ ...world.data.own['745250'][0], id: 200002 }];
  world.files[200002] = 'x';
  expect(await all()).toBe('done');
  expect((await b.connection(k.id)).partError?.part).toBe('Recordings of Kim Example');
  expect(versions(L3)).toHaveLength(1);
  expect(versions('own recording 200002')).toHaveLength(1);
  expect(versions('own recording 200001')).toHaveLength(0);
  b.disturb = undefined;
  b.pass(12 * HOUR);
  await b.runToEnd(k.id);
  expect(versions('own recording 200001')).toHaveLength(1);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('finds a recording an employee started ten hours before it ended, and none from before the start date', async () => {
  const { b, k, world, versions } = await start();
  await b.runToEnd(k.id);
  const began = world.at();
  for (let i = 0; i < 10; i++) {
    b.pass(HOUR);
    await b.runToEnd(k.id);
  }
  world.data.own['745250'].push({ ...world.data.own['745250'][0], id: 200009, start: `${began}+0000`, duration: 36_000_000 });
  world.files[200009] = 'a long talk';
  for (let i = 0; i < 7; i++) {
    b.pass(HOUR);
    await b.runToEnd(k.id);
  }
  expect(versions('own recording 200009')).toHaveLength(1);

  const w = new Vonage();
  w.data.own['745250'] = [{ ...w.data.own['745250'][0], id: 200010, start: '2026-02-14T23:30:00+0000' }];
  const late = new Bench(spec, w);
  const c = await addConnection(late.deps, late.entry, { fields: spec.fields, since: '2026-02-15' });
  late.secrets.all.get(`connection/${c.id}`)!['keep.sign-in'] = spec.keep!['sign-in'];
  await late.runToEnd(c.id);
  expect(late.items().some((i) => i.sourceId.endsWith('200010'))).toBe(false);
});

it('keeps two recordings apart that have the same number, one of the company and one of an employee', async () => {
  const { b, k, world, versions } = await start();
  world.data.own['745250'] = [{ ...world.data.own['745250'][0], id: 193228 }];
  await b.runToEnd(k.id);
  expect(versions('recording 193228')).toHaveLength(1);
  expect(versions('own recording 193228')).toHaveLength(1);
});

it('says that recordings of single employees are refused, asks only a few times, and works without them', async () => {
  const { b, k, world, all } = await start();
  for (let id = 1; id < 9; id++) world.data.users.push({ id, first_name: 'User', last_name: String(id) });
  let asked = 0;
  b.disturb = (r) => (/users\/\d+\/call_recordings/.test(r.path) ? (asked++, answerJson({ fault: {} }, 403)) : undefined);
  expect(await all()).toBe('done');
  expect(asked).toBe(3);
  expect((await b.connection(k.id)).partError?.message).toMatch(/choose "No"/);
  expect(b.items()).toHaveLength(5);
  const without = await start(new Vonage(), { onDemand: 'no' });
  await without.b.runToEnd(without.k.id);
  expect(without.b.items()).toHaveLength(5);
  expect(without.b.requests.some((r) => r.includes('/users'))).toBe(false);
});

it('copies calls when the list of users is refused', async () => {
  const { b, k, all } = await start();
  b.disturb = (r) => (r.path.includes('/provisioning/') ? answerJson({ fault: { code: 900908 } }, 403) : undefined);
  expect(await all()).toBe('done');
  expect(b.items()).toHaveLength(5);
  expect((await b.connection(k.id)).partError?.message).toMatch(/three APIs of step 3/);
});

it('misses no recording when others are deleted between two pages', async () => {
  const { b, k, world, versions } = await start();
  for (let i = 0; i < 8; i++) {
    world.data.company.push({ ...world.data.company[1], id: 193400 + i, start: `2026-02-1${i}T10:00:00+0000` });
    world.files[193400 + i] = 'x';
  }
  let pages = 0;
  b.disturb = (r) => {
    if (r.path.endsWith('/company_call_recordings') && ++pages === 3) world.data.company = world.data.company.filter((c) => c.id !== 193407 && c.id !== 193406);
    return undefined;
  };
  await b.runToEnd(k.id);
  for (let i = 0; i < 6; i++) expect(versions(`recording ${193400 + i}`)).toHaveLength(1);
});

it('sends its sign-in only to Vonage, and keeps a recording that is gone without its file', async () => {
  const { b, k, world, versions } = await start();
  world.data.company[0].download_url = 'https://files.example.com/193228.mp3';
  delete world.files[193229];
  await b.runToEnd(k.id);
  expect(b.requests.every((r) => r.includes('https://api.vonage.com/'))).toBe(true);
  expect(Buffer.from(b.file(versions('recording 193228')[0], 'recording.mp3')!).toString()).toBe('sounds');
  expect(versions('recording 193229')).toMatchObject([{ missing: [{ name: 'recording.mp3', reason: expect.stringContaining('404') }] }]);
});

it('waits a minute when Vonage has counted too many questions', async () => {
  const { b, k } = await start();
  let n = 0;
  b.disturb = () => (++n === 4 ? answerJson({ fault: { code: 900802, message: 'Message throttled out' } }, 429) : undefined);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(6);
});

it('takes a very large recording piece by piece', async () => {
  const { b, k, world, versions } = await start();
  world.files[193228] = new Uint8Array(110 * 1024 * 1024);
  await b.runToEnd(k.id);
  expect(versions('recording 193228')[0].files.find((f) => f.name === 'recording.mp3')?.size).toBe(110 * 1024 * 1024);
}, 60_000);
