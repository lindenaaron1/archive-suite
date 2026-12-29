/** Reads files as the intake does it: a file that can't be read is told, and the others go on. */
import type { Captured } from '../../core/contract.js';
import type { InFile, Reader } from '../../core/readers/_reader.js';
import { readerCtx } from '../../core/testkit.js';

export async function readTold(reader: Reader, files: readonly InFile[], o?: Parameters<typeof readerCtx>[0]): Promise<{ items: Captured[]; told: string[] }> {
  const items: Captured[] = [];
  const told: string[] = [];
  const ctx = { ...readerCtx(o), fault: (f: InFile, err: unknown) => void told.push(`${f.name}: ${(err as Error).message}`) };
  for await (const i of reader.read(ctx, files)) items.push(i);
  return { items, told };
}
