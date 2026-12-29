import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { makeZip } from '../../core/parts.test-help.js';
import { tempZip } from './temp-zip.js';

// A temporary folder of its own, so that other tests don't count.
const own = mkdtempSync(path.join(tmpdir(), 'temp-zip-test-'));
process.env.TEMP = process.env.TMPDIR = own;
afterAll(() => rmSync(own, { recursive: true, force: true }));
const mine = () => readdirSync(own).length;
async function* pieces(data: Uint8Array, size = 100) {
  for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size);
}

it('reads a ZIP from the temporary folder, where all of it lies, and leaves nothing behind', async () => {
  const before = mine();
  const zip = Buffer.from(await makeZip({ 'a.txt': 'one', 'b/c.txt': 'two '.repeat(900) }));
  // No piece is still held when the next one is asked for: each is overwritten as soon as it was taken.
  const once = (async function* () {
    for await (const p of pieces(zip)) {
      const own = Buffer.from(p);
      yield own;
      own.fill(0);
    }
  })();
  const z = await tempZip(once, undefined, 250);
  const folder = readdirSync(own).find((n) => n.startsWith('archive-zip-'))!;
  expect(readFileSync(path.join(own, folder, 'export.zip')).equals(zip)).toBe(true);
  expect(z.entries.map((e) => e.name)).toEqual(['a.txt', 'b/c.txt']);
  expect(Buffer.from(await z.entries[1].bytes()).toString()).toBe('two '.repeat(900));
  expect(mine()).toBe(before + 1);
  await z.close();
  expect(mine()).toBe(before);
});

it('holds a small ZIP in memory, up to the last byte that is allowed', async () => {
  const before = mine();
  const zip = Buffer.from(await makeZip({ 'a.txt': 'one', 'b/c.txt': 'two '.repeat(900) }));
  const read = async (held: number) => {
    const z = await tempZip(pieces(zip), undefined, held);
    const files = mine() - before;
    expect(Buffer.from(await z.entries[1].bytes()).toString()).toBe('two '.repeat(900));
    await z.close();
    return files;
  };
  expect(await read(zip.length)).toBe(0);
  expect(await read(zip.length - 1)).toBe(1);
  await expect(tempZip(pieces(zip), zip.length - 1)).rejects.toMatchObject({ more: { code: 'too-large' } });
  expect(mine()).toBe(before);
});

it('stops at the limit and with a damaged file, and leaves nothing behind', async () => {
  const before = mine();
  let read = 0;
  const endless = (async function* () {
    for (;;) {
      read += 1000;
      yield Buffer.alloc(1000);
    }
  })();
  await expect(tempZip(endless, 50_000, 20_000)).rejects.toMatchObject({ kind: 'format', more: { code: 'too-large' } });
  expect(read).toBeLessThan(53_000);
  await expect(tempZip(pieces(Buffer.from('no ZIP at all, but long enough to be looked at')))).rejects.toMatchObject({ kind: 'format' });
  expect(mine()).toBe(before);
});
