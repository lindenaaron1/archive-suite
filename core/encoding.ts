/**
 * Text out of bytes, in the character set of the file: the mark at its start, or what the first line of an XML file
 * names. A file that says nothing is UTF-8; if it can't be that, it is the set that Windows programs in the West write.
 */
import { Problem } from './contract.js';
import { NOTE } from './readers/_reader.js';

/** So much is looked at from the first sign on that isn't plain ASCII, before the character set is settled. */
const ENOUGH = 4096;
const LOST = /\ufffd/g;
const count = (s: string): number => s.match(LOST)?.length ?? 0;

/** Takes the bytes piece by piece. */
export class TextReader {
  /** How many places couldn't be read as signs. They stand in the text as U+FFFD. */
  lost = 0;
  private decoder: InstanceType<typeof TextDecoder> | undefined;
  private utf8 = false;
  private held: Uint8Array = new Uint8Array();
  private started = false;

  push(piece: Uint8Array): string {
    return this.take(piece, false);
  }

  end(): string {
    return this.take(new Uint8Array(), true);
  }

  private take(piece: Uint8Array, last: boolean): string {
    if (this.decoder) return this.decode(piece, last);
    let b: Uint8Array = this.held.length ? Buffer.concat([this.held, piece]) : piece;
    this.held = new Uint8Array();
    if (!this.started) {
      const named = nameOf(b, last);
      if (named === undefined) return (this.held = Uint8Array.from(b)), '';
      this.started = true;
      if (named) {
        this.settle(named);
        return this.decode(b, last);
      }
    }
    const first = b.findIndex((x) => x > 127);
    const plain = first < 0 ? b.length : first;
    const head = Buffer.from(b.buffer, b.byteOffset, plain).toString('latin1');
    b = b.subarray(plain);
    if (!last && b.length < ENOUGH) {
      this.held = Uint8Array.from(b);
      return head;
    }
    if (!b.length) return head;
    const t = new TextDecoder('utf-8').decode(b, { stream: true });
    const bad = count(t) - real(b);
    this.settle(bad > 0 && bad >= t.replace(/[\u0000-\u007f\ufffd]+/g, '').length ? 'windows-1252' : 'utf-8');
    return head + this.decode(b, last);
  }

  private settle(name: string): void {
    this.decoder = new TextDecoder(name);
    this.utf8 = this.decoder.encoding === 'utf-8';
  }

  private decode(b: Uint8Array, last: boolean): string {
    const t = this.decoder!.decode(b, { stream: !last });
    if (t.includes('\ufffd')) this.lost += Math.max(0, count(t) - (this.utf8 ? real(b) : 0));
    return t;
  }
}

/** U+FFFD that stands in the file itself: whoever wrote it had lost the sign already. */
function real(b: Uint8Array): number {
  const buf = Buffer.from(b.buffer, b.byteOffset, b.length);
  let n = 0;
  for (let i = buf.indexOf('\ufffd'); i >= 0; i = buf.indexOf('\ufffd', i + 3)) n += 1;
  return n;
}

/** The character set the file names; "" if it names none; undefined if more of the file is needed to say. */
function nameOf(b: Uint8Array, last: boolean): string | undefined {
  if (b.length < 4 && !last) return undefined;
  if (b[0] === 0xff && b[1] === 0xfe) return 'utf-16le';
  if (b[0] === 0xfe && b[1] === 0xff) return 'utf-16be';
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return 'utf-8';
  // UTF-16 without the mark: every second byte of plain letters is zero.
  if (b.length >= 4 && b[0] && !b[1] && b[2] && !b[3]) return 'utf-16le';
  if (b.length >= 4 && !b[0] && b[1] && !b[2] && b[3]) return 'utf-16be';
  const start = Buffer.from(b.buffer, b.byteOffset, Math.min(b.length, 300)).toString('latin1');
  if (!start.startsWith('<?xm')) return '';
  if (!start.includes('?>') && start.length < 300 && !last) return undefined;
  const named = /^<\?xml[^>]*\sencoding\s*=\s*["']([\w.:-]+)["']/.exec(start)?.[1] ?? '';
  // Such a file can't be UTF-16, whatever it says. And for UTF-8 it is looked at whether that is true.
  if (!named || /^(utf-?8|utf-?16.*|ucs-?2|us-ascii|ascii)$/i.test(named)) return '';
  try {
    return new TextDecoder(named).encoding;
  } catch {
    return '';
  }
}

/** All of it as text. */
export function textOf(data: Uint8Array): string {
  const r = new TextReader();
  return r.push(data) + r.end();
}

/** A file as text, piece by piece. `signs` counts what couldn't be read. */
export async function* textPieces(source: AsyncIterable<Uint8Array>, signs: { lost: number } = { lost: 0 }): AsyncGenerator<string> {
  const r = new TextReader();
  for await (const p of source) {
    const t = r.push(p);
    signs.lost = r.lost;
    if (t) yield t;
  }
  const t = r.end();
  signs.lost = r.lost;
  if (t) yield t;
}

/** Ends the reading of a file with a plain sentence if signs of it were lost. What was read of it stays. */
export function nothingLost(name: string, signs: { readonly lost: number }): void {
  if (signs.lost > 0) throw new Problem('format', `${signs.lost === 1 ? 'One sign' : `${signs.lost} signs`} in "${name}" can't be read, because the file doesn't fit its character set. They show as "\ufffd" in the messages.`, { code: NOTE });
}
