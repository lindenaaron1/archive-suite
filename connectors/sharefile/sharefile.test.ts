import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector from './index.js';

type Row = Record<string, any>;
const HOST = 'garden.sf-api.com';

/** A made-up ShareFile: folders in folders. Two entries a page; with `real` as many as are asked for, 20 where nothing is asked. */
class ShareFile implements World {
  now = new Date(0);
  data = fixtureJson<{ entries: Row[]; old: Row[]; bin: Row[] }>(import.meta.dirname, 'world.json');
  /** Folder or file: the status it answers with. */
  status = new Map<string, number>();
  /** Does the time of a folder change when something is deleted in it? */
  tellsDeletions = true;
  real = false;
  /** Runs before a list is answered. */
  before?: (r: FakeRequest) => void;
  private n = 0;

  touch(id: string): void {
    for (let f = this.data.entries.find((x) => x.Id === id); f; f = this.data.entries.find((x) => x.Id === f!.parent)) f.ProgenyEditDate = this.now.toISOString();
  }
  file(parent = 'fo2', set: Row = {}): string {
    const id = `new${++this.n}`;
    this.data.entries.push({ ...structuredClone(this.data.entries.find((x) => x.Id === 'fi2')!), Id: id, StreamID: `st-${id}`, parent, Name: `${id}.txt`, FileName: `${id}.txt`, CreationDate: this.now.toISOString(), ...set });
    this.touch(parent);
    return `st-${id}`;
  }
  newVersion(id: string): string {
    const x = this.data.entries.find((e) => e.Id === id)!;
    this.data.old.push({ ...x });
    Object.assign(x, { Id: `${id}x`, CreationDate: this.now.toISOString(), HasMultipleVersions: true });
    this.touch(x.parent);
    return x.StreamID;
  }
  drop(id: string): string {
    const i = this.data.entries.findIndex((e) => e.Id === id);
    const [x] = this.data.entries.splice(i, 1);
    this.data.bin.push(x);
    if (this.tellsDeletions) this.touch(x.parent);
    return x.StreamID ?? x.Id;
  }

  private feed(r: FakeRequest, all: readonly Row[]): FakeAnswer {
    const skip = Number(r.query.$skip ?? 0);
    const size = this.real ? Math.min(Number(r.query.$top ?? 20), 1000) : 2;
    return answerJson({ 'odata.metadata': `https://${HOST}/sf/v3/$metadata#Items`, 'odata.count': all.length, value: all.slice(skip, skip + size).map(({ parent: _p, ...x }) => x) });
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.at === 'garden.sharefile.com/oauth/token') {
      const good = r.form.client_id === 'made-up-id' && r.form.client_secret === 'made-up-secret-1' && r.form.grant_type === 'refresh_token' && r.form.refresh_token === 'refresh-1';
      return good ? answerJson({ access_token: 'sharefile-token-1', refresh_token: 'refresh-1', token_type: 'bearer', subdomain: 'garden', apicp: 'sharefile.com', expires_in: 28800 }) : answerJson({ error: 'invalid_client' }, 401);
    }
    if (r.url.host !== HOST || r.method !== 'GET') return answerJson({}, 500);
    if (r.headers.authorization !== 'Bearer sharefile-token-1') return answerJson({ code: 'Unauthorized' }, 401);
    if (r.path === '/sf/v3/Accounts') return answerJson({ Id: 'a0000001-garden', CompanyName: 'Garden Example', Subdomain: 'garden' });
    const [, id, what] = /^\/sf\/v3\/Items\(([^)]+)\)(?:\/(\w+))?$/.exec(r.path) ?? [];
    if (this.status.has(`${id} ${what}`)) return answerJson({ code: 'Forbidden' }, this.status.get(`${id} ${what}`));
    if (this.status.has(id)) return answerJson({ code: 'Forbidden', message: { lang: 'en-US', value: 'No.' } }, this.status.get(id));
    this.before?.(r);
    const find = (k: string) => [...this.data.entries, ...this.data.old].find((x) => x.Id === k);
    if (what === 'Children') {
      const gone = this.data.bin.some((x) => x.Id === id);
      if (gone && r.query.includeDeleted !== 'true') return answerJson({}, 404);
      return this.feed(r, this.data.entries.filter((x) => x.parent === id));
    }
    if (what === 'DeletedChildren') return this.feed(r, this.data.bin.filter((x) => x.parent === id));
    if (what === 'Stream') return this.feed(r, [...this.data.entries, ...this.data.old].filter((x) => x.StreamID === id && !this.data.bin.some((b) => b.Id === x.parent || b.StreamID === id)));
    if (what === 'Download') return find(id) ? answerFile(`made-up content of ${id}`, 'application/octet-stream') : answerJson({}, 404);
    return id === 'home' ? answerJson(find('fohome')) : id === 'box' ? answerJson(find('fobox') ?? {}, find('fobox') ? 200 : 404) : answerJson(find(id) ?? {}, find(id) ? 200 : 404);
  }
}

