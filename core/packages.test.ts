/** Packages that hold more than they should, and packages that take longer to open than a run has. */
import { crc32, deflateRawSync, gzipSync, inflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { feed, fromServer, intoFolder, pgpPair, single, type Feed } from '../connectors/_shared/feeds.test-help.js';
import { changeConnection, readCursor } from './connections.js';
import { Problem } from './contract.js';
import { TIME_UP } from './http.js';
import { fileOf, FilesProblem, MOST_PACKED, readFiles, type Filling, type IntakeOptions } from './intake.js';
import { Looks, NOBODY, OPEN, STORED } from './looks.js';
import { makeTar, makeZip } from './parts.test-help.js';
import { defineReader, type InFile } from './readers/_reader.js';
import { allReaders } from './services.js';
import { readTar } from './tar.js';
import { Tries, type KeptTries } from './tries.js';
import { openZip } from './zip.js';

const MB = 1024 * 1024;
const HOUR = 3_600_000;

interface Raw {
  readonly name: string;
  /** The bytes as they stand in the ZIP. */
  readonly packed: Buffer;
  /** How large it says it is when it is unpacked. */
  readonly says?: number;
  readonly method?: 0 | 8;
}
/** A ZIP written byte by byte, so that it can say what no program would write. `onTop`: all files lie at the same place. */
function rawZip(files: readonly Raw[], onTop = false): Buffer {
  const body: Buffer[] = [];
  const list: Buffer[] = [];
  const sums = new Map<Buffer, number>();
  let at = 0;
  for (const [i, f] of files.entries()) {
    const name = Buffer.from(f.name);
    const method = f.method ?? 0;
    const says = f.says ?? f.packed.length;
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(method, 10);
    if (!sums.has(f.packed)) sums.set(f.packed, crc32(method ? inflateRawSync(f.packed) : f.packed));
    c.writeUInt32LE(sums.get(f.packed)!, 16);
    c.writeUInt32LE(f.packed.length, 20);
    c.writeUInt32LE(says, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(onTop ? 0 : at, 42);
    list.push(c, name);
    if (onTop && i > 0) continue;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(method, 8);
    h.writeUInt16LE(name.length, 26);
    body.push(h, name, f.packed);
    at += 30 + name.length + f.packed.length;
  }
  const listed = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(listed.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...body, listed, end]);
}
const small = (n: number, from = 0): Raw[] => Array.from({ length: n }, (_x, i) => ({ name: `${from + i}.txt`, packed: Buffer.from('x') }));

function tarHeader(name: string, size: number, type = '0'): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 'latin1');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  h.write('        ', 148);
  h.write(type, 156);
  h.write(`${h.reduce((n, x) => n + x, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}
const emptyFiles = (n: number): Buffer => Buffer.concat([...Array.from({ length: n }, (_x, i) => tarHeader(`${i}.bin`, 0)), Buffer.alloc(1024)]);

const options = (o: Partial<IntakeOptions> = {}): IntakeOptions => ({ account: 'a', own: [], timeZone: 'UTC', allReaders, final: true, now: () => new Date('2026-03-03T00:00:00Z'), log: () => undefined, ...o });
/** What becomes of a file: its items, and what the person is told. */
async function become(file: InFile, o: Partial<IntakeOptions> = {}): Promise<{ readonly items: readonly string[]; readonly told: readonly string[] }> {
  const items: string[] = [];
  try {
    for await (const c of readFiles([file], options(o), { waiting: new Map(), unread: [] })) items.push(`${c.kind} ${c.title ?? c.text ?? ''}`);
  } catch (err) {
    if (!(err instanceof FilesProblem)) throw err;
    return { items, told: err.files.map((p) => p.message) };
  }
  return { items, told: [] };
}
const tooMany = (name: string) => `"${name}" holds more than 20,000 files. That is too many to be read here. Unpack it, and bring the files in several smaller packages.`;

/** Each answer of the table, each read and each file that is written takes so many milliseconds of the run. */
const slow = (f: Feed, ms: { readonly get?: number; readonly put?: number; readonly read?: number }) => {
  const [get, put, read] = [f.table.get.bind(f.table), f.archive.put.bind(f.archive), f.intake.stream.bind(f.intake)];
  vi.spyOn(f.table, 'get').mockImplementation(((...a: Parameters<typeof get>) => (f.pass(ms.get ?? 0), get(...a))) as typeof get);
  vi.spyOn(f.archive, 'put').mockImplementation((...a) => (f.pass(ms.put ?? 0), put(...a)));
  vi.spyOn(f.intake, 'stream').mockImplementation((...a) => (f.pass(ms.read ?? 0), read(...a)));
};

/** Each read of a file of the folder takes so many milliseconds more, whatever else a test does with it. */
const slower = (f: Feed, ms: (name: string) => number): void => {
  const read = f.intake.stream.bind(f.intake);
  f.intake.stream = (...a) => (f.pass(ms(String(a[0]).split('/').at(-1)!)), read(...a));
};

describe('a package with very many files', () => {
  it('is kept whole, with a sentence that says what to do', { timeout: 120_000 }, async () => {
    expect(await become(fileOf('many.zip', rawZip(small(20_001))))).toEqual({ items: ['file many.zip'], told: [tooMany('many.zip')] });
    expect(await become(fileOf('many.tar.gz', gzipSync(emptyFiles(20_001))))).toEqual({ items: ['file many.tar.gz'], told: [tooMany('many.tar.gz')] });
  });
  it('counts all of them, however they are packed into each other', { timeout: 120_000 }, async () => {
    const halves = await makeZip({ 'a.zip': rawZip(small(10_500)), 'b.zip': rawZip(small(10_500, 10_500)) });
    expect(await become(fileOf('halves.zip', halves))).toEqual({ items: ['file halves.zip'], told: [tooMany('halves.zip')] });
  });
  it('takes the room of a TAR also when its files are empty', async () => {
    expect((await become(fileOf('empty.tar', emptyFiles(3000)), { mostUnpacked: MB })).told).toEqual(['"empty.tar" holds more than 1 MB when it is unpacked. That is too much to be read here.']);
    expect((await become(fileOf('empty.tar', emptyFiles(1000)), { mostUnpacked: MB })).told).toEqual([]);
  });
  it('a name of a TAR has an end', async () => {
    const long = Buffer.alloc(2 * MB, 0x61);
    const tar = Buffer.concat([tarHeader('long', long.length, 'L'), long, tarHeader('x', 0), Buffer.alloc(1024)]);
    const all = async () => {
      for await (const _f of readTar((async function* () { yield tar; })()));
    };
    await expect(all()).rejects.toMatchObject({ kind: 'format' });
    // One that is only longer than a title is read, and cut.
    const name = `${'folder/'.repeat(200)}table.csv`;
    const got = await become(fileOf('names.tar', await makeTar({ [name]: 'Date,From,To,Message\n2026-03-02 09:00:00,pat@example.com,kim@example.net,Hello\n' })));
    expect(got.items.filter((i) => i.startsWith('message'))).toHaveLength(1);
  });
});

describe('a ZIP that says something wrong about itself', () => {
  it('is damaged when its files lie on top of each other, and that is known at once', async () => {
    const packed = deflateRawSync(Buffer.alloc(MB, 0x41));
    const zip = rawZip(Array.from({ length: 5000 }, (_x, i) => ({ name: `${i}.csv`, packed, says: MB, method: 8 as const })), true);
    expect(zip.length).toBeLessThan(MB);
    const from = performance.now();
    expect(await become(fileOf('same.zip', zip))).toEqual({ items: ['file same.zip'], told: ['The ZIP file is damaged or not complete.'] });
    expect(performance.now() - from).toBeLessThan(2000);
  });
  it('is not read when it grows to far more than its own size', async () => {
    const packed = deflateRawSync(Buffer.alloc(MB, 0x41));
    const zip = rawZip(Array.from({ length: 40 }, (_x, i) => ({ name: `${i}.txt`, packed, says: MB, method: 8 as const })));
    expect(zip.length * 200).toBeLessThan(40 * MB);
    expect((await become(fileOf('grows.zip', zip), { mostUnpacked: MB })).told).toEqual([expect.stringMatching(/^"grows\.zip" holds more than \d+ MB when it is unpacked\./)]);
    // With room for all of it, it is read.
    expect((await become(fileOf('grows.zip', zip), { mostUnpacked: 50 * MB })).told).toEqual([]);
  });
  it('a file that isn\'t packed must be as long as it says', async () => {
    const [good, wrong] = await openZip(rawZip([{ name: 'good.txt', packed: Buffer.from('hello') }, { name: 'wrong.txt', packed: Buffer.alloc(MB), says: 5 }]));
    expect(Buffer.from(await good.bytes()).toString()).toBe('hello');
    await expect(wrong.bytes(100)).rejects.toMatchObject({ kind: 'format' });
    await expect((async () => { for await (const _p of wrong.stream()); })()).rejects.toMatchObject({ kind: 'format' });
  });
});

describe('a package that takes longer to open than a run has', () => {
  const table = (n: number) => `Date,From,To,Message\n2026-03-02 09:${String(n % 60).padStart(2, '0')}:00,pat@example.com,kim@example.net,Message ${n}\n`;
  it('goes on where the time was over, and looks at no file twice', async () => {
    const looked: string[] = [];
    const reader = defineReader({
      id: 'texts', name: 'Texts', endings: ['.txt'],
      look: (f) => (looked.push(f.name), { sure: /[02468]\.txt$/.test(f.name) ? 90 : 0 }),
      async *read(_ctx, files) {
        for (const f of files) yield { sourceId: f.name, account: 'a', kind: 'message', original: { name: f.name, type: 'text/plain', data: await f.bytes() } };
      },
    });
    const zip = rawZip(small(100));
    const stored: string[] = [];
    let before = {};
    let runs = 0;
    for (let through = false; !through; ) {
      expect((runs += 1)).toBeLessThan(20);
      const at = looked.length;
      const looks = new Looks(JSON.parse(JSON.stringify(before)));
      try {
        for await (const c of readFiles([fileOf('many.zip', zip)], options({ allReaders: [reader], keepFiles: false, looks, noteStored: true, timeShort: () => looked.length - at >= 30 }), { waiting: new Map(), unread: [] })) stored.push(c.sourceId);
        through = true;
      } catch (err) {
        if (!(err instanceof Problem) || err.more.code !== TIME_UP) throw err;
      }
      before = looks.kept();
    }
    expect(runs).toBe(4);
    // The package itself is looked at in each run, each file in it once.
    expect(looked.filter((n) => n !== 'many.zip')).toHaveLength(100);
    expect(stored).toHaveLength(50);
    expect(new Set(stored).size).toBe(50);
    expect(Object.values(before)).toEqual([expect.stringContaining(`${STORED}${NOBODY}`)]);
  });
  it('comes out of a folder in several runs, each message once', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'many.zip': await makeZip(Object.fromEntries(Array.from({ length: 120 }, (_x, i) => [`${i}.csv`, table(i)]))) });
    const stream = f.intake.stream.bind(f.intake);
    vi.spyOn(f.intake, 'stream').mockImplementation((...a: Parameters<typeof stream>) => {
      f.pass(5000);
      return stream(...a);
    });
    const states: string[] = [];
    for (let i = 0; i < 30 && states.at(-1) !== 'done'; i++) {
      states.push((await f.run(f.id)).state);
      f.pass(HOUR);
    }
    expect(states.length).toBeGreaterThan(2);
    expect(states.at(-1)).toBe('done');
    const texts = f.items().filter((i) => i.kind === 'message').map((i) => i.text);
    expect(texts).toHaveLength(120);
    expect(new Set(texts).size).toBe(120);
    expect(f.items().filter((i) => i.kind === 'file').map((i) => i.title)).toEqual(['many.zip']);
    expect([...f.intake.all.keys()]).toEqual([]);
    expect((await f.connection(f.id)).lastError).toBeUndefined();
  });
});

describe('a file that takes many runs', () => {
  const mail = (i: number) => `From pat@example.com Mon Mar  2 10:00:00 2026\r\nFrom: Pat <pat@example.com>\r\nTo: kim@example.net\r\nSubject: S${i}\r\nDate: Mon, 2 Mar 2026 10:00:00 -0500\r\nMessage-ID: <${i}@example.com>\r\n\r\nHello ${i}\r\n\r\n`;
  const mbox = (n: number) => Array.from({ length: n }, (_x, i) => mail(i)).join('');
  const BEHIND = 'Date,From,To,Message\n2026-03-02 09:00:00,pat@example.com,kim@example.net,The file behind it\n';
  const behind = (f: Feed) => single(f).some((i) => i.text === 'The file behind it');

  /** Runs until nothing is left to do. Gives how each run ended. */
  const runs = async (f: Feed, budget: number, most: number): Promise<string[]> => {
    const states: string[] = [];
    while (states.length < most && states.at(-1) !== 'done') {
      states.push((await f.run(f.id, budget)).state);
      f.pass(60_000);
    }
    return states;
  };

  it('a large mailbox goes on behind what is stored, and the file behind it is read', { timeout: 120_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'all.mbox': mbox(700), 'later.csv': BEHIND });
    // A run has 40 seconds for it. To look up all 700 again would take 73.
    slow(f, { get: 105, put: 20 });
    const states = await runs(f, 100_000, 30);
    expect(states.slice(0, -1).every((s) => s === 'more')).toBe(true);
    expect(states.at(-1)).toBe('done');
    expect(states.length).toBeGreaterThan(3);
    expect(new Set(single(f).map((i) => i.text?.trim()).filter((t) => t?.startsWith('Hello'))).size).toBe(700);
    expect(single(f)).toHaveLength(701);
    expect(behind(f)).toBe(true);
    expect([...f.intake.all.keys()]).toEqual([]);
    expect((await f.connection(f.id)).partError).toBeUndefined();
  });

  it('messages that stay as they are stored don\'t shift the place where the next run goes on', { timeout: 60_000 }, async () => {
    const f = await feed('sms-backup-restore', { door: 's3' });
    const picture = (i: number, data: string) => `<mms date="${1770995100000 + i}" msg_box="1" address="+15555550101" m_type="132" m_id="m${i}"><parts><part seq="0" ct="image/png" name="${i}.png" cl="${i}.png" text="null"${data} /></parts><addrs><addr address="+15555550101" type="137" /></addrs></mms>`;
    const words = (i: number) => `<sms address="+15555550101" date="${1770996100000 + i}" type="1" body="Hello ${i}" />`;
    const backup = (inside: string) => `<?xml version="1.0"?><smses count="1">${inside}</smses>`;
    const many = (n: number, one: (i: number) => string) => Array.from({ length: n }, (_x, i) => one(i)).join('');
    await intoFolder(f, { 'sms-20260302.xml': backup(many(150, (i) => picture(i, ' data="cm9zZQ=="'))) });
    await f.runToEnd(f.id);
    expect(single(f)).toHaveLength(150);
    // The next backup was made without the pictures.
    await intoFolder(f, { 'sms-20260303.xml': backup(many(150, (i) => picture(i, '')) + many(300, words)) });
    slow(f, { get: 105, put: 20 });
    const states = await runs(f, 100_000, 30);
    expect(states.length).toBeGreaterThan(2);
    expect(states.at(-1)).toBe('done');
    expect(new Set(single(f).filter((i) => i.text?.startsWith('Hello')).map((i) => i.text)).size).toBe(300);
    expect(single(f)).toHaveLength(450);
    expect(single(f).filter((i) => i.files.some((x) => x.role === 'attachment'))).toHaveLength(150);
  });

  it('what is stored is looked up sixteen at a time', async () => {
    let open = 0;
    let most = 0;
    const known = async () => {
      most = Math.max(most, (open += 1));
      await new Promise((r) => setTimeout(r, 1));
      open -= 1;
      return true;
    };
    const filling: Filling = { waiting: new Map(), unread: [] };
    const given = [];
    for await (const c of readFiles([fileOf('all.mbox', Buffer.from(mbox(100)))], options({ known, keepFiles: false }), filling)) given.push(c);
    expect(given).toEqual([]);
    expect(filling.items).toBe(100);
    expect(most).toBe(16);
  });

  it('the way through what is stored ends with the time of the run, and the next one knows how far it was', async () => {
    const f = fileOf('all.mbox', Buffer.from(mbox(100)));
    let asked = 0;
    let looks = new Looks();
    const read = async (o: Partial<IntakeOptions>): Promise<void> => {
      for await (const _c of readFiles([f], options({ known: async () => (asked += 1) > 0, looks, noteStored: true, keepFiles: false, ...o }), { waiting: new Map(), unread: [] }));
    };
    // Everything is stored, and nobody has noted it. Nothing is given out, so only the reading itself can look at the time.
    await expect(read({ timeShort: () => asked >= 32 })).rejects.toMatchObject({ kind: 'limit', more: { code: TIME_UP } });
    expect(asked).toBe(32);
    looks = new Looks(looks.kept());
    // Counting them off takes time too.
    await expect(read({ timeShort: () => true })).rejects.toMatchObject({ kind: 'limit', more: { code: TIME_UP } });
    expect(asked).toBe(32);
    looks = new Looks(looks.kept());
    await read({ timeShort: () => false });
    expect(asked).toBe(100);
  });

  it('what was stored before a mail that can\'t be read isn\'t lost, and the damage is told', async () => {
    const reader = defineReader({
      id: 'lines', name: 'Lines', endings: ['.txt'], look: () => ({ sure: 90 }),
      async *read(_ctx, files) {
        for (const f of files) {
          for (let i = 0; i < 20; i++) yield { sourceId: `${f.name} ${i}`, account: 'a', kind: 'message', text: `${i}`, original: { name: 'a', type: 'text/plain', data: `${i}` } };
          throw new Problem('format', 'The end is damaged.');
        }
      },
    });
    const got = await become(fileOf('a.txt', Buffer.from('x')), { allReaders: [reader], known: async (c) => c.sourceId === 'a.txt 3' });
    expect(got.items).toEqual([...Array.from({ length: 20 }, (_x, i) => i).filter((i) => i !== 3).map((i) => `message ${i}`), 'file a.txt']);
    expect(got.told).toEqual(['The end is damaged.']);
  });

  it('no more than a few megabytes of items wait to be looked up', async () => {
    const reader = defineReader({
      id: 'large', name: 'Large', endings: ['.txt'], look: () => ({ sure: 90 }),
      async *read() {
        for (let i = 0; i < 12; i++) yield { sourceId: `${i}`, account: 'a', kind: 'message', original: { name: 'a', type: 'text/plain', data: Buffer.alloc(1.5 * MB) } };
      },
    });
    let open = 0;
    let most = 0;
    const known = async () => {
      most = Math.max(most, (open += 1));
      await new Promise((r) => setTimeout(r, 1));
      open -= 1;
      return false;
    };
    expect((await become(fileOf('a.txt', Buffer.from('x')), { allReaders: [reader], known, keepFiles: false })).items).toHaveLength(12);
    expect(most).toBe(3);
  });

  it('packages in a package are opened a few at a time', async () => {
    const zip = await makeZip(Object.fromEntries(Array.from({ length: 40 }, (_x, i) => [`${i}.csv.gz`, gzipSync(BEHIND)])));
    const f = fileOf('many.zip', zip);
    let open = 0;
    let most = 0;
    const read = f.random.read;
    const counted: InFile = { ...f, random: { size: f.size, read: async (a, b) => {
      most = Math.max(most, (open += 1));
      await new Promise((r) => setTimeout(r, 1));
      open -= 1;
      return read(a, b);
    } } };
    expect((await become(counted, { keepFiles: false })).items).toHaveLength(40);
    expect(most).toBe(16);
  });

  it('and only as many as are 32 MB together', async () => {
    const large = Buffer.alloc(12 * MB);
    const f = fileOf('many.zip', rawZip(Array.from({ length: 6 }, (_x, i) => ({ name: `${i}.zip`, packed: large }))));
    let open = 0;
    let most = 0;
    const read = f.random.read;
    const counted: InFile = { ...f, random: { size: f.size, read: async (a, b) => {
      most = Math.max(most, (open += 1));
      await new Promise((r) => setTimeout(r, 1));
      open -= 1;
      return read(a, b);
    } } };
    await become(counted);
    expect(most).toBe(2);
  });

  it('packages are counted however deep they lie', { timeout: 60_000 }, async () => {
    const half = await makeZip(Object.fromEntries(Array.from({ length: MOST_PACKED / 2 }, (_x, i) => [`${i}.csv.gz`, gzipSync(BEHIND)])));
    const many = `"day.zip" holds more than 2,000 packages`;
    expect((await become(fileOf('day.zip', await makeZip({ 'a.zip': half, 'b.zip': half })))).told).toEqual([expect.stringContaining(many)]);
  });

  it('one with more packages than can be opened is kept whole at once, and says why', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    const one = gzipSync(BEHIND);
    await intoFolder(f, { 'many.zip': await makeZip(Object.fromEntries(Array.from({ length: MOST_PACKED + 1 }, (_x, i) => [`${i}.csv.gz`, one]))), 'z-later.csv': BEHIND });
    slow(f, { read: 20 });
    expect(await runs(f, 150_000, 5)).toEqual(['done']);
    expect((await f.connection(f.id)).partError?.message).toContain('"many.zip" holds more than 2,000 packages (.zip, .gz and the like). That is too many to be read here. Unpack it, and bring the files in several smaller packages. The file is kept as it is.');
    expect(f.items().find((i) => i.title === 'many.zip')?.extra).toMatchObject({ unread: true });
    expect(behind(f)).toBe(true);
    expect([...f.intake.all.keys()]).toEqual([]);
  });

});

describe('a file that is too much for a run', () => {
  const T = (text: string) => `Date,From,To,Message\n2026-03-02 09:00:00,pat@example.com,kim@example.net,${text}\n`;
  /** So many packages in one that no run can open all of them when each read takes a second. */
  const heavy = (text = 'inner') => makeZip(Object.fromEntries(Array.from({ length: 200 }, (_x, i) => [`${i}.csv.gz`, gzipSync(T(text))])));
  const texts = (f: Feed) => single(f).map((i) => i.text?.trim());
  /** The counts of all files. One that only wasn't given out is noted without a count. */
  const tries = (f: Feed) => [...f.table.rows.values()].filter((r) => r.sk === 'TRIES').flatMap((r) => Object.values(r.of as KeptTries['of']).map(([n]) => n)).filter((n) => n > 0);
  const whole = (f: Feed) => f.items().filter((i) => i.extra?.unread).map((i) => i.title);

  /** Every run that reads one of these files never ends, as when the memory is full. Gives how often that happened. */
  const deadly = (f: Feed, name: string, times = Infinity) => {
    const deaths = { n: 0, over: () => undefined as void };
    const read = f.intake.stream.bind(f.intake);
    vi.spyOn(f.intake, 'stream').mockImplementation((...a) => {
      if (!String(a[0]).endsWith(name) || deaths.n >= times) return read(...a);
      deaths.n += 1;
      deaths.over();
      return new Promise<never>(() => undefined);
    });
    return deaths;
  };
  /** Looks whenever one is due, for so many hours. `before`: called before each run. */
  const looks = async (f: Feed, hours: number, o: { readonly deaths?: { over: () => void }; readonly before?: (run: number) => Promise<void> } = {}): Promise<string[]> => {
    const states: string[] = [];
    for (const end = f.deps.now().getTime() + hours * HOUR; f.deps.now().getTime() < end; ) {
      const c = await f.connection(f.id);
      const now = f.deps.now().toISOString();
      if (c.nextRunAt <= now && !(c.runningUntil && c.runningUntil > now)) {
        await o.before?.(states.length);
        const died = new Promise<string>((r) => { if (o.deaths) o.deaths.over = () => r('died'); });
        states.push(await Promise.race([f.run(f.id, 100_000).then((r) => r.state), died]));
      }
      f.pass(5 * 60_000);
    }
    return states;
  };

  it('is tried five times within a day while the others are read, and is kept whole then', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'many.zip': await heavy(), 'z-later.csv': T('behind') });
    slow(f, { read: 1000 });
    expect((await looks(f, 1)).slice(0, 3)).toEqual(['more', 'more', 'done']);
    expect(texts(f)).toEqual(['behind']);
    expect(tries(f)).toEqual([2]);
    expect((await f.connection(f.id)).partError).toMatchObject({ part: 'many.zip', message: expect.stringContaining('"many.zip" was too much for 2 runs. The file waits and is tried again, 5 times in all, the last time a day after the first. Then it is kept as it is.') });
    const states = await looks(f, 22.5);
    expect(states.filter((s) => s === 'more')).toHaveLength(2);
    expect(whole(f)).toEqual([]);
    await looks(f, 2);
    expect(whole(f)).toEqual(['many.zip']);
    expect(await f.intake.list(`intake/${f.id}/`)).toMatchObject({ files: [] });
    // The owner hears of it by name, and nobody says that the connection doesn't work.
    expect(f.mails.map((m) => m.subject)).toEqual([expect.stringContaining('has a problem with one part'), expect.stringContaining('works again')]);
    expect(f.mails[0].text).toContain('many.zip');
    const said = [...f.table.rows.values()].filter((r) => r.pk === `ERR#${f.id}`).map((r) => String(r.message));
    expect(said.at(-1)).toContain('"many.zip" is too much to be read here: 5 tries didn\'t get on with it. Bring it in several smaller files. The file is kept as it is.');
    expect(tries(f)).toEqual([]);
  });

  it('is counted also when a file that sorts before it is read in every run', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'many.zip': await heavy(), 'z-later.csv': T('behind') });
    slow(f, { read: 1000 });
    const before = (run: number) => intoFolder(f, { [`20260302-${run}.csv`]: T(`small ${run}`) });
    const states = await looks(f, 26, { before });
    expect(states.filter((s) => s === 'more')).toHaveLength(5);
    expect(whole(f)).toEqual(['many.zip']);
    expect(texts(f)).toContain('behind');
    expect(texts(f).filter((t) => t?.startsWith('small'))).toHaveLength(states.length);
  });

  it('is counted also when the run dies on it, and the file behind it is read at once', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'a-heavy.csv': T('heavy'), 'b.csv': T('behind') });
    const deaths = deadly(f, 'a-heavy.csv', 5);
    expect((await looks(f, 1, { deaths })).slice(0, 3)).toEqual(['died', 'died', 'done']);
    expect(texts(f)).toEqual(['behind']);
    await looks(f, 25, { deaths });
    expect(deaths.n).toBe(5);
    expect(whole(f)).toEqual(['a-heavy.csv']);
    expect([...f.intake.all.keys()]).toEqual([]);
    expect(f.mails[0].text).toContain('a-heavy.csv');
    expect(f.mails.filter((m) => m.subject.includes('doesn\'t work'))).toEqual([]);
  });

  it('is tried once a day when it can\'t even be kept as it is, and the others go on', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'a-heavy.csv': T('heavy') });
    const deaths = deadly(f, 'a-heavy.csv');
    await looks(f, 25, { deaths });
    expect(deaths.n).toBe(6);
    await intoFolder(f, { 'b.csv': T('behind') });
    await looks(f, 24 * 10, { deaths });
    expect(deaths.n).toBe(16);
    expect(texts(f)).toEqual(['behind']);
    expect(f.intake.all.size).toBe(1);
    expect((await f.connection(f.id)).partError?.message).toContain('"a-heavy.csv" is too much to be read here, and even to be kept as it is. It is tried again once a day. Take it out of the folder');
  });

  it('is nothing of the kind when the store is down, however often', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'a.csv': T('first'), 'b.csv': T('second') });
    const down = Object.assign(new Error('made-up outage'), { $metadata: { httpStatusCode: 503 } });
    const [read, put] = [f.intake.stream.bind(f.intake), f.archive.put.bind(f.archive)];
    for (const broken of [vi.spyOn(f.intake, 'stream'), vi.spyOn(f.archive, 'put')]) {
      broken.mockRejectedValue(down);
      expect((await looks(f, 40)).every((s) => s === 'failed')).toBe(true);
      expect(tries(f)).toEqual([]);
      broken.mockImplementation((broken === (f.intake.stream as unknown) ? read : put) as never);
    }
    f.pass(12 * HOUR);
    await looks(f, 1);
    expect(texts(f).sort()).toEqual(['first', 'second']);
    expect(whole(f)).toEqual([]);
  });

  it('is forgotten when it was read after all', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'many.zip': await heavy() });
    const at = { read: 1000 };
    slow(f, at);
    await looks(f, 17);
    expect(tries(f)).toEqual([4]);
    // The store answers quickly again: it is read like any other file.
    at.read = 1;
    await looks(f, 9);
    expect(texts(f)).toEqual(['inner']);
    expect(whole(f)).toEqual([]);
    expect(tries(f)).toEqual([]);
    expect(f.intake.all.size).toBe(0);
  });

  it('is not counted when the run got on with it, by however little', async () => {
    const [a, b] = [fileOf('a.zip', Buffer.from('a')), fileOf('b.zip', Buffer.from('b'))];
    const now = new Date('2026-03-02T12:00:00Z');
    let [written, place]: [KeptTries, string] = [{ of: {} }, ''];
    const next = (files = [a, b]) => new Tries({ kept: written, now, files, write: async (t) => void (written = t), place: () => place });
    let t = next();
    await t.begin(a);
    await t.begin(b);
    expect([t.sum, Object.keys(written.of).length, written.at], 'only the one that is being read').toEqual([1, 1, 'b.zip']);
    t.timeUp();
    await t.end();
    t = next();
    expect([t.of(a), t.of(b), t.due([a, b])]).toEqual([0, 1, [b]]);
    await t.begin(b);
    place = 'one sign further';
    t.timeUp();
    await t.end();
    expect(written).toEqual({ of: {} });
    // A run that ends in order in the middle of a file is no try, and what is known of a file that is gone is forgotten.
    t = next();
    await t.begin(a);
    t.timeUp();
    await t.end();
    t = next();
    await t.begin(a);
    await t.end();
    expect(next().of(a)).toBe(1);
    t = next([b]);
    expect(t.sum).toBe(0);
    await t.end();
    expect(written).toEqual({ of: {} });
  });

  it('belongs to exactly this file, and is forgotten only when the file is gone if it is only kept as it is', async () => {
    const [a, b, c, d] = ['a.zip', 'b.zip', 'c.zip', 'd.zip'].map((name) => ({ ...fileOf(name, Buffer.from('x')), modified: '2026-03-01T00:00:00.000Z' }));
    let written: KeptTries = { of: {} };
    let now = new Date('2026-03-02T12:00:00Z');
    const next = (files: readonly InFile[] = [a, b, c, d]) => new Tries({ kept: written, now, files, write: async (t) => void (written = t), place: () => '' });
    const once = async (f: InFile) => {
      const t = next();
      await t.begin(f);
      t.timeUp();
      await t.end();
      now = new Date(now.getTime() + HOUR);
    };
    for (let i = 0; i < 5; i++) await once(a);
    await once(c);
    await once(b);
    expect(next().givenUp(a)).toBe(true);
    now = new Date(now.getTime() + 24 * HOUR);
    expect(next().due([a, b, c, d]).map((f) => f.name), 'the oldest first, and at the end what is only kept').toEqual(['c.zip', 'b.zip', 'a.zip']);
    // Another file that takes its name.
    for (const other of [{ ...a, size: 2 }, { ...a, modified: '2026-03-02T00:00:00.000Z' }]) expect(next([other, b]).of(other)).toBe(0);
    let t = next();
    await t.begin(a);
    t.through([a, b]);
    await t.end();
    expect([next().of(a), next().of(b)]).toEqual([5, 0]);
    // One at which a run broke off by another fault comes last, and the one that did it just now behind the others.
    for (const f of [d, a, d, c]) {
      t = next();
      await t.begin(f);
      now = new Date(now.getTime() + 60_000);
      await next().end();
      await t.end({ at: f === c ? c : undefined });
    }
    expect(next().of(d)).toBe(0);
    expect(next().due([a, b, c, d]).map((f) => f.name)).toEqual(['a.zip', 'd.zip', 'c.zip']);
  });

  it('is begun only when there is time for it, and hears nothing of it after its first try', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'a-heavy.csv': T('heavy') });
    const deaths = deadly(f, 'a-heavy.csv');
    expect(await looks(f, 0.05, { deaths })).toEqual(['died']);
    // Each file is read four times, so they take 22 and 54 seconds of a run of 100.
    await intoFolder(f, { 'b.csv': T('first'), 'c.csv': T('second'), 'd.csv': T('third') });
    slower(f, (name) => ({ 'b.csv': 5500, 'c.csv': 5500, 'd.csv': 13_500 })[name] ?? 0);
    const once = () => {
      const died = new Promise<string>((r) => { deaths.over = () => r('died'); });
      return Promise.race([f.run(f.id, 100_000).then((r) => r.state), died]);
    };
    expect(await once()).toBe('more');
    expect(texts(f), 'the third one would be begun for nothing').toEqual(['first', 'second']);
    expect([deaths.n, tries(f)]).toEqual([1, [1]]);
    expect((await f.connection(f.id)).partError, 'one try says nothing yet').toBeUndefined();
    // Now all the others are through, but the heavy one gets a run with more than half of the time left.
    expect(await once()).toBe('more');
    expect(texts(f)).toEqual(['first', 'second', 'third']);
    expect([deaths.n, tries(f)]).toEqual([1, [1]]);
  });

  it.each([[5, '"a-heavy.csv" was too much for 5 runs. The file waits'], [6, '"a-heavy.csv" is too much to be read here, and even to be kept as it is.']] as const)('says what is true after %i tries', { timeout: 60_000 }, async (n, sentence) => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'a-heavy.csv': T('heavy') });
    await looks(f, 0.05, { deaths: deadly(f, 'a-heavy.csv') });
    const row = [...f.table.rows.values()].find((r) => r.sk === 'TRIES')!;
    const [[key, [, since]]] = Object.entries(row.of as KeptTries['of']);
    await f.table.put({ ...row, of: { [key]: [n, since] } } as never);
    // Another file takes so long that this one isn't begun.
    await intoFolder(f, { 'b.csv': T('first') });
    slower(f, () => 20_000);
    await f.run(f.id, 100_000);
    expect((await f.connection(f.id)).partError?.message).toContain(sentence);
  });

  it('is told before other trouble', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'z-heavy.csv': T('heavy') });
    const deaths = deadly(f, 'z-heavy.csv', 5);
    let there = false;
    await looks(f, 25, { deaths, before: async () => { if (deaths.n === 5 && !there) await intoFolder(f, { 'a.zip': 'PK no ZIP file at all' }), there = true; } });
    const said = [...f.table.rows.values()].filter((r) => r.pk === `ERR#${f.id}`).map((r) => String(r.message)).at(-1);
    expect(said).toMatch(/^z-heavy\.csv: .*5 tries didn't get on with it.* Also: "a\.zip"\.$/);
  });

  it('that gets on by a few messages in each run is never given up, though every run dies', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'box.csv': `Date,From,To,Message\n${Array.from({ length: 80 }, (_x, i) => `2026-03-02 09:00:00,pat@example.com,kim@example.net,m${i}\n`).join('')}` });
    const deaths = { n: 0, over: () => undefined as void };
    const put = f.archive.put.bind(f.archive);
    let stored = 0;
    vi.spyOn(f.archive, 'put').mockImplementation((...a) => {
      if (!String(a[0]).endsWith('item.json') || ++stored <= 10) return put(...a);
      stored = 0;
      deaths.n += 1;
      deaths.over();
      return new Promise<never>(() => undefined);
    });
    await looks(f, 40, { deaths });
    expect(deaths.n).toBeGreaterThan(5);
    expect(texts(f)).toHaveLength(80);
    expect(whole(f)).toEqual([]);
  });

  it('is counted also when its messages are on their way, but none of them is stored', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'box.csv': `Date,From,To,Message\n${Array.from({ length: 30 }, (_x, i) => `2026-03-02 09:00:00,pat@example.com,kim@example.net,${i ? `m${i}` : 'kills'}\n`).join('')}`, 'later.csv': T('behind') });
    const deaths = { n: 0, over: () => undefined as void };
    const put = f.archive.put.bind(f.archive);
    // From then on nothing of this run is stored any more, as when the memory is full.
    let dead = false;
    vi.spyOn(f.archive, 'put').mockImplementation((...a) => {
      const text = a[1] instanceof Uint8Array ? Buffer.from(a[1]).toString() : '';
      if (!dead && (!text.includes('kills') || text.startsWith('Date,'))) return put(...a);
      if (!dead) deaths.n += 1;
      dead = true;
      deaths.over();
      return new Promise<never>(() => undefined);
    });
    // The run that died first comes to rest here, or what it still had on its way would be stored in the next one's time.
    await looks(f, 26, { deaths, before: async () => { await new Promise((r) => setTimeout(r, 100)); dead = false; } });
    expect(deaths.n).toBe(5);
    expect(whole(f)).toEqual(['box.csv']);
    expect(texts(f)).toContain('behind');
  });

  it('is named also when every run dies, before anything else can be told', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'a1.csv': T('1'), 'a2.csv': T('2'), 'a3.csv': T('3'), 'a4.csv': T('4') });
    const deaths = deadly(f, '.csv');
    const states = await looks(f, 30, { deaths });
    expect(states.filter((s) => s === 'done' || s === 'more'), 'no run comes to its end').toEqual([]);
    expect((await f.connection(f.id)).lastError?.message).toMatch(/stopped before it was finished .* The file it had begun last was "a\d\.csv"\. It is tried again by itself\.$/);
    expect(f.mails).toHaveLength(1);
    expect(f.mails[0].text).toMatch(/begun last was "a\d\.csv"/);
  });

  it('with others: all of them are named, also in the e-mail that says that it works again', { timeout: 120_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    for (let i = 0; i < 4; i++) await intoFolder(f, { [`many${i}.zip`]: await heavy(`${i}`) });
    slow(f, { read: 1000 });
    await looks(f, 3);
    expect((await f.connection(f.id)).partError?.message).toMatch(/^many0\.zip: .* Also: "many1\.zip", "many2\.zip" and "many3\.zip"\.$/);
    await looks(f, 27);
    expect(whole(f).sort()).toEqual(['many0.zip', 'many1.zip', 'many2.zip', 'many3.zip']);
    expect(f.mails.map((m) => m.subject)).toEqual([expect.stringContaining('has a problem with one part'), expect.stringContaining('works again')]);
    expect(f.mails[0].text).toContain('Also: "many1.zip"');
    expect(f.mails[0].text).not.toContain('without being read');
    expect(f.mails[1].text).toContain('Since the last e-mail 4 files were kept without being read into single messages: "many0.zip", "many1.zip", "many2.zip" and "many3.zip". In the archive they stand as files.');
    // Each of them is named in one e-mail only.
    expect((await f.connection(f.id)).unread).toBeUndefined();
  });

  it('one after the other: several of them, none is a fault of the service', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'a.zip': await heavy('a'), 'b.zip': await heavy('b'), 'c.zip': await heavy('c'), 'd.csv': T('behind') });
    slow(f, { read: 1000 });
    const states = await looks(f, 27);
    expect(states).not.toContain('failed');
    expect(states.filter((s) => s === 'more')).toHaveLength(15);
    expect(whole(f).sort()).toEqual(['a.zip', 'b.zip', 'c.zip']);
    expect(texts(f)).toEqual(['behind']);
  });

  it('of a delivery holds back what may belong to it, and nothing else', { timeout: 60_000 }, async () => {
    const f = await feed('avaya', { door: 's3' });
    const list = (n: number) => `callid,start,caller,called,duration,file\n${n},2026-03-0${n} 10:00:00,5555550100,5555550101,60,${n}.wav\n`;
    await intoFolder(f, { 'calls-260302.csv': `${list(2)}${' '.repeat(500)}`, '260302/2.wav': 'RIFF 2', 'calls-260303.csv': list(3), '260303/3.wav': 'RIFF 3' });
    const deaths = deadly(f, 'calls-260302.csv');
    await looks(f, 20, { deaths });
    expect(single(f).map((i) => [i.sourceId, i.kind])).toEqual([['3', 'recording']]);
    expect(deaths.n, 'no other file is taken for it').toBe(4);
    expect(f.intake.all.size).toBe(2);
    expect((await f.connection(f.id)).partError?.message).toMatch(/"calls-260302\.csv" was too much for 4 runs\..* 1 recording waits with it\.$/);
  });

  const calls = (day: string, n: number) => `callid,start,caller,called,duration,file\n${Array.from({ length: n }, (_x, i) => `${day}${i},2026-03-02 10:00:00,5555550100,5555550101,60,${day}-${i}.wav\n`).join('')}`;
  const sounds = (day: string, n: number) => Object.fromEntries(Array.from({ length: n }, (_x, i) => [`${day}-${i}.wav`, `RIFF ${day} ${i}`]));
  const lone = (f: Feed) => single(f).filter((i) => i.extra?.withoutCallDetails).map((i) => i.title);
  /** The first call of this kind never ends. */
  const dieOnce = (f: Feed, what: 'remove' | 'stream', name: string) => {
    const deaths = { n: 0, over: () => undefined as void };
    const real = (f.intake[what] as (...a: unknown[]) => unknown).bind(f.intake);
    vi.spyOn(f.intake, what as 'stream').mockImplementation(((...a: unknown[]) => {
      if (deaths.n || !String(a[0]).endsWith(name)) return real(...a);
      deaths.n += 1;
      deaths.over();
      return new Promise<never>(() => undefined);
    }) as never);
    return deaths;
  };

  it.each([
    ['avaya', async () => ({ 'calls-260304.csv': calls('260304', 3), 'snd-260304.zip': await makeZip(sounds('260304', 3)) }), 3],
    ['calabrio', async () => ({ 'a-260304.csv': 'Contact ID,Contact Type,Calling Number,Called Number,Date,Time,Time Zone,Call Duration\n700001,CALL,5555550100,5555550101,04/03/2026,10:00:00,America/New_York,60\n', 'snd-260304.zip': await makeZip({ '700001.wav': 'RIFF 1' }) }), 1],
    ['verint-verba', async () => ({ 'a.xml': '<?xml version="1.0"?><verbacdr><id>x1</id><start_time>2026-03-04 10:00:00</start_time><end_time>2026-03-04 10:01:00</end_time><modality_id>voice</modality_id></verbacdr>', 'z.zip': await makeZip({ 'a.wav': 'RIFF 1' }) }), 1],
  ] as const)('of a delivery keeps its list, though its calls are stored already: no recording twice (%s)', { timeout: 60_000 }, async (service, files, n) => {
    const f = await feed(service, { door: 's3' });
    await intoFolder(f, await files());
    // Everything is stored, but the files can't be taken away. Then a run dies while the ZIP is opened.
    const remove = f.intake.remove.bind(f.intake);
    const broken = vi.spyOn(f.intake, 'remove').mockRejectedValue(Object.assign(new Error('made-up outage'), { $metadata: { httpStatusCode: 503 } }));
    expect((await f.run(f.id, 100_000)).state).toBe('failed');
    expect(single(f)).toHaveLength(n);
    broken.mockImplementation(remove);
    f.pass(HOUR);
    const deaths = dieOnce(f, 'stream', '.zip');
    await looks(f, 40, { deaths });
    expect(deaths.n).toBe(1);
    expect(f.intake.all.size).toBe(0);
    expect([single(f).length, lone(f)]).toEqual([n, []]);
  });

  it('of a delivery holds its list for 30 days, and no longer', { timeout: 120_000 }, async () => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'calls-260304.csv': calls('260304', 2), 'snd-260304.zip': await makeZip(sounds('260304', 2)) });
    const broken = vi.spyOn(f.intake, 'remove').mockRejectedValueOnce(new Error('made-up outage')).mockRejectedValueOnce(new Error('made-up outage'));
    await f.run(f.id, 100_000);
    broken.mockRestore();
    const names = () => [...f.intake.all.keys()].map((k) => k.split('/').at(-1));
    const deaths = deadly(f, 'snd-260304.zip');
    await looks(f, 24 * 29, { deaths });
    expect(names()).toEqual(['calls-260304.csv', 'snd-260304.zip']);
    await looks(f, 24 * 3, { deaths });
    expect(names()).toEqual(['snd-260304.zip']);
    expect(single(f)).toHaveLength(2);
  });

  it('is the one that was tried, not the largest beside it', { timeout: 60_000 }, async () => {
    const f = await feed('avaya', { door: 's3' });
    // The large list waits for recordings that never come, so it is read in each run too.
    await intoFolder(f, { 'calls-260302.csv': calls('260302', 1), ...sounds('260302', 1) });
    await intoFolder(f, { 'calls-260305.csv': calls('260305', 50) }, 0);
    const deaths = deadly(f, 'calls-260302.csv');
    await looks(f, 17, { deaths });
    const row = [...f.table.rows.values()].find((r) => r.sk === 'TRIES')!;
    expect(row.at, 'nothing is being read now').toBeUndefined();
    expect((await f.connection(f.id)).partError?.message).toMatch(/^calls-260302\.csv: "calls-260302\.csv" was too much for \d runs\. [^"]*$/);
    // The first time nobody could know which of them it was.
    expect([deaths.n, tries(f)]).toEqual([5, [4]]);
  });

  it('is counted also while it is kept as it is, and sound never in place of the list beside it', async () => {
    const begun: string[] = [];
    const files = [fileOf('big.wav', Buffer.alloc(5000)), fileOf('small.csv', Buffer.from(calls('260302', 1))), fileOf('large.csv', Buffer.from(calls('260303', 20)))];
    const kept: string[] = [];
    for await (const c of readFiles(files, options({ readers: ['recordings'], begins: async (f) => void begun.push(f.name) }), { waiting: new Map(), unread: [] })) if (c.kind === 'file') kept.push(`${c.title} after ${begun.at(-1)}`);
    expect(begun[0]).toBe('large.csv');
    expect(begun).not.toContain('big.wav');
    expect(kept.sort()).toEqual(['large.csv after large.csv', 'small.csv after small.csv']);
  });

  it('is a list: how many recordings are stored without it is told', { timeout: 60_000 }, async () => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'calls-260304.csv': calls('260304', 3), ...sounds('260304', 3) });
    const deaths = deadly(f, 'calls-260304.csv', 5);
    await looks(f, 30, { deaths });
    expect(lone(f)).toHaveLength(3);
    const said = [...f.table.rows.values()].filter((r) => r.pk === `ERR#${f.id}`).map((r) => String(r.message)).at(-1);
    expect(said).toMatch(/^calls-260304\.csv: .* The file is kept as it is\. 3 recordings that waited for it are stored without their call details\.$/);
  });

  it.each([['', {}], [', also when each of them lacks a file', { transcriptionFile: { transcriptionFileName: 'not-there.json' } }]])('calls that are there already are nothing new, and what takes no further is counted%s', { timeout: 120_000 }, async (_name, more) => {
    const f = await feed('cloud9', { door: 's3' });
    const line = (i: number) => JSON.stringify({ ...more, universalCallId: `u${i}`, uniqueCallId: `c${i}`, startTime: '2026-03-02T09:00:00Z', stopTime: '2026-03-02T09:01:00Z', duration: 60, callType: 'DIALTONE', startAction: 'Initiated', nearEnd: { nearEndUserName: 'Pat' }, farEnd: { connectedNumbers: '5555550100' } });
    await intoFolder(f, { 'calls.zip': await makeZip({ 'calls.jsonl': Array.from({ length: 1500 }, (_x, i) => line(i)).join('\n') }) }, 48);
    slow(f, { get: 40 });
    const states = await looks(f, 28);
    expect(states).not.toContain('failed');
    const bringing = f.logs.filter((l) => l.includes('"capture"') && !/"stored":0\b/.test(l)).length;
    // Those that bring calls aren't tries. The five others are, and then the file is kept.
    expect(states.filter((s) => s === 'more')).toHaveLength(bringing - 1 + 5);
    expect(single(f).length).toBeGreaterThan(500);
    expect(whole(f)).toEqual(['calls.zip']);
    expect(f.intake.all.size).toBe(0);
  });
});

