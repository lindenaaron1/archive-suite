import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { ringCentralAsks, ringCentralValues } from '../_shared/ringcentral.test-help.js';
import { breaking } from '../../core/careful/breaking.test-help.js';
import connector from './index.js';

type Call = Record<string, any> & { id: string; startTime: string; lastModifiedTime: string };
const LOG = '/restapi/v1.0/account/~/call-log';

/** A made-up RingCentral with one call log. */
class RingCentral implements World {
  now = new Date(0);
  calls = fixtureJson<Call[]>(import.meta.dirname, 'calls.json');
  sounds: Record<string, string> = { '1662272004': 'a talk' };
  tokenGood = true;
  most = 250;
  /** Pages as large as they are asked for. */
  real = false;
  perPage = 1;
  private n = 0;

  add(m: Partial<Call> = {}): Call {
    const at = this.now.toISOString();
    const one = { ...structuredClone(this.calls[1]), id: `New${++this.n}`, startTime: at, lastModifiedTime: at, ...m } as Call;
    this.calls.unshift(one);
    return one;
  }
  change(id: string, set: Partial<Call>): void {
    Object.assign(this.calls.find((c) => c.id === id)!, set, { lastModifiedTime: this.now.toISOString() });
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    const asks = ringCentralAsks(r);
    if (asks) return asks;
    const sound = /\/recording\/(\d+)\/content$/.exec(r.path);
    if (sound && r.url.host === 'media.ringcentral.com') return this.sounds[sound[1]] ? answerFile(this.sounds[sound[1]], 'audio/mpeg') : answerJson({ errorCode: 'CMN-102' }, 404);
    if (r.url.host !== 'platform.ringcentral.com') return undefined;
    // The question whether the service works at all needs no details.
    expect(r.query.view).toBe(r.query.perPage === '1' ? 'Simple' : 'Detailed');
    const there = this.calls.filter((c) => !c.deleted);
    if (r.path === LOG) {
      const from = r.query.dateFrom ?? new Date(this.now.getTime() - 86_400_000).toISOString();
      const list = there.filter((c) => c.startTime >= from && c.startTime <= (r.query.dateTo ?? this.now.toISOString()));
      const page = Number(r.query.page ?? 1);
      const size = this.real ? Math.min(Number(r.query.perPage ?? 100), 1000) : this.perPage;
      list.sort((a, b) => (a.startTime > b.startTime ? -1 : a.startTime < b.startTime ? 1 : 0));
      // The list gives the same calls with the names in another order.
      const records = list.slice((page - 1) * size, page * size).map((c) => Object.fromEntries(Object.entries(c).reverse()));
      return answerJson({ records, paging: { page }, navigation: page * size < list.length ? { nextPage: { uri: 'https://platform.ringcentral.com/next' } } : {} });
    }
    if (r.path === `${LOG}-sync`) {
      const inc = r.query.syncType === 'ISync';
      if (!inc) expect(r.query.recordCount).toBe('250');
      if (inc && !this.tokenGood) {
        this.tokenGood = true;
        return answerJson({ errorCode: 'CLG-104', message: 'Parameter [syncToken] is invalid [max sync record number limit is exceeded]' }, 400);
      }
      const from = inc ? Buffer.from(r.query.syncToken, 'base64url').toString() : r.query.dateFrom;
      const list = (inc ? this.calls : there).filter((c) => (inc ? c.lastModifiedTime : c.startTime) >= from).map(({ uri: _u, ...c }) => (c.deleted ? { id: c.id, deleted: true } : c));
      return answerJson({ records: list.slice(0, this.most), syncInfo: { syncType: r.query.syncType, syncToken: Buffer.from(this.now.toISOString()).toString('base64url'), syncTime: this.now.toISOString() } });
    }
    const one = this.calls.find((c) => r.path === `${LOG}/${c.id}`);
    return one ? answerJson(one) : answerJson({ errorCode: 'CMN-102' }, 404);
  }
}

