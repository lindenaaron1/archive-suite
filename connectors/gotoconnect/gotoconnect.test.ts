import { expect, it } from 'vitest';
import { changeConnection } from '../../core/connections.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector, { transcriptText } from './index.js';

type Row = Record<string, any>;
const ACCOUNT = '2930718022414574861';
const pad = (n: number) => String(n).padStart(4, '0');
const FILES: Record<string, string> = { 'media-1': 'a made-up picture', 'rec-1': 'made-up sound of a call', 'vm-1': 'made-up voicemail', 'fax-1': 'made-up fax page 1', 'fax-2': 'made-up sent fax' };

/** A made-up GoTo Connect: one account, one number for texts. Two entries a page; with `real` as many as are asked for, 100 at most. */
class GoTo implements World {
  now = new Date(0);
  data = fixtureJson<{ texts: Row[]; calls: Row[]; transcripts: Record<string, object>; voicemails: Row[]; faxes: Row[] }>(import.meta.dirname, 'world.json');
  /** Answers with this status instead of the file or the list. */
  status = new Map<string, number>();
  /** Nobody has the texting right for these numbers. */
  nobody = new Set(['pn-0']);
  marks = 'a';
  /** So often a mark of the list of numbers had run out. */
  marksRefused = 0;
  real = false;
  numbers: Row[] = [{ id: 'pn-0', number: '+15555550199', status: 'ACTIVE' }, { id: 'pn-1', number: '+15555550100', name: 'Garden', status: 'ACTIVE' }, { id: 'pn-2', number: '+15555550198', status: 'DEACTIVATED' }];
  box = '2026-02-28T08:00:00.000Z';
  private n = 0;

  text(set: Row = {}): string {
    const id = `new-${pad(++this.n)}`;
    this.data.texts.push({ ...structuredClone(this.data.texts[0]), id, timestamp: this.now.toISOString(), body: `New ${this.n}`, ...set });
    return `text +15555550100 ${id}`;
  }
  drop(id: string): string {
    const m = this.data.texts.find((x) => x.id === id)!;
    delete m.body;
    m.deletedTimestamp = this.now.toISOString();
    return `text +15555550100 ${id}`;
  }

