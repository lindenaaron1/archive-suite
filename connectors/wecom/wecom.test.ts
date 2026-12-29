import { execFile } from 'node:child_process';
import { constants, createHash, generateKeyPairSync, privateDecrypt, publicEncrypt } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Captured } from '../../core/contract.js';
import { zipFile } from '../../core/intake.js';
import type { InFile } from '../../core/readers/_reader.js';
import { collect } from '../../core/store/memory.js';
import { describeReader, fixtureJson, madeUpFile, readAll } from '../../core/testkit.js';
import { checkQuiet } from '../../core/run.js';
import { openZip } from '../../core/zip.js';
import { makeZip } from '../../core/parts.test-help.js';
import { feed, intoFolder } from '../_shared/feeds.test-help.js';
import reader from './reader.js';

const { run, SdkError, mediaName, openSdk } = (await import(new URL('./computer/wecom.mjs', import.meta.url).href)) as any;
const { takeLock } = (await import(new URL('./computer/outbox.mjs', import.meta.url).href)) as any;
const SAM = 'wmExampleCustomer00000000000Sam1';
const text = JSON.stringify(fixtureJson(import.meta.dirname, 'messages.json'));
/** The messages as they stand in the file, so that no large number loses its last digits. */
const LINES = readFileSync(path.join(import.meta.dirname, 'fixtures/messages.json'), 'utf8').split('\n').filter((l) => l.startsWith('  {')).map((l) => l.trim().replace(/,$/, ''));
const MEDIA: Record<string, Buffer> = {
  'made-up-file-map': Buffer.from('%PDF-1 map!'),
  'made-up-file-picture': Buffer.from('\x89PNG picture', 'latin1'),
  'made-up-file-second-picture': Buffer.from('\xff\xd8\xff picture', 'latin1'),
  'made-up-file-voice': Buffer.from('#!AMR\nHello there.'),
  'made-up-file-call': Buffer.from('ID3 a whole call'),
  'made-up-file-hologram': Buffer.from('???'),
};
const pair = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const other = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

/** Answers as WeCom's header file describes its SDK: 1000 messages at most, files in pieces, numbers for faults. */
class FakeSdk {
  messages: string[] = [...LINES];
  media_: Record<string, Buffer> = { ...MEDIA };
  piece = 4;
  first = 1;
  version = 1;
  publicKey = pair.publicKey;
  fail: ((what: string, id: string) => number | undefined) | undefined;
  asked: string[] = [];
  private check(what: string, id = ''): void {
    this.asked.push(`${what} ${id}`.trim());
    const code = this.fail?.(what, id);
    if (code) throw new SdkError(code, what);
  }
  chats(seq: bigint, limit: number): string {
    this.check('chats', String(seq));
    expect(typeof seq).toBe('bigint');
    expect(limit).toBeLessThanOrEqual(1000);
    const rows = this.messages.map((m, i) => ({ seq: this.first + i, m })).filter((r) => BigInt(r.seq) > seq).slice(0, Math.min(limit, 5));
    return JSON.stringify({ errcode: 0, errmsg: 'ok', chatdata: rows.map(({ seq: s, m }) => ({ seq: s, msgid: `m${s}`, publickey_ver: this.version, encrypt_random_key: publicEncrypt({ key: this.publicKey, padding: constants.RSA_PKCS1_PADDING }, Buffer.from('made-up-random-key')).toString('base64'), encrypt_chat_msg: Buffer.from(m).toString('base64') })) });
  }
  decrypt(key: string, message: string): string {
    if (key !== 'made-up-random-key') throw new SdkError(10006, 'decrypt');
    return Buffer.from(message, 'base64').toString('utf8');
  }
  media(id: string, index: string): { data: Buffer; next: string; done: boolean } {
    this.check('media', id);
    const data = this.media_[id];
    if (!data) throw new SdkError(10010, 'media');
    const at = Number(index.replace('Range:bytes=', '') || 0);
    return { data: data.subarray(at, at + this.piece), next: `Range:bytes=${at + this.piece}`, done: at + this.piece >= data.length };
  }
}

const folders: string[] = [];
let folder = '';
beforeEach(() => void folders.push((folder = mkdtempSync(path.join(os.tmpdir(), 'archive-wecom-')))));
afterAll(() => folders.forEach((f) => rmSync(f, { recursive: true, force: true })));

