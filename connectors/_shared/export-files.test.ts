import { expect, it } from 'vitest';
import { Problem } from '../../core/contract.js';
import type { InFile } from '../../core/readers/_reader.js';
import { madeUpFile, readerCtx } from '../../core/testkit.js';
import { finder, readJson, skipDamaged, startOf } from './export-files.js';

const failing = (err: Error): InFile => ({ ...madeUpFile('export/a/list.json', ''), bytes: () => Promise.reject(err) });

it('says why a file can\'t be read: damaged, too large, or not given by the store', async () => {
  await expect(readJson(madeUpFile('export/a/list.json', '{"half'), 'the export')).rejects.toThrow('The file a/list.json of the export is damaged.');
  await expect(readJson(failing(new Problem('format', '"list.json" is larger than 200 MB, too large to be read.')), 'the export')).rejects.toThrow('larger than 200 MB');
  await expect(readJson(failing(new Error('the store is away')), 'the export')).rejects.toThrow('the store is away');
  expect(await readJson(madeUpFile('a.json', '\uFEFF[1]'), 'the export')).toEqual([1]);
});

it('goes on after a damaged file, and stops where nobody takes the fault', async () => {
  const f = madeUpFile('a.json', '');
  const read = async function* () {
    yield 1;
    throw new Problem('format', 'broken');
  };
  const told: unknown[] = [];
  const got: number[] = [];
  for await (const x of skipDamaged({ ...readerCtx(), fault: (file, err) => told.push(file, (err as Error).message) }, f, read)) got.push(x);
  expect(got).toEqual([1]);
  expect(told).toEqual([f, 'broken']);
  await expect(skipDamaged(readerCtx(), f, async function* () { throw new Problem('format', 'broken'); }).next()).rejects.toThrow('broken');
});

it('reads only the beginning of a file', async () => {
  let asked = 0;
  const all = () => Promise.reject(new Error('all of it was asked for'));
  const big: InFile = { ...madeUpFile('big.json', ''), size: 1e9, bytes: all, stream: all, random: { size: 1e9, read: async (a, b) => ((asked += b - a), Buffer.alloc(b - a, 'a')) } };
  expect(await startOf(big)).toBe('a'.repeat(200));
  expect(asked).toBe(200);
});

it('finds a file that came alone by its name only if that is one of its kind', () => {
  const [plain, numbered] = [madeUpFile('1.jpg', 'x'), madeUpFile('10000000_1.jpg', 'y')];
  const find = finder([plain, numbered]);
  expect(find('messages/inbox/kim_1/photos/1.jpg')).toBeUndefined();
  expect(find('messages/inbox/kim_1/photos/10000000_1.jpg')).toBe(numbered);
});
