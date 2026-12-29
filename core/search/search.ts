/**
 * Answers a search over the files of the index.
 *
 * The index of a large archive has hundreds of files of 64 MB, more than a function in AWS can fetch while somebody waits
 * (estimated: 78 MB a second for 29 seconds; it was never measured in AWS). Four ways were compared. A search server that always runs answers at once and
 * costs more a month than all the rest of the archive. Reading only the needed pages of each file would be quickest for
 * rare words, but the SQLite of Node can't read from S3. Many functions at once need more of them than a new AWS account
 * may run. So: the list of files says what is in each one (numbers.ts), a search opens only the files it needs, newest
 * first, and stops when the page is full. When the time of a request is over it says how far it came, and the next request
 * goes on there. That costs nothing while nobody searches. Full files are packed, which halves the way.
 */
import { Problem } from '../contract.js';
import { logError } from '../context.js';
import { sha256, stableJson } from '../ids.js';
import type { Deps } from '../store/types.js';
import { Copies, TimeUp } from './copies.js';
import { ListLost, makingNew, readManifest, whatWaits, type ItemPlace, type Making, type Manifest, type SegmentInfo } from './indexer.js';
import { known, mayHold, nextIn, numbersOf, type Numbers } from './numbers.js';
import { notUsed, readPerson, readQuery } from './query.js';
import type { Chosen, Filters, Hit, Segment } from './segment.js';
import { diskFull } from './temporary.js';

export type Order = 'newest' | 'oldest' | 'best';

export interface SearchAnswer {
  readonly items: readonly Hit[];
  /** How many there are. With `atLeast`: so many were found so far, and not everything was looked through for this page. */
  readonly total: number;
  readonly atLeast?: true;
  /** Send it back as `after` for the next page, also after `stopped`. Missing: this was all. */
  readonly next?: string;
  /**
   * The time of one request was over before the page was full: more can lie in what wasn't looked through yet, also if
   * `items` is empty. `reached`: everything newer than this was looked through (with "oldest": everything older).
   * `read` of `of` files of the index are done.
   */
  readonly stopped?: { readonly reached?: string; readonly read: number; readonly of: number };
  /** The search is being made new, or that broke off, and it doesn't hold the whole archive. What isn't found can be there all the same. */
  readonly part?: true;
  /** Parts of the search that couldn't be used, how far it came, and what it doesn't hold, as sentences. */
  readonly notes: readonly string[];
  /** When the index was last brought up to date, and whether newer items still wait. */
  readonly indexedAt?: string;
  readonly waiting: boolean;
}

export interface Counts {
  readonly total: number;
  /** Not everything is counted yet: the index is being made new, or was made by an earlier version and is being completed. */
  readonly atLeast?: true;
  readonly earliest?: string;
  readonly latest?: string;
  /** The day of the earliest and of the latest item, if only its day is known. */
  readonly earliestDay?: string;
  readonly latestDay?: string;
  readonly withUnread: number;
  readonly services: ReadonlyArray<{ readonly connector: string; readonly service: string; readonly count: number; readonly accounts: ReadonlyArray<{ readonly account: string; readonly count: number }> }>;
}

const DEEPEST = 10_000;
/** After this no further file is begun. */
const TIME = 12_000;
/** And here a file that is on its way is given up. The function that answers the page has 29 seconds. */
const LAST = 22_000;
/** Files fetched at the same time. The first one comes alone, for most pages it is enough. */
const TOGETHER = 4;
/** What one ZIP or one check can take: so many items, and so much of the index to look through in the 15 minutes of a run. */
const MOST_ITEMS = 1_000_000;
const MOST_READ = 30 * 1024 ** 3;

const nothingIn = (f: Filters): boolean => !!(f.q?.trim() && readQuery(f.q).empty) || !!(f.person?.trim() && readPerson(f.person).empty);

/** A file of the index and its place in the list. A file keeps its place until the index is made new. */
interface Look {
  readonly n: number;
  readonly info: SegmentInfo;
}

