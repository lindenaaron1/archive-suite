/**
 * Opens a ZIP file without loading all of it: the list of its files is read first, then only the ones that are wanted.
 * Handles large files (ZIP64) and stops a file that unpacks to far more than it says. The checksum and the length of each
 * file are compared before any of it is given out, so nobody takes damaged content for true.
 */
import { crc32, createGunzip, createInflateRaw } from 'node:zlib';
import { Readable } from 'node:stream';
import { Problem } from './contract.js';

/** Something that can be read from any place: bytes in memory, a file, an object in the store. */
export interface RandomAccess {
  readonly size: number;
  /** The bytes from `from` up to, not including, `to`. */
  read(from: number, to: number): Promise<Uint8Array>;
}

/**
 * Pieces that become one. The room is there once, not twice, and it grows with what really comes: a size that a file
 * only claims takes no memory.
 */
export class Gathered {
  private room: Buffer;
  private have = 0;
  constructor(private readonly expected: number) {
    this.room = Buffer.allocUnsafeSlow(Math.min(expected, 1 << 20));
  }

  add(piece: Uint8Array): void {
    const need = this.have + piece.length;
    if (need > this.room.length) {
      const more = Buffer.allocUnsafeSlow(Math.max(need, this.have >= this.expected / 4 ? this.expected : this.room.length * 4));
      this.room.copy(more, 0, 0, this.have);
      this.room = more;
    }
    this.room.set(piece, this.have);
    this.have = need;
  }

  all(): Buffer {
    return this.room.subarray(0, this.have);
  }
}

export const inMemory = (data: Uint8Array): RandomAccess => ({ size: data.length, read: async (a, b) => data.subarray(a, b) });

export interface ZipEntry {
  readonly name: string;
  readonly size: number;
  readonly modified?: string;
  bytes(max?: number): Promise<Uint8Array>;
  stream(): AsyncIterable<Uint8Array>;
  /** Its first bytes, only to look at them. Of a longer file nobody knows then whether it is whole. */
  start(bytes: number): Promise<Uint8Array>;
  /** Reads it through once, without holding it. Throws a Problem if its length or its checksum is wrong. */
  check(): Promise<void>;
}

/** A file up to this size is held until it is checked. A larger one is read twice. */
const HELD_UNTIL_CHECKED = 4 * 1024 * 1024;

const damaged = () => new Problem('format', 'The ZIP file is damaged or not complete.');
const damagedInside = (name: string) => new Problem('format', `"${name.length > 100 ? `...${name.slice(-100)}` : name}" in the ZIP file is damaged.`);
/** True for what the unpacking itself says about its input. A fault of the place the bytes come from is something else. */
export const isPackingFault = (err: unknown): boolean => /^Z_/.test(String((err as { code?: unknown } | undefined)?.code ?? ''));
/** Unpacks a .gz piece by piece. `name` stands in the sentence if it is damaged. */
export async function* gunzip(source: AsyncIterable<Uint8Array>, name: string): AsyncGenerator<Uint8Array> {
  const from = Readable.from(source);
  const z = createGunzip({ chunkSize: 256 * 1024 });
  from.on('error', (e) => z.destroy(e));
  try {
    yield* from.pipe(z) as AsyncIterable<Uint8Array>;
  } catch (err) {
    // Only what the unpacking says is the file's fault. The store not answering is thrown as it is, and the file is tried again.
    throw isPackingFault(err) ? new Problem('format', `"${name}" is damaged or not complete.`) : err;
  }
}
const PIECE = 4 * 1024 * 1024;

