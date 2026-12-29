/**
 * For files that can't be fetched at the moment, and for things a service gives later, such as the words of a call. The
 * item is stored at once and says what is missing. Its number goes on a list in the saved place, and later runs try
 * again until it works or the time is over. So one bad file never stops the messages behind it. Nothing is given up
 * quietly: the connection then says that one part has a problem, while everything else is copied as usual. A file that
 * lacks a right waits for it, up to a year, on half of the list at most. If the list is full, a second walk asks for the
 * rest once there is room (core/careful/behind.ts).
 */
import { isCursor, Problem, type Attachment, type Bytes, type Captured, type Ctx, type Cursor, type Json } from '../contract.js';
import { TOO_LARGE, TRIED_AGAIN, WAITS_FOR_RIGHT } from '../http.js';
import type { Stream } from '../many.js';
import { NoRoom, walkBehind, type Behind } from './behind.js';
import { bytesOf, CARE_BYTES, TOO_MUCH, WALK_BYTES } from '../place.js';
import { brokeOff, sturdy, WITHOUT_IT } from './sturdy.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** So many files wait at most. While the list is full, a further one in trouble waits for room. */
const MOST_FILES = 400;
/** So long a file is asked for that lacks a right: the person may give it at any time. */
const YEAR = 365 * DAY;
/** What was given up is told for so long. */
const TELL_LOST = 3 * DAY;
/** Room on the list for what is written beside the entries. */
const BESIDE = 6000;
const LIST = CARE_BYTES - BESIDE;
/** Files that lack a right take so much of it at most. The other half is for faults that pass. */
const RIGHTS = LIST / 2;
const RIGHTS_FILES = MOST_FILES / 2;
/** So much of it for the numbers of things that were given up. */
const GAVE_BYTES = 3000;
/** So many things are named in one sentence, with so much of their names. */
const NAMES = 3;
const NAME = 60;
/** With less room than this for one more entry, the list counts as full. */
const ENTRY = 300;
/** So many are tried again before the place is saved. */
const GROUP = 5;
/** A walk that takes many runs leaves so many tries to each of them. */
const TURN = 5;
/** So many go before the walk when the runs before this one never came to their turn, or when the list is full. */
const FIRST = 50;
/** With less time left than this in a run, nothing more is tried again. */
const LEAVE = 90_000;
/** So many items of one entry, then the place is saved. */
const ITEMS = 100;

/** Trouble with the whole service or with the program, not with one file or one part. */
export const isGeneral = (err: unknown): boolean => !(err instanceof Problem) || ['key', 'limit', 'network', 'signature'].includes(err.kind);

/** What a question that has nothing to do with one file says about the whole service. */
export const isWhole = (err: unknown): boolean => isGeneral(err) || ((err as Problem).kind === 'service' && ((err as Problem).more.status ?? 500) >= 500);

interface Waiting {
  /** Given up after this time, tried next at this time (milliseconds since 1970), tries so far. */
  until: number;
  next: number;
  tries: number;
  /** The days it is tried, if they aren't the usual ones of the connector. */
  days?: number;
  /** file: one couldn't be fetched. right: because a right is missing. Left out: something that comes later. */
  why?: 'file' | 'right';
  /** Since when a right was missing for the first time. */
  since?: number;
  /** What it is called, if a whole thing is missing and not only a file of one. */
  name?: string;
}
interface Saved {
  again?: Record<string, Waiting>;
  /** What the service said about the missing right. */
  right?: string;
  /**
   * Given up, and when the last time: files that never came and for how many days they were tried, files and other
   * things for which the list had no room.
   */
  lost?: { files: number; days?: number; full?: number; later: number; at: number; names?: string[]; more?: number };
  /** Things that were given up. The walk may still come to them now and then; they don't get their days once more. */
  gave?: string[];
}

/** What `again` of a connector may answer. */
export type Again = Promise<Captured | readonly Captured[] | undefined> | AsyncIterable<Captured>;