export class Searcher {
  private readonly copies: Copies;
  private manifest?: Manifest;
  /** Numbers of files that have none in the list, once they were opened. */
  private readonly learned = new Map<string, Numbers>();
  constructor(private readonly deps: Pick<Deps, 'index' | 'table'> & Partial<Pick<Deps, 'log'>>, private readonly limits: { readonly time: number; readonly last: number; readonly deepest?: number } = { time: TIME, last: LAST }) {
    this.copies = new Copies(deps.index);
  }

  private async list(): Promise<{ all: Look[]; lastAt?: string; making?: Making }> {
    const m = await readManifest(this.deps, this.manifest).catch(async (err: unknown) => {
      throw await this.told(err);
    });
    this.manifest = m;
    const keys = new Set(m.segments.map((s) => s.key));
    this.copies.keepOnly(keys);
    for (const key of this.learned.keys()) if (!keys.has(key)) this.learned.delete(key);
    return { all: m.segments.map((info, n) => ({ n, info: info.numbers ? info : { ...info, numbers: this.learned.get(info.key) } })), lastAt: m.lastAt, making: await makingNew(this.deps, m) };
  }

  /** A damaged or lost file of the index stays so until the index is made new, and the person has to know that. */
  private async told(err: unknown, key?: string): Promise<unknown> {
    if (err instanceof Problem) return err;
    const { code, errcode } = err as { code?: string; errcode?: number };
    if (code === 'ENOSPC') return diskFull();
    // 1: a table is missing. 11: damaged. 26: no database. Others, like a full disk, say nothing about the file.
    const spoilt = err instanceof ListLost || err instanceof SyntaxError || code?.startsWith('Z_') || (code === 'ERR_SQLITE_ERROR' && [1, 11, 26].includes((errcode ?? 0) & 255));
    if (!spoilt && (!key || (await this.deps.index.head(key).catch(() => null)) !== undefined)) return err;
    if (key) this.copies.throwAway(key);
    this.deps.log?.({ event: 'search-file', key, ...logError(err) });
    const making = await makingNew(this.deps, await this.deps.table.get<Pick<Manifest, 'making' | 'walked'>>('INDEX', 'MANIFEST') ?? {});
    return new Problem('setup', `A file of the search is damaged or gone. The archive itself is not touched. ${making && !making.stopped ? 'The search is being made new already and answers again when that is done.' : 'Choose Settings, then Make the search new.'}`);
  }

  /** Works on the files in this order, some at the same time, until it is `enough` or the time is up. Gives those it worked on. */
  private async each<L extends Look>(list: readonly L[], until: { readonly begin: number; readonly end: number }, enough: (next: L) => boolean, work: (s: Segment, l: L) => void): Promise<Set<L>> {
    const done = new Set<L>();
    const running = new Set<Promise<void>>();
    const faults: unknown[] = [];
    let next = 0;
    for (let width = 1; ; width = Math.min(width + 1, TOGETHER)) {
      while (next < list.length && running.size < width && !faults.length && !enough(list[next]) && (Date.now() < until.begin || !next)) {
        const l = list[next++];
        const p: Promise<void> = this.copies
          .use(l.info, until.end, (s) => {
            // It came at the last moment, and another one is done: this one is for the next request.
            if (done.size && Date.now() > until.end) throw new TimeUp();
            if (!l.info.numbers) this.learned.set(l.info.key, numbersOf(s));
            work(s, l);
            done.add(l);
          })
          .catch(async (err: unknown) => {
            if (!(err instanceof TimeUp)) faults.push(await this.told(err, l.info.key));
          })
          .finally(() => running.delete(p));
        running.add(p);
      }
      if (!running.size) break;
      await Promise.race(running);
    }
    if (faults.length) throw faults[0];
    if (!done.size && next) throw new Problem('network', 'The search can\'t read its files at the moment. Try again in a minute.');
    return done;
  }

