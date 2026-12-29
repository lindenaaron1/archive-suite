import { expect, it } from 'vitest';
import type { Connector, Ctx, HookRequest } from '../../core/contract.js';

import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { breaking } from '../../core/careful/breaking.test-help.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector from './index.js';

type Row = Record<string, any>;
const [ID, TOKEN, HOOK] = ['made-up-aircall-id', 'made-up-aircall-token', 'made-up-webhook-token'];

/** Answers as developer.aircall.io describes them: counted pages, times in seconds, six months of calls, links that run out. */
class Aircall implements World {
  now = new Date(0);
  data = fixtureJson(import.meta.dirname, 'aircall.json') as { calls: Row[]; transcripts: Record<string, Row>; text: Row; group: Row; username: Row };
  files: Record<string, string | Uint8Array> = { '/812.mp3': 'sounds', '/813-voicemail.mp3': 'voicemail', '/picture.jpg': 'a picture' };
  hooks: Row[] = [{ webhook_id: 'other-1', url: 'https://other.example.com/hook', active: true, token: 'other-hook-token', events: ['call.ended'] }];
  wrote: string[] = [];
  size = 2;
  private n = 900;

  add(more: Row = {}): string {
    const at = Math.floor(this.now.getTime() / 1000);
    this.data.calls.push({ ...this.data.calls[2], id: ++this.n, started_at: at, ended_at: at + 20, ...more });
    return String(this.n);
  }
  page(name: string, r: FakeRequest, all: readonly Row[]): FakeAnswer {
    const [size, page] = [Math.min(this.size, Number(r.query.per_page)), Number(r.query.page)];
    if (Number(r.query.per_page) > 50 || size * page > 10_000) return answerJson({ error: 'Bad Request' }, 400);
    return answerJson({ meta: { count: size, total: all.length, current_page: page, per_page: size, next_page_link: page * size < all.length ? `https://api.aircall.io/v1/${name}?page=${page + 1}` : null }, [name]: all.slice((page - 1) * size, page * size) });
  }
  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.url.host.endsWith('.example.com')) {
      if (r.headers.authorization) return answerJson({}, 400);
      if (r.query.good !== '1') return { status: 403, body: '<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>' };
      return this.files[r.path] === undefined ? answerJson({}, 404) : answerFile(this.files[r.path], 'audio/mpeg');
    }
    if (r.url.host !== 'api.aircall.io') return undefined;
    if (r.headers.authorization !== `Basic ${Buffer.from(`${ID}:${TOKEN}`).toString('base64')}`) return answerJson({ error: 'Forbidden' }, 403);
    const at = r.path.replace('/v1', '');
    if (at === '/ping') return answerJson({ ping: 'pong' });
    if (at === '/calls') {
      const [from, to] = [Math.max(Number(r.query.from), this.now.getTime() / 1000 - 183 * 86_400), Number(r.query.to)];
      return this.page('calls', r, this.data.calls.filter((c) => c.started_at >= from && c.started_at <= to).sort((a, b) => a.started_at - b.started_at));
    }
    const m = /^\/calls\/(\d+)(\/transcription)?$/.exec(at);
    const call = m && this.data.calls.find((c) => String(c.id) === m[1]);
    if (m?.[2]) return this.data.transcripts[m[1]] ? answerJson(this.data.transcripts[m[1]]) : answerJson({ error: 'Not Found' }, 404);
    if (m) return call ? answerJson({ call }) : answerJson({ error: 'Not Found' }, 404);
    if (at === '/webhooks' && r.method === 'GET') return this.page('webhooks', r, this.hooks);
    if (at.startsWith('/webhooks')) {
      this.wrote.push(`${r.method} ${at}`);
      if (r.method === 'POST') this.hooks.push({ webhook_id: `hook-${++this.n}`, token: HOOK });
      const hook = r.method === 'POST' ? this.hooks.at(-1)! : this.hooks.find((h) => at.endsWith(h.webhook_id))!;
      return answerJson({ webhook: Object.assign(hook, r.json) }, r.method === 'POST' ? 201 : 200);
    }
    return undefined;
  }
}

/** The kit sends the proof in a header and has no earlier run. Aircall's proof stands in the body, so the test puts it there. */
const whole = async (ctx: Ctx, r: HookRequest): Promise<HookRequest> => {
  await ctx.keep.set('webhook token', ctx.webhookKey);
  return { ...r, body: Buffer.from(Buffer.from(r.body).toString().replace(/\}$/, `,"token":${JSON.stringify(r.headers['x-token'] ?? '')}}`)) };
};
const apart: Connector = { ...connector, check: async (ctx, r) => connector.check!(ctx, await whole(ctx, r)), receive: async (ctx, r) => connector.receive!(ctx, await whole(ctx, r)) };

