import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { makeZip } from '../../core/parts.test-help.js';
import { collect } from '../../core/store/memory.js';
import { describeReader, fixture, madeUpFile, readAll, readerCtx } from '../../core/testkit.js';
import { feed, fromServer, intoFolder, single } from '../_shared/feeds.test-help.js';
import reader from './reader.js';

const text = (name: string) => fixture(import.meta.dirname, name).toString('utf8');
const SOUND = Buffer.from('RIFF made-up sound of a call');
const VTR = JSON.stringify({ provider: 'example', language: 'en-US', speakers: [{ id: 'Speaker 1' }], words: [{ word: 'Good', speaker: 'Pat', time: 0.1 }, { word: 'morning.', speaker: 'Pat', time: 0.4 }, { word: 'Hello!', speaker: 'Kim', time: 1.1 }] });
const call = async () => ({ 'day/c1.xml': text('call.xml'), 'day/c1.wav': SOUND, 'day/c1.vtr': await makeZip({ 'c1.json': VTR }) });
const chat = async () => ({ 'day/m1.xml': text('chat-details.xml'), 'day/m1.im': await makeZip({ 'm1.xml': text('chat.im') }) });
const asFiles = (o: Record<string, Buffer | string>) => Object.entries(o).map(([n, d]) => madeUpFile(n, d));

const files = [...asFiles(await call()), ...asFiles(await chat()), ...asFiles({ 'day/s1.xml': text('sms.xml'), 'day/v1.xml': text('conference.xml'), 'day/v1.mp4': 'made-up picture', 'day/v1.wav': 'made-up sound' })];

describeReader({
  reader,
  files,
  items: ['4a9d5ec0-7a40-11e4-8271-00000000000a', '77251f8c-501c-11e6-80c5-00000000000b', '5c0f0000-0000-4000-8000-00000000000c', ...['41', '42', '43', '44'].map((n) => `ea643f69-9750-4d69-b914-00000000000d ${n}`)],
  foreign: madeUpFile('calls.xml', '<?xml version="1.0"?><calls><call from="5550100" start="2026-03-02"/></calls>'),
  broken: [madeUpFile('day/c1.xml', text('call.xml').slice(0, 300)), madeUpFile('day/m1.im', text('chat.im').slice(0, 900))],
  attachment: { name: 'v1.wav', data: 'made-up sound' },
  look: (items) => {
    const by = new Map(items.map((i) => [i.sourceId, i]));
    expect(by.get('4a9d5ec0-7a40-11e4-8271-00000000000a')).toMatchObject({
      kind: 'recording', account: '+15555550100', sentAt: '2026-03-02T15:33:38.371Z', direction: 'out', title: 'Outgoing call, 1:11, ended by the called person',
      sender: { name: 'Pat Example', address: '+15555550100' }, recipients: [{ name: 'Kim Muster', address: '+15555550101' }], text: 'Pat: Good morning.\nKim: Hello!', extra: { seconds: 71 },
    });
    // The first file is the recording itself, a second one lies beside it.
    expect(by.get('77251f8c-501c-11e6-80c5-00000000000b')).toMatchObject({ kind: 'recording', original: { name: 'v1.mp4', type: 'video/mp4' }, recipients: [{ name: 'Kim Muster', address: 'kim@example.net' }, { name: 'Lee Sample', address: 'lee@example.org' }], conversation: { id: 'K6LNPTM1' }, extra: { conference: true } });
    expect(by.get('5c0f0000-0000-4000-8000-00000000000c')).toMatchObject({ kind: 'message', direction: 'in', text: 'Are we still on for noon?', title: 'Incoming text message' });
    const chats = items.filter((i) => i.sourceId.startsWith('ea643f69'));
    expect(chats.map((i) => `${i.kind}: ${i.text}`)).toEqual(['message: Hello Kim', 'message: Hi Pat', 'edit: Hi Pat, all good?', 'deletion: ']);
    expect(chats[0]).toMatchObject({ sentAt: '2026-03-02T14:04:30.793Z', sender: { name: 'Pat Example', address: 'pat@example.com' }, recipients: [{ address: 'kim@example.net' }], direction: 'out', conversation: { id: 'ea643f69-9750-4d69-b914-00000000000d' } });
    // Verba writes some times with a "T" and seven digits.
    expect(chats[1]).toMatchObject({ sentAt: '2026-03-02T14:04:55.966Z', direction: 'in' });
  },
});

