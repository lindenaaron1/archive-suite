import { createHmac } from 'node:crypto';
import { expect, it } from 'vitest';

import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { breaking } from '../../core/careful/breaking.test-help.js';
import { slackText } from '../_shared/slack.js';
import connector from './index.js';

type Message = Record<string, any> & { channel: string; ts: string; thread_ts?: string };
const USERS = [
  { id: 'U1', name: 'pat', profile: { real_name: 'Pat Example', email: 'Pat@example.com' } },
  { id: 'U2', name: 'kim', profile: { real_name: 'Kim Example', email: 'kim@example.com' } },
  { id: 'B9', name: 'x', profile: {} },
];
const CHANNELS = [{ id: 'C1', name: 'garden', is_member: true }, { id: 'D1', is_im: true, user: 'U2' }, { id: 'C2', name: 'random', is_member: false }];

const DAY = 86_400_000;

/** A made-up workspace, two entries a page. */
class Slack implements World {
  now = new Date(0);
  messages = fixtureJson<Message[]>(import.meta.dirname, 'messages.json');
  scopes = '';
  fileAnswer = answerFile('the plan', 'text/plain');
  url = 'https://garden-example.slack.com/';
  /** The app has the right files:read. */
  mayFiles = true;
  /** What Slack answers instead of the details of a file. */
  infoAnswer: FakeAnswer | undefined;
  /** Pages as large as they are asked for. */
  real = false;
  private n = 0;

  ts(): string {
    return `${Math.floor(this.now.getTime() / 1000)}.${String(++this.n).padStart(6, '0')}`;
  }
  add(set: Partial<Message> = {}): string {
    const m = { channel: 'C1', type: 'message', user: 'U1', ts: this.ts(), text: `new ${this.n}`, ...set };
    this.messages.push(m);
    return `${m.channel}/${m.ts}`;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.headers.authorization !== 'Bearer xoxp-ab12') return r.url.host.endsWith('slack.com') ? answerJson({ ok: false, error: 'invalid_auth' }) : answerFile('wrong host', 'text/plain');
    if (r.at === 'files.slack.com/files-pri/T1-F1/download/plan.txt') return this.fileAnswer;
    if (r.url.host !== 'slack.com') return undefined;
    const from = Number(r.query.cursor ?? 0);
    const size = this.real ? Math.min(Number(r.query.limit ?? 100), 1000) : 2;
    const page = (key: string, all: readonly object[]) => answerJson({ ok: true, [key]: all.slice(from, from + size), response_metadata: { next_cursor: from + size < all.length ? String(from + size) : '' } });
    const show = ({ channel: _c, ...m }: Message) => m;
    const inTime = (m: Message) => (!r.query.oldest || Number(m.ts) >= Number(r.query.oldest)) && (!r.query.latest || Number(m.ts) <= Number(r.query.latest));
    const mine = this.messages.filter((m) => m.channel === r.query.channel).sort((a, b) => Number(b.ts) - Number(a.ts));
    switch (r.path) {
      case '/api/auth.test': return answerJson({ ok: true, url: this.url, team: 'Garden', team_id: 'T1', user_id: 'U1' }, 200, this.scopes ? { 'x-oauth-scopes': this.scopes } : {});
      case '/api/files.list': return answerJson(this.mayFiles ? { ok: true, files: [] } : { ok: false, error: 'missing_scope', needed: 'files:read' });
      case '/api/files.info': return this.infoAnswer ?? answerJson(this.mayFiles && r.query.file === 'F1' ? { ok: true, file: this.messages[0].files[0] } : { ok: false, error: 'file_not_found' });
      case '/api/conversations.list': return page('channels', CHANNELS);
      case '/api/conversations.info': return answerJson({ ok: true, channel: CHANNELS.find((c) => c.id === r.query.channel) });
      case '/api/users.list': return page('members', USERS);
      case '/api/users.info': {
        const user = USERS.find((u) => u.id === r.query.user);
        return answerJson(user ? { ok: true, user } : { ok: false, error: 'user_not_found' });
      }
      case '/api/conversations.history': return page('messages', mine.filter((m) => inTime(m) && (!m.thread_ts || m.thread_ts === m.ts)).map((m) => {
        const answers = this.messages.filter((x) => x.thread_ts === m.ts);
        return { ...show(m), ...(answers.length ? { thread_ts: m.ts, reply_count: answers.length, latest_reply: answers.map((a) => a.ts).sort().at(-1) } : {}) };
      }));
      case '/api/conversations.replies': {
        const thread = mine.find((m) => m.ts === r.query.ts)?.thread_ts ?? r.query.ts;
        return page('messages', mine.filter((m) => m.ts === thread || (m.thread_ts === thread && inTime(m))).reverse().map(show));
      }
      default: return undefined;
    }
  }
}

