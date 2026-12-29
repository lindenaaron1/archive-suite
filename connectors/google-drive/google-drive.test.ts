import { expect, it } from 'vitest';
import { changeConnection } from '../../core/connections.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { googleAsks, googleError, KEY } from '../_shared/google.test-help.js';
import connector, { folderId, SCOPE } from './index.js';

type File = Record<string, any> & { id: string; name: string; parents: string[]; content?: string };

/** A made-up Drive of Pat, two entries a page. */
class Drive implements World {
  now = new Date(0);
  files = fixtureJson<File[]>(import.meta.dirname, 'files.json');
  log: Array<{ fileId: string; time: string; removed?: true }> = [];
  oldest = 0;
  /** Pages as large as they are asked for. */
  real = false;
  locked = '';

  private n = 0;
  private seen = '';
  private byId = new Map<string, File>();
  private inside = new Map<string, File[]>();

  /** The files by number and by folder, put in order again after a change. */
  private sort(): void {
    const now = `${this.files.length} ${this.log.length}`;
    if (this.seen === now) return;
    this.seen = now;
    this.byId = new Map(this.files.map((f) => [f.id, f]));
    this.inside = new Map();
    for (const f of this.files) for (const p of f.parents) {
      if (!this.inside.has(p)) this.inside.set(p, []);
      this.inside.get(p)!.push(f);
    }
  }

  change(id: string, set: Partial<File> = {}): string {
    Object.assign(this.files.find((f) => f.id === id)!, set);
    this.log.push({ fileId: id, time: this.now.toISOString() });
    return id;
  }
  add(parent = 'folder-inside-1'): string {
    const id = `file-new-${++this.n}`;
    this.files.push({ ...this.files[3], id, name: `new ${this.n}.txt`, md5Checksum: id, parents: [parent], modifiedTime: this.now.toISOString(), content: `new ${this.n}` });
    return this.change(id);
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    const who = googleAsks(r, [SCOPE]);
    if (typeof who !== 'string') return who;
    if (r.at === 'www.googleapis.com/drive/v3/about' && r.query.fields === 'user(permissionId)') return answerJson({ user: { permissionId: 'pat-1' } });
    if (r.url.host !== 'www.googleapis.com' || r.query.supportsAllDrives !== 'true' && !r.path.endsWith('/export')) return undefined;
    const show = ({ content: _c, ...f }: File) => f;
    if (r.path === '/drive/v3/changes/startPageToken') return answerJson({ startPageToken: String(this.log.length) });
    const from = Number(r.query.pageToken ?? 0);
    const size = this.real ? Math.min(Number(r.query.pageSize), 1000) : 2;
    if (r.path === '/drive/v3/changes') {
      if (from < this.oldest) return googleError(400, 'invalid');
      const part = this.log.slice(from, from + size).map((c) => {
        const file = this.files.find((f) => f.id === c.fileId);
        return { ...c, ...(file && !c.removed ? { removed: false, file: show(file) } : { removed: true }) };
      });
      return answerJson({ changes: part, ...(from + size < this.log.length ? { nextPageToken: String(from + size) } : { newStartPageToken: String(this.log.length) }) });
    }
    if (r.path === '/drive/v3/files') {
      const [, parent, bin] = /^'([\w-]+)' in parents and trashed = (false|true)$/.exec(r.query.q)!;
      const inBin = (f: File): boolean => f.trashed || f.parents.some((p) => this.byId.has(p) && inBin(this.byId.get(p)!));
      this.sort();
      const all = (this.inside.get(parent) ?? []).filter((f) => inBin(f) === (bin === 'true')).map((f) => (inBin(f) ? { ...f, trashed: true } : f));
      return answerJson({ files: all.slice(from, from + size).map(show), ...(from + size < all.length ? { nextPageToken: String(from + size) } : {}) });
    }
    const m = /^\/drive\/v3\/files\/([\w-]+)(\/export)?$/.exec(r.path);
    const f = m && this.files.find((x) => x.id === m[1]);
    if (!m) return undefined;
    if (!f) return googleError(404, 'notFound');
    if (m[2]) return f.mimeType.endsWith('.document') && r.query.mimeType.endsWith('wordprocessingml.document') ? (f.tooLarge ? googleError(403, 'exportSizeLimitExceeded') : answerFile(f.content!, r.query.mimeType)) : googleError(400, 'badRequest');
    if (r.query.alt === 'media' && (this.locked === f.id || this.locked === 'all')) return googleError(403, 'forbidden');
    return r.query.alt === 'media' ? answerFile(f.content!, f.mimeType) : answerJson(show(f));
  }
}

