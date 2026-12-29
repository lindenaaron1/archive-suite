import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { forgetsThePage, zoomAsks, zoomError, zoomList, zoomTime, zoomValues } from '../_shared/zoom.test-help.js';
import connector from './index.js';

type Row = Record<string, any> & { date_time: string };

class Zoom implements World {
  now = new Date(0);
  data = fixtureJson(import.meta.dirname, 'phone.json') as { texts: Row[]; calls: Row[]; voicemail: Row[] };
  real = false;
  /** The answer for the transcript of r1 instead of the transcript. */
  noWords: FakeAnswer | undefined;
  /** What Zoom says of the words of a voicemail. */
  said: object | undefined = { status: 2, content: 'Please call me back.', engine: 'made up' };
  fileRefused = false;
  soundsRefused = false;
  /** Conversations without a text of their own. */
  quiet = 0;
  private n = 0;

  add(): string {
    const id = `new-${++this.n}`;
    this.data.texts.push({ ...this.data.texts[1], message_id: id, message: id, date_time: this.now.toISOString() });
    return id;
  }
  answer(r: FakeRequest): FakeAnswer | undefined {
    const own = zoomAsks(r);
    if (own) return own;
    if (r.at === 'api.zoom.us/v2/phone/sms/download/a1') return this.fileRefused ? zoomError(403, 200) : answerFile('a picture', 'image/jpeg');
    if (/^zoom\.us\/v2\/phone\/(recording|voicemail)\/download\/\w+$/.test(r.at)) return this.soundsRefused ? zoomError(400, 200) : answerFile('sounds', 'audio/mpeg');
    if (r.path === '/v2/phone/recording_transcript/download/r1') return this.noWords ?? answerJson({ type: 'zoom_transcript', timeline: [{ text: 'Hello Sam.', userId: '101', users: [] }, { text: 'Hello.', users: [{ username: 'Sam' }] }] });
    if (r.path === '/v2/phone/recording_transcript/download/r2' || r.path.includes('recording_transcript/download/real')) return zoomError(400, 404);
    if (/^\/v2\/phone\/voice_mails\/\w+$/.test(r.path)) return answerJson({ id: r.path.split('/').at(-1), transcription: this.said });
    const inTime = zoomTime(r, 30);
    if (!inTime) return zoomError(400, 300);
    if (r.path === '/v2/phone/recordings') return zoomList(r, 'recordings', this.data.calls.filter((c) => inTime(c.date_time)), this);
    if (r.path === '/v2/phone/voice_mails') return Date.parse(r.query.from) < this.now.getTime() - 184 * 86_400_000 ? zoomError(400, 300) : zoomList(r, 'voice_mails', this.data.voicemail.filter((c) => inTime(c.date_time)), this);
    const texts = this.data.texts.filter((t) => inTime(t.date_time));
    if (r.path === '/v2/phone/sms/sessions') return zoomList(r, 'sms_sessions', texts.length ? [{ session_id: 's1', session_type: 'user', participants: [{ display_name: 'Pat Example', phone_number: '15555550100', is_session_owner: true }, { display_name: 'Sam', phone_number: '+15555550123' }] }, ...Array.from({ length: this.quiet }, (_, i) => ({ session_id: `quiet${i}`, session_type: 'user', participants: [] }))] : [], this);
    if (r.path === '/v2/phone/sms/sessions/s1') return zoomList(r, 'sms_histories', texts.map(({ session: _s, ...t }) => t), this);
    if (r.path.startsWith('/v2/phone/sms/sessions/quiet')) return zoomList(r, 'sms_histories', [], this);
    return undefined;
  }
}