  private page(r: FakeRequest, all: readonly Row[], key: string): FakeAnswer {
    if (this.status.has(key)) return answerJson({ errorCode: 'AUTHZ_INSUFFICIENT_SCOPE' }, this.status.get(key));
    const mark = r.query.pageMarker;
    if (mark && mark[0] !== this.marks && (key !== 'numbers' || ++this.marksRefused)) return answerJson({ errorCode: 'BAD_REQUEST' }, 400);
    const from = mark ? Number(mark.slice(1)) : 0;
    const size = this.real ? Math.min(Number(r.query.pageSize ?? 25), 100) : 2;
    return answerJson({ items: all.slice(from, from + size), ...(from + size < all.length ? { nextPageMarker: `${this.marks}${from + size}` } : {}) });
  }
  private file(id: string): FakeAnswer {
    return this.status.has(id) ? answerJson({}, this.status.get(id)) : answerFile(FILES[id], 'application/octet-stream');
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.at === 'authentication.logmeininc.com/oauth/token') {
      const good = r.headers.authorization === `Basic ${Buffer.from('made-up-app:made-up-secret-1').toString('base64')}` && r.form.grant_type === 'refresh_token' && r.form.refresh_token === 'refresh-1';
      return good ? answerJson({ access_token: 'goto-token-1', token_type: 'Bearer', expires_in: 3600, scope: '', principal: 'pat@example.com' }) : answerJson({ error: 'invalid_client' }, 401);
    }
    if (r.url.host === 'files.example.com') {
      if (r.headers.authorization) throw new Error('The key went to the wrong place.');
      return this.file(r.path.slice(1));
    }
    if (r.url.host !== 'api.goto.com' || r.method !== 'GET') return answerJson({}, 500);
    if (r.headers.authorization !== 'Bearer goto-token-1') return answerJson({ errorCode: 'AUTHN_INVALID_TOKEN' }, 401);
    const p = r.path.split('/').slice(1);
    const q = r.query;
    if (r.path === '/users/v1/me') return answerJson({ items: [{ accountKey: ACCOUNT, outboundPhoneNumbers: [] }] });
    if (r.path === '/voice-admin/v1/phone-numbers') return this.page(r, this.numbers, 'numbers');
    if (p[0] === 'voice-admin') return answerJson({ items: !this.nobody.has(p[3]) ? [{ userKey: 'user-kim', permissions: ['INSTANT_RESPONSE'] }, { userKey: 'user-pat', permissions: ['TEXTING'] }] : [] });
    if (p[0] === 'messaging') {
      if (q.userKey !== 'user-pat') return answerJson({ errorCode: 'UNAUTHORIZED' }, 403);
      if (p[2] === 'media') return this.file(p[3]);
      if (p[3]) return answerJson(this.data.texts.find((m) => m.id === p[3]) ?? {}, 200);
      const inside = this.data.texts.filter((m) => m.ownerPhoneNumber === q.ownerPhoneNumber && m.timestamp >= q.oldestTimestamp && m.timestamp <= q.newestTimestamp).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      if (p[2] === 'messages') return this.page(r, inside.filter((m) => m.contactPhoneNumbers.join() === r.url.searchParams.getAll('contactPhoneNumber').join()), 'texts');
      return this.page(r, [...new Map(inside.map((m) => [m.contactPhoneNumbers.join(), { ownerPhoneNumber: m.ownerPhoneNumber, contactPhoneNumbers: m.contactPhoneNumbers }])).values()], 'texts');
    }
    if (p[0] === 'call-events-report') {
      if (Date.parse(q.endTime) - Date.parse(q.startTime) > 31 * 86_400_000) return answerJson({}, 400);
      return this.page(r, this.data.calls.filter((c) => c.callCreated >= q.startTime && c.callCreated < q.endTime), 'calls');
    }
    if (p[0] === 'recording') {
      if (p[2] === 'transcriptions') return this.status.has(p[3]) ? answerJson({}, this.status.get(p[3])) : answerJson(this.data.transcripts[p[3]]);
      return p[5] === 'token-1' ? this.file(p[3]) : answerJson({ token: 'token-1', expires: '2026-03-02T13:00:00Z' });
    }
    if (r.path === '/voicemail/v1/voicemailboxes') return this.page(r, [{ voicemailboxId: 'box-0', lastUpdatedTimestamp: '2020-01-01T00:00:00Z' }, { voicemailboxId: 'box-1', lastUpdatedTimestamp: this.box }], 'voicemail');
    if (p[0] === 'voicemail') {
      const list = this.data.voicemails.filter((v) => v.voicemailboxId === p[3]).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      const show = ({ words: _w, ...v }: Row) => v;
      if (p[2] === 'voicemailboxes') return answerJson({ page: Number(q.page), pageSize: 2, matchesTotal: list.length, items: list.slice(Number(q.page) * 2, Number(q.page) * 2 + 2).map(show) });
      const v = this.data.voicemails.find((x) => x.voicemailId === p[3])!;
      if (p[4] === 'mediacontent') return r.headers.accept === 'audio/mpeg' ? this.file(p[3]) : answerFile('base64');
      return p[4] === 'transcription' ? answerJson({ id: p[3], text: v.words, status: 'SUCCESS' }) : answerJson(show(v));
    }
    if (p[0] === 'fax') {
      const show = ({ way: _w, ...f }: Row) => f;
      if (p[3]) return answerJson({ ...show(this.data.faxes.find((f) => f.faxId === p[3])!), content: { url: `https://files.example.com/${p[3]}` } });
      return this.page(r, this.data.faxes.filter((f) => f.way === q.type).map(show), 'faxes');
    }
    return undefined;
  }
}

/** So many numbers with a text each, and 150 calls. */
function large(numbers: number): GoTo {
  const w = new GoTo();
  w.real = true;
  w.numbers = Array.from({ length: numbers }, (_x, i) => ({ id: `n${i}`, number: `+1555555${pad(i)}`, name: `Line ${i}`, status: 'ACTIVE' }));
  w.data.texts = w.numbers.map((n, i) => ({ ...structuredClone(w.data.texts[0]), id: `many-${i}`, ownerPhoneNumber: n.number }));
  const call = w.data.calls[0];
  w.data.calls = Array.from({ length: 150 }, (_x, i) => {
    const at = Date.parse('2026-02-20T00:00:00Z') + i * 3_600_000;
    return { ...structuredClone(call), conversationSpaceId: `many-${i}`, callCreated: new Date(at).toISOString(), callEnded: new Date(at + 60_000).toISOString() };
  });
  return w;
}

