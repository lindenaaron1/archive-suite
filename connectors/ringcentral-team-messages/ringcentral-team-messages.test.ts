import { expect, it } from 'vitest';
import { quickZip } from '../../core/parts.test-help.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { breaking } from '../../core/careful/breaking.test-help.js';
import { ringCentralAsks, ringCentralValues } from '../_shared/ringcentral.test-help.js';
import connector, { most } from './index.js';

type Rec = Record<string, any> & { id: string; creationTime: string };
const EXPORT = '/team-messaging/v1/data-export';

/** A made-up RingCentral that makes exports. */
class RingCentral implements World {
  now = new Date(0);
  data = fixtureJson<Record<'chats' | 'members' | 'guests' | 'posts' | 'notes' | 'tasks' | 'events' | 'files', Rec[]>>(import.meta.dirname, 'export.json');
  exports: Array<{ id: string; from: string; to: string; looks: number; seen?: boolean }> = [];
  /** RingCentral makes the export, and the answer gets lost on the way. */
  lostAnswer = false;
  /** Records in one file of an export. */
  perFile = 2;
  /** How often an export says "in progress" first. */
  slow = 1;
  /** Its word for an export that isn't ready. */
  word = 'InProgress';
  spoiled = 0;
  refused = false;
  /** Exports over this moment fail. */
  badDay = '';
  private n = 0;

  add(m: Partial<Rec> = {}): string {
    const at = new Date(this.now.getTime() - 1000).toISOString();
    this.data.posts.unshift({ ...structuredClone(this.data.posts[1]), id: `90${++this.n}`, text: `New ${this.n}`, creationTime: at, lastModifiedTime: at, ...m } as Rec);
    return `posts ${this.data.posts[0].id}`;
  }

  async answer(r: FakeRequest): Promise<FakeAnswer | undefined> {
    if (r.at === 'files.example.com/702') {
      expect(r.headers.authorization).toBeUndefined();
      return answerFile('a list', 'text/plain');
    }
    const asks = ringCentralAsks(r);
    if (asks) return asks;
    if (r.at === 'media.ringcentral.com/team-messaging/v1/files/701') return this.refused ? answerJson({ message: 'No' }, 403) : answerFile('%PDF made up', 'application/pdf');
    if (r.path === EXPORT && r.method === 'POST') {
      expect(Date.parse(r.json.timeTo) - Date.parse(r.json.timeFrom)).toBeLessThan(183 * 86_400_000);
      this.exports.push({ id: `task-${this.exports.length + 1}`, from: r.json.timeFrom, to: r.json.timeTo, looks: 0 });
      if (this.lostAnswer) {
        this.lostAnswer = false;
        return answerJson({ message: 'Service unavailable' }, 503);
      }
      return answerJson({ id: this.exports.at(-1)!.id, status: 'Accepted' }, 202);
    }
    if (r.path === EXPORT) return answerJson({ tasks: this.exports.map((x) => ({ id: x.id, status: x.seen ? 'Completed' : this.word, specific: { timeFrom: x.from, timeTo: x.to } })), paging: {}, navigation: {} });
    const m = /^\/team-messaging\/v1\/data-export\/(task-\d+)(?:\/datasets\/(\d))?$/.exec(r.path);
    const task = this.exports.find((x) => x.id === m?.[1]);
    if (!m || !task) return undefined;
    if (!m[2]) {
      if (this.spoiled-- > 0 || (this.badDay && task.from <= this.badDay && this.badDay < task.to)) return answerJson({ id: task.id, status: 'Failed' });
      if (task.looks++ < this.slow) return answerJson({ id: task.id, status: this.word });
      task.seen = true;
      return answerJson({ id: task.id, status: 'Completed', datasets: [1, 2].map((n) => ({ id: String(n), size: 100, uri: `https://media.ringcentral.com${EXPORT}/${task.id}/datasets/${n}` })) });
    }
    const held = (list: Rec[]) => list.filter((x) => new Date(x.creationTime).toISOString() >= task.from && new Date(x.creationTime).toISOString() < task.to);
    const files: Record<string, string> = { 'request_info.json': JSON.stringify({ timeFrom: task.from, timeTo: task.to }) };
    const put = (folder: string, list: Rec[]) => {
      for (let n = 0; n * this.perFile < list.length; n++) files[`${folder}/${folder}_${n + 1}.json`] = JSON.stringify({ records: list.slice(n * this.perFile, (n + 1) * this.perFile) });
    };
    // The first file holds the posts, the second one who and where.
    if (m[2] === '1') for (const k of ['posts', 'notes', 'tasks', 'events'] as const) put(k, held(this.data[k]));
    else {
      for (const k of ['chats', 'members', 'guests'] as const) put(k, this.data[k]);
      put('files', held(this.data.files));
    }
    return answerFile(quickZip(files), 'application/zip');
  }
}

