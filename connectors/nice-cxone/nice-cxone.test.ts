import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile, older } from '../_shared/bad-file.test-help.js';
import connector from './index.js';

type Row = Record<string, any>;
const TENANT = '00000000-0000-4000-8000-00000000abcd';
const [ID, SECRET, KEY, KEY_SECRET] = ['made-up-client-id', 'made-up-client-secret', 'made-up-access-key', 'made-up-access-secret'];
const jwt = `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ tenantId: TENANT, iss: 'https://cxone.niceincontact.com' })).toString('base64url')}.c2ln`;
const DAY = 86_400_000;

/** Answers as NICE's pages describe them: at most 31 days, a list by start or by change, links that run out, numbers for refusals. */
class Cxone implements World {
  now = new Date(0);
  data = fixtureJson(import.meta.dirname, 'cxone.json') as { contacts: Row[]; playback: Record<string, Row> };
  files: Record<string, string | Uint8Array> = { '/one.mp4': 'first sounds', '/two.mp4': 'second sounds', '/mail.html': '<html>Here it is.</html>' };
  size = 2;
  asked: string[] = [];
  /** Where this company signs in, and where its data is. */
  cloud = 'cxone.niceincontact.com';
  dataHost = 'api-na1.niceincontact.com';
  private token = 0;
  private n = 210000000100;

  add(more: Row = {}): string {
    const at = this.now.toISOString();
    const id = ++this.n;
    this.data.contacts.push({ ...this.data.contacts[4], contactId: id, masterContactId: id, contactStartDate: at, lastUpdateTime: at, ...more });
    return `contact ${id}`;
  }
  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.url.host === 'files.example.com') {
      if (r.headers.authorization) return answerJson({}, 400);
      if (Number(r.query.until ?? 0) < this.now.getTime()) return { status: 403, body: '<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>' };
      return this.files[r.path] === undefined ? { status: 404, body: '' } : answerFile(this.files[r.path], 'video/mp4');
    }
    if (r.url.host === this.cloud) {
      if (r.path === '/.well-known/cxone-configuration') return r.query.tenantId === TENANT ? answerJson({ area: 'na1', api_endpoint: `https://${this.dataHost}`, tenantId: TENANT }) : answerJson({}, 404);
      if (r.path !== '/auth/token') return undefined;
      const good = r.headers.authorization === `Basic ${Buffer.from(`${ID}:${SECRET}`).toString('base64')}` && r.form.grant_type === 'password' && r.form.username === KEY && r.form.password === KEY_SECRET;
      return good ? answerJson({ access_token: `made-up-cxone-token-${++this.token}`, id_token: jwt, token_type: 'Bearer', expires_in: 3600 }) : answerJson({ error: 'invalid_grant' }, 400);
    }
    if (r.url.host !== this.dataHost) return undefined;
    if (r.headers.authorization !== `Bearer made-up-cxone-token-${this.token}`) return answerJson({ message: 'Unauthorized' }, 401);
    if (r.path === '/incontactapi/services/v33.0/contacts/completed') {
      const { startDate, endDate, updatedSince, orderBy } = r.query;
      if (!updatedSince && (!startDate || Date.parse(endDate) - Date.parse(startDate) > 31 * DAY)) return answerJson({ error: 'invalid date range' }, 400);
      const by = orderBy?.startsWith('lastUpdateTime') ? 'lastUpdateTime' : 'contactStartDate';
      const rows = this.data.contacts.filter((c) => (updatedSince ? c.lastUpdateTime >= updatedSince : c.contactStartDate >= startDate && c.contactStartDate <= endDate)).sort((a, b) => a[by].localeCompare(b[by]));
      const top = Math.min(this.size, Number(r.query.top));
      const skip = (Number(r.query.skip) / Number(r.query.top)) * top;
      return answerJson({ businessUnitId: 4_500_001, totalRecords: Math.ceil(rows.length / top) * Number(r.query.top), completedContacts: rows.slice(skip, skip + top) });
    }
    if (r.path === '/media-playback/v1/contacts') {
      this.asked.push(r.query['acd-call-id']);
      const p = this.data.playback[r.query['acd-call-id']];
      if (!p) return answerJson({ internalCode: 8200, message: 'Interaction media not found.' }, 404);
      if (p.internalCode) return answerJson(p, p.internalCode === 8300 ? 401 : p.internalCode === 8500 ? 403 : 500);
      // Links are new at every question and work for half an hour.
      return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(p).replace(/(https:\/\/files\.example\.com\/[\w.]+)/g, `$1?until=${this.now.getTime() + 1_800_000}`) };
    }
    return undefined;
  }
}

