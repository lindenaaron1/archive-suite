import { afterEach, describe, expect, it } from 'vitest';
import { Problem } from '../../core/contract.js';
import { newKeyPair } from '../../core/fake-sftp.js';
import { describeReader, fixture, madeUpFile, readAll, readerCtx } from '../../core/testkit.js';
import { FilesToCome } from '../_shared/files-to-come.js';
import { feed, fromServer, intoFolder, makeTarGz, pgpPair, single } from '../_shared/feeds.test-help.js';
import reader from './reader.js';

const text = (name: string) => fixture(import.meta.dirname, name).toString('utf8');
const IB = 'f123.ib19.260302.xml';
const MSG = 'f123.msg.260302.xml';
const RUNS = Buffer.from('%PDF made-up runs');
const ibFiles = () => makeTarGz({ '5E3F00A1B2C3.pdf': RUNS });
const msgFiles = () => makeTarGz({ 'att/65A0F1C2.pdf': 'made-up offer!', 'att/65A0F1C3.txt': 'made-up text' });
const day = async () => ({
  [IB]: text(IB), 'f123.ib19.att.260302.tar.gz': await ibFiles(),
  [MSG]: text(MSG), 'f123.msg.att.260302.0.tar.gz': await msgFiles(),
  'f123.dscl.260302.xml': text('f123.dscl.260302.xml'),
});
const asFiles = (o: Record<string, Buffer | string>) => Object.entries(o).map(([n, d]) => madeUpFile(n, d));
const bytes = async (a: { readonly data: unknown }) => Buffer.from(typeof a.data === 'function' ? await a.data() : a.data);
const files = asFiles(await day());
const words = (items: ReadonlyArray<{ readonly text?: string }>) => items.map((i) => i.text);

describeReader({
  reader,
  files,
  items: 8,
  ctx: { own: ['pat@example.com'] },
  foreign: madeUpFile('chat.xml', '<?xml version="1.0"?><chats><message>hello</message></chats>'),
  broken: [madeUpFile(IB, text(IB).slice(0, 1900)), madeUpFile('f123.ib19.att.260302.tar.gz', (await ibFiles()).subarray(0, 60))],
  attachment: { name: 'runs.pdf', data: RUNS },
  look: (items) => {
    const chats = items.filter((i) => i.extra?.from === 'Instant Bloomberg');
    expect(words(chats)).toEqual(['Good morning Kim, where are the 5s of 31 & the 4 1/2s?', 'ok', 'ok', 'Note to self: call Kim back.', 'Anyone here?', '']);
    expect(chats[0]).toMatchObject({
      kind: 'message', account: 'pat@example.com', sentAt: '2026-03-01T14:01:10.000Z', direction: 'out', conversation: { id: 'PCHAT-0x1000002A4B7C1' },
      sender: { name: 'PAT SAMPLE', address: 'pat@example.com' }, recipients: [{ name: 'KIM MUSTER', address: 'kim@example.net' }],
    });
    // Who has left isn't there any more, and nobody of one room is taken over into the next.
    expect(chats[3].recipients).toEqual([]);
    expect(chats[4]).toMatchObject({ conversation: { id: 'CHAT-fs:5D00AA11' }, recipients: [], sender: { address: 'LEXAMPLE@bloomberg.example' }, extra: { disclaimer: '77' } });
    expect(chats[5]).toMatchObject({ title: 'File: runs.pdf', sentAt: '2026-03-01T14:02:05.000Z', direction: 'in', attachments: [{ name: 'runs.pdf', type: 'application/pdf' }] });
    expect(String(chats[0].original.data)).toContain('<Content>Good morning Kim, where are the 5s of 31 &amp; the 4 1/2s?</Content>');
    const [reply, offer] = items.filter((i) => i.extra?.from === 'Bloomberg Message');
    expect(offer).toMatchObject({
      sourceId: 'msg 65A0F1C200019002', title: 'Offer for Thursday', text: 'Pat,\nplease find the offer <draft> and the terms.', sentAt: '2026-03-01T13:31:26.000Z', direction: 'in',
      sender: { name: 'KIM MUSTER', address: 'kim@example.net' }, recipients: [{ address: 'pat@example.com' }, { name: 'LEE EXAMPLE', address: 'LEXAMPLE@bloomberg.example' }], attachments: [{ name: 'offer.pdf' }, { name: 'terms.txt' }],
    });
    expect(reply).toMatchObject({ title: 'Re: Offer for Thursday', direction: 'out' });
  },
});

