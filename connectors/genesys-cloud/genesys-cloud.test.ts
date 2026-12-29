import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile, older } from '../_shared/bad-file.test-help.js';
import connector from './index.js';

type Row = Record<string, any> & { conversationId: string; conversationStart: string; conversationEnd?: string };
const [ID, SECRET] = ['00000000-0000-4000-8000-0000000000c1', 'made-up-genesys-secret'];
const DAY = 86_400_000;
const HOUR = 3_600_000;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Answers as developer.genesys.cloud describes it: days, limits of the interval, jobs that need a while and run out. */
class Genesys implements World {
  now = new Date(0);
  data = fixtureJson(import.meta.dirname, 'genesys.json') as { conversations: Row[]; recordings: Record<string, any[]> };
  files: Record<string, string | Uint8Array> = { '/r1-0.webm': 'left', '/r1-1.webm': 'right', '/r2-0.webm': 'screen', '/r3.eml': 'Subject: My order\r\n\r\nWhere is my order?', '/r4.zip': 'a zip' };
  jobs = new Map<string, { from: number; to: number; asked: number; ready: number; rows?: Row[] }>();
  /** How many looks at a job until it is done. */
  slow = 1;
  /** Conversations whose recordings are still being converted, and for how many requests. */
  converting: Record<string, number> = {};
  /** So many of the next jobs end like this. */
  failing = 0;
  ending = 'FAILED';
  /** Results show new conversations so many hours late. */
  behind = 12;
  /** Set: the store for the jobs wasn't filled after this time. */
  stuck?: number;
  size = 2;
  tokens = 0;
  private n = 100;

