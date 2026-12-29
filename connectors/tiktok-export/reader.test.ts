import { describe, expect, it } from 'vitest';
import type { InFile } from '../../core/readers/_reader.js';
import { describeReader, fixture, madeUpFile, readAll } from '../../core/testkit.js';
import { pickJson } from '../_shared/json-pick.js';
import { measured } from '../_shared/large.test-help.js';
import { readTold } from '../_shared/reader.test-help.js';
import reader from './reader.js';

const good = fixture(import.meta.dirname, 'user_data_tiktok.json').toString();
const file = madeUpFile('TikTok_Data_1772000000/user_data_tiktok.json', good);

describeReader({
  reader,
  files: [file],
  items: 4 + 2 + 1 + 3,
  foreign: madeUpFile('user_data.json', '{"name":"Pat","Date":"2026-01-01"}'),
  ctx: { account: 'TikTok', own: [] },
  attachment: { none: 'the export holds links only' },
  broken: [madeUpFile('user_data_tiktok.json', good.slice(0, 1500))],
  look: (items) => {
    const find = (text: string) => items.find((i) => i.text?.startsWith(text))!;
    expect(find('Do you')).toMatchObject({ kind: 'message', account: 'TikTok', sender: { name: 'kim.example' }, recipients: [{ name: 'pat.example' }], direction: 'in', conversation: { name: 'kim.example' }, sentAt: '2026-02-27T09:00:00.000Z' });
    expect(find('Yes')).toMatchObject({ text: 'Yes, from {March} on [really].', direction: 'out', recipients: [{ name: 'kim.example' }] });
    expect(items.filter((i) => i.text === 'ok')).toHaveLength(2);
    expect(find('What a tree')).toMatchObject({ text: 'What a tree! \u{1F333}', title: 'Comment on TikTok', kind: 'post' });
    expect(find('Thank you')).toMatchObject({ text: 'Thank you "Kim"', extra: { address: 'https://www.example.com/share/video/3/' } });
    expect(find('Hello from Pat')).toMatchObject({ title: 'Comment on TikTok', sentAt: '2026-01-05T10:01:00.000Z' });
    expect(find('Pruning roses')).toMatchObject({ text: 'Pruning roses\nHands with shears', title: 'Post on TikTok' });
    expect(find('A mistake').title).toBe('Deleted post on TikTok');
  },
});

/** The same text in small pieces, cut anywhere, also inside a letter. */
const inBits = async function* (text: string, size: number) {
  const all = Buffer.from(text);
  for (let i = 0; i < all.length; i += size) yield all.subarray(i, i + size);
};

it('gives the same numbers for a later export, whose links have changed', async () => {
  const later = madeUpFile('user_data.json', good.replaceAll('x-expires=1', 'x-expires=2').replace('"12"', '"15"'));
  const ids = async (f: InFile) => (await readAll(reader, [f], { account: 'TikTok' })).map((i) => i.sourceId);
  expect(await ids(later)).toEqual(await ids(file));
});

it('gives a message the same number in two exports that come together', async () => {
  const second = madeUpFile('TikTok_Data_1773000000/user_data_tiktok.json', good);
  const items = await readAll(reader, [file, second], { account: 'TikTok' });
  expect(items).toHaveLength(20);
  expect(new Set(items.map((i) => i.sourceId)).size).toBe(10);
});

it('reads the older names of the same parts', async () => {
  const old = madeUpFile('user_data.json', JSON.stringify({ 'Your Activity': {}, 'Direct Message': { 'Direct Messages': { ChatHistory: { 'Chat History with kim.example:': [{ Date: '2026-02-27 09:00:00', From: 'kim.example', Content: 'Hello' }] } } }, Post: { Posts: { VideoList: [{ Date: '2026-02-20 09:00:00', Link: 'https://files.example.com/a.mp4', Title: 'One' }] } } }));
  const items = await readAll(reader, [old], { account: 'TikTok' });
  expect(items.map((i) => [i.title, i.text])).toEqual([['TikTok message', 'Hello'], ['Post on TikTok', 'One']]);
  expect(items[0].direction, 'the partner is known by name').toBe('in');
});