const first = ['t1', 't2', 't3', 'recording r1', 'recording r2', 'voicemail v1'];
const spec: ConnectorSpec<Zoom> = {
  connector,
  fields: zoomValues,
  world: () => new Zoom(),
  items: first,
  real: () => {
    const world = new Zoom();
    world.real = true;
    for (let i = 0; i < 260; i++) {
      world.now = new Date(Date.parse('2025-12-01T08:00:00Z') + i * 7_200_000);
      world.add();
      world.data.calls.push({ ...world.data.calls[1], id: `real${i}`, date_time: world.now.toISOString() });
    }
    return { world, items: 526 };
  },
  addNew: (w) => w.add(),
  edit: { none: 'Texts and recordings can\'t be changed.' },
  remove: { none: 'Zoom doesn\'t report deletions.' },
  attachment: { item: 't1', name: 'order.jpg', data: 'a picture' },
  look: (items) => {
    expect(items.get('t1')).toMatchObject({ account: '+15555550100', direction: 'out', recipients: [{ name: 'Sam', address: '+15555550123' }], conversation: { id: 's1', name: 'Sam' } });
    expect(items.get('recording r1')).toMatchObject({ account: 'user-pat', kind: 'recording', text: '101: Hello Sam.\nSam: Hello.', extra: { seconds: 180 }, direction: 'out' });
    expect(items.get('voicemail v1')).toMatchObject({ title: 'Voicemail', text: 'Please call me back.', direction: 'in', sender: { address: '+15555550123' } });
  },
};
describeConnector(import.meta.dirname, spec);

it('copies the texts when the right for recordings is missing, and says so', async () => {
  const b = new Bench(spec, new Zoom());
  const k = await b.connect();
  b.disturb = (r) => (r.path === '/v2/phone/recordings' ? zoomError(400, 4711) : undefined);
  let r = await b.run(k.id);
  for (let i = 0; r.state === 'more' && i < 50; i++) r = await b.run(k.id);
  expect(r).toMatchObject({ state: 'done', parts: 1 });
  expect(b.items()).toHaveLength(4);
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'Recorded calls', message: expect.stringMatching(/scope/) });
});

it.each([
  ['texts', /\/sms\/sessions$/],
  ['calls', /\/recordings$/],
  ['voicemail', /\/voice_mails$/],
] as const)('reads older %s again from their start when Zoom has forgotten the page', async (what, path) => {
  const w = new Zoom();
  if (what === 'texts') w.quiet = 30;
  else for (let i = 0; i < 30; i++) w.data[what].push({ ...w.data[what].at(-1)!, id: `old${i}`, date_time: new Date(Date.parse('2026-01-10T08:00:00Z') + i * 3_600_000).toISOString() });
  const b = new Bench(spec, w);
  const k = await b.connect();
  await forgetsThePage(b, k.id, path);
  expect(b.items()).toHaveLength(what === 'texts' ? 6 : 36);
});

const words = (b: Bench<Zoom>) => b.items().filter((i) => i.sourceId === 'recording r1' && i.text === '101: Hello Sam.\nSam: Hello.');

it('fetches a transcript that Zoom writes only hours after the call', async () => {
  const w = new Zoom();
  w.noWords = zoomError(400, 404);
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(6);
  expect(words(b)).toHaveLength(0);
  w.noWords = undefined;
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(words(b)).toHaveLength(1);
});

const looks = async (b: Bench<Zoom>, id: string, hours: number) => {
  for (let i = 0; i < hours; i++) {
    b.pass(3_600_000);
    await b.runToEnd(id);
  }
};
const of = (b: Bench<Zoom>) => b.items().filter((i) => i.sourceId === 'recording r1');

it('stores nothing more, and fetches no sounds again, when the transcript never comes', async () => {
  const w = new Zoom();
  w.noWords = zoomError(400, 404);
  const b = new Bench(spec, w);
  const k = await b.connect();
  b.requests.length = 0;
  await b.runToEnd(k.id);
  await looks(b, k.id, 100);
  expect(of(b)).toHaveLength(1);
  expect(b.requests.filter((r) => r.includes('/phone/recording/download/r1'))).toHaveLength(1);
});

it('still completes a call whose sounds were refused at first, when the transcript never comes', async () => {
  const w = new Zoom();
  w.noWords = zoomError(400, 404);
  w.soundsRefused = true;
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  w.soundsRefused = false;
  await looks(b, k.id, 100);
  expect(of(b).map((i) => i.files.filter((f) => f.role === 'attachment').map((f) => f.name))).toEqual([[], ['recording.mp3']]);
});

