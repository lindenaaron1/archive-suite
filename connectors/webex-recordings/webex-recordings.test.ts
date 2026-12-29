import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { webexAsks, webexKeep, webexList, webexValues } from '../_shared/webex.test-help.js';
import connector from './index.js';

type Rec = Record<string, any> & { id: string; createTime: string; status: string };

/** A made-up Webex with recordings on one or two sites. */
class Webex implements World {
  now = new Date(0);
  data = fixtureJson<{ meetings: Rec[]; calls: Rec[]; records: Array<Record<string, any> & { created: string }> }>(import.meta.dirname, 'recordings.json');
  transcripts = new Set(['rec-1']);
  /** Details only together with the host's address. */
  strict = false;
  real = false;
  /** This one can't be read. */
  broken = '';
  noFilm = false;
  /** No film is ready yet. */
  noLinks = false;
  /** The answer for a film instead of a short one. */
  film: ((r: FakeRequest) => FakeAnswer) | undefined;
  private n = 0;

  add(set: Partial<Rec> = {}): string {
    const at = this.now.toISOString();
    const one = { ...structuredClone(this.data.meetings[0]), id: `rec-new-${++this.n}`, topic: `New ${this.n}`, createTime: at, timeRecorded: at, ...set } as Rec;
    this.data.meetings.unshift(one);
    return `meeting ${one.id}`;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.url.host === 'files.example.com') {
      expect(r.headers.authorization).toBeUndefined();
      return r.path.startsWith('/words/') ? answerFile('WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\nPat: Welcome\n', 'text/vtt') : this.noFilm ? answerJson({}, 403) : this.film?.(r) ?? answerFile(`film ${r.path.slice(6)}`, 'video/mp4');
    }
    const asks = webexAsks(r);
    if (asks) return asks;
    if (r.at === 'nln1wss.webex.com/notes/crec-1') return answerFile('Send the form', 'text/plain');
    if (r.url.host !== 'webexapis.com') return undefined;
    const inTime = (at: string) => {
      expect(Date.parse(r.query.to) - Date.parse(r.query.from)).toBeLessThanOrEqual(30 * 86_400_000);
      return Date.parse(at) >= Date.parse(r.query.from) && Date.parse(at) < Date.parse(r.query.to);
    };
    const asked = r.query.status ?? 'available';
    if (r.path === '/v1/admin/recordings') return webexList(r, this.data.meetings.filter((x) => x.status === asked && inTime(x.createTime) && (!r.query.siteUrl || x.siteUrl === r.query.siteUrl)), this.real);
    if (r.path === '/v1/admin/convergedRecordings') return webexList(r, this.data.calls.filter((x) => x.status === asked && inTime(x.createTime)), this.real);
    if (r.path === '/v1/events') return webexList(r, this.data.records.filter((x) => x.created >= r.query.from && x.created <= r.query.to), this.real);
    const m = /^\/v1\/(recordings|convergedRecordings)\/(.+)$/.exec(r.path);
    if (!m) return undefined;
    if (m[2] === this.broken) return answerJson({ message: 'Broken', trackingId: 'T-6' }, 500);
    const one = (m[1] === 'recordings' ? this.data.meetings : this.data.calls).find((x) => x.id === m[2]);
    if (!one || (this.strict && m[1] === 'recordings' && r.query.hostEmail !== one.hostEmail)) return answerJson({ message: 'Not found', trackingId: 'T-5' }, 404);
    const links = m[1] === 'recordings' ? this.noLinks ? {} : { recordingDownloadLink: `https://files.example.com/film/${one.id}?mark=${this.now.getTime()}`, audioDownloadLink: `https://files.example.com/film/${one.id}-sound` } : { audioDownloadLink: `https://files.example.com/film/${one.id}`, actionItemsDownloadLink: 'https://nln1wss.webex.com/notes/crec-1' };
    return answerJson({ ...one, temporaryDirectDownloadLinks: { ...links, ...(this.transcripts.has(one.id) ? { transcriptDownloadLink: `https://files.example.com/words/${one.id}` } : {}), expiration: this.now.toISOString() } });
  }
}