/** 60 folders more, and 260 files more in two of them. */
function large(folders = 60, files = 260): ShareFile {
  const w = new ShareFile();
  w.real = true;
  w.now = new Date('2026-02-20T10:00:00Z');
  for (let i = 0; i < folders; i++) w.data.entries.push({ ...structuredClone(w.data.entries.find((x) => x.Id === 'fo3')!), Id: `many-${i}`, Name: `Folder ${i}` });
  for (let i = 0; i < files; i++) w.file(i % 4 ? 'fo2' : 'fo1');
  return w;
}

const spec: ConnectorSpec<ShareFile> = {
  connector,
  fields: { address: 'https://garden.sharefile.com/home/shared', clientId: 'made-up-id', clientSecret: 'made-up-secret-1' },
  keep: { 'sign-in': JSON.stringify({ refresh: 'refresh-1' }) },
  world: () => new ShareFile(),
  items: ['st1', 'st1', 'st2', 'st3', 'st4', 'no1', 'ln1'],
  addNew: (w) => w.file(),
  edit: (w) => w.newVersion('fi3'),
  remove: (w) => w.drop('fi3'),
  attachment: { item: 'st3', name: 'drawing.png', data: 'made-up content of fi3' },
  real: () => ({ world: large(), items: 260 + 7 }),
  look: (items) => {
    expect(items.get('st1')).toMatchObject({ kind: 'file', account: 'a0000001-garden', title: 'offer.pdf', text: 'For Kim', sender: { name: 'Pat Example' }, conversation: { id: 'fo1', name: '/Shared Folders/Garden' } });
    expect(items.get('no1')).toMatchObject({ text: 'Water the plants.', extra: { type: 'Note' } });
    expect(items.get('ln1')!.text).toBe('https://www.example.com/');
  },
};
describeConnector(import.meta.dirname, spec);

describeBadFile('a file', spec, { is: (r) => r.path.endsWith('Items(fi3)/Download'), item: 'st3', name: 'drawing.png', data: 'made-up content of fi3' });

async function begin(set?: (w: ShareFile) => void, fields: Record<string, string> = {}) {
  const world = new ShareFile();
  set?.(world);
  const b = new Bench({ ...spec, fields: { ...spec.fields, ...fields } }, world);
  const { id } = await b.connect();
  const of = (sourceId: string) => b.items().filter((i) => i.sourceId === sourceId).sort((x, y) => x.versionNumber - y.versionNumber);
  return { b, id, world, of };
}

it('copies all versions, the oldest first, and only new ones later', async () => {
  const { b, id, world, of } = await begin();
  await b.runToEnd(id);
  const files = (s: string) => of(s).map((i) => b.file(i, i.files[1].name)?.toString());
  expect(files('st1')).toEqual(['made-up content of fi1a', 'made-up content of fi1b']);
  b.pass(3_600_000);
  world.newVersion('fi1b');
  world.newVersion('fi1bx');
  b.pass(60_000);
  await b.runToEnd(id);
  expect(files('st1')).toEqual(['made-up content of fi1a', 'made-up content of fi1b', 'made-up content of fi1bx', 'made-up content of fi1bxx']);
});