const spec: ConnectorSpec<GoTo> = {
  connector,
  fields: { clientId: 'made-up-app', clientSecret: 'made-up-secret-1' },
  keep: { 'sign-in': JSON.stringify({ refresh: 'refresh-1' }) },
  world: () => new GoTo(),
  items: ['text +15555550100 m1', 'text +15555550100 m2', 'text +15555550100 m3', 'text +15555550100 m4', 'call space-1', 'call space-2', 'voicemail vm-1', 'fax fax-1', 'fax fax-2'],
  addNew: (w) => w.text(),
  edit: (w) => {
    w.data.calls[0].aiAnalysis = { sentiment: 'POSITIVE', topics: [], summary: 'Kim asked for a visit.', flags: [] };
    return 'call space-1';
  },
  remove: (w) => w.drop('m1'),
  attachment: { item: 'text +15555550100 m2', name: 'garden.jpg', data: 'a made-up picture' },
  // The voicemail and the two faxes are there too.
  real: () => ({ world: large(130), items: 130 + 150 + 3 }),
  look: (items) => {
    expect(items.get('text +15555550100 m1')).toMatchObject({ account: ACCOUNT, direction: 'in', text: 'When do you come?', sender: { address: '+15555550123' }, recipients: [{ name: 'Garden', address: '+15555550100' }] });
    expect(items.get('text +15555550100 m2')).toMatchObject({ direction: 'out', sender: { name: 'Garden', address: '+15555550100' } });
    expect(items.get('call space-1')).toMatchObject({ kind: 'call', direction: 'in', text: 'Pat Example: Good morning.\nOther side: Hello, Kim here.', recipients: [{ name: 'Pat Example', address: 'pat@example.com' }], extra: { seconds: 180, answered: true } });
    expect(items.get('call space-1')!.files.map((f) => f.name)).toEqual(['call.json', 'recording-1.mp3', 'transcript-1.json']);
    expect(items.get('call space-2')).toMatchObject({ direction: 'out', extra: { outcome: 'MISSED', seconds: 0, answered: false } });
    expect(items.get('voicemail vm-1')).toMatchObject({ kind: 'recording', text: 'Please call me back.', sender: { name: 'Kim Example', address: '+15555550123' } });
    expect(items.get('fax fax-1')).toMatchObject({ title: 'Fax from Lee Example', direction: 'in', extra: { pages: 2 } });
  },
};
describeConnector(import.meta.dirname, spec);
describeBadFile('a picture', spec, { is: (r) => r.path.endsWith('/media/media-1') });
describeBadFile('a recording', spec, { is: (r) => r.path.includes('/recordings/rec-1/'), item: 'call space-1', name: 'recording-1.mp3', data: FILES['rec-1'] });
describeBadFile('a transcript', spec, { is: (r) => r.path.endsWith('/transcriptions/tr-1'), item: 'call space-1', name: 'transcript-1.json', data: JSON.stringify(new GoTo().data.transcripts['tr-1']) });
describeBadFile('a voicemail', spec, { is: (r) => r.path.endsWith('/vm-1/mediacontent'), item: 'voicemail vm-1', name: 'voicemail.mp3', data: FILES['vm-1'] });
describeBadFile('a fax', spec, { is: (r) => r.at === 'files.example.com/fax-1', item: 'fax fax-1', name: 'fax.pdf', data: FILES['fax-1'] });

async function begin(set?: (w: GoTo) => void, fields: Record<string, string> = {}) {
  const world = new GoTo();
  set?.(world);
  const b = new Bench({ ...spec, fields: { ...spec.fields, ...fields } }, world);
  const { id } = await b.connect();
  const of = (sourceId: string) => b.items().filter((i) => i.sourceId === sourceId).sort((x, y) => x.versionNumber - y.versionNumber);
  return { b, id, world, of };
}