/** 400 calls, 200 of them with two recordings each. */
function large(): Cxone {
  const w = new Cxone();
  w.size = 10_000;
  const call = w.data.contacts[0];
  w.data.contacts = Array.from({ length: 400 }, (_x, i) => {
    const at = new Date(Date.parse('2026-02-10T00:00:00Z') + i * 60_000).toISOString();
    return { ...call, contactId: 500_000 + i, masterContactId: 500_000 + i, contactStartDate: at, lastUpdateTime: at, isLogged: i < 200 };
  });
  for (let i = 0; i < 200; i++) w.data.playback[500_000 + i] = w.data.playback['210000000001'];
  return w;
}

const [C1, C2, C3, C4, C5] = [1, 2, 3, 4, 5].map((n) => `contact 21000000000${n}`);
const [M1, M3, M4] = [1, 3, 4].map((n) => `media 21000000000${n}`);
const spec: ConnectorSpec<Cxone> = {
  connector,
  fields: { cloud: 'world', clientId: ID, clientSecret: SECRET, accessKey: KEY, accessSecret: KEY_SECRET, media: 'yes' },
  world: () => new Cxone(),
  items: [C1, C2, C3, C4, C5, M1, M3, M4],
  addNew: (w) => w.add(),
  edit: (w) => {
    Object.assign(w.data.contacts[0], { dispositionNotes: 'Wants two maps.', lastUpdateTime: w.now.toISOString() });
    return C1;
  },
  remove: { none: 'NICE doesn\'t report deletions.' },
  attachment: { item: M1, name: 'recording 2.mp4', data: 'second sounds' },
  real: () => ({ world: large(), items: 600 }),
  look: (items) => {
    expect(items.get(C1)).toMatchObject({ account: TENANT, kind: 'call', title: 'Incoming call, 3:05', sender: { address: '5555550123' }, recipients: [{ name: 'Pat Example', address: '+15555550100' }], conversation: { id: '210000000001' }, text: 'Note: Wants the map.', extra: { skill: 'Front desk' } });
    expect(items.get(C2)).toMatchObject({ conversation: { id: '210000000001' }, extra: { tags: 'Follow up' } });
    expect(items.get(C5)).toMatchObject({ title: 'Incoming call, 0:20, abandoned' });
    expect(items.get(M1)).toMatchObject({ kind: 'recording', title: 'Recording: Incoming call, 1:50', extra: { agents: 'Pat Example, Kim Example' } });
    expect(items.get(M1)!.files.map((f) => f.name)).toEqual(['interactions.json', 'recording.mp4', 'recording 2.mp4']);
    expect(items.get(M3)).toMatchObject({ kind: 'message', title: 'Chat', text: 'Customer: Where is the map?\nPat Example: I will send it.' });
    expect(items.get(M4)).toMatchObject({ title: 'The map', direction: 'out', sender: { address: 'pat@example.com' }, recipients: [{ address: 'sam@example.com' }, { address: 'kim@example.com' }], sentAt: '2025-11-04T08:09:00.000Z', text: 'Subject: The map\n\nHere it is.' });
  },
};
describeConnector(import.meta.dirname, spec);

