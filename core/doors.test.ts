import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import * as openpgp from 'openpgp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './api/app.js';
import { newHostKey, newKeyPair, startFakeSftp, type FakeSftp } from './fake-sftp.js';
import { changeConnection } from './connections.js';
import { removeFolder } from './context.js';
import { groupsOf } from './feeds.js';
import { fileOf, FilesProblem, isOfTheFile, readFiles } from './intake.js';
import { mailsOf, receiveMail, takeJournalMail } from './mail-door.js';
import { makeTar, makeZip } from './parts.test-help.js';
import { MOST_OPENED, openPgp } from './pgp.js';
import { Searcher } from './search/search.js';
import { allReaders, allServices } from './services.js';
import { Bench } from './testkit.js';
import { signBody, SIGNATURE_HEADER, TIME_HEADER } from './webhook.js';
import { Problem, type HookRequest } from './contract.js';
import { defineReader, type InFile } from './readers/_reader.js';

const services = allServices({ demo: true });
const bench = (id: string, fields: Record<string, string> = {}) => {
  const entry = services.get(id)!;
  return new Bench({ connector: entry.connector!, fields }, { answer: () => undefined }, entry.about);
};
const kinds = (b: ReturnType<typeof bench>) => b.items().map((i) => `${i.kind} ${i.title ?? i.text ?? ''}`).sort();
const table = (n: number, day = 2) => `Date,From,To,Message\n${Array.from({ length: n }, (_x, i) => `2026-03-0${day} 09:${String(i).padStart(2, '0')}:00,pat@example.com,kim@example.net,Message ${i}`).join('\n')}\n`;
const eml = 'From: Pat <pat@example.com>\r\nTo: Kim <kim@example.net>\r\nSubject: Lunch\r\nDate: Mon, 02 Mar 2026 09:00:00 -0500\r\nMessage-ID: <1@example.com>\r\n\r\nHello Kim\r\n';

it('puts names together that belong together, also over a third one', () => {
  expect(groupsOf(['a', 'b', 'c', 'd', 'e'], [['a', 'c'], ['d', 'c'], ['e'], ['b', 'not there']])).toEqual([['a', 'c', 'd'], ['b'], ['e']]);
  const many = Array.from({ length: 20_000 }, (_x, i) => String(i));
  expect(groupsOf(many, many.slice(1).map((n, i) => [String(i), n]))).toHaveLength(1);
});