export interface CareOptions {
  /** A small request that works as long as the service does. It tells a broken file from a broken service. */
  readonly probe?: () => Promise<unknown>;
  /** So many days a missing file is tried again. Default 14. */
  readonly days?: number;
  /** The same for one that lacks a right. Default 365. Less for a service that charges for each try. */
  readonly rightDays?: number;
}

export class Care {
  private readonly saved: Saved;
  /** What was on the list when the run began. Only this is tried again in this run. */
  private readonly atStart: ReadonlySet<string>;
  private good = 0;
  private inRow = 0;
  private firstTrouble: Problem | undefined;
  /** Asked for again in this run, and not yet stored. */
  private readonly asked = new Set<string>();
  /** A file of it couldn't be had in this run. */
  private readonly failed = new Set<string>();
  /** Complete with what was given out in this run. It leaves the list when that is stored. */
  private readonly complete = new Set<string>();
  /** An item with a file of it is in the archive since the last saved place. */
  private readonly stored = new Set<string>();
  private readonly idOf = new WeakMap<Attachment, string>();

  /** `room`: what becomes of files that find no room on the list. Without it they are given up, and that is told. */
  constructor(private readonly ctx: Ctx, saved: Json, private readonly o: CareOptions = {}, private readonly room?: NoRoom) {
    this.saved = structuredClone(saved ?? {}) as Saved;
    this.atStart = new Set(Object.keys(this.saved.again ?? {}));
    // Told long enough.
    if (this.saved.lost && this.now - this.saved.lost.at > TELL_LOST) delete this.saved.lost;
  }

  private get now(): number {
    return this.ctx.now().getTime();
  }

  /**
   * For the saved place. Read it when the items given so far are stored, as the runner does: only then it is known
   * which of them are complete.
   */
  place(): Json {
    this.settle();
    for (const id of this.complete) delete this.saved.again?.[id];
    this.complete.clear();
    this.stored.clear();
    return this.asItIs();
  }

  /** The list as it stands. What was asked for again or completed in this run and isn't known to be stored stays on it. */
  asItIs(): Json {
    const { right, lost, gave } = this.saved;
    const again = Object.fromEntries(Object.entries(this.saved.again ?? {}).filter(([id]) => !(this.complete.has(id) && this.stored.has(id))));
    return structuredClone({
      ...(Object.keys(again).length ? { again } : {}),
      ...(right && this.count('right') ? { right } : {}),
      ...(lost ? { lost } : {}),
      ...(gave?.length ? { gave } : {}),
    }) as unknown as Json;
  }

  private count(why: Waiting['why']): number {
    return Object.entries(this.saved.again ?? {}).filter(([id, w]) => w.why === why && !this.complete.has(id)).length;
  }

  /** What stands on the list for files that lack a right, and for everything else. */
  private size(): { readonly rights: number; readonly others: number } {
    const all = Object.entries(this.saved.again ?? {});
    const of = (right: boolean) => bytesOf(Object.fromEntries(all.filter(([, w]) => (w.why === 'right') === right)));
    return { rights: of(true), others: of(false) };
  }

  /**
   * One more entry fits. A right that was lost later can leave more than half of the list to files that lack it. Those
   * that are too many then make room, and the second walk finds them again.
   */
  private makeRoom(id: string): boolean {
    const needs = bytesOf(id) + 80;
    let { rights, others } = this.size();
    let files = this.count('right');
    const waiting = this.count('file');
    const last = this.room ? Object.entries(this.saved.again ?? {}).filter(([, w]) => w.why === 'right').sort((a, b) => a[1].next - b[1].next) : [];
    while (last.length && (rights > RIGHTS || files > RIGHTS_FILES) && (rights + others + needs > LIST || files + waiting >= MOST_FILES)) {
      const [out, w] = last.pop()!;
      delete this.saved.again![out];
      rights -= bytesOf({ [out]: w });
      files -= 1;
      this.room!.putOff();
    }
    return rights + others + needs <= LIST;
  }