it('reads only the folders that changed, and all of them once a day', async () => {
  const { b, id, world, of } = await begin();
  world.tellsDeletions = false;
  await b.runToEnd(id);
  b.requests.length = 0;
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(b.requests.filter((r) => r.includes('/Children')).every((r) => r.includes('allshared') || r.includes('fohome'))).toBe(true);
  world.drop('fi3');
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(of('st3')).toHaveLength(1);
  b.pass(23 * 3_600_000);
  await b.runToEnd(id);
  expect(of('st3').map((i) => i.kind)).toEqual(['file', 'deletion']);
});

it('notes the files of a deleted folder, and doesn\'t take a deleted version for a deleted file', async () => {
  const { b, id, world, of } = await begin();
  await b.runToEnd(id);
  b.pass(3_600_000);
  world.drop('fo2');
  world.data.bin.push(world.data.old[0]);
  world.data.old.length = 0;
  world.touch('fo1');
  const stillThere = world.answer.bind(world);
  world.answer = (r) => (r.path.endsWith('Items(st1)/Stream') ? answerJson({ 'odata.count': 1, value: [{ Id: 'fi1b' }] }) : stillThere(r));
  b.pass(60_000);
  await b.runToEnd(id);
  expect(of('st3').at(-1)!.kind).toBe('deletion');
  expect(of('ln1').at(-1)!.kind).toBe('deletion');
  expect(of('st1').map((i) => i.kind)).toEqual(['file', 'file']);
});

it('copies everything else when very many folders have a fault, and comes to an end', async () => {
  const { b, id, world } = await begin((w) => {
    Object.assign(w, large(80, 40));
    for (let i = 0; i < 80; i++) w.status.set(`many-${i}`, 503);
  });
  // The failing folders alone take longer than one run.
  const first = await b.run(id);
  expect(first.state).toBe('more');
  expect((await b.runToEnd(id, undefined, 5)).runs).toBeLessThanOrEqual(5);
  expect(b.items()).toHaveLength(47);
  expect((await b.connection(id)).partError?.kind).toBe('service');
  for (let i = 0; i < 3; i++) {
    b.pass(3_600_000);
    await b.runToEnd(id, undefined, 4);
  }
  // After three failures they wait for the next day, and that is told.
  b.pass(3_600_000);
  b.requests.length = 0;
  await b.runToEnd(id, undefined, 1);
  expect(b.requests.length).toBeLessThan(20);
  expect((await b.connection(id)).partError?.message).toContain('80 folders');
  world.status.clear();
  b.pass(25 * 3_600_000);
  await b.runToEnd(id);
  expect((await b.connection(id)).partError).toBeUndefined();
}, 60_000);

it('writes down every file that was deleted, however long the list is', async () => {
  const { b, id, world } = await begin();
  for (let i = 0; i < 5; i++) world.file();
  await b.runToEnd(id);
  b.pass(3_600_000);
  for (let i = 1; i <= 5; i++) world.drop(`new${i}`);
  b.pass(60_000);
  await b.runToEnd(id);
  expect(b.items().filter((i) => i.kind === 'deletion')).toHaveLength(5);

  // A list that gives the same entries whatever page is asked for comes to an end too.
  const c = await begin();
  await c.b.runToEnd(c.id);
  c.b.pass(3_600_000);
  c.world.drop('fi3');
  c.b.disturb = (r) => (r.path.endsWith('/DeletedChildren') ? answerJson({ value: c.world.data.bin }) : undefined);
  c.b.pass(60_000);
  await c.b.runToEnd(c.id);
  expect(c.of('st3').map((i) => i.kind)).toEqual(['file', 'deletion']);
});

it('can always save its place, with very many folders and files that wait', async () => {
  const { b, id } = await begin((w) => {
    Object.assign(w, large(12_500, 390));
    for (let i = 1; i <= 390; i++) w.status.set(`new${i} Download`, 403);
  });
  b.requestMs = 1;
  await b.runToEnd(id, undefined, 20);
  expect(b.items().length).toBeGreaterThan(390);
  b.pass(3_600_000);
  await b.runToEnd(id, undefined, 20);
}, 120_000);

