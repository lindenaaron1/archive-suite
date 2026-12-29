import { expect, it } from 'vitest';
import type { Connector, HookRequest } from '../../core/contract.js';

import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { hmac } from '../../core/webhook.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector, { readBig } from './index.js';

type Row = Record<string, any>;
const KEY = 'made-up-dialpad-key-1';
/** Long numbers stand as text in the fixtures and go out as the numbers Dialpad sends. */
const big = (o: unknown) => JSON.stringify(o).replace(/"(\d{13,19})"/g, '$1');
const answerBig = (o: unknown, status = 200): FakeAnswer => ({ status, headers: { 'content-type': 'application/json' }, body: big(o) });
const token = (key: string, payload: Row, alg = 'HS256') => {
  const text = [{ alg, typ: 'JWT' }, payload].map((x) => Buffer.from(big(x)).toString('base64url')).join('.');
  return `${text}.${hmac('sha256', key, text, 'base64url')}`;
};

/** Answers as developers.dialpad.com describes it: newest first, only finished calls, long numbers, an empty page in between. */
class Dialpad implements World {
  now = new Date(0);
  data = fixtureJson(import.meta.dirname, 'dialpad.json') as { calls: Row[]; transcripts: Record<string, Row>; text: Row };
  files: Record<string, string | Uint8Array> = { '/r/6011111111111111': 'sounds', '/v/6033333333333333': 'voicemail', '/recording/admincallrecording/share-1': 'admin sounds' };
  hooks: Row[] = [];
  subscriptions: Row[] = [];
  wrote: string[] = [];
  /** How the server of the pictures answers, by address. */
  picture: (r: FakeRequest) => FakeAnswer = (r) => answerFile(r.path.slice(1), 'image/png');
  /** 50 calls a page, as at Dialpad. */
  real = false;
  key = KEY;
  private n = 10;

  add(more: Row = {}): string {
    const call_id = `48112345678901236${++this.n}`;
    const at = String(this.now.getTime());
    this.data.calls.push({ ...this.data.calls[2], call_id, date_started: at, date_ended: at, ...more });
    return call_id;
  }
  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.url.host === 'content.dialpad.com') return r.headers.authorization ? answerJson({}, 400) : this.picture(r);
    if (r.url.host !== 'dialpad.com') return undefined;
    if (r.text && r.headers['content-type'] !== 'application/json') return answerJson({ error: { code: 415, message: 'unsupported media type' } }, 415);
    const right = r.headers.authorization === `Bearer ${this.key}`;
    if (!r.path.startsWith('/api/v2/')) return !right || this.files[r.path] === undefined ? answerFile('<!DOCTYPE html><html><title>Sign in</title></html>', 'text/html') : answerFile(this.files[r.path], 'audio/mpeg');
    if (!right) return answerJson({ error: { code: 401, message: 'Invalid API key' } }, 401);
    const at = r.path.replace('/api/v2', '');
    if (at === '/call') {
      const rows = this.data.calls.filter((c) => c.date_ended && (!c.anonymized || r.query.include_anonymized === 'true') && Number(c.date_started) > Number(r.query.started_after) && Number(c.date_started) < Number(r.query.started_before)).sort((a, b) => Number(b.date_started) - Number(a.date_started));
      const start = Number(r.query.cursor?.slice(1) ?? 0);
      // A page can be empty and still have one after it.
      if (rows.length > 2 && !r.query.cursor) return answerBig({ cursor: 'c0.0' });
      const from = Math.floor(start);
      const to = from + (this.real ? 50 : 2);
      return answerBig({ items: rows.slice(from, to), ...(to < rows.length ? { cursor: `c${to}` } : {}) });
    }
    const m = /^\/transcripts\/(\d+)$/.exec(at);
    if (m) return this.data.transcripts[m[1]] ? answerBig(this.data.transcripts[m[1]]) : answerJson({ error: { code: 404, message: 'transcript not found' } }, 404);
    if (at === '/recordingsharelink') return r.json.privacy === 'admin' && r.json.recording_type === 'admincallrecording' ? answerJson({ id: 'share-1', access_link: 'https://dialpad.com/recording/admincallrecording/share-1', privacy: 'admin' }) : answerJson({}, 400);
    if (r.method !== 'GET') this.wrote.push(`${r.method} ${at}`);
    if (at === '/webhooks' && r.method === 'GET') return answerBig({ items: this.hooks });
    if (at === '/webhooks') return this.hooks.push({ id: `60999999999999${++this.n}`, hook_url: r.json.hook_url, signature: { algo: 'HS256', type: 'jwt', secret: r.json.secret } }), answerBig(this.hooks.at(-1));
    if (at.startsWith('/webhooks/')) return Object.assign(this.hooks.find((h) => at.endsWith(h.id))!, { signature: { secret: r.json.secret } }), answerBig(this.hooks[0]);
    if (at === '/subscriptions/sms' && r.method === 'GET') return answerBig(this.subscriptions.length ? { items: this.subscriptions } : {});
    if (at === '/subscriptions/sms') {
      const webhook = this.hooks.find((h) => h.id === /"endpoint_id":(\d+)/.exec(r.text)?.[1]);
      if (!webhook) return answerJson({ error: { code: 400, message: 'bad endpoint' } }, 400);
      return this.subscriptions.push({ id: `60888888888888${++this.n}`, ...r.json, endpoint_id: undefined, webhook }), answerBig(this.subscriptions.at(-1));
    }
    if (at.startsWith('/subscriptions/sms/') && r.method === 'PATCH') return Object.assign(this.subscriptions.find((h) => at.endsWith(h.id))!, r.json), answerBig(this.subscriptions[0]);
    return undefined;
  }
}

