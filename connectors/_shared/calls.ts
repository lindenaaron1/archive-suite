/**
 * Calls with their recordings and transcripts. These parts often come later than the call, are refused for a single call,
 * or are gone. Here once for all phone services: a call is kept with what is there, and what is missing stands in the item
 * with its reason. Its number goes on a list in the saved place, later runs ask again for some days, and a new version has
 * what came. One file so never stops the calls behind it, and none is given up without a word. A file that lacks a right
 * waits for it, up to a year, on half of the list at most. If the list is full, a second walk asks for the rest once there
 * is room (core/careful/behind.ts).
 */
import { isCursor, Problem, type Attachment, type Bytes, type Captured, type Ctx, type Cursor, type Json } from '../../core/contract.js';
import { isGeneral } from '../../core/careful/care.js';
import { NoRoom, walkBehind, type Behind } from '../../core/careful/behind.js';
import { sturdy, WITHOUT_IT } from '../../core/careful/sturdy.js';
import { TOO_LARGE, TRIED_AGAIN } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import type { TimeWalk } from '../../core/paging.js';
import { timeStream, type Stream } from '../../core/many.js';
import { bytesOf, CARE_BYTES, TOO_MUCH, WALK_BYTES } from '../../core/place.js';

/** A recording or another file the service says it has. */
export interface Part {
  readonly name: string;
  readonly type?: string;
  /** The service's own number for it. */
  readonly key: string;
  /** Asks for it. A large file comes as a stream. */
  open(): Promise<Bytes>;
}

/** Why something can't be had, and for how many days it is asked for again. */
export interface Lacking {
  readonly reason: string;
  readonly again?: number;
  /** Because a right is missing. */
  readonly right?: boolean;
}

/** Something that belongs to the call and can't be had. */
export interface Missing extends Lacking {
  readonly name: string;
  /** The service is still working on it. */
  readonly soon?: boolean;
}

/** A new call that isn't finished yet is left for the next look, for this long. Calls are looked at again for twice as long. */
export const YOUNG = 60;
export const OVERLAP = 2 * YOUNG;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** So many days a file in trouble is asked for again, and one the service is still working on. */
const DAYS = 14;
export const DAYS_WORKING = 3;
/** So long a file is asked for that lacks a right: the person may give it at any time. */
const YEAR = 365 * DAY;
/** The first time after so long, then after twice as long each time, up to a day. */
const FIRST = 30 * MINUTE;
/** What was given up is told for so long, and so many by their names. */
const TELL = 3 * DAY;
const NAMES = 5;
/** So many files of one call are written down, with so much of their names. */
const MOST_NAMES = 8;
const NAME = 60;
/** So many are named beside a reason, which needs room too. */
const NAMES_WITH_REASON = 3;
/** So many are tried again before the place is saved, and so many in each run while the walk still has much to do. */
const GROUP = 5;
/** So many go before the walk when the runs before this one never came to their turn, or when the list is full. */
const BEFORE = 50;
/** With less time left than this in a run, nothing more is tried again. */
const LEAVE = 90_000;
/** Room on the list for what stands beside the entries. */
const BESIDE = 5000;
const LIST = CARE_BYTES - BESIDE;
/** Calls that lack a right take so much of it at most. The other half is for faults that pass. */
const RIGHTS = LIST / 2;
/** With less room than this for one more entry, the list counts as full. */
const ENTRY = 500;
const PART = 'Recordings and other files of calls';

/**
 * Whose fault is it, when one file can't be had? `probe` is a small question that the service answers as long as it works
 * at all and takes the key. If it does, the fault is this file's alone and comes back; if not, it is thrown and ends the
 * run. Here once for every connector, so that a single file never stops a connection.
 */
export function faultOf(ctx: Pick<Ctx, 'now'>, probe: () => Promise<unknown>): (err: unknown) => Promise<Problem> {
  let works = -Infinity;
  return async (err) => {
    if (!(err instanceof Problem) || err.kind === 'limit' || err.kind === 'signature') throw err;
    if (err.kind === 'gone' || err.more.code === TOO_LARGE) return err;
    // Many bad files one after the other don't each need a question.
    if (ctx.now().getTime() - works > MINUTE) {
      try {
        await probe();
      } catch (all) {
        // A service that takes the key and refuses only this one question still answers.
        const answers = all instanceof Problem && (['permission', 'gone', 'setup'].includes(all.kind) || (all.kind === 'service' && (all.more.status ?? 500) < 500));
        if (!answers) throw all;
      }
      works = ctx.now().getTime();
    }
    if (err.kind === 'key') return new Problem('permission', `The service refused this one file (${err.more.status ?? 401}), although it takes the key of the connection.`, { status: err.more.status });
    if (err.kind === 'network') return new Problem('service', err.message, { ...err.more, status: err.more.status ?? 502 });
    return err;
  };
}

