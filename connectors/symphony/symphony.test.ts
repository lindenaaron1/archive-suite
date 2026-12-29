import { generateKeyPairSync, verify } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';
import * as openpgp from 'openpgp';
import { expect, it } from 'vitest';
import { changeConnection } from '../../core/connections.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector from './index.js';

type Row = Record<string, any>;
const POD = 'garden.symphony.com';
const STORE = 'storage.googleapis.com';

const signer = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const pgp = await openpgp.generateKey({ userIDs: [{ name: 'Garden Example' }], passphrase: 'made-up-passphrase', format: 'armored' });
const older = await openpgp.generateKey({ userIDs: [{ name: 'Garden Example' }], format: 'armored' });
const lock = async (data: Uint8Array, key = pgp.publicKey) =>
  Buffer.from((await openpgp.encrypt({ message: await openpgp.createMessage({ binary: Uint8Array.from(data) }), encryptionKeys: await openpgp.readKey({ armoredKey: key }), format: 'binary' })) as Uint8Array);

/** A small ZIP file. */
function zip(files: Record<string, string | Buffer>): Buffer {
  const parts: Buffer[] = [];
  const list: Buffer[] = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const packed = deflateRawSync(data);
    const n = Buffer.from(name);
    const both = Buffer.alloc(26);
    both.writeUInt16LE(20, 0);
    both.writeUInt16LE(8, 4);
    both.writeUInt32LE(crc32(data), 10);
    both.writeUInt32LE(packed.length, 14);
    both.writeUInt32LE(data.length, 18);
    both.writeUInt16LE(n.length, 22);
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), both, n, packed);
    const more = Buffer.alloc(14);
    more.writeUInt32LE(at, 10);
    list.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), both, more, n);
    at += 30 + n.length + packed.length;
  }
  const names = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(names.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, names, end]);
}

const mail = (id: string, from: string, text: string, day: string) =>
  [`From: ${from} <${from.toLowerCase()}@example.com>`, 'To: Kim <kim@example.com>', 'Subject: Garden room', `Message-ID: <${id}@example.com>`, `Date: ${day}`, 'Content-Type: text/plain; charset=utf-8', '', text, ''].join('\r\n');
const XML = '<?xml version="1.0"?><messages><message><from>Pat</from><text>The roses &amp; the hedge</text></message><message><from>Kim</from><text><![CDATA[<b>Fine</b>]]></text></message></messages>';

const inside: Record<string, Buffer> = {
  'file-1': zip({ 'export/messages.xml': XML, 'export/attachments/plan.png': 'made-up picture' }),
  'file-2': zip({ 'one.eml': mail('m1', 'Pat', 'When do we plant?', 'Fri, 27 Feb 2026 09:00:00 +0000'), 'two.eml': mail('m2', 'Kim', 'On Monday.', 'Fri, 27 Feb 2026 09:05:00 +0000') }),
  'file-3': zip({ 'three.eml': mail('m3', 'Pat', 'All planted.', 'Sun, 01 Mar 2026 15:00:00 +0000') }),
};
const locked: Record<string, Buffer> = {};
for (const [id, data] of Object.entries(inside)) locked[id] = await lock(data);

/** A made-up Symphony. Two files a page, however many are asked for. */
class Symphony implements World {
  now = new Date(0);
  files: Row[] = fixtureJson<Row[]>(import.meta.dirname, 'files.json').map((f) => ({ ...f, size: locked[f.id].length }));
  data: Record<string, Buffer> = { ...locked };
  role = true;
  /** Does the list say how many there are? */
  counts = true;
  /** Some services lead on to the address at once, others only name it. */
  leadsOn = false;
  store?: (id: string) => FakeAnswer | undefined;
  before?: (r: FakeRequest) => void;
  signIns = 0;
  /** Pages as long as they are asked for, as at Symphony. */
  real = false;

  add(id: string, data: Buffer, set: Row = {}): string {
    this.data[id] = data;
    this.files.push({ ...fixtureJson<Row[]>(import.meta.dirname, 'files.json')[1], id, name: `e_1001_${id}.zip.pgp`, integrityHash: `hash of ${id}`, size: data.length, uploadTime: new Date(this.now.getTime() - 60_000).toISOString(), ...set });
    return id;
  }

