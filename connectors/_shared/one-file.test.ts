import { expect, it } from 'vitest';
import { Problem } from '../../core/contract.js';
import { givenUp, refusedFile, type Right } from './one-file.js';

const said = { file: 'It lies elsewhere.', right: 'Add the right.' };
const refused = new Problem('permission', 'No.', { status: 403 });

it.each([
  ['there', false, 'gone', said.file],
  ['there', true, 'service', said.file],
  ['missing', false, 'permission', said.right],
  ['missing', true, 'permission', said.right],
  ['unknown', false, 'service', said.file],
] as const)('a refused file, the right is %s, waits %s: %s', async (right, waits, kind, message) => {
  expect(await refusedFile(refused, async () => right as Right, { ...said, waits: () => waits })).toMatchObject({ kind, message, more: { status: 403 } });
});

it('leaves other trouble as it is, and asks for no right then', async () => {
  const err = new Problem('service', 'Broken.', { status: 500 });
  expect(await refusedFile(err, () => Promise.reject(new Error('asked')), said)).toBe(err);
});

it('gives a file up only for trouble with this file, not for a wrong key, a pause or a break of the line', async () => {
  const open = (err: Problem) => (givenUp({ name: 'a.mp3', data: () => Promise.reject(err) }).data as () => Promise<Uint8Array>)();
  for (const kind of ['key', 'limit', 'network', 'service', 'permission'] as const) {
    const err = new Problem(kind, 'No.');
    await expect(open(err), kind).rejects.toBe(err);
  }
  await expect(open(new Problem('gone', 'No.'))).rejects.toMatchObject({ kind: 'gone', message: expect.stringContaining('not asked for any more') });
});