/** The same around a question, for the files of `care`: a refusal or a silent server of one file is this file's trouble. */
export function oneFile(ctx: Pick<Ctx, 'now'>, probe: () => Promise<unknown>): <T>(get: () => Promise<T>) => Promise<T> {
  const fault = faultOf(ctx, probe);
  return async (get) => {
    try {
      return await get();
    } catch (err) {
      throw await fault(err);
    }
  };
}

interface Waiting {
  /** "the call of 2026-03-01 14:05 UTC", and the names of its files. */
  what: string;
  files: string[];
  /** Given up after this time, tried next at this time (milliseconds since 1970), tries so far. */
  until: number;
  next: number;
  tries: number;
  right?: true;
  /** Since when a right was missing for the first time. */
  since?: number;
  /** It has only the days of something the service is still working on. */
  short?: true;
  /** What the call was like besides its files. If that is still so, the next copy only adds a file. */
  like: string;
}
interface Saved {
  again?: Record<string, Waiting>;
  /** What the service said about the missing right. */
  right?: string;
  /** Given up: the first names, how many more calls, and when the last time. */
  lost?: { names: string[]; more: number; at: number };
}

export class Calls {
  private readonly saved: Saved;
  /** What was on the list when the run began. Only this is asked for again in this run. */
  private readonly atStart: ReadonlySet<string>;
  private readonly fault: (err: unknown) => Promise<Problem>;
  /** What this run found out about a number: there is still something to ask for, or these files are gone for good. */
  private readonly open = new Set<string>();
  private readonly gone = new Map<string, readonly string[]>();
  /** Asked for again in this run, and not yet known to be stored. */
  private readonly asked = new Set<string>();
  /** The archive itself. The second walk of `withCalls` changes `known` of the context. */
  private readonly isKnown: Ctx['known'];
  /** A right that this run found missing. */
  private refused: Problem | undefined;
  /** The list has something the saved place doesn't have yet. */
  private news = false;

  /** `probe`: a small question that the service answers as long as it works at all. `saved`: the list, see `withCalls`. */
  constructor(private readonly ctx: Ctx, probe: () => Promise<unknown>, saved: Json = null, private readonly room: NoRoom = new NoRoom(undefined, () => null, () => 0)) {
    this.isKnown = ctx.known.bind(ctx);
    this.fault = faultOf(ctx, probe);
    this.saved = structuredClone(saved ?? {}) as Saved;
    this.atStart = new Set(Object.keys(this.saved.again ?? {}));
    if (this.saved.lost && this.now - this.saved.lost.at > TELL) delete this.saved.lost;
  }

  private get now(): number {
    return this.ctx.now().getTime();
  }

  /**
   * The list, for the saved place. Read it when the items given so far are stored, as the runner does: a file can break off
   * until then, so only then it is known which of them are complete.
   */
  place(): Json {
    for (const id of this.asked) {
      if (!this.open.has(id)) this.close(id, this.gone.get(id) ?? []);
      else if (this.isLast(id)) this.close(id, this.saved.again?.[id]?.files ?? []);
    }
    this.asked.clear();
    return this.asItIs();
  }

  /** The list as it stands. What was asked for again in this run and isn't known to be stored stays on it. */
  asItIs(): Json {
    this.news = false;
    const { again, right, lost } = this.saved;
    const waits = Object.values(again ?? {});
    return structuredClone({ ...(waits.length ? { again } : {}), ...(right && waits.some((w) => w.right) ? { right } : {}), ...(lost ? { lost } : {}) }) as unknown as Json;
  }

  /** The waiting ones go before the walk: only their turn makes room, or the last runs broke off before it. */
  get urgent(): boolean {
    const list = this.saved.again ?? {};
    return this.full || Object.values(list).some((w) => this.now - w.next > DAY);
  }

  /** What stands on the list for calls that lack a right, and for the others. */
  private size(): { readonly rights: number; readonly others: number } {
    const all = Object.entries(this.saved.again ?? {});
    const of = (right: boolean) => bytesOf(Object.fromEntries(all.filter(([, w]) => (w.right === true) === right)));
    return { rights: of(true), others: of(false) };
  }