/** 200 calls with a recording and a transcript each. */
function large(): Aircall {
  const w = new Aircall();
  w.size = 50;
  const [call] = w.data.calls;
  w.data.calls = Array.from({ length: 200 }, (_x, i) => ({ ...call, id: 10_000 + i, started_at: Date.parse('2026-02-20T00:00:00Z') / 1000 + i * 60 }));
  for (const c of w.data.calls) w.data.transcripts[c.id] = w.data.transcripts['812'];
  return w;
}

const spec: ConnectorSpec<Aircall> = {
  connector: apart,
  fields: { apiId: ID, apiToken: TOKEN },
  world: () => new Aircall(),
  items: ['812', '813', '814'],
  addNew: (w) => w.add(),
  edit: { none: 'Texts can\'t be changed at Aircall. Notes on calls are tested below.' },
  remove: { none: 'Aircall doesn\'t report deletions.' },
  attachment: { item: '812', name: 'recording.mp3', data: 'sounds' },
  real: () => ({ world: large(), items: 200 }),
  limit: (seconds) => answerJson({ error: 'Too many requests' }, 429, { 'x-aircallapi-limit': '120', 'x-aircallapi-remaining': '0', 'x-aircallapi-reset': String(Math.floor(Date.parse('2026-03-02T12:00:00Z') / 1000) + seconds), 'retry-after': String(seconds) }),
  look: (items) => {
    expect(items.get('812')).toMatchObject({ account: '1234', kind: 'call', direction: 'in', title: 'Incoming call, 3:00', sender: { name: 'Sam Example', address: '+15555550123' }, recipients: [{ name: 'Pat Example', address: '+15555550100' }], sentAt: '2026-03-02T11:00:00.000Z', conversation: { name: 'Sam Example' }, text: 'Pat Example: Hello, this is Pat.\nSam Example: Hello. Where is the map?\n\nNote by Pat Example: Wants the map.' });
    expect(items.get('813')).toMatchObject({ title: 'Incoming call, voicemail', sender: { address: 'anonymous' }, recipients: [{ name: 'Front desk' }] });
    expect(items.get('813')!.files.map((f) => f.name)).toEqual(['call.json', 'voicemail.mp3']);
    expect(items.get('814')).toMatchObject({ account: '1235', direction: 'out', title: 'Outgoing call, not answered', sender: { name: 'Kim Example', address: '+15555550101' }, recipients: [{ address: '+15555550124' }] });
  },
  webhook: (w, { key }) => ({ request: { headers: { 'content-type': 'application/json', 'x-token': key }, body: Buffer.from(JSON.stringify(w.data.text)) }, items: [w.data.text.data.id] }),
};
describeConnector(import.meta.dirname, spec);

/** Both calls some weeks old, so that only the list of files in trouble can bring a file. */
const old = () => {
  const w = new Aircall();
  for (const c of w.data.calls) for (const f of ['started_at', 'answered_at', 'ended_at']) if (c[f]) c[f] -= 30 * 86_400;
  return w;
};
describeBadFile('a recording', spec, { world: old, is: (r) => r.path === '/812.mp3', item: '812', name: 'recording.mp3', data: 'sounds' });
describeBadFile('a voicemail', spec, { world: old, is: (r) => r.path === '/813-voicemail.mp3', item: '813', name: 'voicemail.mp3', data: 'voicemail' });

const HOUR = 3_600_000;
const start = async (world = new Aircall()) => {
  const b = new Bench({ ...spec, connector }, world);
  const k = await b.connect();
  const send = (o: unknown) => b.hookAndWork(k.id, { method: 'POST', path: '', query: {}, headers: { 'content-type': 'application/json' }, body: Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)) });
  return { b, k, world, send, versions: (id: string) => b.items().filter((i) => i.sourceId === id).sort((x, y) => x.versionNumber - y.versionNumber) };
};

it('takes texts only with the token of its own webhook', async () => {
  const { b, k, world, send } = await start();
  expect((await send({ ...world.data.text, token: HOOK })).status).toBe(401);
  await b.runToEnd(k.id);
  const calls = b.items().length;
  for (const token of [undefined, '', null, 'other-hook-token', { a: 1 }, [HOOK]]) expect((await send({ ...world.data.text, token })).status).toBe(401);
  for (const text of ['', 'null', '[]', '{', '"x"']) expect((await send(text)).status).toBeGreaterThanOrEqual(400);
  expect(b.items()).toHaveLength(calls);
  for (const e of [world.data.text, world.data.group, world.data.username, world.data.text, { ...world.data.text, event: 'message.status_updated', data: { id: 'x1', status: 'delivered' } }]) expect((await send({ ...e, token: HOOK })).status).toBeLessThan(300);
  expect(b.items()).toHaveLength(calls + 3);
  const at = (e: Row) => b.items().find((i) => i.sourceId === e.data.id)!;
  expect(at(world.data.text)).toMatchObject({ account: '1234', direction: 'in', text: 'Here is my picture.', sender: { name: 'Sam Example', address: '+15555550123' }, recipients: [{ name: 'Front desk', address: '+15555550100' }] });
  expect(Buffer.from(b.file(at(world.data.text), 'picture.jpg')!).toString()).toBe('a picture');
  expect(at(world.data.group)).toMatchObject({ sender: { address: '+15555550123' }, recipients: [{ address: '+15555550100' }, { address: '+15555550124' }], conversation: { id: world.data.group.data.group_conversation_id } });
  expect(at(world.data.username)).toMatchObject({ direction: 'out', sender: { name: 'Pat Example' }, recipients: [{ name: 'Example Customer', address: 'GB.ExampleUser123' }], extra: { channel: 'WhatsApp' } });
});