it('reads very many numbers in several runs, each day again, and copies everything else meanwhile', async () => {
  const { b, id, world } = await begin((w) => Object.assign(w, large(220)));
  b.requestMs = 300;
  // One run has time for about 150 requests; the numbers alone need 223.
  const first = await b.runToEnd(id, 65_000);
  expect(first.stored).toBe(220 + 150 + 3);
  b.pass(25 * 3_600_000);
  world.numbers.push({ id: 'n999', number: '+15555559999', status: 'ACTIVE' });
  world.numbers = world.numbers.filter((n) => n.id !== 'n1');
  world.data.texts.push({ ...world.data.texts[0], id: 'later', ownerPhoneNumber: '+15555559999', timestamp: world.now.toISOString() });
  b.pass(20 * 60_000);
  await b.runToEnd(id, 65_000);
  b.pass(20 * 60_000);
  b.requests.length = 0;
  await b.runToEnd(id, 65_000);
  expect(b.items().some((i) => i.sourceId === 'text +15555559999 later')).toBe(true);
  expect(b.requests.some((r) => r.includes('conversations') && r.includes('5555550001')), 'a number that is gone is not asked for').toBe(false);
}, 120_000);

it('begins an account\'s numbers anew when their page mark ran out between two runs', async () => {
  const { b, id, world } = await begin((w) => {
    w.numbers = Array.from({ length: 12 }, (_x, i) => ({ id: `n${i}`, number: `+1555555${pad(i)}`, status: 'ACTIVE' }));
    w.data.texts = w.numbers.map((n, i) => ({ ...structuredClone(w.data.texts[0]), id: `many-${i}`, ownerPhoneNumber: n.number }));
  });
  b.requestMs = 9000;
  expect((await b.run(id, 90_000)).state).toBe('more');
  expect(b.items()).toHaveLength(0);
  world.marks = 'b';
  b.requestMs = 40;
  await b.runToEnd(id);
  expect(b.items().filter((i) => i.sourceId.startsWith('text '))).toHaveLength(12);
  expect((await b.connection(id)).partError).toBeUndefined();
});

it('copies only the numbers that are named, in any spelling', async () => {
  const { b, id } = await begin((w) => Object.assign(w, large(5)), { numbers: '(555) 555-0003', calls: 'no', voicemail: 'no', faxes: 'no' });
  await b.runToEnd(id);
  expect(b.items().map((i) => i.sourceId)).toEqual(['text +15555550003 many-3']);
});

it('keeps the key in the address of a recording out of every error', async () => {
  const { b, id } = await begin();
  b.disturb = (r) => (r.path.endsWith('/token-1') ? answerJson({}, 500) : undefined);
  await b.run(id);
  b.disturb = (r) => (r.path.endsWith('/token-1') ? answerJson({}, 404) : undefined);
  await b.run(id);
  expect(b.requests.some((r) => r.includes('token-1'))).toBe(true);
  expect(b.everythingWritten()).not.toContain('token-1');
});

it('gets the recording and the transcript of a call when they come later', async () => {
  const { b, id, world, of } = await begin();
  await b.runToEnd(id);
  b.pass(20 * 60_000);
  world.data.calls.push({ ...structuredClone(world.data.calls[0]), conversationSpaceId: 'space-3', callCreated: world.now.toISOString(), callEnded: new Date(world.now.getTime() + 60_000).toISOString(), participants: [{ name: 'Pat Example', number: '1001', recordingId: 'rec-1' }] });
  world.status.set('rec-1', 404);
  b.pass(20 * 60_000);
  await b.runToEnd(id);
  expect(of('call space-3').map((i) => i.files.length)).toEqual([1]);
  world.status.clear();
  b.pass(65 * 60_000);
  await b.runToEnd(id);
  expect(of('call space-3').map((i) => i.files.length)).toEqual([1, 2]);
  expect(of('call space-3')[1].completes).toBe(of('call space-3')[0].id);
  world.data.calls.at(-1)!.participants[0].transcriptIds = ['tr-1'];
  b.pass(86_400_000);
  await b.runToEnd(id);
  expect(of('call space-3').at(-1)!.text).toContain('Good morning.');
});