describe('Bloomberg: what the files leave open', () => {
  it('knows every daily file by its name', async () => {
    const sure = async (name: string) => (await reader.look(madeUpFile(name, 'x'), Buffer.from('x'))).sure;
    for (const name of ['f1.ib19.260302.xml.gpg', 'f1.ib19.260302.xml2', 'f1.ib19.att.260302.tar.gz1.gpg', 'in/f1.msg.260302.xml', 'f1.msg.att.260302.0.tar.gz', 'f1.dscl.260302.xml1.gpg']) expect(await sure(name), name).toBeGreaterThan(90);
    for (const name of ['calls.260302.xml', 'msg.xml', 'photos.tar.gz', 'report.260302.pdf']) expect(await sure(name), name).toBe(0);
  });
  it('reads the older way too, where a file has only a name', async () => {
    const items = await readAll(reader, asFiles({ 'older.ib.260302.xml': text('older.ib.260302.xml'), 'older.ib.att.260302.tar.gz': await makeTarGz({ 'list.csv': 'a,b' }) }));
    expect(items).toMatchObject([
      { text: 'Here is the list.', sentAt: '2026-03-01T09:01:00.000Z', sender: { address: 'lee@example.org' }, recipients: [{ address: 'pat@example.com' }], direction: 'in', conversation: { id: 'room-0042' } },
      { title: 'File: list.csv', attachments: [{ name: 'list.csv' }] },
    ]);
  });
  it('waits for the files of a message, stores the others at once, and says it when files never come', async () => {
    const only = asFiles({ [MSG]: text(MSG) });
    const ctx = readerCtx({ final: false });
    const first = [];
    for await (const c of reader.read(ctx, only)) first.push(c.title);
    expect(first).toEqual(['Re: Offer for Thursday']);
    expect(ctx.waiting).toEqual([MSG]);
    const late = (await readAll(reader, only, { final: true })).find((i) => i.title === 'Offer for Thursday')!;
    expect(late.attachments).toHaveLength(2);
    await expect((late.attachments![0].data as () => Promise<unknown>)()).rejects.toMatchObject({ kind: 'gone', message: expect.stringContaining('didn\'t hold') });
  });
  it('keeps the package too while one of two files is missing, and gives what came', async () => {
    const half = asFiles({ [MSG]: text(MSG), 'f123.msg.att.260302.tar.gz': await makeTarGz({ '65A0F1C2.pdf': 'made-up offer!' }) });
    const ctx = readerCtx({ final: false });
    for await (const c of reader.read(ctx, half)) expect(c.title).toBe('Re: Offer for Thursday');
    expect(ctx.waiting.sort()).toEqual([MSG, 'f123.msg.att.260302.tar.gz'].sort());
    const offer = (await readAll(reader, half, { final: true })).find((i) => i.title === 'Offer for Thursday')!;
    expect((await bytes(offer.attachments![0])).toString()).toBe('made-up offer!');
    await expect((offer.attachments![1].data as () => Promise<unknown>)()).rejects.toMatchObject({ kind: 'gone' });
  });
  it('keeps a file that no message names, and waits a day for a package that came before its messages', async () => {
    const extra = asFiles({ [MSG]: text(MSG), 'f123.msg.att.260302.tar.gz': await makeTarGz({ '65A0F1C2.pdf': 'a', '65A0F1C3.txt': 'b', 'unknown.bin': 'c' }) });
    expect((await readAll(reader, extra)).find((i) => i.kind === 'file')).toMatchObject({ title: 'unknown.bin', extra: { withoutMessage: true } });
    const early = [madeUpFile('f123.ib19.att.260302.tar.gz', await ibFiles())];
    const ctx = readerCtx({ final: false });
    for await (const c of reader.read(ctx, early)) throw new Error(`stored too early: ${c.sourceId}`);
    expect(ctx.waiting).toEqual(['f123.ib19.att.260302.tar.gz']);
    expect(await readAll(reader, early, { final: true })).toMatchObject([{ kind: 'file', title: '5E3F00A1B2C3.pdf' }]);
  });
  it('gives two messages with files of the same name their own ones, in order', async () => {
    const one = (n: number) => `<FileTransferStarted><LoginName>u${n}</LoginName><DateTimeUTC>${1772355600 + n}</DateTimeUTC><FileName>list.csv</FileName></FileTransferStarted>`;
    const items = await readAll(reader, asFiles({ 'a.ib.260302.xml': `<FileDump><Conversation><RoomID>r</RoomID>${one(1)}${one(2)}</Conversation></FileDump>`, 'a.ib.att.260302.tar.gz': await makeTarGz({ '1/list.csv': 'first', '2/list.csv': 'second' }) }));
    expect(await Promise.all(items.map(async (i) => [i.sender?.address, (await bytes(i.attachments![0])).toString()]))).toEqual([['u1', 'first'], ['u2', 'second']]);
  });
  it('holds only so many bytes for messages that still wait, and fetches the rest again', async () => {
    const from = madeUpFile('f123.msg.att.260302.tar.gz', 'x');
    const wait = new FilesToCome(10);
    const item = { sourceId: '1', kind: 'message' as const, account: 'pat', original: { name: 'm.xml', type: 'text/xml', data: 'x' } };
    wait.add(item, ['a', 'b', 'c'].map((id) => ({ id, name: `${id}.txt` })), from);
    let again = 0;
    const come = (name: string, data: string) => wait.give({ name, size: data.length, data: Buffer.from(data), again: async () => (again += 1, Buffer.from(data)) }, from);
    expect(come('a', '12345678')).toEqual([]);
    expect(come('b', '12345678')).toEqual([]);
    const [whole] = come('c', '12345678')!;
    expect(wait.size).toBe(0);
    expect(await Promise.all(whole.attachments!.map(async (a) => (await bytes(a)).toString()))).toEqual(['12345678', '12345678', '12345678']);
    expect(again).toBe(1);
  });
  it('goes on with the other days when one file is damaged, and names it', async () => {
    const got: string[] = [];
    const run = async () => {
      for await (const c of reader.read(readerCtx(), asFiles({ 'f123.ib19.260301.xml1': text(IB).slice(0, 2400), ...(await day()) }))) got.push(c.sourceId);
    };
    await expect(run()).rejects.toMatchObject({ kind: 'format', message: expect.stringMatching(/"f123\.ib19\.260301\.xml1" is damaged or not complete\. Its first \d messages are read/) });
    expect(new Set(got).size).toBe(8);
  });
  it('names a package that is damaged, and stores the messages without its files', async () => {
    const got: Array<string | undefined> = [];
    const run = async () => {
      for await (const c of reader.read(readerCtx(), asFiles({ [MSG]: text(MSG), 'f123.msg.att.260302.tar.gz': (await msgFiles()).subarray(0, 90) }))) got.push(c.title);
    };
    await expect(run()).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('The files in "f123.msg.att.260302.tar.gz" can\'t all be read') });
    expect(got.sort()).toEqual(['Offer for Thursday', 'Re: Offer for Thursday']);
  });
  it('passes on when the server breaks off in the middle, so that the next look tries again', async () => {
    const whole = await ibFiles();
    const cut = { ...madeUpFile('f123.ib19.att.260302.tar.gz', whole), stream: async () => (async function* () { yield whole.subarray(0, 40); throw new Problem('network', 'The connection broke off.'); })() };
    await expect(readAll(reader, [...asFiles({ [IB]: text(IB) }), cut])).rejects.toMatchObject({ kind: 'network' });
  });
  it('puts up with signs that XML forbids', async () => {
    const items = await readAll(reader, asFiles({ [IB]: text(IB).replace('Anyone here?', 'Anyone\u0002here?') }));
    expect(words(items)).toContain('Anyone here?');
  });
  it('reads a very large file piece by piece', async () => {
    let largest = 0;
    const one = (n: number) => `<Message><User><LoginName>U${n % 7}</LoginName></User><DateTimeUTC>${1772355600 + n}</DateTimeUTC><Content>${'long '.repeat(200)}${n}</Content></Message>`;
    const large = {
      ...madeUpFile(IB, text(IB)), size: 90_000_000,
      bytes: async () => Promise.reject(new Error('the whole file was asked for')),
      stream: async () => (async function* () {
        yield Buffer.from('<FileDump><Conversation><RoomID>r</RoomID>');
        for (let n = 0; n < 60_000; n += 100) {
          yield Buffer.from(Array.from({ length: 100 }, (_x, i) => one(n + i)).join(''));
          if (n % 10_000 === 0) largest = Math.max(largest, process.memoryUsage().heapUsed);
        }
        yield Buffer.from('</Conversation></FileDump>');
      })(),
    };
    const before = process.memoryUsage().heapUsed;
    let n = 0;
    for await (const c of reader.read(readerCtx(), [large])) n += c.recipients!.length <= 6 ? 1 : 0;
    expect(n).toBe(60_000);
    expect(largest - before).toBeLessThan(150 * 1024 * 1024);
  });
});