  private signed(token: string): boolean {
    const [head, claims, signature] = token.split('.');
    const read = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString()) as Row;
    const left = read(claims).exp - this.now.getTime() / 1000;
    return read(head).alg === 'RS512' && read(claims).sub === 'archive' && left > 0 && left <= 300 && verify('sha512', Buffer.from(`${head}.${claims}`), signer.publicKey, Buffer.from(signature, 'base64url'));
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.at === `${POD}/login/pubkey/authenticate`) {
      this.signIns += 1;
      return this.signed((r.json as Row).token) ? answerJson({ name: 'sessionToken', token: 'made-up-session' }) : answerJson({ code: 401 }, 401);
    }
    if (r.at === `${POD}/login/idm/tokens`) {
      if (r.headers.sessiontoken !== 'made-up-session' || r.query.scope !== 'sym-files' || r.method !== 'POST') return answerJson({}, 401);
      return answerJson({ token_type: 'Bearer', expires_in: 3600, access_token: 'made-up-files-token' });
    }
    if (r.url.host === STORE) {
      // This address knows no keys and wants none.
      if (r.headers.authorization || r.headers.sessiontoken) return answerJson({}, 400);
      const id = r.path.split('/').at(-1)!;
      return this.store?.(id) ?? answerFile(this.data[id], 'application/octet-stream');
    }
    if (r.url.host !== POD || r.method !== 'GET') return answerJson({}, 500);
    if (r.headers.authorization !== 'Bearer made-up-files-token') return answerJson({}, 401);
    if (!this.role) return answerJson({ message: 'Forbidden' }, 403);
    if (r.query.type !== 'ContentExport') return answerJson({}, 400);
    this.before?.(r);
    if (r.path === '/files/v1/') {
      if (Number(r.query.pageSize) > 100 || r.query.sortBy !== 'uploadTime') return answerJson({}, 400);
      const from = Date.parse(String(r.query['upload-after'] ?? '2000-01-01T00:00:00Z'));
      const all = this.files.filter((f) => Date.parse(f.uploadTime) > from).sort((a, b) => Date.parse(a.uploadTime) - Date.parse(b.uploadTime));
      if (r.query.sortOrder === 'desc') all.reverse();
      const page = Number(r.query.page ?? 1);
      const size = this.real ? Number(r.query.pageSize) : 2;
      return answerJson(all.slice((page - 1) * size, page * size), 200, this.counts ? { 'x-total-count': String(all.length) } : {});
    }
    const [, id, more] = /^\/files\/v1\/([^/]+)(\/metadata)?$/.exec(r.path) ?? [];
    const file = this.files.find((f) => f.id === id);
    if (!file) return answerJson({ message: 'File not found' }, 404);
    if (more) return answerJson(file);
    if (this.leadsOn) return answerFile(this.data[id], 'application/octet-stream');
    return answerJson({ message: 'Redirecting to signed URL for download.', signedUrl: `https://${STORE}/garden/${id}?X-Goog-Expires=300` });
  }
}

/** 130 export files. */
function large(files = 130): Symphony {
  const w = new Symphony();
  w.real = true;
  const [file] = w.files;
  w.files = Array.from({ length: files }, (_x, i) => ({ ...file, id: `many-${i}`, name: `many-${i}.zip.pgp`, integrityHash: `hash of ${i}`, size: locked.small.length, uploadTime: new Date(Date.parse('2026-02-20T00:00:00Z') + i * 60_000).toISOString() }));
  for (const f of w.files) w.data[f.id] = locked.small;
  return w;
}

