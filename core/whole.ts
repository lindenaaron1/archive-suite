/** Files that are damaged in the ZIP they came in are never stored as if they were whole. */
import { Problem, type Captured } from './contract.js';
import { TOO_LARGE } from './http.js';
import type { InFile } from './readers/_reader.js';
import type { ZipEntry } from './zip.js';

const entries = new WeakMap<InFile, ZipEntry>();
const streams = new WeakMap<object, InFile>();
/** Remembers which file of a ZIP this one is, and gives it back. */
export function ofZip(file: InFile, e: ZipEntry): InFile {
  const out: InFile = {
    ...file,
    stream: async () => {
      const s = e.stream();
      streams.set(s, out);
      return s;
    },
  };
  entries.set(out, e);
  return out;
}
/** Throws a Problem if the file lies in a ZIP and is damaged there. Of other files nobody can say it. */
export const checkFile = async (f: InFile): Promise<void> => entries.get(f)?.check();

type Data = Captured['original']['data'];
/** So many files at the end are looked at once more. More of them than are stored at the same time. */
const LAST = 32;

/**
 * Looks at the files of items before their first byte is given out. A damaged one is noted as missing in its item, with
 * the reason, and `tell` hears of it.
 */
export class Guard {
  /** Files that nobody has asked for yet, or that are being looked at. */
  private readonly open = new Set<() => Promise<unknown>>();
  constructor(private readonly tell: (fault: Problem, inside?: InFile) => void) {}

  item(c: Captured): Captured {
    return { ...c, original: this.file(c.original), ...(c.attachments ? { attachments: c.attachments.map((a) => this.file(a)) } : {}) };
  }

  private file<T extends { readonly data: Data }>(file: T): T {
    const { data } = file;
    if (typeof data !== 'function') return file;
    let asked: Promise<unknown> | undefined;
    const checked = async () => {
      let inside: InFile | undefined;
      try {
        const got = await data();
        inside = streams.get(got);
        if (inside) await checkFile(inside);
        return got;
      } catch (err) {
        if (!(err instanceof Problem) || err.kind !== 'format' || err.more.code === TOO_LARGE) throw err;
        this.tell(err, inside);
        throw new Problem('gone', err.message);
      }
    };
    const look = () => (asked ??= checked().then(drop, () => undefined));
    this.open.add(look);
    return {
      ...file,
      data: () => {
        const got = checked();
        asked = got.catch(() => undefined).then(() => this.open.delete(look));
        return got;
      },
    };
  }

  /** The last items may still be on their way into the archive. What is wrong with their files has to be told now. */
  async end(): Promise<void> {
    await Promise.all([...this.open].slice(-LAST).map((look) => look()));
    this.open.clear();
  }
}

/** A stream that nobody reads holds a connection. */
function drop(got: unknown): void {
  (got as { destroy?: () => void } | undefined)?.destroy?.();
}