  /** Of the list, as others see it that need room: calls that lack a right count for their half at most. */
  private taken(): number {
    const { rights, others } = this.size();
    return others + Math.min(rights, RIGHTS);
  }

  private get full(): boolean {
    return this.taken() > LIST - ENTRY;
  }

  private get fullOfRights(): boolean {
    return this.size().rights > RIGHTS - ENTRY;
  }

  /** A second walk may put its files on the list. */
  get roomy(): boolean {
    return this.taken() < 0.75 * LIST;
  }

  /** The same for files that lack a right. */
  get roomyForRights(): boolean {
    return this.size().rights < 0.75 * RIGHTS;
  }

  /**
   * So many bytes more fit. A right that was lost later can leave more than half of the list to calls that lack it.
   * Those that are too many then make room, and the second walk finds them again.
   */
  private makeRoom(needs: number, right: boolean): boolean {
    let { rights, others } = this.size();
    if (right) return rights + needs <= RIGHTS && rights + others + needs <= LIST;
    const last = Object.entries(this.saved.again ?? {}).filter(([, w]) => w.right).sort((a, b) => a[1].next - b[1].next);
    while (last.length && rights > RIGHTS && rights + others + needs > LIST) {
      const [out, w] = last.pop()!;
      delete this.saved.again![out];
      rights -= bytesOf({ [out]: w });
      this.room.putOff();
    }
    return rights + others + needs <= LIST;
  }

  /** It is asked for the last time in this run. */
  private isLast(id: string): boolean {
    return this.asked.has(id) && this.now >= (this.saved.again?.[id]?.until ?? Infinity);
  }

  /** Something was put on the list since the place was read. */
  get changed(): boolean {
    return this.news;
  }

  /**
   * Asks for something that belongs to one call. A fault with only this one gives its reason, so that it doesn't hold up
   * everything behind it. A fault of the whole service ends the run. Give what comes back on as a part of `item`.
   */
  async attempt<T>(get: () => Promise<T>): Promise<{ readonly value: T } | Lacking> {
    try {
      return { value: await get() };
    } catch (err) {
      return this.lacking(err);
    }
  }

  /** What an error says about this one thing. Throws what concerns the whole service. */
  private async lacking(err: unknown): Promise<Lacking> {
    const p = await this.fault(err);
    const reason = p.message.replace(/ It is fetched again by itself\.$/, '');
    if (p.more.code === TRIED_AGAIN) return { reason, again: DAYS_WORKING };
    if (p.kind === 'gone' || p.more.code === TOO_LARGE) return { reason };
    if (p.kind !== 'permission') return { reason, again: DAYS };
    this.refused = p;
    this.saved.right = p.message.slice(0, 300);
    return { reason, again: DAYS, right: true };
  }

  /** Puts a call on the list. If it is full, the second walk of `withCalls` asks for the files once there is room. */
  private remember(id: string, what: string, lacking: readonly Missing[], like: string): void {
    const list = (this.saved.again ??= {});
    const right = lacking.some((m) => m.right);
    const files = lacking.slice(0, MOST_NAMES).map((m) => m.name.slice(0, NAME));
    this.open.add(id);
    const days = Math.max(...lacking.map((m) => m.again ?? 0));
    let w = list[id];
    if (!w) {
      w = { what, files, like, until: this.now + days * DAY, next: this.now + FIRST, tries: 0, ...(days > DAYS_WORKING ? {} : { short: true }) };
      const only = lacking.every((m) => m.right);
      if (!this.makeRoom(bytesOf({ [id]: w }), only)) return this.room.add(id, only);
      list[id] = w;
      this.news = true;
    }
    if (right) {
      w.since ??= this.now;
      w.until = w.since + YEAR;
    } else if (w.right || (w.short && days > DAYS_WORKING)) w.until = Math.min(this.now + days * DAY, (w.since ?? this.now) + YEAR);
    if (right) w.right = true;
    else delete w.right;
    if (days > DAYS_WORKING) delete w.short;
    w.files = files;
    w.like = like;
  }

  /** Asks for this again without an item, when it isn't known yet if there is anything to keep. */
  later(id: string, call: Pick<Captured, 'kind' | 'sentAt'>, lacking: Missing): void {
    if (!this.room.passes(id)) this.remember(id, whatIs(call), [lacking], '');
  }

  /** Off the list. `files`: those that never came. */
  private close(id: string, files: readonly string[]): void {
    const w = this.saved.again?.[id];
    if (!w) return;
    delete this.saved.again![id];
    if (files.length) this.lose(files, w.what);
  }