const spec: ConnectorSpec<Symphony> = {
  connector,
  fields: { address: 'https://garden.symphony.com/client/', user: 'archive', privateKey: signer.privateKey, pgpKey: pgp.privateKey, pgpPassphrase: 'made-up-passphrase' },
  world: () => new Symphony(),
  items: ['file-1 1 export/messages.xml', 'file-1 2 export/attachments/plan.png', 'file-1', '<m1@example.com> pat@example.com', '<m2@example.com> kim@example.com', 'file-2', '<m3@example.com> pat@example.com', 'file-3'],
  // An export of a day without a message.
  addNew: (w) => w.add('empty', locked.empty),
  edit: { none: 'an export file never changes' },
  remove: { none: 'an export file that is gone says nothing about its messages' },
  attachment: { item: 'file-2', name: 'e_1001_CD-2026-02-27_GD-2026-02-28_1772236800000.zip.pgp', data: locked['file-2'] },
  real: () => ({ world: large(), items: 260 }),
  look: (items) => {
    expect(items.get('file-2')).toMatchObject({ kind: 'file', account: POD, sentAt: '2026-02-28T01:00:00.000Z', extra: { format: 'EML', job: 'SCHEDULED', lockedWithKey: 'key_123' } });
    expect(items.get('<m1@example.com> pat@example.com')).toMatchObject({ kind: 'message', text: 'When do we plant?', title: 'Garden room', sender: { address: 'pat@example.com' } });
    expect(items.get('<m1@example.com> pat@example.com')!.direction).toBeUndefined();
    expect(items.get('file-1 1 export/messages.xml')).toMatchObject({ kind: 'file', title: 'messages.xml', text: expect.stringMatching(/^Pat\nThe roses & the hedge\n+Kim\nFine$/) });
    expect(items.get('file-1 2 export/attachments/plan.png')!.files.at(-1)).toMatchObject({ name: 'plan.png' });
  },
};
locked.empty = await lock(zip({}));
locked.small = await lock(zip({ 'messages.xml': XML }));
describeConnector(import.meta.dirname, spec);
describeBadFile('an export file', spec, { is: (r) => r.at === `${STORE}/garden/file-2`, items: spec.items.filter((i) => !/<m[12]@/.test(i)), item: 'file-2', name: 'e_1001_CD-2026-02-27_GD-2026-02-28_1772236800000.zip.pgp', data: locked['file-2'] });

async function begin(set?: (w: Symphony) => void, fields: Record<string, string> = {}) {
  const world = new Symphony();
  set?.(world);
  const b = new Bench({ ...spec, fields: { ...spec.fields, ...fields } }, world);
  const { id } = await b.connect();
  const ids = () => b.items().map((i) => i.sourceId).sort();
  return { b, id, world, ids };
}
const all = [...spec.items].sort();
const filesOnly = ['file-1', 'file-2', 'file-3'];

it('reads every page also when the list doesn\'t say how many there are, and when files share one moment', async () => {
  const { b, id, ids } = await begin((w) => {
    w.counts = false;
    for (const f of w.files) f.uploadTime = '2026-03-02T01:00:00Z';
  });
  await b.runToEnd(id);
  expect(ids()).toEqual(all);
});

it('misses no file when old ones are deleted between two pages', async () => {
  const { b, id, world, ids } = await begin();
  let lists = 0;
  world.before = (r) => {
    if (r.path === '/files/v1/' && ++lists === 2) world.files.shift();
  };
  await b.runToEnd(id);
  expect(ids()).toEqual(all);
});

it('keeps the files locked without a PGP key, and opens them once there is one', async () => {
  const { b, id, ids } = await begin(undefined, { pgpKey: '', pgpPassphrase: '' });
  await b.runToEnd(id);
  expect(ids()).toEqual(filesOnly);
  await changeConnection(b.deps, b.entry, await b.connection(id), { fields: { pgpKey: pgp.privateKey, pgpPassphrase: 'made-up-passphrase' } });
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(ids()).toEqual(all);
  b.pass(3_600_000);
  expect((await b.runToEnd(id)).stored).toBe(0);
});

it('copies the files with a wrong passphrase too, and says it', async () => {
  const { b, id, ids } = await begin(undefined, { pgpPassphrase: 'made-up-wrong' });
  expect((await b.run(id)).state).toBe('done');
  expect((await b.connection(id)).partError).toMatchObject({ part: 'The export files stay locked', message: expect.stringContaining('The PGP key can\'t be opened') });
  expect(ids()).toEqual(filesOnly);
});

it('goes on after a file that is locked with another key, and after a damaged one', async () => {
  const other = await lock(inside['file-1'], older.publicKey);
  const { b, id, ids } = await begin((w) => {
    w.data['file-1'] = other;
    w.files[0].size = other.length;
    w.data['file-3'] = locked['file-3'].subarray(0, 100);
    w.files[2].size = 100;
  });
  expect((await b.run(id)).state).toBe('done');
  expect((await b.connection(id)).partError).toMatchObject({ part: 'Opening an export file', message: expect.stringContaining('It is locked with another PGP key than the one entered here. The locked file is kept.') });
  expect(ids()).toEqual(['<m1@example.com> pat@example.com', '<m2@example.com> kim@example.com', ...filesOnly]);

});