const spec: ConnectorSpec<Webex> = {
  connector,
  fields: webexValues,
  keep: webexKeep,
  world: () => new Webex(),
  items: ['meeting rec-1', 'meeting rec-2', 'meeting rec-3', 'call crec-1', 'event ev-1'],
  real: () => {
    const world = new Webex();
    world.real = true;
    for (let i = 0; i < 300; i++) {
      world.now = new Date(Date.parse('2026-01-05T08:00:00Z') + i * 3_600_000);
      world.transcripts.add(world.add().slice(8));
    }
    return { world, items: 305 };
  },
  addNew: (w) => w.add(),
  edit: (w) => {
    w.data.meetings[0].topic = 'Garden plans, first part';
    return 'meeting rec-1';
  },
  remove: { none: 'A recording that was thrown away is listed as such; it stays as it is in the archive.' },
  attachment: { item: 'meeting rec-1', name: 'Garden plans.mp4', data: 'film rec-1' },
  look: (items) => {
    expect(items.get('meeting rec-1')).toMatchObject({ kind: 'recording', title: 'Meeting recording: Garden plans', text: 'Pat: Welcome', sender: { name: 'Pat Example', address: 'pat@example.com' }, extra: { seconds: 4472 } });
    expect(items.get('meeting rec-1')!.files.map((f) => f.name)).toContain('transcript.vtt');
    expect(items.get('meeting rec-2')!.files.map((f) => f.name)).toContain('Old talk.arf');
    expect(items.get('call crec-1')!.files.map((f) => f.name)).toEqual(expect.arrayContaining(['action items.txt']));
    expect(items.get('event ev-1')).toMatchObject({ kind: 'call', title: 'Outgoing call, 3:12', direction: 'out', sender: { address: '+15555550111' }, recipients: [{ address: '+15555550100' }] });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async (change?: (w: Webex) => void, fields?: Record<string, string>) => {
  const w = new Webex();
  const b = new Bench(spec, w);
  change?.(w);
  const k = await b.connect(fields && { ...webexValues, ...fields });
  return { b, k, w };
};

it('adds the transcript when it comes later, and nothing when a recording is thrown away', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  const id = w.add();
  b.pass(1000);
  await b.runToEnd(k.id);
  w.transcripts.add(id.slice(8));
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  const of = () => b.items().filter((i) => i.sourceId === id);
  expect(of()).toHaveLength(2);
  w.data.meetings[0].status = 'deleted';
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(of()).toHaveLength(2);
});

it('asks once more with the host when Webex wants that', async () => {
  const { b, k } = await begin((w) => (w.strict = true));
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
});

it('reads every site that is named', async () => {
  const { b, k } = await begin((w) => w.add({ siteUrl: 'second.webex.com' }), { sites: 'https://example.webex.com/\nsecond.webex.com' });
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length + 1);
  expect(await b.test(k.id)).toMatchObject({ ok: true, message: 'Works. In the last 29 days: 2 recorded meetings, 1 recorded calls.' });
});

it('copies the others when one recording can\'t be read, says so, and copies that one later', async () => {
  const { b, k, w } = await begin((x) => (x.broken = 'rec-2'));
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(spec.items.filter((i) => i !== 'meeting rec-2').sort());
  expect((await b.connection(k.id)).partError?.part).toBe('Old talk');
  w.broken = '';
  b.pass(2 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
});

it('keeps a recording whose film is refused, and fetches the film later', async () => {
  const { b, k, w } = await begin((x) => (x.noFilm = true));
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
  w.noFilm = false;
  b.pass(2 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === 'meeting rec-1').some((i) => i.files.some((f) => f.name === 'Garden plans.mp4'))).toBe(true);
});

const looks = async (b: Bench<Webex>, id: string, hours: number) => {
  for (let i = 0; i < hours; i++) {
    b.pass(3_600_000);
    await b.runToEnd(id);
  }
};

it('stores nothing more, and fetches no film again, when the transcript never comes', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  const id = w.add();
  await looks(b, k.id, 100);
  expect(b.items().filter((i) => i.sourceId === id)).toHaveLength(1);
  expect(b.requests.filter((r) => r.includes(`/film/${id.slice(8)}`))).toHaveLength(1);
});

it('still completes a recording whose film came or was given out later, when the transcript never comes', async () => {
  for (const what of ['noLinks', 'noFilm'] as const) {
    const { b, k, w } = await begin();
    await b.runToEnd(k.id);
    b.pass(3_600_000);
    const id = w.add();
    w[what] = true;
    b.pass(1000);
    await b.runToEnd(k.id);
    w[what] = false;
    await looks(b, k.id, 100);
    expect(b.items().filter((i) => i.sourceId === id).map((i) => i.files.filter((f) => f.role === 'attachment').length), what).toEqual([0, 1]);
  }
});