  add(more: object = {}): string {
    const conversationId = id(++this.n);
    this.data.conversations.push({ ...this.data.conversations[1], conversationId, conversationStart: new Date(this.now.getTime() - 60_000).toISOString(), conversationEnd: this.now.toISOString(), ...more });
    return this.data.conversations.at(-1)!.conversationId;
  }
  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.url.host === 'media.example.com') return r.headers.authorization ? answerJson({}, 400) : this.files[r.path] === undefined ? answerJson({}, 404) : answerFile(this.files[r.path]);
    if (r.at === 'login.mypurecloud.ie/oauth/token') {
      const good = r.headers.authorization === `Basic ${Buffer.from(`${ID}:${SECRET}`).toString('base64')}` && r.form.grant_type === 'client_credentials';
      return good ? answerJson({ access_token: `token-${++this.tokens}`, token_type: 'bearer', expires_in: 86399 }) : answerJson({ error: 'invalid_client', description: 'not authorized', error_description: 'client not found' }, 400);
    }
    if (r.url.host !== 'api.mypurecloud.ie') return undefined;
    if (r.headers.authorization !== `Bearer token-${this.tokens}` || !this.tokens) return answerJson({ message: 'Invalid login credentials.', code: 'bad.credentials', status: 401 }, 401);
    const at = r.path.replace('/api/v2', '');
    const gone = answerJson({ message: 'Not found', code: 'not.found', status: 404 }, 404);
    if (at === '/organizations/me') return answerJson({ id: 'org-1', name: 'Example' });
    if (at === '/users/u-pat') return answerJson({ id: 'u-pat', name: 'Pat Example' });
    if (at.startsWith('/users/')) return gone;
    if (at === '/analytics/conversations/details/query') return this.query(r.json);
    if (at === '/analytics/conversations/details/jobs/availability') return answerJson({ dataAvailabilityDate: new Date(this.there()).toISOString() });
    if (at === '/analytics/conversations/details/jobs') {
      const [from, to] = r.json.interval.split('/').map(Date.parse);
      const jobId = `job-${++this.n}`;
      this.jobs.set(jobId, { from, to, asked: 0, ready: this.slow });
      return answerJson({ jobId }, 202);
    }
    let m = /^\/analytics\/conversations\/details\/jobs\/([\w-]+)(\/results)?$/.exec(at);
    if (m) {
      const job = this.jobs.get(m[1]);
      if (!job) return gone;
      if (!m[2] && job.asked++ < job.ready) return answerJson({ state: 'PENDING' });
      if (!m[2]) return answerJson(this.failing > 0 ? (this.failing--, { state: this.ending, errorMessage: 'Too busy' }) : { state: 'FULFILLED' });
      const limit = this.there();
      job.rows ??= this.data.conversations.filter((c) => Date.parse(c.conversationStart) < Math.min(job.to, limit) && (!c.conversationEnd || Date.parse(c.conversationEnd) >= job.from)).sort((a, b) => a.conversationStart.localeCompare(b.conversationStart));
      const start = r.query.cursor ? Number(/^at=(\d+)\/ \+$/.exec(r.query.cursor)![1]) : 0;
      const end = start + Math.min(this.size, Number(r.query.pageSize));
      return answerJson({ conversations: job.rows.slice(start, end), ...(end < job.rows.length ? { cursor: `at=${end}/ +` } : {}), dataAvailabilityDate: new Date(limit).toISOString() });
    }
    m = /^\/analytics\/conversations\/([\w-]+)\/details$/.exec(at);
    if (m) return ((c) => (c ? answerJson(c) : gone))(this.data.conversations.find((c) => c.conversationId === m![1]));
    m = /^\/conversations\/([\w-]+)\/recordings$/.exec(at);
    if (m) {
      if ((this.converting[m[1]] ?? 0) > 0) return this.converting[m[1]]--, answerJson({ status: 202 }, 202);
      return this.data.recordings[m[1]] ? answerJson(this.data.recordings[m[1]]) : gone;
    }
    m = /^\/conversations\/([\w-]+)\/recordings\/(\w+)$/.exec(at);
    if (m && (this.converting[m[2]] ?? 0) > 0) return this.converting[m[2]]--, answerJson({ status: 202 }, 202);
    if (m && r.query.emailFormatId === 'EML' && r.query.messageFormatId === 'ZIP' && r.query.download === 'true') return answerJson({ id: m[2], mediaUris: { 0: { mediaUri: `https://media.example.com/${m[2]}.${m[2] === 'r4' ? 'zip' : 'eml'}?proof=5` } } });
    return undefined;
  }
  private there(): number {
    return this.stuck ?? this.now.getTime() - this.behind * HOUR;
  }
  private query(q: any): FakeAnswer {
    const [from, to] = q.interval.split('/').map(Date.parse);
    if (to - from > 7 * DAY || from > this.now.getTime() || q.paging.pageSize > 100) return answerJson({ message: 'Bad interval', code: 'bad.request', status: 400 }, 400);
    const day = Math.floor(from / DAY) * DAY;
    const rows = this.data.conversations.filter((c) => Date.parse(c.conversationStart) >= day && Date.parse(c.conversationStart) <= to).sort((a, b) => (b.conversationEnd ?? 'z').localeCompare(a.conversationEnd ?? 'z'));
    const start = (q.paging.pageNumber - 1) * q.paging.pageSize;
    return answerJson({ conversations: rows.slice(start, start + q.paging.pageSize), totalHits: rows.length });
  }
}

/** 150 calls with three files each, 100 of them older than what the query is asked for. */
function large(): Genesys {
  const w = new Genesys();
  w.size = 100;
  const [call, files] = [w.data.conversations[0], w.data.recordings[id(1)]];
  w.data.conversations = Array.from({ length: 150 }, (_x, i) => {
    const at = Date.parse(i < 100 ? '2026-02-10T00:00:00Z' : '2026-03-01T06:00:00Z') + i * 60_000;
    return { ...call, conversationId: id(1000 + i), conversationStart: new Date(at).toISOString(), conversationEnd: new Date(at + 50_000).toISOString() };
  });
  for (const c of w.data.conversations) w.data.recordings[c.conversationId] = files;
  return w;
}