describe('the folder in S3', () => {
  it('reads what lies there, keeps the files, then empties the folder', async () => {
    const b = bench('file-folder', { door: 's3' });
    const c = await b.connect();
    const put = (name: string, data: Uint8Array | string) => b.intake.put(`intake/${c.id}/${name}`, Buffer.from(data as never), { type: 'x' });
    await put('a.csv', table(30));
    await put('deep/pack.zip', await makeZip({ 'one.eml': eml, 'photo.bin': 'picture' }));
    await put('b.csv.gz', gzipSync(table(2, 3)));
    await b.intake.put('intake/other/x.csv', Buffer.from('not mine'), { type: 'x' });
    await b.runToEnd(c.id);
    expect(b.items().filter((i) => i.kind === 'message')).toHaveLength(33);
    expect(b.items().filter((i) => i.kind === 'file').map((i) => i.title).sort()).toEqual(['a.csv', 'b.csv.gz', 'pack.zip']);
    expect(b.items()[0].way).toBe('folder');
    expect([...b.intake.all.keys()]).toEqual(['intake/other/x.csv']);
    // The same file once more is not stored again.
    await put('a.csv', table(30));
    b.pass(3_600_000);
    expect((await b.runToEnd(c.id)).stored).toBe(0);
  });
  it('keeps a damaged file whole, says so, and reads the others', async () => {
    const b = bench('file-folder', { door: 's3' });
    const c = await b.connect();
    await b.intake.put(`intake/${c.id}/bad.zip`, Buffer.from('PK broken'), { type: 'x' });
    await b.intake.put(`intake/${c.id}/good.csv`, Buffer.from(table(1)), { type: 'x' });
    // One damaged file is one part with a problem. The look counts, and the good file is read.
    expect(await b.run(c.id)).toMatchObject({ state: 'done', parts: 1 });
    expect(kinds(b)).toEqual(['file bad.zip', 'file good.csv', 'message Message 0']);
    expect(b.items().find((i) => i.title === 'bad.zip')!.extra).toMatchObject({ unread: true, reason: expect.stringContaining('damaged') });
    expect(b.items().find((i) => i.title === 'good.csv')!.extra).not.toHaveProperty('unread');
    const after = await b.connection(c.id);
    expect(after.lastError).toBeUndefined();
    expect(after.failures).toBe(0);
    expect(after.partError).toMatchObject({ kind: 'format', part: 'bad.zip', message: expect.stringContaining('kept as it is') });
    expect(b.intake.all.size).toBe(0);
    b.pass(3_600_000);
    expect(await b.run(c.id)).toMatchObject({ state: 'done', parts: 0 });
    expect((await b.connection(c.id)).partError).toBeUndefined();
  });
  it('leaves a newer file that took the same name, and reads it next', async () => {
    const b = bench('file-folder', { door: 's3' });
    const c = await b.connect();
    const key = `intake/${c.id}/export.csv`;
    await b.intake.put(key, Buffer.from(table(3)), { type: 'x' });
    // The service writes the next one while the first is on its way into the archive.
    const remove = b.intake.remove.bind(b.intake);
    b.intake.remove = async (k, only) => {
      b.intake.remove = remove;
      await b.intake.put(key, Buffer.from(table(5, 3)), { type: 'x' });
      return remove(k, only);
    };
    await b.runToEnd(c.id);
    expect(b.items().filter((i) => i.kind === 'message')).toHaveLength(3);
    expect([...b.intake.all.keys()]).toEqual([key]);
    b.pass(3_600_000);
    await b.runToEnd(c.id);
    expect(b.items().filter((i) => i.kind === 'message')).toHaveLength(8);
    expect(b.intake.all.size).toBe(0);
  });
  it('never mixes two files when one is replaced while it is read', async () => {
    const b = bench('file-folder', { door: 's3' });
    const c = await b.connect();
    const key = `intake/${c.id}/export.csv`;
    await b.intake.put(key, Buffer.from(table(3)), { type: 'x' });
    const list = b.intake.list.bind(b.intake);
    b.intake.list = async (...a) => {
      const page = await list(...a);
      if (a[0] === `intake/${c.id}/` && page.files.length) {
        b.intake.list = list;
        await b.intake.put(key, Buffer.from(table(5, 3)), { type: 'x' });
      }
      return page;
    };
    expect(await b.run(c.id)).toMatchObject({ state: 'more', stored: 0 });
    expect(await b.runToEnd(c.id)).toMatchObject({ stored: 6 });
    expect(kinds(b)).toEqual(['file export.csv', ...[0, 1, 2, 3, 4].map((n) => `message Message ${n}`)]);
    expect(b.items().every((i) => i.kind === 'file' || i.sentAt!.startsWith('2026-03-03'))).toBe(true);
    expect((await b.connection(c.id)).lastError).toBeUndefined();
  });
  it('counts what comes twice as the same, also after the connection got a new name', async () => {
    const b = bench('file-folder', { door: 's3' });
    let c = await b.connect();
    await b.intake.put(`intake/${c.id}/march.csv`, Buffer.from(table(3)), { type: 'x' });
    expect((await b.run(c.id)).stored).toBe(4);
    // Whose messages these are is the connection's own id, which never changes, not its name.
    expect(new Set(b.items().map((i) => i.account))).toEqual(new Set([c.id]));
    c = await changeConnection(b.deps, b.entry, c, { name: 'A new name for the same thing' });
    await b.intake.put(`intake/${c.id}/march-again.csv`, Buffer.from(table(3)), { type: 'x' });
    b.pass(3_600_000);
    expect(await b.run(c.id)).toMatchObject({ state: 'done', stored: 0 });
    expect(b.items()).toHaveLength(4);
  });
  it('tries a packed file again when the store did not answer, and calls it damaged only when it is', async () => {
    const packed = gzipSync(Buffer.from(table(2)));
    const down = Object.assign(new Error('Please reduce your request rate.'), { name: 'SlowDown', $metadata: { httpStatusCode: 503 } });
    const options = { account: 'a', own: [], timeZone: 'UTC', allReaders, final: true, now: () => new Date('2026-03-03T00:00:00Z'), log: () => undefined };
    const read = async (file: InFile) => {
      const got: string[] = [];
      for await (const c of readFiles([file], options, { waiting: new Map(), unread: [] })) got.push(`${c.kind} ${c.title ?? c.text}`);
      return got;
    };
    const whole = fileOf('table.csv.gz', packed);
    expect((await read(whole)).filter((k) => k.startsWith('message'))).toHaveLength(2);
    const broken: InFile = { ...whole, stream: async () => (async function* () { yield packed.subarray(0, 20); throw down; })() };
    await expect(read(broken)).rejects.toBe(down);
    await expect(read(fileOf('table.csv.gz', packed.subarray(0, 30)))).rejects.toBeInstanceOf(FilesProblem);
  });
  it('opens a package only as far as memory allows, however it is packed, and keeps a larger one whole with the reason', async () => {
    const MB = 1024 * 1024;
    const read = async (file: InFile, mostUnpacked?: number) => {
      const got: Array<{ kind: string; reason?: unknown }> = [];
      let problem: string[] = [];
      try {
        for await (const c of readFiles([file], { account: 'a', own: [], timeZone: 'UTC', allReaders, final: true, mostUnpacked, now: () => new Date('2026-03-03T00:00:00Z'), log: () => undefined }, { waiting: new Map(), unread: [] })) got.push({ kind: c.kind, reason: c.extra?.reason });
      } catch (err) {
        if (!(err instanceof FilesProblem)) throw err;
        problem = err.files.map((p) => p.message);
      }
      return { messages: got.filter((g) => g.kind === 'message').length, whole: got.filter((g) => g.kind === 'file'), problem };
    };
    const filler = (n: number) => Object.fromEntries(Array.from({ length: n }, (_x, i) => [`more/${i}.bin`, randomBytes(300 * 1024)]));
    const said = (name: string, mb: number) => `"${name}" holds more than ${mb} MB when it is unpacked. That is too much to be read here.`;

    // Many files that are small each: together they count.
    const tar = await makeTar({ 'table.csv': table(2), ...filler(5) });
    expect(await read(fileOf('many.tar', tar))).toMatchObject({ messages: 2, problem: [] });
    expect(await read(fileOf('many.tar', tar), MB)).toEqual({ messages: 0, whole: [{ kind: 'file', reason: said('many.tar', 1) }], problem: [said('many.tar', 1)] });
    // A small file that unpacks to much, alone and around a TAR.
    const zeros = gzipSync(Buffer.alloc(40 * MB));
    expect(zeros.length).toBeLessThan(MB / 10);
    expect((await read(fileOf('zeros.txt.gz', zeros), 8 * MB)).problem).toEqual([said('zeros.txt.gz', 8)]);
    const packedTar = gzipSync(await makeTar({ 'table.csv': table(2), 'zeros.bin': Buffer.alloc(20 * MB) }));
    expect((await read(fileOf('zeros.tar.gz', packedTar), 8 * MB)).problem).toEqual([said('zeros.tar.gz', 8)]);
    expect(await read(fileOf('zeros.tar.gz', packedTar), 30 * MB)).toMatchObject({ messages: 2, problem: [] });
    // One package inside the other: what the inner one holds counts as well.
    const nested = await makeTar({ 'inner.tar': await makeTar(filler(2)), 'table.csv': table(2) });
    expect(nested.length).toBeLessThan(MB);
    expect((await read(fileOf('nested.tar', nested), MB)).problem).toEqual([said('nested.tar', 1)]);
    expect(await read(fileOf('nested.tar', nested), 2 * MB)).toMatchObject({ messages: 2, problem: [] });
  });
  it('holds only so much of all packages at a time, and opens one again when a reader comes back to it', async () => {
    const MB = 1024 * 1024;
    const opened = new Map<string, number>();
    const files = await Promise.all(Array.from({ length: 6 }, async (_x, i) => {
      const f = fileOf(`p${i}.tar`, await makeTar({ [`t${i}.csv`]: table(1, i + 1), 'filler.bin': randomBytes(MB) }));
      return { ...f, stream: async () => (opened.set(f.name, (opened.get(f.name) ?? 0) + 1), f.stream()) };
    }));
    const read = async (mostHeld?: number) => {
      opened.clear();
      const times: string[] = [];
      for await (const c of readFiles(files, { account: 'a', own: [], timeZone: 'UTC', allReaders, final: true, keepFiles: false, mostHeld, now: () => new Date('2026-03-09T00:00:00Z'), log: () => undefined }, { waiting: new Map(), unread: [] })) if (c.kind === 'message') times.push(String(c.sentAt).slice(0, 10));
      return { times: times.sort(), most: Math.max(...opened.values()) };
    };
    const days = [1, 2, 3, 4, 5, 6].map((d) => `2026-03-0${d}`);
    expect(await read()).toEqual({ times: days, most: 1 });
    const little = await read(2.5 * MB);
    expect(little.times).toEqual(days);
    expect(little.most).toBeGreaterThan(1);
  });
  it('waits a day for the other half of a recording', async () => {
    const b = bench('other-recordings', { door: 's3' });
    const c = await b.connect();
    await b.intake.put(`intake/${c.id}/one.wav`, Buffer.from('RIFF'), { type: 'x' });
    const f = [...b.intake.all.values()][0];
    f.modified = b.deps.now().toISOString();
    await b.run(c.id);
    expect(b.items()).toHaveLength(0);
    await b.intake.put(`intake/${c.id}/calls.csv`, Buffer.from('Start Time,Caller,Called,Recording File\n2026-03-02 09:00:00,5550100,5550101,one.wav\n'), { type: 'x' });
    b.pass(3_600_000);
    await b.run(c.id);
    expect(kinds(b)).toEqual(['file calls.csv', 'recording one.wav']);
    await b.intake.put(`intake/${c.id}/alone.wav`, Buffer.from('RIFF alone'), { type: 'x' });
    [...b.intake.all.values()][0].modified = b.deps.now().toISOString();
    b.pass(25 * 3_600_000);
    await b.run(c.id);
    expect(b.items().find((i) => i.title === 'alone.wav')?.extra).toMatchObject({ withoutCallDetails: true });
  });
});