/** The kit sends signatures in a header. Dialpad puts everything into the body, so the test takes the signature out and in again. */
const whole = (r: HookRequest): HookRequest => ({ ...r, body: Buffer.from(`${Buffer.from(r.body)}.${r.headers['x-signature'] ?? ''}`) });
const apart: Connector = { ...connector, check: (ctx, r) => connector.check!(ctx, whole(r)), receive: (ctx, r) => connector.receive!(ctx, whole(r)) };

/** 300 calls with a recording each. */
function large(): Dialpad {
  const w = new Dialpad();
  w.real = true;
  const [call] = w.data.calls;
  const at = Date.parse('2026-02-20T00:00:00Z');
  w.data.calls = Array.from({ length: 300 }, (_x, i) => ({ ...call, call_id: `48112345678901${10_000 + i}`, date_started: String(at + i * 60_000), date_ended: String(at + i * 60_000 + 30_000), recording_details: [call.recording_details[0]] }));
  return w;
}

const [C1, C2, C3] = ['4811234567890123451', '4811234567890123452', '4811234567890123453'];
const spec: ConnectorSpec<Dialpad> = {
  connector: apart,
  fields: { key: KEY },
  world: () => new Dialpad(),
  items: [C1, C2, C3],
  addNew: (w) => w.add(),
  edit: { none: 'Texts and finished calls can\'t be changed at Dialpad.' },
  remove: { none: 'Dialpad doesn\'t report deletions.' },
  attachment: { item: C1, name: 'recording 2.mp3', data: 'admin sounds' },
  real: () => ({ world: large(), items: 300 }),
  limit: (seconds) => (seconds > 100 ? answerJson({ error: { code: 429 } }, 429, { 'retry-after': String(seconds) }) : answerJson({ error: { code: 400, message: 'rate_limit_exceeded', errors: [{ domain: 'global', reason: 'badRequest', message: 'rate_limit_exceeded' }] } }, 400)),
  webhook: (w, { key }) => {
    const parts = token(key, w.data.text).split('.');
    return { request: { headers: { 'content-type': 'application/jwt', 'x-signature': parts[2] }, body: Buffer.from(parts.slice(0, 2).join('.')) }, items: [w.data.text.id] };
  },
  look: (items) => {
    expect(items.get(C1)).toMatchObject({ account: '5908860123456789', title: 'Incoming call, 3:00', text: 'Pat Example: Hello, this is Pat.\nSam Example: Hello.', sender: { name: 'Sam Example', address: '+15555550123' }, recipients: [{ name: 'Pat Example', address: '+15555550100' }], sentAt: '2026-03-02T11:00:00.000Z' });
    expect(items.get(C2)).toMatchObject({ title: 'Incoming call, voicemail', text: 'Please call me back.', conversation: { id: '4811234567890123459' } });
    expect(items.get(C2)!.files.map((f) => f.name)).toEqual(['call.json', 'voicemail.mp3']);
    expect(items.get(C3)).toMatchObject({ direction: 'internal', title: 'Internal call, not answered', recipients: [{ name: 'Kim Example' }] });
  },
};
describeConnector(import.meta.dirname, spec);