  private lose(files: readonly string[], what: string): void {
    const lost = (this.saved.lost ??= { names: [], more: 0, at: 0 });
    if (lost.names.length < NAMES) lost.names.push(`${files.join(', ')} of ${what}`);
    else lost.more += 1;
    lost.at = this.now;
  }

  /**
   * One call with its parts. Undefined: known already, or too new to be complete. `state`: what makes another version of
   * the call besides its parts, such as its result and its length. `at`: the time by which the service lists it, if that
   * isn't its beginning. `id`: the number by which `again` of `withCalls` finds it, if that isn't its `sourceId`.
   */
  async item(call: Omit<Captured, 'version' | 'attachments'>, state: object, parts: ReadonlyArray<Part | Missing>, at = call.sentAt, id = call.sourceId): Promise<Captured | undefined> {
    const there = parts.filter((p): p is Part => 'open' in p);
    const missing: Missing[] = parts.filter((p): p is Missing => !('open' in p));
    if (missing.some((m) => m.soon) && this.now - Date.parse(at ?? '') < YOUNG * MINUTE) {
      if (this.saved.again?.[id]) this.open.add(id);
      return undefined;
    }
    if (this.room.passes(id)) return undefined;
    const known = (version?: string) => this.isKnown({ account: call.account, sourceId: call.sourceId, version });
    const version = (files: readonly Part[], without: readonly Missing[]) => versionOf({ state, files: files.map((f) => f.key).sort(), without: without.map((m) => m.name).sort() });
    const like = versionOf({ state }).slice(0, 8);
    const full = version(there, missing);
    const knownFull = await known(full);
    const waits = this.saved.again?.[id];
    // It is in the archive without some of its files, and its turn on the list or with the second walk comes. A page that is
    // read once more goes on quickly so.
    const storedWithout = async (lacks: readonly Part[]): Promise<boolean> => lacks.length > 0 && known(version(there.filter((p) => !lacks.includes(p)), [...missing, ...lacks.map((p) => ({ name: p.name, reason: '' }))]));
    if (waits && !this.asked.has(id) && (await storedWithout(there.filter((p) => waits.files.includes(p.name.slice(0, NAME)))))) return undefined;
    if (!waits && !knownFull && this.room.behind && !this.room.walking && (this.full || this.fullOfRights)) {
      if (await storedWithout(there)) return undefined;
      if (there.length > 1) for (const p of there.slice(0, MOST_NAMES)) if (await storedWithout([p])) return undefined;
    }
    /** Stored before without one of its files, and otherwise the same: this copy only adds what came. */
    const adds = waits ? waits.like === like : this.room.walking && (await known());
    const got: Array<{ part: Part; data: Bytes }> = [];
    /** Files that couldn't be opened, and later those too that broke off in the middle. */
    const refused: Missing[] = [];
    const letGo = () => got.forEach((g) => drop(g.data));
    try {
      for (const part of knownFull ? [] : there) {
        const r = await this.attempt(() => part.open());
        if ('value' in r) got.push({ part, data: r.value });
        else refused.push({ name: part.name, ...r });
      }
      const all = [...missing, ...refused];
      const lacking = all.filter((m) => m.again);
      const names = [...(waits?.files ?? []), ...refused.map((m) => m.name)];
      if (lacking.length) this.remember(id, whatIs(call), lacking, like);
      else this.gone.set(id, all.map((m) => m.name).filter((name) => names.includes(name)));
    } catch (err) {
      letGo();
      throw err;
    }
    const broken = new Map<Part, Missing>();
    /** Without what broke off it is another version. The whole one is stored when that comes. */
    const now = () => version(got.map((g) => g.part).filter((p) => !broken.has(p)), [...missing, ...refused, ...broken.values()]);
    if (knownFull || (now() !== full && (await known(now())))) {
      letGo();
      return undefined;
    }
    const without = (m: Missing): Problem => {
      const w = this.saved.again?.[id];
      const until = w && new Date(w.until).toISOString().slice(0, 10);
      if (!m.again || this.isLast(id)) return new Problem('gone', m.reason);
      if (!until) return new Problem('gone', `${m.reason} The list of files that are asked for again is full. It is asked for again as soon as there is room.`);
      return new Problem('gone', `${m.reason} ${m.right ? `It is asked for again once a day until ${until}, and comes by itself once the right is there.` : `It is asked for again until ${until}.`}`);
    };
    const fileOf = ({ part, data }: { part: Part; data: Bytes }): Attachment => {
      let first: Bytes | undefined = data;
      /** Throws what concerns the whole service. */
      const miss = async (err: unknown): Promise<void> => {
        const m: Missing = { name: part.name, ...(await this.lacking(err)) };
        broken.set(part, m);
        const lacking = [...missing, ...refused, ...broken.values()].filter((x) => x.again);
        if (m.again) this.remember(id, whatIs(call), lacking, like);
        else this.gone.set(id, [...(this.gone.get(id) ?? []), part.name]);
        // The item is begun once more, without this file.
        throw new Problem('network', 'The connection broke off while a file was being fetched. It is fetched again by itself.', { code: WITHOUT_IT });
      };
      return {
        name: part.name,
        type: part.type,
        data: async () => {
          const missed = broken.get(part);
          if (missed) throw without(missed);
          let file: Bytes;
          try {
            // Opened once already. If it has to be read a second time, it is asked for anew.
            file = await sturdy(async () => {
              const is = first ?? (await part.open());
              if (!(is instanceof Uint8Array)) first = undefined;
              return is;
            }, undefined, this.ctx);
          } catch (err) {
            return miss(err) as never;
          }
          if (file instanceof Uint8Array) return file;
          return (async function* () {
            try {
              yield* file as AsyncIterable<Uint8Array>;
            } catch (err) {
              await miss(err);
            }
          })();
        },
      };
    };
    return {
      ...call,
      get version() {
        return now();
      },
      ...(adds ? { completes: 'before' as const } : {}),
      attachments: [...got.map(fileOf), ...[...missing, ...refused].map((m): Attachment => ({ name: m.name, data: async () => Promise.reject(without(m)) }))],
    };
  }