const spec: ConnectorSpec<RingCentral> = {
  connector,
  fields: ringCentralValues,
  world: () => new RingCentral(),
  items: ['VgLcd1KWffJVzUA', 'ASaoSC9FIMaOF24', 'Bb1internal0001', 'Dd1old000000001'],
  addNew: (w) => w.add().id,
  real: () => {
    const world = new RingCentral();
    world.real = true;
    for (let i = 0; i < 700; i++) {
      const c = world.add({ id: `Real${i}`, startTime: new Date(Date.parse('2026-01-10T08:00:00Z') + i * 1_800_000).toISOString(), recording: { id: String(5000 + i), type: 'Automatic', contentUri: `https://media.ringcentral.com/restapi/v1.0/account/1/recording/${5000 + i}/content` } });
      world.sounds[c.recording.id] = `talk ${i}`;
    }
    return { world, items: 704 };
  },
  edit: (w) => {
    w.change('ASaoSC9FIMaOF24', { result: 'Call connected', duration: 12 });
    return 'ASaoSC9FIMaOF24';
  },
  remove: (w) => {
    w.change('ASaoSC9FIMaOF24', { deleted: true });
    return 'ASaoSC9FIMaOF24';
  },
  attachment: { item: 'VgLcd1KWffJVzUA', name: 'recording 1662272004.mp3', data: 'a talk' },
  look: (items) => {
    expect(items.get('VgLcd1KWffJVzUA')).toMatchObject({ kind: 'call', title: 'Incoming call, 3:14, Accepted', direction: 'in', sender: { name: 'Kim Example', address: '+15555550111' }, recipients: [{ name: 'Front desk', address: '+15555550100' }, { name: 'Pat Example', address: 'extension 101' }], extra: { seconds: 194, recordings: 1 } });
    expect(items.get('ASaoSC9FIMaOF24')).toMatchObject({ title: 'Outgoing call, No Answer', direction: 'out' });
    expect(items.get('Bb1internal0001')).toMatchObject({ title: 'Internal call, 1:02:05, Call connected', direction: 'internal' });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async (change?: (w: RingCentral) => void) => {
  const w = new RingCentral();
  const b = new Bench(spec, w);
  change?.(w);
  const k = await b.connect();
  return { b, k, w };
};

it('counts the calls of the last day in the test', async () => {
  const { b, k } = await begin();
  expect(await b.test(k.id)).toMatchObject({ ok: true, message: 'Works. Found 1 call in the last 24 hours. The JWT credential ends on 2027-01-01. Make a new one before that day.' });
});

it('reads the time in between as a list when the sync can\'t go on', async () => {
  for (const how of ['refused', 'more than fit'] as const) {
    const { b, k, w } = await begin();
    await b.runToEnd(k.id);
    b.pass(3 * 86_400_000);
    const added = [1, 2, 3].map(() => w.add().id);
    if (how === 'refused') w.tokenGood = false;
    else for (let n = 0; n < 260; n++) added.push(w.add().id);
    await b.runToEnd(k.id);
    expect(b.items().map((i) => i.sourceId)).toEqual(expect.arrayContaining(added));
    expect(b.items().filter((i) => i.sourceId === 'VgLcd1KWffJVzUA')).toHaveLength(1);
  }
});

it('looks again for a recording that wasn\'t there yet, and gives up after two days', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  const recording = (id: string) => ({ recording: { id, type: 'Automatic', contentUri: `https://media.ringcentral.com/restapi/v1.0/account/1/recording/${id}/content` } });
  b.pass(3_600_000);
  const soon = w.add(recording('77')).id;
  const never = w.add(recording('78')).id;
  await b.runToEnd(k.id);
  const of = (id: string) => b.items().filter((i) => i.sourceId === id);
  expect(of(soon)).toHaveLength(1);
  expect(of(soon)[0].files.some((f) => f.role === 'attachment')).toBe(false);
  b.pass(1_200_000);
  await b.runToEnd(k.id);
  expect(of(soon)).toHaveLength(1);
  w.sounds['77'] = 'late talk';
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(of(soon)).toHaveLength(2);
  const whole = of(soon).find((i) => i.completes)!;
  expect(Buffer.from(b.file(whole, 'recording 77.mp3')!).toString()).toBe('late talk');
  b.pass(3 * 86_400_000);
  await b.runToEnd(k.id);
  b.requests.length = 0;
  await b.runToEnd(k.id);
  expect(b.requests.some((x) => x.includes('/call-log/'))).toBe(false);
  expect(of(never)).toHaveLength(1);
});

it('doesn\'t forget a recording that wasn\'t ready when the run breaks off right after its call', async () => {
  const { b, k, w } = await begin((x) => {
    x.calls[0].recording = { id: '80', type: 'Automatic', contentUri: 'https://media.ringcentral.com/restapi/v1.0/account/1/recording/80/content' };
    x.calls[0].startTime = '2026-03-02T11:30:00.000Z';
  });
  // The first run stores the new call and then fails at the older ones.
  b.disturb = (r) => (r.path === LOG && r.query.dateFrom ? answerJson({}, 500) : undefined);
  expect((await b.run(k.id)).state).toBe('failed');
  b.disturb = undefined;
  w.sounds['80'] = 'late talk';
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().flatMap((i) => i.files).map((f) => f.name)).toContain('recording 80.mp3');
});

