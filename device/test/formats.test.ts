/** The small readers: property lists, the words inside `attributedBody`, the keys of an encrypted backup, the pasted line, the log. */
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fileKey, KeybagError, parseKeybag, unlock, unwrap, WrongPassword } from '../src/keybag.js';
import { readLine, Sorry } from '../src/line.js';
import { faultOf, fileLog, safeFacts } from '../src/log.js';
import { appleTime } from '../src/messages.js';
import { archivedRoot, parsePlist, PlistError, Uid } from '../src/plist.js';
import { readable, textOfTypedStream } from '../src/typedstream.js';
import { attributedBody } from './make-db.js';
import { archived, writePlist } from './make-plist.js';

const folder = mkdtempSync(path.join(tmpdir(), 'archive-helper-formats-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'hex');

describe('property lists', () => {
  it('reads a binary list that was put together by hand, byte for byte', () => {
    // {"a": 1, "b": [true, "x"]}: seven objects, a table of their places, and the 32 bytes at the end.
    const bytes = hex(`62706c6973743030 d201020304 5161 5162 1001 a20506 09 5178
      080d0f11131617 000000000000 01 01 0000000000000007 0000000000000000 0000000000000019`);
    expect(parsePlist(bytes)).toEqual({ a: 1, b: [true, 'x'] });
  });

  it('reads every kind of value', () => {
    const date = new Date('2026-02-03T04:05:06Z');
    const all = { text: 'plain', other: 'Grüße 🎒', whole: 70000, large: 5_000_000_000, negative: -3, real: 1.5, yes: true, no: false, when: date, bytes: new Uint8Array([1, 2, 3]), list: ['a', ['b']], long: 'x'.repeat(300), uid: new Uid(4), nothing: null };
    const back = parsePlist(writePlist(all)) as typeof all;
    expect(back).toEqual({ ...all, bytes: new Uint8Array([1, 2, 3]) });
    expect((back.when as Date).toISOString()).toBe(date.toISOString());
    expect((back.uid as Uid).value).toBe(4);
  });

  it('reads the XML kind that Apple\'s programs write beside a backup', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Device Name</key><string>Maya&#x2019;s &amp; Noah's iPhone</string>
  <key>IsEncrypted</key><true/>
  <key>Count</key><integer>12</integer>
  <key>Date</key><date>2026-02-03T04:05:06Z</date>
  <key>Data</key><data>AQID</data>
  <key>Apps</key><array><string>one</string><dict/><false/></array>
  <key>Empty</key><string/>
</dict></plist>`;
    expect(parsePlist(Buffer.from(xml))).toEqual({ 'Device Name': 'Maya\u2019s & Noah\'s iPhone', IsEncrypted: true, Count: 12, Date: new Date('2026-02-03T04:05:06Z'), Data: new Uint8Array([1, 2, 3]), Apps: ['one', {}, false], Empty: '' });
  });

  it('follows the pointers of an archived object one step', () => {
    const root = archivedRoot(parsePlist(archived({ RelativePath: 'Library/SMS/sms.db', Size: 4096, ProtectionClass: 3 }, 'MBFile', { EncryptionKey: new Uint8Array(44).fill(7) })));
    expect(root.RelativePath).toBe('Library/SMS/sms.db');
    expect(root.Size).toBe(4096);
    expect((root.EncryptionKey as { 'NS.data': Uint8Array })['NS.data']).toHaveLength(44);
  });

  it('gives an error for a broken list and never hangs', () => {
    const good = writePlist({ a: ['b', { c: 1 }] });
    expect(() => parsePlist(Buffer.from('not a list at all'))).toThrow(PlistError);
    expect(() => parsePlist(good.subarray(0, 20))).toThrow(PlistError);
    // Every single byte changed in turn: an answer or an error, each time at once.
    for (let i = 8; i < good.length; i++) {
      const bad = Buffer.from(good);
      bad[i] ^= 0xff;
      try {
        parsePlist(bad);
      } catch (err) {
        expect(err).toBeInstanceOf(PlistError);
      }
    }
    // A list that holds itself.
    const loop = hex('62706c6973743030 a100 08 000000000000 01 01 0000000000000001 0000000000000000 000000000000000a');
    expect(() => parsePlist(loop)).toThrow(PlistError);
  });
});

describe('the words inside attributedBody', () => {
  it('reads a body written out by hand in the form Messages uses', () => {
    const body = hex(`040b 73747265616d7479706564 81e803 840140 848484 12 4e5341747472696275746564537472696e67 00 8484 08 4e534f626a656374 00 85 92 848484 08 4e53537472696e67 01 94
      84012b 05 48656c6c6f 86 8402 6949 0105 92 848484 0c 4e5344696374696f6e617279 00 94 84016901 92 8496 96 1d 5f5f6b494d4d657373616765506172744174747269627574654e616d65 86 92 848484 08 4e534e756d626572 00 8484 07 4e5356616c7565 00 94 84012a 849999 00 868686`);
    expect(textOfTypedStream(body)).toBe('Hello');
  });

  it('reads short, long and very long words, with every sign kept', () => {
    for (const text of ['Hi', 'Grüße aus Köln 🎒👍🏽', 'a'.repeat(127), 'b'.repeat(128), `${'The list is long. '.repeat(40)}Ende 🎉`, 'c'.repeat(70_000)]) {
      expect(textOfTypedStream(attributedBody(text))).toBe(text);
      expect(textOfTypedStream(attributedBody(text, true))).toBe(text);
    }
  });

  it('gives nothing for bytes of another kind', () => {
    expect(textOfTypedStream(undefined)).toBeUndefined();
    expect(textOfTypedStream(new Uint8Array(40))).toBeUndefined();
    expect(textOfTypedStream(writePlist({ a: 1 }))).toBeUndefined();
    expect(textOfTypedStream(attributedBody('cut off in the middle').subarray(0, 60))).toBeUndefined();
  });

  it('takes the marks for files out of the words and nothing else', () => {
    expect(readable('\uFFFC')).toBeUndefined();
    expect(readable('\uFFFCThe view')).toBe('The view');
    expect(readable('  two  spaces ')).toBe('  two  spaces ');
    expect(readable('')).toBeUndefined();
    expect(readable(null)).toBeUndefined();
  });
});

describe('times of the database', () => {
  it('reads seconds and billionths of a second since 2001', () => {
    expect(appleTime(0)).toBeUndefined();
    expect(appleTime(null)).toBeUndefined();
    expect(appleTime(1)).toBe('2001-01-01T00:00:01.000Z');
    expect(appleTime(792_000_000)).toBe('2026-02-05T16:00:00.000Z');
    expect(appleTime(792_000_000n * 1_000_000_000n + 250_000_000n)).toBe('2026-02-05T16:00:00.250Z');
    expect(appleTime(792_000_000.5)).toBe('2026-02-05T16:00:00.500Z');
  });
});

describe('the keys of an encrypted backup', () => {
  const tlv = (tag: string, value: Buffer | number): Buffer => {
    const v = typeof value === 'number' ? hex(value.toString(16).padStart(8, '0')) : value;
    const head = Buffer.alloc(8);
    head.write(tag, 'latin1');
    head.writeUInt32BE(v.length, 4);
    return Buffer.concat([head, v]);
  };
  const wrap = (key: Buffer, secret: Buffer) => {
    const c = createCipheriv('id-aes256-wrap', key, hex('a6a6a6a6a6a6a6a6'));
    return Buffer.concat([c.update(secret), c.final()]);
  };
  function bag(password: string, o: { old?: boolean } = {}) {
    const salt = randomBytes(20);
    const first = randomBytes(20);
    const step = o.old ? Buffer.from(password) : pbkdf2Sync(password, first, 500, 32, 'sha256');
    const key = pbkdf2Sync(step, salt, 50, 32, 'sha1');
    const classKeys = [randomBytes(32), randomBytes(32)];
    const bytes = Buffer.concat([
      tlv('VERS', 5), tlv('TYPE', 1), tlv('UUID', randomBytes(16)), tlv('HMCK', randomBytes(40)), tlv('WRAP', 0), tlv('SALT', salt), tlv('ITER', 50),
      ...(o.old ? [] : [tlv('DPWT', 1), tlv('DPIC', 500), tlv('DPSL', first)]),
      tlv('UUID', randomBytes(16)), tlv('CLAS', 3), tlv('WRAP', 2), tlv('KTYP', 0), tlv('WPKY', wrap(key, classKeys[0])),
      tlv('UUID', randomBytes(16)), tlv('CLAS', 4), tlv('WRAP', 2), tlv('KTYP', 0), tlv('WPKY', wrap(key, classKeys[1])),
      // A key that only the iPhone itself can open: it is passed over.
      tlv('UUID', randomBytes(16)), tlv('CLAS', 6), tlv('WRAP', 1), tlv('KTYP', 0), tlv('WPKY', randomBytes(40)),
    ]);
    return { bytes, classKeys };
  }

  it('unwraps a key as RFC 3394 lays down (the example in its section 4.6)', () => {
    const kek = hex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
    const wrapped = hex('28c9f404c4b810f4cbccb35cfb87f8263f5786e2d80ed326cbc7f0e71a99f43bfb988b9b7a02dd21');
    expect(unwrap(kek, wrapped).toString('hex')).toBe('00112233445566778899aabbccddeeff000102030405060708090a0b0c0d0e0f');
    expect(() => unwrap(Buffer.alloc(32, 1), wrapped)).toThrow();
    expect(() => unwrap(kek, wrapped.subarray(0, 20))).toThrow(KeybagError);
  });

  it('opens the class keys with the right password, in the form since iOS 10.2 and in the older one', async () => {
    for (const old of [false, true]) {
      const made = bag('correct horse battery', { old });
      const parsed = parseKeybag(made.bytes);
      expect(parsed.rounds).toBe(50);
      expect(parsed.firstRounds).toBe(old ? undefined : 500);
      const keys = await unlock(parsed, 'correct horse battery');
      expect([...keys.keys()]).toEqual([3, 4]);
      expect(keys.get(3)).toEqual(made.classKeys[0]);
      expect(keys.get(4)).toEqual(made.classKeys[1]);
      const one = randomBytes(32);
      expect(fileKey(keys, 4, wrap(made.classKeys[1], one))).toEqual(one);
      expect(() => fileKey(keys, 6, wrap(made.classKeys[1], one))).toThrow(KeybagError);
      expect(() => fileKey(keys, 3, wrap(made.classKeys[1], one))).toThrow(KeybagError);
    }
  });

  it('says so when the password is wrong, also when it differs only in a sign that looks the same', async () => {
    const made = parseKeybag(bag('Pässe 2026').bytes);
    await expect(unlock(made, 'Pässe 2027')).rejects.toThrow(WrongPassword);
    await expect(unlock(made, '')).rejects.toThrow(WrongPassword);
    await expect(unlock(made, 'Pa\u0308sse 2026')).rejects.toThrow(WrongPassword);
    expect((await unlock(made, 'Pässe 2026')).size).toBe(2);
  });

  it('refuses keys that are cut off or empty', () => {
    const made = bag('x').bytes;
    expect(() => parseKeybag(made.subarray(0, made.length - 9))).toThrow(KeybagError);
    expect(() => parseKeybag(Buffer.alloc(0))).toThrow(KeybagError);
    expect(() => parseKeybag(randomBytes(64))).toThrow(KeybagError);
  });
});

describe('the pasted line', () => {
  const line = (o: object) => `AS1.${Buffer.from(JSON.stringify(o)).toString('base64url')}`;
  const good = { a: 'https://archive.example.com/', d: 'abcdefghij12', k: 'k'.repeat(40), t: 'iphone' };

  it('takes the line of the web page, also with spaces and line breaks from copying', () => {
    expect(readLine(line(good))).toEqual({ address: 'https://archive.example.com', device: 'abcdefghij12', key: 'k'.repeat(40) });
    const l = line(good);
    expect(readLine(`  ${l.slice(0, 30)}\n${l.slice(30)}  `).device).toBe('abcdefghij12');
    expect(readLine(line({ ...good, a: 'http://127.0.0.1:4630' })).address).toBe('http://127.0.0.1:4630');
    expect(readLine(line({ ...good, a: 'https://example.com/prod/' })).address).toBe('https://example.com/prod');
  });

  it('says in plain words what is wrong with another line', () => {
    const wrong = (l: string) => {
      try {
        readLine(l);
      } catch (err) {
        expect(err).toBeInstanceOf(Sorry);
        return (err as Error).message;
      }
      throw new Error('This line should not be taken.');
    };
    expect(wrong('')).toMatch(/Paste the line/);
    expect(wrong('hello there')).toMatch(/starts with "AS1\."/);
    expect(wrong(line(good).slice(0, 40))).toMatch(/cut off/);
    expect(wrong(line({ ...good, t: 'android' }))).toMatch(/Android phone/);
    expect(wrong(line({ ...good, t: 'browser' }))).toMatch(/browser button/);
    expect(wrong(line({ ...good, k: 'short' }))).toMatch(/cut off/);
    expect(wrong(line({ ...good, d: 'UPPER-CASE!!' }))).toMatch(/cut off/);
    // A key never travels in the open, and an address never carries a name and password.
    expect(wrong(line({ ...good, a: 'http://archive.example.com' }))).toMatch(/not a safe one/);
    expect(wrong(line({ ...good, a: 'https://someone:secret@archive.example.com' }))).toMatch(/doesn't take/);
    expect(wrong(line({ ...good, a: 'not an address' }))).toMatch(/no address/);
  });
});

describe('the log', () => {
  it('takes numbers, yes or no and the helper\'s own short words, and nothing a message could hold', () => {
    expect(safeFacts({ stored: 3, done: true, ended: 'offline', source: 'bqwertyuiopas', code: 'ECONNREFUSED' })).toEqual({ stored: 3, done: true, ended: 'offline', source: 'bqwertyuiopas', code: 'ECONNREFUSED' });
    expect(safeFacts({ a: 'See you at ten', b: '+12025550111', c: 'priya@example.com', d: 'C:\\Users\\someone\\file', e: 'x12025550111', f: Number.NaN, g: undefined, h: 'a'.repeat(60) })).toEqual({});
  });

  it('writes the kind of a fault, never its own words', () => {
    const fault = Object.assign(new TypeError('Could not read "See you at ten" from +12025550111'), { code: 'ENOENT' });
    expect(faultOf(fault)).toEqual({ fault: 'TypeError', code: 'ENOENT' });
    expect(faultOf('just a string')).toEqual({ fault: 'String' });
    expect(faultOf(undefined)).toEqual({ fault: 'Error' });
    const file = path.join(folder, 'log', 'helper.log');
    const log = fileLog(file, () => new Date('2026-02-03T04:05:06Z'));
    log('not-sent', { source: 'mac', ...faultOf(fault), words: 'See you at ten' });
    log('an event with spaces +12025550111', { stored: 2 });
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as object);
    expect(lines).toEqual([
      { at: '2026-02-03T04:05:06.000Z', event: 'not-sent', source: 'mac', fault: 'TypeError', code: 'ENOENT' },
      { at: '2026-02-03T04:05:06.000Z', event: 'event', stored: 2 },
    ]);
  });
});