  /**
   * Asks again for what is due, the longest waiting first, and gives a place to go on from now and then. `most`: no more
   * than so many in this run.
   */
  async *again(get: (id: string) => Promise<Captured | readonly Captured[] | undefined>, most = Infinity): AsyncGenerator<Captured | 'place'> {
    const start = this.now;
    const due = Object.entries(this.saved.again ?? {})
      .filter(([id, w]) => this.atStart.has(id) && w.next <= start)
      .sort((a, b) => a[1].next - b[1].next)
      .slice(0, most);
    for (let i = 0; i < due.length; i += GROUP) {
      if (this.ctx.timeLeft() < LEAVE) return;
      const group = due.slice(i, i + GROUP);
      // Written down as tried before it is tried. What breaks a run off is so never the first thing the next run does.
      for (const [, w] of group) {
        w.tries += 1;
        w.next = this.now + Math.min(DAY, FIRST * 2 ** w.tries);
      }
      yield 'place';
      for (const [id, w] of group) {
        if (this.ctx.timeLeft() < LEAVE) break;
        this.open.delete(id);
        this.gone.delete(id);
        this.asked.add(id);
        const files = w.files;
        try {
          const got = await get(id);
          for (const item of got === undefined ? [] : 'sourceId' in got ? [got] : got) yield item;
        } catch (err) {
          const p = await this.fault(err);
          if (p.kind === 'gone' && p.more.code !== TRIED_AGAIN) this.gone.set(id, files);
          else this.open.add(id);
        }
      }
      yield 'place';
    }
  }

  /** Says what waits for a right, and by name what was given up. Once in a run, at its end. */
  tell(): void {
    const rights = Object.values(this.saved.again ?? {}).filter((w) => w.right);
    if (rights.length) {
      const files = rights.reduce((n, w) => n + w.files.length, 0);
      const names = rights.slice(0, NAMES_WITH_REASON).map((w) => `${w.files.join(', ').slice(0, 2 * NAME)} of ${w.what}`);
      if (rights.length > names.length) names.push(`and files of ${rights.length - names.length} more`);
      this.ctx.problemWith(PART, new Problem('permission', `${this.room.more ? 'At least ' : ''}${files === 1 ? `${this.room.more ? 'one' : 'One'} file is` : `${files} files are`} missing, and fetched by itself once the right is there: ${names.join('; ')}. ${this.saved.right ?? ''}`.trim()));
    } else if (this.refused) this.ctx.problemWith(PART, this.refused);
    this.room.tell(this.ctx, 'The list of files that are asked for again');
    const lost = this.saved.lost;
    if (!lost) return;
    this.ctx.problemWith('Files that were given up', new Problem('gone', `Not asked for any more, because it couldn't be fetched: ${lost.names.join('; ')}${lost.more ? `; and files of ${lost.more} more` : ''}. The rest of each one is in the archive, and says what is missing.`));
  }
}

