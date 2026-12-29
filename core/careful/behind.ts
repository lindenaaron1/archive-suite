/**
 * A second walk behind the usual one. The list of files that are tried again has only so much room. When it is full,
 * nothing may wait for it: the item is stored without its file, and the usual walk goes on with what is new. The place
 * where that happened is kept. Once the list has room, a second walk goes on from there and asks for the files it finds
 * missing. So a full list holds up nothing, and no file is forgotten.
 *
 * Files that lack a right can wait for months. They get half of the list at most, so that a short fault of another file
 * always finds room. The second walk goes past those beyond it, and comes back to the first of them later.
 */
import { isCursor, Problem, type Captured, type Ctx, type Cursor, type Json } from '../contract.js';
import { markRanOut } from '../paging.js';
import { bytesOf, WALK_BYTES } from '../place.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** With less time left than this in a run, it goes on in the next one. */
const LEAVE = 90_000;
/** At its end it is walked for so long again: some services give things only in later runs. */
const STAYS = 2 * DAY;
/** When only files that lack a right found no room, they are asked for once there is room, and at the latest after so long. */
const WEEK = 7 * DAY;

export interface Behind {
  /** Where the second walk stands. */
  at: Json;
  /** So many files found no room until the second walk began. After that nobody knows how many are left. */
  files: number;
  begun?: true;
  /** Behind `at`, everything before the item with this number is asked for already. */
  from?: string;
  /** Since when it has been at its end, and when it is walked again. */
  ended?: number;
  next?: number;
  /** From here on, files that lack a right found no room. The second walk comes back to this place after its end. */
  back?: { at: Json };
  /** Behind `at` only such files are left. */
  rights?: true;
}

/** What a run knows about files that found no room. */
export class NoRoom {
  /** The second walk is at work. */
  walking = false;
  /** Something it gave out was new to the archive. */
  news = false;
  private order: string[] = [];
  private readonly without = new Set<string>();
  private from: string | undefined;
  /** The usual walk found no room since its last saved place, for the first time. */
  private fresh = false;
  private short = () => false;

  constructor(
    public behind: Behind | undefined,
    /** Where the usual walk stood when everything before it was stored. */
    private readonly sure: () => Json,
    private readonly now: () => number,
  ) {}

  /** The file of this one found no room on the list. `right`: only because it lacks a right, and their half is full. */
  add(id: string, right = false): void {
    if (this.walking && right) {
      this.behind!.back ??= { at: structuredClone(this.behind!.at) };
      return;
    }
    this.without.add(id);
    if (this.walking) return;
    if (!this.behind) {
      this.behind = { at: structuredClone(this.sure()), files: 0, ...(right ? this.onlyRights() : {}) };
      this.fresh = true;
    }
    const b = this.behind;
    b.files += 1;
    if (right) {
      if (!b.rights) b.back ??= { at: structuredClone(b.at) };
      return;
    }
    delete b.ended;
    delete b.next;
    delete b.rights;
  }

  /** One that lacks a right stood on the list and had to make room. Nobody knows any more where the walk gave it out. */
  putOff(): void {
    const b = (this.behind ??= { at: null, files: 0, ...this.onlyRights() });
    b.files += 1;
    if (!b.rights) b.back = { at: null };
    else {
      b.at = null;
      delete b.from;
      this.fresh = false;
    }
  }

  private onlyRights(): Pick<Behind, 'rights' | 'next'> {
    return { rights: true, next: this.now() + WEEK };
  }

  /** The places have the room of one, together with that of the usual walk. What doesn't fit begins at the beginning. */
  fit(usual: Json): void {
    const b = this.behind;
    if (!b) return;
    const room = WALK_BYTES - bytesOf(usual) - bytesOf(b.at);
    if (b.back && bytesOf(b.back.at) > room) b.back = { at: null };
    if (room < 0) b.at = null;
  }

  /** A walk comes to an item with these numbers. True: in the second one it isn't its turn, before the one to go on from and after the list is full. */
  passes(...ids: string[]): boolean {
    if (!this.walking) {
      this.order.push(...ids);
      return false;
    }
    // Full again: the rest of the page is for the next time.
    if (this.without.size) return true;
    if (this.from !== undefined && !ids.includes(this.from)) return true;
    this.from = undefined;
    this.order.push(...ids);
    if (!ids.length || !this.short()) return false;
    // The page takes longer than this run: the next one goes on from here.
    this.without.add(ids[0]);
    return true;
  }