  async search(f: Filters, o: { readonly order?: Order; readonly after?: string; readonly limit?: number; readonly timeZone?: string } = {}): Promise<SearchAnswer> {
    const until = { begin: Date.now() + this.limits.time, end: Date.now() + this.limits.last };
    const limit = Math.min(Math.max(o.limit ?? 50, 1), 200);
    const notes = notUsed(f.q ?? '', f.person);
    const order: Order = o.order === 'best' && !f.q?.trim() ? 'newest' : (o.order ?? 'newest');
    const { items: waiting, pictures } = await whatWaits(this.deps, f);
    if (pictures) notes.push('Words in some pictures are still being read. The search finds them when that is done.');
    const { all, lastAt, making } = await this.list();
    if (making) notes.push(making.note);
    if (nothingIn(f)) return { items: [], total: 0, notes, indexedAt: lastAt, waiting };
    const files = all.filter((l) => mayHold(l.info.numbers, f));
    const of = { search: sha256(stableJson([f, order])).slice(0, 12), index: all[0]?.info.id ?? '', order };
    const walk = readWalk(o.after, of);
    walk.began ||= lastAt ?? '';
    const r = order === 'best' ? await this.best(f, files, walk, limit, until, notes, lastAt) : await this.byTime(f, files, walk, limit, until, order, lastAt);
    const open = files.filter((l) => !walk.read.has(l.n)).map((l) => known(l.info.numbers, f));
    const stopped = r.stopped && { reached: /^[^Z]+Z/.exec(r.stopped.reached)?.[0], read: files.length - open.length, of: files.length };
    // What came into a file after it was counted isn't in the number.
    const grew = files.some((l) => walk.read.has(l.n) && (l.info.changedAt ?? '') > walk.began);
    return {
      items: r.items,
      total: walk.found + open.reduce((n, k) => n + k.count, 0),
      ...(grew || making?.part || open.some((k) => !k.exact) ? { atLeast: true as const } : {}),
      ...(making?.part ? { part: true as const } : {}),
      next: r.more ? writeWalk(walk, of) : undefined,
      ...(stopped ? { stopped } : {}),
      notes: stopped ? [...notes, soFar(stopped, order, o.timeZone)] : notes,
      indexedAt: lastAt,
      waiting,
    };
  }

  /** The first time a file is looked at in a search, everything in it is counted. */
  private count(walk: Walk, f: Filters, s: Segment, l: Look): void {
    if (walk.read.has(l.n)) return;
    const k = known(l.info.numbers, f);
    walk.found += k.exact ? k.count : s.total(f);
    walk.read.add(l.n);
  }

  /**
   * Each file has the place in the order at which its next item can stand. A hit is shown only when no file that is still
   * closed can have one before it.
   */
  private async byTime(f: Filters, files: readonly Look[], walk: Walk, limit: number, until: { begin: number; end: number }, order: 'newest' | 'oldest', lastAt = ''): Promise<{ items: Hit[]; more: boolean; stopped?: { reached: string } }> {
    // A place is the time and the number of an item in one text, so that two items of the same moment have an order too.
    const sooner = (a: string, b: string) => (order === 'newest' ? a > b : a < b);
    const compare = (a: string, b: string) => (a === b ? 0 : sooner(a, b) ? -1 : 1);
    const placeOf = (h: { sentAt: string; id: string }) => h.sentAt + h.id;
    /** The soonest place an item can have that begins like this. */
    const soonest = (start: string) => (order === 'newest' ? `${start}\uffff` : start);
    const list = files
      .flatMap((l) => {
        // What an earlier request saw in a file counts as long as the file is the same.
        const same = walk.read.has(l.n) && (l.info.changedAt ?? '') <= walk.since;
        const time = same ? undefined : nextIn(l.info.numbers, f, order, walk.at);
        const at = same ? walk.left.get(l.n) : time === undefined ? undefined : soonest(time);
        return at === undefined ? [] : [{ ...l, at, hits: [] as Hit[] }];
      })
      .sort((a, b) => compare(a.at, b.at));
    const seen = new Set(walk.read);
    let hits: Hit[] = [];
    const full = (at: string) => hits.length > limit && sooner(placeOf(hits[limit]), at);
    const after = walk.at === undefined ? undefined : { at: walk.at, id: walk.id! };
    const done = await this.each(list, until, (l) => full(l.at), (s, l) => {
      this.count(walk, f, s, l);
      l.hits = s.show(f, s.choose(f, { order, after, limit: limit + 1 }));
      hits = [...hits, ...l.hits].sort((a, b) => compare(placeOf(a), placeOf(b))).slice(0, limit + 1);
    });
    const closed = list.filter((l) => !done.has(l));
    const stopped = closed.length > 0 && !full(closed[0].at);
    const items = (stopped ? hits.filter((h) => sooner(placeOf(h), closed[0].at)) : hits).slice(0, limit);
    const last = items.at(-1);
    if (last) Object.assign(walk, { at: last.sentAt, id: last.id });
    walk.left = new Map(
      list
        .flatMap((l): Array<[number, string]> => {
          if (!done.has(l)) return seen.has(l.n) ? [[l.n, l.at]] : [];
          const next = l.hits.find((h) => !items.includes(h)) ?? (l.hits.length > limit ? last : undefined);
          return next ? [[l.n, soonest(next.sentAt + next.id.slice(0, 8))]] : [];
        })
        .sort((a, b) => compare(a[1], b[1])),
    );
    walk.since = lastAt;
    return { items, more: stopped || hits.length > limit, ...(stopped ? { stopped: { reached: closed[0].at } } : {}) };
  }

