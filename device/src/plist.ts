/**
 * Reads Apple's property lists: the binary kind ("bplist00") that an iPhone backup and the Messages database use, and
 * the XML kind. Only reading. A broken or hostile file gives an error, never a hang.
 */

/** A pointer to another object, as archived objects use them. */
export class Uid {
  constructor(readonly value: number) {}
}
export type Plist = null | boolean | number | bigint | string | Date | Uint8Array | Uid | Plist[] | { [key: string]: Plist };
export type Dict = { [key: string]: Plist };

export class PlistError extends Error {}

/** Seconds between 1970 and 2001, where Apple's clocks start. */
export const APPLE_EPOCH = 978_307_200;

export function parsePlist(data: Uint8Array): Plist {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const start = b.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  try {
    if (b.subarray(0, 6).toString('latin1') === 'bplist') return binary(b);
    if (start.startsWith('<?xml') || start.startsWith('<!DOCTYPE plist') || start.startsWith('<plist')) return xml(b.toString('utf8'));
  } catch (err) {
    // Whatever a broken file trips over, the caller gets the one kind of error.
    throw err instanceof PlistError ? err : new PlistError('The property list is damaged.');
  }
  throw new PlistError('This is not a property list.');
}

export const isDict = (p: Plist | undefined): p is Dict => typeof p === 'object' && p !== null && !Array.isArray(p) && !(p instanceof Date) && !(p instanceof Uint8Array) && !(p instanceof Uid);
export const asDict = (p: Plist | undefined): Dict => (isDict(p) ? p : {});
export const asBytes = (p: Plist | undefined): Uint8Array | undefined => (p instanceof Uint8Array ? p : undefined);
export const asText = (p: Plist | undefined): string | undefined => (typeof p === 'string' ? p : undefined);
export const asNumber = (p: Plist | undefined): number | undefined => (typeof p === 'number' ? p : typeof p === 'bigint' ? Number(p) : undefined);

/**
 * The object an archived value ("NSKeyedArchiver") starts with, with its pointers followed one step: the fields of
 * `root` are plain values or the objects they point to.
 */
export function archivedRoot(p: Plist): Dict {
  const top = asDict(p);
  const objects = Array.isArray(top.$objects) ? top.$objects : [];
  const follow = (v: Plist | undefined): Plist => (v instanceof Uid ? (objects[v.value] ?? null) : (v ?? null));
  const root = asDict(follow(asDict(top.$top).root));
  const out: Dict = {};
  for (const [k, v] of Object.entries(root)) out[k] = follow(v);
  return out;
}