/** `most`: with more files than this it isn't opened. `tooMany` says so in the words of the caller. */
export async function openZip(source: RandomAccess | Uint8Array, most = 500_000, tooMany = (): Problem => new Problem('format', 'The ZIP file holds too many files.')): Promise<ZipEntry[]> {
  const src = source instanceof Uint8Array ? inMemory(source) : source;
  const buf = async (from: number, to: number): Promise<Buffer> => {
    if (from < 0 || to > src.size || to < from) throw damaged();
    const b = await src.read(from, to);
    if (b.length !== to - from) throw damaged();
    return Buffer.from(b.buffer, b.byteOffset, b.length);
  };
  const tailStart = Math.max(0, src.size - 65_557);
  const tail = await buf(tailStart, src.size);
  let e = -1;
  for (let i = tail.length - 22; i >= 0 && e < 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) e = i;
  if (e < 0) throw damaged();
  let count = tail.readUInt16LE(e + 10);
  let size = tail.readUInt32LE(e + 12);
  let offset = tail.readUInt32LE(e + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const at = tailStart + e - 20;
    const loc = await buf(at, at + 20);
    if (loc.readUInt32LE(0) !== 0x07064b50) throw damaged();
    const p = Number(loc.readBigUInt64LE(8));
    const z = await buf(p, p + 56);
    if (z.readUInt32LE(0) !== 0x06064b50) throw damaged();
    count = Number(z.readBigUInt64LE(32));
    size = Number(z.readBigUInt64LE(40));
    offset = Number(z.readBigUInt64LE(48));
  }
  if (count > most || size > Math.min(256 * 1024 * 1024, 4 * 1024 * 1024 + most * 1024)) throw tooMany();
  const list = await buf(offset, offset + size);
  const out: ZipEntry[] = [];
  /** Room that the files take in the ZIP. More than there is: they lie on top of each other, so that a small file becomes a huge one. */
  let taken = 0;
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > list.length || list.readUInt32LE(p) !== 0x02014b50) throw damaged();
    const flags = list.readUInt16LE(p + 8);
    const method = list.readUInt16LE(p + 10);
    const time = list.readUInt16LE(p + 12);
    const date = list.readUInt16LE(p + 14);
    const checksum = list.readUInt32LE(p + 16);
    let packed = list.readUInt32LE(p + 20);
    let unpacked = list.readUInt32LE(p + 24);
    const nameLength = list.readUInt16LE(p + 28);
    const extraLength = list.readUInt16LE(p + 30);
    const commentLength = list.readUInt16LE(p + 32);
    let local = list.readUInt32LE(p + 42);
    const nameBytes = list.subarray(p + 46, p + 46 + nameLength);
    const extra = list.subarray(p + 46 + nameLength, p + 46 + nameLength + extraLength);
    for (let q = 0; q + 4 <= extra.length; q += 4 + extra.readUInt16LE(q + 2)) {
      if (extra.readUInt16LE(q) !== 1) continue;
      let x = q + 4;
      if (unpacked === 0xffffffff) (unpacked = Number(extra.readBigUInt64LE(x))), (x += 8);
      if (packed === 0xffffffff) (packed = Number(extra.readBigUInt64LE(x))), (x += 8);
      if (local === 0xffffffff) local = Number(extra.readBigUInt64LE(x));
    }
    p += 46 + nameLength + extraLength + commentLength;
    if ((taken += 30 + packed) > src.size) throw damaged();
    const name = nameBytes.toString(flags & 0x800 || isUtf8(nameBytes) ? 'utf8' : 'latin1').replace(/\\/g, '/');
    if (name.endsWith('/')) continue;
    const where = async () => {
      if (flags & 1) throw new Problem('format', 'The ZIP file is locked with a password. Unpack it first and upload the files.');
      if (method !== 0 && method !== 8) throw new Problem('format', 'The ZIP file is packed in a way this program does not know.');
      const h = await buf(local, local + 30);
      if (h.readUInt32LE(0) !== 0x04034b50) throw damaged();
      const start = local + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
      // A file that isn't packed is as long as it says. Otherwise one that claims to be small could be of any size.
      if (start + packed > src.size || (method === 0 && packed !== unpacked)) throw damaged();
      return start;
    };
    const day = new Date(((date >> 9) & 127) + 1980, ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2);
    const size = unpacked;
    const packedPieces = async function* (): AsyncGenerator<Uint8Array> {
      const start = await where();
      const pieces = async function* () {
        for (let a = start; a < start + packed; a += PIECE) yield await buf(a, Math.min(a + PIECE, start + packed));
      };
      if (method === 0) return yield* pieces();
      let total = 0;
      const inflate = createInflateRaw();
      const from = Readable.from(pieces());
      from.on('error', (err) => inflate.destroy(err));
      try {
        for await (const piece of from.pipe(inflate) as AsyncIterable<Buffer>) {
          total += piece.length;
          if (total > size) throw damagedInside(name);
          yield piece;
        }
      } catch (err) {
        // Whatever else went wrong, such as the store not answering, is thrown as it is: the file is tried again.
        throw isPackingFault(err) ? damagedInside(name) : err;
      }
    };
    /** True once all of it came out as the ZIP says. */
    let sound = false;
    let checking: Promise<void> | undefined;
    const through = async function* (): AsyncGenerator<Uint8Array> {
      let total = 0;
      let sum = 0;
      for await (const piece of packedPieces()) {
        total += piece.length;
        sum = crc32(piece, sum);
        yield piece;
      }
      if (total !== size || sum !== checksum) throw damagedInside(name);
      sound = true;
    };
    const check = (): Promise<void> => {
      if (sound) return Promise.resolve();
      return (checking ??= (async () => {
        for await (const _piece of through());
      })().finally(() => (checking = undefined)));
    };
    const bytes = async (): Promise<Uint8Array> => {
      // Unpacked piece by piece: the packed bytes are never held besides.
      const all = new Gathered(size);
      for await (const piece of through()) all.add(piece);
      return all.all();
    };
    const checked = async function* (): AsyncGenerator<Uint8Array> {
      if (!sound && size <= HELD_UNTIL_CHECKED) {
        const all = await bytes();
        if (all.length) yield all;
        return;
      }
      await check();
      yield* through();
    };
    out.push({
      name,
      size,
      modified: date && !Number.isNaN(day.getTime()) ? day.toISOString() : undefined,
      bytes: async (max = 200 * 1024 * 1024) => {
        if (size > max) throw new Problem('format', `A file in the ZIP is larger than ${Math.round(max / 1024 / 1024)} MB.`);
        return bytes();
      },
      stream: checked,
      start: async (n) => {
        if (n >= size) return bytes();
        const parts: Uint8Array[] = [];
        let have = 0;
        for await (const piece of packedPieces()) {
          parts.push(piece);
          if ((have += piece.length) >= n) break;
        }
        return Buffer.concat(parts).subarray(0, n);
      },
      check,
    });
  }
  return out;
}

function isUtf8(b: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b);
    return true;
  } catch {
    return false;
  }
}