describe('a file that is not given out', () => {
  const T = (text: string) => `Date,From,To,Message\n2026-03-02 09:00:00,pat@example.com,kim@example.net,${text}\n`;
  const texts = (f: Feed) => single(f).map((i) => i.text?.trim()).sort();
  /** S3 says 403 for these files, as when they are locked with a key that the archive may not use. */
  const refuse = (f: Feed, ...names: string[]) => {
    const no = new Set(names);
    const read = f.intake.stream.bind(f.intake);
    vi.spyOn(f.intake, 'stream').mockImplementation(async (...a) => {
      if (no.has(String(a[0]).split('/').at(-1)!)) throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
      return read(...a);
    });
    return no;
  };
  const times = async (f: Feed, n: number, hours = 7): Promise<string[]> => {
    const states: string[] = [];
    for (let i = 0; i < n; i++) {
      states.push((await f.run(f.id, 100_000)).state);
      f.pass(hours * HOUR);
    }
    return states;
  };

  it('holds up no other one, is told by its name, and is read when the right to it is there', async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'a.csv': T('refused'), 'b.csv': T('refused too'), 'c.csv': T('behind') });
    const no = refuse(f, 'a.csv', 'b.csv');
    expect(await times(f, 3)).toEqual(['failed', 'failed', 'failed']);
    expect(texts(f)).toEqual(['behind']);
    expect((await f.connection(f.id)).lastError).toMatchObject({ kind: 'permission', message: expect.stringMatching(/^"[ab]\.csv" may not be read: the store refuses it\./) });
    expect(f.mails[0].text).toMatch(/"[ab]\.csv" may not be read/);
    // Both had their turn, so one of them alone holds up nothing either, however long it lasts.
    no.delete('b.csv');
    await times(f, 2);
    expect(texts(f)).toEqual(['behind', 'refused too']);
    expect(await times(f, 20)).not.toContain('done');
    no.clear();
    expect(await times(f, 1)).toEqual(['done']);
    expect(texts(f)).toEqual(['behind', 'refused', 'refused too']);
    expect(f.items().filter((i) => i.extra?.unread)).toEqual([]);
    expect([...f.table.rows.values()].filter((r) => r.sk === 'TRIES')).toEqual([]);
  });

  it('is the same on an SFTP server', async () => {
    const s = await fromServer('file-folder', { 'a.csv': T('refused'), 'b.csv': T('behind') });
    try {
      s.refused.add('/out/a.csv');
      expect(await times(s.feed, 2)).toEqual(['failed', 'failed']);
      expect(texts(s.feed)).toEqual(['behind']);
      expect((await s.feed.connection(s.feed.id)).lastError).toMatchObject({ kind: 'permission', message: expect.stringMatching(/^"a\.csv" may not be read: the SFTP server refuses it to this user\./) });
      s.refused.clear();
      expect(await times(s.feed, 1)).toEqual(['done']);
      expect(texts(s.feed)).toEqual(['behind', 'refused']);
    } finally {
      await s.close();
    }
  });

  it('nor does one whose message can\'t be stored', async () => {
    const f = await feed('file-folder', { door: 's3' });
    // One item is the whole file, so it is only on its way when the file is read to its end.
    const mail = (text: string) => `From: pat@example.com\r\nTo: kim@example.net\r\nSubject: Hello\r\nMessage-ID: <${text.length}@example.com>\r\nDate: Mon, 2 Mar 2026 10:00:00 -0500\r\n\r\n${text}\r\n`;
    await intoFolder(f, { 'a.eml': mail('no room'), 'b.eml': mail('behind') });
    const put = f.archive.put.bind(f.archive);
    vi.spyOn(f.archive, 'put').mockImplementation(async (...a) => {
      if (a[1] instanceof Uint8Array && Buffer.from(a[1]).includes('no room')) throw Object.assign(new Error('made-up refusal'), { $metadata: { httpStatusCode: 400 } });
      return put(...a);
    });
    await times(f, 2);
    expect(texts(f)).toEqual(['behind']);
  });

  it('comes before files that were too much, and doesn\'t keep them from their turn', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'a.csv': T('refused'), 'many.zip': await makeZip(Object.fromEntries(Array.from({ length: 200 }, (_x, i) => [`${i}.csv.gz`, gzipSync(T('inner'))]))) });
    refuse(f, 'a.csv');
    slower(f, () => 1000);
    await times(f, 14);
    expect(f.items().filter((i) => i.extra?.unread).map((i) => i.title)).toEqual(['many.zip']);
    expect([...f.intake.all.keys()].map((k) => k.split('/').at(-1))).toEqual(['a.csv']);
    // Every look fails because of the other file. The next e-mail names the one that was kept all the same.
    expect((await f.connection(f.id)).unread).toEqual({ n: 1, names: ['many.zip'] });
  });

  it('in a delivery is named, and after a day the other deliveries are read without it', { timeout: 60_000 }, async () => {
    const f = await feed('avaya', { door: 's3' });
    const calls = (n: number) => `callid,start,caller,called,duration,file\n${n},2026-03-0${n} 10:00:00,5555550100,5555550101,60,${n}.wav\n`;
    await intoFolder(f, { 'calls-260302.csv': calls(2), '260302/2.wav': 'RIFF 2', 'calls-260303.csv': calls(3), '260303/3.wav': 'RIFF 3' });
    const no = refuse(f, '2.wav');
    expect(await times(f, 1, 1)).toEqual(['failed']);
    expect((await f.connection(f.id)).lastError?.message).toContain('"2.wav" may not be read');
    await times(f, 6, 7);
    expect(single(f).map((i) => i.sourceId)).toEqual(['3']);
    expect([...f.intake.all.keys()].map((k) => k.split('/').at(-1)).sort()).toEqual(['2.wav', 'calls-260302.csv']);
    no.clear();
    expect(await times(f, 1)).toEqual(['done']);
    expect(single(f).map((i) => [i.sourceId, i.kind, i.extra?.withoutCallDetails])).toEqual([['2', 'recording', undefined], ['3', 'recording', undefined]]);
  });
});