const spec: ConnectorSpec<Genesys> = {
  connector,
  fields: { region: 'mypurecloud.ie', clientId: ID, clientSecret: SECRET },
  world: () => new Genesys(),
  items: [1, 2, 3, 4, 5].map(id),
  addNew: (w) => w.add(),
  edit: { none: 'A conversation that has ended doesn\'t change.' },
  remove: { none: 'Genesys Cloud doesn\'t report deletions.' },
  attachment: { item: id(1), name: 'recording 2.webm', data: 'right' },
  real: () => ({ world: large(), items: 150 }),
  look: (items) => {
    expect(items.get(id(1))).toMatchObject({ kind: 'call', account: 'org-1', direction: 'in', title: 'Incoming call, 5:05', sender: { name: 'SAM EXAMPLE', address: '+15555550123' }, recipients: [{ address: '+15555550100' }, { name: 'Pat Example', address: 'u-pat' }] });
    expect(items.get(id(1))!.files.map((f) => f.name)).toEqual(['conversation.json', 'recording.webm', 'recording 2.webm', 'screen.webm']);
    expect(items.get(id(2))).toMatchObject({ direction: 'out', sender: { name: 'Pat Example' }, recipients: [{ address: '+15555550124' }] });
    expect(items.get(id(3))).toMatchObject({ kind: 'message', title: 'My order', text: 'From: sam@example.com, to: help@example.com\nMy order\nWhere is my order?', sender: { name: 'Sam', address: 'sam@example.com' } });
    expect(items.get(id(3))!.files.map((f) => f.name)).toEqual(['conversation.json', 'email.eml']);
    expect(items.get(id(4))).toMatchObject({ title: 'Message conversation', text: '+15555550125: Hello\nPat Example: Hello, how can I help?' });
    expect(items.get(id(5))!.missing).toMatchObject([{ name: 'recording', reason: expect.stringContaining('long-term archive') }]);
  },
};
describeConnector(import.meta.dirname, spec);

const start = async (world = new Genesys()) => {
  const b = new Bench(spec, world);
  const k = await b.connect();
  const days = async (n: number) => {
    for (let i = 0; i < n * 4; i++) {
      b.pass(6 * HOUR);
      await b.runToEnd(k.id);
    }
  };
  return { b, k, world, days, versions: (x: string) => b.items().filter((i) => i.sourceId === x).sort((p, q) => p.versionNumber - q.versionNumber) };
};
const voice = (w: Genesys, conversationId: string, more: object = {}) => ({ ...w.data.conversations[0], conversationId, ...more });

const old = () => Object.assign(new Genesys(), { data: older(new Genesys().data) });
describeBadFile('three recordings of one call', spec, { world: old, is: (r) => /^\/r[12]-/.test(r.path), item: id(1), name: 'recording 2.webm', data: 'right' });
describeBadFile('an e-mail', spec, { is: (r) => r.path === '/r3.eml', item: id(3), name: 'email.eml', data: 'Subject: My order\r\n\r\nWhere is my order?' });
describeBadFile('the files of a message', spec, { is: (r) => r.path.endsWith('/recordings/r4'), item: id(4), name: 'message.zip', data: 'a zip' });

it('keeps no address that opens a file without a sign-in', async () => {
  const { b, k, versions } = await start();
  await b.runToEnd(k.id);
  expect(b.requests.some((r) => r.includes('proof='))).toBe(true);
  expect(Buffer.from(b.file(versions(id(1))[0], 'conversation.json')!).toString()).toContain('media.example.com/r1-0.webm');
  expect(b.everythingWritten()).not.toContain('proof=');
});