const hook = (event: object, now: Date, key = 'made-up-signing-1') => {
  const body = JSON.stringify(event);
  const time = String(Math.floor(now.getTime() / 1000));
  return { method: 'POST', body: Buffer.from(body), headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': time, 'x-slack-signature': `v0=${createHmac('sha256', key).update(`v0:${time}:${body}`).digest('hex')}` } };
};

const first = ['C1/1772359200.000100', 'C1/1772359260.000200', 'C1/1767225600.000300', 'C1/1735689600.000400', 'D1/1770000000.000500'];
const spec: ConnectorSpec<Slack> = {
  connector,
  fields: { token: 'xoxp-ab12', signingSecret: 'made-up-signing-1' },
  world: () => new Slack(),
  items: first,
  real: () => {
    const world = new Slack();
    world.real = true;
    for (let i = 0; i < 700; i++) {
      const ts = `${1_765_000_000 + i * 3600}.000100`;
      world.add({ ts, ...(i % 3 ? {} : { files: [{ ...world.messages[0].files[0], id: `R${i}` }] }) });
      if (i % 3 === 1) world.add({ ts: `${1_765_000_000 + i * 3600}.000200`, thread_ts: ts });
    }
    return { world, items: 5 + 700 + 233 };
  },
  addNew: (w) => w.add(),
  edit: (w) => {
    Object.assign(w.messages[0], { text: 'The new plan', edited: { user: 'U1', ts: w.ts() } });
    return first[0];
  },
  remove: { none: 'The list doesn\'t report deletions; the webhook does, see below.' },
  attachment: { item: first[0], name: 'plan.txt', data: 'the plan' },
  refused: answerJson({ ok: false, error: 'invalid_auth' }),
  webhook: (w, { now }) => ({ request: hook({ type: 'event_callback', event: { ...w.messages[4], event_ts: '1' } }, now), items: [first[4]] }),
  look: (items) => {
    expect(items.get(first[0])).toMatchObject({ account: 'T1', text: 'The plan for @Kim Example & all: here (https://example.com/plan)', sender: { name: 'Pat Example', address: 'pat@example.com' }, conversation: { id: 'C1', name: '#garden' }, extra: { filesElsewhere: 'budget' } });
    expect(items.get(first[1])).toMatchObject({ extra: { answerTo: '1772359200.000100' } });
    expect(items.get(first[2])).toMatchObject({ sender: { name: 'Calendar' }, text: 'Meeting\nat 10' });
    expect(items.get(first[4])).toMatchObject({ title: 'Direct message with Kim Example' });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async (w = new Slack()) => {
  const b = new Bench(spec, w);
  return { b, w, k: await b.connect() };
};

it('finds a new answer in a thread of last week', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(8 * 86_400_000);
  const id = w.add({ thread_ts: '1772359200.000100' });
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toContain(id);
});

it('answers the question for the address, and keeps an edit and a deletion that are reported', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  const send = (event: object) => b.hookAndWork(k.id, { path: '', query: {}, ...hook(event, b.deps.now()) });
  expect(await send({ type: 'url_verification', challenge: 'abc' })).toMatchObject({ status: 200, body: 'abc' });
  expect(b.kept()).toHaveLength(0);
  await send({ type: 'event_callback', event: { type: 'message', subtype: 'message_changed', channel: 'C1', ts: '1772452800.1', message: { ...w.messages[3], text: 'Hello all', edited: { user: 'U1', ts: '1772452800.0' } } } });
  await send({ type: 'event_callback', event: { type: 'message', subtype: 'message_deleted', channel: 'C1', ts: '1772452801.1', deleted_ts: w.messages[3].ts } });
  expect(b.items().filter((i) => i.sourceId === first[3]).map((i) => i.kind).sort()).toEqual(['deletion', 'edit', 'message']);
});

it('names the rights that are missing, and stores no sign-in page as a file', async () => {
  const w = new Slack();
  w.scopes = 'channels:history,users:read';
  w.mayFiles = false;
  const { b, k } = await begin(w);
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringMatching(/groups:history.*files:read/) });
  w.fileAnswer = answerFile('<!DOCTYPE html><html>Sign in</html>', 'text/html');
  await b.runToEnd(k.id);
  expect((await b.connection(k.id)).partError?.message).toMatch(/files:read/);
  expect(b.items()).toHaveLength(first.length);
  expect(b.everythingWritten()).not.toContain('Sign in');
  w.mayFiles = true;
  w.fileAnswer = answerFile('the plan', 'text/plain');
  b.pass(2 * 3_600_000);
  await b.runToEnd(k.id);
  expect(plans(b)).toBe(1);
});