describe('a damaged package in a package', () => {
  const table = (n: number) => `Date,From,To,Message\n2026-03-02 09:00:0${n},pat@example.com,kim@example.net,Message ${n}\n`;
  const good = { 'a.csv': table(1), 'b.csv.gz': gzipSync(table(2)), 'c.csv': table(3) };
  it.each([
    ['x.csv.gz', makeZip],
    ['x.zip', makeZip],
    ['x.tar', makeZip],
    ['x.zip', makeTar],
  ])('%s is noted, and the rest is read', async (name, pack) => {
    const f = await feed('file-folder', { door: 's3' });
    const outer = pack === makeZip ? 'day.zip' : 'day.tar';
    await intoFolder(f, { [outer]: await pack({ 'a.csv': good['a.csv'], [name]: Buffer.from('damaged '.repeat(200)), 'b.csv.gz': good['b.csv.gz'], 'c.csv': good['c.csv'] }) });
    await f.runToEnd(f.id);
    expect(single(f).map((i) => i.text)).toEqual(['Message 1', 'Message 2', 'Message 3']);
    expect((await f.connection(f.id)).partError?.message).toMatch(new RegExp(`"${name}" in "${outer}" can't be opened\\. .*The file is kept as it is\\.`));
    // The package itself is kept whole, with the reason, so that nothing is lost.
    expect(f.items().filter((i) => i.kind === 'file').map((i) => [i.title, i.extra?.unread])).toEqual([[outer, true]]);
    expect([...f.intake.all.keys()]).toEqual([]);
  });
  it('one that is locked for another key waits with its package, and the rest is read', async () => {
    const [mine, other] = [await pgpPair(), await pgpPair()];
    const f = await feed('file-folder', { door: 's3', pgpKey: mine.privateKey, pgpPassphrase: 'made-up-pass' });
    await intoFolder(f, { 'day.zip': await makeZip({ ...good, 'x.csv.gpg': await other.lock(table(9)) }) });
    await f.runToEnd(f.id);
    expect(single(f)).toHaveLength(3);
    expect(f.intake.all.size).toBe(1);
    expect((await f.connection(f.id)).partError).toMatchObject({ kind: 'key', message: expect.stringMatching(/"x\.csv\.gpg" in "day\.zip" can't be opened\..*another key.*30 days at most/) });
    await changeConnection(f.deps, f.entry, await f.connection(f.id), { fields: { pgpKey: other.privateKey } });
    f.pass(HOUR);
    await f.runToEnd(f.id);
    expect(single(f)).toHaveLength(4);
    expect(f.intake.all.size).toBe(0);
  });
  it.each([['1.csv.gz', '2.csv.gpg'], ['2.csv.gz', '1.csv.gpg']])('damaged %s and locked %s in one package: what the person can do comes first, and nothing is left out', async (damaged, locked) => {
    const [mine, other] = [await pgpPair(), await pgpPair()];
    const f = await feed('file-folder', { door: 's3', pgpKey: mine.privateKey, pgpPassphrase: 'made-up-pass' });
    const bad = { [damaged]: Buffer.from('damaged'), [locked]: await other.lock(table(9)) };
    await intoFolder(f, { 'day.zip': await makeZip({ ...Object.fromEntries(Object.entries(bad).sort()), 'a.csv': table(1), 'x1.zip': 'damaged', 'x2.zip': 'damaged' }) });
    await f.run(f.id);
    const said = (await f.connection(f.id)).partError!;
    expect(said.kind).toBe('key');
    expect(said.message).toMatch(new RegExp(`^day\\.zip: "${locked}" in "day\\.zip" can't be opened\\..*The file waits, 30 days at most, and is read when the right key is entered\\. Besides: "${damaged}" in "day\\.zip" can't be opened\\..* And 2 more problems in it\\.$`));
    expect(said.message).not.toContain('is kept as it is');
    expect(f.intake.all.size).toBe(1);
  });
  it('says how many more there are, when several of them are damaged', async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'day.zip': await makeZip({ 'a.csv': table(1), ...Object.fromEntries(Array.from({ length: 60 }, (_x, i) => [`x${i}.zip`, 'damaged'])) }) });
    await f.run(f.id);
    expect((await f.connection(f.id)).partError?.message).toMatch(/^day\.zip: "x0\.zip" in "day\.zip" can't be opened\. .* And 59 more problems in it\. The file is kept as it is\.$/);
  });
  it('one that takes too much room is no such case: the package is kept whole', async () => {
    const zip = await makeZip({ 'a.csv': table(1), 'x.csv.gz': gzipSync(Buffer.alloc(3 * MB)) });
    expect(await become(fileOf('day.zip', zip), { mostUnpacked: MB })).toEqual({ items: ['file day.zip'], told: [expect.stringContaining('"day.zip" holds more than 1 MB')] });
  });
  it('ZIP files in a ZIP have five times the room together, and no more', async () => {
    const inner = await makeZip({ 'x.bin': Buffer.from(Array.from({ length: 700 * 1024 }, (_x, i) => (i * 7919 + (i >> 8) * 104_729) & 255)) });
    const outer = (n: number) => rawZip(Array.from({ length: n }, (_x, i) => ({ name: `${i}.zip`, packed: inner })));
    const n = Math.floor((5 * MB) / inner.length);
    expect((await become(fileOf('day.zip', outer(n)), { mostUnpacked: MB })).told).toEqual([]);
    expect((await become(fileOf('day.zip', outer(n + 1)), { mostUnpacked: MB })).told).toEqual([expect.stringContaining('"day.zip" holds more than 5 MB')]);
  });
});

describe('what is known of the files in a package', () => {
  it('a file with trouble is not noted as stored, so that the trouble is told in each run', async () => {
    const reader = defineReader({
      id: 'texts', name: 'Texts', endings: ['.txt'], look: (f) => ({ sure: f.name.endsWith('.txt') ? 90 : 0 }),
      async *read(ctx, files) {
        for (const f of files) {
          yield { sourceId: f.name, account: 'a', kind: 'message', original: { name: f.name, type: 'text/plain', data: await f.bytes() } };
          if (f.name === '1.txt') ctx.fault!(f, new Problem('format', 'One sign can\'t be read.'));
        }
      },
    });
    let kept = {};
    for (const items of [['message ', 'message ', 'message ', 'file three.zip'], ['file three.zip']]) {
      const looks = new Looks(kept);
      expect(await become(fileOf('three.zip', rawZip(small(3))), { allReaders: [reader], looks, noteStored: true })).toEqual({ items, told: ['One sign can\'t be read.'] });
      kept = JSON.parse(JSON.stringify(looks.kept())) as object;
    }
    expect(Object.values(kept)).toEqual([`${STORED}a${STORED};2;1=1`]);
  });
  it('nor is a file that broke off', async () => {
    const reader = defineReader({
      id: 'texts', name: 'Texts', endings: ['.txt'], look: (f) => ({ sure: f.name.endsWith('.txt') ? 90 : 0 }),
      async *read(_ctx, files) {
        for (const f of files) {
          yield { sourceId: f.name, account: 'a', kind: 'message', original: { name: f.name, type: 'text/plain', data: await f.bytes() } };
          if (f.name === '1.txt') throw new Problem('format', 'The end is damaged.');
        }
      },
    });
    let kept = {};
    for (let run = 0; run < 2; run++) {
      const looks = new Looks(kept);
      expect((await become(fileOf('three.zip', rawZip(small(3))), { allReaders: [reader], looks, noteStored: true })).told).toEqual(['The end is damaged.']);
      kept = looks.kept();
    }
  });
  it('a file that waits has no count, or what waits in it would be left out', async () => {
    let come = false;
    const reader = defineReader({
      id: 'texts', name: 'Texts', endings: ['.txt'], look: (f) => ({ sure: f.name.endsWith('.txt') ? 90 : 0 }),
      async *read(ctx, files) {
        for (const f of files) {
          // What has come at last is given first.
          for (const i of [...(come ? [20] : []), ...Array.from({ length: 40 }, (_x, k) => k).filter((k) => !come || k !== 20)]) {
            if (i === 20 && !come) ctx.wait(f, 'The rest hasn\'t come yet.');
            else yield { sourceId: `${f.name} ${i}`, account: 'a', kind: 'message' as const, original: { name: 'a', type: 'text/plain', data: `${i}` } };
          }
        }
      },
    });
    const f = fileOf('a.txt', Buffer.from('x'));
    const stored = new Set<string>();
    const run = async (kept: object, stop: number): Promise<object> => {
      const looks = new Looks(kept as never);
      for await (const c of readFiles([f], options({ allReaders: [reader], looks, noteStored: true, keepFiles: false, known: async (x) => stored.has(x.sourceId) }), { waiting: new Map(), unread: [] })) {
        stored.add(c.sourceId);
        // The run is over in the middle of the file, behind the item that waits.
        if (stored.size === stop) break;
      }
      return looks.kept();
    };
    const kept = await run({}, 30);
    come = true;
    await run(kept, 99);
    expect(stored.size).toBe(40);
  });
  it('holds only for the same version of the program', async () => {
    const f = fileOf('a.txt', Buffer.from('x'));
    const reader = (more: number) => defineReader({
      id: 'lines', name: 'Lines', endings: ['.txt'], look: () => ({ sure: 90 }),
      async *read() {
        for (let i = -more; i < 20; i++) yield { sourceId: `${i}`, account: 'a', kind: 'message' as const, original: { name: 'a', type: 'text/plain', data: `${i}` } };
      },
    });
    const first = new Looks();
    await become(f, { allReaders: [reader(0)], looks: first, noteStored: true, keepFiles: false });
    const given = async (intake: Pick<typeof import('./intake.js'), 'readFiles'>, more: number) => {
      const out: string[] = [];
      for await (const c of intake.readFiles([f], options({ allReaders: [reader(more)], looks: new Looks(first.kept()), noteStored: true, keepFiles: false }), { waiting: new Map(), unread: [] })) out.push(c.sourceId);
      return out;
    };
    expect(await given({ readFiles }, 0)).toEqual([]);
    vi.resetModules();
    vi.doMock('./version.js', () => ({ VERSION: '9.9.9' }));
    try {
      expect((await given(await import('./intake.js'), 2)).slice(0, 3)).toEqual(['-2', '-1', '0']);
    } finally {
      vi.doUnmock('./version.js');
      vi.resetModules();
    }
  });
  it('of a later file is handed on when a new one lies before it', { timeout: 60_000 }, async () => {
    const f = await feed('file-folder', { door: 's3' });
    const table = (n: number) => `Date,From,To,Message\n2026-03-02 09:00:00,pat@example.com,kim@example.net,Message ${n}\n`;
    await intoFolder(f, { 'many.zip': await makeZip(Object.fromEntries(Array.from({ length: 60 }, (_x, i) => [`${i}.csv`, table(i)]))) });
    const put = f.archive.put.bind(f.archive);
    vi.spyOn(f.archive, 'put').mockImplementation((...a) => (f.pass(600), put(...a)));
    expect((await f.run(f.id, 100_000)).state).toBe('more');
    const before = single(f).length;
    expect(before).toBeGreaterThan(24);
    await intoFolder(f, { 'a-new.csv': table(99) });
    const looksOf = async () => ((await readCursor(f.deps, f.id))!.cursor as { looks?: object }).looks;
    const known = Object.keys((await looksOf())!);
    const saved: Array<object | undefined> = [];
    const write = f.table.put.bind(f.table);
    vi.spyOn(f.table, 'put').mockImplementation(async (...a) => {
      await write(...a);
      if (a[0].sk === 'CURSOR') saved.push(await looksOf());
    });
    f.pass(60_000);
    await f.runToEnd(f.id);
    expect(Object.keys(saved[0] ?? {}), 'while the new one is stored').toEqual(known);
    expect(single(f)).toHaveLength(61);
  });
  it('counts only as long as the file is read in the same way', async () => {
    const reader = defineReader({
      id: 'texts', name: 'Texts', endings: ['.txt'], look: (f) => ({ sure: f.name.endsWith('.txt') ? 90 : 0 }),
      async *read(ctx, files) {
        for (const f of files) yield { sourceId: f.name, account: ctx.account, kind: 'message', original: { name: f.name, type: 'text/plain', data: await f.bytes() } };
      },
    });
    const looks = new Looks();
    const read = async (o: Partial<IntakeOptions>) => (await become(fileOf('three.zip', rawZip(small(3))), { allReaders: [reader], looks: new Looks(looks.kept()), noteStored: true, keepFiles: false, ...o })).items.length;
    await become(fileOf('three.zip', rawZip(small(3))), { allReaders: [reader], looks, noteStored: true, keepFiles: false });
    expect([await read({}), await read({ account: 'b' }), await read({ own: ['me'] }), await read({ timeZone: 'Europe/Berlin' })]).toEqual([0, 3, 3, 3]);
  });
  it('writes down how far a file is read, for a limited number of them', () => {
    const a = new Looks();
    a.package('p', 3).goOn(1, 40);
    a.package('p', 3).through(0, 7);
    a.package('q', 1).goOn(0, 25);
    a.package('r', 2);
    expect(a.kept()).toEqual({ p: `${STORED}2${OPEN};7;1=40`, q: `${OPEN};0;0=25` });
    const p = new Looks(a.kept()).package('p', 3);
    expect([p.items, p.stored(0), p.stored(1), p.stored(2)]).toEqual([7, 0, 40, 0]);
    p.anew(1);
    expect(p.stored(1)).toBe(0);
    const many = new Looks();
    for (let i = 0; i < 2000; i++) many.package('p', 2000).goOn(i, 5);
    expect(many.kept().p.length).toBeLessThan(10_000);
    expect(many.package('p', 2000).stored(1999)).toBe(5);
  });
  it('is written down shortly and read again', () => {
    const a = new Looks();
    const signs = a.of('p', 1000);
    expect(new Set(signs)).toEqual(new Set([OPEN]));
    signs.fill('a', 0, 400).fill(NOBODY, 400, 990);
    signs[995] = STORED;
    expect(a.kept()).toEqual({ p: `400a590${NOBODY}5${OPEN}${STORED}4${OPEN}` });
    expect(new Looks(a.kept()).of('p', 1000)).toEqual(signs);
  });
  it('a note about a place that isn\'t there counts for nothing', () => {
    const p = new Looks({ p: '3a;2;1=4;7=9' }).package('p', 3);
    expect([p.items, p.stored(1), p.stored(7)]).toEqual([2, 4, 0]);
  });
  it('counts for this package only, and something damaged counts for nothing', () => {
    const kept = { p: '3a', q: '999999999a', r: 'a'.repeat(5) };
    expect(new Looks(kept).of('p', 4)).toEqual([OPEN, OPEN, OPEN, OPEN]);
    expect(new Looks(kept).of('q', 2)).toEqual([OPEN, OPEN]);
    expect(new Looks(kept).of('r', 5)).toEqual(['a', 'a', 'a', 'a', 'a']);
    expect(new Looks(kept).of('x', 1)).toEqual([OPEN]);
  });
  it('never grows larger than a row of the table takes, and is forgotten when the files are through', () => {
    const a = new Looks();
    for (let k = 0; k < 10; k++) for (let i = 0, s = a.of(`p${k}`, 20_000); i < s.length; i += 2) s[i] = 'a';
    const size = JSON.stringify(a.kept()).length;
    expect(size).toBeGreaterThan(20_000);
    expect(size).toBeLessThan(110_000);
    a.forget();
    expect(a.kept()).toEqual({});
  });
});
