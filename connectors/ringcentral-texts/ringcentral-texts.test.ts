import { expect, it } from 'vitest';
import { makeZip } from '../../core/parts.test-help.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import connector from './index.js';

type Message = Record<string, any> & { extension: string; id: number; creationTime: string; lastModifiedTime: string; availability: string };
const FILES: Record<string, string> = { '81': 'a picture', '91': 'a voice', '92': '%PDF made up', '93': 'Please call me back.' };
const JWT = `made-up.${Buffer.from(JSON.stringify({ sub: '1', exp: 1798761600 })).toString('base64url')}.signature-123`;

/** A made-up RingCentral with three extensions; one of them holds no messages. */
class RingCentral implements World {
  now = new Date(0);
  messages = fixtureJson<Message[]>(import.meta.dirname, 'messages.json');
  reports: Array<{ id: string; from: string; to: string; looks: number }> = [];
  /** How often a report says "in progress" first. */
  slow = 1;
  spoiled = 0;
  tokenGood = true;
  most = 250;
  /** A page holds as many messages as were asked for, as at RingCentral. Else two, so that the small world has pages. */
  real = false;
  private n = 0;

  add(m: Partial<Message> = {}): Message {
    const at = this.now.toISOString();
    const one = { ...structuredClone(this.messages[0]), id: 9100000000 + ++this.n, subject: `New ${this.n}`, creationTime: at, lastModifiedTime: at, ...m } as Message;
    one.attachments = [];
    this.messages.unshift(one);
    return one;
  }
  change(id: number, set: Partial<Message>): void {
    Object.assign(this.messages.find((m) => m.id === id)!, set, { lastModifiedTime: this.now.toISOString() });
  }