const spec: ConnectorSpec<RingCentral> = {
  connector,
  fields: ringCentralValues,
  world: () => new RingCentral(),
  items: ['posts 501', 'posts 502', 'posts 503', 'posts 504', 'notes 601', 'tasks 611', 'files 702'],
  real: () => {
    const world = new RingCentral();
    world.perFile = 500;
    for (let i = 0; i < 1200; i++) world.add({ creationTime: new Date(Date.parse('2025-11-01T08:00:00Z') + i * 5_400_000).toISOString() });
    return { world, items: 1207 };
  },
  addNew: (w) => w.add(),
  edit: (w) => {
    Object.assign(w.data.posts[1], { text: 'Lunch at one?', lastModifiedTime: w.now.toISOString() });
    return 'posts 502';
  },
  remove: (w) => {
    Object.assign(w.data.posts[1], { deleted: true, text: '' });
    return 'posts 502';
  },
  attachment: { item: 'posts 501', name: 'plan.pdf', data: '%PDF made up' },
  look: (items) => {
    expect(items.get('posts 501')).toMatchObject({ kind: 'message', text: 'Here is the plan', sender: { name: 'Pat Example', address: 'pat@example.com' }, conversation: { id: '1201', name: 'Garden plans' }, title: 'Team message in Garden plans', direction: 'internal' });
    expect(items.get('posts 502')).toMatchObject({ recipients: [{ name: 'Pat Example', address: 'pat@example.com' }], conversation: { name: 'Pat Example' } });
    expect(items.get('posts 503')).toMatchObject({ sender: { name: 'Lee Guest', address: 'lee@example.org' } });
    expect(items.get('posts 504')).toMatchObject({ sender: { address: 'person 399' } });
    expect(items.get('notes 601')).toMatchObject({ kind: 'post', title: 'Note: Plants', text: 'Roses and mint' });
    expect(items.get('tasks 611')).toMatchObject({ title: 'Task: Buy soil', text: 'Four bags\nDue: 2026-03-05T09:00:00Z' });
    expect(items.get('files 702')).toMatchObject({ kind: 'file', title: 'File: list.txt' });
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
const DAY = 86_400_000;

it('goes back over three days each time and over 30 days once a day, and never asks for older ones twice', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  // The last 30 days, then pieces of 180 days back to the time before RingCentral had messages.
  expect(w.exports.at(-1)!.from).toBe('2013-01-01T00:00:00.000Z');
  for (const [i, x] of w.exports.slice(1).entries()) expect(x.to).toBe(w.exports[i].from);
  w.exports.length = 0;
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(w.exports).toHaveLength(1);
  expect(Date.parse(w.exports[0].to) - Date.parse(w.exports[0].from)).toBeLessThan(3 * DAY + 2 * 3_600_000);
  b.pass(DAY);
  await b.runToEnd(k.id);
  expect(w.exports).toHaveLength(2);
  expect(Date.parse(w.exports[1].to) - Date.parse(w.exports[1].from)).toBeGreaterThan(30 * DAY);
});

it('asks again for an export that failed, and says so after three times without holding up new messages', async () => {
  const { b, k, w } = await begin((x) => (x.spoiled = 1));
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
  // The new stretch, and the pieces it is cut into.
  w.spoiled = 9;
  b.pass(3_600_000);
  await b.run(k.id);
  expect(JSON.stringify(await b.connection(k.id))).toContain('three times in a row');
  const added = w.add();
  b.pass(6 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toContain(added);
});

const HOUR = 3_600_000;
const have = (b: Bench<RingCentral>) => b.items().map((i) => i.sourceId);
const looks = async (b: Bench<RingCentral>, id: string, hours: number) => {
  for (let i = 0; i < hours; i++) {
    b.pass(HOUR);
    await b.runToEnd(id);
  }
};

it('copies everything around a bad hour of long ago, names it, and copies it when it can be had', async () => {
  const { b, k, w } = await begin();
  w.badDay = '2025-06-15T10:20:00.000Z';
  const at = (time: string) => w.add({ creationTime: time });
  const before = at('2025-06-10T08:00:00Z');
  const long = at('2019-05-01T08:00:00Z');
  const [close, inside, behind] = [at('2025-06-15T08:00:00Z'), at('2025-06-15T10:19:00Z'), at('2025-06-15T13:00:00Z')];
  let r = await b.run(k.id);
  for (let i = 0; r.state === 'more' && i < 50; i++) r = await b.run(k.id);
  // What was never tried comes first, on the same day. The stretch itself isn't narrow yet, so this is not the end.
  for (let i = 0; !have(b).includes(long) && i < 60; i++) {
    b.pass(2 * 60_000);
    await b.run(k.id);
  }
  expect(have(b)).toContain(long);
  expect((await b.connection(k.id)).complete ?? false).toBe(false);
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'Messages of some hours' });
  await looks(b, k.id, 10);
  expect(have(b)).toEqual(expect.arrayContaining([before, close, behind]));
  expect(have(b)).not.toContain(inside);
  expect((await b.connection(k.id)).complete).toBe(true);
  expect((await b.connection(k.id)).lastError).toBeUndefined();
  const named = /: (\S+ \S+) to (\S+ \S+) \(UTC\)/.exec((await b.connection(k.id)).partError!.message)!;
  const [from, to] = [Date.parse(`${named[1].replace(' ', 'T')}:00Z`), Date.parse(`${named[2].replace(' ', 'T')}:59.999Z`)];
  expect(from).toBeLessThanOrEqual(Date.parse(w.badDay));
  expect(to).toBeGreaterThanOrEqual(Date.parse(w.badDay));
  expect(to - from).toBeLessThanOrEqual(HOUR + 60_000);
  // Now it is tried once a day, and new messages come at the usual pace.
  w.exports.length = 0;
  const fresh = w.add();
  await looks(b, k.id, 6);
  expect(have(b)).toContain(fresh);
  expect(w.exports.filter((x) => x.to < '2026').length).toBeLessThanOrEqual(3);
  w.badDay = '';
  b.pass(DAY);
  await looks(b, k.id, 1);
  expect(have(b)).toContain(inside);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('comes past a bad hour among the newest messages, and doesn\'t stumble over it again', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(5 * HOUR);
  w.badDay = w.now.toISOString();
  const inside = w.add();
  b.pass(5 * HOUR);
  const behind = w.add();
  for (let i = 0; i < 20; i++) {
    await b.run(k.id);
    b.pass(3 * HOUR);
  }
  expect(have(b)).toContain(behind);
  expect(have(b)).not.toContain(inside);
  expect(await b.connection(k.id)).toMatchObject({ partError: { part: 'Messages of some hours' } });
  expect((await b.connection(k.id)).lastError).toBeUndefined();
  const late = w.add();
  await looks(b, k.id, 2);
  expect(have(b)).toContain(late);
  w.badDay = '';
  b.pass(DAY);
  await looks(b, k.id, 1);
  expect(have(b)).toContain(inside);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('copies everything around a bad hour of the last days within some looks, and new messages at the usual pace', async () => {
  const { b, k, w } = await begin();
  w.badDay = '2026-02-20T10:20:00.000Z';
  const at = (time: string) => w.add({ creationTime: time });
  const inside = at('2026-02-20T10:19:00Z');
  const around = [at('2019-05-01T08:00:00Z'), at('2026-02-05T08:00:00Z'), at('2026-02-19T08:00:00Z'), at('2026-02-20T13:00:00Z'), at('2026-02-28T08:00:00Z')];
  /** Looks as the schedule makes them, for so many hours. */
  const hours = async (n: number) => {
    const end = b.deps.now().getTime() + n * HOUR;
    for (let i = 0; i < 200; i++) {
      expect((await b.run(k.id)).state).not.toBe('failed');
      const next = Math.max(1000, Date.parse((await b.connection(k.id)).nextRunAt) - b.deps.now().getTime());
      if (b.deps.now().getTime() + next > end) return void b.pass(end - b.deps.now().getTime());
      b.pass(next);
    }
  };
  await hours(1);
  // At the first look what was never tried, and the first half. At the second one the newest days.
  expect(have(b)).toEqual(expect.arrayContaining([around[0], around[1]]));
  const fresh = w.add();
  await hours(2);
  expect(have(b)).toEqual(expect.arrayContaining([fresh, around[4]]));
  await hours(7);
  expect(have(b)).toEqual(expect.arrayContaining(around));
  expect(have(b)).not.toContain(inside);
  const c = await b.connection(k.id);
  expect(c).toMatchObject({ complete: true, partError: { part: 'Messages of some hours', message: expect.stringContaining('2026-02-20') } });
  expect(c.lastError).toBeUndefined();
  expect(b.mails.filter((m) => m.subject.includes('doesn\'t work'))).toEqual([]);
  w.badDay = '';
  await hours(26);
  expect(have(b)).toContain(inside);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('says that nothing works when RingCentral makes no export at all, and passes nothing over', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  w.spoiled = Infinity;
  const added: string[] = [];
  for (let i = 0; i < 100; i++) {
    b.pass(HOUR);
    added.push(w.add());
    await b.run(k.id);
  }
  expect(await b.connection(k.id)).toMatchObject({ lastError: { kind: 'service', message: expect.stringContaining('three times in a row') } });
  expect(b.mails.map((m) => m.subject)).toEqual([expect.stringContaining('doesn\'t work')]);
  w.spoiled = 0;
  for (let i = 0; i < 40; i++) {
    b.pass(HOUR);
    await b.run(k.id);
  }
  expect(have(b)).toEqual(expect.arrayContaining(added));
  expect((await b.connection(k.id)).lastError).toBeUndefined();
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('goes on with the rest of a stretch that was too large when its first part can\'t be had', async () => {
  const usual = most.text;
  most.text = 12_000;
  try {
    const { b, k, w } = await begin();
    for (let n = 0; n < 100; n++) w.add({ creationTime: new Date(Date.parse('2026-02-02T00:00:00Z') + n * 21_600_000).toISOString() });
    // The whole stretch can be made and is too large. Its first part can't be made.
    b.disturb = (r) => {
      const task = w.exports.find((x) => r.path.endsWith(`/data-export/${x.id}`));
      return task && task.from === w.exports[0].from && task.to !== w.exports[0].to ? answerJson({ id: task.id, status: 'Failed' }) : undefined;
    };
    let r = await b.run(k.id);
    for (let i = 0; r.state === 'more' && i < 50; i++) r = await b.run(k.id);
    expect(w.exports[1]).toMatchObject({ from: w.exports[0].from });
    // Everything behind the first part came at the first look.
    const behind = w.data.posts.filter((p) => p.id.startsWith('90') && p.creationTime > w.exports[1].to).map((p) => `posts ${p.id}`);
    expect(behind.length).toBeGreaterThan(15);
    expect(have(b)).toEqual(expect.arrayContaining(behind));
  } finally {
    most.text = usual;
  }
});

it('reads both halves of a bad stretch that is too large to be read at once', async () => {
  const usual = most.text;
  try {
    const { b, k, w } = await begin();
    const all = Array.from({ length: 200 }, (_x, n) => w.add({ creationTime: new Date(Date.parse('2025-03-01T00:00:00Z') + n * 21_600_000).toISOString() }));
    // The older exports can't be made at first, and stand apart.
    b.disturb = (r) => {
      const task = w.exports.find((x) => r.path.endsWith(`/data-export/${x.id}`));
      return task && task.to < '2026-02-02' ? answerJson({ id: task.id, status: 'Failed' }) : undefined;
    };
    for (let i = 0; i < 40; i++) {
      await b.run(k.id);
      b.pass(HOUR);
    }
    b.disturb = undefined;
    most.text = 30_000;
    b.pass(DAY);
    await looks(b, k.id, 3);
    expect(all.filter((id) => !have(b).includes(id))).toEqual([]);
  } finally {
    most.text = usual;
  }
});

it('asks for only two older exports in a look while none at all can be made, and copies all later', async () => {
  const { b, k, w } = await begin();
  const long = w.add({ creationTime: '2019-05-01T08:00:00Z' });
  b.disturb = (r) => {
    const task = w.exports.find((x) => r.path.endsWith(`/data-export/${x.id}`));
    return task && task.to < '2026-02-02' ? answerJson({ id: task.id, status: 'Failed' }) : undefined;
  };
  await b.run(k.id);
  for (let i = 0; i < 2; i++) {
    b.pass(3 * 60_000);
    await b.run(k.id);
  }
  expect(new Set(w.exports.filter((x) => x.to < '2026-02-02').map((x) => x.from)).size).toBe(2);
  expect((await b.connection(k.id)).complete ?? false).toBe(false);
  for (let i = 0; i < 20; i++) {
    b.pass(HOUR);
    await b.run(k.id);
  }
  const fresh = w.add();
  b.pass(HOUR);
  for (let i = 0; i < 3; i++) {
    await b.run(k.id);
    b.pass(3 * 60_000);
  }
  expect(have(b)).toContain(fresh);
  b.disturb = undefined;
  b.pass(DAY);
  await looks(b, k.id, 2);
  expect(have(b)).toContain(long);
  expect((await b.connection(k.id)).partError).toBeUndefined();
  expect((await b.connection(k.id)).complete).toBe(true);
});

it('goes on in the middle of a large export', async () => {
  const { b, k, w } = await begin();
  const at = new Date(Date.parse('2026-02-25T00:00:00Z')).toISOString();
  for (let n = 0; n < 450; n++) w.add({ creationTime: at });
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length + 450);
});

it('finds messages from before a silence of years', async () => {
  const { b, k, w } = await begin();
  const old = w.add({ creationTime: '2019-05-01T08:00:00Z' });
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toContain(old);
});

it.each(['Accepted', 'InProgress', 'Pending', 'Completed'])('never starts a second export when only the answer got lost: %s', async (word) => {
  const { b, k, w } = await begin((x) => {
    x.lostAnswer = true;
    x.word = word === 'Completed' ? 'InProgress' : word;
  });
  await b.run(k.id);
  if (word === 'Completed') w.exports[0].seen = true;
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  // The first stretch was asked for once, and the next one lies before it.
  expect(w.exports[1].to).toBe(w.exports[0].from);
  const asked = w.exports.map((x) => `${x.from} ${x.to}`);
  expect(new Set(asked).size).toBe(asked.length);
  expect(b.items()).toHaveLength(spec.items.length);
});

it('asks for a stretch in halves when its export is too large to be read', async () => {
  const usual = most.text;
  most.text = 30_000;
  try {
    const { b, k, w } = await begin();
    for (let n = 0; n < 200; n++) w.add({ creationTime: new Date(Date.parse('2026-01-01T00:00:00Z') + n * 21_600_000).toISOString() });
    await b.runToEnd(k.id);
    expect(b.items()).toHaveLength(spec.items.length + 200);
    const added = w.add();
    b.pass(3_600_000);
    await b.runToEnd(k.id);
    expect(b.items().map((i) => i.sourceId)).toContain(added);
  } finally {
    most.text = usual;
  }
});

it('fetches the file of a message as a stream, without a limit of its size', async () => {
  const { b, k } = await begin();
  b.disturb = (r) => (r.path.endsWith('/v1/files/701') ? { ...answerFile('a long film', 'video/mp4'), headers: { 'content-type': 'video/mp4', 'content-length': '900000000' } } : undefined);
  await b.runToEnd(k.id);
  const post = b.items().find((i) => i.sourceId === 'posts 501')!;
  expect(Buffer.from(b.file(post, 'plan.pdf')!).toString()).toBe('a long film');
});

/** The state of the list, and what the archive has of the message with a file. */
const waiting = (b: Bench<RingCentral>): Record<string, unknown> => JSON.parse([...b.table.rows.values()].filter((r) => r.sk === 'CURSOR').map((r) => (r as unknown as { json: string }).json)[0]).care?.again ?? {};
const plans = (b: Bench<RingCentral>) => b.items().filter((i) => i.sourceId === 'posts 501').map((i) => i.files.some((f) => f.name === 'plan.pdf'));

it('doesn\'t forget a file that waits when the run breaks off while it is read', async () => {
  const { b, k, w } = await begin((x) => (x.refused = true));
  await b.runToEnd(k.id);
  w.refused = false;
  // The file breaks off, and the service is gone altogether just then.
  const cut = breaking(b, (path) => path.endsWith('/files/701'));
  let down = false;
  b.disturb = (r) => {
    down ||= r.path.endsWith('/files/701');
    return down && r.path === EXPORT && r.method === 'GET' ? answerJson({}, 503) : undefined;
  };
  b.pass(DAY + HOUR);
  expect((await b.run(k.id)).state).toBe('failed');
  expect(cut.times).toBeGreaterThan(0);
  expect(Object.keys(waiting(b))).toEqual(['posts 501']);
  cut.when = () => false;
  b.disturb = undefined;
  await looks(b, k.id, 26);
  expect(plans(b)).toEqual([false, true]);
  expect(waiting(b)).toEqual({});
});

it('takes a completed message off the list when it was stored before the run broke off', async () => {
  const { b, k, w } = await begin((x) => (x.refused = true));
  await b.runToEnd(k.id);
  w.refused = false;
  // The key runs out at a new message's file, after the plan was stored.
  const file = { ...structuredClone(w.data.files.find((f) => String(f.id) === '701')!), id: '703', name: 'late.pdf', contentUri: 'https://media.ringcentral.com/team-messaging/v1/files/703' };
  b.pass(DAY + HOUR);
  file.creationTime = new Date(w.now.getTime() - 60_000).toISOString();
  w.data.files.push(file);
  w.data.posts.push({ ...structuredClone(w.data.posts.find((p) => String(p.id) === '501')!), id: '599', creationTime: file.creationTime, attachments: [{ id: '703', type: 'File', name: 'late.pdf' }] });
  let closed = true;
  let out = false;
  b.disturb = (r) => {
    const late = r.path.endsWith('/files/703');
    out ||= late && closed;
    return out ? answerJson({}, 401) : late ? answerFile('late', 'application/pdf') : undefined;
  };
  expect((await b.run(k.id)).state).toBe('failed');
  expect(plans(b)).toEqual([false, true]);
  expect(waiting(b)).toEqual({});
  closed = out = false;
  for (let i = 0; i < 16; i++) {
    b.pass(DAY + HOUR);
    await b.runToEnd(k.id);
    expect((await b.connection(k.id)).partError).toBeUndefined();
  }
  expect(b.items().find((i) => i.sourceId === 'posts 599')!.files.map((f) => f.name)).toContain('late.pdf');
});

it('goes on when a file breaks off in the middle each time, and says at the end that it was given up', async () => {
  const { b, k } = await begin();
  breaking(b, (path) => path.endsWith('/files/701'));
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
  for (let i = 0; i < 14; i++) {
    b.pass(DAY + HOUR);
    await b.runToEnd(k.id);
  }
  expect(plans(b)).toEqual([false]);
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'Files that were given up' });
  expect((await b.connection(k.id)).failures ?? 0).toBe(0);
});

it('keeps a message whose file is refused, and fetches the file with a later export', async () => {
  const { b, k, w } = await begin((x) => (x.refused = true));
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
  const post = () => b.items().find((i) => i.sourceId === 'posts 501')!;
  expect(JSON.stringify(post())).toContain('tried again');
  w.refused = false;
  b.pass(DAY);
  await b.runToEnd(k.id);
  expect(JSON.stringify(b.items().filter((i) => i.sourceId === 'posts 501').at(-1))).not.toContain('tried again');
});

/** A message with these files. They stand in the export of the day they were sent. */
const withFiles = (w: RingCentral, ids: readonly string[]): string => {
  const post = w.add({ attachments: ids.map((id) => ({ id, type: 'File', name: `${id}.pdf` })) });
  const like = w.data.files.find((f) => String(f.id) === '701')!;
  for (const id of ids) w.data.files.push({ ...structuredClone(like), id, name: `${id}.pdf`, creationTime: w.data.posts[0].creationTime, lastModifiedTime: w.data.posts[0].creationTime, contentUri: `https://media.ringcentral.com/team-messaging/v1/files/${id}` });
  return post;
};
const fileOf = (path: string) => /\/v1\/files\/(8\d\d)$/.exec(path)?.[1];

it.each([
  [['801', '802'], ['801']],
  [['801', '802'], ['802']],
  [['801', '802', '803'], ['802']],
  [['801', '802', '803'], ['801', '803']],
])('copies all files of a message with %j when %j break off in the middle for some days', async (ids, bad) => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.disturb = (r) => {
    const id = fileOf(r.path);
    return id ? answerFile(`file ${id}`, 'application/pdf') : undefined;
  };
  const line = breaking(b, (path) => bad.includes(fileOf(path) ?? ''));
  b.pass(HOUR);
  const post = withFiles(w, ids);
  const stored = () => new Set(b.items().filter((i) => i.sourceId === post).flatMap((i) => i.files.filter((f) => f.name.endsWith('.pdf')).map((f) => Buffer.from(b.file(i, f.name)!).toString())));
  await looks(b, k.id, 30);
  // The others are there at once, and the message stays on the list.
  expect([...stored()].sort()).toEqual(ids.filter((id) => !bad.includes(id)).map((id) => `file ${id}`));
  expect(Object.keys(waiting(b))).toEqual([post]);
  expect((await b.connection(k.id)).failures ?? 0).toBe(0);
  // One after the other comes right.
  for (const id of bad) {
    line.when = (path) => bad.indexOf(fileOf(path) ?? '') > bad.indexOf(id);
    for (let i = 0; i < 4; i++) {
      b.pass(DAY + HOUR);
      await b.runToEnd(k.id);
    }
    expect(stored()).toContain(`file ${id}`);
  }
  expect([...stored()].sort()).toEqual(ids.map((id) => `file ${id}`));
  expect(waiting(b)).toEqual({});
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('sees what is changed and deleted before and between bad hours that stay bad', async () => {
  const { b, k, w } = await begin();
  const at = (time: string) => w.add({ creationTime: time, lastModifiedTime: time });
  const post = (id: string) => w.data.posts.find((p) => `posts ${p.id}` === id)!;
  const [before, between, behind] = [at('2026-02-12T08:00:00Z'), at('2026-02-20T08:00:00Z'), at('2026-02-27T08:00:00Z')];
  const bad = ['2026-02-16T10:20:00.000Z', '2026-02-24T10:20:00.000Z'];
  b.disturb = (r) => {
    const task = w.exports.find((x) => r.path.endsWith(`/data-export/${x.id}`));
    return task && bad.some((t) => task.from <= t && t < task.to) ? answerJson({ id: task.id, status: 'Failed' }) : undefined;
  };
  await looks(b, k.id, 48);
  expect(have(b)).toEqual(expect.arrayContaining([before, between, behind]));
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'Messages of some hours', message: expect.stringContaining('Everything around is copied') });
  for (const id of [before, between, behind]) Object.assign(post(id), { text: `changed ${id}`, lastModifiedTime: w.now.toISOString() });
  await looks(b, k.id, 30);
  for (const id of [before, between, behind]) expect(b.items().filter((i) => i.sourceId === id).map((i) => i.text)).toContain(`changed ${id}`);
  for (const id of [before, between]) Object.assign(post(id), { deleted: true, text: '' });
  await looks(b, k.id, 30);
  for (const id of [before, between]) expect(b.items().filter((i) => i.sourceId === id).some((i) => i.kind === 'deletion')).toBe(true);
  // The bad hours alone are left, and each is asked for once a day only.
  w.exports.length = 0;
  await looks(b, k.id, 24);
  expect(w.exports.filter((x) => bad.some((t) => x.from <= t && t < x.to)).length).toBeLessThanOrEqual(3 * 2 * 2);
  expect((await b.connection(k.id)).failures ?? 0).toBe(0);
});

it('keeps the bad stretches of a time without any export as one when there are too many', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.disturb = (r) => {
    const task = w.exports.find((x) => r.path.endsWith(`/data-export/${x.id}`));
    return task ? answerJson({ id: task.id, status: 'Failed' }) : undefined;
  };
  const during: string[] = [];
  for (let i = 0; i < 80; i++) {
    if (i % 20 === 5) during.push(w.add());
    for (let n = 0; n < 4; n++) await b.run(k.id);
    b.pass(3 * HOUR);
  }
  const gaps = () => {
    const c = JSON.parse([...b.table.rows.values()].filter((r) => r.sk === 'CURSOR').map((r) => (r as unknown as { json: string }).json)[0]);
    const found: unknown[][] = [];
    JSON.stringify(c, (key, v) => (key === 'gaps' && found.push(v), v));
    return found[0] ?? [];
  };
  expect(gaps().length).toBeGreaterThan(20);
  expect(gaps().length).toBeLessThanOrEqual(62);
  b.disturb = undefined;
  await looks(b, k.id, 48);
  expect(have(b)).toEqual(expect.arrayContaining(during));
  expect(gaps()).toEqual([]);
});

it('asks for another export when the files of one can\'t be read, and copies everything', async () => {
  for (const [how, status] of [['breaks off', 0], ['is refused', 500], ['is refused', 401]] as const) {
    const { b, k, w } = await begin();
    // The files of the first export are never there.
    b.disturb = (r) => (how === 'is refused' && r.path.includes('/data-export/task-1/datasets/') ? answerJson({}, status) : undefined);
    breaking(b, (path) => how === 'breaks off' && path.includes('/data-export/task-1/datasets/2'));
    const states: string[] = [];
    for (let i = 0; i < 6; i++) {
      states.push((await b.run(k.id)).state);
      b.pass(HOUR);
    }
    expect(states.filter((s) => s === 'failed'), how).toHaveLength(1);
    expect(have(b).sort()).toEqual([...spec.items].sort());
    expect((await b.connection(k.id)).partError).toBeUndefined();
    expect(w.exports.filter((x) => x.from === w.exports[0].from && x.to === w.exports[0].to)).toHaveLength(2);
  }
});

it('sets a stretch apart whose exports can never be read, and copies the others and what is new', async () => {
  const { b, k, w } = await begin();
  const bad = (id: string) => w.exports.some((x) => x.id === id && x.from <= '2026-02-20T09:00:00.000Z' && '2026-02-20T09:00:00.000Z' < x.to);
  breaking(b, (path) => bad(/\/data-export\/(task-\d+)\/datasets\/1/.exec(path)?.[1] ?? ''));
  const states: string[] = [];
  for (let i = 0; i < 30; i++) {
    if (i === 20) w.add({ text: 'While it is bad' });
    states.push((await b.run(k.id)).state);
    b.pass(HOUR);
  }
  expect(states.filter((s) => s === 'failed').length).toBeLessThan(3);
  expect(b.items().map((i) => i.text)).toContain('While it is bad');
  expect(have(b)).toEqual(expect.arrayContaining(spec.items.filter((id) => id !== 'posts 503')));
  expect(have(b)).not.toContain('posts 503');
  expect((await b.connection(k.id)).partError).toMatchObject({ part: 'Messages of some hours', message: expect.stringContaining('2026-02-20') });
});

it('fetches a file that isn\'t in the same export as its message with the export of the last 30 days', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(5 * DAY);
  await b.runToEnd(k.id);
  b.pass(2 * HOUR);
  // The plan of ten days ago is sent once more. Each hour only the last three days are read.
  const post = w.add({ attachments: [{ id: '701', type: 'File' }] });
  await looks(b, k.id, 1);
  const of = () => b.items().filter((i) => i.sourceId === post);
  expect(of()).toMatchObject([{ missing: [{ name: 'file 701', reason: expect.stringContaining('tried again until') }] }]);
  await looks(b, k.id, 26);
  expect(of().at(-1)!.files.map((f) => f.name)).toContain('plan.pdf');
  expect(of()).toHaveLength(2);
  expect(waiting(b)).toEqual({});
});