/** Everything some weeks old, so that only the list of files in trouble can bring a file. */
const old = () => {
  const w = new Dialpad();
  for (const c of w.data.calls) for (const f of ['date_started', 'date_connected', 'date_ended']) if (c[f]) c[f] = String(Number(c[f]) - 30 * 86_400_000);
  return w;
};
describeBadFile('a voicemail', spec, { world: old, is: (r) => r.path === '/v/6033333333333333', item: C2, name: 'voicemail.mp3', data: 'voicemail' });

const start = async (world = new Dialpad()) => {
  const b = new Bench({ ...spec, connector }, world);
  const k = await b.connect();
  const key = b.secrets.all.get(`connection/${k.id}`)!.webhookKey;
  const send = (body: string) => b.hookAndWork(k.id, { method: 'POST', path: '', query: {}, headers: { 'content-type': 'application/jwt' }, body: Buffer.from(body) });
  return { b, k, world, key, send };
};

it('reads long numbers without rounding them', () => {
  expect(readBig('{"a":4811234567890123451,"b":[1234567890123456,-1234567890123456],"c":"x 1234567890123456 \\" y","d":1.5,"e":1234567890123456.5,"f":12}')).toEqual({ a: '4811234567890123451', b: ['1234567890123456', '-1234567890123456'], c: 'x 1234567890123456 " y', d: 1.5, e: 1234567890123456.5, f: 12 });
});

it('takes a text out of a signed token, with its picture in full size', async () => {
  const { b, k, world, key, send } = await start();
  await b.notDue(k.id);
  expect((await send(token(key, world.data.text))).status).toBeLessThan(300);
  const [t] = b.items();
  expect(t).toMatchObject({ sourceId: '5747322335264456', account: '5908860123456789', kind: 'message', direction: 'out', text: 'This is the map.', sender: { name: 'Pat Example', address: '+15555550100' }, recipients: [{ name: 'Sam Example', address: '+15555550123' }] });
  expect(Buffer.from(b.file(t, 'picture.png')!).toString()).toBe('picture-1=s0');
});

it('keeps the words of a text whose picture can\'t be had, and fetches it by the address as it is when the large one is refused', async () => {
  const page = () => answerFile('<!DOCTYPE html><html></html>', 'text/html');
  for (const [name, picture] of [['refused', () => answerJson({}, 403)], ['gone', () => answerJson({}, 404)], ['a page', page], ['a wrong address', () => answerJson({}, 400)]] as const) {
    const { b, k, world, key, send } = await start();
    await b.notDue(k.id);
    world.picture = picture;
    expect((await send(token(key, world.data.text))).run.state, name).toBe('done');
    expect(b.items(), name).toMatchObject([{ text: 'This is the map.', missing: [{ name: 'picture', reason: expect.stringContaining('couldn\'t be fetched') }] }]);
    expect(b.waiting()).toBe(0);
  }
  const { b, k, world, key, send } = await start();
  await b.notDue(k.id);
  world.picture = (r) => (r.path.endsWith('=s0') ? answerJson({}, 403) : answerFile('small', 'image/jpeg'));
  await send(token(key, world.data.text));
  expect(Buffer.from(b.file(b.items()[0], 'picture.jpg')!).toString()).toBe('small');
});