it('fetches each of two files that take Genesys long, however different the time', async () => {
  const { b, k, world, versions } = await start();
  world.data.recordings[id(3)].push({ ...world.data.recordings[id(3)][0], id: 'r6' });
  world.files['/r6.eml'] = 'Subject: Another';
  world.converting = { r3: 4, r6: 8 };
  await b.runToEnd(k.id);
  expect(versions(id(3)).map((i) => i.files.length)).toEqual([1]);
  expect(versions(id(3))[0].missing).toMatchObject([{ name: 'email.eml', reason: expect.stringContaining('asked for again until') }, { name: 'email 2.eml' }]);
  for (let i = 0; i < 12; i++) {
    b.pass(HOUR);
    await b.runToEnd(k.id);
  }
  expect(versions(id(3)).map((i) => i.files.length)).toEqual([1, 2, 3]);
  expect(versions(id(3)).at(-1)!.missing ?? []).toEqual([]);
  const asked = () => b.requests.filter((r) => /recordings\/r[36]/.test(r)).length;
  const before = asked();
  b.pass(24 * HOUR);
  await b.runToEnd(k.id);
  expect(asked()).toBe(before);
});

it('asks for a new job when Genesys gave one up', async () => {
  for (const ending of ['FAILED', 'CANCELLED']) {
    const { b, k, world } = await start();
    Object.assign(world, { failing: 2, ending });
    await b.runToEnd(k.id);
    expect(b.items()).toHaveLength(spec.items.length);
    expect((await b.connection(k.id)).partError).toBeUndefined();
  }
});

it('says that Genesys gives up every job, asks only now and then, copies what is new, and all once it works', async () => {
  const { b, k, world, days, versions } = await start();
  world.failing = Infinity;
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).lastError).toBeUndefined();
  expect((await b.connection(k.id)).partError?.message).toMatch(/3 times in a row \(failed: Too busy\)/);
  expect(versions(id(1))).toHaveLength(1);
  expect(versions(id(3))).toHaveLength(0);
  const jobs = () => b.requests.filter((r) => r.startsWith('POST') && r.endsWith('/jobs')).length;
  const before = jobs();
  for (let i = 0; i < 24; i++) {
    b.pass(HOUR);
    await b.runToEnd(k.id);
  }
  expect(jobs() - before).toBeGreaterThan(1);
  // Every six hours, and three for the new day. Not in each of the 24 runs.
  expect(jobs() - before).toBeLessThan(10);
  world.failing = 0;
  await days(1);
  expect(new Set(b.items().map((i) => i.sourceId)).size).toBe(spec.items.length);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('asks for each job once, however many runs it takes Genesys', async () => {
  const jobs = async (slow: number) => {
    const { b, k, world } = await start();
    world.slow = slow;
    await b.runToEnd(k.id);
    expect(b.items()).toHaveLength(spec.items.length);
    return b.requests.filter((r) => r.startsWith('POST') && r.endsWith('/jobs')).length;
  };
  expect(await jobs(20)).toBe(await jobs(0));
});

it('finds a conversation that began days before within minutes of its end', async () => {
  const { b, k, world, versions } = await start();
  await b.runToEnd(k.id);
  b.pass(20 * 60_000);
  const long = world.add({ conversationStart: new Date(world.now.getTime() - 2.5 * DAY).toISOString() });
  b.pass(60_000);
  await b.runToEnd(k.id);
  expect(versions(long)).toHaveLength(1);
});

it('waits while Genesys converts a recording, and leaves it for the next look if that takes long', async () => {
  const { b, k, world, versions } = await start();
  world.converting = { [id(1)]: 3 };
  await b.run(k.id);
  expect(versions(id(1))).toHaveLength(1);
  const late = world.add(voice(world, id(50), { conversationStart: b.deps.now().toISOString(), conversationEnd: b.deps.now().toISOString() }));
  world.data.recordings[late] = world.data.recordings[id(1)];
  world.converting = { [late]: 5 };
  await b.runToEnd(k.id);
  expect(versions(late)).toHaveLength(0);
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(versions(late).map((i) => i.files.length)).toEqual([4]);
});