it('stores a file later when its address didn\'t work at first', async () => {
  let works = false;
  const { b, id, ids } = await begin((w) => void (w.store = (x) => (x === 'file-2' && !works ? answerJson({}, 403) : undefined)));
  expect((await b.run(id)).state).toBe('done');
  expect((await b.connection(id)).partError?.part).toBe('The content of an export file');
  expect(b.items().find((i) => i.sourceId === 'file-2')!.missing?.[0].reason).toContain('didn\'t work (403)');
  works = true;
  b.pass(3 * 3_600_000);
  await b.runToEnd(id);
  expect([...new Set(ids())]).toEqual(all);
  expect(b.items().filter((i) => i.sourceId === 'file-2').map((i) => i.files.length).sort()).toEqual([1, 2]);
});

it('finds a file that is listed hours after a newer one', async () => {
  const { b, id, world, ids } = await begin();
  await b.runToEnd(id);
  const newest = world.files.map((f) => Date.parse(f.uploadTime)).reduce((x, y) => Math.max(x, y));
  world.add('late', locked.empty, { uploadTime: new Date(newest - 12 * 3_600_000).toISOString() });
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(ids()).toEqual([...all, 'late'].sort());
});

it.each([['', 260 * 1024 * 1024, 1], [', also when the list calls it small', 1000, 2]])('takes a file in pieces that is too large to be opened%s', async (_what, size, times) => {
  const piece = new Uint8Array(1024 * 1024).fill(7);
  const { b, id, ids } = await begin((w) => void (w.files = [{ ...w.files[1], id: 'large', name: 'large.zip', contentType: 'application/zip', size }]));
  let opened = 0;
  Object.assign(b.deps, {
    fetch: async (url: string, init: RequestInit) => {
      if (!url.includes(STORE)) return b.fetch(url, init);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({ pull: (c) => (sent++ < 260 ? c.enqueue(piece) : c.close()) }, { highWaterMark: 0 });
      opened += 1;
      return new Response(body);
    },
  });
  await b.runToEnd(id);
  expect(ids()).toEqual(['large']);
  expect(opened).toBe(times);
  expect(b.items()[0]).toMatchObject({ extra: { notOpened: 'It holds more than 250 MB. That is too much to be opened here.' }, files: [{}, { size: 260 * piece.length }] });
});

it('comes to the end of an export file with many messages in short runs, each going on where the last one ended', async () => {
  const many: Record<string, string> = {};
  for (let i = 0; i < 700; i++) many[`${i}.eml`] = mail(`many-${i}`, 'Pat', `Message ${i}`, 'Fri, 27 Feb 2026 09:00:00 +0000');
  const file = await lock(zip(many));
  const { b, id, world, ids } = await begin((w) => void (w.files = []));
  world.add('many', file);
  // Each message takes a while, so that only some of them fit into one run.
  const put = b.archive.put.bind(b.archive);
  b.archive.put = async (...a) => {
    b.pass(150);
    return put(...a);
  };
  let runs = 0;
  let before = 0;
  for (; runs < 60; runs++) {
    const r = await b.run(id, 100_000);
    if (r.state !== 'more') break;
    // No run does again what an earlier one did.
    expect(r.known).toBeLessThan(150);
    expect(b.items().length).toBeGreaterThan(before);
    before = b.items().length;
  }
  expect(runs).toBeGreaterThan(2);
  expect(new Set(ids()).size).toBe(701);
}, 120_000);

it('opens all files after a PGP key is entered, also when they don\'t fit into one run', async () => {
  const world = large(60);
  const b = new Bench({ ...spec, fields: { ...spec.fields, pgpKey: '', pgpPassphrase: '' } }, world);
  const { id } = await b.connect();
  await b.runToEnd(id);
  expect(b.items()).toHaveLength(60);
  await changeConnection(b.deps, b.entry, await b.connection(id), { fields: { pgpKey: pgp.privateKey, pgpPassphrase: 'made-up-passphrase' } });
  b.pass(3_600_000);
  b.requestMs = 4000;
  const { runs } = await b.runToEnd(id, 150_000, 40);
  expect(runs).toBeGreaterThan(2);
  expect(b.items()).toHaveLength(120);
}, 120_000);

it('takes the file too when Symphony leads on to it at once', async () => {
  const { b, id, ids } = await begin((w) => void (w.leadsOn = true));
  await b.runToEnd(id);
  expect(ids()).toEqual(all);
});