describe('Bloomberg: through the doors', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });
  const all = ['Offer for Thursday', 'Good morning Kim, where are the 5s of 31 & the 4 1/2s?', 'ok', 'ok', 'File: runs.pdf', 'Note to self: call Kim back.', 'Re: Offer for Thursday', 'Anyone here?'];

  it('fetches the locked files with an SSH key and opens them with the PGP key, once', async () => {
    const ssh = newKeyPair();
    const pgp = await pgpPair();
    const locked = Object.fromEntries(await Promise.all(Object.entries(await day()).map(async ([n, d]) => [`${n}.gpg`, await pgp.lock(d)] as const)));
    const s = await fromServer('bloomberg', locked, { sshKey: ssh.private, pgpKey: pgp.privateKey, pgpPassphrase: 'made-up-pass', own: 'pat@example.com' }, ssh.public);
    close = s.close;
    expect(await s.feed.test(s.feed.id)).toMatchObject({ ok: true, message: expect.stringContaining('5 files') });
    await s.feed.runToEnd(s.feed.id);
    expect(single(s.feed).map((i) => i.title ?? i.text)).toEqual(all);
    const offer = single(s.feed)[0];
    expect(offer).toMatchObject({ way: 'sftp', direction: 'in' });
    expect(Buffer.from(s.feed.file(offer, 'offer.pdf')!).toString()).toBe('made-up offer!');
    // The daily files are kept as they came.
    expect(s.feed.items().filter((i) => i.kind === 'file').map((i) => i.title).sort()).toEqual(Object.keys(locked).sort());
    const before = s.feed.items().length;
    s.feed.pass(3_600_000);
    await s.feed.runToEnd(s.feed.id);
    expect(s.feed.items()).toHaveLength(before);
  });
  it('comes out of the folder in S3, and puts the files with their message when they come later', async () => {
    const f = await feed('bloomberg', { door: 's3' });
    const d = await day();
    await intoFolder(f, { [IB]: d[IB] });
    await f.run(f.id);
    expect(single(f)).toHaveLength(5);
    await intoFolder(f, { 'f123.ib19.att.260302.tar.gz': d['f123.ib19.att.260302.tar.gz'] });
    f.pass(3_600_000);
    await f.runToEnd(f.id);
    expect(single(f)).toHaveLength(6);
    const file = single(f).find((i) => i.title === 'File: runs.pdf')!;
    expect(Buffer.from(f.file(file, 'runs.pdf')!)).toEqual(RUNS);
  });
  it('puts a day together that comes in parts, whatever comes first', async () => {
    const xml = text(MSG);
    const [first, second] = [xml.indexOf('<Message>'), xml.lastIndexOf('<Message>')];
    const offer = `${xml.slice(0, second)}</FileDump>`;
    const f = await feed('bloomberg', { door: 's3' });
    // The part of the day without the message that has files, and the package: nothing of the package is called lone.
    await intoFolder(f, { [MSG]: xml.slice(0, first) + xml.slice(second), 'f123.msg.att.260302.tar.gz': await msgFiles() });
    await f.runToEnd(f.id);
    expect(f.items().filter((i) => i.extra?.withoutMessage)).toEqual([]);
    expect(f.intake.all.size, 'the day stays together').toBe(2);
    f.pass(3_600_000);
    await intoFolder(f, { [`${MSG}1`]: offer });
    await f.runToEnd(f.id);
    f.pass(26 * 3_600_000);
    await f.runToEnd(f.id);
    expect(single(f).map((i) => i.title)).toEqual(['Offer for Thursday', 'Re: Offer for Thursday']);
    expect(single(f)[0].missing).toBeUndefined();
    expect(Buffer.from(f.file(single(f)[0], 'offer.pdf')!).toString()).toBe('made-up offer!');
    expect(f.items().filter((i) => i.extra?.withoutMessage)).toEqual([]);
    expect(f.intake.all.size).toBe(0);
  });
  it('takes a package that is called only "att"', async () => {
    const f = await feed('bloomberg', { door: 's3' });
    await intoFolder(f, { [MSG]: text(MSG), 'f123.att.260302.tar.gz': await msgFiles() });
    await f.runToEnd(f.id);
    expect(single(f)[0]).toMatchObject({ title: 'Offer for Thursday', files: expect.arrayContaining([expect.objectContaining({ name: 'offer.pdf' })]) });
    expect(single(f)[0].missing).toBeUndefined();
  });
  it('keeps the files of a package by themselves when it comes days after its messages', async () => {
    const f = await feed('bloomberg', { door: 's3' });
    await intoFolder(f, { [MSG]: text(MSG) }, 30);
    await f.runToEnd(f.id);
    f.pass(3 * 86_400_000);
    await intoFolder(f, { 'f123.msg.att.260302.0.tar.gz': await msgFiles() }, 30);
    await f.runToEnd(f.id);
    expect(f.items().filter((i) => i.extra?.withoutMessage).map((i) => i.title).sort()).toEqual(['65A0F1C2.pdf', '65A0F1C3.txt']);
    expect(single(f)).toHaveLength(2);
  });
  it('completes a message when somebody lays its day there again with the files, and never shows that as a change', async () => {
    const f = await feed('bloomberg', { door: 's3' });
    await intoFolder(f, { [MSG]: text(MSG) }, 30);
    await f.runToEnd(f.id);
    const [first] = single(f);
    expect(first).toMatchObject({ title: 'Offer for Thursday', missing: [{ name: 'offer.pdf' }, {}] });
    f.pass(3 * 86_400_000);
    await intoFolder(f, { [MSG]: text(MSG), 'f123.msg.att.260302.0.tar.gz': await msgFiles() });
    await f.runToEnd(f.id);
    const both = f.items().filter((i) => i.sourceId === first.sourceId);
    expect(both).toHaveLength(2);
    const whole = both.find((i) => !i.missing)!;
    expect(whole).toMatchObject({ kind: 'message', completes: first.id });
    expect(Buffer.from(f.file(whole, 'offer.pdf')!).toString()).toBe('made-up offer!');
    expect(f.items().filter((i) => i.title === 'Re: Offer for Thursday')).toHaveLength(1);
  });
  it('leaves locked files where they are until the PGP key is there', async () => {
    const f = await feed('bloomberg', { door: 's3' });
    await intoFolder(f, { [`${IB}.gpg`]: 'locked' });
    expect((await f.run(f.id)).state).toBe('failed');
    expect((await f.connection(f.id)).lastError).toMatchObject({ kind: 'setup', message: expect.stringContaining('Enter the PGP private key') });
    expect(f.intake.all.size).toBe(1);
  });
});
