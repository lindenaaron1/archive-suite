import { randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { quickZip } from '../../core/parts.test-help.js';
import { changeConnection } from '../../core/connections.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import connector, { most } from './index.js';

type Row = Record<string, string>;
const csv = (rows: readonly Row[], columns: readonly string[]): string => [columns, ...rows.map((r) => columns.map((c) => r[c] ?? ''))].map((l) => l.map((v) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v)).join(',')).join('\r\n') + '\r\n';

/** A made-up network: each export is a ZIP with the tables that were asked for. */
class Network implements World {
  now = new Date(0);
  versions = fixtureJson<Row[]>(import.meta.dirname, 'messages.json');
  files: Row[] = [
    { id: '501', file_id: '77', name: 'seeds.csv', uploader_id: '1', group_name: 'Garden', path: 'Files/501.csv', uploaded_at: '2026-02-25T08:59:00Z', deleted_at: '' },
    { id: '502', file_id: '78', name: 'in sharepoint.docx', uploader_id: '1', group_name: 'Garden', path: '', uploaded_at: '2026-02-25T08:59:00Z', deleted_at: '', storage_type: 'SHAREPOINT' },
  ];
  largestDays = Infinity;
  /** A network in native mode refuses the word "include". */
  native = false;
  asked: Array<{ days: number; include: string | null }> = [];
  private n = 0;

  add(): string {
    const id = `new-${++this.n}`;
    this.versions.push({ ...this.versions[0], id, thread_id: id, attachments: '', created_at: this.now.toISOString() });
    return id;
  }
  latest(id: string): Row {
    return this.versions.filter((v) => v.id === id).at(-1)!;
  }

  async answer(r: FakeRequest): Promise<FakeAnswer | undefined> {
    if (r.at === 'login.microsoftonline.com/example.com/oauth2/v2.0/token') {
      const good = r.form.client_secret === 'made-up-secret-1' && r.form.refresh_token === 'made-up-refresh-1';
      return good ? answerJson({ access_token: 'engage-token-1', expires_in: 3599, token_type: 'Bearer' }) : answerJson({ error: 'invalid_client' }, 401);
    }
    if (r.at !== 'www.yammer.com/api/v1/export') return undefined;
    if (r.headers.authorization !== 'Bearer engage-token-1') return answerJson({}, 401);
    const { since, until } = r.query;
    expect(r.url.searchParams.getAll('model')).toEqual(['Message', 'MessageVersion', 'File']);
    const include = r.url.searchParams.get('include');
    const days = (Date.parse(until) - Date.parse(since)) / 86_400_000;
    this.asked.push({ days, include });
    if (this.native && include) return answerJson({ message: 'include is not supported' }, 400);
    const large = include === 'all' && days > this.largestDays;
    const iso = (t: string) => new Date(t).toISOString();
    const inTime = (t: string) => t !== '' && iso(t) >= iso(since) && iso(t) <= iso(until);
    const columns = Object.keys(this.versions[0]);
    const versions = this.versions.filter((v) => inTime(v.created_at) || inTime(v.deleted_at));
    const files = this.files.filter((f) => inTime(f.uploaded_at) || inTime(f.deleted_at));
    return answerFile(
      quickZip({
        'Messages.csv': csv(versions.filter((v) => this.latest(v.id) === v), columns),
        'MessageVersions.csv': csv(versions, columns),
        'Files.csv': csv(files, [...Object.keys(this.files[0]), 'storage_type']),
        ...Object.fromEntries(files.filter((f) => f.path && include === 'all').map((f) => [f.path, 'seed,count\n'])),
        'log.txt': 'done',
        ...(large ? { 'Files/900.bin': randomBytes(20_000) } : {}),
        'request.txt': 'made up',
      }),
      'application/zip',
    );
  }
}