it('asks again for the recordings of an old conversation that Genesys is still converting', async () => {
  const { b, k, world, versions } = await start();
  const old = world.add(voice(world, id(51), { conversationStart: '2025-12-10T10:00:00.000Z', conversationEnd: '2025-12-10T10:05:00.000Z' }));
  world.data.recordings[old] = world.data.recordings[id(1)];
  world.converting = { [old]: 9 };
  await b.runToEnd(k.id);
  expect(versions(old)).toMatchObject([{ missing: [{ name: 'recordings', reason: expect.stringContaining('still preparing') }] }]);
  for (let i = 0; i < 8; i++) {
    b.pass(HOUR);
    await b.runToEnd(k.id);
  }
  expect(versions(old).map((i) => i.files.length)).toEqual([1, 4]);
  const asked = b.requests.filter((r) => r.includes(`${old}/recordings`)).length;
  b.pass(HOUR);
  await b.runToEnd(k.id);
  expect(b.requests.filter((r) => r.includes(`${old}/recordings`)).length).toBe(asked);
});

it('adds a recording that is there only the next day', async () => {
  const { b, k, world, versions, days } = await start();
  world.data.recordings[id(1)] = [{ ...world.data.recordings[id(1)][0], fileState: 'UPLOADING', mediaUris: null }];
  world.data.conversations[0] = { ...world.data.conversations[0], conversationStart: '2026-03-02T09:55:00.000Z', conversationEnd: '2026-03-02T10:00:00.000Z' };
  await b.runToEnd(k.id);
  expect(versions(id(1))[0].missing).toHaveLength(1);
  b.pass(3 * HOUR);
  await b.runToEnd(k.id);
  world.data.recordings[id(1)] = [{ ...world.data.recordings[id(1)][0], fileState: 'AVAILABLE', mediaUris: { 0: { mediaUri: 'https://media.example.com/r1-0.webm?proof=9' } } }];
  await days(3);
  expect(versions(id(1)).map((i) => i.files.map((f) => f.name))).toEqual([['conversation.json'], ['conversation.json', 'recording.webm']]);
});

it('finds a conversation that went on for two weeks', async () => {
  const { b, k, world, versions, days } = await start();
  world.data.conversations.push({ ...world.data.conversations[3], conversationId: id(60), conversationStart: '2026-02-25T09:00:00.000Z', conversationEnd: undefined });
  world.data.recordings[id(60)] = world.data.recordings[id(4)];
  await b.runToEnd(k.id);
  await days(10);
  world.data.conversations.at(-1)!.conversationEnd = b.deps.now().toISOString();
  await days(3);
  expect(versions(id(60)).at(-1)!.extra).toMatchObject({ seconds: expect.any(Number) });
  expect(versions(id(60))).toHaveLength(2);
});

it('goes on with a job that takes long, and asks again when its result has run out', async () => {
  const { b, k, world } = await start();
  for (let i = 0; i < 9; i++) world.add({ conversationStart: `2026-01-1${i}T10:00:00.000Z`, conversationEnd: `2026-01-1${i}T10:10:00.000Z` });
  world.slow = 45;
  b.requestMs = 3000;
  let forgot = false;
  for (let i = 0; i < 400 && !(await b.connection(k.id)).complete; i++) {
    await b.run(k.id, 60_000);
    if (!forgot && b.items().length > 3 && b.items().length < 11) {
      forgot = true;
      world.jobs.clear();
      world.slow = 1;
    }
    b.pass(1000);
  }
  expect(forgot, 'the result has to run out in the middle').toBe(true);
  expect(b.items()).toHaveLength(spec.items.length + 9);
});

it('waits as many seconds as the message says', async () => {
  const { b, k } = await start();
  const waits: number[] = [];
  let once = true;
  b.disturb = (r) => (once && r.path.endsWith('/query') ? ((once = false), waits.push(b.deps.now().getTime()), answerJson({ message: 'Rate limit exceeded the maximum [300] requests within [60] seconds. Retry the request in [37] seconds', code: 'too.many.requests', status: 429 }, 429)) : (waits.push(b.deps.now().getTime()), undefined));
  await b.run(k.id);
  expect(waits.some((t, i) => i > 0 && t - waits[i - 1] >= 37_000)).toBe(true);
});

