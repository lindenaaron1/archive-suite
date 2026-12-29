/** The files of a TAR of any size: the file is read once to find where each one lies, and none of them is held. */
import { Problem } from '../../core/contract.js';
import { tooLarge } from '../../core/intake.js';
import type { InFile } from '../../core/readers/_reader.js';
import { typeOfName } from '../../core/text.js';

const BLOCK = 512;
const MOST_FILES = 100_000;
const LONGEST_NAME = 64 * 1024;
/** So much of a file in the TAR is fetched at a time. */
const PIECE = 4 * 1024 * 1024;

const text = (b: Buffer): string => (b.includes(0) ? b.subarray(0, b.indexOf(0)) : b).toString('utf8');
const number = (b: Buffer): number => (b[0] & 0x80 ? Number(b.readBigUInt64BE(b.length - 8)) : Number.parseInt(text(b).trim() || '0', 8));

export async function inTar(f: InFile): Promise<readonly InFile[]> {
  const out: InFile[] = [];
  const damaged = () => new Problem('format', 'The TAR file is damaged or not complete.');
  let longName: string | undefined;
  /** What is being collected: a head, or a name that is too long for one. */
  let kind: 'head' | 'L' | 'x' = 'head';
  let need = BLOCK;
  let held: Uint8Array[] = [];
  let have = 0;
  let skip = 0;
  let at = 0;
  let over = false;

  const head = (h: Buffer): void => {
    if (h.every((x) => x === 0)) return void (over = true);
    const sum = Number.parseInt(text(h.subarray(148, 156)).trim(), 8);
    const size = number(h.subarray(124, 136));
    if (!Number.isSafeInteger(size) || size < 0 || sum !== h.reduce((n, x, i) => n + (i >= 148 && i < 156 ? 32 : x), 0)) throw damaged();
    const type = String.fromCharCode(h[156] || 48);
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'L' || type === 'x') {
      if (size > LONGEST_NAME) throw damaged();
      kind = type;
      need = padded;
      return;
    }
    if (type === '0' || type === '7') {
      const before = h.subarray(257, 262).toString('latin1') === 'ustar' ? text(h.subarray(345, 500)) : '';
      const day = Number.parseInt(text(h.subarray(136, 148)).trim(), 8);
      if (at + size > f.size) throw damaged();
      if (out.push(part(f, longName ?? (before ? `${before}/` : '') + text(h.subarray(0, 100)), at, size, day > 0 ? new Date(day * 1000).toISOString() : undefined)) > MOST_FILES) throw new Problem('format', 'The TAR file holds too many files.');
    }
    longName = undefined;
    skip = padded;
  };

  for await (const piece of await f.stream()) {
    let p: Uint8Array = piece;
    while (p.length && !over) {
      if (skip) {
        const n = Math.min(skip, p.length);
        skip -= n;
        at += n;
        p = p.subarray(n);
        continue;
      }
      const some = p.subarray(0, need - have);
      held.push(some);
      have += some.length;
      at += some.length;
      p = p.subarray(some.length);
      if (have < need) continue;
      const whole = Buffer.concat(held);
      const was: string = kind;
      held = [];
      have = 0;
      need = BLOCK;
      kind = 'head';
      if (was === 'head') head(whole);
      else longName = was === 'L' ? text(whole) : (/(?:^|\n)\d{1,8} path=([^\n]*)\n/.exec(text(whole))?.[1] ?? longName);
      if (need === 0) (need = BLOCK), (kind = 'head');
    }
    if (over) break;
  }
  if (!over && (have || skip || !out.length)) throw damaged();
  return out;
}

function part(f: InFile, name: string, start: number, size: number, modified?: string): InFile {
  const read = (from: number, to: number): Promise<Uint8Array> => f.random.read(start + from, start + Math.min(to, size));
  return {
    name,
    size,
    ...(modified ? { modified } : {}),
    type: typeOfName(name),
    bytes: async (max = 200 * 1024 * 1024) => {
      if (size > max) throw tooLarge(name, max);
      return size ? read(0, size) : new Uint8Array();
    },
    stream: async () =>
      (async function* () {
        for (let i = 0; i < size; i += PIECE) yield await read(i, i + PIECE);
      })(),
    random: { size, read },
  };
}
