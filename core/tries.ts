/**
 * A file that is too much for a run must not hold up the others for ever. So each file that is begun is counted before
 * the work on it starts, and the count is gone when the file is through or got on: a run that ends in between, in
 * whatever way, has counted. Only a fault of the store or the network takes it back.
 *
 * The first try is made anew at once, for it may have begun at the end of a run. The next ones come hours later, so that
 * a bad hour doesn't decide, and in the meantime all the other files are read. After `TRIES` the file is kept as it is.
 * If even that leads nowhere, it is tried once a day.
 *
 * A file that the server or the store doesn't give out has no such count, for it may be read as soon as the right to it
 * is there. It is only noted, and read after all the others.
 */
import { sha256 } from './ids.js';
import { TRIES } from './intake.js';
import type { InFile } from './readers/_reader.js';
import { short } from './readers/_records.js';

const HOUR = 3_600_000;
/** So many hours after the first try the next one comes, by the number of tries there were. The fifth is a day after the first. */
const LATER = [0, 0, 8, 16, 24];
const hoursFor = (n: number): number => LATER[n] ?? (n - TRIES + 1) * 24;

/** Of one file: how often it was begun and not finished, since when (ISO 8601), and when a run last broke off at it by a fault that isn't the file's. */
type Tried = readonly [tries: number, since: string, broke?: string];
/** What is written down: the files that were begun and not finished, and the name of the one that is being read. */
export interface KeptTries {
  readonly of: Readonly<Record<string, Tried>>;
  readonly at?: string;
}

export interface TriesOptions {
  readonly kept: KeptTries;
  readonly now: Date;
  /** The files that are there. What is known of others is forgotten. */
  readonly files: readonly InFile[];
  readonly write: (kept: KeptTries) => Promise<void>;
  /** How far everything is that is written down. When it changes, the file that is being read got on. */
  readonly place: () => string;
}

export class Tries {
  private readonly all: Map<string, Tried>;
  /** As it was at the start of this run. */
  private readonly before: ReadonlyMap<string, Tried>;
  /** The file whose try counts at the moment, and how far everything was when it was begun. */
  private at?: { readonly key: string; readonly place: string };
  /** The file that was begun last, until everything of it is stored. */
  private reading?: InFile;
  private written: string;

  constructor(private readonly o: TriesOptions) {
    const there = new Set(Object.keys(o.kept.of).length ? o.files.map(keyOf) : []);
    this.before = new Map(Object.entries(o.kept.of).filter(([k]) => there.has(k)));
    this.all = new Map(this.before);
    this.written = JSON.stringify(o.kept);
  }

  /** So many runs before this one had begun it. */
  of(f: InFile): number {
    return this.before.get(keyOf(f))?.[0] ?? 0;
  }
  /** All tries together. It is another number after each run that counted. */
  get sum(): number {
    return [...this.all.values()].reduce((n, [x]) => n + x, 0);
  }
  givenUp(f: InFile): boolean {
    return this.of(f) >= TRIES;
  }
  /** Since when no run gets through this file, though it isn't the file's fault. */
  refused(f: InFile): string | undefined {
    const [, since, broke] = this.before.get(keyOf(f)) ?? [];
    return broke && since;
  }
  /**
   * Of these files the ones that are read after the others and whose turn it is, the oldest first. Those that are only
   * kept as they are come later, and last the ones at which a run broke off: the one that did it just now behind the
   * others, so that none of them is always in front.
   */
  due(files: readonly InFile[]): InFile[] {
    const place = (f: InFile): string => {
      const [n, since, broke = ''] = this.before.get(keyOf(f))!;
      return `${broke} ${n >= TRIES ? 1 : 0} ${since}`;
    };
    const isDue = (f: InFile): boolean => {
      const [n, since, broke] = this.before.get(keyOf(f)) ?? [0, ''];
      return n > 0 ? this.o.now.getTime() >= Date.parse(since) + hoursFor(n) * HOUR : broke !== undefined;
    };
    return files.filter(isDue).sort((a, b) => (place(a) < place(b) ? -1 : place(a) > place(b) ? 1 : 0));
  }

  /** Written down before the work on it starts. */
  async begin(f: InFile): Promise<void> {
    const key = keyOf(f);
    if (this.at?.key === key) return;
    this.takeBack();
    this.reading = f;
    this.at = { key, place: this.o.place() };
    const [n, since, ...broke] = this.all.get(key) ?? [0, ''];
    this.all.set(key, [n + 1, n ? since : this.o.now.toISOString(), ...broke]);
    await this.save();
  }
  /** Everything up to here is written down. Did the file that is being read get on? */
  async gotOn(): Promise<void> {
    if (this.at && this.o.place() !== this.at.place) await (this.forget(), this.save());
  }
  /** The time of the run is over. */
  timeUp(): void {
    if (this.at && this.o.place() !== this.at.place) this.forget();
    this.at = undefined;
    this.reading = undefined;
  }
  /** These files are read to their end. One that is only kept as it is stays counted until it is gone. */
  through(files: readonly InFile[]): void {
    this.takeBack();
    for (const f of files) if (!this.givenUp(f)) this.all.delete(keyOf(f));
  }
  /** Everything that was read is stored. */
  stored(): void {
    this.reading = undefined;
  }
  gone(f: InFile): void {
    this.all.delete(keyOf(f));
  }
  /**
   * The run ends. `broke`: by a fault that isn't the file's, at the file that couldn't be fetched, or, where nobody
   * knows which one it was, at the one that was begun last.
   */
  async end(broke?: { readonly at?: InFile }): Promise<void> {
    if (this.at && this.o.place() !== this.at.place) this.forget();
    this.takeBack();
    const f = broke && (broke.at ?? this.reading);
    if (f) {
      const now = this.o.now.toISOString();
      const [n, since] = this.all.get(keyOf(f)) ?? [0, now];
      this.all.set(keyOf(f), [n, since, now]);
    }
    this.reading = undefined;
    await this.save();
  }

  private forget(): void {
    this.all.delete(this.at!.key);
    this.at = undefined;
  }
  /** Whatever ends the work on it now, it isn't the file. */
  private takeBack(): void {
    if (!this.at) return;
    const { key } = this.at;
    const before = this.before.get(key);
    if (before) this.all.set(key, before);
    else this.all.delete(key);
    this.at = undefined;
  }
  private async save(): Promise<void> {
    const now: KeptTries = { of: Object.fromEntries(this.all), ...(this.reading ? { at: short(this.reading.name) } : {}) };
    if (JSON.stringify(now) === this.written) return;
    await this.o.write(now);
    this.written = JSON.stringify(now);
  }
}

const keyOf = (f: InFile): string => sha256(`${f.name} ${f.size} ${f.modified ?? ''}`).slice(0, 16);