describe('Verba: files that come one after the other', () => {
  it('waits for the recording, and says so when it never comes', async () => {
    const xml = [madeUpFile('c1.xml', text('call.xml'))];
    const ctx = readerCtx({ final: false });
    for await (const c of reader.read(ctx, xml)) throw new Error(`stored too early: ${c.sourceId}`);
    expect(ctx.waiting).toEqual(['c1.xml']);
    const [late] = await readAll(reader, xml, { final: true });
    expect(late).toMatchObject({ kind: 'call', original: { name: 'details.xml' }, attachments: [{ name: 'recording' }] });
    await expect((late.attachments![0].data as () => Promise<unknown>)()).rejects.toMatchObject({ kind: 'gone', message: expect.stringContaining('only the details') });
  });
  it('waits for the details of a recording and of a transcript, then keeps both without them', async () => {
    const alone = asFiles({ 'c9.wav': SOUND, 'c8.vtr': gzipSync(VTR) });
    const ctx = readerCtx({ final: false });
    for await (const c of reader.read(ctx, alone)) throw new Error(`stored too early: ${c.sourceId}`);
    expect(ctx.waiting).toEqual(['c9.wav', 'c8.vtr']);
    expect((await readAll(reader, alone, { final: true })).map((i) => [i.kind, i.title, i.text])).toEqual([['recording', 'c9.wav', undefined], ['file', 'c8.vtr', 'Pat: Good morning.\nKim: Hello!']]);
  });
  it('reads the others when one file is damaged, and names it', async () => {
    const got: string[] = [];
    const run = async () => {
      for await (const c of reader.read(readerCtx(), [madeUpFile('bad.xml', '<verbacdr state="1"><id>1</id>'), madeUpFile('bad.vtr', 'x'), ...asFiles(await call())])) got.push(c.sourceId);
    };
    await expect(run()).rejects.toMatchObject({ kind: 'format', message: expect.stringMatching(/"bad\.xml" is damaged.*"bad\.vtr" can't be read/) });
    expect(got).toEqual(['4a9d5ec0-7a40-11e4-8271-00000000000a']);
  });
  it('reads a very long chat piece by piece', async () => {
    let largest = 0;
    const one = (n: number) => `<message id="${n}"><timestamp>2026.03.02 10:00:00.000</timestamp><source>pat@example.com</source><plain_message>${'long '.repeat(200)}${n}</plain_message></message>`;
    const long = {
      ...madeUpFile('long.im', text('chat.im')),
      size: 60_000_000,
      bytes: async () => Promise.reject(new Error('the whole file was asked for')),
      stream: async () => (async function* () {
        yield Buffer.from('<im><cdr_id>long-chat</cdr_id><messages>');
        for (let n = 0; n < 60_000; n += 100) {
          yield Buffer.from(Array.from({ length: 100 }, (_x, i) => one(n + i)).join(''));
          if (n % 10_000 === 0) largest = Math.max(largest, process.memoryUsage().heapUsed);
        }
        yield Buffer.from('</messages></im>');
      })(),
    };
    const before = process.memoryUsage().heapUsed;
    let n = 0;
    for await (const c of reader.read(readerCtx(), [long])) n += c.text!.length > 1000 ? 1 : 0;
    expect(n).toBe(60_000);
    expect(largest - before).toBeLessThan(150 * 1024 * 1024);
  });
});

describe('Verba: through the doors', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  it('comes out of the folder in S3, once', async () => {
    const f = await feed('verint-verba', { door: 's3', own: 'pat@example.com' });
    await intoFolder(f, { ...(await call()), ...(await chat()) });
    await f.runToEnd(f.id);
    expect(single(f).map((i) => `${i.kind} ${i.title ?? i.text}`)).toEqual(['message Hello Kim', 'message Hi Pat', 'edit Hi Pat, all good?', 'deletion ', 'recording Outgoing call, 1:11, ended by the called person']);
    const recording = single(f).at(-1)!;
    expect(Buffer.from(f.file(recording, 'c1.wav')!)).toEqual(SOUND);
    expect(Buffer.from(f.file(recording, 'details.xml')!).toString()).toBe(text('call.xml'));
    const before = f.items().length;
    await intoFolder(f, { ...(await call()), ...(await chat()) });
    f.pass(3_600_000);
    await f.runToEnd(f.id);
    expect(f.items()).toHaveLength(before);
  });
  it('keeps a transcript that comes after its call was stored, by itself', async () => {
    const f = await feed('verint-verba', { door: 's3', own: 'pat@example.com' });
    const { 'day/c1.vtr': transcript, ...first } = await call();
    await intoFolder(f, first);
    await f.runToEnd(f.id);
    expect(single(f)).toMatchObject([{ kind: 'recording' }]);
    f.pass(3_600_000);
    await intoFolder(f, { 'day/c1.vtr': transcript });
    await f.runToEnd(f.id);
    f.pass(26 * 3_600_000);
    await f.runToEnd(f.id);
    expect(single(f)).toHaveLength(1);
    expect(f.items().find((i) => i.kind === 'file' && i.text)).toMatchObject({ title: 'c1.vtr', text: 'Pat: Good morning.\nKim: Hello!' });
    expect(f.entry.about.misses).toContain('transcript');
  });
  it('comes from an SFTP server, also when the recording comes later than its details', async () => {
    const all = await call();
    const s = await fromServer('verint-verba', { 'day/c1.xml': all['day/c1.xml'] });
    close = s.close;
    s.put('day/c1.xml', all['day/c1.xml']);
    await s.feed.run(s.feed.id);
    expect(single(s.feed)).toEqual([]);
    s.put('day/c1.wav', SOUND);
    s.feed.pass(3_600_000);
    await s.feed.runToEnd(s.feed.id);
    expect(single(s.feed)).toMatchObject([{ kind: 'recording', way: 'sftp' }]);
  });
  it('gives the bytes of a recording as a stream', async () => {
    const [c] = await readAll(reader, asFiles(await call()));
    expect(Buffer.from(await collect(await (c.original.data as () => Promise<AsyncIterable<Uint8Array>>)()))).toEqual(SOUND);
  });
});