let time = Date.parse('2026-03-02T12:00:00Z');
const start = (sdk: FakeSdk, more: object = {}) => run({ sdk, folder: path.join(folder, 'work'), out: path.join(folder, 'out'), keys: { 1: pair.privateKey }, names: { pat: 'Pat Example', [SAM]: 'Sam Sample' }, now: () => time, wait: async () => undefined, ...more });
const zips = () => readdirSync(path.join(folder, 'out')).sort();
async function inside(names = zips()): Promise<InFile[]> {
  const out: InFile[] = [];
  for (const n of names) {
    const data = readFileSync(path.join(folder, 'out', n));
    out.push(...(await openZip(data)).map(zipFile));
  }
  return out;
}
const ids = (items: readonly Captured[]) => items.map((i) => i.sourceId);
const bytes = async (i: Captured, name: string) => {
  const a = i.attachments!.find((x) => x.name === name)!;
  return Buffer.from(await collect(typeof a.data === 'function' ? await a.data() : a.data));
};

const files = [madeUpFile('messages.jsonl', LINES.join('\n')), ...Object.entries(MEDIA).map(([id, data]) => madeUpFile(mediaName(id), data)), madeUpFile('missing.jsonl', `${JSON.stringify({ file: mediaName('made-up-file-old'), reason: 'WeCom no longer has it.' })}\n`), madeUpFile('names.json', JSON.stringify({ pat: 'Pat Example', [SAM]: 'Sam Sample' }))];
describeReader({
  reader,
  files,
  items: ['1001_text', '1002_file', '1003_image', '1004_mixed', '1004_mixed', '1006_record', '1007_voice', '1008_call', '1009_voip', '1010_switch', '1011_agree', '1012_meeting', '1013_new'],
  foreign: madeUpFile('messages.json', text),
  broken: [madeUpFile('messages.jsonl', `${LINES[0]}\n${LINES[1].slice(0, 90)}`)],
  attachment: { name: 'map.pdf', data: MEDIA['made-up-file-map'] },
  look: (items) => {
    const by = (id: string) => items.find((i) => i.sourceId === id)!;
    expect(by('1001_text')).toMatchObject({ kind: 'message', text: 'Good morning, here is the map.', direction: 'out', sender: { name: 'Pat Example', address: 'pat' }, recipients: [{ name: 'Sam Sample' }], sentAt: '2026-03-02T09:00:00.000Z' });
    expect(by('1003_image')).toMatchObject({ direction: 'in', title: 'Picture', attachments: [{ name: 'picture.png', type: 'image/png' }] });
    expect(by('1003_image').conversation).toEqual(by('1001_text').conversation);
    expect(by('1004_mixed')).toMatchObject({ direction: 'internal', text: 'Look at this:\n[Picture]', conversation: { id: 'wrExampleGroup' }, attachments: [{ name: 'picture.jpg' }] });
    expect(items.filter((i) => i.sourceId === '1004_mixed')[1]).toMatchObject({ kind: 'deletion', version: 'deleted', sentAt: '2026-03-02T09:04:00.000Z' });
    expect(by('1006_record').text).toBe('Group chat\n2026-03-02 08:43 UTC: First\n2026-03-02 08:44 UTC: Second\n[Picture]');
    expect(by('1007_voice')).toMatchObject({ title: 'Voice message, 0:10', attachments: [{ name: 'voice message.amr' }] });
    expect(by('1008_call')).toMatchObject({ kind: 'recording', title: 'Recording: Call, 3:05', extra: { seconds: 185 }, attachments: [{ name: 'recording.mp3' }] });
    expect(by('1009_voip')).toMatchObject({ kind: 'call', title: 'Call, 0:09' });
    expect(by('1010_switch')).toMatchObject({ sender: { address: 'lee' }, title: 'Went over to another company in WeCom' });
    expect(by('1012_meeting').text).toBe('The map\n2026-03-02 10:00 UTC – 2026-03-02 11:00 UTC\nRoom 2');
    expect(by('1013_new')).toMatchObject({ text: 'A kind of tomorrow', attachments: [{ name: 'file.bin' }] });
  },
});

it('brings the news after three days that nothing came, because WeCom gives out only five', async () => {
  const f = await feed('wecom', { door: 's3' });
  const quiet = async () => checkQuiet(f.deps, f.entry, await f.connection(f.id));
  f.pass(2.9 * 86_400_000);
  expect(await quiet()).toBe(false);
  f.pass(0.2 * 86_400_000);
  expect(await quiet()).toBe(true);
});

