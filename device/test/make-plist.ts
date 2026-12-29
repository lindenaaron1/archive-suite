/** Writes binary property lists for the made-up backups and databases of the tests, by the published layout of the form. */
import { Uid, type Plist } from '../src/plist.js';

const APPLE_EPOCH = 978_307_200;

export function writePlist(root: Plist): Buffer {
  const objects: Buffer[] = [];
  const lengthOf = (kind: number, n: number): Buffer => (n < 15 ? Buffer.from([kind | n]) : Buffer.concat([Buffer.from([kind | 15]), int(n)]));
  function int(n: number | bigint): Buffer {
    const v = BigInt(n);
    if (v >= 0n && v < 256n) return Buffer.from([0x10, Number(v)]);
    if (v >= 0n && v < 65536n) {
      const b = Buffer.alloc(3);
      b[0] = 0x11;
      b.writeUInt16BE(Number(v), 1);
      return b;
    }
    if (v >= 0n && v < 4294967296n) {
      const b = Buffer.alloc(5);
      b[0] = 0x12;
      b.writeUInt32BE(Number(v), 1);
      return b;
    }
    const b = Buffer.alloc(9);
    b[0] = 0x13;
    b.writeBigInt64BE(v, 1);
    return b;
  }
  /** Lists and dictionaries name their parts by number, so every part is written first. */
  const refs: Array<{ at: number; parts: number[] }> = [];
  const add = (p: Plist): number => {
    const at = objects.length;
    objects.push(Buffer.alloc(0));
    if (p === null) objects[at] = Buffer.from([0x00]);
    else if (p === true) objects[at] = Buffer.from([0x09]);
    else if (p === false) objects[at] = Buffer.from([0x08]);
    else if (typeof p === 'bigint') objects[at] = int(p);
    else if (typeof p === 'number') {
      if (Number.isInteger(p)) objects[at] = int(p);
      else {
        const b = Buffer.alloc(9);
        b[0] = 0x23;
        b.writeDoubleBE(p, 1);
        objects[at] = b;
      }
    } else if (typeof p === 'string') {
      // eslint-disable-next-line no-control-regex
      if (/^[\x00-\x7f]*$/.test(p)) objects[at] = Buffer.concat([lengthOf(0x50, p.length), Buffer.from(p, 'latin1')]);
      else objects[at] = Buffer.concat([lengthOf(0x60, p.length), Buffer.from(p, 'utf16le').swap16()]);
    } else if (p instanceof Date) {
      const b = Buffer.alloc(9);
      b[0] = 0x33;
      b.writeDoubleBE(p.getTime() / 1000 - APPLE_EPOCH, 1);
      objects[at] = b;
    } else if (p instanceof Uint8Array) objects[at] = Buffer.concat([lengthOf(0x40, p.length), Buffer.from(p)]);
    else if (p instanceof Uid) objects[at] = Buffer.from([0x80, p.value]);
    else if (Array.isArray(p)) {
      objects[at] = lengthOf(0xa0, p.length);
      refs.push({ at, parts: p.map(add) });
    } else {
      const keys = Object.keys(p);
      objects[at] = lengthOf(0xd0, keys.length);
      refs.push({ at, parts: [...keys.map(add), ...keys.map((k) => add(p[k]))] });
    }
    return at;
  };
  add(root);
  const refSize = objects.length < 256 ? 1 : 2;
  for (const r of refs) {
    const b = Buffer.alloc(r.parts.length * refSize);
    r.parts.forEach((n, i) => (refSize === 1 ? b.writeUInt8(n, i) : b.writeUInt16BE(n, i * 2)));
    objects[r.at] = Buffer.concat([objects[r.at], b]);
  }
  const offsets: number[] = [];
  let at = 8;
  for (const o of objects) {
    offsets.push(at);
    at += o.length;
  }
  const offsetSize = at < 256 ? 1 : at < 65536 ? 2 : 4;
  const table = Buffer.alloc(offsets.length * offsetSize);
  offsets.forEach((o, i) => (offsetSize === 1 ? table.writeUInt8(o, i) : offsetSize === 2 ? table.writeUInt16BE(o, i * 2) : table.writeUInt32BE(o, i * 4)));
  const trailer = Buffer.alloc(32);
  trailer[6] = offsetSize;
  trailer[7] = refSize;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  return Buffer.concat([Buffer.from('bplist00', 'latin1'), ...objects, table, trailer]);
}

/** An object the way Apple's archiver writes it: a list of parts that point at each other, and the part to start with. */
export function archived(root: Record<string, Plist>, className: string, data: Record<string, Uint8Array> = {}): Buffer {
  const objects: Plist[] = ['$null'];
  const main: Record<string, Plist> = {};
  objects.push(main);
  for (const [k, v] of Object.entries(root)) {
    if (typeof v === 'string') {
      main[k] = new Uid(objects.length);
      objects.push(v);
    } else main[k] = v;
  }
  for (const [k, v] of Object.entries(data)) {
    main[k] = new Uid(objects.length);
    const part: Record<string, Plist> = { 'NS.data': v };
    objects.push(part);
    part.$class = new Uid(objects.length);
    objects.push({ $classname: 'NSMutableData', $classes: ['NSMutableData', 'NSData', 'NSObject'] });
  }
  main.$class = new Uid(objects.length);
  objects.push({ $classname: className, $classes: [className, 'NSObject'] });
  return writePlist({ $version: 100000, $archiver: 'NSKeyedArchiver', $top: { root: new Uid(1) }, $objects: objects });
}