  /** The list has a part of the saved place for itself, and never takes more. */
  private add(id: string, days: number, firstMs: number): boolean {
    const list = (this.saved.again ??= {});
    if (list[id]) {
      this.complete.delete(id);
      return true;
    }
    if (!this.makeRoom(id)) return false;
    list[id] = { until: this.now + days * DAY, next: this.now + firstMs, tries: 0, ...(days === this.usual ? {} : { days }) };
    return true;
  }

  private get usual(): number {
    return this.o.days ?? 14;
  }

  private lose(what: 'files' | 'full' | 'later'): void {
    const lost = (this.saved.lost ??= { files: 0, later: 0, at: this.now });
    lost[what] = (lost[what] ?? 0) + 1;
    lost.at = this.now;
  }

  /**
   * Looks at this again later, the first time after `firstMs`. After `days` it is given up. False: the list is full;
   * the run tells that.
   */
  later(id: string, days = this.usual, firstMs = HOUR): boolean {
    if (this.add(id, days, firstMs)) return true;
    this.lose('later');
    return false;
  }

  waits(id: string): boolean {
    return this.saved.again?.[id] !== undefined && !this.complete.has(id);
  }

  /** A file of it would be tried again: it is on the list, or there is room. */
  hasRoom(id: string): boolean {
    return this.waits(id) || (!this.full() && this.taken() + bytesOf(id) + 80 <= LIST);
  }

  /** A file of it couldn't be had before, so it is worth asking again although something else is still to come. */
  lacksFile(id: string): boolean {
    return this.saved.again?.[id]?.why !== undefined;
  }

  /** It is tried for the last time now. */
  lastTry(id: string): boolean {
    const w = this.saved.again?.[id];
    return w !== undefined && this.now >= w.until;
  }

  /** The waiting ones go before the walk: only their turn makes room, or the last runs broke off before it. */
  get urgent(): boolean {
    const all = Object.values(this.saved.again ?? {});
    return this.full() || all.some((w) => this.now - w.next > DAY);
  }

  /** A second walk may put its files on the list. */
  get roomy(): boolean {
    return this.count('file') + Math.min(this.count('right'), RIGHTS_FILES) < 0.75 * MOST_FILES && this.taken() < 0.75 * CARE_BYTES;
  }

  /** The same for files that lack a right. */
  get roomyForRights(): boolean {
    return this.count('right') < 0.75 * RIGHTS_FILES && this.size().rights < 0.75 * RIGHTS;
  }

  /** Of the list, as others see it that need room: files that lack a right count for their half at most. */
  private taken(): number {
    const { rights, others } = this.size();
    return others + Math.min(rights, RIGHTS);
  }

  /** `right`: there is no room for one more that lacks a right. */
  private full(right = false): boolean {
    if (this.count('file') + Math.min(this.count('right'), RIGHTS_FILES) >= MOST_FILES || this.taken() > LIST - ENTRY) return true;
    return right && (this.count('right') >= RIGHTS_FILES || this.size().rights > RIGHTS - ENTRY);
  }

  /**
   * It is complete with the item that is given out now, or it is no use any more. It leaves the list with the next saved
   * place: only then the item is stored. A run that breaks off before that forgets nothing.
   */
  done(id: string): void {
    if (this.saved.again?.[id]) this.complete.add(id);
    this.asked.delete(id);
  }

  /**
   * All files of it were opened. It leaves the list, unless one of them couldn't be had in this run: opened is not yet
   * read to its end.
   */
  allThere(id: string): void {
    if (!this.failed.has(id)) this.done(id);
  }

  /** A file of it isn't there yet. The item stays on the list, also when others of its files came. */
  notYet(id: string, err: Problem): Problem {
    this.failed.add(id);
    return new Problem('gone', err.message, { ...err.more, code: TRIED_AGAIN });
  }

