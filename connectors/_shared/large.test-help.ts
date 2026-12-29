/** Reads a made-up file of any size that is never there as a whole, and says how long it took and what it held. */
import type { InFile, Reader } from '../../core/readers/_reader.js';
import { readerCtx } from '../../core/testkit.js';

export async function measured(reader: Reader, name: string, source: () => Iterable<Uint8Array>, ctx?: Parameters<typeof readerCtx>[0]): Promise<{ readonly count: number; readonly seconds: number; readonly megabytes: number }> {
  const stream = async () => (async function* () { yield* source(); })();
  const all = () => Promise.reject(new Error('all of it was asked for'));
  const first = source()[Symbol.iterator]().next().value as Uint8Array;
  const file: InFile = { name, size: 2 ** 31, bytes: all, stream, random: { size: 2 ** 31, read: (from, to) => (from === 0 && to <= 65_536 ? Promise.resolve(first.subarray(0, to)) : all()) } };
  const held = () => process.memoryUsage().heapUsed + process.memoryUsage().external;
  const before = held();
  const from = performance.now();
  let most = 0;
  let count = 0;
  for await (const _c of reader.read(readerCtx(ctx), [file])) if ((count += 1) % 50 === 0 || count > 100_000) most = Math.max(most, held() - before);
  const out = { count, seconds: (performance.now() - from) / 1000, megabytes: Math.round(most / 1024 / 1024) };
  // For the report of the run: how large the room below the limits is.
  if (process.env.SHOW_SIZES) console.log(`${reader.id}: ${count} entries, ${out.seconds.toFixed(1)} s, ${out.megabytes} MB`);
  return out;
}

/** Turns the folders "xx/xx/" in the names of a package into "../../", which a program that packs files would not write. */
export function leadingOut(data: Buffer): Buffer {
  const out = Buffer.from(data.toString('latin1').replaceAll('xx/xx/', '../../'), 'latin1');
  if (out.equals(data)) throw new Error('No name was changed.');
  return out;
}