const whatIs = (call: Pick<Captured, 'kind' | 'sentAt'>): string => {
  const at = new Date(call.sentAt ?? '');
  return `the ${call.kind === 'call' || call.kind === 'recording' ? call.kind : 'message'}${Number.isNaN(at.getTime()) ? '' : ` of ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`}`;
};

export interface WithCalls {
  /** A small question that the service answers as long as it works at all. */
  probe(): Promise<unknown>;
  /** Like `pull` of a connector, with a place of its own. */
  walk(calls: Calls, cursor: Json): AsyncIterable<Captured | Cursor>;
  /** What has this number, as it is now, by way of `calls.item`. A Problem `gone` if the service no longer has it. */
  again(id: string, calls: Calls): Promise<Captured | readonly Captured[] | undefined>;
}

/**
 * Use it as the whole `pull`. The walk comes first, with everything new; what waits on the list is asked for again after
 * it. A walk that takes many runs leaves a few tries to each of them.
 */
export async function* withCalls(ctx: Ctx, cursor: Json, o: WithCalls): AsyncGenerator<Captured | Cursor> {
  const saved = (cursor ?? {}) as { at?: Json; files?: Json; open?: boolean; behind?: Behind };
  let at: Json = saved.at ?? null;
  let done: boolean | undefined;
  /** Where the walk stood when everything before it was stored. */
  let sure = structuredClone({ at, open: saved.open === true });
  const room = new NoRoom(structuredClone(saved.behind), () => sure.at, () => ctx.now().getTime());
  const calls = new Calls(ctx, () => o.probe(), saved.files ?? null, room);
  const behind = () => {
    room.settle();
    room.fit(at);
    return room.behind ? { behind: structuredClone(room.behind) as unknown as Json } : {};
  };
  // Read when it is saved, after the items: by then the list has what was missing in them.
  const place = (end: boolean | undefined): Cursor => ({
    get cursor() {
      if (bytesOf(at) > WALK_BYTES) throw new Problem('setup', TOO_MUCH);
      sure = structuredClone({ at, open: !done });
      return { at, files: calls.place(), ...(done ? {} : { open: true }), ...behind() };
    },
    ...(end ? { done: end } : {}),
  });
  ctx.onBreak?.(() => ({ at: sure.at, files: calls.asItIs(), ...(sure.open ? { open: true } : {}), ...behind() }), (_item, result) => {
    if (room.walking && result === 'stored') room.news = true;
  });
  async function* again(end: boolean | undefined, most?: number): AsyncGenerator<Captured | Cursor> {
    for await (const x of calls.again((id) => o.again(id, calls), most)) yield x === 'place' ? place(end) : x;
  }
  try {
    let turn = saved.open === true;
    /** Items since the last saved place. */
    let loose = false;
    if (calls.urgent) yield* again(false, BEFORE);
    try {
      for await (const x of o.walk(calls, at)) {
        if (!isCursor(x)) {
          // On the list before the item is stored: some connectors pass over what is known.
          if (calls.changed) yield place(false);
          loose = true;
          yield x;
          continue;
        }
        loose = false;
        at = x.cursor;
        done = x.done;
        yield place(done);
        if (turn && !done) {
          turn = false;
          yield* again(false, GROUP);
        }
      }
    } catch (err) {
      // A file of what was given out until here may have broken off. It has to stand on the list, whatever stopped the walk.
      if (loose || calls.changed) yield place(false);
      if (!isGeneral(err)) {
        try {
          yield* again(false);
        } catch {
          // What stopped the walk is what is told.
        }
      }
      throw err;
    }
    yield* again(done);
    if (done && room.due(calls.roomyForRights) && calls.roomy && ctx.timeLeft() > LEAVE) {
      yield* walkBehind(ctx, room, { walk: (from) => o.walk(calls, from), place: () => place(done), item: (x) => x, known: (own) => async (x) => x.version !== undefined && own(x) });
    }
  } finally {
    calls.tell();
  }
}

/**
 * The answer of a service as JSON, with the file addresses in the fields `names` cut off at the "?". What stands behind
 * it is a proof that opens the file for a while without any sign-in, and has no place in the archive.
 */
export const withoutProof = (answer: unknown, names: RegExp): string => JSON.stringify(answer, (key, value: unknown) => (names.test(key) && typeof value === 'string' ? value.split('?')[0] : value));