  /** The numbers under which the files of an item stand on the list. */
  idsOf(item: Captured): string[] {
    return [...new Set((item.attachments ?? []).map((a) => this.idOf.get(a)).filter((id) => id !== undefined))];
  }

  /** The runner says what became of an item. After a break only this tells what is complete. */
  kept(item: Captured, result: 'stored' | 'known'): void {
    if (this.room?.walking && result === 'stored') this.room.news = true;
    for (const a of item.attachments ?? []) {
      const id = this.idOf.get(a);
      if (id === undefined) continue;
      // The archive had the item already, or the files that were there before. They weren't opened then, and nobody else
      // says that it is complete.
      if (item.completes && this.lacksFile(id) && !this.asked.has(id) && !this.failed.has(id)) this.done(id);
      this.stored.add(id);
    }
  }

  /**
   * A file of the item `id`. If only this file is in trouble, the item is kept without it and says why, and the file is
   * tried again. That goes for a file too that breaks off in the middle each time, whose server doesn't answer, or that
   * refuses the key, while the service itself works. A fault of the whole service stops the run as usual. `size`: what the service says about it. The file is opened only when its turn
   * to be stored has come.
   */
  file(id: string, name: string, type: string | undefined, open: () => Promise<Bytes>, size?: number): Attachment {
    if (!this.room?.walking) this.room?.passes(id);
    let missing: Problem | undefined;
    const file: Attachment = {
      name,
      type,
      data: async () => {
        if (missing) throw missing;
        let data: Bytes;
        try {
          data = await sturdy(open, size, this.ctx);
        } catch (err) {
          throw await this.judge(id, err);
        }
        if (data instanceof Uint8Array) return data;
        return this.toItsEnd(data, async (err) => {
          const is = await this.judge(id, err);
          if (!(is instanceof Problem) || (is.kind !== 'gone' && is.more.code !== TOO_LARGE)) return is;
          missing = is;
          return new Problem('network', 'The connection broke off while a file was being fetched. It is fetched again by itself.', { code: WITHOUT_IT });
        });
      },
    };
    this.idOf.set(file, id);
    return file;
  }

  private async *toItsEnd(data: AsyncIterable<Uint8Array>, judge: (err: unknown) => Promise<unknown>): AsyncGenerator<Uint8Array> {
    try {
      yield* data;
    } catch (err) {
      throw await judge(err);
    }
  }

  /**
   * Asks the probe, and throws what concerns the whole service. A probe that is refused, or whose entry is gone, or whose
   * question isn't accepted, got an answer: the service works, and only the probe lacks something.
   */
  private async ask(): Promise<void> {
    try {
      await this.o.probe?.();
    } catch (err) {
      if (isWhole(err)) throw err;
    }
  }

  /** What looks like trouble with the whole service, but may be this one thing: the probe tells. */
  private mayBeOne(err: unknown): err is Problem {
    return this.o.probe !== undefined && err instanceof Problem && (err.kind === 'network' || err.kind === 'key');
  }

  /**
   * For trouble with one thing: throws what concerns the whole service, and gives back what belongs to this thing alone.
   * A break or a refused key can be either; the probe tells.
   */
  async own(err: unknown): Promise<Problem> {
    const one = this.mayBeOne(err);
    if (isGeneral(err) && !one) throw err;
    if (one) await this.ask();
    return err as Problem;
  }