it('waits some hours for a picture whose server has a fault, then keeps the words without it', async () => {
  const { b, k, world, key, send } = await start();
  await b.notDue(k.id);
  world.picture = () => answerJson({}, 503);
  expect((await send(token(key, world.data.text))).run.state).toBe('done');
  const texts = () => b.items().filter((i) => i.text === 'This is the map.');
  expect(texts()).toHaveLength(0);
  expect(b.waiting()).toBe(1);
  expect(await b.connection(k.id)).toMatchObject({ partError: { part: 'A message to the webhook', message: expect.stringContaining('is tried again') } });
  expect((await b.connection(k.id)).lastError).toBeUndefined();
  b.pass(4 * 3_600_000);
  await b.notDue(k.id);
  expect((await b.workHooks(k.id)).state).toBe('done');
  expect(texts()).toMatchObject([{ missing: [{ name: 'picture' }] }]);
});

it('changes nothing at Dialpad in a test', async () => {
  const { b, k, world } = await start();
  world.data.calls = [{ ...world.data.calls[0], recording_details: [{ id: '6099', recording_type: 'admincallrecording' }] }];
  b.requests.length = 0;
  expect((await b.test(k.id)).ok).toBe(true);
  expect(b.requests.filter((r) => !r.startsWith('GET'))).toEqual([]);
});

it('gives a webhook its key when it has none', async () => {
  const { b, k, world, key } = await start();
  await b.runToEnd(k.id);
  delete world.hooks[0].signature;
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(world.hooks[0].signature).toEqual({ secret: key });
});

it('refuses tokens with another key, another content or another way of signing', async () => {
  const { b, k, world, key, send } = await start();
  await b.notDue(k.id);
  const good = token(key, world.data.text).split('.');
  const other = Buffer.from(big({ ...world.data.text, text: 'changed' })).toString('base64url');
  for (const body of [token('another-key', world.data.text), [good[0], other, good[2]].join('.'), `${good[0]}.${good[1]}.`, `${good[0]}.${good[1]}`, token(key, world.data.text, 'none'), '', big(world.data.text)]) expect((await send(body)).status).toBe(401);
  expect(b.items()).toHaveLength(0);
});

it('sets up the webhook once, and switches it on again when somebody switched it off', async () => {
  const { b, k, world, key } = await start();
  await b.runToEnd(k.id);
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(world.wrote).toEqual(['POST /webhooks', 'POST /subscriptions/sms']);
  expect(world.hooks[0]).toMatchObject({ hook_url: expect.stringContaining(k.id), signature: { secret: key } });
  expect(world.subscriptions[0]).toMatchObject({ direction: 'all', enabled: true, include_internal: true });
  world.subscriptions[0].enabled = false;
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(world.subscriptions[0].enabled).toBe(true);
  expect(world.wrote.at(-1)).toMatch(/^PATCH \/subscriptions/);
});

it('says that the words are missing, copies the calls all the same, and is content with a better key', async () => {
  const { b, k, world, key, send } = await start();
  await b.runToEnd(k.id);
  const { text: _a, text_content: _b, mms_url: _c, ...bare } = world.data.text;
  await send(token(key, { ...bare, mms: false }));
  expect(b.items().find((i) => i.sourceId === bare.id)).toMatchObject({ missing: [{ name: 'words of the text', reason: expect.stringContaining('Message content export') }] });
  b.pass(20 * 60_000);
  const fresh = world.add();
  b.pass(20 * 60_000);
  expect((await b.run(k.id)).state).toBe('done');
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'Texts', message: expect.stringContaining('without their words') });
  expect(b.items().some((i) => i.sourceId === fresh)).toBe(true);
  world.key = 'made-up-dialpad-key-2';
  b.secrets.all.get(`connection/${k.id}`)!['field.key'] = world.key;
  b.pass(8 * 3_600_000);
  await b.runToEnd(k.id);
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(world.wrote.at(-1)).toMatch(/^PATCH \/subscriptions/);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('doesn\'t take a subscription for one office as its own', async () => {
  const { b, k, world } = await start();
  await b.runToEnd(k.id);
  Object.assign(world.subscriptions[0], { target_type: 'office', target_id: '5990000000000001' });
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(world.subscriptions).toHaveLength(2);
  expect(world.subscriptions[1]).toMatchObject({ direction: 'all', enabled: true });
  expect(world.subscriptions[1].target_id).toBeUndefined();
});