  async answer(r: FakeRequest): Promise<FakeAnswer | undefined> {
    if (r.at === 'platform.ringcentral.com/restapi/oauth/token') {
      expect(r.headers.authorization).toBe(`Basic ${Buffer.from('made-up-client:made-up-secret').toString('base64')}`);
      return r.form.assertion === JWT ? answerJson({ access_token: 'token-123456', expires_in: 3600 }) : answerJson({ error: 'invalid_grant' }, 400);
    }
    if (r.headers.authorization !== 'Bearer token-123456') return answerJson({ errorCode: 'TokenInvalid' }, 401);
    const file = /\/content\/(\d+)$/.exec(r.path);
    if (file && r.url.host === 'media.ringcentral.com') return FILES[file[1]] ? answerFile(FILES[file[1]], 'application/octet-stream') : answerJson({ errorCode: 'CMN-102' }, 404);
    const path = r.path.replace('/restapi/v1.0/account/~', '');
    if (path === '/extension') {
      const all = [
        { id: 201, extensionNumber: '101', name: 'Pat Example', type: 'User', status: 'Enabled' },
        { id: 202, extensionNumber: '102', name: 'Kim Example', type: 'User', status: 'Enabled' },
        { id: 203, extensionNumber: '103', name: 'Front door', type: 'Department', status: 'Enabled' },
        { id: 204, name: 'Menu', type: 'IvrMenu' },
      ];
      const page = Number(r.query.page);
      return answerJson({ records: all.slice((page - 1) * 3, page * 3), navigation: page === 1 ? { nextPage: { uri: 'https://platform.ringcentral.com/next' } } : {} });
    }
    const m = /^\/extension\/(\d+)\/message-(sync|store)$/.exec(path);
    if (m) {
      if (m[1] === '203') return answerJson({ errorCode: 'CMN-102', message: 'Resource for parameter [extensionId] is not found' }, 404);
      const mine = this.messages.filter((x) => x.extension === m[1]).map(({ extension, ...x }) => (x.availability === 'Purged' ? { id: x.id, availability: 'Purged' } : { ...x, uri: `https://platform.ringcentral.com/m/${x.id}`, extensionId: extension }) as unknown as Message);
      const full = (id: number) => this.messages.find((x) => x.id === id)!;
      if (m[2] === 'store') {
        const list = mine.filter((x) => full(x.id).creationTime >= (r.query.dateFrom ?? '') && (!r.query.dateTo || full(x.id).creationTime <= r.query.dateTo));
        const page = Number(r.query.page ?? 1);
        const size = this.real ? Math.min(Number(r.query.perPage ?? 100), 1000) : 2;
        return answerJson({ records: list.slice((page - 1) * size, page * size), navigation: page * size < list.length ? { nextPage: { uri: 'https://platform.ringcentral.com/next' } } : {} });
      }
      const inc = r.query.syncType === 'ISync';
      if (inc && !this.tokenGood) {
        this.tokenGood = true;
        return answerJson({ errorCode: 'MSG-333', message: 'Parameter [syncToken] is invalid' }, 400);
      }
      const from = inc ? Buffer.from(r.query.syncToken, 'base64url').toString() : r.query.dateFrom;
      const list = mine.filter((x) => (inc ? full(x.id).lastModifiedTime : full(x.id).creationTime) >= from);
      return answerJson({ records: list.slice(0, this.most), syncInfo: { syncType: r.query.syncType, syncToken: Buffer.from(this.now.toISOString()).toString('base64url'), syncTime: this.now.toISOString(), olderRecordsExist: list.length > this.most } });
    }
    if (path === '/message-store-report' && r.method === 'POST') {
      this.reports.push({ id: `task-${this.reports.length + 1}`, from: r.json.dateFrom, to: r.json.dateTo, looks: 0 });
      return answerJson({ id: this.reports.at(-1)!.id, status: 'Accepted' }, 202);
    }
    const t = /^\/message-store-report\/([^/]+)(\/archive(?:\/(\d))?)?$/.exec(path);
    const report = this.reports.find((x) => x.id === t?.[1]);
    if (!t || !report) return undefined;
    if (!t[2]) {
      if (this.spoiled-- > 0) return answerJson({ id: report.id, status: 'Failed' });
      return answerJson({ id: report.id, status: report.looks++ < this.slow ? 'InProgress' : 'Completed' });
    }
    const held = this.messages.filter((x) => x.creationTime >= report.from && x.creationTime < report.to && x.availability !== 'Purged');
    if (!t[3]) return answerJson({ records: held.length ? [0, 1].map((n) => ({ size: 100, uri: `https://media.ringcentral.com/restapi/v1.0/account/~/message-store-report/${report.id}/archive/${n}` })) : [] });
    // The report gives the same messages with the names in another order and without some of them.
    const files: Record<string, string> = {};
    for (const e of new Set(held.map((x) => x.extension))) {
      files[`account/1/extension/${e}/message-store.json`] = JSON.stringify({ records: held.filter((x) => x.extension === e).map(({ extension: _e, ...x }) => Object.fromEntries(Object.entries(x).reverse())) });
    }
    return answerFile(await makeZip(files), 'application/zip');
  }
}