describe('the reader', () => {
  it('keeps the reason for a file that WeCom no longer has', async () => {
    const item = (await readAll(reader, files)).find((i) => i.sourceId === '1006_record')!;
    await expect((item.attachments![0].data as () => Promise<unknown>)()).rejects.toMatchObject({ kind: 'gone', message: 'WeCom no longer has it.' });
  });
  it('reads everything around a damaged line, and says so', async () => {
    const got: Captured[] = [];
    await expect((async () => {
      for await (const c of reader.read({ account: 'WeCom', own: [], timeZone: 'UTC', final: true, now: () => new Date(), wait: () => undefined, log: () => undefined }, [madeUpFile('messages.jsonl', [LINES[0], '{"msgid":"10', LINES[8]].join('\n'))])) got.push(c);
    })()).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('1 lines') });
    expect(ids(got)).toEqual(['1001_text', '1009_voip']);
  });
});

it('a picture that was damaged in one ZIP file comes with the next good one, and the same ZIP file again changes nothing', async () => {
  const id = 'made-up-file-map';
  const good = { 'messages.jsonl': `${LINES[1]}\n${LINES[0]}\n`, [mediaName(id)]: MEDIA[id] };
  const zip = await makeZip(good);
  const bad = Buffer.from(zip);
  // The bytes of the file aren't what their checksum says.
  bad.writeUInt32LE(5, bad.indexOf('PK\x01\x02', bad.indexOf('PK\x01\x02') + 1) + 16);
  const f = await feed('wecom', { door: 's3' });
  await intoFolder(f, { 'wecom-1.zip': bad });
  await f.runToEnd(f.id);
  const files = () => f.items().filter((i) => i.sourceId === '1002_file').sort((a, b) => a.versionNumber - b.versionNumber).map((i) => [i.kind, i.files.filter((x) => x.role === 'attachment').map((x) => x.name)]);
  expect(files()).toEqual([['message', []]]);
  for (const name of ['wecom-2.zip', 'wecom-3.zip']) {
    f.pass(3_600_000);
    await intoFolder(f, { [name]: name === 'wecom-3.zip' ? await makeZip({ ...good, 'note.txt': 'another' }) : zip });
    await f.runToEnd(f.id);
    expect(files()).toEqual([['message', []], ['message', ['map.pdf']]]);
  }
  expect(f.items().filter((i) => i.sourceId === '1001_text')).toHaveLength(1);
});