it('waits for a late recording whose connection breaks off in the middle each time, and copies the other calls', async () => {
  const { b, k, w } = await begin((x) => {
    x.calls[0].recording = { id: '80', type: 'Automatic', contentUri: 'https://media.ringcentral.com/restapi/v1.0/account/1/recording/80/content' };
    x.calls[0].startTime = '2026-03-02T11:30:00.000Z';
  });
  await b.runToEnd(k.id);
  const all = b.items().length;
  w.sounds['80'] = 'late talk';
  const line = breaking(b, (path) => path.includes('/recording/80/'));
  for (let i = 0; i < 3; i++) {
    b.pass(3 * 3_600_000);
    await b.runToEnd(k.id);
  }
  expect(line.times).toBeGreaterThan(2);
  expect(b.items()).toHaveLength(all);
  line.when = () => false;
  for (let i = 0; i < 3; i++) {
    b.pass(24 * 3_600_000);
    await b.runToEnd(k.id);
  }
  expect(b.items().flatMap((i) => i.files).filter((f) => f.name === 'recording 80.mp3')).toHaveLength(1);
});

it('fetches a recording as a stream, without a limit of its size', async () => {
  const { b, k } = await begin();
  b.disturb = (r) => (r.path.endsWith('/recording/1662272004/content') ? { ...answerFile('a talk', 'audio/mpeg'), headers: { 'content-type': 'audio/mpeg', 'content-length': '900000000' } } : undefined);
  await b.runToEnd(k.id);
  expect(b.items().find((i) => i.sourceId === 'VgLcd1KWffJVzUA')!.files.map((f) => f.name)).toContain('recording 1662272004.mp3');
});

it('misses no call when another one is deleted while the pages are being read', async () => {
  const { b, k, w } = await begin();
  for (let i = 0; i < 6; i++) w.add({ id: `Old${i}`, startTime: `2025-11-2${i}T10:00:00.000Z` });
  w.perPage = 2;
  let pages = 0;
  b.disturb = (r) => {
    if (r.path === LOG && (r.query.dateFrom ?? '9') < '2025-11-20' && ++pages === 2) w.change('Old5', { deleted: true });
    return undefined;
  };
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toEqual(expect.arrayContaining(['Old0', 'Old1', 'Old2', 'Old3', 'Old4']));
  expect(pages).toBeGreaterThan(2);
});

