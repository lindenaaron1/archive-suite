import { describe, expect, it } from 'vitest';
import { signDevice } from '../../core/webhook.js';
import { cleanAddress, tooShort } from '../src/capture.js';
import { isHere, originOf, readLine, Sorry } from '../src/line.js';
import { itemOf, pageId, pauseAfter } from '../src/queue.js';
import { nextTime, readPages } from '../src/round.js';
import { sha256, sign, signingKey } from '../src/sign.js';
import { clockWords } from '../src/state.js';
import { MOST_WORDS, Words } from '../src/words.js';

const KEY = 'aMadeUpKeyForTheTests1234567890';
const lineOf = (o: object) => `AS1.${Buffer.from(JSON.stringify(o)).toString('base64url')}`;
const good = { a: 'https://archive.example.com', d: 'abcdefghij12', k: KEY, t: 'browser' };

describe('the pasted line', () => {
  it('gives address, name and key, also with line breaks from an e-mail in it', () => {
    const l = lineOf(good);
    expect(readLine(` ${l.slice(0, 30)}\r\n${l.slice(30)} `)).toEqual({ address: 'https://archive.example.com', device: 'abcdefghij12', key: KEY });
    expect(readLine(lineOf({ ...good, a: 'http://127.0.0.1:4630/' })).address).toBe('http://127.0.0.1:4630');
  });
  it.each([
    ['nothing', '', /Paste the line/],
    ['something else', 'https://archive.example.com', /starts with "AS1\."/],
    ['a cut line', lineOf(good).slice(0, 60), /cut off/],
    ['letters that mean nothing', 'AS1.%%%%', /cut off/],
    ['no object', `AS1.${Buffer.from('null').toString('base64url')}`, /cut off/],
    ['the line of a phone', lineOf({ ...good, t: 'android' }), /Android phone/],
    ['the line of a computer', lineOf({ ...good, t: 'iphone' }), /computer helper/],
    ['an open address', lineOf({ ...good, a: 'http://archive.example.com' }), /not a safe one/],
    ['an open address that only begins like this computer', lineOf({ ...good, a: 'http://localhost.example.com' }), /not a safe one/],
    ['an address with something behind it', lineOf({ ...good, a: 'https://archive.example.com/?to=1' }), /form/],
    ['an address with a place on the page', lineOf({ ...good, a: 'https://archive.example.com/#x' }), /form/],
    ['another kind of address', lineOf({ ...good, a: 'file:///c:/x' }), /not a safe one/],
    ['an address with a password', lineOf({ ...good, a: 'https://a:b@archive.example.com' }), /form/],
  ])('refuses %s in plain words', (_what, line, words) => {
    expect(() => readLine(line)).toThrow(Sorry);
    expect(() => readLine(line)).toThrow(words);
  });
  it('takes only this computer itself for this computer', () => {
    expect(['127.0.0.1', 'localhost', 'localhost.example.com', '127.0.0.1.example.com', 'mylocalhost', '127.0.0.2', ''].map(isHere)).toEqual([true, true, false, false, false, false, false]);
  });
  it('asks the browser for this one address only', () => {
    expect(originOf('https://archive.example.com')).toBe('https://archive.example.com/*');
    expect(originOf('http://127.0.0.1:4630')).toBe('http://127.0.0.1/*');
  });
});

describe('the signature', () => {
  it('is the one the archive works out', async () => {
    const key = await signingKey(KEY);
    for (const body of ['', '{"items":[]}', 'Grüße, 世界 🙂']) expect(await sign(key, '1767225600', 'POST', '/device/v1/items', body)).toBe(signDevice(KEY, '1767225600', 'POST', '/device/v1/items', body));
  });
  it('comes from a key that can\'t be read out again', async () => {
    const key = await signingKey(KEY);
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
  });
});

