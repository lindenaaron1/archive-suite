import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { appValues, graphError, microsoft, realSize } from '../_shared/microsoft.test-help.js';
import connector, { sitePath } from './index.js';

type Item = Record<string, any> & { id: string; content?: string };

/** A made-up SharePoint with one library, and the empty OneDrive of Pat. Two entries a page. */
class SharePoint implements World {
  now = new Date(0);
  items = fixtureJson<Item[]>(import.meta.dirname, 'items.json');
  log: string[] = this.items.map((i) => i.id);
  /** Changes when all places given before are too old. */
  epoch = 'a';
  blocked = '';
  /** A file that is locked for everybody. */
  locked = '';
  /** The app gets no file at all. */
  refused = false;
  siteName = 'Garden';
  /** Pages as large as at Microsoft. */
  real = false;
  private n = 0;

  private stamp(i: Item): string {
    Object.assign(i, { lastModifiedDateTime: this.now.toISOString(), eTag: `"{${i.id}},${++this.n + 1}"` });
    this.log.push(i.id);
    return i.id;
  }
  add(): string {
    const i = { ...structuredClone(this.items[2]), id: `NEW${++this.n}`, name: `new ${this.n}.txt`, content: `new ${this.n}`, file: { mimeType: 'text/plain', hashes: { quickXorHash: `hash-new-${this.n}` } } };
    this.items.push(i);
    return this.stamp(i);
  }
  change(id: string, set: Partial<Item>): string {
    return this.stamp(Object.assign(this.items.find((i) => i.id === id)!, set));
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    const own = microsoft(r);
    if (own) return own;
    const path = decodeURIComponent(r.path.replace('/v1.0', ''));
    if (path === '/sites/example.sharepoint.com:/sites/garden') return answerJson({ id: 'example.sharepoint.com,1,2', displayName: this.siteName, webUrl: 'https://example.sharepoint.com/sites/garden' });
    if (path === '/sites/example.sharepoint.com,1,2/drives') return answerJson({ value: [{ id: 'drive-1', name: 'Documents' }] });
    if (path === '/users/pat@example.com/drive') return answerJson({ id: 'drive-pat' });
    if (path === '/drives/drive-1') return answerJson({ id: 'drive-1' });
    const one = /^\/drives\/drive-1\/items\/(\w+)$/.exec(path);
    if (one) return answerJson(this.items.find((i) => i.id === one[1])!);
    const c = /^\/drives\/drive-1\/items\/(\w+)\/content$/.exec(path);
    if (c) {
      if (this.refused) return graphError(403, 'accessDenied');
      if (c[1] === this.blocked) return graphError(403, 'accessDenied', 'malwareDetected');
      if (c[1] === this.locked) return graphError(423, 'resourceLocked');
      return answerFile(this.items.find((i) => i.id === c[1])!.content!, 'application/octet-stream');
    }
    const d = /^\/drives\/(drive-1|drive-pat)\/root\/delta$/.exec(path);
    if (!d) return undefined;
    const link = (name: string, token: string) => ({ [`@odata.${name}`]: `https://graph.microsoft.com/v1.0/drives/${d[1]}/root/delta?token=${this.epoch}${token}` });
    if (r.query.token === 'latest') return answerJson({ value: [], ...link('deltaLink', `${this.log.length}`) });
    const from = Number(r.query.token?.slice(1) ?? 0);
    if (r.query.token && r.query.token[0] !== this.epoch) return graphError(410, 'resyncRequired');
    const log = d[1] === 'drive-1' ? this.log : [];
    const size = this.real ? realSize(r, 200, 200) : 2;
    const value = log.slice(from, from + size).map((id) => {
      const { content: _c, ...i } = this.items.find((x) => x.id === id)!;
      return i.deleted ? { id, deleted: i.deleted, eTag: i.eTag } : { ...i, ...(i.file ? { '@microsoft.graph.downloadUrl': 'https://example.sharepoint.com/download?tempauth=hidden' } : {}) };
    });
    return answerJson({ value, ...(from + size < log.length ? link('nextLink', String(from + size)) : link('deltaLink', String(log.length))) });
  }
}