it('keeps a text without its number or its time as it came, and says so', async () => {
  for (const field of ['id', 'created_date']) {
    const { b, k, world, key, send } = await start();
    await b.notDue(k.id);
    const { [field]: _, ...text } = world.data.text;
    const body = token(key, text);
    expect((await send(body)).status).toBeLessThan(300);
    expect(b.items()).toMatchObject([{ extra: { unread: true, reason: expect.stringContaining('without its number or its time') } }]);
    expect(Buffer.from(b.file(b.items()[0], 'body.bin')!).toString()).toBe(body);
    expect((await b.connection(k.id)).partError?.message).toContain('kept as it came');
  }
});

it('doesn\'t keep a sign-in page as a recording', async () => {
  const { b, k, world } = await start();
  delete world.files['/r/6011111111111111'];
  let r = await b.run(k.id);
  for (let i = 0; r.state === 'more' && i < 50; i++) r = await b.run(k.id);
  expect(r).toMatchObject({ state: 'done', parts: 1 });
  expect(b.items().find((i) => i.sourceId === C1)!.missing).toMatchObject([{ name: 'recording.mp3', reason: expect.stringContaining('web page') }]);
  expect(b.items()).toHaveLength(3);
});

it('finds a call that ended hours after it began, and a transcript that came late', async () => {
  const { b, k, world } = await start();
  const id = world.add({ date_started: String(Date.parse('2026-03-02T11:50:00Z')), date_ended: null, date_connected: String(Date.parse('2026-03-02T11:50:00Z')), duration: 18_000_000 });
  await b.runToEnd(k.id);
  const versions = () => b.items().filter((i) => i.sourceId === id);
  for (let h = 0; h < 40; h++) {
    b.pass(3_600_000);
    if (h === 5) world.data.calls.at(-1)!.date_ended = String(b.deps.now().getTime());
    if (h === 6) world.data.transcripts[id] = { ...world.data.transcripts[C1], call_id: id };
    await b.runToEnd(k.id);
  }
  expect(versions()).toMatchObject([{ title: 'Internal call, 5:00:00', text: expect.stringContaining('Hello, this is Pat.') }]);
});

it('takes a very large recording piece by piece', async () => {
  const { b, k, world } = await start();
  world.files['/r/6011111111111111'] = new Uint8Array(110 * 1024 * 1024);
  await b.runToEnd(k.id);
  expect(b.items().find((i) => i.sourceId === C1)!.files.find((f) => f.name === 'recording.mp3')?.size).toBe(110 * 1024 * 1024);
}, 60_000);

it('is never stopped by texts with a picture that can\'t be had, one each hour for two days', async () => {
  const { b, k, world, key, send } = await start();
  await b.runToEnd(k.id);
  world.picture = () => answerJson({}, 503);
  const have = (id: string) => b.items().filter((i) => i.sourceId === id);
  let call = '';
  for (let hour = 0; hour < 48; hour++) {
    const text = { ...world.data.text, id: `57473223352${10_000 + hour}`, created_date: String(b.deps.now().getTime()) };
    expect((await send(token(key, text))).run.state).not.toBe('failed');
    if (hour === 20) call = world.add();
    for (let i = 0; i < 4; i++) {
      b.pass(900_000);
      expect((await b.run(k.id)).state).toBe('done');
    }
    if (hour > 5) expect(have(`57473223352${10_000 + hour - 5}`)).toMatchObject([{ missing: [{ name: 'picture' }] }]);
    if (hour === 21) expect(have(call)).toHaveLength(1);
  }
  expect((await b.connection(k.id)).failures ?? 0).toBe(0);
  expect(b.mails.filter((m) => m.subject.includes('doesn\'t work'))).toEqual([]);
});

it('copies the calls of deleted users too, and keeps what it had of a call that is made anonymous later', async () => {
  const w = new Dialpad();
  const b = new Bench(spec, w);
  const k = await b.connect();
  const gone = w.add({ anonymized: true, contact: null, external_number: null });
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toContain(gone);
  const before = b.items().filter((i) => i.sourceId === C1);
  Object.assign(w.data.calls.find((c) => c.call_id === C1)!, { anonymized: true, contact: null, external_number: null });
  b.pass(86_400_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === C1)).toEqual(expect.arrayContaining(before));
});
