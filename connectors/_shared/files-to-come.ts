/**
 * Messages whose files come in a package of their own. Each message is given out as soon as all its files are there, so
 * that only the files of a few messages are in memory at any time.
 */
import { Problem, type Attachment, type Captured } from '../../core/contract.js';
import type { InFile, ReadCtx } from '../../core/readers/_reader.js';
import { typeOfName } from '../../core/text.js';
import { baseName, notThere } from './recorded.js';

interface Open {
  readonly item: Captured;
  readonly names: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly got: Array<Attachment | undefined>;
  /** So many haven't come yet. */
  left: number;
  /** Files that have to be offered again as long as something is missing. */
  readonly from: Set<InFile>;
  given: boolean;
  /** One of its files can't be had. */
  lacks: boolean;
  held: number;
}
type Spot = { readonly open: Open; readonly at: number };
/** The places that wait for one name. The ones before `next` have their file. */
type Spots = { all: Spot[]; next: number };

/** Most bytes of files that are held for messages that aren't complete yet. What comes after that is fetched once more when it is stored. */
const MOST_WAITING = 150 * 1024 * 1024;

/** A file out of a package. */
export interface Come {
  readonly name: string;
  readonly size: number;
  /** Its bytes; or, for a file that can't be read, the reason why. */
  readonly data: Uint8Array | Problem;
  /** Reads it out of the package again. */
  again(): Promise<Uint8Array>;
}

const plain = (s: string) => baseName(s).trim().toLowerCase();

export class FilesToCome {
  private readonly all = new Set<Open>();
  private readonly byId = new Map<string, Spots>();
  private readonly byName = new Map<string, Spots>();
  private held = 0;
  constructor(private readonly most = MOST_WAITING) {}

  /** How many messages still wait for a file. */
  get size(): number {
    return this.all.size;
  }

  add(item: Captured, names: Open['names'], from: InFile): void {
    const open: Open = { item, names, got: names.map(() => undefined), left: names.length, from: new Set([from]), given: false, lacks: false, held: 0 };
    this.all.add(open);
    names.forEach((n, at) => {
      if (n.id) put(this.byId, plain(n.id), { open, at });
      put(this.byName, plain(n.name), { open, at });
    });
  }

  /** Hands out a file. Gives the messages that are complete now, or nothing if no message names this file. */
  give(file: Come, from: InFile): Captured[] | undefined {
    const { name, data } = file;
    const spots = this.byIdOf(name) ?? this.byNameOf(name);
    if (!spots) return undefined;
    const ready: Captured[] = [];
    for (const { open, at } of spots) {
      if (open.given || open.got[at]) continue;
      const as = open.names[at].name;
      const type = typeOfName(/\.[a-z0-9]{1,5}$/i.test(as) ? as : name);
      if (data instanceof Problem) {
        open.got[at] = notThere(as.slice(0, 80), data.message);
        open.lacks = true;
      } else if (open.left > 1 && this.held + data.length > this.most) open.got[at] = { name: as.slice(0, 80), type, data: () => file.again() };
      else {
        open.got[at] = { name: as.slice(0, 80), type, data };
        open.held += data.length;
        this.held += data.length;
      }
      open.from.add(from);
      open.left -= 1;
      if (open.left) continue;
      // If this message was given out before without a file, this copy completes it.
      ready.push({ ...open.item, ...(open.lacks ? {} : { completes: true }), attachments: [...open.got] as Attachment[] });
      open.given = true;
      this.held -= open.held;
      open.got.length = 0; // the bytes are free as soon as the message is stored
      this.all.delete(open);
    }
    return ready;
  }

  /** What is left when all packages are read: it waits, or it is given out with the reason why a file is missing. */
  *rest(ctx: ReadCtx, waits: string, missing: string, beside: readonly InFile[] = []): Generator<Captured> {
    for (const open of this.all) {
      if (!ctx.final) {
        for (const f of open.from) ctx.wait(f, waits, beside);
        continue;
      }
      yield { ...open.item, attachments: open.names.map((n, at) => open.got[at] ?? notThere(n.name, missing)) };
    }
  }

  /** The file is called by its number, or has it in front of its name or as the name of its folder. */
  private byIdOf(name: string): Spot[] | undefined {
    const base = plain(name);
    const folder = name.split(/[/\\]/).slice(0, -1).map(plain);
    for (const k of [base, base.replace(/\.[a-z0-9]{1,5}$/, ''), base.split(/[_ .-]/)[0], ...folder]) {
      const spots = k ? this.byId.get(k) : undefined;
      if (!spots) continue;
      // All of them get it now. The same file once more has nobody left to go to.
      const all = spots.all.splice(0);
      return all;
    }
    return undefined;
  }

  /** Two messages may have a file of the same name; the first one without it gets it. */
  private byNameOf(name: string): Spot[] | undefined {
    const spots = this.byName.get(plain(name));
    if (!spots) return undefined;
    const has = (s: Spot) => s.open.given || s.open.got[s.at] !== undefined;
    while (spots.next < spots.all.length && has(spots.all[spots.next])) spots.next += 1;
    return spots.next < spots.all.length ? [spots.all[spots.next]] : [];
  }
}

const put = (m: Map<string, Spots>, k: string, s: Spot): void => {
  const l = m.get(k);
  if (l) l.all.push(s);
  else m.set(k, { all: [s], next: 0 });
};