  /**
   * The best of everything that one request can look through, newest files first; then, page by page, the rest of these,
   * and after them the best of the older files. What comes in on the way changes the order, so then a row can be missed.
   */
  private async best(f: Filters, files: readonly Look[], walk: Walk, limit: number, until: { begin: number; end: number }, notes: string[], lastAt = ''): Promise<{ items: Hit[]; more: boolean; stopped?: { reached: string } }> {
    const byAge = (l: readonly Look[]) => l.map((x) => ({ ...x, at: nextIn(x.info.numbers, f, 'newest') ?? '' })).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    const again = walk.skip > 0;
    const list = byAge(files.filter((l) => (again ? walk.pages.has(l.n) : !walk.read.has(l.n))));
    if (!again) walk.since = lastAt;
    walk.moved ||= again && list.some((l) => (l.info.changedAt ?? '') > walk.since);
    let hits: Array<Chosen & { readonly l: Look }> = [];
    const deepest = this.limits.deepest ?? DEEPEST;
    const deep = Math.min(walk.skip + limit, deepest);
    const done = await this.each(list, again ? { ...until, begin: until.end } : until, () => false, (s, l) => {
      this.count(walk, f, s, l);
      hits = [...hits, ...s.choose(f, { order: 'best', limit: deep + 1 }).map((c) => ({ ...c, l }))].sort((a, b) => a.rank - b.rank || (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1)).slice(0, deep + 1);
    });
    const slow = () => new Problem('network', 'The search answers slowly at the moment. Try again in a minute, or sort by date.');
    if (again && done.size < list.length) throw slow();
    const page = hits.slice(walk.skip, deep);
    // Only now their words: the marks of thousands of rows that aren't on this page would take seconds.
    const from = [...new Set(page.map((h) => h.l))];
    const shown = new Map<string, Hit>();
    if ((await this.each(from, { begin: Infinity, end: until.end }, () => false, (s, l) => { for (const h of s.show(f, page.filter((x) => x.l === l))) shown.set(h.id, h); })).size < from.length) throw slow();
    const items = page.map((h) => shown.get(h.id)!);
    walk.cut ||= hits.length > deep && deep >= deepest;
    // The page shows the notes of the last answer only, so both are said again with every page after it.
    if (walk.moved) notes.push('New items came in since the first page. In this order some rows can be missing now. Search again, or sort by date.');
    if (walk.cut) notes.push(`Best match first shows no more than ${deepest.toLocaleString('en-US')} of what it looked through at once, and there were more. Sort by date or search more narrowly to see them all.`);
    const closed = byAge(files.filter((l) => !walk.read.has(l.n)));
    const furtherPage = hits.length > deep && deep < deepest;
    walk.skip = furtherPage ? deep : 0;
    walk.pages = furtherPage ? new Set([...done].map((l) => l.n)) : new Set();
    return { items, more: furtherPage || closed.length > 0, ...(closed.length ? { stopped: { reached: closed[0].at } } : {}) };
  }

  /** Refuses a ZIP or a check of more than one piece of work can do, before it is begun. */
  async fits(f: Filters): Promise<void> {
    await this.fitting(f);
  }
  private async fitting(f: Filters): Promise<Look[]> {
    if (nothingIn(f)) return [];
    const files = (await this.list()).all.filter((l) => mayHold(l.info.numbers, f));
    if (files.reduce((n, l) => n + known(l.info.numbers, f).count, 0) > MOST_ITEMS) throw tooMany();
    if (files.reduce((n, l) => n + (l.info.stored ?? l.info.bytes), 0) > MOST_READ) throw new Problem('setup', 'These items lie in too large a part of the archive for one piece of work. Choose a shorter time under From and To, and do it once for each.');
    return files;
  }

