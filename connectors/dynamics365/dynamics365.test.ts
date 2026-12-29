import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { sha256 } from '../../core/ids.js';
import { collect } from '../../core/store/memory.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector, { fromBase64 } from './index.js';

type Row = Record<string, any>;
const HOST = 'garden.crm.dynamics.com';
const ORG = '99999999-0000-4000-8000-000000000001';
const TABLES: Record<string, { set: string; key: string; title: string; tracked: boolean; activity: boolean }> = {
  email: { set: 'emails', key: 'activityid', title: 'subject', tracked: true, activity: true },
  phonecall: { set: 'phonecalls', key: 'activityid', title: 'subject', tracked: true, activity: true },
  annotation: { set: 'annotations', key: 'annotationid', title: 'subject', tracked: true, activity: false },
  letter: { set: 'letters', key: 'activityid', title: 'subject', tracked: false, activity: true },
};
const guid = (n: number) => `0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`;
const FILES: Record<string, string> = { 'cccccccc-0000-4000-8000-000000000001': 'three trees and two shrubs', [guid(6)]: 'made-up picture' };
const refuse = (status: number, code: string, message = 'made up') => answerJson({ error: { code, message } }, status);

/** A made-up Dynamics 365. Two rows a page; with `real` as many as are asked for, 5,000 at most. */
class Dynamics implements World {
  now = new Date(0);
  rows = fixtureJson<Record<string, Row[]>>(import.meta.dirname, 'rows.json');
  /** What happened, for the change tracking: the marks are numbers in this list. */
  log = Object.entries(this.rows).flatMap(([t, rows]) => rows.map((r) => ({ t, id: String(r[TABLES[t].key]), deleted: false })));
  /** Marks below this ran out. */
  oldest = 0;
  noRight = '';
  file = 200;
  bodies = FILES;
  real = false;
  private n = 0;

  private changed(t: string, r: Row): string {
    r.modifiedon = this.now.toISOString();
    this.log.push({ t, id: r[TABLES[t].key], deleted: false });
    return `${t} ${r[TABLES[t].key]}`;
  }
  add(t = 'email', from = 0): string {
    const r = { ...structuredClone(this.rows[t][from]), [TABLES[t].key]: `1${String(++this.n).padStart(7, '0')}-aaaa-4bbb-8ccc-dddddddddddd`, subject: `New ${this.n}`, createdon: this.now.toISOString(), senton: this.now.toISOString() };
    this.rows[t].push(r);
    return this.changed(t, r);
  }
  edit(t: string, n: number, set: Row): string {
    return this.changed(t, Object.assign(this.rows[t].find((r) => r[TABLES[t].key] === guid(n))!, set));
  }
  remove(t: string, n: number): string {
    this.rows[t] = this.rows[t].filter((r) => r[TABLES[t].key] !== guid(n));
    this.log.push({ t, id: guid(n), deleted: true });
    return `${t} ${guid(n)}`;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.at === 'login.microsoftonline.com/example.com/oauth2/v2.0/token') {
      return r.form.client_secret === 'made-up-secret-1' && r.form.scope === `https://${HOST}/.default` ? answerJson({ access_token: 'dynamics-token-1', expires_in: 3599 }) : answerJson({ error: 'invalid_client' }, 401);
    }
    if (r.url.host !== HOST || r.method !== 'GET') return refuse(500, 'not here');
    if (r.headers.authorization !== 'Bearer dynamics-token-1') return refuse(401, '0x0');
    const path = r.path.replace('/api/data/v9.2/', '');
    if (path === 'WhoAmI') return answerJson({ BusinessUnitId: 'x', UserId: 'y', OrganizationId: ORG });
    const def = /^EntityDefinitions\(LogicalName='(\w+)'\)$/.exec(path);
    if (def) {
      const t = TABLES[def[1]];
      return t ? answerJson({ EntitySetName: t.set, PrimaryIdAttribute: t.key, PrimaryNameAttribute: t.title, ChangeTrackingEnabled: t.tracked, IsActivity: t.activity }) : refuse(404, '0x80060888');
    }
    if (path === 'activitymimeattachments') return answerJson({ value: [] });
    const f = /^(?:activitymimeattachments|annotations)\(([\w-]+)\)\/(?:body|documentbody)\/\$value$/.exec(path);
    if (f) return this.file === 200 ? answerFile(Buffer.from(this.bodies[f[1]] ?? '').toString('base64'), 'text/plain') : refuse(this.file, '0x80040220');
    const name = Object.keys(TABLES).find((k) => TABLES[k].set === path)!;
    const t = TABLES[name];
    if (name === this.noRight) return refuse(403, '0x80040220');
    const size = this.real ? Math.min(Number(/odata\.maxpagesize=(\d+)/.exec(r.headers.prefer)?.[1] ?? 5000), 5000) : 2;
    const at = (query: Record<string, string>) => {
      const u = new URL(`https://${HOST}/api/data/v9.2/${path}`);
      for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      return u.toString();
    };
    if (r.headers.prefer.includes('odata.track-changes')) {
      if (!t.tracked || r.query.$filter || r.query.$expand) return refuse(400, '0x8006088a');
      const mark = r.query.$deltatoken?.split('-').map(Number);
      if (!mark) {
        const from = Number(r.query.$skiptoken ?? 0);
        const value = this.rows[name].slice(from, from + size).map((x) => ({ [t.key]: x[t.key] }));
        return answerJson({ value, ...(from + size < this.rows[name].length ? { '@odata.nextLink': at({ $skiptoken: String(from + size) }) } : { '@odata.deltaLink': at({ $deltatoken: String(this.log.length) }) }) });
      }
      if (mark[0] < this.oldest) return refuse(400, '0x80044352');
      const news = this.log.slice(mark[0]).filter((l) => l.t === name);
      const last = [...new Map(news.map((l) => [l.id, l])).values()].sort((a, b) => Number(a.deleted) - Number(b.deleted));
      const most = this.real ? size : last.length;
      const skip = Number(r.query.$skiptoken ?? 0);
      const more = skip + most < last.length;
      return answerJson({
        value: last.slice(skip, skip + most).map((l) => (l.deleted ? { '@odata.context': `https://${HOST}/api/data/v9.2/$metadata#${path}/$deletedEntity`, id: l.id, reason: 'deleted' } : { [t.key]: l.id })),
        ...(more ? { '@odata.nextLink': at({ ...r.query, $skiptoken: String(skip + most) }) } : { '@odata.deltaLink': at({ $deltatoken: String(this.log.length) }) }),
      });
    }
    const filter = r.query.$filter;
    const time = /^(createdon|modifiedon) ge (\S+) and \1 lt (\S+)$/.exec(filter);
    const all = this.rows[name].filter((x) => (time ? x[time[1]] >= time[2] && x[time[1]] < time[3] : filter.includes(`${t.key} eq ${x[t.key]}`)));
    if (time) all.sort((a, b) => (a[time[1]] < b[time[1]] ? 1 : -1));
    const from = Number(r.query.$skiptoken ?? 0);
    const value = all.slice(from, from + size).map((x) => (r.query.$expand ? x : Object.fromEntries(Object.entries(x).filter(([k]) => !k.includes('_activity_')))));
    return answerJson({ value, ...(from + size < all.length ? { '@odata.nextLink': at({ ...r.query, $skiptoken: String(from + size) }) } : {}) });
  }
}