const old = () => Object.assign(new Cxone(), { data: older(new Cxone().data) });
describeBadFile('the recordings of a call', spec, { world: old, is: (r) => /^\/(one|two)\.mp4$/.test(r.path), item: M1, name: 'recording 2.mp4', data: 'second sounds' });
describeBadFile('the file of an e-mail', spec, { world: old, is: (r) => r.path === '/mail.html', item: M4, name: 'email.html', data: '<html>Here it is.</html>' });
describeBadFile('an e-mail as a whole', spec, { world: old, is: (r) => r.query['acd-call-id'] === '210000000004', items: [C1, C2, C3, C4, C5, M1, M3], item: M4, name: 'email.html', data: '<html>Here it is.</html>' });

it('keeps no address that opens a file without a sign-in', async () => {
  const { b, k } = await start();
  await b.runToEnd(k.id);
  expect(b.requests.some((r) => r.includes('?until='))).toBe(true);
  expect(b.everythingWritten()).not.toContain('?until=');
});

const HOUR = 3_600_000;
const start = async (world = new Cxone(), fields?: Record<string, string>) => {
  const b = new Bench(spec, world);
  const k = await b.connect(fields && { ...spec.fields, ...fields });
  const all = async () => {
    let r = await b.run(k.id);
    for (let i = 0; r.state === 'more' && i < 60; i++) r = await b.run(k.id);
    return r.state;
  };
  return { b, k, world, all, versions: (id: string) => b.items().filter((i) => i.sourceId === id).sort((x, y) => x.versionNumber - y.versionNumber) };
};

it('asks for the recordings of one call once, however often it was handed on, and not for calls without one', async () => {
  const { b, k, world } = await start();
  await b.runToEnd(k.id);
  expect(world.asked.sort()).toEqual(['210000000001', '210000000003', '210000000004']);
  world.asked = [];
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(world.asked).toEqual([]);
});

it('copies a contact that was open for days, and a recording that comes later', async () => {
  const { b, k, world, versions } = await start();
  await b.runToEnd(k.id);
  b.pass(3 * 24 * HOUR);
  const old = world.add({ contactStartDate: '2026-03-02T13:00:00.000Z' });
  const id = world.add({ isLogged: true, abandoned: false });
  await b.runToEnd(k.id);
  expect(versions(old)).toHaveLength(1);
  const media = id.replace('contact', 'media');
  expect(versions(media)).toHaveLength(0);
  b.pass(70 * 60_000);
  await b.runToEnd(k.id);
  expect(versions(media)).toMatchObject([{ missing: [{ name: 'recording', reason: expect.stringContaining('no recording') }] }]);
  world.data.playback[id.slice(8)] = world.data.playback['210000000001'];
  for (let i = 0; i < 34; i++) {
    b.pass(HOUR);
    await b.runToEnd(k.id);
  }
  expect(versions(media).map((i) => i.files.length)).toEqual([1, 3]);
});

it('keeps contacts whose recording is blocked or can\'t be given out, with the reason, and goes on', async () => {
  const { b, k, world, versions } = await start();
  world.data.playback['210000000001'] = { internalCode: 8300, message: 'This interaction is blocked due to compliance requirements.' };
  const other = world.add({ contactStartDate: '2026-02-10T10:00:00.000Z', lastUpdateTime: '2026-02-10T10:00:00.000Z', isLogged: true });
  world.data.playback[other.slice(8)] = { internalCode: 8401, message: 'Internal server error.' };
  await b.runToEnd(k.id);
  expect(versions(M1)).toMatchObject([{ missing: [{ reason: expect.stringContaining('compliance') }] }]);
  expect(versions(other.replace('contact', 'media'))).toMatchObject([{ missing: [{ reason: expect.stringContaining('CXone Player') }] }]);
  expect(versions(M4)).toHaveLength(1);
});