const plans = (b: Bench<Slack>) => b.items().filter((i) => i.files.some((f) => f.name === 'plan.txt')).length;
const send = (b: Bench<Slack>, id: string, event: object, at = b.deps.now()) => b.hookAndWork(id, { path: '', query: {}, ...hook({ type: 'event_callback', event }, at) });

it('stores a message of the webhook with its file at once, and one that is deleted before any look', async () => {
  const { b, k, w } = await begin();
  await b.notDue(k.id);
  expect((await send(b, k.id, w.messages[0])).status).toBe(200);
  expect(plans(b)).toBe(1);
  const gone = { type: 'message', channel: 'C1', user: 'U1', ts: '1772452700.000100', text: 'Never mind' };
  await send(b, k.id, { type: 'message', subtype: 'message_deleted', channel: 'C1', ts: '1772452801.1', deleted_ts: gone.ts, previous_message: gone });
  expect(b.items().filter((i) => i.sourceId === `C1/${gone.ts}`).map((i) => i.kind).sort()).toEqual(['deletion', 'message']);
});

it('stores a message of the webhook without a file that is refused, and fetches it at a later look', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  w.fileAnswer = answerJson({}, 403);
  w.mayFiles = false;
  const files = [{ ...w.messages[0].files[0], id: 'F9' }];
  const id = w.add({ files });
  await b.notDue(k.id);
  expect((await send(b, k.id, w.messages.at(-1)!)).run.state).toBe('done');
  expect(b.items().filter((i) => i.sourceId === id)).toHaveLength(1);
  expect(plans(b)).toBe(1);
  w.mayFiles = true;
  w.fileAnswer = answerFile('the plan', 'text/plain');
  for (let i = 0; i < 3; i++) {
    b.pass(DAY);
    await b.runToEnd(k.id);
  }
  expect(plans(b)).toBe(2);
  expect(b.items().filter((i) => i.sourceId === id)).toHaveLength(2);
});

it('goes on when hundreds of files of another workspace are refused, names each as missing, and asks for no right that is there', async () => {
  const w = new Slack();
  w.real = true;
  w.fileAnswer = answerFile('<!DOCTYPE html><html>Sign in</html>', 'text/html');
  for (let i = 0; i < 450; i++) w.add({ ts: `${1_765_000_000 + i * 3600}.000100`, files: [{ ...w.messages[0].files[0], id: `R${i}` }] });
  const { b, k } = await begin(w);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(first.length + 450);
  expect(b.items().filter((i) => i.missing?.[0]?.reason.includes('another workspace'))).toHaveLength(451);
  expect((await b.connection(k.id)).partError).toBeUndefined();
}, 60_000);

