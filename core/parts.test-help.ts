import { crc32, deflateRawSync } from 'node:zlib';
import archiver from 'archiver';
import { collect } from './store/memory.js';

/** The same files give the same bytes, whenever they are packed. */
const MADE = new Date('2026-01-05T12:00:00Z');

/** A real ZIP, for tests. */
export async function makeZip(files: Record<string, string | Buffer>): Promise<Buffer> {
  const z = archiver('zip');
  for (const [name, data] of Object.entries(files)) z.append(data, { name, date: MADE });
  void z.finalize();
  return Buffer.from(await collect(z as unknown as AsyncIterable<Uint8Array>));
}

/** A real TAR, for tests. */
export async function makeTar(files: Record<string, string | Buffer>): Promise<Buffer> {
  const t = archiver('tar');
  for (const [name, data] of Object.entries(files)) t.append(data, { name, date: MADE });
  void t.finalize();
  return Buffer.from(await collect(t as unknown as AsyncIterable<Uint8Array>));
}

/** The same ZIP, packed at once and without waiting. For made-up services that send very many small ones. */
export function quickZip(files: Record<string, string | Buffer>): Buffer {
  const [parts, list]: [Buffer[], Buffer[]] = [[], []];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const [title, data] = [Buffer.from(name), Buffer.from(content)];
    const packed = deflateRawSync(data);
    const head = Buffer.alloc(26);
    head.writeUInt16LE(20, 0);
    head.writeUInt16LE(0x800, 2);
    head.writeUInt16LE(8, 4);
    // January 5, 2026, noon.
    head.writeUInt16LE(12 << 11, 6);
    head.writeUInt16LE((46 << 9) | (1 << 5) | 5, 8);
    head.writeUInt32LE(crc32(data), 10);
    head.writeUInt32LE(packed.length, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt16LE(title.length, 22);
    parts.push(Buffer.from('PK\x03\x04'), head, title, packed);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(at, 10);
    list.push(Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), head, rest, title);
    at += 30 + title.length + packed.length;
  }
  const names = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  for (const n of [8, 10]) end.writeUInt16LE(Object.keys(files).length, n);
  end.writeUInt32LE(names.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, names, end]);
}