  private async judge(id: string, err: unknown): Promise<unknown> {
    const broke = this.mayBeOne(err);
    if (isGeneral(err) && !broke) return err;
    // Is it the service, or only this file?
    if (broke) await this.ask();
    const p = err as Problem;
    // Really gone, or larger than the connector takes: the item says so, and there is nothing to try again.
    if (p.kind === 'gone' || p.more.code === TOO_LARGE) return err;
    const fault = p.kind === 'service' && (p.more.status ?? 500) >= 500;
    if (fault) {
      if (!this.o.probe) return err;
      await this.ask();
    }
    const right = p.kind === 'permission';
    const why = brokeOff(p) ? p.message.replace(/ It is fetched again by itself\.$/, '') : p.kind === 'key' ? `The service refused this one file (${p.more.status ?? 401}), although it takes the key of the connection.` : p.message;
    if (!this.waits(id) && (this.full(right) || !this.add(id, this.usual, HOUR))) {
      if (this.room) {
        this.room.add(id, right);
        this.failed.add(id);
        return new Problem('gone', `This file couldn't be fetched, and the list of files that are tried again is full. It is tried again as soon as there is room. ${why}`, { ...p.more, code: right ? WAITS_FOR_RIGHT : TRIED_AGAIN });
      }
      this.lose('full');
      return new Problem('gone', `This file couldn't be fetched, and there was no room to try it again. ${why}`, p.more);
    }
    this.complete.delete(id);
    const until = new Date(this.lacks(id, p)).toISOString().slice(0, 10);
    return new Problem('gone', `This file couldn't be fetched, and is tried again ${right ? `once a day until ${until}. It comes by itself once the right is there.` : `until ${until}.`} ${why}`, { ...p.more, code: right ? WAITS_FOR_RIGHT : TRIED_AGAIN });
  }

  /** Writes down why it is missing, on its entry of the list. Gives the time until which it is tried. */
  private lacks(id: string, p: Problem): number {
    const w = this.saved.again![id];
    const right = p.kind === 'permission';
    // It waited for something else until now. What is in trouble has days of its own.
    if (!w.why && w.days !== undefined) {
      w.until = this.now + this.usual * DAY;
      delete w.days;
    }
    const longest = (this.o.rightDays ?? YEAR / DAY) * DAY;
    if (right) {
      w.since ??= this.now;
      w.until = w.since + longest;
      this.saved.right = p.message.slice(0, 300);
    } else if (w.why === 'right') w.until = Math.min(this.now + this.usual * DAY, (w.since ?? this.now) + longest);
    w.why = right ? 'right' : 'file';
    this.failed.add(id);
    return w.until;
  }

  /** Counts what was asked for again and is stored by now: complete, or still without a file. */
  private settle(): void {
    for (const id of this.asked) {
      const w = this.saved.again?.[id];
      if (!w) continue;
      if (!this.failed.has(id)) {
        this.works(id);
        delete this.saved.again![id];
      } else if (this.now >= w.until) this.giveUp(id, w);
    }
    this.asked.clear();
  }

  private giveUp(id: string, w: Waiting): void {
    if (w.why) {
      if (w.name === undefined) this.lose('files');
      const lost = (this.saved.lost ??= { files: 0, later: 0, at: this.now });
      lost.at = this.now;
      if (w.name !== undefined) {
        if ((lost.names ??= []).length < NAMES) lost.names.push(w.name);
        else lost.more = (lost.more ?? 0) + 1;
        const gave = [...(this.saved.gave ?? []).filter((x) => x !== id), id];
        while (bytesOf(gave) > GAVE_BYTES) gave.shift();
        this.saved.gave = gave;
      }
      const days = w.why === 'right' ? (this.now - (w.since ?? w.until - YEAR)) / DAY : (this.now - w.until) / DAY + (w.days ?? this.usual);
      lost.days = Math.max(lost.days ?? 0, Math.round(days));
    }
    delete this.saved.again![id];
  }