it('asks for a file of a shared channel, of which the webhook gives only the number', async () => {
  const { b, k, w } = await begin();
  await b.notDue(k.id);
  await send(b, k.id, { ...w.messages[0], files: [{ id: 'F1', mode: 'file_access', file_access: 'check_file_info' }] });
  expect(plans(b)).toBe(1);
});

const shared = [{ id: 'F1', mode: 'file_access', file_access: 'check_file_info' }];

it.each(['internal_error', 'service_unavailable', 'missing_scope'])('fetches a file of a shared channel later when Slack can\'t say now where it is: %s', async (error) => {
  const { b, k, w } = await begin();
  const id = w.add({ ts: '1772359300.000900', files: shared });
  w.infoAnswer = answerJson({ ok: false, error });
  if (error === 'missing_scope') w.mayFiles = false;
  await b.runToEnd(k.id);
  const of = () => b.items().filter((i) => i.sourceId === id);
  expect(of()[0].missing?.[0].reason).toContain('tried again');
  expect(of()[0].extra?.filesElsewhere).toBeUndefined();
  if (error === 'missing_scope') expect((await b.connection(k.id)).partError?.message).toMatch(/files:read/);
  w.infoAnswer = undefined;
  w.mayFiles = true;
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(of().some((i) => i.files.some((f) => f.name === 'plan.txt'))).toBe(true);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it.each(['file_not_found', 'file_deleted', 'not_visible', 'access_denied'])('names a file of a shared channel that this app never gets: %s', async (error) => {
  const { b, k, w } = await begin();
  const id = w.add({ ts: '1772359300.000900', files: shared });
  w.infoAnswer = answerJson({ ok: false, error });
  await b.runToEnd(k.id);
  expect(b.items().find((i) => i.sourceId === id)).toMatchObject({ extra: { filesElsewhere: 'file' } });
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('stores no message without its shared file when the key is refused or Slack asks for a pause at that moment', async () => {
  for (const error of ['ratelimited', 'token_revoked']) {
    const { b, k, w } = await begin();
    const id = w.add({ ts: '1772359300.000900', files: shared });
    w.infoAnswer = answerJson({ ok: false, error });
    expect((await b.run(k.id)).state).toBe(error === 'ratelimited' ? 'pause' : 'failed');
    expect(b.items().map((i) => i.sourceId)).not.toContain(id);
    w.infoAnswer = undefined;
    b.pass(3 * 3_600_000);
    await b.runToEnd(k.id);
    expect(b.items().find((i) => i.sourceId === id)!.files.map((f) => f.name)).toContain('plan.txt');
  }
});

it.each(['file_not_found', 'file_deleted', 'not_visible', 'access_denied'])('says at once and for good that a shared file lies elsewhere, when Slack says so only at the second question: %s', async (error) => {
  const { b, k, w } = await begin();
  const id = w.add({ ts: '1772359300.000900', files: shared });
  let asked = 0;
  b.disturb = (r) => (r.path === '/api/files.info' ? answerJson({ ok: false, error: ++asked === 1 ? 'internal_error' : error }) : undefined);
  await b.runToEnd(k.id);
  const of = () => b.items().filter((i) => i.sourceId === id);
  expect(asked).toBe(2);
  expect(of()[0].missing).toEqual([{ name: 'file 1', reason: expect.stringContaining('may belong to another workspace') }]);
  expect(of()[0].missing![0].reason).not.toContain('tried again');
  b.pass(3 * DAY);
  await b.runToEnd(k.id);
  expect(asked).toBe(2);
  expect(of()).toHaveLength(1);
});

it('stores a message of the webhook without a file that breaks off each time, and fetches it at a later look', async () => {
  const { b, k, w } = await begin();
  await b.notDue(k.id);
  const line = breaking(b, (path) => path.endsWith('/plan.txt'));
  expect((await send(b, k.id, w.messages[0])).run.state).toBe('done');
  expect(b.waiting()).toBe(0);
  const of = () => b.items().filter((i) => i.sourceId === first[0]);
  expect(of()).toHaveLength(1);
  expect(of()[0].missing?.[0]).toMatchObject({ name: 'plan.txt', reason: expect.stringContaining('tried again') });
  expect(line.times).toBeGreaterThan(1);
  line.when = () => false;
  for (let i = 0; i < 3; i++) {
    b.pass(DAY);
    await b.runToEnd(k.id);
  }
  expect(plans(b)).toBe(1);
});

it('asks nothing about the shared files of a message that is known', async () => {
  const { b, k, w } = await begin();
  w.add({ ts: '1772359300.000900', files: shared });
  await b.runToEnd(k.id);
  b.requests.length = 0;
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(b.requests.some((r) => r.includes('conversations.history'))).toBe(true);
  expect(b.requests.some((r) => r.includes('files.info'))).toBe(false);
});

it('keeps the words of a first message that was deleted before it was ever seen, and stores nothing for a place without words', async () => {
  const { b, k } = await begin();
  await b.notDue(k.id);
  const said = { type: 'message', user: 'U1', ts: '1772452700.000100', thread_ts: '1772452700.000100', text: 'Never mind' };
  const place = { ...said, subtype: 'tombstone', text: 'This message was deleted.', user: 'USLACKBOT' };
  await send(b, k.id, { type: 'message', subtype: 'message_changed', channel: 'C1', ts: '1772452800.1', message: place, previous_message: said });
  const of = () => b.items().filter((i) => i.sourceId === `C1/${said.ts}`).sort((x, y) => (x.kind < y.kind ? 1 : -1));
  expect(of().map((i) => [i.kind, i.text])).toEqual([['message', 'Never mind'], ['deletion', undefined]]);
  const none = await begin();
  await send(none.b, none.k.id, { type: 'message', subtype: 'message_changed', channel: 'C1', ts: '1772452800.1', message: place });
  none.w.add(place);
  none.b.pass(3_600_000);
  await none.b.runToEnd(none.k.id);
  expect(none.b.items().some((i) => i.sourceId === `C1/${said.ts}`)).toBe(false);
  expect(none.b.items()).toHaveLength(first.length);
  // Slack may send a place as what was said before.
  const twice = await begin();
  await twice.b.notDue(twice.k.id);
  await send(twice.b, twice.k.id, { type: 'message', subtype: 'message_changed', channel: 'C1', ts: '1772452800.1', message: place, previous_message: place });
  expect(twice.b.items()).toEqual([]);
});

it('notes a deletion when the first message of a thread leaves only its place behind, by a look and by the webhook', async () => {
  const gone = { subtype: 'tombstone', text: 'This message was deleted.', user: 'USLACKBOT', files: undefined };
  const kinds = (b: Bench<Slack>) => b.items().filter((i) => i.sourceId === first[0]).map((i) => i.kind).sort();
  const look = await begin();
  await look.b.runToEnd(look.k.id);
  Object.assign(look.w.messages[0], gone);
  look.b.pass(3_600_000);
  await look.b.runToEnd(look.k.id);
  look.b.pass(3_600_000);
  await look.b.runToEnd(look.k.id);
  expect(kinds(look.b)).toEqual(['deletion', 'message']);
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  await send(b, k.id, { type: 'message', subtype: 'message_changed', channel: 'C1', ts: '1772452800.1', message: { ...w.messages[0], ...gone } });
  expect(kinds(b)).toEqual(['deletion', 'message']);
  expect(b.items().find((i) => i.kind === 'deletion')!.sentAt).toBe('2026-03-02T12:00:00.100Z');
});

it('refuses an old request that is sent once more, and copies nothing again when the workspace gets another address', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  const old = b.deps.now();
  b.pass(3_600_000);
  expect((await send(b, k.id, w.messages[4], old)).status).toBe(401);
  w.url = 'https://house-example.slack.com/';
  expect((await b.runToEnd(k.id)).stored).toBe(0);
});

it('writes the marks of Slack in plain words', () => {
  const names = new Map([['U1', { name: 'Pat' }]]);
  expect(slackText('<!here> <@U1> <#C1|garden> <mailto:a@example.com|a@example.com> 1 &lt; 2', names)).toBe('@here @Pat #garden a@example.com 1 < 2');
});