  /** `forRights`: the list has room for files that lack a right. */
  due(forRights: boolean): boolean {
    const b = this.behind;
    return b !== undefined && ((b.next ?? 0) <= this.now() || (b.rights === true && forRights));
  }

  /** `short`: the run has little time left. */
  begin(short: () => boolean): void {
    this.short = short;
    this.behind!.begun = true;
    delete this.behind!.rights;
    delete this.behind!.next;
    this.walking = true;
    this.news = false;
    this.order = [];
    this.without.clear();
    this.from = this.behind?.from;
  }

  /** The place of the usual walk is saved now, and everything it gave out is stored. */
  settle(): void {
    if (this.walking) return;
    const from = this.order.find((id) => this.without.has(id));
    if (this.fresh && this.behind && from !== undefined) this.behind.from = from;
    this.fresh = false;
    this.order = [];
    this.without.clear();
  }

  /** Everything given out so far is stored, and the second walk stands here. False: the list is full again, and it goes on from the first one without room. */
  reached(at: Json): boolean {
    const b = this.behind!;
    const first = this.order.find((id) => this.without.has(id));
    if (first !== undefined) {
      b.from = first;
      return false;
    }
    if (this.from !== undefined) {
      // The one it was to go on from is no longer there.
      delete b.from;
      return false;
    }
    b.at = at;
    delete b.from;
    this.order = [];
    return true;
  }

  /** The second walk is at its end, and everything it gave out is stored. */
  atEnd(): void {
    const b = this.behind!;
    const now = this.now();
    if (this.news || b.ended === undefined) b.ended = now;
    b.next = now + HOUR;
    if (!b.back) {
      b.files = 0;
      delete b.begun;
    }
    if (now - b.ended < STAYS) return;
    this.behind = b.back && { at: b.back.at, files: 0, begun: true, ...this.onlyRights() };
  }

  /** More files are missing than stand on the list. How many isn't known for sure. */
  get more(): boolean {
    return this.behind !== undefined && (this.behind.ended === undefined || this.behind.back !== undefined);
  }

  tell(ctx: Ctx, list: string): void {
    const b = this.behind;
    if (!b || !this.more) return;
    const more = b.begun ? 'More files are' : b.files === 1 ? 'One more file is' : `${b.files} more files are`;
    const text = b.rights || b.ended !== undefined ? `${list} has no more room for files that lack a right. ${more} missing, and asked for again once the right is there.` : `${list} is full. ${more} missing, and asked for by themselves as soon as there is room.`;
    ctx.problemWith('Files that wait for room', new Problem('gone', `${text} Everything new is copied as usual.`));
  }
}

/** `place`: what is saved; it is read when the items given so far are stored. `item`: may leave one out. */
export async function* walkBehind(ctx: Ctx, room: NoRoom, o: { readonly walk: (cursor: Json) => AsyncIterable<Captured | Cursor>; readonly place: () => Cursor; readonly item: (x: Captured) => Captured | undefined; readonly known: (own: Ctx['known']) => Ctx['known'] }): AsyncGenerator<Captured | Cursor> {
  const b = room.behind!;
  const own = ctx.known;
  const now = () => ctx.now().getTime();
  let done: boolean | undefined = true;
  // What is in the archive without its file has to be looked at too.
  (ctx as { known: Ctx['known'] }).known = o.known(own);
  room.begin(() => ctx.timeLeft() < LEAVE);
  try {
    for await (const x of o.walk(structuredClone(b.at))) {
      if (!isCursor(x)) {
        const item = o.item(x);
        if (!item) continue;
        yield item;
        continue;
      }
      let on = true;
      done = x.done;
      yield {
        get cursor() {
          on = room.reached(x.cursor);
          return o.place().cursor;
        },
        done: o.place().done,
      };
      if (!on) return void delete b.ended;
      if (ctx.timeLeft() < LEAVE) return;
    }
    if (!done) return;
    yield {
      get cursor() {
        room.atEnd();
        return o.place().cursor;
      },
      done: o.place().done,
    };
  } catch (err) {
    // What was put on the list until here stays on it.
    yield o.place();
    if (!(err instanceof Problem) || ['key', 'limit', 'network', 'signature'].includes(err.kind)) throw err;
    // Its page mark ran out: it begins at the beginning. What is there already isn't stored again.
    if (markRanOut(err)) b.at = null;
    b.next = now() + DAY;
    ctx.problemWith('Files that wait for room', err);
    yield o.place();
  } finally {
    room.walking = false;
    (ctx as { known: Ctx['known'] }).known = own;
  }
}