describe('the item', () => {
  const facts = { url: 'https://social.example.com/pat', title: 'Pat', takenAt: '2026-02-07T10:00:00.000Z', text: 'Words', files: [{ name: 'page.png', type: 'image/png', sha256: 'a'.repeat(64), size: 3 }], extra: { address: 'https://social.example.com/pat' } };
  it('is the page at this time', async () => {
    expect(await itemOf(facts)).toMatchObject({ id: facts.url, version: facts.takenAt, sentAt: facts.takenAt, kind: 'file', account: 'social.example.com', title: 'Pat', text: 'Words' });
  });
  it('has a note beside it if the clock was wrong, and else none', async () => {
    expect((await itemOf(facts, -120)).extra).toEqual({ ...facts.extra, clockWrongBySeconds: -120 });
    expect((await itemOf(facts)).extra).toEqual(facts.extra);
  });
  it('tells long addresses apart that begin the same', async () => {
    const long = `https://social.example.com/${'x'.repeat(400)}`;
    const [a, b] = [await pageId(`${long}1`), await pageId(`${long}2`)];
    expect(a).not.toBe(b);
    expect(a.length).toBeLessThanOrEqual(300);
    expect(a).toContain(await sha256(`${long}1`));
  });
  it('drops the place on the page from the address, but not the page itself', () => {
    expect(cleanAddress('https://pat:secret@social.example.com/pat?x=1#top')).toBe('https://social.example.com/pat?x=1');
    expect(cleanAddress('https://app.example.com/#/post/7')).toBe('https://app.example.com/#/post/7');
    expect(cleanAddress('https://app.example.com/#!post')).toBe('https://app.example.com/#!post');
  });
});

describe('the words', () => {
  it('keeps the first look as it is and adds what comes later', () => {
    const w = new Words();
    w.add('Menu\nPost 1\nLike\n\n\nPost 2\nLike');
    w.add('Menu\nPost 2\nLike\nPost 3\nLike');
    expect(w.all()).toBe('Menu\nPost 1\nLike\n\nPost 2\nLike\nPost 3');
  });
  it('stops at what the archive takes', () => {
    const w = new Words();
    w.add(Array.from({ length: 30_000 }, (_, i) => `${i} ${'word '.repeat(10)}`).join('\n'));
    expect(w.full).toBe(true);
    expect(w.all().length).toBeLessThanOrEqual(MOST_WORDS);
  });
});

describe('what the person is told', () => {
  it('names a wrong clock in round numbers', () => {
    expect(clockWords(5 * 86_400 + 40)).toMatch(/at least 5 days ahead/);
    expect(clockWords(-3 * 3600)).toMatch(/about 3 hours behind/);
    expect(clockWords(61)).toMatch(/at least 1 minute ahead/);
  });
  it('sees when the picture ends before the page does', () => {
    expect(tooShort(8020, 8020, 1)).toBe(false);
    expect(tooShort(7980, 8020, 1)).toBe(false);
    expect(tooShort(7800, 8020, 1)).toBe(true);
    expect(tooShort(16_040 - 200, 16_040, 2)).toBe(false);
    expect(tooShort(5568, 8020, 1)).toBe(true);
  });
});

describe('the weekly reminder', () => {
  it('finds the next time', () => {
    const wednesday = new Date(2026, 0, 7, 10, 0);
    expect(nextTime(wednesday, 3, '10:01')).toEqual(new Date(2026, 0, 7, 10, 1));
    expect(nextTime(wednesday, 3, '10:00')).toEqual(new Date(2026, 0, 14, 10, 0));
    expect(nextTime(wednesday, 1, '09:00')).toEqual(new Date(2026, 0, 12, 9, 0));
  });
  it('stays at the same time of day when the clocks change', () => {
    for (let d = new Date(2026, 0, 1); d.getFullYear() === 2026; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
      const n = nextTime(d, 1, '09:00');
      expect([n.getDay(), n.getHours(), n.getMinutes()]).toEqual([1, 9, 0]);
      expect(n.getTime() - d.getTime()).toBeLessThan(8 * 24 * 3_600_000);
    }
  });
  it('reads the list of pages', () => {
    expect(readPages(' https://www.example.com/pat \n\nsocial.example.com/pat\nhttps://www.example.com/pat')).toEqual(['https://www.example.com/pat', 'https://social.example.com/pat']);
    expect(() => readPages('javascript:alert(1)')).toThrow(Sorry);
    expect(() => readPages('file:///c:/x')).toThrow(Sorry);
    expect(() => readPages('hello')).toThrow(/hello/);
    expect(() => readPages(Array.from({ length: 51 }, (_, i) => `example.com/${i}`).join('\n'))).toThrow(/50/);
  });
});

it('tries again soon at first, and never gives up', () => {
  expect([0, 1, 2, 3, 6, 500].map(pauseAfter)).toEqual([1, 1, 2, 4, 30, 30]);
});