  /**
   * Tries what is due, the longest waiting first, and gives a place to go on from now and then. `get` gives the item as
   * it is now, several if the number stands for more than one, or nothing as long as the service has nothing more.
   * `most`: no more than so many in this run.
   */
  async *again(get: (id: string) => Again, most = Infinity): AsyncGenerator<Captured | 'place'> {
    const start = this.now;
    const due = Object.entries(this.saved.again ?? {})
      .filter(([id, w]) => this.atStart.has(id) && w.next <= start)
      .sort((a, b) => a[1].next - b[1].next)
      .slice(0, most);
    for (let i = 0; i < due.length; i += GROUP) {
      if (this.ctx.timeLeft() < LEAVE) return;
      const group = due.slice(i, i + GROUP).filter(([id, w]) => this.saved.again?.[id] === w && !this.complete.has(id));
      // Written down as tried before it is tried. What breaks a run off is so never the first thing the next run does.
      for (const [, w] of group) {
        w.tries += 1;
        w.next = this.now + Math.min(DAY, HOUR * 2 ** w.tries);
      }
      yield 'place';
      for (const [id, w] of group) {
        if (this.ctx.timeLeft() < LEAVE) break;
        this.failed.delete(id);
        let items = 0;
        let gone = false;
        try {
          const got = get(id);
          const list = Symbol.asyncIterator in got ? got : await got;
          for await (const item of list === undefined ? [] : 'sourceId' in list ? [list] : list) {
            // The first copy, without the file, has this version already.
            yield w.why ? { ...item, completes: true } : item;
            if (++items % ITEMS === 0) yield 'place';
          }
        } catch (err) {
          const one = this.mayBeOne(err);
          if (isGeneral(err) && !one) throw err;
          if (one || (err as Problem).kind === 'service') await this.ask();
          gone = (err as Problem).kind === 'gone';
          if (!gone && w.why) this.lacks(id, err as Problem);
        }
        if (items) this.asked.add(id);
        else if (gone || this.now >= w.until) this.giveUp(id, w);
      }
      yield 'place';
    }
  }

  /**
   * Trouble that belongs to one part or one thing. The others go on, and the connection says that this part has a
   * problem. Throws what concerns the whole service.
   */
  async only(_key: string, name: string, err: unknown): Promise<void> {
    const p = await this.own(err);
    if (p.kind === 'service') {
      this.inRow += 1;
      // The probe says at once whether it is only this part. Without one, the third fault in a row counts as the whole service.
      if (this.o.probe) await this.ask();
      else if (this.inRow >= 3) throw err;
    }
    this.firstTrouble ??= new Problem(p.kind, `${name}: ${p.message}`, p.more);
    this.ctx.problemWith(name, p);
  }

  /**
   * Trouble with one thing of a list: it is told, and the thing is tried again later, for as many days as a file. If it
   * never comes, that is told by its name.
   */
  async miss(id: string, name: string, err: unknown): Promise<void> {
    await this.only(id, name, err);
    // The probe answered, and one thing of a list is not the whole connection.
    if (this.o.probe) this.good += 1;
    // Given up before. The walk comes to it now and then, and that is enough.
    if (this.saved.gave?.includes(id)) return;
    if (this.room?.passes(id)) return;
    const right = (err as Problem).kind === 'permission';
    if (!this.waits(id) && (this.full(right) || !this.add(id, this.usual, HOUR))) {
      if (this.room) this.room.add(id, right);
      else this.lose('later');
      this.failed.add(id);
      return;
    }
    this.complete.delete(id);
    this.lacks(id, err as Problem);
    this.saved.again![id].name = name.slice(0, NAME);
  }

  /** This part or thing works. */
  works(key: string): void {
    if (this.saved.gave?.includes(key)) this.saved.gave = this.saved.gave.filter((x) => x !== key);
    this.good += 1;
    this.inRow = 0;
  }

  /** One part of many, such as a table, a line or a region, for walkMany. */
  part(s: Stream): Stream {
    const care = this;
    return {
      key: s.key,
      name: s.name,
      async *walk(cursor, older) {
        try {
          for await (const x of s.walk(cursor, older)) {
            // A place says that the service answered, also when there was nothing new. Nobody asks for what stands behind the last one.
            if (isCursor(x)) care.works(s.key);
            yield x;
          }
          care.works(s.key);
        } catch (err) {
          await care.only(s.key, s.name, err);
        }
      },
    };
  }