it('names the right that is missing for recordings, goes on with the calls, and fetches the recordings later', async () => {
  const { b, k, versions } = await start();
  b.disturb = (r) => (r.path.endsWith('/recordings') ? answerJson({ message: 'You are missing the following permission(s): recording:recording:view', code: 'missing.permissions', status: 403 }, 403) : undefined);
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('Recording > Recording > View') });
  await b.runToEnd(k.id);
  const c = await b.connection(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
  expect(c.lastError).toBeUndefined();
  expect(c.partError).toMatchObject({ kind: 'permission', message: expect.stringContaining('Screen Recording') });
  // With the right, the recordings come by themselves.
  b.disturb = undefined;
  b.pass(3 * HOUR);
  await b.runToEnd(k.id);
  expect(versions(id(1)).map((i) => i.files.length)).toEqual([1, 4]);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('takes a very large recording piece by piece', async () => {
  const { b, k, world, versions } = await start();
  world.files['/r1-0.webm'] = new Uint8Array(110 * 1024 * 1024);
  await b.runToEnd(k.id);
  expect(versions(id(1))[0].files.find((f) => f.name === 'recording.webm')?.size).toBe(110 * 1024 * 1024);
}, 60_000);

it('copies a call of which an agent recorded only a part by hand', async () => {
  const { b, k, world, versions } = await start();
  const now = b.deps.now().toISOString();
  const part = world.add(voice(world, id(52), { conversationStart: now, conversationEnd: now, participants: [{ purpose: 'agent', sessions: [{ mediaType: 'voice', recording: false, snippetRecording: true }] }] }));
  world.data.recordings[part] = world.data.recordings[id(1)];
  await b.runToEnd(k.id);
  expect(versions(part).at(-1)!.files.map((f) => f.name)).toContain('recording.webm');
});

it('copies everything and tells nothing while the list of Genesys is a day or two behind', async () => {
  for (const behind of [30, 54]) {
    const { b, k, world, days, versions } = await start(Object.assign(new Genesys(), { behind }));
    await b.runToEnd(k.id);
    expect(new Set(b.items().map((i) => i.sourceId)).size).toBe(spec.items.length);
    const jobs = world.jobs.size;
    // These went on for longer than the question for new ones reaches back.
    const long: string[] = [];
    const parts = new Set<string | undefined>();
    for (let day = 0; day < 8; day++) {
      if (day < 5) long.push(world.add({ conversationStart: new Date(world.now.getTime() - 10 * DAY).toISOString() }));
      for (let i = 0; i < 4; i++) {
        await days(0.25);
        parts.add((await b.connection(k.id)).partError?.message);
      }
    }
    expect(long.map((x) => versions(x).length), `${behind} hours`).toEqual([1, 1, 1, 1, 1]);
    expect([...parts]).toEqual([undefined]);
    // One a day, however often it looks.
    expect(world.jobs.size - jobs).toBeLessThan(10);
  }
});

it('doesn\'t pass over a long conversation when Genesys is late with its list', async () => {
  const { b, k, world, days, versions } = await start();
  await b.runToEnd(k.id);
  const from = b.deps.now().getTime();
  // It is in the list only when the list was filled after its end. The question for new ones doesn't reach back to its beginning.
  const row = { ...world.data.conversations[3], conversationId: id(61), conversationStart: new Date(from - 10 * DAY).toISOString(), conversationEnd: new Date(from + HOUR).toISOString() };
  world.data.recordings[id(61)] = world.data.recordings[id(4)];
  world.stuck = from;
  await days(4);
  expect((await b.connection(k.id)).partError?.message).toMatch(/hasn't got its list of all conversations ready/);
  world.stuck = undefined;
  world.data.conversations.push(row);
  await days(1);
  expect(versions(id(61))).toHaveLength(1);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});
