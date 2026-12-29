import { expect, it } from 'vitest';
import { readCursor } from '../../core/connections.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector, { regionOf } from './index.js';

type Row = Record<string, any>;
const ME = { client_id: 'made-up-mashery-key', client_secret: 'made-up-mashery-secret', username: 'made-up-auth-id', password: 'made-up-auth-token' };

/** Answers as developer.dubber.net describes them: the newest first, no question by time, marks that are recordings, tokens for four minutes. */
class Dubber implements World {
  now = new Date(0);
  data = fixtureJson(import.meta.dirname, 'dubber.json') as { profile: Row; recordings: Row[]; ai: Record<string, Row> };
  files: Record<string, string | Uint8Array> = { 3996569195: 'sounds', 3996569100: 'other sounds', 3996560001: 'old sounds' };
  tokens = new Map<string, number>();
  asked = 0;
  private n = 0;

  constructor(readonly many = 120) {
    // More than one page of older ones.
    for (let i = 0; i < many; i++) this.add({ id: String(1000 + i), date_created: new Date(Date.parse('2025-06-01T00:00:00Z') + i * 3_600_000).toUTCString(), start_time: new Date(Date.parse('2025-06-01T00:00:00Z') + i * 3_600_000).toUTCString() });
  }
  add(more: Row = {}): string {
    const id = more.id ?? `4${String(++this.n).padStart(9, '0')}`;
    this.data.recordings.push({ ...this.data.recordings[1], id, date_created: this.now.toUTCString(), start_time: this.now.toUTCString(), ...more });
    this.files[id] ??= `sounds of ${id}`;
    return id;
  }
  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.url.host === 'files.example.com') {
      if (r.headers.authorization) return answerJson({}, 400);
      const f = this.files[r.path.slice(1)];
      return f === undefined ? { status: 404, body: '<?xml version="1.0"?><Error/>' } : answerFile(f, 'audio/mpeg');
    }
    if (r.url.host !== 'api.dubber.net') return undefined;
    const path = r.path.replace('/au/v1', '');
    if (path === '/token') {
      if (!Object.entries({ ...ME, grant_type: 'password' }).every(([k, v]) => r.form[k] === v)) return answerJson({ error: 'invalid_request', error_description: 'Invalid credentials supplied' }, 400);
      const access_token = `made-up-token-${++this.n}`;
      this.tokens.set(access_token, this.now.getTime() + 240_000);
      return answerJson({ return_type: 'json', access_token, token_type: 'bearer', expires_in: 240, refresh_token: 'made-up-refresh', scope: null });
    }
    this.asked++;
    if ((this.tokens.get(r.headers.authorization?.replace('Bearer ', '') ?? '') ?? 0) <= this.now.getTime()) return answerJson({ status: 401, code: 1038, message: 'Unauthorized: Invalid Or Expired Token' }, 401);
    if (path === '/profile') return answerJson(this.data.profile);
    const none = answerJson({ status: 404, message: 'Resource Not Found', code: 1009 }, 404);
    if (path === '/accounts/examplefirm/recordings') {
      const all = [...this.data.recordings].sort((a, b) => Date.parse(b.date_created) - Date.parse(a.date_created));
      const at = r.query.before_id === undefined ? 0 : all.findIndex((x) => x.id === r.query.before_id) + 1;
      if (Number(r.query.count) > 100 || (r.query.before_id !== undefined && !at)) return answerJson({ status: 400, code: 2000, message: 'Validation Errors', details: [{ code: 4001 }] }, 400);
      return answerJson({ self: '', recordings: all.slice(at, at + Number(r.query.count)) });
    }
    const m = /^\/(?:accounts\/examplefirm\/)?recordings\/(\w+)(\/ai)?$/.exec(path);
    const row = this.data.recordings.find((x) => x.id === m?.[1]);
    if (!m || !row) return none;
    if (m[2]) return this.data.ai[row.id] ? answerJson(this.data.ai[row.id]) : none;
    return answerJson({ ...row, ...(r.query.listener === 'pat@example.com' ? { recording_url: `https://files.example.com/${row.id}` } : {}) });
  }
}