  /** Trouble with every part and nothing that worked: then the whole connection has the problem. */
  whole(): Problem | undefined {
    return this.good ? undefined : this.firstTrouble;
  }

  /** Says what waits for a right, and what was given up. Once in a run, at its end. */
  tell(): void {
    const waits = Object.entries(this.saved.again ?? {}).filter(([id, w]) => w.why === 'right' && !this.complete.has(id)).map(([, w]) => w);
    if (waits.length) {
      const named = waits.flatMap((w) => (w.name === undefined ? [] : [w.name]));
      const rights = waits.length - named.length;
      const more = this.room?.more ?? false;
      const atLeast = more ? 'At least one file' : 'One file';
      const what = listOf([...(rights ? [rights === 1 ? atLeast : `${more ? 'At least ' : ''}${rights} files`] : []), ...named.slice(0, NAMES), ...(more && !rights ? ['other files'] : [])], named.length - NAMES);
      const text = this.saved.right ?? 'A right is missing. Check the rights in the setup steps.';
      this.ctx.problemWith('Some files', new Problem('permission', `${what} ${waits.length === 1 && !(more && !rights) ? 'is' : 'are'} missing, and fetched by itself once the right is there. ${text}${/[.!?]$/.test(text) ? '' : '.'}${rights ? ` ${rights === 1 ? 'The message it belongs to says' : 'The messages they belong to say'} which.` : ''}`));
    }
    this.room?.tell(this.ctx, 'The list of files that are tried again');
    const lost = this.saved.lost;
    if (!lost) return;
    const files = (n: number) => (n === 1 ? 'One file' : `${n} files`);
    const are = (n: number) => (n === 1 ? 'is' : 'are');
    const said: string[] = [];
    const n = lost.files + (lost.names?.length ?? 0) + (lost.more ?? 0);
    if (n) {
      const days = lost.days ?? this.usual;
      said.push(`${listOf([...(lost.files ? [files(lost.files)] : []), ...(lost.names ?? [])], lost.more ?? 0)} couldn't be fetched in ${days < 1 ? 'less than a day' : days === 1 ? '1 day' : `${days} days`} of trying, and ${are(n)} not asked for any more.`);
    }
    if (lost.full) said.push(`${files(lost.full)} couldn't be fetched while the list of waiting files was full, so there was no room to try ${lost.full === 1 ? 'it' : 'them'} again.`);
    if (said.length) this.ctx.problemWith('Files that were given up', new Problem('gone', `${said.join(' ')}${lost.files || lost.full ? ' The messages they belong to say which.' : ''}`));
    if (lost.later) this.ctx.problemWith('Things to look at again', new Problem('setup', `The list of things to look at again was full. ${lost.later === 1 ? 'One thing' : `${lost.later} things`} that may get more later ${lost.later === 1 ? 'is' : 'are'} not looked at again.`));
  }
}

