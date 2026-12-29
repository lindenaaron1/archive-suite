/** The files of a TAR, one after the other, as they come out of a stream (for .tar.gz too: unpack it first). */
import { Problem } from './contract.js';
import { Gathered } from './zip.js';

export interface TarFile {
  readonly name: string;
  readonly data: Uint8Array;
  readonly modified?: string;
}

/** So many files a TAR may hold. Empty ones take almost no room when they are packed. */
const MOST_ENTRIES = 100_000;
/** More than this no name takes, however it is written down. */
const LONGEST_NAME = 1024 * 1024;

/** The path in the notes of a file, each written as "<length> <key>=<value>" and a line break. */
function pathIn(notes: string): string | undefined {
  for (let i = 0; i < notes.length; ) {
    const gap = notes.indexOf(' ', i);
    const length = gap > i && gap - i < 10 ? Number(notes.slice(i, gap)) : Number.NaN;
    if (!(length > gap - i)) return undefined;
    // The length counts bytes; the end of the line is where it says or a little before, so the break is looked for.
    const end = notes.indexOf('\n', gap);
    const line = notes.slice(gap + 1, end < 0 ? notes.length : end);
    if (line.startsWith('path=')) return line.slice(5);
    if (end < 0) return undefined;
    i = end + 1;
  }
  return undefined;
}

/**
 * `maxFile`: a larger file stops the reading, or is left out and told to `tooLarge`, if that is given. Its bytes are
 * never held.
 */
export async function* readTar(source: AsyncIterable<Uint8Array>, maxFile = 200 * 1024 * 1024, tooLarge?: (name: string, size: number) => void): AsyncGenerator<TarFile> {
  let rest: Uint8Array = new Uint8Array();
  const it = source[Symbol.asyncIterator]();
  /** Goes through the next `n` bytes. False: the file was over before the first of them. */
  const pass = async (n: number, use: (piece: Uint8Array) => void): Promise<boolean> => {
    for (let left = n; left > 0; ) {
      if (!rest.length) {
        const r = await it.next();
        if (r.done) {
          if (left < n) throw new Problem('format', 'The TAR file is damaged or not complete.');
          return false;
        }
        rest = r.value;
        continue;
      }
      const piece = rest.subarray(0, left);
      use(piece);
      rest = rest.subarray(piece.length);
      left -= piece.length;
    }
    return true;
  };
  const take = async (n: number): Promise<Buffer | undefined> => {
    const out = new Gathered(n);
    return (await pass(n, (piece) => out.add(piece))) ? out.all() : undefined;
  };
  const text = (b: Buffer) => (b.includes(0) ? b.subarray(0, b.indexOf(0)) : b).toString('utf8');
  let longName: string | undefined;
  for (let n = 0; ; n++) {
    if (n > MOST_ENTRIES * 2) throw new Problem('format', 'The TAR file holds too many files.');
    const h = await take(512);
    if (!h || h.every((x) => x === 0)) return;
    const size = h[124] & 0x80 ? Number(h.readBigUInt64BE(128)) : Number.parseInt(text(h.subarray(124, 136)).trim() || '0', 8);
    const sum = Number.parseInt(text(h.subarray(148, 156)).trim(), 8);
    const own = h.reduce((n, x, i) => n + (i >= 148 && i < 156 ? 32 : x), 0);
    if (!Number.isFinite(size) || sum !== own) throw new Problem('format', 'The TAR file is damaged.');
    const type = String.fromCharCode(h[156] || 48);
    const large = size > maxFile;
    if ((large && (!tooLarge || !/[07]/.test(type))) || (/[Lx]/.test(type) && size > LONGEST_NAME)) throw new Problem('format', 'A file in the TAR is too large.');
    const data = !size || large ? Buffer.alloc(0) : await take(size);
    const pad = (512 - (size % 512)) % 512;
    const skip = (n: number) => pass(n, () => undefined);
    if (!data || (large && !(await skip(size))) || !(await skip(pad))) throw new Problem('format', 'The TAR file is not complete.');
    if (type === 'L') longName = text(data);
    else if (type === 'x') longName = pathIn(data.toString('utf8')) ?? longName;
    else {
      const prefix = h.subarray(257, 262).toString('latin1') === 'ustar' ? text(h.subarray(345, 500)) : '';
      const name = longName ?? (prefix ? `${prefix}/` : '') + text(h.subarray(0, 100));
      longName = undefined;
      if (large) tooLarge!(name, size);
      else if (type === '0' || type === '7') {
        const at = Number.parseInt(text(h.subarray(136, 148)).trim(), 8);
        yield { name, data, modified: Number.isFinite(at) && at > 0 ? new Date(at * 1000).toISOString() : undefined };
      }
    }
  }
}