  /** The ids of everything a search finds, the oldest first, for a ZIP. Takes as long as it takes. */
  async *ids(f: Filters): AsyncGenerator<string> {
    const found: Array<{ at: string; id: string }> = [];
    await this.each(await this.fitting(f), { begin: Infinity, end: Infinity }, () => false, (s) => {
      for (const r of s.places(f)) found.push(r);
      if (found.length > MOST_ITEMS) throw tooMany();
    });
    found.sort((a, b) => (a.at === b.at ? (a.id < b.id ? -1 : 1) : a.at < b.at ? -1 : 1));
    for (const r of found) yield r.id;
  }

  async counts(): Promise<Counts> {
    const { all, making } = await this.list();
    const now = Date.now();
    await this.each(all.filter((l) => !l.info.numbers), { begin: now + this.limits.time, end: now + this.limits.last }, () => false, () => undefined);
    const services = new Map<string, { connector: string; service: string; count: number; accounts: Map<string, number> }>();
    let earliest: string | undefined;
    let latest: string | undefined;
    let earliestDay: string | undefined;
    let latestDay: string | undefined;
    let withUnread = 0;
    let missing = !!making?.part;
    for (const { info } of all) {
      const n = info.numbers ?? this.learned.get(info.key);
      if (!n) {
        missing = true;
        continue;
      }
      for (const g of n.groups) {
        const e = services.get(g.connector) ?? { connector: g.connector, service: g.service, count: 0, accounts: new Map<string, number>() };
        e.count += g.count;
        e.accounts.set(g.account, (e.accounts.get(g.account) ?? 0) + g.count);
        services.set(g.connector, e);
      }
      const [first, last] = [n.times[0]?.[0], n.times.at(-1)?.[1]];
      if (first && (!earliest || first < earliest)) [earliest, earliestDay] = [first, n.firstDay];
      if (last && (!latest || last > latest)) [latest, latestDay] = [last, n.lastDay];
      withUnread += n.unread;
    }
    const list = [...services.values()].sort((a, b) => b.count - a.count);
    return { total: list.reduce((n, s) => n + s.count, 0), ...(missing ? { atLeast: true as const } : {}), earliest, latest, ...(earliestDay ? { earliestDay } : {}), ...(latestDay ? { latestDay } : {}), withUnread, services: list.map((s) => ({ ...s, accounts: [...s.accounts].map(([account, count]) => ({ account, count })).sort((a, b) => b.count - a.count).slice(0, 500) })) };
  }

  /** What the search couldn't read of one item. Opens only the file this item is in. Throws if that file can't be read. */
  async unreadOf(id: string): Promise<Array<{ name: string; reason: string }>> {
    const { all } = await this.list();
    const at = (await this.deps.table.get<ItemPlace>(`ITEM#${id}`, 'META'))?.[this.manifest!.field];
    const l = all.find((x) => x.info.id === at);
    if (!l) return []; // it isn't in the index yet
    let unread: string | null | undefined;
    await this.each([l], { begin: 0, end: Date.now() + this.limits.last }, () => false, (s) => {
      unread = s.all<{ unread: string | null }>('SELECT unread FROM docs WHERE id = ?', id)[0]?.unread;
    });
    return unread ? (JSON.parse(unread) as Array<{ name: string; reason: string }>) : [];
  }

  close(): void {
    this.copies.close();
  }
}

const tooMany = () => new Problem('setup', `These are more than ${MOST_ITEMS.toLocaleString('en-US')} items, too many for one piece of work. Choose a shorter time under From and To, and do it once for each.`);