it('keeps a text whose picture can no longer be fetched, and says so', async () => {
  const { b, k, world, send } = await start();
  await b.runToEnd(k.id);
  world.data.text.data.media_details[0].presigned_url = 'https://media.example.com/picture.jpg?good=0';
  expect((await send({ ...world.data.text, token: HOOK })).status).toBeLessThan(300);
  expect(b.items().find((i) => i.sourceId === world.data.text.data.id)).toMatchObject({ text: 'Here is my picture.', missing: [{ name: 'picture.jpg', reason: expect.stringContaining('no longer opens') }] });
});

it('waits some hours for a file whose server has a fault, then keeps the words without it', async () => {
  const { b, k, world, send } = await start();
  await b.runToEnd(k.id);
  await b.notDue(k.id);
  const calls = b.items().length;
  b.disturb = (r) => (r.path === '/picture.jpg' ? answerJson({}, 503) : undefined);
  expect((await send({ ...world.data.text, token: HOOK })).run.state).toBe('done');
  expect(b.items()).toHaveLength(calls);
  expect(await b.connection(k.id)).toMatchObject({ partError: { part: 'A message to the webhook', message: expect.stringContaining('is tried again') } });
  expect((await b.connection(k.id)).lastError).toBeUndefined();
  b.pass(4 * HOUR);
  await b.notDue(k.id);
  expect((await b.workHooks(k.id)).state).toBe('done');
  expect(b.items().find((i) => i.sourceId === world.data.text.data.id)).toMatchObject({ text: 'Here is my picture.', missing: [{ name: 'picture.jpg' }] });
});

it('takes over a new token of its webhook', async () => {
  const { b, k, world, send } = await start();
  await b.runToEnd(k.id);
  world.hooks[1].token = 'made-up-newer-token';
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect((await send({ ...world.data.text, token: HOOK })).status).toBe(401);
  expect((await send({ ...world.data.text, token: 'made-up-newer-token' })).status).toBeLessThan(300);
  expect(b.items().some((i) => i.sourceId === world.data.text.data.id)).toBe(true);
});

it('sets up its webhook once, leaves others alone, and switches it on again when Aircall switched it off', async () => {
  const { b, k, world } = await start();
  await b.runToEnd(k.id);
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(world.wrote).toEqual(['POST /webhooks']);
  expect(world.hooks[1]).toMatchObject({ custom_name: 'Archive', active: true, url: expect.stringContaining(k.id), events: expect.arrayContaining(['message.received', 'group_message.sent']) });
  world.hooks[1].active = false;
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(world.hooks[1].active).toBe(true);
  expect(world.wrote.at(-1)).toMatch(/^PUT \/webhooks\/hook-/);
  expect(world.hooks[0]).toMatchObject({ webhook_id: 'other-1', events: ['call.ended'] });
});

it('misses nothing when calls are deleted while it counts pages, and stores two calls of the same second', async () => {
  const { b, k, world } = await start();
  const at = Date.parse('2026-02-10T09:00:00Z') / 1000;
  const ids = [0, 60, 120, 120, 120, 120, 120, 180, 240, 300].map((s) => world.add({ started_at: at + s }));
  const first = world.data.calls.find((c) => String(c.id) === ids[0]);
  let asked = 0;
  b.disturb = (r) => {
    if (r.path === '/v1/calls' && ++asked === 3 && first) world.data.calls.splice(world.data.calls.indexOf(first), 1);
    return undefined;
  };
  await b.runToEnd(k.id);
  const got = b.items().map((i) => i.sourceId);
  for (const id of ids.slice(1)) expect(got).toContain(id);
});

it('asks for a fresh address when the one of the recording has run out', async () => {
  const { b, k, world, versions } = await start();
  b.disturb = (r) => (r.path === '/v1/calls' ? (Object.assign(world.data.calls[0], { recording: 'https://recordings.example.com/812.mp3?good=0' }), undefined) : r.path === '/v1/calls/812' ? (Object.assign(world.data.calls[0], { recording: 'https://recordings.example.com/812.mp3?good=1' }), undefined) : undefined);
  await b.runToEnd(k.id);
  expect(versions('812')).toHaveLength(1);
  expect(versions('812')[0].files.map((f) => f.name)).toEqual(['call.json', 'recording.mp3']);
});

