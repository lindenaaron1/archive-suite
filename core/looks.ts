/**
 * What is known already of the files that are being read: which reader takes each file of a large package, which are read
 * and stored, and how far a file is read that holds very many items. A run whose time is over hands it to the next one,
 * which goes on there instead of starting anew.
 */
export const OPEN = '?';
export const NOBODY = '-';
export const STORED = '+';
const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** Most of it that is handed on. What is left out is looked at once more. */
const MOST = 100_000;
/** Of so many files in a package it is noted how far they are read. Files that are through need no such note. */
const MOST_BEGUN = 500;

export type Kept = Readonly<Record<string, string>>;

/** A package, or a single file as a package of one. */
export class Package {
  /** So many items came out of the files that are stored. */
  items = 0;
  private readonly begun = new Map<number, number>();
  /** One sign for each file, in the order in which they lie in it. They may be changed. */
  constructor(readonly signs: string[]) {}

  /** So many of the first items of this file are stored. */
  stored(at: number): number {
    return this.begun.get(at) ?? 0;
  }
  /** `items`: all of the first ones that are stored, or on their way before the place is written down. */
  goOn(at: number, items: number): void {
    if (!this.begun.has(at) && this.begun.size >= MOST_BEGUN) this.begun.delete(this.begun.keys().next().value!);
    this.begun.set(at, items);
  }
  /** The file has to be read from its start. */
  anew(at: number): void {
    this.begun.delete(at);
  }
  /** All of the file is stored. */
  through(at: number, items: number): void {
    this.begun.delete(at);
    this.signs[at] = STORED;
    this.items += items;
  }

  /** "aaa-" is "3a-". Behind it, if there are any: the items, and the files that are begun. Nothing if nothing is known. */
  toString(): string {
    const signs = this.signs.join('').replace(/(.)\1+/g, (run, sign: string) => `${run.length}${sign}`);
    if (!this.items && !this.begun.size) return this.signs.every((s) => s === OPEN) ? '' : signs;
    return [signs, this.items, ...[...this.begun].map(([at, items]) => `${at}=${items}`)].join(';');
  }
  static from(kept: string | undefined, count: number): Package | undefined {
    if (!kept) return undefined;
    const [signs, items, ...begun] = kept.split(';');
    const all = unpacked(signs, count);
    if (!all) return undefined;
    const p = new Package(all);
    p.items = Number(items ?? 0) || 0;
    for (const [at, n] of begun.map((b) => b.split('=').map(Number))) if (at < count && n > 0) p.begun.set(at, n);
    return p;
  }
}

export class Looks {
  private readonly all = new Map<string, Package>();
  private readonly before: Map<string, string>;
  constructor(before: Kept = {}) {
    this.before = new Map(Object.entries(before));
  }

  /** What is known of a package with so many files. */
  package(key: string, count: number): Package {
    let p = this.all.get(key);
    if (p?.signs.length !== count) {
      p = Package.from(this.before.get(key), count) ?? new Package(new Array<string>(count).fill(OPEN));
      this.all.set(key, p);
      this.before.delete(key);
    }
    return p;
  }
  of(key: string, count: number): string[] {
    return this.package(key, count).signs;
  }

  /** The packages that were asked for are through. */
  forget(): void {
    this.all.clear();
  }

  /** What an earlier run found out and nobody asked for in this one. */
  notAsked(): Kept | undefined {
    return this.before.size ? Object.fromEntries(this.before) : undefined;
  }

  /** To be written down. */
  kept(): Kept {
    const out: Record<string, string> = {};
    let length = 0;
    for (const [key, p] of [...this.all, ...this.before]) {
      const s = p.toString();
      if (s && (length += s.length + key.length) <= MOST) out[key] = s;
    }
    return out;
  }
}

/** The sign for a reader by its place in the list, or `OPEN` if there are more readers than letters. */
export const signOf = (reader: number): string => LETTERS[reader] ?? OPEN;
export const readerOf = (sign: string): number => LETTERS.indexOf(sign);

function unpacked(kept: string, count: number): string[] | undefined {
  const out: string[] = [];
  for (const [, n, sign] of kept.matchAll(/(\d{0,9})(\D)/g)) {
    const times = n ? Number(n) : 1;
    if (out.length + times > count) return undefined;
    for (let i = 0; i < times; i++) out.push(sign);
  }
  return out.length === count ? out : undefined;
}
