/** Page by page through a service, with a place to go on from after every page. */
import { Problem, type Captured, type Ctx, type Cursor, type Json } from './contract.js';

/** The address of the next page from a Link header: <https://...>; rel="next". */
export function nextLink(headers: Headers): string | undefined {
  for (const part of (headers.get('link') ?? '').split(/,(?=\s*<)/)) {
    const m = /<([^>]+)>\s*;(.*)$/s.exec(part);
    if (m && /\brel\s*=\s*"?[^";]*\bnext\b/i.test(m[2])) return m[1];
  }
  return undefined;
}

/** Runs a few calls side by side and gives the answers in the order of the list. */
export async function* atOnce<T, R>(count: number, list: readonly T[], fn: (x: T) => Promise<R>): AsyncGenerator<R> {
  const running: Promise<R>[] = [];
  let next = 0;
  const start = () => {
    const p = fn(list[next++]);
    p.catch(() => undefined); // seen again when its turn comes
    running.push(p);
  };
  while (next < list.length || running.length) {
    while (next < list.length && running.length < count) start();
    yield await running.shift()!;
  }
}

export interface TimeRange {
  /** ISO 8601, from is part of the range. */
  readonly from: string;
  readonly to: string;
  /** What the last page of this range gave as `next`; undefined on the first page. */
  readonly next?: string;
}

export interface TimeWalk<T> {
  /** One page of what was sent (or changed) in this time. `next` as long as there are more pages. */
  page(range: TimeRange): Promise<{ readonly items: readonly T[]; readonly next?: string }>;
  /** Turns one answer into items. Leave drafts and the like out by giving nothing. */
  each(item: T): Captured | readonly Captured[] | undefined | Promise<Captured | readonly Captured[] | undefined>;
  /** Length of one step back in time, in days. Default 30. Empty steps grow by themselves. */
  readonly days?: number;
  /** Looked at once more at every run, because services show a new item late. Default 10 minutes. */
  readonly overlapMinutes?: number;
  /** Nothing is older than this. Default: the date the person chose, or the year 2000. */
  readonly earliest?: string;
  /** How many `each` run side by side. Default 1. */
  readonly atOnce?: number;
  /**
   * Says that the service refused a page mark because it has run out. Default: the answers 400, 404 and 410. The step is
   * then read again from its start; known items aren't stored twice.
   */
  readonly markRanOut?: (problem: Problem) => boolean;
}

/** The usual answers of a service to a page mark that is too old. */
export const markRanOut = (err: unknown): err is Problem => err instanceof Problem && [400, 404, 410].includes(err.more.status ?? 0);

interface WalkState {
  /** Everything from the first run up to here is copied. */
  newTo: string;
  /** The page after which a run ended, on the way from newTo to now. */
  run?: { from: string; to: string; next?: string };
  /** Older ones: copied back to `to`. Missing: finished. */
  old?: { to: string; days: number; from?: string; next?: string; any?: boolean };
}

/**
 * For services that can be asked by time: new items first, then step by step back to the first one. The place is saved
 * after each page. Use it as the whole `pull`:
 *
 *   pull: (ctx, cursor) => walkTime(ctx, cursor, { page: ..., each: ... })
 */
export async function* walkTime<T>(ctx: Ctx, cursor: Json, w: TimeWalk<T>): AsyncGenerator<Captured | Cursor> {
  const now = ctx.now().toISOString();
  const step = w.days ?? 30;
  const earliest = Date.parse(w.earliest ?? ctx.since ?? '2000-01-01T00:00:00Z');
  const s: WalkState = cursor ? (structuredClone(cursor) as unknown as WalkState) : { newTo: now, old: { to: now, days: step } };
  const place = (): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(s.run || s.old ? {} : { done: true }) });
  /** Marks this run got itself. One of them that is refused is a fault; a saved one from an earlier run has run out. */
  const made = new Set<string>();
  const ranOut = (err: unknown) => err instanceof Problem && (w.markRanOut ?? markRanOut)(err);

  async function* items(range: TimeRange): AsyncGenerator<Captured, { next?: string; any: boolean }> {
    let answer: Awaited<ReturnType<typeof w.page>>;
    try {
      answer = await w.page(range);
    } catch (err) {
      // A saved page mark may have run out, for new items and for older ones alike. The step is read again from its
      // start; known items aren't stored twice.
      const old = range.next !== undefined && !made.has(range.next) && ranOut(err);
      if (!old) throw err;
      answer = await w.page({ from: range.from, to: range.to });
    }
    if (answer.next !== undefined) made.add(answer.next);
    for await (const r of atOnce(w.atOnce ?? 1, answer.items, async (x) => w.each(x))) {
      if (Array.isArray(r)) yield* r as Captured[];
      else if (r) yield r as Captured;
    }
    return { next: answer.next, any: answer.items.length > 0 };
  }

  if (cursor) {
    s.run ??= { from: new Date(Date.parse(s.newTo) - (w.overlapMinutes ?? 10) * 60_000).toISOString(), to: now };
    while (s.run) {
      const { next } = yield* items(s.run);
      if (next !== undefined) s.run.next = next;
      else {
        s.newTo = s.run.to;
        s.run = undefined;
      }
      yield place();
    }
  }
  while (s.old) {
    const o = s.old;
    o.from ??= new Date(Math.max(Date.parse(o.to) - o.days * 86_400_000, earliest)).toISOString();
    if (o.from >= o.to) s.old = undefined;
    else {
      const { next, any }: { next?: string; any: boolean } = yield* items({ from: o.from, to: o.to, next: o.next });
      o.any = o.any || any;
      if (next !== undefined) o.next = next;
      else if (Date.parse(o.from) <= earliest) s.old = undefined;
      else s.old = { to: o.from, days: o.any ? step : Math.min(o.days * 2, 3650) };
    }
    yield place();
  }
}
