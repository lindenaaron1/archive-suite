import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { googleAsks, googleError, KEY } from '../_shared/google.test-help.js';
import connector, { SCOPES } from './index.js';

type Message = Record<string, any> & { name: string; createTime: string };

/** A made-up Chat: Pat and Kim are in both chats, two entries a page. */
class Chat implements World {
  now = new Date(0);
  messages = fixtureJson<Message[]>(import.meta.dirname, 'messages.json');
  events: Array<{ at: string; kind: string; names: string[] }> = [];
  members: Record<string, string[]> = { 'spaces/AAA': ['pat@example.com', 'kim@example.com'], 'spaces/DDD': ['kim@example.com'] };
  noList = new Set<string>();
  /** Pages as large as they are asked for. */
  real = false;
  noOrder = false;
  /** The answer instead of the file. */
  media: FakeAnswer | undefined;
  private n = 0;

  event(kind: 'created' | 'updated' | 'deleted', ...names: string[]): string {
    this.events.push({ at: this.now.toISOString(), kind, names });
    return names[0].replace('spaces/', '');
  }
  add(): string {
    const name = `spaces/AAA/messages/new${++this.n}.new`;
    this.messages.push({ name, sender: { name: 'users/101', type: 'HUMAN' }, createTime: this.now.toISOString(), text: `new ${this.n}`, space: { name: 'spaces/AAA' } });
    return this.event('created', name);
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    const who = googleAsks(r, SCOPES);
    if (typeof who !== 'string') return who;
    if (r.url.host !== 'chat.googleapis.com') return undefined;
    const page = (key: string, all: readonly object[]) => {
      const from = Number(r.query.pageToken ?? 0);
      const to = from + (this.real ? Math.min(Number(r.query.pageSize), 1000) : 2);
      return answerJson({ [key]: all.slice(from, to), ...(to < all.length ? { nextPageToken: String(to) } : {}) });
    };
    if (r.path === '/v1/spaces') return this.noList.has(who) ? googleError(403, 'PERMISSION_DENIED') : page('spaces', Object.keys(this.members).filter((s) => this.members[s].includes(who)).map((name) => (name === 'spaces/AAA' ? { name, spaceType: 'SPACE', displayName: 'Garden' } : { name, spaceType: 'DIRECT_MESSAGE' })));
    if (r.path === '/v1/media/made-up/resource-1' && r.query.alt === 'media') return this.media ?? answerFile('the plan', 'text/plain');
    const one = /^\/v1\/(spaces\/\w+)\/messages\/[^/]+$/.exec(r.path);
    if (one) {
      const message = this.messages.find((x) => `/v1/${x.name}` === r.path);
      return !this.members[one[1]].includes(who) ? googleError(403, 'PERMISSION_DENIED') : message ? answerJson(message) : googleError(404, 'NOT_FOUND');
    }
    const m = /^\/v1\/(spaces\/\w+)\/(messages|spaceEvents|members)$/.exec(r.path);
    if (!m) return undefined;
    if (!this.members[m[1]].includes(who)) return googleError(403, 'PERMISSION_DENIED');
    if (m[2] === 'members') return answerJson({ memberships: ['101', '102'].map((i) => ({ name: `${m[1]}/members/${i}`, member: { name: `users/${i}`, type: 'HUMAN' } })) });
    if (m[2] === 'messages') {
      if (this.noOrder && r.query.orderBy) return googleError(400, 'INVALID_ARGUMENT');
      const since = /createTime > "([^"]+)"/.exec(r.query.filter ?? '')?.[1] ?? '';
      const all = this.messages.filter((x) => x.name.startsWith(`${m[1]}/`) && x.createTime > since && (r.query.showDeleted === 'true' || !x.deleteTime));
      return page('messages', all.sort((a, b) => (a.createTime < b.createTime ? 1 : -1)));
    }
    const f = /^startTime="([^"]+)" AND endTime="([^"]+)" AND \(eventTypes:"/.exec(r.query.filter)!;
    if (Date.parse(f[1]) < this.now.getTime() - 28 * 86_400_000) return googleError(400, 'INVALID_ARGUMENT');
    const list = this.events.filter((e) => e.names[0].startsWith(`${m[1]}/`) && e.at > f[1] && e.at <= f[2]);
    return page('spaceEvents', list.map((e, i) => {
      const messages = e.names.map((n) => {
        const x = this.messages.find((y) => y.name === n)!;
        // Google: "Only the name, createTime, and deletionMetadata fields are populated", in the event of a deletion.
        return { message: x.deleteTime ? { name: x.name, createTime: x.createTime, deletionMetadata: x.deletionMetadata } : x };
      });
      const what = e.kind[0].toUpperCase() + e.kind.slice(1);
      return { name: `${m[1]}/spaceEvents/${i}`, eventTime: e.at, eventType: `google.workspace.chat.message.v1.${messages.length > 1 ? `batch${what}` : e.kind}`, ...(messages.length > 1 ? { [`messageBatch${what}EventData`]: { messages } } : { [`message${what}EventData`]: messages[0] }) };
    }));
  }
}

const first = ['AAA/messages/m1.m1', 'AAA/messages/m2.m1', 'AAA/messages/m3.m3', 'DDD/messages/d1.d1'];
const spec: ConnectorSpec<Chat> = {
  connector,
  fields: { key: KEY, people: 'pat@example.com\nKim@example.com' },
  world: () => new Chat(),
  items: first,
  real: () => {
    const world = new Chat();
    world.real = true;
    for (let i = 0; i < 1300; i++) world.messages.push({ ...world.messages[0], name: `spaces/AAA/messages/real${i}.real`, createTime: new Date(Date.parse('2025-06-01T08:00:00Z') + i * 3_600_000).toISOString() });
    return { world, items: 1304 };
  },
  addNew: (w) => w.add(),
  edit: (w) => {
    Object.assign(w.messages[1], { text: 'Thank you both!', lastUpdateTime: w.now.toISOString() });
    return w.event('updated', w.messages[1].name);
  },
  remove: (w) => {
    const { text: _t, ...m } = w.messages[1];
    w.messages[1] = { ...m, name: m.name, createTime: m.createTime, deleteTime: w.now.toISOString(), deletionMetadata: { deletionType: 'CREATOR' } };
    return w.event('deleted', m.name);
  },
  attachment: { item: first[0], name: 'plan.txt', data: 'the plan' },
  look: (items) => {
    expect(items.get(first[0])).toMatchObject({ account: 'AAA', sender: { name: 'Pat Example', address: 'pat@example.com' }, conversation: { id: 'AAA', name: 'Garden' }, extra: { filesInDrive: 'Budget', thread: 't1' } });
    expect(items.get(first[2])).toMatchObject({ text: 'Meeting at 10', sender: { name: 'Calendar' } });
    expect(items.get(first[3])).toMatchObject({ recipients: [{ address: 'pat@example.com' }], conversation: { name: 'Pat Example, Kim Example' } });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async (w = new Chat()) => {
  const b = new Bench(spec, w);
  return { b, w, k: await b.connect() };
};

it('reads events that hold many messages', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  w.add();
  w.add();
  w.events = [{ ...w.events[1], names: w.messages.slice(-2).map((m) => m.name) }];
  expect((await b.runToEnd(k.id)).stored).toBe(2);
});

it('compares the whole list after a pause of more than 27 days', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  const id = w.add();
  b.pass(40 * 86_400_000);
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...first, id].sort());
});