it('keeps a call whose recording was deleted, and adds a note and a transcript that come later', async () => {
  const { b, k, world, versions } = await start();
  delete world.files['/813-voicemail.mp3'];
  const id = world.add({ started_at: Date.parse('2026-03-02T09:30:00Z') / 1000, recording: 'https://recordings.example.com/812.mp3?good=1' });
  await b.runToEnd(k.id);
  expect(versions('813')).toMatchObject([{ missing: [{ name: 'voicemail.mp3' }] }]);
  world.data.calls.at(-1)!.comments = [{ id: 3, content: 'Called back.', posted_by: { name: 'Kim Example' } }];
  world.data.transcripts[id] = world.data.transcripts['812'];
  for (let i = 0; i < 34; i++) {
    b.pass(HOUR);
    await b.runToEnd(k.id);
  }
  expect(versions(id).length).toBeGreaterThanOrEqual(2);
  expect(versions(id).at(-1)!.text).toBe('Kim Example: Hello, this is Pat.\n+15555550123: Hello. Where is the map?\n\nNote by Kim Example: Called back.');
});

it('doesn\'t ask for transcripts again when the plan has none', async () => {
  const { b, k } = await start();
  let asked = 0;
  b.disturb = (r) => (r.path.endsWith('/transcription') ? (asked++, answerJson({ error: 'Forbidden' }, 403)) : undefined);
  await b.runToEnd(k.id);
  expect(asked).toBe(1);
  expect(b.items()).toHaveLength(3);
  expect((await b.connection(k.id)).lastError).toBeUndefined();
});

it('waits as long as Aircall\'s own header says', async () => {
  const { b, k } = await start();
  const until = Date.parse('2026-03-02T12:00:00Z') / 1000 + 3600;
  b.disturb = (r) => (r.path === '/v1/calls' ? answerJson({ error: 'Too many requests' }, 429, { 'x-aircallapi-reset': String(until) }) : undefined);
  await b.run(k.id);
  expect(Date.parse((await b.connection(k.id)).nextRunAt!)).toBeGreaterThanOrEqual(until * 1000);
});

it('takes a very large recording piece by piece', async () => {
  const { b, k, world, versions } = await start();
  world.files['/812.mp3'] = new Uint8Array(110 * 1024 * 1024);
  await b.runToEnd(k.id);
  expect(versions('812')[0].files.find((f) => f.name === 'recording.mp3')?.size).toBe(110 * 1024 * 1024);
}, 60_000);

it.each(['a fault of the server', 'a break in the middle'])('is never stopped by texts with a picture that can\'t be had, one each hour for three days: %s', async (how) => {
  const { b, k, world, send, versions } = await start();
  await b.runToEnd(k.id);
  const line = breaking(b, (path) => how !== 'a fault of the server' && path === '/picture.jpg');
  b.disturb = (r) => (how === 'a fault of the server' && r.path === '/picture.jpg' ? answerJson({}, 500) : undefined);
  const texts: string[] = [];
  let call = '';
  for (let hour = 0; hour < 72; hour++) {
    const at = b.deps.now().toISOString();
    texts.push(`text-${hour}`);
    expect((await send({ ...world.data.text, token: HOOK, data: { ...world.data.text.data, id: `text-${hour}`, body: `Text ${hour}`, created_at: at, sent_at: at, updated_at: at } })).run.state).not.toBe('failed');
    if (hour === 40) call = world.add();
    for (let i = 0; i < 4; i++) {
      b.pass(HOUR / 4);
      expect((await b.run(k.id)).state).toBe('done');
    }
    // The words of a text are there after some hours, and a call that came meanwhile at once.
    if (hour > 5) expect(versions(`text-${hour - 5}`)).toMatchObject([{ text: `Text ${hour - 5}`, missing: [{ name: 'picture.jpg' }] }]);
    if (hour === 40) expect(versions(call)).toHaveLength(1);
  }
  expect((await b.connection(k.id)).failures ?? 0).toBe(0);
  expect(b.mails.filter((m) => m.subject.includes('doesn\'t work'))).toEqual([]);
  // One whose picture comes within these hours has it.
  b.disturb = undefined;
  line.when = () => false;
  for (let i = 0; i < 6; i++) {
    b.pass(HOUR);
    await b.run(k.id);
  }
  expect(b.waiting()).toBe(0);
  for (const id of texts) expect(versions(id)).toHaveLength(1);
  expect(versions('text-71')[0].files.map((f) => f.name)).toContain('picture.jpg');
});