it('makes room in its place for the folders that are still to be read', async () => {
  const { b, id, world } = await begin();
  world.real = true;
  world.now = new Date('2026-02-20T10:00:00Z');
  const one = world.data.entries.find((x) => x.Id === 'fo3')!;
  const folder = (name: string, parent: string) => {
    const Id = `fo${name.padStart(36, '0')}`;
    world.data.entries.push({ ...structuredClone(one), Id, Name: name, parent });
    return Id;
  };
  // As many folders as are remembered, and after them twelve levels with a hundred folders each. The last one is read first.
  let deep = folder('deep', 'fo1');
  const wide = folder('wide', 'fo1');
  for (let i = 0; i < 11_000; i++) folder(`wide-${i}`, wide);
  for (let level = 0; level < 12; level++) {
    for (let i = 0; i < 99; i++) folder(`deep-${level}-${i}`, deep);
    deep = folder(`deep-${level}`, deep);
  }
  const last = world.file(deep);
  b.requestMs = 1;
  await b.runToEnd(id, undefined, 20);
  expect(b.items().some((i) => i.sourceId === last)).toBe(true);
}, 120_000);

it('says in Test that files can be seen but not downloaded', async () => {
  const { b, id } = await begin((w) => w.status.set('fi1b Download', 403));
  expect(await b.test(id)).toMatchObject({ ok: false });
});

it('goes on when a folder or a file is refused, and gets the file later', async () => {
  const { b, id, world, of } = await begin((w) => {
    w.status.set('fo2', 403);
    w.status.set('fi2', 403);
  });
  const r = await b.run(id);
  expect(r).toMatchObject({ state: 'done', parts: 2 });
  expect((await b.connection(id)).partError?.message).toMatch(/^A folder: ShareFile doesn't let the person who signed in open this/);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(['no1', 'st1', 'st1', 'st2', 'st4']);
  world.status.clear();
  b.pass(25 * 3_600_000);
  expect((await b.run(id)).state).toBe('done');
  expect(of('st3')).toHaveLength(1);
  expect(of('st2').map((i) => i.files.length)).toEqual([1, 2]);
});

it('misses nothing for good when files are deleted between two pages', async () => {
  const { b, id, world } = await begin();
  let once = true;
  world.before = (r) => {
    if (once && r.path.includes('Items(fo1)') && r.query.$skip) {
      once = false;
      world.drop('fi1b');
    }
  };
  await b.runToEnd(id);
  b.pass(3_600_000);
  await b.runToEnd(id);
  b.pass(24 * 3_600_000);
  await b.runToEnd(id);
  expect(new Set(b.items().map((i) => i.sourceId))).toEqual(new Set(spec.items));
});

it('leaves out the personal folder and notes a file that is too large', async () => {
  const { b, id, of } = await begin((w) => void (w.data.entries.find((x) => x.Id === 'fi3')!.FileSizeBytes = 5 * 1024 * 1024), { home: 'no', largest: '4' });
  await b.runToEnd(id);
  expect(of('st4')).toHaveLength(0);
  expect(b.requests.some((r) => /Items\((home|box)\)/.test(r))).toBe(false);
  expect(of('st3')[0]).toMatchObject({ missing: [{ name: 'drawing.png', reason: 'This file is larger than the limit of 4 MB of this connection.' }], files: [{ name: 'details.json' }] });
});

it('takes only addresses of ShareFile', () => {
  const field = connector.fields.find((f) => f.id === 'address')!;
  const signIn = connector.signIn as (f: (id: string) => string) => { authorizeUrl: string; tokenUrl: string };
  expect(field.check!('garden.example.com')).toContain('garden.sharefile.com');
  expect(field.check!('https://garden.sharefile.eu/dashboard')).toBeUndefined();
  expect(signIn(() => 'garden.sharefile.eu')).toMatchObject({ authorizeUrl: 'https://secure.sharefile.eu/oauth/authorize', tokenUrl: 'https://garden.sharefile.eu/oauth/token' });
});

it('copies the File Box too', async () => {
  const { b, id, of } = await begin((w) => {
    w.now = new Date('2026-02-20T10:00:00Z');
    w.data.entries.push({ ...structuredClone(w.data.entries.find((x) => x.Id === 'fohome')!), Id: 'fobox', Name: 'File Box' });
    w.file('fobox');
  });
  await b.runToEnd(id);
  expect(b.file(of('st-new1')[0], 'new1.txt')?.toString()).toBe('made-up content of new1');
  expect(of('st4')).toHaveLength(1);
});