describe('a file locked with PGP', () => {
  const pieces = (data: Uint8Array, o: { failFrom?: number; fault?: unknown; asked?: { n: number } } = {}) =>
    (async function* () {
      for (let i = 0; i < data.length; i += 16_384) {
        if (o.asked) o.asked.n += 1;
        if (o.failFrom !== undefined && i >= o.failFrom) throw o.fault;
        yield data.subarray(i, i + 16_384);
      }
    })();
  const size = (p: readonly Uint8Array[]) => p.reduce((n, x) => n + x.length, 0);

  it('is opened piece by piece, within a limit, and nothing of it is used before all of it is checked', async () => {
    const mine = await openpgp.generateKey({ userIDs: [{ name: 'Pat Sample' }], passphrase: 'made-up-pass', format: 'armored' });
    const other = await openpgp.generateKey({ userIDs: [{ name: 'Kim Muster' }], format: 'armored' });
    const lock = async (key: string, data: Uint8Array, format: 'binary' | 'armored' = 'binary') => {
      const out = await openpgp.encrypt({ message: await openpgp.createMessage({ binary: data }), encryptionKeys: await openpgp.readKey({ armoredKey: key }), format: format as 'binary', config: { preferredCompressionAlgorithm: openpgp.enums.compression.zlib } });
      return Buffer.from(out as string | Uint8Array as Uint8Array);
    };
    const key = { privateKey: mine.privateKey, passphrase: 'made-up-pass' };
    const plain = Buffer.from(Array.from({ length: 300_000 }, (_x, i) => (i * 7919) % 251));
    const locked = await lock(mine.publicKey, plain);

    expect(Buffer.concat(await openPgp(pieces(locked), key)).equals(plain)).toBe(true);
    expect(Buffer.concat(await openPgp(locked, key)).equals(plain)).toBe(true);
    expect(Buffer.concat(await openPgp(pieces(await lock(mine.publicKey, plain, 'armored')), key)).equals(plain)).toBe(true);

    // Made for another key: known from the first bytes, the rest is not fetched.
    const asked = { n: 0 };
    const forOther = await lock(other.publicKey, randomBytes(2_000_000));
    expect(forOther.length).toBeGreaterThan(2_000_000);
    await expect(openPgp(pieces(forOther, { asked }), key)).rejects.toMatchObject({ kind: 'key' });
    expect(asked.n).toBeLessThan(60); // of more than 120

    // More than the limit when opened, also when it is small while locked: refused, with the reason.
    const blown = await lock(mine.publicKey, Buffer.alloc(3_000_000));
    expect(blown.length).toBeLessThan(100_000);
    await expect(openPgp(pieces(blown), key, 1_000_000)).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('too much to be read') });
    expect(MOST_OPENED).toBeLessThan(1024 * 1024 * 1024 / 3);

    // One changed byte near the end: damaged, and not a piece of it comes out.
    const spoiled = Buffer.from(locked);
    spoiled[spoiled.length - 40] ^= 1;
    await expect(openPgp(pieces(spoiled), key)).rejects.toMatchObject({ kind: 'format', message: 'The PGP file is damaged.' });
    await expect(openPgp(pieces(locked.subarray(0, Math.floor(locked.length / 2))), key)).rejects.toMatchObject({ kind: 'format' });
    await expect(openPgp(pieces(Buffer.from('not locked at all, just words')), key)).rejects.toMatchObject({ kind: 'format' });

    // The place it comes from stops answering: that is no fault of the file and no wrong key.
    const down = Object.assign(new Error('Please reduce your request rate.'), { name: 'SlowDown', $metadata: { httpStatusCode: 503 } });
    const long = await lock(mine.publicKey, randomBytes(400_000));
    await expect(openPgp(pieces(long, { failFrom: 150_000, fault: down }), key)).rejects.toBe(down);
    await expect(openPgp(pieces(locked, { failFrom: 0, fault: down }), key)).rejects.toBe(down);
    await expect(openPgp(pieces(locked), { privateKey: mine.privateKey, passphrase: 'wrong' })).rejects.toMatchObject({ kind: 'setup' });
  });

  it('is kept as it is, with the reason, when it can\'t be opened; the files beside it are read', async () => {
    const mine = await openpgp.generateKey({ userIDs: [{ name: 'Pat Sample' }], format: 'armored' });
    const good = Buffer.from((await openpgp.encrypt({ message: await openpgp.createMessage({ binary: Buffer.from(table(2)) }), encryptionKeys: await openpgp.readKey({ armoredKey: mine.publicKey }), format: 'binary' })) as Uint8Array);
    const spoiled = Buffer.from(good);
    spoiled[spoiled.length - 10] ^= 1;
    const options = { account: 'a', own: [], timeZone: 'UTC', allReaders, final: true, pgp: { privateKey: mine.privateKey }, now: () => new Date('2026-03-03T00:00:00Z'), log: () => undefined };
    const got: Array<{ kind: string; title?: string; extra?: unknown }> = [];
    const reading = (async () => {
      for await (const c of readFiles([fileOf('bad.csv.pgp', spoiled), fileOf('good.csv.pgp', good)], options, { waiting: new Map(), unread: [] })) got.push({ kind: c.kind, title: c.title, extra: c.extra });
    })();
    await expect(reading).rejects.toMatchObject({ kind: 'format', files: [{ file: 'bad.csv.pgp', kind: 'format', message: 'The PGP file is damaged.' }] });
    expect(got.filter((g) => g.kind === 'message')).toHaveLength(2);
    expect(got.find((g) => g.title === 'bad.csv.pgp')!.extra).toMatchObject({ unread: true, reason: 'The PGP file is damaged.' });
    expect(got.find((g) => g.title === 'good.csv.pgp')!.extra).not.toHaveProperty('unread');
  });
});

