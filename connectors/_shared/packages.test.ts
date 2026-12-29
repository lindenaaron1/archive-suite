import { expect, it } from 'vitest';
import type { InFile } from '../../core/readers/_reader.js';
import { makeTar, makeZip } from '../../core/parts.test-help.js';
import { madeUpFile } from '../../core/testkit.js';
import { DEEPEST, parseJson } from '../../core/readers/_json-text.js';
import { pickJson } from './json-pick.js';
import { leadingOut } from './large.test-help.js';
import { folderOf, inZip, namesInZip } from './packages.js';
import { inTar } from './tar-index.js';

const FILES = { 'a/messages.json': '{"a":1}', 'a/empty.txt': '', [`${'long folder/'.repeat(20)}photo.jpg`]: 'x'.repeat(2000), 'last.bin': 'y'.repeat(512) };
const content = async (f: InFile) => Buffer.from(await f.bytes()).toString();

it('finds the files of a TAR and reads each from its place, whatever pieces it comes in', async () => {
  const tar = await makeTar(FILES);
  for (const size of [1, 511, 512, 5000, tar.length]) {
    const f: InFile = { ...madeUpFile('a.tar', tar), stream: async () => (async function* () { for (let i = 0; i < tar.length; i += size) yield tar.subarray(i, i + size); })() };
    const all = await inTar(f);
    expect(Object.fromEntries(await Promise.all(all.map(async (x) => [x.name, await content(x)]))), `pieces of ${size}`).toEqual(FILES);
  }
});

it('says that a TAR is damaged: cut short, changed, or no TAR at all', async () => {
  const tar = await makeTar(FILES);
  for (const bad of [tar.subarray(0, 700), tar.subarray(0, 100), Buffer.concat([tar.subarray(0, 100), Buffer.from('!'), tar.subarray(101)]), Buffer.from('x'.repeat(3000)), Buffer.alloc(0)]) await expect(inTar(madeUpFile('a.tar', bad))).rejects.toMatchObject({ kind: 'format' });
  await expect((await inTar(madeUpFile('a.tar', tar)))[2].bytes(1000)).rejects.toMatchObject({ kind: 'format' });
});

it('gives no names of a damaged ZIP, and throws when it is read; a fault of the store is no damage', async () => {
  const zip = await makeZip({ 'a/b.txt': 'one', '__MACOSX/a/b.txt': 'two' });
  expect(await namesInZip(madeUpFile('a.zip', zip))).toEqual(['a/b.txt']);
  const bad = madeUpFile('a.zip', zip.subarray(0, 60));
  expect(await namesInZip(bad)).toEqual([]);
  await expect(inZip(bad)).rejects.toMatchObject({ kind: 'format' });
  await expect(namesInZip({ ...bad, random: { size: 60, read: () => Promise.reject(new Error('the store is away')) } })).rejects.toThrow('the store is away');
});

it('keeps a name that leads outside as a name only', async () => {
  const names = await namesInZip(madeUpFile('a.zip', leadingOut(await makeZip({ 'xx/xx/secret.txt': 'one' }))));
  expect(names).toEqual(['../../secret.txt']);
  expect(folderOf(names[0])).toBe('../../');
  expect(folderOf('a.txt')).toBe('');
});

const picked = async (text: string, size = text.length || 1) => {
  const out: unknown[] = [];
  const bytes = Buffer.from(text);
  const source = async function* () { for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size); };
  for await (const p of pickJson(source(), 'The file', (path, first) => path.at(-1) === 'm' && first !== '[')) out.push(p.value);
  return out;
};
it('takes values out of JSON, cut at any place', async () => {
  const text = '{"x":{"m":1},"a\\"b":"m","l":[{"m":["\\\\",{"m":2},"é\u{1F600}",null,true]},{"m":"t\\"m"}],"m":-1.5e3}';
  for (const size of [1, 2, 5, 1000]) expect(await picked(text, size), `pieces of ${size}`).toEqual([1, '\\', { m: 2 }, 'é\u{1F600}', null, true, 't"m', -1500]);
});
it('says that JSON is damaged, also when it is only deep', async () => {
  for (const bad of ['', '{"m":1', '{"m":1}}', '{"m":x}', '{"m" 1 "a"}', '[1}', '{m:1}', '"a', '{"a":'.repeat(200) + '1' + '}'.repeat(200)]) await expect(picked(bad), bad.slice(0, 20)).rejects.toMatchObject({ kind: 'format' });
});

it('JSON may be as deep as services write it, and no deeper; signs in words don\'t count', () => {
  const deep = (n: number, inside = '1') => `${'{"a":'.repeat(n)}${inside}${'}'.repeat(n)}`;
  expect(parseJson(deep(DEEPEST))).toBeTypeOf('object');
  expect(() => parseJson(deep(DEEPEST + 1))).toThrow(SyntaxError);
  for (const words of ['['.repeat(500), `\\"${'{'.repeat(500)}`, `${'{'.repeat(500)}\\\\`]) expect(parseJson(`{"a":"${words}","b":[1]}`), words.slice(0, 4)).toMatchObject({ b: [1] });
  // A string that ends in a backslash ends there: what follows counts.
  expect(() => parseJson(`{"a":"\\\\","b":${deep(DEEPEST)}}`)).toThrow(SyntaxError);
  expect(() => parseJson(`{"a":"${'b'.repeat(300)}`)).toThrow(SyntaxError);
});