it('says that recordings are refused, waits for the right, and copies the list of contacts alone if that is chosen', async () => {
  const world = new Cxone();
  for (let i = 0; i < 6; i++) {
    const id = world.add({ contactStartDate: `2026-02-1${i}T10:00:00.000Z`, lastUpdateTime: `2026-02-1${i}T10:00:00.000Z`, isLogged: true });
    world.data.playback[id.slice(8)] = { internalCode: 8500, message: 'No permission to access this interaction.' };
  }
  const { b, k, all } = await start(world);
  expect(await all()).toBe('done');
  expect((await b.connection(k.id)).partError).toMatchObject({ kind: 'permission', message: expect.stringContaining('Play Any') });
  // It waits there, so that no recording is passed over. With the right, everything comes.
  const refused = Object.keys(world.data.playback).filter((id) => world.data.playback[id].internalCode === 8500);
  for (const id of refused) world.data.playback[id] = world.data.playback['210000000001'];
  b.pass(6 * HOUR);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId.startsWith('contact'))).toHaveLength(11);
  expect(new Set(b.items().filter((i) => refused.includes(i.sourceId.split(' ')[1]) && i.sourceId.startsWith('media') && i.files.length > 1).map((i) => i.sourceId)).size).toBe(6);
  expect((await b.connection(k.id)).partError).toBeUndefined();
  const { b: b2, k: k2 } = await start(world, { media: 'no' });
  await b2.runToEnd(k2.id);
  expect(b2.items()).toHaveLength(11);
});

it('connects the sovereign clouds, and gives the key to no other address', async () => {
  for (const [cloud, host] of [['uk', 'nicecxone-sov2.uk'], ['eu', 'nicecxone-sov1.eu']]) {
    const world = Object.assign(new Cxone(), { cloud: host, dataHost: `api.${host}` });
    const { b, k } = await start(world, { cloud });
    expect(await b.test(k.id)).toMatchObject({ ok: true });
    world.dataHost = `api.not-${host}`;
    expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('no address') });
  }
});

it('says of a contact of Digital Experience that its words are missing', async () => {
  const { b, k, world, versions } = await start();
  const id = world.add({ contactStartDate: '2026-02-05T10:00:00.000Z', mediaTypeId: 9, mediaTypeName: 'Digital', mediaSubTypeName: 'WhatsApp', isLogged: false });
  await b.runToEnd(k.id);
  b.pass(20 * 60_000);
  await b.runToEnd(k.id);
  expect(versions(id)).toMatchObject([{ title: 'WhatsApp, incoming', missing: [{ name: 'messages', reason: expect.stringContaining('Digital Engagement API') }] }]);
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('lets the person choose whether the charged interface is used', () => {
  const f = connector.fields.find((x) => x.id === 'media')!;
  expect(f.start).toBeUndefined();
  expect(f.optional).toBeUndefined();
  expect(f.help).toContain('charges');
});

it('asks for a new link when the first one has run out', async () => {
  const { b, k, world, versions } = await start();
  let n = 0;
  b.disturb = (r) => (r.url.host === 'files.example.com' && r.path === '/one.mp4' && n++ === 0 ? { status: 403, body: '<Error/>' } : undefined);
  await b.runToEnd(k.id);
  expect(versions(M1)).toHaveLength(1);
  expect(versions(M1)[0].missing ?? []).toEqual([]);
  expect(world.asked.filter((x) => x === '210000000001')).toHaveLength(2);
});

it('misses nothing when a contact is purged while it counts pages', async () => {
  const world = new Cxone();
  const ids = Array.from({ length: 9 }, (_, i) => world.add({ contactStartDate: `2026-02-05T1${i}:00:00.000Z`, lastUpdateTime: `2026-02-05T1${i}:30:00.000Z` }));
  const { b, k } = await start(world);
  let pages = 0;
  b.disturb = (r) => {
    if (r.path.endsWith('/completed') && r.query.startDate && ++pages === 2) world.data.contacts = world.data.contacts.filter((c) => `contact ${c.contactId}` !== ids[0]);
    return undefined;
  };
  await b.runToEnd(k.id);
  const got = new Set(b.items().map((i) => i.sourceId));
  for (const id of ids.slice(1)) expect(got.has(id), id).toBe(true);
});

it('takes a very large recording piece by piece', async () => {
  const { b, k, world, versions } = await start();
  world.files['/one.mp4'] = new Uint8Array(110 * 1024 * 1024);
  await b.runToEnd(k.id);
  expect(versions(M1)[0].files.find((f) => f.name === 'recording.mp4')?.size).toBe(110 * 1024 * 1024);
}, 60_000);