function binary(b: Buffer): Plist {
  if (b.length < 40) throw new PlistError('The property list is cut off.');
  const end = b.length - 32;
  const offsetSize = b[end + 6];
  const refSize = b[end + 7];
  const count = Number(b.readBigUInt64BE(end + 8));
  const top = Number(b.readBigUInt64BE(end + 16));
  const table = Number(b.readBigUInt64BE(end + 24));
  if (offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8 || count < 1 || table < 8 || table + count * offsetSize > end) throw new PlistError('The property list is damaged.');
  const uint = (at: number, size: number): number => {
    if (at < 0 || at + size > end) throw new PlistError('The property list is damaged.');
    let n = 0;
    for (let i = 0; i < size; i++) n = n * 256 + b[at + i];
    return n;
  };
  // A list that names the same part again and again could ask for more work than its size shows.
  let budget = 4_000_000;
  const read = (index: number, depth: number): Plist => {
    if (index >= count || depth > 100 || --budget < 0) throw new PlistError('The property list is damaged.');
    let at = uint(table + index * offsetSize, offsetSize);
    if (at >= table) throw new PlistError('The property list is damaged.');
    const marker = b[at++];
    const low = marker & 15;
    const length = (): number => {
      if (low !== 15) return low;
      const m = b[at++];
      if (m >> 4 !== 1) throw new PlistError('The property list is damaged.');
      const size = 1 << (m & 15);
      const n = uint(at, size);
      at += size;
      return n;
    };
    const bytes = (n: number): Buffer => {
      if (n < 0 || at + n > end) throw new PlistError('The property list is damaged.');
      return b.subarray(at, at + n);
    };
    switch (marker >> 4) {
      case 0:
        return marker === 9 ? true : marker === 8 ? false : null;
      case 1: {
        const size = 1 << low;
        if (size <= 4) return uint(at, size);
        const n = bytes(size).readBigInt64BE(size - 8);
        return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
      }
      case 2:
        return low === 2 ? bytes(4).readFloatBE(0) : bytes(8).readDoubleBE(0);
      case 3:
        return new Date((bytes(8).readDoubleBE(0) + APPLE_EPOCH) * 1000);
      case 4:
        return new Uint8Array(bytes(length()));
      case 5:
        return bytes(length()).toString('latin1');
      case 6: {
        const raw = Buffer.from(bytes(length() * 2));
        return raw.swap16().toString('utf16le');
      }
      case 7:
        return bytes(length()).toString('utf8');
      case 8:
        return new Uid(uint(at, low + 1));
      case 10:
      case 12: {
        const n = length();
        const out: Plist[] = [];
        for (let i = 0; i < n; i++) out.push(read(uint(at + i * refSize, refSize), depth + 1));
        return out;
      }
      case 13: {
        const n = length();
        const out: Dict = Object.create(null) as Dict;
        for (let i = 0; i < n; i++) {
          const key = read(uint(at + i * refSize, refSize), depth + 1);
          out[typeof key === 'string' ? key : String(key)] = read(uint(at + (n + i) * refSize, refSize), depth + 1);
        }
        return out;
      }
      default:
        throw new PlistError('The property list holds a kind of value this program does not know.');
    }
  };
  return read(top, 0);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const plain = (s: string): string => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e: string) => (e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e] ?? all)));

function xml(text: string): Plist {
  const tags = /<(\/?)(plist|dict|array|key|string|integer|real|date|data|true|false)\b[^>]*?(\/?)>/g;
  let m = tags.exec(text);
  const next = (): RegExpExecArray => {
    const now = m;
    if (!now) throw new PlistError('The property list is cut off.');
    m = tags.exec(text);
    return now;
  };
  const value = (open: RegExpExecArray, depth: number): Plist => {
    if (depth > 100 || open[1]) throw new PlistError('The property list is damaged.');
    const name = open[2];
    if (name === 'true') return true;
    if (name === 'false') return false;
    if (open[3]) return name === 'dict' ? {} : name === 'array' ? [] : name === 'data' ? new Uint8Array() : '';
    if (name === 'dict') {
      const out: Dict = Object.create(null) as Dict;
      for (let t = next(); !(t[1] && t[2] === 'dict'); t = next()) {
        if (t[2] !== 'key' || t[1]) throw new PlistError('The property list is damaged.');
        const key = t[3] ? '' : plain(text.slice(t.index + t[0].length, next().index));
        out[key] = value(next(), depth + 1);
      }
      return out;
    }
    if (name === 'array') {
      const out: Plist[] = [];
      for (let t = next(); !(t[1] && t[2] === 'array'); t = next()) out.push(value(t, depth + 1));
      return out;
    }
    const close = next();
    if (!close[1] || close[2] !== name) throw new PlistError('The property list is damaged.');
    const inner = text.slice(open.index + open[0].length, close.index);
    if (name === 'string') return plain(inner);
    if (name === 'integer') return Number(inner.trim());
    if (name === 'real') return Number(inner.trim());
    if (name === 'date') return new Date(inner.trim());
    if (name === 'data') return new Uint8Array(Buffer.from(inner, 'base64'));
    throw new PlistError('The property list is damaged.');
  };
  let first = next();
  if (first[2] === 'plist') first = next();
  return value(first, 0);
}