const listOf = (names: readonly string[], more: number): string => {
  const all = [...names, ...(more > 0 ? [`${more} more`] : [])];
  return all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all.at(-1)}` : all[0];
};

export interface Careful extends CareOptions {
  /** Like `pull` of a connector, with a place of its own. */
  walk(care: Care, cursor: Json): AsyncIterable<Captured | Cursor>;
  /**
   * What has this number on the list, as it is now. Nothing as long as the service has nothing more. A number that
   * stands for many things gives them one by one, as an async iterable, so that they are never all in memory.
   */
  again?(id: string, care: Care): Again;
}

/**
 * Use it as the whole `pull`. The walk comes first, with everything new. What waits on the list is tried again after
 * it. A walk that takes many runs leaves a few tries to each of them. A walk that breaks off keeps nobody from their turn:
 * they are tried then, or first thing in the next run.
 */
export async function* careful(ctx: Ctx, cursor: Json, o: Careful): AsyncGenerator<Captured | Cursor> {
  const saved = (cursor ?? {}) as { at?: Json; care?: Json; open?: boolean; behind?: Behind };
  let at: Json = saved.at ?? null;
  /** The walk has not come to its end. */
  let open = saved.open === true;
  /** Where the walk stood when everything before it was stored. A walk may go on writing in `at`. */
  let sure = structuredClone({ at, open });
  const room = new NoRoom(structuredClone(saved.behind), () => sure.at, () => ctx.now().getTime());
  const care = new Care(ctx, saved.care ?? null, o, room);
  const behind = () => {
    room.settle();
    room.fit(at);
    return room.behind ? { behind: structuredClone(room.behind) as unknown as Json } : {};
  };
  // Read when it is saved, after the items: by then the list has what was missing in them.
  const place = (done?: boolean): Cursor => ({
    get cursor() {
      if (bytesOf(at) > WALK_BYTES) throw new Problem('setup', TOO_MUCH);
      sure = structuredClone({ at, open });
      return { at, care: care.place(), ...(open ? { open } : {}), ...behind() };
    },
    ...(done ? { done } : {}),
  });
  ctx.onBreak?.(
    () => ({ at: sure.at, care: care.asItIs(), ...(sure.open ? { open: true } : {}), ...behind() }),
    (item, result) => care.kept(item, result),
  );
  async function* again(done: boolean | undefined, most?: number): AsyncGenerator<Captured | Cursor> {
    if (o.again) for await (const x of care.again((id) => o.again!(id, care), most)) yield x === 'place' ? place(done) : x;
  }
  try {
    let first = false;
    if (care.urgent) {
      for await (const x of again(false, FIRST)) {
        first = true;
        yield x;
      }
    }
    let turn = open;
    // A walk that gives no place at all is at its end when it ends.
    let done: boolean | undefined = true;
    let steps = 0;
    /** Items since the last saved place. */
    let loose = false;
    const walk = o.walk(care, at)[Symbol.asyncIterator]();
    try {
      for (;;) {
        let r: IteratorResult<Captured | Cursor>;
        try {
          r = await walk.next();
        } catch (err) {
          // What was stored without a file until here has to stand on the list, whatever stopped the walk.
          if (loose) yield place();
          if (!isGeneral(err)) {
            try {
              yield* again(false);
            } catch {
              // What stopped the walk is what is told.
            }
          }
          throw err;
        }
        if (r.done) break;
        const x = r.value;
        if (!isCursor(x)) {
          care.works('item');
          loose = true;
          yield x;
          continue;
        }
        steps += 1;
        loose = false;
        at = x.cursor;
        done = x.done;
        open = !done;
        yield place(done);
        if (turn && !done) {
          turn = false;
          yield* again(false, TURN);
        }
      }
    } finally {
      await walk.return?.();
    }
    open = !done;
    // The tries before a walk without a place of its own were not the end. What it gave without a place behind it may
    // have left a file on the list.
    if (loose || (first && !steps)) yield place(done);
    // After the walk the places say what the walk said: tries that fail are no reason for the next run to start at once.
    yield* again(done);
    if (!open && room.due(care.roomyForRights) && care.roomy && ctx.timeLeft() > LEAVE) {
      // What stands on the list has its turn there.
      const item = (x: Captured): Captured | undefined => (room.passes(...care.idsOf(x)) || care.idsOf(x).some((id) => care.waits(id)) ? undefined : { ...x, completes: true });
      yield* walkBehind(ctx, room, { walk: (from) => o.walk(care, from), place: () => place(done), item, known: () => async () => false });
    }
    const whole = care.whole();
    if (whole) throw whole;
  } finally {
    care.tell();
  }
}