/** So many e-mails, each fourth with a file. */
function large(emails: number): Dynamics {
  const w = new Dynamics();
  w.real = true;
  w.rows.email = w.rows.email.slice(0, 2);
  const first = Date.parse('2026-02-01T00:00:00Z');
  for (let i = 2; i < emails; i++) {
    w.now = new Date(first + i * 600_000);
    w.add('email', i % 4 ? 0 : 1);
  }
  w.log = Object.entries(w.rows).flatMap(([t, rows]) => rows.map((r) => ({ t, id: String(r[TABLES[t].key]), deleted: false })));
  return w;
}

const spec: ConnectorSpec<Dynamics> = {
  connector,
  fields: { address: `https://${HOST}/main.aspx?appid=1`, tenant: 'example.com', clientId: 'made-up-app', clientSecret: 'made-up-secret-1', tables: 'email\nphonecall\nannotation' },
  world: () => new Dynamics(),
  items: [`email ${guid(1)}`, `email ${guid(2)}`, `email ${guid(4)}`, `phonecall ${guid(5)}`, `annotation ${guid(6)}`, `annotation ${guid(7)}`],
  addNew: (w) => w.add(),
  edit: (w) => w.edit('annotation', 7, { notetext: 'Water once a week' }),
  remove: (w) => w.remove('email', 4),
  attachment: { item: `email ${guid(2)}`, name: 'plan.txt', data: 'three trees and two shrubs' },
  real: () => ({ world: large(320), items: 323 }),
  look: (items) => {
    const m = items.get(`email ${guid(2)}`)!;
    expect(m).toMatchObject({ account: ORG, kind: 'message', direction: 'in', title: 'Plan', sender: { name: 'Kim Example', address: 'kim@example.com' }, conversation: { name: 'Garden project' } });
    expect(m.recipients).toEqual([{ name: 'Pat Example', address: 'pat@example.com' }, { address: 'lee@example.com' }]);
    expect(items.get(`email ${guid(1)}`)).toMatchObject({ direction: 'out', text: 'The seeds are here.' });
    expect(items.get(`phonecall ${guid(5)}`)).toMatchObject({ kind: 'call', sentAt: '2026-02-28T09:55:00.000Z', extra: { minutes: 12, number: '+15555550123' } });
    expect(items.get(`annotation ${guid(6)}`)).toMatchObject({ text: 'The old fence', sender: { name: 'Pat Example' } });
    expect(items.get(`annotation ${guid(6)}`)!.files.map((f) => f.name)).toEqual(['annotation.json', 'fence.txt']);
  },
};
describeConnector(import.meta.dirname, spec);