it('tells what is wrong with the role, the key and the address', async () => {
  const role = await begin((w) => void (w.role = false));
  expect((await role.b.test(role.id)).message).toContain('Content Export Reader');
  const user = await begin(undefined, { user: 'somebody' });
  expect((await user.b.test(user.id)).message).toContain('Symphony refused the sign-in');
  const none = await begin((w) => void (w.files = []));
  expect((await none.b.test(none.id)).message).toContain('no export files yet');
  const closed = await begin(undefined, { pgpKey: '', pgpPassphrase: '' });
  expect(await closed.b.test(closed.id)).toMatchObject({ ok: true, message: 'Works. Found 3 export files. They are locked and are kept like that, because no PGP key is entered.' });
  const field = (id: string) => connector.fields.find((f) => f.id === id)!;
  expect(field('address').check!('garden.example.com')).toContain('garden.symphony.com');
  expect(field('privateKey').check!('-----BEGIN PUBLIC KEY-----')).toContain('not the private key');
  expect(field('pgpKey').check!(pgp.publicKey)).toContain('not a private PGP key');
});

/** Half of the real bytes of these files, and then the connection is gone. A ZIP or PGP file begins well then. */
function halfway(b: Bench<Symphony>, is: (address: string) => boolean): { on: boolean; times: number } {
  const state = { on: true, times: 0 };
  const own = b.deps.fetch!;
  Object.assign(b.deps, {
    fetch: async (address: string, init: RequestInit) => {
      const r = await own(address, init);
      if (!state.on || !is(address)) return r;
      const data = new Uint8Array(await r.arrayBuffer());
      state.times += 1;
      return new Response(new ReadableStream({ start: (c) => c.enqueue(data.subarray(0, data.length / 2)), pull: (c) => c.error(new Error('socket')) }), { headers: r.headers });
    },
  });
  return state;
}

it.each(['locked', 'open'])('isn\'t stopped by an export file (%s) that breaks off in the middle each time, and opens it when it comes', async (how) => {
  const { b, id, ids } = await begin((w) => {
    if (how === 'locked') return;
    w.files = w.files.map((f) => ({ ...f, name: f.name.replace('.pgp', ''), encryption: undefined, contentType: 'application/zip', size: inside[f.id].length }));
    w.data = { ...inside };
  });
  const cut = halfway(b, (a) => a.includes(`${STORE}/garden/file-2`));
  const well = async () => {
    await b.runToEnd(id);
    const c = await b.connection(id);
    expect([c.lastError, c.failures ?? 0]).toEqual([undefined, 0]);
  };
  await well();
  expect(cut.times).toBeGreaterThan(0);
  const without = all.filter((i) => !/<m[12]@/.test(i));
  expect(ids()).toEqual(without);
  expect((await b.connection(id)).partError?.part).toBe('The content of an export file');
  for (let d = 0; d < 3; d++) {
    b.pass(24 * 3_600_000);
    await well();
  }
  expect(ids()).toEqual(without);
  cut.on = false;
  for (let d = 0; d < 3; d++) {
    b.pass(24 * 3_600_000);
    await well();
  }
  expect([...new Set(ids())]).toEqual(all);
  // The file itself once more with its bytes, everything else once.
  expect(ids()).toEqual([...all, 'file-2'].sort());
  expect((await b.connection(id)).partError).toBeUndefined();
});

it('gives up an export file that never comes whole after 14 days, and says so', async () => {
  const { b, id, ids } = await begin();
  const cut = halfway(b, (a) => a.includes(`${STORE}/garden/file-2`));
  await b.runToEnd(id);
  const told: string[] = [];
  for (let d = 0; d < 18; d++) {
    b.pass(24 * 3_600_000);
    await b.runToEnd(id);
    const c = await b.connection(id);
    expect([c.lastError, c.failures ?? 0]).toEqual([undefined, 0]);
    told.push(c.partError?.message ?? '');
  }
  expect(told.join('\n')).toMatch(/given up: One file and The content of an export file couldn't be fetched in 1[4-6] days/);
  expect(ids()).toEqual(all.filter((i) => !/<m[12]@/.test(i)));
  const before = cut.times;
  b.pass(24 * 3_600_000);
  await b.runToEnd(id);
  expect(cut.times).toBe(before);
});