it('notices days later that a text was deleted, and goes on when a page mark ran out', async () => {
  const { b, id, world, of } = await begin();
  b.requestMs = 9000;
  for (let i = 0; i < 80 && (await b.run(id, 90_000)).state === 'more'; i++) world.marks = world.marks === 'a' ? 'b' : 'a';
  b.requestMs = 40;
  await b.runToEnd(id);
  expect(b.items()).toHaveLength(spec.items.length);
  world.drop('m3');
  b.pass(25 * 3_600_000);
  await b.runToEnd(id);
  expect(of('text +15555550100 m3').map((i) => i.kind)).toEqual(['message', 'deletion']);
  expect(of('text +15555550100 m5'), 'never copied, so its deletion isn\'t kept').toHaveLength(0);
});

it('copies the rest when one part is refused, and a file that is refused later', async () => {
  const { b, id, world, of } = await begin((w) => {
    w.status.set('calls', 403);
    w.status.set('media-1', 403);
  });
  expect(await b.run(id)).toMatchObject({ state: 'done', parts: 2 });
  expect((await b.connection(id)).partError?.message).toMatch(/^Calls: GoTo Connect doesn't allow this/);
  expect(b.items()).toHaveLength(spec.items.length - 2);
  world.status.clear();
  b.pass(2 * 3_600_000);
  expect((await b.run(id)).state).toBe('done');
  expect(b.items()).toHaveLength(spec.items.length + 1);
  expect(of('text +15555550100 m2').map((i) => i.files.length)).toEqual([1, 2]);
});

it('leaves out what is set to No', async () => {
  const { b, id } = await begin(undefined, { calls: 'no', faxes: 'no', voicemail: 'no' });
  await b.runToEnd(id);
  expect(b.items().every((i) => i.sourceId.startsWith('text '))).toBe(true);
  expect(b.requests.some((r) => /fax|voicemail|call-events/.test(r))).toBe(false);
});

it('waits for the words of a voicemail, and reads a box again only when it changed', async () => {
  const { b, id, world, of } = await begin();
  await b.runToEnd(id);
  b.requests.length = 0;
  b.pass(20 * 60_000);
  await b.runToEnd(id);
  expect(b.requests.some((r) => r.includes('/voicemails?'))).toBe(false);
  world.data.voicemails.push({ ...world.data.voicemails[0], voicemailId: 'vm-2', timestamp: world.now.toISOString(), transcriptionStatus: 'IN_PROGRESS' });
  FILES['vm-2'] = 'second voicemail';
  world.box = world.now.toISOString();
  b.pass(20 * 60_000);
  await b.runToEnd(id);
  expect(of('voicemail vm-2').map((i) => i.text)).toEqual(['']);
  world.data.voicemails[1].transcriptionStatus = 'SUCCESS';
  b.pass(65 * 60_000);
  await b.runToEnd(id);
  expect(of('voicemail vm-2').map((i) => i.text)).toEqual(['', 'Please call me back.']);
});

it('reads a transcript without words', () => {
  expect(transcriptText({ results: [{ transcript: ' ', channel: 0 }] }, 'Pat')).toBe('');
  expect(transcriptText(undefined, 'Pat')).toBe('');
});

it('adds the words of a voicemail that couldn\'t be fetched for two days', async () => {
  const { b, id, of } = await begin();
  const voicemail = `voicemail ${new GoTo().data.voicemails[0].voicemailId}`;
  b.disturb = (r) => (r.path.endsWith('/transcription') ? answerJson({}, 500) : undefined);
  await b.runToEnd(id);
  expect(of(voicemail).map((i) => i.text)).toEqual(['']);
  for (let day = 0; day < 2; day++) {
    b.pass(25 * 3_600_000);
    await b.runToEnd(id);
  }
  expect(of(voicemail)).toHaveLength(1);
  b.disturb = undefined;
  b.pass(25 * 3_600_000);
  await b.runToEnd(id);
  expect(of(voicemail).map((i) => i.text)).toEqual(['', 'Please call me back.']);
});

it('puts no name in front of the words of a recording in mono', () => {
  const said = (channel: number) => ({ results: [{ transcript: 'Hello.', startTimeMs: 0, channel: 0 }, { transcript: 'Kim here.', startTimeMs: 900, channel }] });
  expect(transcriptText(said(0), 'Pat')).toBe('Hello.\nKim here.');
  expect(transcriptText(said(1), 'Pat')).toBe('Pat: Hello.\nOther side: Kim here.');
});

it('says at the test how many of all numbers have nobody who may read their texts', async () => {
  const { b, id, world } = await begin();
  expect(await b.test(id)).toMatchObject({ ok: true, found: expect.arrayContaining(['3 phone numbers', expect.stringMatching(/^Of all 2 active numbers, 1 with a person who has the texting right\. Texts of the others aren't copied$/), 'If texts of such a number are missing, give one person this right']) });
  world.nobody.add('pn-1');
  expect((await b.test(id)).found).toEqual(expect.arrayContaining([expect.stringMatching(/^Of all 2 active numbers, 0 /), expect.stringMatching(/If nobody texts with GoTo Connect, set "Copy texts" to No$/)]));
  world.numbers = Array.from({ length: 35 }, (_x, i) => ({ id: `pn-${i}`, number: `+1555555${pad(i)}`, status: 'ACTIVE' }));
  world.nobody = new Set(['pn-0', 'pn-17', 'pn-34']);
  expect((await b.test(id)).found).toEqual(expect.arrayContaining(['35 phone numbers', expect.stringMatching(/^Of all 35 active numbers, 32 with/)]));
  world.nobody.clear();
  expect((await b.test(id)).found!.some((x) => /texting right/.test(x))).toBe(false);
  // A limit after the first ones ends the counting, and the test goes on.
  let asked = 0;
  b.disturb = (r) => (r.path.endsWith('/permissions') && ++asked > 15 ? answerJson({}, 429, { 'retry-after': '3600' }) : undefined);
  world.nobody = new Set(['pn-0']);
  expect(await b.test(id)).toMatchObject({ ok: true, found: expect.arrayContaining(['35 phone numbers', expect.stringMatching(/^Of the first 14 active numbers, 13 with/)]) });
});

/** What the connection wrote down for the person, the oldest first. */
const notes = (b: Bench<GoTo>) => [...b.table.rows.values()].filter((r) => String(r.pk).startsWith('ERR#')).sort((x, y) => String(x.sk).localeCompare(String(y.sk))).map((r) => String(r.message));

it('remarks once how many numbers have nobody who may read their texts, and again only when there are more', async () => {
  const { b, id, world } = await begin((w) => {
    w.numbers = [...w.numbers, ...['pn-5', 'pn-6', 'pn-7', 'pn-8', 'pn-9'].map((n, i) => ({ id: n, number: `+1555555016${i}`, status: 'ACTIVE' }))];
  });
  world.nobody = new Set(['pn-0', 'pn-5', 'pn-7']);
  // The mark of a page runs out in the middle, so the list is read from its start once more: nothing is counted twice.
  b.requestMs = 9000;
  let runs = 0;
  for (; !world.marksRefused && runs < 20; runs++) {
    await b.run(id, 60_000);
    if (runs < 2) world.marks = world.marks === 'a' ? 'b' : 'a';
  }
  expect(world.marksRefused).toBeGreaterThan(0);
  b.requestMs = 40;
  const days = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await b.runToEnd(id);
      expect((await b.connection(id)).partError).toBeUndefined();
      b.pass(25 * 3_600_000);
    }
  };
  await days(4);
  expect(notes(b)).toEqual([expect.stringMatching(/^Texts: Of 3 numbers no texts are copied, because no person has the texting right for them\. .*set "Copy texts" to No\.$/)]);
  world.nobody = new Set(['pn-6']);
  await days(3);
  expect(notes(b)).toHaveLength(1);
  world.nobody = new Set(['pn-6', 'pn-7']);
  await days(3);
  expect(notes(b).slice(1)).toEqual([expect.stringContaining('Of 2 numbers no texts are copied')]);
  expect(b.mails).toEqual([]);
  await changeConnection(b.deps, b.entry, await b.connection(id), { fields: { numbers: '+15555550100' } });
  await days(3);
  expect(notes(b)).toHaveLength(2);
});

it('writes to the owner about a missing right for recordings, although a number has nobody who may read its texts', async () => {
  const { b, id, world } = await begin();
  const looks = async () => {
    for (let i = 0; i < 4; i++) {
      await b.runToEnd(id);
      b.pass(20 * 60_000);
    }
  };
  await looks();
  expect(b.mails).toEqual([]);
  world.data.calls.push({ ...structuredClone(world.data.calls[0]), conversationSpaceId: 'space-9', callCreated: world.now.toISOString(), callEnded: world.now.toISOString() });
  world.status.set('rec-1', 403);
  b.pass(3_600_000);
  await looks();
  expect(b.mails).toMatchObject([{ subject: expect.stringContaining('has a problem with one part') }]);
  expect((await b.connection(id)).partError?.message).toMatch(/^Some files: One file is missing/);
});

it('says which of the named numbers can\'t be copied, and no longer when they are taken out or work', async () => {
  const { b, id, world } = await begin(undefined, { numbers: '+15555550100\n+15555550199\n+15555550177' });
  await b.runToEnd(id);
  expect((await b.connection(id)).partError?.message).toMatch(/^Texts: No texts can be copied of \+15555550199, \+15555550177\. /);
  expect(b.items().some((i) => i.sourceId === 'text +15555550100 m1')).toBe(true);
  world.numbers = [{ id: 'pn-7', number: '+15555550177', status: 'ACTIVE' }, { id: 'pn-9', number: '+15555550199', status: 'ACTIVE' }, world.numbers[1]];
  b.pass(25 * 3_600_000);
  await b.runToEnd(id);
  b.pass(20 * 60_000);
  await b.runToEnd(id);
  expect((await b.connection(id)).partError).toBeUndefined();
});

it('fetches the picture of a text within a day after a short fault, although the recordings of hundreds of calls lack a right', async () => {
  const { b, id, world, of } = await begin((w) => {
    w.real = true;
    const call = w.data.calls[0];
    w.data.calls = Array.from({ length: 600 }, (_x, i) => {
      const at = Date.parse('2025-12-20T00:00:00Z') + i * 3_600_000;
      return { ...structuredClone(call), conversationSpaceId: `many-${i}`, callCreated: new Date(at).toISOString(), callEnded: new Date(at + 60_000).toISOString() };
    });
    w.status.set('rec-1', 403);
  });
  const hours = async (n: number) => {
    b.pass(n * 3_600_000);
    await b.runToEnd(id);
    expect((await b.connection(id)).lastError).toBeUndefined();
  };
  await hours(0);
  expect((await b.connection(id)).partError?.message, 'more are missing than stand on the list').toMatch(/^Some files: At least \d+ files are missing/);
  const text = world.text({ ...structuredClone(world.data.texts.find((t) => t.id === 'm2')!), id: 'late', timestamp: new Date(world.now.getTime() + 60_000).toISOString() }).replace(/new-\d+$/, 'late');
  world.status.set('media-1', 500);
  for (let h = 0; h < 6; h++) await hours(1);
  expect(of(text).map((i) => i.files.length)).toEqual([1]);
  world.status.delete('media-1');
  for (let h = 0; h < 24; h += 3) await hours(3);
  expect(of(text).map((i) => i.files.length)).toEqual([1, 2]);
  world.status.clear();
  for (let d = 0; d < 4; d++) await hours(24);
  expect(new Set(b.items().filter((i) => i.files.some((f) => f.name === 'recording-1.mp3')).map((i) => i.sourceId)).size).toBe(600);
  expect(b.items().filter((i) => i.sourceId.startsWith('call many-'))).toHaveLength(1200);
}, 120_000);

it('counts at the test only as far as the time goes, in a very large account', async () => {
  const { b, id, world } = await begin();
  world.numbers = Array.from({ length: 5000 }, (_x, i) => ({ id: `pn-${i}`, number: `+1555${String(1000000 + i)}`, status: 'ACTIVE' }));
  world.nobody = new Set(['pn-0']);
  b.requestMs = 300;
  (world as unknown as { real: boolean }).real = true;
  expect(await b.test(id)).toMatchObject({ ok: true, found: expect.arrayContaining([expect.stringMatching(/^More than \d+00 phone numbers$/), expect.stringMatching(/^Of the first \d+ active numbers, \d+ with/)]) });
}, 60_000);