it('takes parts out of a text that comes in pieces of any size', async () => {
  const text = '\uFEFF{"a":{"b":[1,{"c":"x]\\"}"}],"d":-2.5e3,"e":"\\u00fc\u{1F333}"},"f":[{"b":[true,null]},{"b":[]}],"g":{}}';
  const want = (path: readonly string[], first: string) => (path.at(-1) === 'b' && first === '[') || path.at(-1) === 'd' || path.at(-1) === 'e';
  for (const size of [1, 2, 3, 7, 1000]) {
    const got = [];
    for await (const p of pickJson(inBits(text, size), 'This file', want)) got.push([p.path.join('/'), p.value]);
    expect(got, `pieces of ${size}`).toEqual([['a/b', [1, { c: 'x]"}' }]], ['a/d', -2500], ['a/e', '\u00fc\u{1F333}'], ['f/b', [true, null]], ['f/b', []]]);
  }
  for (const bad of ['', '{"a":[1,2}', '{"a":1', '{"a":"b', '{a:1}', '{"a":1}}', '{"a":[1]} {']) await expect((async () => { for await (const _p of pickJson(inBits(bad, 2), 'This file', () => false)); })(), bad).rejects.toThrow(/damaged/);
});

it('reads a very large export without holding it', async () => {
  let most = 0;
  let sent = 0;
  const row = JSON.stringify({ Date: '2026-01-01 11:00:00', Link: 'https://www.example.com/share/video/1234567890123456789/' });
  async function* large() {
    yield Buffer.from('{"Activity":{"Video Browsing History":{"VideoList":[');
    const block = Buffer.from(`${Array(10_000).fill(row).join(',')},`);
    const before = process.memoryUsage().arrayBuffers + process.memoryUsage().heapUsed;
    for (let i = 0; i < 60; i++) {
      sent += block.length;
      yield block;
      if (i % 6 === 0) most = Math.max(most, process.memoryUsage().arrayBuffers + process.memoryUsage().heapUsed - before);
    }
    yield Buffer.from(`${row}]}},"Direct Messages":{"Chat History":{"ChatHistory":{"Chat History with kim.example:":[{"Date":"2026-02-27 09:00:00","From":"kim.example","Content":"At last"}]}}}}`);
  }
  const f = { ...madeUpFile('user_data_tiktok.json', ''), size: 60_000_000, bytes: () => Promise.reject(new Error('Too large to be read at once.')), stream: async () => large() } as InFile;
  const items = await readAll(reader, [f], { account: 'TikTok' });
  expect(sent).toBeGreaterThan(100_000_000);
  expect(items.map((i) => i.text)).toEqual(['At last']);
  expect(most).toBeLessThan(150_000_000);
}, 120_000);

it('says what to do with the format TXT', async () => {
  await expect(readAll(reader, [madeUpFile('TikTok/Direct Messages/Chat History.txt', '>>> Chat History with kim.example')])).rejects.toThrow(/choose the format JSON/);
});