const [R1, R2, R3] = ['3996569195', '3996569100', '3996560001'];
const spec: ConnectorSpec<Dubber> = {
  connector,
  fields: { region: 'au', clientId: ME.client_id, clientSecret: ME.client_secret, authId: ME.username, authToken: ME.password },
  world: () => new Dubber(0),
  items: [R1, R2, R3],
  addNew: (w) => w.add(),
  edit: { none: 'A recording can\'t be changed at Dubber.' },
  remove: { none: 'Dubber doesn\'t report deletions.' },
  attachment: { item: R1, name: 'recording.mp3', data: 'sounds' },
  real: () => {
    const world = new Dubber(400);
    for (const r of world.data.recordings) world.data.ai[r.id] = world.data.ai[R1];
    return { world, items: 403 };
  },
  limit: (seconds) => answerJson({ status: 403, code: seconds > 100 ? 1022 : 1021, message: seconds > 100 ? 'Forbidden: Account Rate Limit' : 'Forbidden: Account Queries Per Second Limit' }, 403, { 'retry-after': String(seconds) }),
  look: (items) => {
    expect(items.get(R1)).toMatchObject({ account: 'examplefirm', kind: 'recording', direction: 'in', title: 'Recording: Incoming call, 3:05', sender: { name: 'Sam Example' }, recipients: [{ address: '+15555550100' }], sentAt: '2026-03-02T09:00:00.000Z', text: 'Sam Example: Hello. Where is the map?\nPat Example: I will send it.' });
    expect(items.get(R2)).toMatchObject({ direction: 'out', sender: { address: 'kim@example.com' }, recipients: [{ address: '+15555550124' }] });
  },
};
describeConnector(import.meta.dirname, spec);

describeBadFile('a file elsewhere', spec, { is: (r) => r.at === `files.example.com/${R3}`, item: R3, name: 'recording.mp3', data: 'old sounds' });
describeBadFile('one recording', spec, { is: (r) => r.path.endsWith(`/recordings/${R3}`), item: R3, name: 'recording.mp3', data: 'old sounds' });

const HOUR = 3_600_000;
const start = async (world = new Dubber()) => {
  const b = new Bench(spec, world);
  const k = await b.connect();
  return { b, k, world, versions: (id: string) => b.items().filter((i) => i.sourceId === id).sort((x, y) => x.versionNumber - y.versionNumber) };
};

it('finds the region in what a person pastes', () => {
  expect(['au', ' AU ', 'https://au.dubber.net/accounts/firm', 'uk1.dubber.net', 'api.dubber.net/eu/v1', 'https://www.dubber.net', 'https://example.com/x', ''].map(regionOf)).toEqual(['au', 'au', 'au', 'uk1', 'eu', undefined, undefined, undefined]);
});

it('goes through more than 100 recordings, and doesn\'t ask for a token each time', async () => {
  const { b, k } = await start();
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(123);
  expect(b.requests.filter((r) => r.includes('/token')).length).toBeLessThan(b.requests.length / 20);
});

it('goes on when the recordings it remembers as its place were deleted', async () => {
  const { b, k, world } = await start(new Dubber(320));
  b.requestMs = 1500;
  const marks = async () => ((await readCursor(b.deps, k.id))?.cursor as Row | undefined)?.at?.recordings?.old?.marks as string[] | undefined;
  for (let i = 0; i < 60 && !(await marks())?.length; i++) await b.run(k.id, 60_000);
  const gone = (await marks())!.slice(0, 3);
  expect(gone).toHaveLength(3);
  world.data.recordings = world.data.recordings.filter((r) => !gone.includes(r.id));
  b.requestMs = 40;
  await b.runToEnd(k.id);
  const got = new Set(b.items().map((i) => i.sourceId));
  for (const r of world.data.recordings) expect(got.has(r.id), r.id).toBe(true);
});