describeBadFile('a file', spec, { is: (r) => r.path.includes('activitymimeattachments(') && r.path.endsWith('$value'), item: `email ${guid(2)}`, name: 'plan.txt', data: 'three trees and two shrubs', answer: (status) => refuse(status, '0x80040220') });

async function begin(fields: Record<string, string> = {}) {
  const world = new Dynamics();
  const b = new Bench({ ...spec, fields: { ...spec.fields, ...fields } }, world);
  const { id } = await b.connect();
  await b.runToEnd(id);
  b.pass(20 * 60_000);
  const kinds = (of: string) => b.items().filter((i) => i.sourceId === of).sort((x, y) => x.versionNumber - y.versionNumber).map((i) => i.kind);
  return { b, id, world, kinds };
}

it('copies a draft only when it was sent, and leaves counters alone', async () => {
  const { b, id, world, kinds } = await begin();
  world.edit('email', 1, { opencount: 5 });
  b.pass(20 * 60_000);
  expect((await b.runToEnd(id)).stored).toBe(0);
  const sent = world.edit('email', 3, { statecode: 1, statuscode: 3, senton: world.now.toISOString() });
  b.pass(20 * 60_000);
  expect((await b.runToEnd(id)).stored).toBe(1);
  expect(kinds(sent)).toEqual(['message']);
});

it('reads what changed by its time when the mark is older than Dynamics keeps it', async () => {
  const { b, id, world, kinds } = await begin();
  b.pass(8 * 86_400_000);
  const changed = world.edit('annotation', 7, { notetext: 'Water once a week' });
  const fresh = world.add();
  world.log.push({ t: 'none', id: '', deleted: false });
  world.oldest = world.log.length;
  b.pass(20 * 60_000);
  b.requests.length = 0;
  expect(await b.runToEnd(id)).toMatchObject({ stored: 2 });
  expect([kinds(changed), kinds(fresh)]).toEqual([['message', 'edit'], ['message']]);
  expect(b.requests.some((r) => r.includes('createdon%20ge')), 'older ones are not read again').toBe(false);
  const next = world.remove('email', 1);
  b.pass(20 * 60_000);
  await b.runToEnd(id);
  expect(kinds(next)).toEqual(['message', 'deletion']);
});

it('misses nothing that changed around the last look when the mark has run out', async () => {
  const { b, id, world, kinds } = await begin();
  // Twenty minutes after the last look, and one by a clock that is five minutes behind.
  const after = world.edit('annotation', 7, { notetext: 'Water once a week' });
  const behind = world.edit('annotation', 6, { subject: 'The new fence' });
  world.rows.annotation.find((r) => r.annotationid === guid(6))!.modifiedon = new Date(world.now.getTime() - 25 * 60_000).toISOString();
  b.pass(8 * 86_400_000);
  world.oldest = world.log.length;
  await b.runToEnd(id);
  expect([kinds(after), kinds(behind)]).toEqual([['message', 'edit'], ['message', 'edit']]);
});

it('begins the first list anew when the mark of its next page has run out', async () => {
  const world = new Dynamics();
  const b = new Bench(spec, world);
  const { id } = await b.connect();
  let [old, times] = [false, 0];
  b.disturb = (r) => {
    if (!r.headers.prefer?.includes('odata.track-changes') || !r.path.endsWith('/emails')) return undefined;
    if (!r.query.$skiptoken) old = false;
    else if (!times++) old = true;
    return old ? refuse(400, '0x80044352') : undefined;
  };
  await b.runToEnd(id);
  expect(times).toBeGreaterThan(1);
  expect(b.items()).toHaveLength(spec.items.length);
});

it('works off very many changes in runs that are much shorter than all of them', async () => {
  const world = large(2);
  const b = new Bench(spec, world);
  const { id } = await b.connect();
  await b.runToEnd(id);
  for (let i = 0; i < 1200; i++) world.add();
  b.pass(20 * 60_000);
  b.requestMs = 4000;
  // All changes together take 60 requests for the records alone: more than the time of one of these runs.
  expect((await b.runToEnd(id, 200_000)).stored).toBe(1200);
}, 60_000);