const attached = (b: Bench<Zoom>) => of(b).map((i) => i.files.filter((f) => f.role === 'attachment').map((f) => f.name));

it('tries refused sounds at every look, also while the transcript is still to come, and keeps both', async () => {
  const w = new Zoom();
  w.noWords = zoomError(400, 404);
  w.soundsRefused = true;
  const b = new Bench(spec, w);
  w.data.calls.find((c) => c.id === 'r1')!.date_time = '2026-03-02T11:00:00Z';
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(of(b)[0].missing!.find((m) => m.name === 'recording.mp3')!.reason).toContain('tried again until 2026-03-16');
  await looks(b, k.id, 5);
  expect(b.requests.filter((r) => r.includes('/phone/recording/download/r1')).length).toBeGreaterThan(2);
  // The sounds can be had for one look only. Then the transcript comes.
  w.soundsRefused = false;
  await looks(b, k.id, 8);
  w.soundsRefused = true;
  // They don't wait for the transcript.
  expect(attached(b)).toEqual([[], ['recording.mp3']]);
  w.noWords = undefined;
  await looks(b, k.id, 24);
  expect(attached(b)).toEqual([[], ['recording.mp3'], ['recording.mp3', 'transcript.json']]);
});

it('tries sounds for 14 days, and keeps the transcript when they never come', async () => {
  const w = new Zoom();
  w.noWords = zoomError(400, 404);
  w.soundsRefused = true;
  const b = new Bench(spec, w);
  w.data.calls.find((c) => c.id === 'r1')!.date_time = '2026-03-02T11:00:00Z';
  const k = await b.connect();
  await b.runToEnd(k.id);
  await looks(b, k.id, 5);
  w.noWords = undefined;
  await looks(b, k.id, 12 * 24);
  expect(attached(b), 'the transcript is there long before').toEqual([[], ['transcript.json']]);
  const late = b.requests.length;
  await looks(b, k.id, 24);
  expect(b.requests.slice(late).some((r) => r.includes('/phone/recording/download/r1'))).toBe(true);
  await looks(b, k.id, 3 * 24);
  expect(attached(b)).toEqual([[], ['transcript.json']]);
  expect(of(b).at(-1)).toMatchObject({ text: '101: Hello Sam.\nSam: Hello.', missing: [{ name: 'recording.mp3', reason: expect.stringContaining('tried again until 2026-03-16') }] });
  expect((await b.connection(k.id)).partError?.message).toContain('in 14 days of trying');
});

it.each([['a pause', 429], ['a wrong key', 401]] as const)('doesn\'t give sounds up when their last try meets %s', async (_what, status) => {
  const w = new Zoom();
  w.noWords = zoomError(400, 404);
  w.soundsRefused = true;
  const b = new Bench(spec, w);
  w.data.calls.find((c) => c.id === 'r1')!.date_time = '2026-03-02T11:00:00Z';
  const k = await b.connect();
  await b.runToEnd(k.id);
  await looks(b, k.id, 5);
  w.noWords = undefined;
  await looks(b, k.id, 13 * 24);
  expect(attached(b)).toEqual([[], ['transcript.json']]);
  // The days run out while the service lets nobody have the sounds. A wrong key is wrong for everything.
  b.disturb = (r) => (status === 401 || r.path.includes('/phone/recording/download/') ? answerJson({}, status) : undefined);
  for (let i = 0; i < 30; i++) {
    b.pass(3_600_000);
    await b.run(k.id);
  }
  expect(attached(b)).toEqual([[], ['transcript.json']]);
  b.disturb = undefined;
  w.soundsRefused = false;
  await looks(b, k.id, 24);
  expect(attached(b)).toEqual([[], ['transcript.json'], ['recording.mp3', 'transcript.json']]);
});