const spec: ConnectorSpec<SharePoint> = {
  connector,
  fields: { ...appValues, sites: 'https://example.sharepoint.com/sites/garden/Shared%20Documents/Forms/AllItems.aspx', owners: 'pat@example.com' },
  world: () => new SharePoint(),
  items: ['FILE1', 'FILE2', 'FILE3'],
  addNew: (w) => w.add(),
  real: () => {
    const world = new SharePoint();
    world.real = true;
    for (let i = 0; i < 320; i++) {
      const id = `BIG${i}`;
      world.items.push({ ...structuredClone(world.items[2]), id, name: `${id}.txt`, content: id, file: { mimeType: 'text/plain', hashes: { quickXorHash: id } } });
      world.log.push(id);
    }
    return { world, items: 323 };
  },
  edit: (w) => w.change('FILE1', { content: 'the new plan', size: 12, file: { mimeType: 'text/plain', hashes: { quickXorHash: 'hash-1b' } } }),
  remove: (w) => w.change('FILE2', { deleted: { state: 'deleted' } }),
  attachment: { item: 'FILE1', name: 'plan.txt', data: 'the plan' },
  look: (items) => {
    expect(items.get('FILE1')).toMatchObject({ kind: 'file', account: 'drive-1', conversation: { name: 'Garden / Documents' }, title: 'plan.txt', sender: { name: 'Pat Example' }, sentAt: '2026-02-01T09:00:00.000Z' });
    expect(items.get('FILE3')).toMatchObject({ title: 'film.mp4', extra: { tooLarge: true, bytes: 9000000000 }, files: [{ name: 'file.json' }] });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async () => {
  const w = new SharePoint();
  const b = new Bench(spec, w);
  const k = await b.connect();
  return { b, k, w };
};

it('finds the site behind any address of it', () => {
  expect(sitePath('https://example.sharepoint.com/sites/garden')).toBe('/sites/example.sharepoint.com:/sites/garden');
  expect(sitePath('https://example.sharepoint.com/teams/north/SitePages/Home.aspx')).toBe('/sites/example.sharepoint.com:/teams/north');
  expect(sitePath('https://example.sharepoint.com/')).toBe('/sites/example.sharepoint.com');
  expect(() => sitePath('garden')).toThrow(/address of a site/);
});

it('takes sharing or moving a file for nothing new, and a new name for a new version', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  w.change('FILE1', { parentReference: { driveId: 'drive-1', id: 'ROOT' }, shared: { scope: 'users' } });
  expect((await b.runToEnd(k.id)).stored).toBe(0);
  b.pass(3_600_000);
  w.change('FILE1', { name: 'plan 2.txt' });
  expect((await b.runToEnd(k.id)).stored).toBe(1);
});

it('compares the library again when the place is too old, without fetching known files', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  const fresh = w.add();
  w.epoch = 'b';
  b.pass(3_600_000);
  b.requests.length = 0;
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...spec.items, fresh].sort());
  expect(b.requests.filter((r) => r.endsWith('/content'))).toHaveLength(1);
});

it('notes a file that Microsoft holds back, goes on, and keeps no download address', async () => {
  const { b, k, w } = await begin();
  w.blocked = 'FILE1';
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(3);
  expect(b.items().find((i) => i.sourceId === 'FILE1')).toMatchObject({ title: 'plan.txt', missing: [{ name: 'plan.txt', reason: expect.stringContaining('malware') }] });
  expect(b.everythingWritten()).not.toContain('tempauth');
});

it('goes on behind a file that is locked, and fetches it later', async () => {
  const { b, k, w } = await begin();
  w.locked = 'FILE1';
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(spec.items);
  expect(b.items().find((i) => i.sourceId === 'FILE1')!.missing).toHaveLength(1);
  w.locked = '';
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  const whole = b.items().find((i) => i.completes)!;
  expect(Buffer.from(b.file(whole, 'plan.txt')!).toString()).toBe('the plan');
});

it('goes on when hundreds of files are refused one by one', async () => {
  const { b, k, w } = await begin();
  w.real = true;
  w.refused = true;
  for (let i = 0; i < 450; i++) w.add();
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length + 450);
}, 60_000);

it('copies nothing again when the site gets another name, and still sees deletions', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  w.siteName = 'Garden club';
  w.epoch = 'b';
  b.pass(3_600_000);
  expect((await b.runToEnd(k.id)).stored).toBe(0);
  w.change('FILE2', { deleted: { state: 'deleted' } });
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.kind === 'deletion').map((i) => i.sourceId)).toEqual(['FILE2']);
});

it('goes on without a site that is unknown, and names it', async () => {
  const w = new SharePoint();
  const b = new Bench(spec, w);
  const k = await b.connect({ ...spec.fields, sites: `https://example.sharepoint.com/sites/lost\n${spec.fields.sites}` });
  b.disturb = (r) => (decodeURIComponent(r.path).endsWith('/sites/lost') ? graphError(404, 'itemNotFound') : undefined);
  expect(await b.test(k.id)).toMatchObject({ ok: false, message: expect.stringContaining('sites/lost') });
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(3);
  expect((await b.connection(k.id)).partError?.part).toContain('sites/lost');
});

it('fetches a file only when its turn to be stored has come', async () => {
  const { b, k, w } = await begin();
  // Deleted between the list and the download: noted, and the others are copied.
  b.disturb = (r) => (r.path.endsWith('/items/FILE1/content') ? graphError(404, 'itemNotFound') : undefined);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(3);
  b.disturb = undefined;
  w.change('FILE1', { deleted: { state: 'deleted' } });
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === 'FILE1').map((i) => i.kind).sort()).toEqual(['deletion', 'file']);
});