describe('posts and comments', () => {
  const of = (o: object) => madeUpFile('user_data_tiktok.json', JSON.stringify({ 'Your Activity': {}, 'Profile And Settings': {}, ...o }));
  const posts = (rows: readonly object[], list = 'Posts') => of({ Post: { [list]: { VideoList: rows } } });
  it('a new link and more likes are no new version', async () => {
    const later = madeUpFile('user_data.json', good.replaceAll('x-expires=1', 'x-expires=2').replace('"12"', '"15"'));
    const all = async (f: InFile) => (await readAll(reader, [f], { account: 'TikTok' })).map((i) => `${i.sourceId} ${i.version}`);
    expect(await all(later)).toEqual(await all(file));
    const [there] = await readAll(reader, [posts([{ Date: '2026-02-27 09:00:00', Link: 'https://files.example.com/a.mp4', Title: 'A rose' }])]);
    const [deleted] = await readAll(reader, [posts([{ Date: '2026-02-27 09:00:00', 'Date Deleted': '2026-03-01 09:00:00', Link: 'https://files.example.com/a.mp4', Title: 'A rose' }], 'Recently Deleted Posts')]);
    expect(deleted.sourceId).toBe(there.sourceId);
    expect(deleted.version).not.toBe(there.version);
  });
  it('reads comments under the names that TikTok describes, and tells of those whose words it can\'t find', async () => {
    const comments = of({ Comment: { Comments: { CommentsList: [{ Date: '2026-02-27 09:00:00', 'Comment content': 'Nice', 'Original post landing page link': 'https://www.example.com/1' }, { date: '2026-02-27 09:01:00', comment: 'Old name' }, { Date: '2026-02-27 09:02:00', Remark: 'New name' }, {}] } } });
    const { items, told } = await readTold(reader, [comments]);
    expect(items.map((i) => [i.text, i.extra?.address])).toEqual([['Nice', 'https://www.example.com/1'], ['Old name', undefined]]);
    expect(told).toEqual(['user_data_tiktok.json: In "user_data_tiktok.json" the words of one comment weren\'t found, so it was left out.']);
  });
  it('a deleted post says when it was deleted, and two of them stay two', async () => {
    const items = await readAll(reader, [posts([{ 'Date Deleted': '2026-02-28 09:00:00', Link: 'https://files.example.com/1' }, { 'Date Deleted': '2026-02-28 10:00:00', Link: 'https://files.example.com/2' }], 'Recently Deleted Posts')]);
    expect(items.map((i) => [i.title, i.sentAt, i.extra?.deleted])).toEqual([['Deleted post on TikTok', undefined, '2026-02-28T09:00:00.000Z'], ['Deleted post on TikTok', undefined, '2026-02-28T10:00:00.000Z']]);
    const later = await readAll(reader, [posts([{ 'Date Deleted': '2026-02-28 10:00:00', Link: 'https://files.example.com/3' }], 'Recently Deleted Posts')]);
    expect(later[0].sourceId).toBe(items[1].sourceId);
  });
  it('a time is UTC in every form', async () => {
    for (const d of ['2026-02-27 09:00:00', '2026-02-27 09:00:00 UTC', '02/27/2026 09:00:00', '2026-02-27T09:00:00', 'February 27, 2026 09:00:00', '1772182800']) expect((await readAll(reader, [posts([{ Date: d, Title: 'a' }])]))[0].sentAt, d).toBe('2026-02-27T09:00:00.000Z');
  });
  it('a list of more than 50 MB is read, one entry after the other', { timeout: 120_000 }, async () => {
    const source = function* (): Generator<Uint8Array> {
      yield Buffer.from('{"Your Activity":{},"Direct Messages":{"Chat History":{"ChatHistory":{"Chat History with kim:":[');
      for (let i = 0; i < 60; i++) yield Buffer.from(Array.from({ length: 1000 }, (_x, n) => `${i + n ? ',' : ''}${JSON.stringify({ Date: '2026-02-27 09:00:00', From: 'kim', Content: `${i} ${n} ${'made-up words '.repeat(70)}` })}`).join(''));
      yield Buffer.from(']}}}}');
    };
    const { count, megabytes } = await measured(reader, 'user_data_tiktok.json', source);
    expect(count).toBe(60_000);
    expect(megabytes).toBeLessThan(250);
  });
});

it('one entry of more than 50 MB is refused, however large the file may be', { timeout: 60_000 }, async () => {
  const text = async function* (megabytes: number): AsyncGenerator<Uint8Array> {
    yield Buffer.from('{"a":[{"b":"');
    for (let i = 0; i < megabytes; i++) yield Buffer.alloc(1024 * 1024, 'x');
    yield Buffer.from('"}]}');
  };
  const read = async (megabytes: number, want: (path: readonly string[], first: string) => boolean) => {
    let n = 0;
    for await (const _x of pickJson(text(megabytes), '"a.json"', want)) n += 1;
    return n;
  };
  const entry = (path: readonly string[], first: string) => path.length === 1 && first === '{';
  await expect(read(51, entry)).rejects.toThrow('One entry in "a.json" is larger than 50 MB, too large to be read.');
  expect(await read(20, entry)).toBe(1);
  expect(await read(60, () => false)).toBe(0);
});