/** Finds one entry again in a list that can only be asked by time. Use it in `again` of `withCalls`. */
export async function foundAt<T>(page: TimeWalk<T>['page'], time: string, is: (x: T) => boolean): Promise<T> {
  const [from, to] = [-1000, 1000].map((ms) => new Date(Date.parse(time) + ms).toISOString());
  for (let next: string | undefined; ; ) {
    const r = await page({ from, to, next });
    const x = r.items.find(is);
    if (x) return x;
    if (r.next === undefined) throw new Problem('gone', 'The service no longer has this in its list.');
    next = r.next;
  }
}

/** So long a file of a text is waited for when its server has a fault. After it the words are kept without it. */
const PATIENCE = 3 * 3_600_000;

/**
 * A file of a text that came by webhook. The service sends a text only once, so a file that can't be had never keeps its
 * words out: any refusal says so in the item, and a fault of the server is waited out for some hours. `since`: when the
 * text arrived.
 */
export async function fileOfText<T>(ctx: Ctx, since: string | undefined, get: () => Promise<T>): Promise<T> {
  try {
    return await get();
  } catch (err) {
    if (!(err instanceof Problem) || err.kind === 'limit') throw err;
    const fault = err.kind === 'network' || (err.more.status ?? 0) >= 500;
    if (fault && ctx.now().getTime() - Date.parse(since ?? '') < PATIENCE) throw err;
    throw new Problem('gone', `This file couldn't be fetched. ${err.message}`);
  }
}

/**
 * `fileOfText` for a file that is read as a stream: one that breaks off in the middle each time is waited for just as
 * long, and then said to be missing.
 */
export function streamOfText(ctx: Ctx, since: string | undefined, open: () => Promise<Bytes>): () => Promise<Bytes> {
  let missing: unknown;
  const given = async (err: unknown): Promise<unknown> => fileOfText(ctx, since, () => Promise.reject(err)).catch((e: unknown) => e);
  return async () => {
    if (missing) throw missing;
    const file = await fileOfText(ctx, since, () => sturdy(open, undefined, ctx));
    if (file instanceof Uint8Array) return file;
    return (async function* () {
      try {
        yield* file;
      } catch (err) {
        const is = await given(err);
        if (!(is instanceof Problem) || is.kind !== 'gone') throw is;
        missing = is;
        // The item is begun once more, without this file.
        throw new Problem('network', 'The connection broke off while a file was being fetched. It is fetched again by itself.', { code: WITHOUT_IT });
      }
    })();
  };
}

/** Lets go of an answer that isn't needed after all. */
function drop(data: Bytes): void {
  const body = data as { cancel?: () => Promise<void> };
  if (typeof body.cancel === 'function') body.cancel().catch(() => undefined);
}

/**
 * Looks at everything once more after `hours`, because a long call ends late and transcripts take their time. Put it
 * beside the stream with the same walk; what hasn't changed isn't stored twice. It asks only every `every` hours.
 */
export function againStream<T>(ctx: Ctx, key: string, name: string, walk: TimeWalk<T>, hours = 24, every = 6): Stream {
  const since = ctx.since ? new Date(ctx.since).toISOString() : '';
  const back = (t: string) => earlier(t, hours, every);
  return timeStream(ctx, key, name, {
    ...walk,
    // Only from the first run on; older ones are complete when they are copied.
    earliest: ctx.now().toISOString(),
    page: async (r) => {
      const [from, to] = [back(r.from), back(r.to)];
      if (to <= since || from >= to) return { items: [] };
      return walk.page({ from: from < since ? since : from, to, next: r.next });
    },
  });
}

/**
 * For services that are asked in one way for new and changed ones, and in another way for older ones: this stream copies
 * the older ones. Everything since its first run is left to the stream beside it.
 */
export function olderStream<T>(ctx: Ctx, key: string, name: string, walk: TimeWalk<T>): Stream {
  const started = ctx.now().getTime();
  let first = true;
  const s = timeStream(ctx, key, name, { ...walk, overlapMinutes: 0, page: async (r) => (first || Date.parse(r.to) < started ? walk.page(r) : { items: [] }) });
  return {
    ...s,
    walk: (cursor, older) => {
      first = cursor === null;
      return s.walk(cursor, older);
    },
  };
}

/** So many hours before `t`, and down to the last full step of `every` hours. */
export function earlier(t: string, hours: number, every: number): string {
  const step = every * 3_600_000;
  return new Date(Math.floor((Date.parse(t) - hours * 3_600_000) / step) * step).toISOString();
}