it('takes a transcript that comes only after many looks', async () => {
  const w = new Zoom();
  w.noWords = zoomError(400, 404);
  const b = new Bench(spec, w);
  w.data.calls.find((c) => c.id === 'r1')!.date_time = '2026-03-02T11:00:00Z';
  const k = await b.connect();
  await b.runToEnd(k.id);
  await looks(b, k.id, 12);
  w.noWords = undefined;
  await looks(b, k.id, 24);
  expect(words(b)).toHaveLength(1);
});

it('keeps a transcript as it is when it has another form', async () => {
  const w = new Zoom();
  w.noWords = answerFile('Pat: Hello Sam.', 'text/plain');
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(of(b)[0]).toMatchObject({ text: 'Pat: Hello Sam.' });
  expect(Buffer.from(b.file(of(b)[0], 'transcript.txt')!).toString()).toBe('Pat: Hello Sam.');
});

it('says that the right for transcripts is missing, and fetches them once it is there', async () => {
  const w = new Zoom();
  w.noWords = zoomError(400, 4711);
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(6);
  expect((await b.connection(k.id)).partError?.message).toMatch(/scope/);
  w.noWords = undefined;
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(words(b)).toHaveLength(1);
});

it('keeps a text whose picture is refused, and copies nothing again when a person gets another name', async () => {
  const w = new Zoom();
  w.fileRefused = true;
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(6);
  w.fileRefused = false;
  for (const c of w.data.calls) c.owner = { ...c.owner, name: 'Pat Sample' };
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === 't1').some((i) => i.files.some((f) => f.name === 'order.jpg'))).toBe(true);
  expect(b.items().filter((i) => i.sourceId.startsWith('recording'))).toHaveLength(2);
});

const mail = (b: Bench<Zoom>) => b.items().filter((i) => i.sourceId === 'voicemail v1');

it('fetches the words of a voicemail that Zoom is still writing down, and asks no more when there will be none', async () => {
  const w = new Zoom();
  w.data.voicemail[0].date_time = '2026-03-02T11:00:00Z';
  w.said = { status: 1 };
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(mail(b).map((i) => i.text)).toEqual([undefined]);
  expect(mail(b)[0].files.map((f) => f.name)).toContain('voicemail.mp3');
  expect(mail(b)[0].missing).toMatchObject([{ reason: expect.stringContaining('no transcript of this voicemail yet') }]);
  w.said = { status: 2, content: 'Hello Pat.' };
  await looks(b, k.id, 4);
  expect(mail(b).at(-1)).toMatchObject({ text: 'Hello Pat.' });

  w.data.voicemail.push({ ...w.data.voicemail[0], id: 'v2', date_time: w.now.toISOString() });
  w.said = { status: 4 };
  await looks(b, k.id, 1);
  const asked = b.requests.length;
  await looks(b, k.id, 48);
  expect(b.requests.slice(asked).filter((r) => r.includes('/phone/voice_mails/v2'))).toHaveLength(0);
  expect(b.items().find((i) => i.sourceId === 'voicemail v2')!.missing ?? []).toEqual([]);
});

it('says what to do when Zoom gives no voicemail to a smaller plan, and leaves it out if the person says so', async () => {
  const w = new Zoom();
  const refuse = (r: FakeRequest) => (r.path.startsWith('/v2/phone/voice_mails') ? answerJson({ code: 200, message: 'Only available for Business or higher accounts.' }, 400) : undefined);
  const b = new Bench(spec, w);
  const k = await b.connect();
  b.disturb = refuse;
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('choose No at "Copy voicemail too"') });
  b.disturb = (r) => (r.path.startsWith('/v2/phone/voice_mails') ? zoomError(400, 4711) : undefined);
  expect((await b.test(k.id)).message).toMatch(/missing a scope/);

  const small = new Bench({ ...spec, fields: { ...zoomValues, voicemail: 'no' } }, new Zoom());
  const s = await small.connect();
  small.disturb = refuse;
  expect(await small.test(s.id)).toMatchObject({ ok: true });
  await small.runToEnd(s.id);
  expect(small.items()).toHaveLength(5);
  expect((await small.connection(s.id)).partError).toBeUndefined();
});
