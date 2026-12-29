import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { webexAsks, webexKeep, webexList, webexValues } from '../_shared/webex.test-help.js';
import connector from './index.js';

type Event = { id: string; resource: string; type: string; actorId: string; created: string; data: Record<string, any> };

/** A made-up Webex with its events. */
class Webex implements World {
  now = new Date(0);
  events = fixtureJson<Event[]>(import.meta.dirname, 'events.json');
  /** Without the Pro Pack, older events are refused. */
  proPack = true;
  /** The right for events is missing altogether. */
  noRight = false;
  real = false;
  file: (r: FakeRequest) => FakeAnswer | undefined = () => undefined;
  private n = 0;

  private put(type: string, data: Record<string, any>, resource = 'messages'): void {
    this.events.unshift({ id: `new-${++this.n}`, resource, type, actorId: data.personId, created: this.now.toISOString(), data });
  }
  add(set: Record<string, any> = {}): string {
    const id = `m-new-${this.n + 1}`;
    this.put('created', { id, roomId: 'r-1', roomType: 'group', text: `New ${id}`, personId: 'p-1', personEmail: 'pat@example.com', created: this.now.toISOString(), ...set });
    return id;
  }
  private last(id: string): Event {
    return this.events.find((e) => e.data.id === id && e.type !== 'deleted')!;
  }
  change(id: string, text: string): string {
    this.put('updated', { ...this.last(id).data, text, html: undefined, updated: this.now.toISOString() });
    return id;
  }
  remove(id: string): string {
    const { text: _t, html: _h, files: _f, created: _c, updated: _u, ...rest } = this.last(id).data;
    this.put('deleted', rest);
    return id;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    const asks = webexAsks(r);
    if (asks) return asks;
    if (r.url.host !== 'webexapis.com') return undefined;
    if (r.path === '/v1/events') {
      expect(r.query.to === undefined || r.query.to <= this.now.toISOString()).toBe(true);
      if (this.noRight) return answerJson({ message: 'Missing scope', trackingId: 'T-9' }, 403);
      if (!this.proPack && Date.parse(r.query.from) < this.now.getTime() - 90 * 86_400_000) return answerJson({ message: 'Events older than 90 days need the Pro Pack.', trackingId: 'T-3' }, 403);
      const list = this.events.filter((e) => e.resource === r.query.resource && (!r.query.type || e.type === r.query.type) && (!r.query.actorId || e.actorId === r.query.actorId) && e.created >= r.query.from && e.created <= (r.query.to ?? this.now.toISOString()));
      return webexList(r, list.sort((a, b) => (a.created < b.created ? 1 : -1)).map((e) => ({ orgId: 'org-1', ...e })), this.real);
    }
    if (r.path === '/v1/contents/c-1') {
      const other = this.file(r);
      if (other) return other;
      const file = answerFile(r.method === 'HEAD' ? '' : '%PDF made up', 'application/pdf');
      return { ...file, headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="plan.pdf"' } } as FakeAnswer;
    }
    const message = /^\/v1\/messages\/(.+)$/.exec(r.path);
    if (message) {
      const e = this.events.find((x) => x.resource === 'messages' && x.data.id === message[1] && x.type !== 'deleted');
      return e ? answerJson(e.data) : answerJson({ message: 'Not found', trackingId: 'T-4' }, 404);
    }
    if (r.path === '/v1/memberships') return webexList(r, r.query.roomId === 'r-2' ? [{ personEmail: 'pat@example.com', personDisplayName: 'Pat Example' }, { personEmail: 'kim@example.com', personDisplayName: 'Kim Example' }] : []);
    if (r.path === '/v1/rooms/r-1') return answerJson({ id: 'r-1', title: 'Garden plans', type: 'group' });
    if (r.path === '/v1/rooms/r-2') return answerJson({ id: 'r-2', title: 'Kim Example', type: 'direct' });
    return undefined;
  }
}

const spec: ConnectorSpec<Webex> = {
  connector,
  fields: webexValues,
  keep: webexKeep,
  world: () => new Webex(),
  items: ['m-1', 'm-2', 'm-3', 'mm-1', 't-1'],
  real: () => {
    const world = new Webex();
    world.real = true;
    for (let i = 0; i < 600; i++) {
      world.now = new Date(Date.parse('2026-01-15T08:00:00Z') + i * 3_600_000);
      world.add(i % 2 ? { files: ['https://webexapis.com/v1/contents/c-1'] } : {});
    }
    return { world, items: 605 };
  },
  addNew: (w) => w.add(),
  edit: (w) => w.change('m-1', 'The plan is on the wall'),
  remove: (w) => w.remove('m-1'),
  attachment: { item: 'm-1', name: 'plan.pdf', data: '%PDF made up' },
  look: (items) => {
    expect(items.get('m-1')).toMatchObject({ account: 'Whole organization', kind: 'message', title: 'Message in Garden plans', text: 'The plan is on the table', sender: { address: 'pat@example.com' }, conversation: { id: 'r-1', name: 'Garden plans' }, sentAt: '2026-03-02T09:00:00.000Z' });
    expect(items.get('mm-1')).toMatchObject({ title: 'Message in a meeting', recipients: [{ address: 'kim@example.com' }, { name: 'Lee Guest', address: 'lee@example.org' }] });
    expect(items.get('t-1')).toMatchObject({ title: 'Text message', text: 'Your order is ready' });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async (change?: (w: Webex) => void) => {
  const w = new Webex();
  const b = new Bench(spec, w);
  change?.(w);
  const k = await b.connect();
  return { b, k, w };
};

it('keeps the versions of a message in their order, also when the change is read long before the message', async () => {
  const { b, k } = await begin((w) => {
    w.change('m-2', 'Lunch at one?');
    w.remove('m-3');
  });
  await b.runToEnd(k.id);
  const of = (id: string) => b.items().filter((i) => i.sourceId === id).sort((x, y) => (x.versionAt! < y.versionAt! ? -1 : 1));
  expect(of('m-2').map((i) => i.text)).toEqual(['Lunch at noon?', 'Lunch at one?']);
  expect(of('m-2')[1]).toMatchObject({ sender: { name: 'Kim Example', address: 'kim@example.com' }, recipients: [{ name: 'Pat Example', address: 'pat@example.com' }] });
  expect(of('m-3').map((i) => i.kind)).toEqual(['message', 'deletion']);
  expect(of('m-3')[0].text).toBe('Sent to the wrong room');
});

it('keeps a message from outside and its deletion under one account, whatever organization Webex names', async () => {
  const { b, k, w } = await begin();
  const id = w.add();
  Object.assign(w.events.find((e) => e.data.id === id)!, { orgId: 'org-2' });
  await b.runToEnd(k.id);
  b.pass(60_000);
  w.remove(id);
  b.pass(1000);
  await b.runToEnd(k.id);
  const both = b.items().filter((i) => i.sourceId === id);
  expect(both.map((i) => i.kind).sort()).toEqual(['deletion', 'message']);
  expect(new Set(both.map((i) => i.account)).size).toBe(1);
});

it('keeps a message that was changed and deleted between two looks, with both wordings', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(600_000);
  const id = w.add({ text: 'First' });
  b.pass(60_000);
  w.change(id, 'Second');
  b.pass(60_000);
  w.remove(id);
  b.pass(1000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === id).sort((x, y) => (x.versionAt! < y.versionAt! ? -1 : 1)).map((i) => i.text ?? i.kind)).toEqual(['First', 'Second', 'deletion']);
});

it('comes to its end when Webex keeps no older events', async () => {
  const { b, k } = await begin((w) => (w.proPack = false));
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toEqual(expect.arrayContaining(['m-1', 'm-2', 'mm-1']));
});

const plan = (b: Bench<Webex>) => b.items().filter((i) => i.sourceId === 'm-1' && i.files.some((f) => f.name === 'plan.pdf'));

it('keeps a message whose file is still being checked, and fetches the file later', async () => {
  const { b, k, w } = await begin((x) => (x.file = () => ({ ...answerJson({ message: 'Locked' }, 423), headers: { 'retry-after': '5' } }) as FakeAnswer));
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
  expect(plan(b)).toHaveLength(0);
  w.file = () => undefined;
  b.pass(2 * 3_600_000);
  await b.runToEnd(k.id);
  expect(plan(b)).toHaveLength(1);
});

it('asks for a file that Webex can\'t check in the way Webex wants, and goes on without one that isn\'t given out', async () => {
  const { b, k } = await begin((x) => (x.file = (r) => (r.query.allow === 'unscannable' ? undefined : answerJson({ message: 'Precondition' }, 428))));
  await b.runToEnd(k.id);
  expect(plan(b)).toHaveLength(1);
  const other = await begin((x) => (x.file = () => answerJson({ message: 'Precondition' }, 428)));
  await other.b.runToEnd(other.k.id);
  expect(other.b.items()).toHaveLength(spec.items.length);
  expect(plan(other.b)).toHaveLength(0);
});

it('says that a right is missing instead of taking it for the end of the 90 days', async () => {
  const { b, k } = await begin((w) => (w.noRight = true));
  let r = await b.run(k.id);
  for (let i = 0; r.state === 'more' && i < 20; i++) r = await b.run(k.id);
  expect(r.state).toBe('failed');
  expect((await b.connection(k.id)).lastError?.message).toMatch(/compliance officer/);
});