it('waits for a new recording that isn\'t ready, and adds a transcript a day later', async () => {
  const { b, k, world, versions } = await start(new Dubber(0));
  await b.runToEnd(k.id);
  b.pass(20 * 60_000);
  const id = world.add({ status: 'Pending' });
  const lost = world.add({ status: 'Pending' });
  await b.runToEnd(k.id);
  expect(versions(id)).toHaveLength(0);
  world.data.recordings.find((r) => r.id === id)!.status = 'Active';
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(versions(id).map((i) => i.files.map((f) => f.name))).toEqual([['recording.json', 'recording.mp3']]);
  world.data.ai[id] = world.data.ai[R1];
  for (let i = 0; i < 34; i++) {
    b.pass(HOUR);
    await b.runToEnd(k.id);
  }
  expect(versions(id)).toHaveLength(2);
  expect(versions(id)[1].text).toContain('Where is the map?');
  expect(versions(lost)).toMatchObject([{ missing: [{ name: 'recording.mp3', reason: expect.stringContaining('Pending') }] }]);
});

it('asks for transcripts only once when the plan has none, and says when a single recording is refused', async () => {
  const { b, k } = await start(new Dubber(0));
  let asked = 0;
  b.disturb = (r) => (r.path.endsWith('/ai') ? (asked++, answerJson({ status: 403, code: 1010, message: 'Feature Not Enabled' }, 403)) : r.path.endsWith(`/recordings/${R2}`) ? answerJson({ status: 403, code: 1002, message: 'Permission Denied' }, 403) : undefined);
  await b.runToEnd(k.id);
  expect(asked).toBe(1);
  expect(b.items()).toHaveLength(3);
  expect((await b.connection(k.id)).partError?.message).toMatch(/Administrator/);
});

it('finds a recording that Dubber lists late, with a time three days ago', async () => {
  const { b, k, world, versions } = await start();
  await b.runToEnd(k.id);
  b.pass(20 * 60_000);
  const old = new Date(world.now.getTime() - 3 * 24 * HOUR).toUTCString();
  const id = world.add({ date_created: old, start_time: old });
  await b.runToEnd(k.id);
  expect(versions(id)).toHaveLength(1);
});

it('goes on past the first page when a recording there was listed late', async () => {
  const world = new Dubber(0);
  const { b, k, versions } = await start(world);
  const add = (hoursAgo: number) => {
    const at = new Date(world.now.getTime() - hoursAgo * HOUR).toUTCString();
    return world.add({ date_created: at, start_time: at });
  };
  for (let i = 0; i < 150; i++) add(i / 2);
  await b.runToEnd(k.id);
  b.pass(20 * 60_000);
  const late = [add(24), add(70)];
  await b.runToEnd(k.id);
  for (const id of late) expect(versions(id), id).toHaveLength(1);
});

it('says at the test that somebody who isn\'t an administrator doesn\'t see everything', async () => {
  const { b, k, world } = await start(new Dubber(0));
  world.data.profile.role = 'Standard User';
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('Administrator') });
});

it('asks for few pages when there is nothing new', async () => {
  const { b, k, world } = await start(new Dubber(320));
  await b.runToEnd(k.id);
  b.pass(20 * 60_000);
  world.asked = 0;
  await b.runToEnd(k.id);
  expect(world.asked).toBeLessThanOrEqual(3);
});

it('takes a very large recording piece by piece', async () => {
  const { b, k, world, versions } = await start(new Dubber(0));
  world.files[R1] = new Uint8Array(110 * 1024 * 1024);
  await b.runToEnd(k.id);
  expect(versions(R1)[0].files.find((f) => f.name === 'recording.mp3')?.size).toBe(110 * 1024 * 1024);
}, 60_000);

it('says that the key is at fault when it isn\'t approved or not known', async () => {
  for (const [status, code] of [[403, 1023], [401, 1039]]) {
    const { b, k } = await start(new Dubber(0));
    b.disturb = (r) => (r.path.endsWith('/token') ? undefined : answerJson({ status, code, message: 'Refused' }, status));
    expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringMatching(/refused the key or the Auth ID/) });
  }
});