const spec: ConnectorSpec<Network> = {
  connector,
  fields: { tenant: 'example.com', clientId: 'made-up-app', clientSecret: 'made-up-secret-1' },
  keep: { 'sign-in': JSON.stringify({ refresh: 'made-up-refresh-1' }) },
  world: () => new Network(),
  items: ['9001', '9002', '9003', 'file 501'],
  real: () => {
    const world = new Network();
    for (let i = 0; i < 2000; i++) {
      const id = `real-${i}`;
      world.versions.push({ ...world.versions[0], id, thread_id: id, attachments: '', created_at: new Date(Date.parse('2024-01-01T08:00:00Z') + i * 32_400_000).toISOString() });
    }
    return { world, items: 2004 };
  },
  addNew: (w) => w.add(),
  edit: (w) => {
    w.versions.push({ ...w.latest('9002'), body: 'Thank you both!', created_at: w.now.toISOString() });
    return '9002';
  },
  remove: (w) => {
    Object.assign(w.latest('9002'), { deleted_at: w.now.toISOString() });
    return '9002';
  },
  attachment: { item: 'file 501', name: 'seeds.csv', data: 'seed,count\n' },
  look: (items) => {
    expect(items.get('9001')).toMatchObject({ account: 'example.com', kind: 'message', title: 'Seeds', text: 'The seeds, "early" ones,\nare here.', sender: { name: 'Pat Example', address: 'pat@example.com' }, conversation: { id: '9001', name: 'Garden' } });
    expect(items.get('9003')).toMatchObject({ text: 'Lunch?', recipients: [{ address: 'pat@example.com' }, { address: 'kim@example.com' }], conversation: { name: 'Private message' } });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async (w = new Network()) => {
  const b = new Bench(spec, w);
  return { b, w, k: await b.connect() };
};

it('keeps every version of a message that was changed twice between two looks', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  for (const body of ['one', 'two']) {
    b.pass(60_000);
    w.versions.push({ ...w.latest('9001'), body, created_at: b.deps.now().toISOString() });
  }
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === '9001').map((i) => i.text).sort()).toEqual(['The seeds, "early" ones,\nare here.', 'one', 'two']);
});

const usual = { ...most };
afterEach(() => void Object.assign(most, usual));

it('asks for shorter times when an export is too large, and keeps the shorter time', async () => {
  most.zip = 20_000;
  const w = new Network();
  w.largestDays = 5;
  const { b, k } = await begin(w);
  await changeConnection(b.deps, b.entry, k, { since: '2025-06-01' });
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...spec.items].sort());
  expect(w.asked[0].days).toBeLessThanOrEqual(30);
});

it('copies what was said in an hour whose files are too large, and says which file is missing', async () => {
  most.zip = 20_000;
  const w = new Network();
  w.largestDays = 0;
  const { b, k } = await begin(w);
  await changeConnection(b.deps, b.entry, k, { since: '2026-02-25' });
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toContain('file 501');
  expect(b.items().map((i) => i.sourceId)).not.toContain('file 502');
  expect(JSON.stringify(b.items().find((i) => i.sourceId === 'file 501'))).toContain('too large for one export');
});

it('asks without "include" where the network doesn\'t know it', async () => {
  const w = new Network();
  w.native = true;
  const { b, k } = await begin(w);
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(['9001', '9002', '9003']);
});

it('tests with one hour and without files', async () => {
  const { b, k, w } = await begin();
  w.asked.length = 0;
  expect((await b.test(k.id)).ok).toBe(true);
  expect(w.asked).toEqual([{ days: 1 / 24, include: 'csv' }]);
});

it('says who has to sign in when the person is no verified administrator', async () => {
  const { b, k } = await begin();
  b.disturb = (r) => (r.url.host === 'www.yammer.com' ? answerJson({}, 403) : undefined);
  await b.run(k.id);
  expect((await b.connection(k.id)).lastError).toMatchObject({ kind: 'permission', message: expect.stringMatching(/verified administrator/) });
});