describe('an SFTP server', () => {
  let server: FakeSftp | undefined;
  afterEach(async () => { await server?.close(); server = undefined; });
  const old = new Date('2026-03-02T08:00:00Z');
  const login = (port: number, more: Record<string, string> = {}) => ({ door: 'sftp', host: '127.0.0.1', port: String(port), user: 'sample', password: 'made-up-password', path: '/out', ...more });

  it('fetches new files with a password, once each, and leaves them there', async () => {
    server = await startFakeSftp({ user: 'sample', password: 'made-up-password' });
    server.files.set('/out/2026/a.csv', { data: Buffer.from(table(3)), modified: old });
    server.files.set('/out/half.csv.part', { data: Buffer.from('x'), modified: old });
    server.files.set('/other/z.csv', { data: Buffer.from(table(1)), modified: old });
    const b = bench('file-folder', login(server.port));
    const c = await b.connect();
    expect(await b.test(c.id)).toMatchObject({ ok: true, message: expect.stringContaining('2 files') });
    await b.runToEnd(c.id);
    expect(kinds(b)).toEqual(['file a.csv', 'message Message 0', 'message Message 1', 'message Message 2']);
    expect(b.items()[0].way).toBe('sftp');
    expect(server.files.size).toBe(3);
    server.files.set('/out/b.csv', { data: Buffer.from(table(1, 3)), modified: old });
    b.pass(3_600_000);
    expect((await b.runToEnd(c.id)).stored).toBe(2);
    expect(b.everythingWritten()).not.toContain('made-up-password');
  });

  it('asks once which files were read, however many there are, and forgets the ones that are gone from the server', async () => {
    server = await startFakeSftp({ user: 'sample', password: 'made-up-password' });
    for (let i = 0; i < 60; i++) server.files.set(`/out/${i}.txt`, { data: Buffer.from(`text ${i}`), modified: old });
    const b = bench('file-folder', login(server.port));
    const c = await b.connect();
    await b.runToEnd(c.id);
    const seen = () => [...b.table.rows.values()].filter((r) => r.sk.startsWith('SEEN#')).length;
    expect(seen()).toBe(60);
    const get = vi.spyOn(b.table, 'get');
    b.pass(3_600_000);
    expect((await b.runToEnd(c.id)).stored).toBe(0);
    expect(get.mock.calls.filter(([, sk]) => String(sk).startsWith('SEEN#'))).toEqual([]);
    for (let i = 0; i < 50; i++) server.files.delete(`/out/${i}.txt`);
    b.pass(3_600_000);
    await b.runToEnd(c.id);
    expect(seen()).toBe(10);
    // All of them at once, however many: the list never outgrows the folder.
    for (let i = 0; i < 3000; i++) await b.table.put({ pk: `CONN#${c.id}`, sk: `SEEN#gone-${i}` });
    b.pass(3_600_000);
    await b.runToEnd(c.id);
    expect(seen()).toBe(10);
  });

  it('signs in with a key, opens PGP files, and says when they were made for another key', async () => {
    const mine = newKeyPair();
    const pgp = await openpgp.generateKey({ userIDs: [{ name: 'Pat Sample', email: 'pat@example.com' }], passphrase: 'made-up-pass', format: 'armored' });
    const lock = async (key: string, text: string) => Buffer.from((await openpgp.encrypt({ message: await openpgp.createMessage({ binary: Buffer.from(text) }), encryptionKeys: await openpgp.readKey({ armoredKey: key }), format: 'binary' })) as Uint8Array);
    server = await startFakeSftp({ user: 'sample', publicKey: mine.public });
    server.files.set('/out/a.csv.pgp', { data: await lock(pgp.publicKey, table(2)), modified: old });
    const b = bench('file-folder', login(server.port, { password: '', sshKey: mine.private, pgpKey: pgp.privateKey, pgpPassphrase: 'made-up-pass' }));
    const c = await b.connect();
    await b.runToEnd(c.id);
    expect(b.items().filter((i) => i.kind === 'message')).toHaveLength(2);
    const other = await openpgp.generateKey({ userIDs: [{ name: 'Kim Muster' }], format: 'armored' });
    server.files.set('/out/b.csv.pgp', { data: await lock(other.publicKey, table(2, 4)), modified: old });
    // A good file lies behind it: it is read all the same. The key has opened a file before, so it is the right one, and
    // only this file was made for another.
    server.files.set('/out/c.csv', { data: Buffer.from(table(2, 5)), modified: old });
    const messages = () => b.items().filter((i) => i.kind === 'message').length;
    const files = () => b.items().filter((i) => i.kind === 'file').map((i) => i.title);
    b.pass(3_600_000);
    expect(await b.run(c.id)).toMatchObject({ state: 'done', parts: 1 });
    expect((await b.connection(c.id)).lastError).toBeUndefined();
    expect((await b.connection(c.id)).partError).toMatchObject({ kind: 'key', part: 'b.csv.pgp', message: expect.stringContaining('another key') });
    expect(messages()).toBe(4);
    // The locked file is not given up: it stays on the server and waits for its key.
    expect(files()).not.toContain('b.csv.pgp');
    // Beside a file for the right key it is one part with a problem, and the look counts.
    server.files.set('/out/d.csv.pgp', { data: await lock(pgp.publicKey, table(2, 6)), modified: old });
    b.pass(3_600_000);
    expect(await b.run(c.id)).toMatchObject({ state: 'done', parts: 1 });
    expect((await b.connection(c.id)).partError).toMatchObject({ kind: 'key', part: 'b.csv.pgp', message: expect.stringContaining('waits') });
    expect(messages()).toBe(6);
    // The key it was made for is entered: now it is read.
    await changeConnection(b.deps, b.entry, await b.connection(c.id), { fields: { pgpKey: other.privateKey } });
    b.pass(3_600_000);
    expect(await b.run(c.id)).toMatchObject({ state: 'done', parts: 0 });
    expect(messages()).toBe(8);
    // Like every file that was read, it is now kept beside its messages, and nothing says that it could not be read.
    expect(b.items().find((i) => i.title === 'b.csv.pgp')!.extra).not.toHaveProperty('unread');
    expect(b.everythingWritten()).not.toContain('PRIVATE KEY');
  });

  it('keeps a file as it is, with the reason, when no key for it came in 30 days', async () => {
    const mine = newKeyPair();
    const pgp = await openpgp.generateKey({ userIDs: [{ name: 'Pat Sample' }], format: 'armored' });
    const other = await openpgp.generateKey({ userIDs: [{ name: 'Kim Muster' }], format: 'armored' });
    const locked = Buffer.from((await openpgp.encrypt({ message: await openpgp.createMessage({ binary: Buffer.from(table(2)) }), encryptionKeys: await openpgp.readKey({ armoredKey: other.publicKey }), format: 'binary' })) as Uint8Array);
    server = await startFakeSftp({ user: 'sample', publicKey: mine.public });
    const b = bench('file-folder', login(server.port, { password: '', sshKey: mine.private, pgpKey: pgp.privateKey }));
    const c = await b.connect();
    server.files.set('/out/e.csv.pgp', { data: locked, modified: b.deps.now() });
    b.pass(3_600_000);
    expect((await b.run(c.id)).state).toBe('failed');
    expect(b.items()).toHaveLength(0);
    b.pass(29 * 86_400_000);
    expect((await b.run(c.id)).state).toBe('failed');
    expect(b.items()).toHaveLength(0);
    b.pass(2 * 86_400_000);
    await b.run(c.id);
    expect(b.items().map((i) => [i.kind, i.title, i.extra?.unread, String(i.extra?.reason).includes('another key')])).toEqual([['file', 'e.csv.pgp', true, true]]);
    b.pass(3_600_000);
    expect(await b.run(c.id)).toMatchObject({ state: 'done', stored: 0, parts: 0 });
  });

  it('a file its reader stumbles over does not hold up the files behind it; a fault of the store does', async () => {
    const made = (fail: (name: string) => unknown) =>
      defineReader({
        id: 'made-up',
        name: 'Made up',
        endings: ['.txt'],
        look: () => ({ sure: 90 }),
        async *read(ctx, files) {
          for (const file of files) {
            const wrong = fail(file.name);
            if (wrong) throw wrong;
            yield { sourceId: file.name, kind: 'message' as const, account: ctx.account, sentAt: '2026-03-02T09:00:00Z', text: Buffer.from(await file.bytes()).toString(), original: { name: 'm.txt', type: 'text/plain', data: 'x' } };
          }
        },
      });
    const files = ['a.txt', 'b.txt', 'c.txt'].map((n) => fileOf(n, Buffer.from(`text of ${n}`)));
    const logged: string[] = [];
    const options = (fail: (name: string) => unknown) => ({ account: 'pat', own: [], timeZone: 'UTC', allReaders: [made(fail)], final: true, now: () => new Date(), log: (e: string) => void logged.push(e) });
    const got: string[] = [];
    const reading = (async () => {
      for await (const c of readFiles(files, options((n) => (n === 'b.txt' ? new TypeError('a made-up mistake') : undefined)), { waiting: new Map(), unread: [] })) got.push(`${c.kind} ${c.title ?? c.text}`);
    })();
    await expect(reading).rejects.toThrow(FilesProblem);
    await expect(reading).rejects.toThrow('"b.txt" can\'t be read');
    expect(got).toEqual(['message text of a.txt', 'message text of c.txt', 'file a.txt', 'file b.txt', 'file c.txt']);
    expect(logged).toEqual(['reader-error-TypeError']);

    // The store or the network: no fault of the file. The step ends, and the file is read again by the next run.
    const down = Object.assign(new Error('made-up outage'), { $metadata: { httpStatusCode: 503 } });
    const again = (async () => {
      for await (const _c of readFiles(files, options((n) => (n === 'b.txt' ? down : undefined)), { waiting: new Map(), unread: [] })) void _c;
    })();
    await expect(again).rejects.toBe(down);

    expect(isOfTheFile(new Problem('format', 'x'))).toBe(true);
    expect(isOfTheFile(new Problem('key', 'x'))).toBe(true);
    expect(isOfTheFile(new Problem('network', 'x'))).toBe(false);
    expect(isOfTheFile(new Problem('setup', 'x'))).toBe(false);
    expect(isOfTheFile(Object.assign(new Error('x'), { code: 'Z_DATA_ERROR', errno: -3 }))).toBe(true);
    expect(isOfTheFile(Object.assign(new TypeError('x'), { code: 'ERR_INVALID_ARG_TYPE' }))).toBe(true);
    expect(isOfTheFile(Object.assign(new Error('x'), { code: 'ECONNRESET', syscall: 'read' }))).toBe(false);
    expect(isOfTheFile(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe(false);
    expect(isOfTheFile(new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'UND_ERR_SOCKET' }) }))).toBe(false);
  });

  it('refuses a wrong password, and a server that is not the one of the first visit', async () => {
    const first = newHostKey();
    server = await startFakeSftp({ user: 'sample', password: 'made-up-password' }, first);
    const port = server.port;
    server.files.set('/out/a.csv', { data: Buffer.from(table(1)), modified: old });
    const wrong = bench('file-folder', login(port, { password: 'another-one' }));
    expect(await wrong.test((await wrong.connect()).id)).toMatchObject({ ok: false, message: expect.stringContaining('refused') });
    const b = bench('file-folder', login(port));
    const c = await b.connect();
    await b.runToEnd(c.id);
    await server.close();
    server = await startFakeSftp({ user: 'sample', password: 'made-up-password' }, newHostKey(), port);
    server.files.set('/out/b.csv', { data: Buffer.from(table(1, 4)), modified: old });
    b.pass(3_600_000);
    expect((await b.run(c.id)).state).toBe('failed');
    const said = (await b.connection(c.id)).lastError!;
    expect(said).toMatchObject({ kind: 'key', message: expect.stringMatching(/another key than on the first visit.* SHA256:[\w+/]{43}\. .*type the password or the SSH key of this connection in once more and save/) });
    const change = async (fields: Record<string, string>) => changeConnection(b.deps, b.entry, await b.connection(c.id), { fields });
    const comes = async (key: string) => {
      await server!.close();
      server = await startFakeSftp({ user: 'sample', password: 'made-up-password' }, key, port);
      server.files.set('/out/b.csv', { data: Buffer.from(table(1, 4)), modified: old });
      return b.test(c.id);
    };
    const refused = { ok: false, message: expect.stringContaining('another key than on the first visit') };
    // Another change of the connection is no yes to the new server.
    await change({ only: 'b' });
    expect(await b.test(c.id)).toMatchObject(refused);
    // What the message says helps, and only for the server it spoke of.
    await change({ password: 'made-up-password' });
    expect(await b.test(c.id)).toMatchObject({ ok: true });
    const [second, third] = [newHostKey(), newHostKey()];
    expect(await comes(second)).toMatchObject(refused);
    await change({ password: 'made-up-password' });
    expect(await comes(third)).toMatchObject(refused);
    // The right one is back. A password that is changed later says nothing about the one that was refused.
    expect(await comes(second)).toMatchObject({ ok: true });
    await change({ password: 'made-up-password' });
    expect(await comes(third)).toMatchObject(refused);
    expect(await comes(second)).toMatchObject({ ok: true });
    await server.close();
    server = undefined;
    expect(await b.test(c.id)).toMatchObject({ ok: false, message: expect.stringContaining('can\'t be reached') });
  });
});