it('writes down a second deletion of a record that was restored', async () => {
  const { b, id, world, kinds } = await begin();
  const row = world.rows.email.find((r) => r.activityid === guid(4))!;
  const gone = world.remove('email', 4);
  b.pass(20 * 60_000);
  await b.runToEnd(id);
  world.rows.email.push(row);
  world.edit('email', 4, { subject: 'Restored' });
  b.pass(20 * 60_000);
  await b.runToEnd(id);
  world.remove('email', 4);
  b.pass(20 * 60_000);
  await b.runToEnd(id);
  expect(kinds(gone)).toEqual(['message', 'deletion', 'edit', 'deletion']);
});

it('never takes its key to another place, however the address of the next page is written', async () => {
  const { b, id } = await begin();
  b.disturb = (r) => (r.url.host === HOST && r.query.$deltatoken ? answerJson({ value: [], '@odata.nextLink': 'HTTPS://other.example.com/api/data/v9.2/emails?$deltatoken=1' }) : undefined);
  b.requests.length = 0;
  await b.run(id);
  expect(b.requests.some((r) => /other\.example\.com/i.test(r))).toBe(false);
});

it('copies the other tables when one is refused, and says which one', async () => {
  const world = new Dynamics();
  world.noRight = 'phonecall';
  const b = new Bench({ ...spec, fields: { ...spec.fields, tables: 'phonecall\nemail\nmistake' } }, world);
  const { id } = await b.connect();
  expect(await b.run(id)).toMatchObject({ state: 'done', parts: 2 });
  expect((await b.connection(id)).partError).toMatchObject({ part: 'Phone call', kind: 'permission' });
  expect((await b.connection(id)).partError?.message).toMatch(/^Phone call: Dynamics 365 doesn't allow this.*Service Reader/);
  expect(b.items()).toHaveLength(3);
  expect((await b.test(id)).message).toContain('Service Reader');
  world.noRight = '';
  b.pass(3_600_000);
  await b.run(id);
  expect(b.items()).toHaveLength(4);
  expect((await b.connection(id)).partError?.message).toContain('has no table "mistake"');
});

it('keeps an e-mail whose file is refused, and fetches the file when it is allowed', async () => {
  const world = new Dynamics();
  world.file = 403;
  const b = new Bench(spec, world);
  const { id } = await b.connect();
  expect(await b.run(id)).toMatchObject({ state: 'done', parts: 1 });
  expect(b.items()).toHaveLength(6);
  expect((await b.connection(id)).partError).toMatchObject({ part: 'Some files', kind: 'permission' });
  world.file = 200;
  b.pass(2 * 3_600_000);
  expect((await b.run(id)).state).toBe('done');
  const plan = b.items().filter((i) => i.sourceId === `email ${guid(2)}`).sort((x, y) => x.versionNumber - y.versionNumber);
  expect(plan.map((i) => i.files.length)).toEqual([1, 2]);
  expect(plan[1].completes).toBe(plan[0].id);
});

it('reads a table without change tracking by its time of change', async () => {
  const { b, id, world, kinds } = await begin({ tables: 'letter' });
  expect(b.items().map((i) => i.title)).toEqual(['Thank you']);
  const a = world.edit('letter', 8, { description: 'Dear Kim, thank you' });
  const n = world.add('letter');
  b.pass(20 * 60_000);
  expect((await b.runToEnd(id)).stored).toBe(2);
  expect([kinds(a), kinds(n)]).toEqual([['message', 'edit'], ['message']]);
});

it('turns a very large file back from Base64 in pieces', async () => {
  const size = 120 * 1024 * 1024 + 1;
  const block = Buffer.alloc(3 * 1024 * 1024, 7);
  let largest = 0;
  async function* text() {
    let rest = '';
    for (let left = size; left > 0; left -= block.length) {
      rest += block.subarray(0, Math.min(left, block.length)).toString('base64');
      // Pieces that don't end where four letters end.
      for (; rest.length > 65_537; rest = rest.slice(65_537)) yield Buffer.from(rest.slice(0, 65_537));
    }
    yield Buffer.from(rest);
  }
  let length = 0;
  for await (const p of fromBase64(text())) {
    length += p.length;
    largest = Math.max(largest, p.length);
  }
  expect(length).toBe(size);
  expect(largest).toBeLessThan(200_000);
  const small = Buffer.from('any bytes \u0000\u0001\u00ff');
  expect(sha256(await collect(fromBase64((async function* () { yield* [...small.toString('base64')].map((c) => Buffer.from(c)); })())))).toBe(sha256(small));
}, 60_000);

it('gives its key to Dynamics 365 only', () => {
  const check = connector.fields.find((f) => f.id === 'address')!.check!;
  expect(check('https://garden.crm4.dynamics.com')).toBeUndefined();
  expect(check('https://garden.example.com')).toContain('not an address');
});