const first = ['9000000001', '9000000002', '9000000003', '9000000004', '9000000005'];
const spec: ConnectorSpec<RingCentral> = {
  connector,
  fields: { clientId: 'made-up-client', clientSecret: 'made-up-secret', jwt: JWT },
  world: () => new RingCentral(),
  items: first,
  addNew: (w) => String(w.add().id),
  // A text can't be changed; the written words of a voicemail come later than its sound.
  edit: (w) => {
    const v = w.messages.find((m) => m.id === 9000000003)!;
    w.change(v.id, { vmTranscriptionStatus: 'Completed', attachments: [...v.attachments, { id: 93, uri: `${v.attachments[0].uri.slice(0, -2)}93`, type: 'AudioTranscription', contentType: 'text/plain' }] });
    return String(v.id);
  },
  remove: (w) => {
    w.change(9000000002, { availability: 'Deleted' });
    return '9000000002';
  },
  attachment: { item: '9000000002', name: 'door.png', data: 'a picture' },
  // Texts of two hundred days: the newest come from the list of changes, the older ones from reports of ninety days.
  real: () => {
    const world = new RingCentral();
    world.real = true;
    for (let i = 0; i < 300; i++) {
      world.now = new Date(Date.parse('2026-03-02T11:00:00Z') - i * 16 * 3_600_000);
      world.add();
    }
    return { world, items: first.length + 300 };
  },
  look: (items) => {
    expect(items.get('9000000001')).toMatchObject({ account: 'Pat Example (101)', direction: 'in', text: 'Are you there?', sender: { address: '+15555550111' }, conversation: { id: '201 700' } });
    expect(items.get('9000000001')!.files).toHaveLength(1);
    expect(items.get('9000000003')).toMatchObject({ kind: 'recording', title: 'Voicemail', extra: { seconds: 12 } });
    expect(items.get('9000000003')!.files.map((f) => f.name)).toContain('AudioRecording 91.mp3');
    expect(items.get('9000000004')).toMatchObject({ title: 'Fax, 2 pages', account: 'Kim Example (102)' });
    expect(items.get('9000000005')).toMatchObject({ direction: 'internal', recipients: [{ name: 'Pat Example', address: 'extension 101' }] });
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
const ids = (b: Bench<RingCentral>) => b.items().map((i) => i.sourceId).sort();

it('says when the JWT credential ends', async () => {
  const { b, k } = await begin();
  expect(await b.test(k.id)).toMatchObject({ ok: true, message: 'Works. Found 3 extensions. The JWT credential ends on 2027-01-01. Make a new one before that day.', found: ['Pat Example (101)', 'Kim Example (102)', 'Front door (103)'] });
});

it('reads the time in between as a list when the sync can\'t go on', async () => {
  for (const how of ['refused', 'more than fit'] as const) {
    const { b, k, w } = await begin();
    await b.runToEnd(k.id);
    b.pass(30 * 86_400_000);
    const fresh = [1, 2, 3, 4, 5].map(() => String(w.add().id));
    b.pass(60_000);
    if (how === 'refused') w.tokenGood = false;
    w.most = 2;
    await b.runToEnd(k.id);
    expect(ids(b), how).toEqual([...first, ...fresh].sort());
  }
});

it('waits for a slow report without holding the run, and copies new messages meanwhile', async () => {
  const { b, k, w } = await begin((x) => (x.slow = 12));
  const r = await b.run(k.id);
  expect(r.state).toBe('pause');
  expect(ids(b)).toEqual(['9000000001']);
  b.pass(150_000);
  const fresh = String(w.add().id);
  b.pass(1000);
  await b.run(k.id);
  expect(ids(b)).toEqual(['9000000001', fresh].sort());
  await b.runToEnd(k.id);
  expect(ids(b)).toEqual([...first, fresh].sort());
});

it('asks for a new report when one fails, and shows the problem of that part after three', async () => {
  const once = await begin((w) => (w.spoiled = 2));
  await once.b.runToEnd(once.k.id);
  expect(ids(once.b)).toEqual(first);
  const { b, k, w } = await begin((x) => (x.spoiled = 3));
  expect(await b.run(k.id)).toMatchObject({ state: 'done', parts: 1 });
  const after = await b.connection(k.id);
  expect(after.partError).toMatchObject({ kind: 'service', part: 'The older messages', message: expect.stringMatching(/three times in a row/) });
  // No failure: the new messages are looked for at the usual time.
  expect(after.lastError).toBeUndefined();
  expect(after.failures ?? 0).toBe(0);
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(ids(b)).toEqual(first);
  expect(w.reports.length).toBeGreaterThan(3);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('keeps a text that was deleted before it was copied, and notes one that is gone', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(60_000);
  const early = w.add({ availability: 'Deleted' });
  w.change(9000000001, { availability: 'Purged' });
  b.pass(60_000);
  await b.runToEnd(k.id);
  const of = (id: number) => b.items().filter((i) => i.sourceId === String(id)).map((i) => i.kind).sort();
  expect(of(early.id)).toEqual(['deletion', 'message']);
  expect(of(9000000001)).toEqual(['deletion', 'message']);
});

it('gives the token to no other address', async () => {
  const { b, k, w } = await begin();
  w.messages[1].attachments[0].uri = 'https://files.example.com/81';
  expect((await b.run(k.id)).state).toBe('failed');
  expect((await b.connection(k.id)).lastError?.message).toMatch(/isn't its own/);
  expect(b.requests.some((r) => r.includes('files.example.com'))).toBe(false);
});