/** How far the search came, for the person. */
function soFar(s: NonNullable<SearchAnswer['stopped']>, order: Order, timeZone = 'UTC'): string {
  if (!s.reached) return `The search isn't through yet: it has looked through ${s.read} of ${s.of} parts of the archive. Go on to look through the rest.`;
  const day = new Date(s.reached).toLocaleDateString('en-US', { timeZone, year: 'numeric', month: 'long', day: 'numeric' });
  return `The search isn't through yet: it has looked at everything ${order === 'oldest' ? 'up to' : 'back to'} ${day}. Go on to look ${order === 'oldest' ? 'at what is newer' : 'further back'}.`;
}

/** Where a search stands between two requests. It goes to the page and comes back, so nothing has to be stored. */
interface Walk {
  /** The last item shown. */
  at?: string;
  id?: string;
  /** Files looked at, and what was found in all of them. */
  readonly read: Set<number>;
  found: number;
  /** How new the index was at the first page. */
  began: string;
  /** By time: the place of the next item in each file looked at, the soonest first. A file that isn't here has no more. True as long as the file wasn't changed after `since`. */
  left: Map<number, string>;
  since: string;
  /** By best match: the files the shown pages come from, and how many items of them were shown. */
  pages: Set<number>;
  skip: number;
  /** By best match: new items came into these files between two pages, and more was found in some files than is shown. */
  moved: boolean;
  cut: boolean;
}

/**
 * The address of a request may not get too long, so it holds so many places at the most. Files with the same place need it
 * only once. The others share the soonest of theirs, so nothing is missed, and each request brings at least one file on.
 */
const PLACES = 50;

const bits = (s: ReadonlySet<number>): string => {
  const b = Buffer.alloc(s.size ? (Math.max(...s) >> 3) + 1 : 0);
  for (const n of s) b[n >> 3] |= 1 << (n & 7);
  return b.toString('base64url');
};
const fromBits = (s: string): Set<number> => new Set([...Buffer.from(s, 'base64url')].flatMap((byte, i) => [0, 1, 2, 3, 4, 5, 6, 7].filter((k) => byte & (1 << k)).map((k) => i * 8 + k)));

function writeWalk(w: Walk, of: { search: string; index: string }): string {
  const at = new Map<string, number[]>();
  for (const [n, place] of w.left) at.set(place, [...(at.get(place) ?? []), n]);
  const all = [...at];
  const left = all.slice(0, PLACES);
  if (all.length > PLACES) left.push([all[PLACES][0], all.slice(PLACES).flatMap(([, files]) => files)]);
  return Buffer.from(JSON.stringify({ s: of.search, x: of.index, a: w.at, i: w.id, r: bits(w.read), f: w.found, l: left.map(([place, files]) => [files.length > 1 ? bits(new Set(files)) : files[0], place]), t: w.since, b: w.began, p: bits(w.pages), k: w.skip, n: w.moved, c: w.cut })).toString('base64url');
}

function readWalk(after: string | undefined, of: { search: string; index: string; order: Order }): Walk {
  const fresh: Walk = { read: new Set(), found: 0, began: '', left: new Map(), since: '', pages: new Set(), skip: 0, moved: false, cut: false };
  if (!after) return fresh;
  let anew = false;
  try {
    const w = JSON.parse(Buffer.from(after, 'base64url').toString('utf8')) as { s: string; x: string; a?: string; i?: string; r: string; f: number; l: Array<[number | string, string]>; t: string; b: string; p: string; k: number; n?: boolean; c?: boolean };
    if (w.s === of.search && Number.isSafeInteger(w.f) && Number.isInteger(w.k) && w.k >= 0 && w.k <= DEEPEST && (w.a === undefined || (typeof w.a === 'string' && typeof w.i === 'string'))) {
      const place = { at: w.a, id: w.i };
      // The index was made new since: the files are others now, and only the place in time still holds.
      anew = w.x !== of.index;
      if (anew && of.order !== 'best') return { ...fresh, ...place };
      if (!anew) return { ...place, read: fromBits(w.r), found: w.f, began: String(w.b), left: new Map(w.l.flatMap(([files, place]) => (typeof files === 'string' ? [...fromBits(files)] : [files]).map((n): [number, string] => [n, place]))), since: String(w.t), pages: fromBits(w.p), skip: w.k, moved: w.n === true, cut: w.c === true };
    }
  } catch {
    // told below
  }
  throw new Problem('gone', anew ? 'The search was made new since the first page. Search again.' : 'This page of the search no longer exists. Search again.');
}