describe('the signed webhook', () => {
  const send = (b: ReturnType<typeof bench>, id: string, body: string | Buffer, headers: Record<string, string> = {}, time = Math.floor(b.deps.now().getTime() / 1000), key = b.secrets.all.get(`connection/${id}`)!.webhookKey) => {
    const data = Buffer.from(body as never);
    const request: HookRequest = { method: 'POST', path: '', query: {}, headers: { 'content-type': 'application/json', [TIME_HEADER]: String(time), [SIGNATURE_HEADER]: signBody(key, time, data), ...headers }, body: data };
    return b.hookAndWork(id, request);
  };
  const one = JSON.stringify({ id: '1', sentAt: '2026-03-02T11:00:00Z', from: 'pat@example.com', to: 'kim@example.net', text: 'Hello' });

  it('takes one message or a list, each once', async () => {
    const b = bench('signed-webhook');
    const c = await b.connect();
    expect(await send(b, c.id, one)).toMatchObject({ status: 200, body: '{"ok":true,"kept":true}', run: { state: 'done', stored: 1, known: 0 } });
    expect(await send(b, c.id, one)).toMatchObject({ status: 200, body: '{"ok":true,"kept":true}', run: { state: 'done', stored: 0, known: 1 } });
    expect(await send(b, c.id, `[${one},{"id":"2","sentAt":"2026-03-02T11:01:00Z","text":"Two"}]`)).toMatchObject({ run: { stored: 1, known: 1 } });
    expect(b.waiting()).toBe(0);
    expect(b.items().find((i) => i.sourceId === '1')).toMatchObject({ way: 'webhook', text: 'Hello', sender: { address: 'pat@example.com' } });
    expect(b.logs.join()).not.toContain('Hello');
  });
  it('names what waits for a connection before it is removed, and lets it go only when that is said', async () => {
    const b = bench('signed-webhook');
    const c = await b.connect();
    const app = new App({ deps: b.deps, services, readers: allReaders, searcher: new Searcher({ index: b.index, table: b.table }) });
    const call = async (method: string, path: string, query = '') => {
      const r = await app.forOwner({ method, path: `/api/connections/${c.id}${path}`, query: new URLSearchParams(query), headers: {}, body: Buffer.alloc(0) });
      return { status: r.status, body: r.body ? JSON.parse(String(r.body)) : undefined };
    };
    await call('POST', '/pause');
    const time = Math.floor(b.deps.now().getTime() / 1000);
    const key = b.secrets.all.get(`connection/${c.id}`)!.webhookKey;
    const data = Buffer.from(one);
    await b.hook(c.id, { method: 'POST', path: '', query: {}, headers: { 'content-type': 'application/json', [TIME_HEADER]: String(time), [SIGNATURE_HEADER]: signBody(key, time, data) }, body: data });
    for (const n of ['a.csv', 'b.csv']) await b.intake.put(`intake/${c.id}/${n}`, Buffer.from(table(1)), { type: 'text/csv' });
    // A folder that somebody made by hand is an empty file. It is none that waits.
    await b.intake.put(`intake/${c.id}/new folder/`, Buffer.alloc(0), { type: 'application/x-directory' });
    await b.intake.put('intake/another/c.csv', Buffer.from(table(1)), { type: 'text/csv' });

    const no = await call('DELETE', '');
    expect(no).toEqual({ status: 409, body: { waiting: { messages: 1, files: 2 }, error: 'Not in the archive yet: 1 message that the service sent by itself and 2 files in the folder of this connection. If the connection is removed now, they are deleted unread, and the service doesn\'t send them again. Press Go on, and remove it when they are read. If they can\'t be read any more, for example because the service took its key back, remove it now and lose them.' } });
    expect([b.waiting(), (await call('GET', '')).status]).toEqual([1, 200]);
    expect((await call('DELETE', '', 'lose=waiting')).status).toBe(204);
    expect([b.waiting(), (await call('GET', '')).status]).toEqual([0, 404]);
    // Its folder is gone with it, and only that one.
    expect([...b.intake.all.keys()]).toEqual(['intake/another/c.csv']);
  });
  it('leaves a file that came just before the connection was removed, for nobody was told of it', async () => {
    const b = bench('signed-webhook');
    const c = await b.connect();
    await b.intake.put(`intake/${c.id}/new folder/`, Buffer.alloc(0), { type: '' });
    await b.intake.put(`intake/${c.id}/late.csv`, Buffer.from(table(1)), { type: 'text/csv' });
    expect(await removeFolder(b.deps, c.id, false)).toBe(true);
    expect([...b.intake.all.keys()]).toEqual([`intake/${c.id}/late.csv`]);
    // Very many files take more than one go.
    for (let i = 0; i < 60; i++) await b.intake.put(`intake/${c.id}/${i}.csv`, Buffer.from('x'), { type: 'text/csv' });
    const slow = { now: b.deps.now, intake: Object.assign(Object.create(b.deps.intake) as typeof b.deps.intake, { remove: async (key: string) => (b.pass(100), b.intake.remove(key)) }) };
    expect(await removeFolder(slow, c.id, true, 4000)).toBe(false);
    expect(await removeFolder(slow, c.id, true, 4000)).toBe(true);
    expect(b.intake.all.size).toBe(0);
  });
  it('leaves one that comes between the question and the removal, unless the person said that it may be lost', async () => {
    for (const lose of ['', 'lose=waiting']) {
      const b = bench('signed-webhook');
      const c = await b.connect();
      const late = `intake/${c.id}/late.csv`;
      const list = b.intake.list.bind(b.intake);
      let asked = 0;
      b.intake.list = async (prefix, o) => {
        // While the removal begins, a service puts one more file into the folder.
        if (asked++ === (lose ? 0 : 1)) await b.intake.put(late, Buffer.from(table(1)), { type: 'text/csv' });
        return list(prefix, o);
      };
      const app = new App({ deps: b.deps, services, readers: allReaders, searcher: new Searcher({ index: b.index, table: b.table }) });
      expect((await app.forOwner({ method: 'DELETE', path: `/api/connections/${c.id}`, query: new URLSearchParams(lose), headers: {}, body: Buffer.alloc(0) })).status).toBe(204);
      expect(asked).toBe(lose ? 1 : 2);
      expect([...b.intake.all.keys()], lose).toEqual(lose ? [] : [late]);
    }
  });
  it('takes a file under its own name', async () => {
    const b = bench('signed-webhook');
    const c = await b.connect();
    expect((await send(b, c.id, table(2), { 'content-type': 'text/csv', 'x-archive-file': encodeURIComponent('Größe.csv') })).status).toBe(200);
    expect(kinds(b)).toEqual(['file Größe.csv', 'message Message 0', 'message Message 1']);
  });
  it('reads the same content under both of its names, also when the second comes while the first still waits', async () => {
    const b = bench('signed-webhook');
    const c = await b.connect();
    const time = Math.floor(b.deps.now().getTime() / 1000);
    const data = Buffer.from(table(1));
    const key = b.secrets.all.get(`connection/${c.id}`)!.webhookKey;
    const lay = (name: string) => b.hook(c.id, { method: 'POST', path: '', query: {}, headers: { 'content-type': 'text/csv', 'x-archive-file': name, [TIME_HEADER]: String(time), [SIGNATURE_HEADER]: signBody(key, time, data) }, body: data });
    for (const name of ['monday.csv', 'tuesday.csv', 'monday.csv']) expect((await lay(name)).status).toBe(200);
    expect(b.kept().map((k) => (JSON.parse(k) as { headers: Record<string, string> }).headers['x-archive-file']).sort()).toEqual(['monday.csv', 'tuesday.csv']);
    expect(await b.workHooks(c.id)).toMatchObject({ state: 'done' });
    expect(b.waiting()).toBe(0);
    // The bytes themselves are kept once.
    expect(kinds(b)).toHaveLength(2);
  });
  it('refuses an old, a foreign and an unreadable one', async () => {
    const b = bench('signed-webhook');
    const c = await b.connect();
    expect((await send(b, c.id, one, {}, Math.floor(b.deps.now().getTime() / 1000) - 3600)).status).toBe(401);
    expect((await send(b, c.id, one, {}, undefined, 'another-key-1234')).status).toBe(401);
    expect((await send(b, c.id, '{"broken')).status).toBe(400);
    expect((await b.hook('nobody', { method: 'POST', path: '', query: {}, headers: {}, body: Buffer.from('') })).status).toBe(404);
    expect(b.items()).toHaveLength(0);
    expect(b.waiting()).toBe(0);
    expect(b.kept()).toHaveLength(0);
  });
});