it('asks for the next person when one has left a space', async () => {
  const { b, k, w } = await begin();
  b.disturb = (r) => (r.path.includes('/spaces/AAA/') && r.headers.authorization === 'Bearer token of pat@example.com' ? googleError(403, 'PERMISSION_DENIED') : undefined);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(4);
  void w;
});

it('copies the others and names the person that can\'t be read', async () => {
  const w = new Chat();
  w.noList.add('pat@example.com');
  const { b, k } = await begin(w);
  let r = await b.run(k.id);
  for (let i = 0; r.state === 'more' && i < 20; i++) r = await b.run(k.id);
  expect(r).toMatchObject({ state: 'done', parts: 1 });
  expect(b.items()).toHaveLength(4);
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'pat@example.com', kind: 'permission' });
});

it('goes on when hundreds of files are refused, and names each as missing', async () => {
  const w = new Chat();
  w.real = true;
  w.media = googleError(403, 'PERMISSION_DENIED');
  for (let i = 0; i < 450; i++) w.messages.push({ ...w.messages[0], name: `spaces/AAA/messages/real${i}.real`, createTime: new Date(Date.parse('2025-06-01T08:00:00Z') + i * 3_600_000).toISOString() });
  const { b, k } = await begin(w);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(454);
  expect(b.items().filter((i) => i.missing?.[0]?.reason.includes('any of the people'))).toHaveLength(451);
  expect((await b.connection(k.id)).partError).toBeUndefined();
}, 60_000);

it('asks the same person for the space as before when a file is refused to everybody', async () => {
  const w = new Chat();
  w.media = googleError(403, 'PERMISSION_DENIED');
  const { b, k } = await begin(w);
  const askers: string[] = [];
  let refused = false;
  b.disturb = (r) => {
    if (r.path.startsWith('/v1/media/')) refused = true;
    else if (refused && r.path.startsWith('/v1/spaces/AAA/')) askers.push(r.headers.authorization);
    return undefined;
  };
  await b.runToEnd(k.id);
  expect(askers.length).toBeGreaterThan(0);
  expect(new Set(askers)).toEqual(new Set(['Bearer token of pat@example.com']));
});

it('keeps a message whose file can\'t be had now, and fetches the file later', async () => {
  const w = new Chat();
  w.media = googleError(400, 'FAILED_PRECONDITION');
  const { b, k } = await begin(w);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(4);
  w.media = undefined;
  b.pass(2 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === first[0]).some((i) => i.files.some((f) => f.name === 'plan.txt'))).toBe(true);
});

it('copies the messages in Google\'s own order when it doesn\'t take the order asked for', async () => {
  const w = new Chat();
  w.noOrder = true;
  const { b, k } = await begin(w);
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...first].sort());
});

it('keeps a deletion as one, with the time of its event and nothing else that is new', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  const m = w.messages[1];
  // Written, changed and deleted between two looks: older events know the deleted message only as Google gives it now.
  w.event('updated', m.name);
  const extra = w.add();
  const others = w.messages.at(-1)!;
  Object.assign(others, { deleteTime: w.now.toISOString(), deletionMetadata: { deletionType: 'CREATOR' } });
  (spec.remove as (w: Chat) => string)(w);
  w.event('deleted', m.name, others.name);
  const at = w.now.toISOString();
  b.pass(600_000);
  await b.runToEnd(k.id);
  const versions = b.items().filter((i) => i.sourceId === m.name.replace('spaces/', ''));
  expect(versions.map((i) => i.kind)).toEqual(['message', 'deletion']);
  expect(versions[1].sentAt).toBe(at);
  expect(b.items().filter((i) => i.sourceId === extra)).toHaveLength(0);
});