it('never sends the token to a foreign address', async () => {
  const { b, k } = await begin((w) => {
    w.calls[1].recording = { id: '79', contentUri: 'https://files.example.com/79' };
  });
  await b.runToEnd(k.id);
  expect(b.requests.some((x) => x.includes('files.example.com'))).toBe(false);
  expect(b.items()).toHaveLength(4);
  expect(b.items().find((i) => i.missing?.length)!.missing![0].reason).toMatch(/isn't its own/);
});

const recorded = (id: string) => ({ id, type: 'Automatic', contentUri: `https://media.ringcentral.com/restapi/v1.0/account/1/recording/${id}/content` });
/** A call of three legs, each with a recording. */
const legs = (ids: readonly string[]): Partial<Call> => ({ recording: recorded(ids[0]), legs: ids.map((id) => ({ recording: recorded(id) })) });

it.each([
  [['81', '82'], ['81'], 'breaks off'],
  [['81', '82'], ['82'], 'breaks off'],
  [['81', '82', '83'], ['82'], 'breaks off'],
  [['81', '82', '83'], ['81', '83'], 'breaks off'],
  [['81', '82'], ['81'], 'comes later'],
  [['81', '82', '83'], ['81', '83'], 'comes later'],
  [['81', '82', '83'], ['82'], 'never comes'],
])('copies the recordings %j of a call when %j %s', async (ids, bad, how) => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  for (const id of ids) if (how === 'breaks off' || !bad.includes(id)) w.sounds[id] = `talk ${id}`;
  const line = breaking(b, (path) => how === 'breaks off' && bad.some((id) => path.includes(`/recording/${id}/`)));
  b.pass(3_600_000);
  const call = w.add(legs(ids)).id;
  const versions = () => b.items().filter((i) => i.sourceId === call);
  const have = () => [...new Set(versions().flatMap((i) => i.files.filter((f) => f.name.endsWith('.mp3')).map((f) => Buffer.from(b.file(i, f.name)!).toString())))].sort();
  const hours = async (n: number) => {
    for (let i = 0; i < n; i += 3) {
      await b.runToEnd(k.id);
      b.pass(3 * 3_600_000);
    }
  };
  await hours(9);
  expect(have()).toEqual(ids.filter((id) => !bad.includes(id)).map((id) => `talk ${id}`));
  expect((await b.connection(k.id)).failures ?? 0).toBe(0);
  // One after the other comes, and none waits for the next one.
  if (how !== 'never comes') {
    for (const id of bad) {
      w.sounds[id] = `talk ${id}`;
      line.when = (path) => how === 'breaks off' && bad.slice(bad.indexOf(id) + 1).some((x) => path.includes(`/recording/${x}/`));
      await hours(18);
      expect(have()).toContain(`talk ${id}`);
    }
    expect(have()).toEqual(ids.map((id) => `talk ${id}`));
    expect(versions().at(-1)!.missing ?? []).toEqual([]);
  }
  await hours(72);
  // Nothing is asked for any more, and no copy was made twice.
  b.requests.length = 0;
  await hours(48);
  expect(b.requests.filter((r) => r.includes('/recording/') || r.includes(call))).toEqual([]);
  expect(versions()).toHaveLength(how === 'never comes' ? 1 : 1 + bad.length);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('keeps a late recording although another one of its call never comes', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  const call = w.add(legs(['81', '82'])).id;
  await b.runToEnd(k.id);
  w.sounds['81'] = 'talk 81';
  for (let i = 0; i < 40; i++) {
    b.pass(3 * 3_600_000);
    await b.runToEnd(k.id);
  }
  const versions = b.items().filter((i) => i.sourceId === call);
  expect(versions.map((i) => i.files.map((f) => f.name).filter((n) => n.endsWith('.mp3')))).toEqual([[], ['recording 81.mp3']]);
  expect(versions.at(-1)!.missing?.map((m) => m.name)).toEqual(['recording 82.mp3']);
});

it('fetches first the recordings that RingCentral deletes first', async () => {
  const sound = (id: string) => ({ recording: { id, type: 'Automatic', contentUri: `https://media.ringcentral.com/restapi/v1.0/account/1/recording/${id}/content` } });
  const { b, k, w } = await begin((x) => (x.calls = []));
  const days = [5, 25, 45, 65, 75, 85, 88];
  const ids = days.map((d) => w.add({ id: `Day${d}`, startTime: new Date(w.now.getTime() - d * 86_400_000).toISOString(), ...sound(String(9000 + d)) }).id);
  // Each download takes most of a day, and a recording is gone after 90 days.
  b.disturb = (r) => {
    const n = /\/recording\/(\d+)\/content$/.exec(r.path)?.[1];
    if (!n) return undefined;
    const call = w.calls.find((c) => c.recording?.id === n)!;
    if (w.now.getTime() - Date.parse(call.startTime) > 90 * 86_400_000) return answerJson({ errorCode: 'CMN-102' }, 404);
    b.pass(14 * 3_600_000);
    return answerFile(`talk ${n}`, 'audio/mpeg');
  };
  await b.runToEnd(k.id);
  const whole = b.items().filter((i) => i.files.some((f) => f.name.endsWith('.mp3'))).map((i) => i.sourceId);
  expect(whole.sort()).toEqual(ids.sort());
});