/**
 * For services that count pages: goes on from the time of the last entry instead of counting, so that something deleted
 * in between doesn't move another entry out of sight. Needs a list in order of time, by default with the oldest first.
 * Use it as `page` of a time walk.
 */
export function fromLast<T>(
  timeOf: (item: T) => string | undefined,
  ask: (r: { readonly from: string; readonly to: string; readonly page: number }) => Promise<{ readonly items: readonly T[]; readonly more: boolean }>,
  first: 'oldest' | 'newest' = 'oldest',
): TimeWalk<T>['page'] {
  const up = first === 'oldest';
  return async ({ from, to, next }) => {
    const [edge, page] = next === undefined ? [up ? from : to, 1] : (JSON.parse(next) as [string, number]);
    const { items, more } = await ask({ ...(up ? { from: edge, to } : { from, to: edge }), page });
    const times = items.map(timeOf).filter((t): t is string => Boolean(t));
    if (!more || !items.length) return { items };
    const last = times.reduce((a, b) => (a > b === up ? a : b), edge);
    return { items, next: JSON.stringify(last === edge ? [edge, page + 1] : [last, 1]) };
  };
}

/** "3:05", "1:02:03" */
export const clock = (seconds: number): string => {
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), Math.floor(seconds % 60)];
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s).padStart(2, '0')}`;
};

/** "Incoming call, 3:05, missed" */
export function callTitle(direction: 'in' | 'out' | 'internal' | undefined, seconds?: number, result?: string): string {
  const way = direction === 'in' ? 'Incoming call' : direction === 'out' ? 'Outgoing call' : direction === 'internal' ? 'Internal call' : 'Call';
  return [way, seconds ? clock(seconds) : '', result ? result.replace(/[-_]/g, ' ') : ''].filter(Boolean).join(', ');
}

/** "+1 555-555-0100" and "15555550100" become "+15555550100". Short numbers and words such as "anonymous" stay. */
export function phone(n: string | number | null | undefined): string | undefined {
  if (n === null || n === undefined || n === '') return undefined;
  const bare = String(n).replace(/[\s().-]/g, '');
  return /^\+?\d+$/.test(bare) ? (bare.length > 10 && !bare.startsWith('+') ? `+${bare}` : bare) : String(n);
}

/** What was said, one line for each turn: "Pat: Hello." */
export function spoken(lines: ReadonlyArray<{ readonly who?: string; readonly text?: string }>): string {
  const out: string[] = [];
  let last: string | undefined;
  for (const { who, text } of lines) {
    const words = (text ?? '').trim();
    if (!words) continue;
    if (out.length && who === last) out[out.length - 1] += ` ${words}`;
    else out.push(who ? `${who}: ${words}` : words);
    last = who;
  }
  return out.join('\n');
}

const ENDINGS: Readonly<Record<string, string>> = {
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/amr': 'amr', 'audio/3gpp': '3gp', 'audio/aac': 'aac',
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic', 'image/svg+xml': 'svg', 'video/mp4': 'mp4', 'video/3gpp': '3gp', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'application/pdf': 'pdf', 'text/vcard': 'vcf', 'text/x-vcard': 'vcf', 'text/calendar': 'ics', 'text/plain': 'txt', 'text/csv': 'csv', 'application/zip': 'zip',
};
/** "image/jpeg" gives "jpg". */
export const endingOf = (type: string | null | undefined, other = 'bin'): string => ENDINGS[(type ?? '').split(';')[0].trim().toLowerCase()] ?? other;

/** Is this really a web page, such as a sign-in page? */
export const aPage = (start: Uint8Array): boolean => /^<(!doctype html|html|head|\?xml)/i.test(Buffer.from(start.subarray(0, 200)).toString('latin1').trimStart());

/** A sound or picture that is really a web page isn't kept as if it were the file. */
export async function notAPage(file: AsyncIterable<Uint8Array>): Promise<AsyncIterable<Uint8Array>> {
  const it = file[Symbol.asyncIterator]();
  const first = await it.next();
  if (!first.done && aPage(first.value)) {
    await it.return?.();
    throw new Problem('permission', 'The service sent a web page instead of the file. The key may have no right to it.');
  }
  return (async function* () {
    if (!first.done) yield first.value;
    for (;;) {
      const r = await it.next();
      if (r.done) return;
      yield r.value;
    }
  })();
}