describe('the program on the computer', () => {
  it('writes everything into ZIP files that the reader takes, and asks only for new ones after that', async () => {
    const sdk = new FakeSdk();
    const r = await start(sdk);
    expect(r).toMatchObject({ messages: 13, files: 6, trouble: [] });
    const items = await readAll(reader, await inside());
    expect(ids(items).sort()).toEqual(ids(await readAll(reader, files)).sort());
    expect(await bytes(items.find((i) => i.sourceId === '1002_file')!, 'map.pdf')).toEqual(MEDIA['made-up-file-map']);
    // The large number of the meeting is still whole.
    expect(String(items.find((i) => i.sourceId === '1012_meeting')!.original.data)).toContain('6072773153468854000');
    const before = zips();
    sdk.asked = [];
    expect(await start(sdk)).toMatchObject({ messages: 0, zips: [] });
    expect(sdk.asked).toEqual(['chats 13']);
    expect(zips()).toEqual(before);
    sdk.messages.push(LINES[0].replace('1001_text', '1014_text'));
    expect(await start(sdk)).toMatchObject({ messages: 1 });
  });

  it('says a file is gone, tries a fault of the network again, and never leaves half a file', async () => {
    const sdk = new FakeSdk();
    let n = 0;
    sdk.fail = (what, id) => (id === 'made-up-file-call' && ++n === 2 ? 10001 : id === 'made-up-file-voice' ? 10003 : what === 'chats' && sdk.asked.length === 1 ? 10001 : undefined);
    expect(await start(sdk)).toMatchObject({ messages: 13, files: 5 });
    const items = await readAll(reader, await inside());
    expect(await bytes(items.find((i) => i.sourceId === '1008_call')!, 'recording.mp3')).toEqual(MEDIA['made-up-file-call']);
    await expect((items.find((i) => i.sourceId === '1007_voice')!.attachments![0].data as () => Promise<unknown>)()).rejects.toMatchObject({ message: expect.stringContaining('10003') });
    expect((await inside()).some((f) => f.name === mediaName('made-up-file-voice'))).toBe(false);
  });

  it('starts again at the same place when WeCom can\'t be reached', async () => {
    const sdk = new FakeSdk();
    sdk.fail = (what, id) => (what === 'chats' && id === '10' ? 10001 : undefined);
    await expect(start(sdk)).rejects.toThrow(/can't be reached/);
    expect(zips().filter((z) => z.endsWith('.zip'))).toHaveLength(2);
    sdk.fail = undefined;
    expect(await start(sdk)).toMatchObject({ messages: 3 });
    expect(new Set(ids(await readAll(reader, await inside()))).size).toBe(12);
    expect(zips().every((z) => z.endsWith('.zip'))).toBe(true);
  });

  it('stops without moving on when the address isn\'t allowed or the network fails for all files', async () => {
    const sdk = new FakeSdk();
    sdk.fail = () => 10009;
    await expect(start(sdk)).rejects.toThrow(/trusted addresses/);
    let gone = false;
    sdk.fail = (what) => ((gone ||= what === 'media') ? 10001 : undefined);
    await expect(start(sdk)).rejects.toThrow(/can't be reached/);
    expect(existsSync(path.join(folder, 'work/state.json'))).toBe(false);
    sdk.fail = undefined;
    expect(await start(sdk)).toMatchObject({ messages: 13 });
  });

  it('keeps messages it has no key for, and reads them when the key is there', async () => {
    const sdk = new FakeSdk();
    sdk.version = 2;
    sdk.publicKey = other.publicKey;
    const r = await start(sdk);
    expect(r).toMatchObject({ messages: 0, zips: [] });
    expect(r.trouble).toEqual([expect.stringMatching(/version 2 can't be read.*no private key/)]);
    expect((await start(sdk, { keys: { 1: pair.privateKey, 2: pair.privateKey } })).trouble).toHaveLength(1);
    expect(await start(sdk, { keys: { 1: pair.privateKey, 2: other.privateKey } })).toMatchObject({ messages: 13, trouble: [] });
    expect(readFileSync(path.join(folder, 'work/unread.jsonl'), 'utf8')).toBe('');
    expect(await readAll(reader, await inside())).toHaveLength(13);
  });

  it('notices a damaged file by its checksum, and begins a new ZIP file when one is large', async () => {
    const sdk = new FakeSdk();
    sdk.messages = Array.from({ length: 5 }, (_x, i) => LINES[1].replace('1002_file', `200${i}`).replace('made-up-file-map', `big-${i}`).replace('"md5sum": ""', `"md5sum": "${createHash('md5').update(i === 3 ? 'other' : Buffer.alloc(300_000, i)).digest('hex')}"`));
    sdk.media_ = Object.fromEntries(Array.from({ length: 5 }, (_x, i) => [`big-${i}`, Buffer.alloc(300_000, i)]));
    sdk.piece = 65_536;
    const r = await start(sdk, { large: 500_000 });
    expect(r).toMatchObject({ messages: 5, files: 4 });
    expect(r.zips.length).toBeGreaterThan(1);
    const items = await readAll(reader, await inside());
    expect(items).toHaveLength(5);
    expect((await bytes(items[4], 'map.pdf')).equals(Buffer.alloc(300_000, 4))).toBe(true);
    await expect((items.find((i) => i.sourceId === '2003')!.attachments![0].data as () => Promise<unknown>)()).rejects.toMatchObject({ message: expect.stringContaining('It arrived damaged from WeCom.') });
  });

  it('tries a file again in the next runs, and then sends its message once more with it', async () => {
    const sdk = new FakeSdk();
    sdk.fail = (_what, id) => (id === 'made-up-file-map' ? 10003 : undefined);
    await start(sdk);
    const first = zips();
    await expect(((await readAll(reader, await inside())).find((i) => i.sourceId === '1002_file')!.attachments![0].data as () => Promise<unknown>)()).rejects.toMatchObject({ message: expect.stringContaining('tried again') });
    time += 3_600_000;
    expect(await start(sdk)).toMatchObject({ messages: 0, zips: [] });
    sdk.fail = undefined;
    time += 3_600_000;
    const r = await start(sdk);
    expect(r.zips).toHaveLength(1);
    const late = await readAll(reader, await inside(r.zips));
    expect(late).toMatchObject([{ sourceId: '1002_file', completes: true }]);
    expect(await bytes(late[0], 'map.pdf')).toEqual(MEDIA['made-up-file-map']);
    expect(await start(sdk)).toMatchObject({ zips: [] });
    expect(zips()).toHaveLength(first.length + 1);
  });

  it('fetches the file of two messages again for both of them', async () => {
    const sdk = new FakeSdk();
    sdk.messages = [LINES[1], LINES[1].replace('1002_file', '1014_file')];
    sdk.fail = (_what, id) => (id === 'made-up-file-map' ? 10003 : undefined);
    await start(sdk);
    sdk.fail = undefined;
    time += 3_600_000;
    sdk.asked = [];
    const r = await start(sdk);
    const late = await readAll(reader, await inside(r.zips));
    expect(late.map((i) => [i.sourceId, i.completes])).toEqual([['1002_file', true], ['1014_file', true]]);
    for (const i of late) expect(await bytes(i, 'map.pdf')).toEqual(MEDIA['made-up-file-map']);
    expect(new Set(sdk.asked.filter((a) => a.startsWith('media'))).size).toBe(1);
  });

  it('takes the rest of a file that broke off out of the ZIP file', async () => {
    const sdk = new FakeSdk();
    sdk.messages = [LINES[1].replace('made-up-file-map', 'big')];
    sdk.media_ = { big: Buffer.alloc(300_000, 7) };
    sdk.piece = 65_536;
    let n = 0;
    sdk.fail = (_what, id) => (id === 'big' && ++n % 4 === 0 ? 10003 : undefined);
    const r = await start(sdk);
    expect(r).toMatchObject({ messages: 1, files: 0 });
    const zip = readFileSync(path.join(folder, 'out', r.zips[0]));
    expect(zip.length).toBeLessThan(5000);
    expect(zip.includes(Buffer.alloc(100, 7))).toBe(false);
    expect((await openZip(zip)).map((f) => f.name)).toEqual(['messages.jsonl', 'missing.jsonl', 'names.json']);
  });

  it('writes several ZIP files when very many messages have waited for their key', async () => {
    const sdk = new FakeSdk();
    sdk.messages = [];
    const count = 61_000;
    const work = path.join(folder, 'work');
    mkdirSync(work, { recursive: true });
    // Each one with a file of its own. The key of a message is only looked at in the usual size, so that this takes seconds.
    const line = (i: number) => JSON.stringify({ seq: i + 1, msgid: `m${i}`, publickey_ver: 1, encrypt_random_key: 'AAAA', encrypt_chat_msg: Buffer.from(LINES[1].replace('1002_file', `n${i}`).replace('made-up-file-map', `f${i}`)).toString('base64') });
    writeFileSync(path.join(work, 'unread.jsonl'), Array.from({ length: count }, (_x, i) => `${line(i)}\n`).join(''));
    sdk.media_ = Object.fromEntries(Array.from({ length: count }, (_x, i) => [`f${i}`, Buffer.from('.')]));
    const decrypt = (key: Parameters<typeof privateDecrypt>[0], data: Buffer) => (data.length > 100 ? privateDecrypt(key, data) : Buffer.from('made-up-random-key'));
    const r = await start(sdk, { decrypt });
    expect(r).toMatchObject({ messages: count, files: count, trouble: [] });
    expect(r.zips).toHaveLength(2);
    expect(readFileSync(path.join(work, 'unread.jsonl'), 'utf8')).toBe('');
    const names = (await Promise.all(r.zips.map(async (z: string) => (await openZip(readFileSync(path.join(folder, 'out', z)))).map((f) => f.name)))).flat();
    expect(names.filter((x) => x.startsWith('media/'))).toHaveLength(count);
  }, 180_000);

  it('begins a new ZIP file while it fetches many files again, and goes on where a run broke off', async () => {
    const sdk = new FakeSdk();
    sdk.messages = Array.from({ length: 6 }, (_x, i) => LINES[1].replace('1002_file', `300${i}`).replace('made-up-file-map', `big-${i}`));
    sdk.media_ = Object.fromEntries(Array.from({ length: 6 }, (_x, i) => [`big-${i}`, Buffer.alloc(300_000, i)]));
    sdk.piece = 65_536;
    sdk.fail = (what) => (what === 'media' ? 10003 : undefined);
    await start(sdk);
    const before = zips();
    let off = false;
    sdk.fail = (_what, id) => ((off ||= id === 'big-5') ? 10001 : undefined);
    await expect(start(sdk, { large: 500_000 })).rejects.toThrow(/can't be reached/);
    const first = zips().filter((z) => !before.includes(z));
    expect(first.length).toBeGreaterThan(1);
    expect(readFileSync(path.join(folder, 'work/again.jsonl'), 'utf8').trim().split('\n').length).toBeLessThan(6);
    sdk.fail = undefined;
    time += 3_600_000;
    expect((await start(sdk, { large: 500_000 })).trouble).toEqual([]);
    const late = await readAll(reader, await inside(zips().filter((z) => !before.includes(z))));
    expect([...new Set(ids(late))].sort()).toEqual(Array.from({ length: 6 }, (_x, i) => `300${i}`));
  });

  it('goes on after lines that were only half written, and keeps a copy of the files', async () => {
    const sdk = new FakeSdk();
    sdk.fail = (_what, id) => (id === 'made-up-file-map' ? 10003 : undefined);
    await start(sdk);
    sdk.version = 2;
    sdk.publicKey = other.publicKey;
    sdk.messages.push(LINES[0].replace('1001_text', '1014_text'));
    await start(sdk);
    const names = ['again.jsonl', 'unread.jsonl'].map((n) => path.join(folder, 'work', n));
    const damaged = names.map((f) => (appendFileSync(f, '{"seq":15,"msgid":"m1'), readFileSync(f, 'utf8')));
    sdk.fail = undefined;
    const r = await start(sdk, { keys: { 1: pair.privateKey, 2: other.privateKey } });
    expect(r.trouble).toHaveLength(2);
    for (const [i, f] of names.entries()) {
      expect(r.trouble[i]).toBe(`1 of 2 lines in ${f} can't be read, probably after a power cut or a full disk. The program goes on without them. A copy of the file is in ${f}.damaged-1.`);
      expect(readFileSync(`${f}.damaged-1`, 'utf8')).toBe(damaged[i]);
    }
    expect(ids(await readAll(reader, await inside(r.zips))).sort()).toEqual(['1002_file', '1014_text']);
    expect((await start(sdk)).trouble).toEqual([]);
  });

  it('names the file and says what to do when its place can\'t be read', async () => {
    const sdk = new FakeSdk();
    await start(sdk);
    const state = path.join(folder, 'work/state.json');
    writeFileSync(state, '{"seq":"1');
    await expect(start(sdk)).rejects.toThrow(`The file ${state} can't be read, probably after a power cut or a full disk. Delete it, and start the program again.`);
    rmSync(state);
    expect(await start(sdk)).toMatchObject({ messages: 13, trouble: [] });
  });

  it.each(['{}', '[]', '{"seq":null}', '{"seq":"five"}', '{"seq":"5","at":7}'])('says the same of a place that holds something else: %s', async (text) => {
    const sdk = new FakeSdk();
    await start(sdk);
    const state = path.join(folder, 'work/state.json');
    writeFileSync(state, text);
    await expect(start(sdk)).rejects.toThrow(`The file ${state} can't be read, probably after a power cut or a full disk. Delete it, and start the program again.`);
  });

  it('goes on without lines that hold no message with files, and keeps a copy of them', async () => {
    const sdk = new FakeSdk();
    sdk.fail = (_what, id) => (id === 'made-up-file-map' ? 10003 : undefined);
    await start(sdk);
    const file = path.join(folder, 'work/again.jsonl');
    appendFileSync(file, '{}\n[]\n{"text":"half a"}\n{"text":"{}","files":[5],"until":1}\n');
    sdk.fail = undefined;
    const r = await start(sdk);
    expect(r.trouble).toEqual([`4 of 5 lines in ${file} can't be read, probably after a power cut or a full disk. The program goes on without them. A copy of the file is in ${file}.damaged-1.`]);
    expect(ids(await readAll(reader, await inside(r.zips)))).toEqual(['1002_file']);
  });

  it('puts what isn\'t a message aside, says so once, and doesn\'t blame the key', async () => {
    const sdk = new FakeSdk();
    sdk.messages.push('Hello there', '5');
    const r = await start(sdk);
    expect(r).toMatchObject({ messages: 13, trouble: [expect.stringMatching(/^2 messages of WeCom could be decrypted, but .*strange\.jsonl/)] });
    const kept = readFileSync(path.join(folder, 'work/strange.jsonl'), 'utf8');
    expect(kept.trim().split('\n').map((l) => JSON.parse(l).msgid)).toEqual(['m14', 'm15']);
    expect(kept).not.toContain('Hello there');
    expect(existsSync(path.join(folder, 'work/unread.jsonl'))).toBe(false);
    expect((await start(sdk)).trouble).toEqual([]);
  });


  it('gives up a file after five days, and doesn\'t ask again for one that is gone', async () => {
    const sdk = new FakeSdk();
    sdk.fail = (_what, id) => (id === 'made-up-file-map' ? 10003 : id === 'made-up-file-voice' ? 10010 : undefined);
    await start(sdk);
    sdk.asked = [];
    time += 3_600_000;
    await start(sdk);
    expect(sdk.asked.filter((a) => a.startsWith('media'))).toEqual(['media made-up-file-map', 'media made-up-file-map']);
    time += 5 * 86_400_000;
    expect((await start(sdk)).trouble).toEqual([expect.stringMatching(/^1 file of WeCom couldn't be fetched for days.*The program has given up\./)]);
    sdk.asked = [];
    expect(await start(sdk)).toMatchObject({ zips: [] });
    expect(sdk.asked.filter((a) => a.startsWith('media'))).toEqual([]);
  });

  it('says that Node.js is too old instead of blaming the key, and keeps its place', async () => {
    const old = () => {
      throw new TypeError('RSA_PKCS1_PADDING is no longer supported for private decryption');
    };
    await expect(start(new FakeSdk(), { decrypt: old })).rejects.toThrow(/Install Node\.js 22\.20 or newer/);
    expect(existsSync(path.join(folder, 'work'))).toBe(false);
    const about = JSON.parse(readFileSync(path.join(import.meta.dirname, 'computer/package.json'), 'utf8'));
    expect(about.engines.node).toBe('>=22.20');
  });

  it.skipIf(process.platform === 'win32')('lets nobody else on the computer read the chats', async () => {
    const sdk = new FakeSdk();
    sdk.version = 3;
    await start(sdk);
    sdk.version = 1;
    sdk.messages.push(LINES[0].replace('1001_text', '1014_text'));
    await start(sdk);
    const mode = (...p: string[]) => statSync(path.join(folder, ...p)).mode & 0o777;
    expect([mode('out'), mode('work')]).toEqual([0o700, 0o700]);
    for (const f of zips()) expect(mode('out', f)).toBe(0o600);
    for (const f of ['state.json', 'unread.jsonl']) expect(mode('work', f)).toBe(0o600);
  });

  it('lets only one run work at a time, and takes over from one whose process is gone', () => {
    const work = path.join(folder, 'work');
    const mine = takeLock(work);
    expect(mine).toBeDefined();
    expect(takeLock(work)).toBeUndefined();
    // Seven hours of work are no reason to start a second run, as long as the first one gives signs of life.
    const lock = path.join(work, 'running');
    mine.free();
    const long = takeLock(work);
    utimesSync(lock, new Date(Date.now() - 5 * 3_600_000), new Date(Date.now() - 5 * 3_600_000));
    expect(takeLock(work)).toBeUndefined();
    long.free();
    // A number that no process has.
    writeFileSync(lock, '2147483646');
    const next = takeLock(work);
    expect(next).toBeDefined();
    expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));
    next.free();
    expect(readdirSync(work)).toEqual([]);
  });

  it('gives a sign of life while it works', () => {
    const work = path.join(folder, 'work');
    let clock = Date.now();
    const l = takeLock(work, () => clock);
    clock += 4 * 3_600_000;
    l.alive();
    expect(Math.abs(statSync(path.join(work, 'running')).mtimeMs - clock)).toBeLessThan(5000);
    l.free();
  });

  it('says that messages may be missing after more than five days', async () => {
    const sdk = new FakeSdk();
    await start(sdk);
    time += 6 * 86_400_000;
    expect((await start(sdk)).trouble).toEqual([expect.stringContaining('only the last five days')]);
  });

  it('calls the SDK as its header file says', () => {
    const calls: string[] = [];
    const answers: Record<string, unknown> = { NewSdk: 'sdk', Init: 0, NewSlice: 'slice', GetChatData: 0, GetContentFromSlice: Buffer.from('{"errcode":0}\0\0'), GetSliceLen: 13, NewMediaData: 'media', GetMediaData: 0, GetData: Buffer.from('abc'), GetDataLen: 3n, GetOutIndexBuf: 'Range:bytes=3-5', IsMediaDataFinish: 1, DecryptData: 10006 };
    const koffi = {
      load: (file: string) => ({ func: (line: string) => (...args: unknown[]) => {
        const name = /(\w+)\(/.exec(line)![1];
        const wanted = line.slice(line.indexOf('(') + 1, -1).split(',').filter((x) => x.trim()).length;
        expect(args, `${file}: ${line}`).toHaveLength(wanted);
        calls.push(name);
        return answers[name];
      } }),
      decode: (from: Buffer, _type: string, length: number) => [...from.subarray(0, length)],
    };
    const sdk = openSdk(koffi, { file: 'made-up.dll', corpId: 'corp', secret: 'made-up' });
    expect(sdk.chats(0n, 1000)).toBe('{"errcode":0}');
    expect(sdk.media('id', '')).toEqual({ data: Buffer.from('abc'), next: 'Range:bytes=3-5', done: true });
    expect(() => sdk.decrypt('key', 'message')).toThrow(/can't be decrypted/);
    sdk.close();
    expect(calls.filter((c) => c === 'FreeSlice')).toHaveLength(2);
    expect(calls).toEqual(expect.arrayContaining(['FreeMediaData', 'DestroySdk']));
  });

  /** Eight messages whose files WeCom has a fault with. */
  const inTrouble = async () => {
    const sdk = new FakeSdk();
    sdk.messages = Array.from({ length: 8 }, (_x, i) => LINES[1].replace('1002_file', `300${i}`).replace('made-up-file-map', `bad-${i}`));
    sdk.fail = (what, id) => (what === 'media' && id.startsWith('bad-') ? 10003 : undefined);
    await start(sdk);
    sdk.asked = [];
    time += 3_600_000;
    return sdk;
  };

  it('copies new messages before it tries files in trouble again', async () => {
    const sdk = await inTrouble();
    sdk.messages.push(LINES[1].replace('1002_file', '1014_file'));
    expect(await start(sdk)).toMatchObject({ messages: 1, files: 1 });
    const at = (name: string) => sdk.asked.findIndex((a) => a.startsWith(`media ${name}`));
    expect(at('made-up-file-map')).toBeGreaterThan(0);
    expect(at('bad-')).toBeGreaterThan(at('made-up-file-map'));
  });

  it('tries files in trouble for an hour at most, and begins with the others in the next run', async () => {
    const sdk = await inTrouble();
    const slow = sdk.fail!;
    sdk.fail = (what, id) => {
      if (what === 'media') time += 600_000;
      return slow(what, id);
    };
    const tried = () => [...new Set(sdk.asked.filter((a) => a.startsWith('media')).map((a) => a.slice(6)))];
    await start(sdk);
    const first = tried();
    expect(first.length).toBeGreaterThan(1);
    expect(first.length).toBeLessThan(8);
    sdk.asked = [];
    await start(sdk);
    expect(first).not.toContain(tried()[0]);
    sdk.fail = undefined;
    sdk.media_ = Object.fromEntries(Array.from({ length: 8 }, (_x, i) => [`bad-${i}`, Buffer.from('good')]));
    const r = await start(sdk);
    expect(ids(await readAll(reader, await inside(r.zips))).sort()).toEqual(Array.from({ length: 8 }, (_x, i) => `300${i}`));
  });

  it('says in plain words which file with a key is missing or empty', async () => {
    const settings = path.join(folder, 'wecom.json');
    writeFileSync(settings, readFileSync(path.join(import.meta.dirname, 'computer/wecom.json.example')));
    const said = () => promisify(execFile)(process.execPath, [path.join(import.meta.dirname, 'computer/wecom.mjs'), settings]).then(() => '', (err: { stderr: string }) => err.stderr.trim());
    expect(await said()).toContain(`The file ${path.join(folder, 'secret.txt')} is missing or empty. Save the secret of the chat archive of WeCom in it, or name another file in ${settings}.`);
    writeFileSync(path.join(folder, 'secret.txt'), 'made-up');
    const second = await said();
    expect(second).toContain(`The file ${path.join(folder, 'key-1.pem')} is missing or empty.`);
    expect(second).not.toMatch(/ENOENT|at main/);
  });

  it('is described with the files that it uses', () => {
    const row = JSON.parse(readFileSync(path.join(import.meta.dirname, '../_rows/wecom.json'), 'utf8')) as { steps: Array<{ text: string }> };
    const example = JSON.parse(readFileSync(path.join(import.meta.dirname, 'computer/wecom.json.example'), 'utf8')) as { secretFile: string; keys: Record<string, string> };
    for (const name of [example.secretFile, ...Object.values(example.keys)]) {
      expect(row.steps.some(({ text: t }) => /save|genrsa/i.test(t) && t.includes(name)), `where ${name} comes from`).toBe(true);
      expect(row.steps.some(({ text: t }) => t.includes('wecom.json') && t.includes(name)), `where ${name} belongs`).toBe(true);
    }
  });
});