const first = ['file-plan-1', 'file-letter-1', 'file-form-1'];
const spec: ConnectorSpec<Drive> = {
  connector,
  fields: { key: KEY, person: 'Pat@example.com', folders: 'https://drive.google.com/drive/folders/folder-garden-1?usp=sharing' },
  world: () => new Drive(),
  items: first,
  real: () => {
    const world = new Drive();
    world.real = true;
    for (let i = 0; i < 250; i++) {
      world.files.push({ ...world.files[1], id: `real-folder-${i}`, name: `${i}`, parents: ['folder-garden-1'] });
      for (let n = 0; n < 2; n++) world.files.push({ ...world.files[3], id: `real-file-${i}-${n}`, name: `${n}.txt`, md5Checksum: `${i} ${n}`, parents: [`real-folder-${i}`] });
    }
    for (let i = 0; i < 300; i++) world.files.push({ ...world.files[3], id: `real-file-${i}`, name: `${i}.txt`, md5Checksum: `m${i}`, parents: ['folder-inside-1'] });
    return { world, items: 803 };
  },
  addNew: (w) => w.add(),
  edit: (w) => w.change('file-plan-1', { content: 'the new plan', md5Checksum: 'md5-2', modifiedTime: w.now.toISOString() }),
  remove: (w) => w.change('file-plan-1', { trashed: true }),
  attachment: { item: 'file-plan-1', name: 'plan.txt', data: 'the plan' },
  look: (items) => {
    expect(items.get('file-plan-1')).toMatchObject({ kind: 'file', account: 'pat-1', extra: { person: 'pat@example.com' }, sender: { address: 'pat@example.com' }, title: 'plan.txt' });
    expect(items.get('file-letter-1')).toMatchObject({ sender: { name: 'Kim Example' }, files: [{ name: 'file.json' }, { name: 'Letter.docx' }] });
    expect(items.get('file-form-1')).toMatchObject({ files: [{ name: 'file.json' }], extra: { withoutFile: 'Google gives no file for a form.' } });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async () => {
  const w = new Drive();
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  return { b, k, w };
};

it('copies nothing from other folders, and all of a folder that is moved into a chosen one', async () => {
  const { b, k, w } = await begin();
  w.change('file-diary-1', { md5Checksum: 'md5-10' });
  expect((await b.runToEnd(k.id)).stored).toBe(0);
  b.pass(3_600_000);
  w.change('folder-private-1', { parents: ['folder-inside-1'] });
  expect((await b.runToEnd(k.id)).stored).toBe(1);
  expect(b.items().map((i) => i.sourceId)).toContain('file-diary-1');
});

it('walks the folders again when the place is too old, without fetching known files', async () => {
  const { b, k, w } = await begin();
  const id = w.add();
  w.oldest = 1;
  b.requests.length = 0;
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...first, id].sort());
  expect(b.requests.filter((r) => r.includes('alt=media'))).toHaveLength(1);
});

it('notes a document that is too large to be saved, and goes on', async () => {
  const { b, k, w } = await begin();
  w.change('file-letter-1', { tooLarge: true, modifiedTime: b.deps.now().toISOString() });
  await b.runToEnd(k.id);
  expect(JSON.stringify(b.items().find((i) => i.sourceId === 'file-letter-1' && i.versionNumber === 2))).toMatch(/only up to 10 MB/);
});

it('notes the deletion of every file when their folder goes into the bin', async () => {
  const { b, k, w } = await begin();
  const deleted = () => b.items().filter((i) => i.kind === 'deletion').map((i) => i.sourceId).sort();
  w.change('folder-private-1', { trashed: true });
  w.change('folder-inside-1', { trashed: true });
  await b.runToEnd(k.id);
  expect(deleted()).toEqual(['file-letter-1']);
  b.pass(3_600_000);
  w.change('folder-garden-1', { trashed: true });
  await b.runToEnd(k.id);
  expect(deleted()).toEqual([...first].sort());
});

it('copies the others when one file is refused, and that one later', async () => {
  const w = new Drive();
  w.locked = 'file-plan-1';
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...first].sort());
  w.locked = '';
  b.pass(2 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === 'file-plan-1').some((i) => i.files.some((f) => f.name === 'plan.txt'))).toBe(true);
});

it('goes on when hundreds of files are refused one by one', async () => {
  const w = new Drive();
  w.real = true;
  w.locked = 'all';
  for (let i = 0; i < 450; i++) w.files.push({ ...w.files[3], id: `refused-${i}`, name: `${i}.txt`, md5Checksum: `r${i}`, parents: ['folder-inside-1'] });
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(first.length + 450);
}, 60_000);

it('reads a folder that is added to the list later, and tells about one that can\'t be seen', async () => {
  const { b, k, w } = await begin();
  await changeConnection(b.deps, b.entry, k, { fields: { ...spec.fields, folders: `${spec.fields.folders}\nfolder-private-1\nfolder-unknown-1` } });
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toContain('file-diary-1');
  expect((await b.connection(k.id)).partError).toMatchObject({ kind: 'setup', message: expect.stringMatching(/can't see the folder folder-unknown-1/) });
});

it('keeps the list of open folders short in a drive with very many folders', async () => {
  const w = new Drive();
  w.real = true;
  for (let i = 0; i < 9000; i++) w.files.push({ ...w.files[1], id: `one-of-very-many-folders-${String(i).padStart(8, '0')}`, name: `${i}`, parents: ['folder-garden-1'] });
  const b = new Bench(spec, w);
  b.requestMs = 1;
  const k = await b.connect();
  let most = 0;
  const put = b.table.put.bind(b.table);
  b.table.put = async (row) => {
    if (row.sk === 'CURSOR') most = Math.max(most, JSON.stringify(row).length);
    return put(row);
  };
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(3);
  expect(most).toBeLessThan(150_000);
}, 120_000);

it('takes the number out of any address of a folder', () => {
  expect(folderId('https://drive.google.com/drive/u/0/folders/1AbCdEfGhIjKlMn?usp=sharing')).toBe('1AbCdEfGhIjKlMn');
  expect(folderId('My Drive')).toBe('root');
  expect(() => folderId('Garden')).toThrow(/address of a folder/);
});

it('notes a video made in Google Vids with the true reason', async () => {
  const w = new Drive();
  w.files.push({ ...w.files[3], id: 'file-vid-1', name: 'Garden film', mimeType: 'application/vnd.google-apps.vid', md5Checksum: undefined });
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items().find((i) => i.sourceId === 'file-vid-1')?.extra).toMatchObject({ withoutFile: 'This connection can\'t fetch videos made in Google Vids yet.' });
});