describe('journal e-mail', () => {
  it('goes to the connection whose address it was sent to', async () => {
    const b = bench('journal-mail', { account: 'pat@example.com' });
    const c = await b.connect();
    const other = await b.connect();
    expect(await receiveMail(b.deps, b.services, Buffer.from(eml), [`${c.mailbox}@archive.example.com`, 'someone@archive.example.com'])).toEqual({ stored: 1, connections: 1 });
    expect(await receiveMail(b.deps, b.services, Buffer.from(eml), [`${c.mailbox.toUpperCase()}@archive.example.com`])).toEqual({ stored: 0, connections: 1 });
    expect(b.items()).toMatchObject([{ way: 'mail', title: 'Lunch', direction: 'out', connection: { id: c.id } }]);
    expect((await b.connection(c.id)).count).toBe(1);
    expect((await b.connection(other.id)).count).toBe(0);
    expect(await receiveMail(b.deps, b.services, Buffer.from(eml), ['nobody@archive.example.com'])).toEqual({ stored: 0, connections: 0 });
  });

  it('keeps a second, different mail that carries the Message-ID of the first', async () => {
    const b = bench('journal-mail', { account: 'pat@example.com' });
    const c = await b.connect();
    const to = [`${c.mailbox}@archive.example.com`];
    expect((await receiveMail(b.deps, b.services, Buffer.from(eml), to)).stored).toBe(1);
    // The same mail by another way: servers add lines of their own, the mail says the same.
    expect((await receiveMail(b.deps, b.services, Buffer.from(`Received: from mx.example.net by mail.example.com; Mon, 02 Mar 2026 09:00:02 -0500\r\nX-Scanned: yes\r\n${eml}`), to)).stored).toBe(0);
    // Another text under the same Message-ID: a second version, not "known already".
    expect((await receiveMail(b.deps, b.services, Buffer.from(eml.replace('Hello Kim', 'Forget what I wrote')), to)).stored).toBe(1);
    expect(b.items().map((i) => [i.text, i.versionNumber]).sort()).toEqual([['Forget what I wrote', 2], ['Hello Kim', 1]]);
    expect(new Set(b.items().map((i) => i.sourceId)).size).toBe(1);
  });

  it('takes a mail out of the intake only when it is stored, and puts mail for nobody aside', async () => {
    const b = bench('journal-mail', { account: 'pat@example.com' });
    const c = await b.connect();
    const lay = (id: string, text = eml) => b.intake.put(`mail/${id}`, Buffer.from(text), { type: 'message/rfc822' });
    await lay('m1');
    expect(await takeJournalMail(b.deps, b.services, 'm1', [`${c.mailbox}@archive.example.com`])).toBe('stored');
    expect(await takeJournalMail(b.deps, b.services, 'm1', [`${c.mailbox}@archive.example.com`])).toBe('gone');
    expect(await takeJournalMail(b.deps, b.services, '../m1', [])).toBe('gone');
    expect(b.items()).toHaveLength(1);
    expect([...b.intake.all.keys()]).toEqual([]);

    // A typing mistake in the rule of the mail service: nothing is deleted, and the owner hears of it once a day.
    await lay('m2');
    await lay('m3', eml.replace('Lunch', 'Dinner'));
    expect(await takeJournalMail(b.deps, b.services, 'm2', ['journl@archive.example.com'])).toBe('unknown');
    expect(await takeJournalMail(b.deps, b.services, 'm3', ['Journl\r\nBcc: x@archive.example.com'])).toBe('unknown');
    expect([...b.intake.all.keys()].sort()).toEqual(['mail-unknown/m2.eml', 'mail-unknown/m3.eml']);
    expect(Buffer.from((await b.intake.read('mail-unknown/m3.eml'))!).toString()).toContain('Dinner');
    expect(b.items()).toHaveLength(1);
    expect(b.mails.map((m) => m.subject)).toEqual(['Archive Suite: e-mail for an address that no connection has']);
    expect(b.mails[0].text).toContain('An e-mail was sent to journl@archive.example.com.');
    b.pass(25 * 3_600_000);
    await lay('m4');
    await takeJournalMail(b.deps, b.services, 'm4', ['other@archive.example.com']);
    expect(b.mails).toHaveLength(2);
    expect(b.mails[1].text).toContain('2 e-mails were sent to JournlBcc:x@archive.example.com, other@archive.example.com.');
  });

  it('reads the event of SES, and the same event when it comes back from the queue of left mail', () => {
    const ses = { Records: [{ eventSource: 'aws:ses', ses: { mail: { messageId: 'm1' }, receipt: { recipients: ['a@archive.example.com'] } } }] };
    expect(mailsOf(ses)).toEqual({ mails: [{ id: 'm1', recipients: ['a@archive.example.com'] }], unread: 0 });
    const left = { Records: [{ eventSource: 'aws:sqs', body: JSON.stringify({ version: '1.0', requestContext: { condition: 'RetriesExhausted' }, requestPayload: ses, responsePayload: { errorMessage: 'x' } }) }, { eventSource: 'aws:sqs', body: 'not json' }] };
    expect(mailsOf(left)).toEqual({ mails: [{ id: 'm1', recipients: ['a@archive.example.com'] }], unread: 1 });
    expect(mailsOf({})).toEqual({ mails: [], unread: 0 });
  });

  it('keeps a mail whole when its reader stumbles over it, and still says so', async () => {
    const b = bench('journal-mail', { account: 'pat@example.com' });
    const c = await b.connect();
    const readers = await import('./services.js');
    const mail = readers.allReaders.find((r) => r.id === 'mail')!;
    const read = mail.read;
    (mail as { read: unknown }).read = async function* () {
      throw new TypeError('a made-up mistake in the reader');
    };
    try {
      expect(await receiveMail(b.deps, b.services, Buffer.from(eml), [`${c.mailbox}@archive.example.com`])).toEqual({ stored: 1, connections: 1 });
    } finally {
      (mail as { read: unknown }).read = read;
    }
    expect(b.items()).toMatchObject([{ kind: 'file', title: 'message.eml' }]);
    expect(Buffer.from(b.file(b.items()[0], 'message.eml')!).toString()).toBe(eml);
    expect((await b.connection(c.id)).lastError).toMatchObject({ kind: 'format', message: expect.stringContaining('The file is kept as it is.') });
  });
});