it('keeps the transcript when it comes, and waits for a refused film as long as the right is missing', async () => {
  for (const comes of [true, false]) {
    const { b, k, w } = await begin();
    await b.runToEnd(k.id);
    b.pass(3_600_000);
    const id = w.add();
    w.noFilm = true;
    b.pass(1000);
    await b.runToEnd(k.id);
    const of = () => b.items().filter((i) => i.sourceId === id);
    const names = () => of().map((i) => i.files.filter((f) => f.role === 'attachment').map((f) => f.name));
    const tries = () => b.requests.filter((r) => r.includes(`/film/${id.slice(8)}`)).length;
    expect(of()[0].missing!.find((m) => m.name.endsWith('.mp4'))!.reason).toContain('It comes by itself once the right is there.');
    await looks(b, k.id, 5);
    expect(tries()).toBeGreaterThan(2);
    // It can be had for some looks only, before the transcript comes.
    if (comes) w.noFilm = false;
    await looks(b, k.id, 8);
    w.noFilm = true;
    w.transcripts.add(id.slice(8));
    await looks(b, k.id, 24);
    // Neither waits for the other one.
    if (comes) expect(names()).toEqual([[], [expect.stringMatching(/mp4$/)], [expect.stringMatching(/mp4$/), 'transcript.vtt']]);
    else {
      expect(names()).toEqual([[], ['transcript.vtt']]);
      for (let day = 0; day < 40; day++) {
        b.pass(86_400_000);
        await b.runToEnd(k.id);
      }
      expect(names()).toEqual([[], ['transcript.vtt']]);
      expect((await b.connection(k.id)).partError?.message).toContain('One file is missing, and fetched by itself once the right is there');
      w.noFilm = false;
      b.pass(86_400_000);
      await b.runToEnd(k.id);
      expect(names()).toEqual([[], ['transcript.vtt'], [expect.stringMatching(/mp4$/), 'transcript.vtt']]);
      expect(of().map((i) => i.kind)).toEqual(Array(3).fill(of()[0].kind));
      expect((await b.connection(k.id)).partError).toBeUndefined();
    }
  }
});

it.each([['a pause', 429], ['a wrong key', 401]] as const)('doesn\'t give a film up when its last try meets %s', async (_what, status) => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  const id = w.add();
  const film = (answer: number) => (b.disturb = (r) => (r.url.href.includes(`/film/${id.slice(8)}`) ? answerJson({}, answer) : undefined));
  film(500);
  b.pass(1000);
  await b.runToEnd(k.id);
  const names = () => b.items().filter((i) => i.sourceId === id).map((i) => i.files.filter((f) => f.role === 'attachment').map((f) => f.name));
  await looks(b, k.id, 5);
  w.transcripts.add(id.slice(8));
  await looks(b, k.id, 13 * 24);
  // The transcript doesn't wait for the film.
  expect(names()).toEqual([[], ['transcript.vtt']]);
  // The key ran out for everything, not only for this film.
  if (status === 401) b.disturb = () => answerJson({}, status);
  else film(status);
  for (let i = 0; i < 30; i++) {
    b.pass(3_600_000);
    await b.run(k.id);
  }
  expect(names()).toEqual([[], ['transcript.vtt']]);
  b.disturb = undefined;
  await looks(b, k.id, 24);
  expect(names()).toEqual([[], ['transcript.vtt'], [expect.stringMatching(/mp4$/), 'transcript.vtt']]);
});

const off = (): never => {
  throw new Error('made-up break');
};

it.each([['can\'t be reached', off], ['refuses each address', () => answerJson({}, 401)]])('copies everything else when the server of the transcripts %s, and these later', async (_what, fault) => {
  const { b, k, w } = await begin();
  w.transcripts.add('rec-1');
  b.disturb = (r) => (r.path.startsWith('/words/') ? fault() : undefined);
  await b.runToEnd(k.id);
  const of = () => b.items().filter((i) => i.sourceId === 'meeting rec-1').map((i) => i.files.filter((f) => f.role === 'attachment').map((f) => f.name));
  expect(of()).toEqual([[expect.stringMatching(/mp4$/)]]);
  expect(b.items()).toHaveLength(spec.items.length);
  expect((await b.connection(k.id)).failures ?? 0).toBe(0);
  b.disturb = undefined;
  await looks(b, k.id, 30);
  expect(of().at(-1)).toEqual([expect.stringMatching(/mp4$/), 'transcript.vtt']);
});

it('fetches a film as a stream, without a limit of its size', async () => {
  const { b, k, w } = await begin();
  w.film = () => ({ ...answerFile('a long film', 'video/mp4'), headers: { 'content-type': 'video/mp4', 'content-length': '900000000' } });
  await b.runToEnd(k.id);
  const film = b.items().find((i) => i.sourceId === 'meeting rec-1')!;
  expect(film.missing ?? []).toEqual([]);
  expect(Buffer.from(b.file(film, 'Garden plans.mp4')!).toString()).toBe('a long film');
});

it('asks nothing more about a recording that is there already', async () => {
  const { b, k, w } = await begin();
  w.transcripts.add(w.add().slice(8));
  b.pass(1000);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length + 1);
  b.pass(3_600_000);
  b.requests.length = 0;
  await b.runToEnd(k.id);
  expect(b.requests.filter((r) => /\/recordings\/rec|\/words\//.test(r) && !r.includes('admin'))).toEqual([]);
});
