/** Two more kinds of lists: one that has to be looked at again after days, and one that can't be asked by time. */
import { isCursor, Problem, type Captured, type Ctx, type Cursor, type Json } from '../contract.js';
import { atOnce, type TimeWalk } from '../paging.js';
import { timeStream, type Stream } from '../many.js';

const ranOut = (err: unknown): boolean => err instanceof Problem && [400, 404, 410, 422].includes(err.more.status ?? 0);

async function* items<T>(walk: Pick<TimeWalk<T>, 'each' | 'atOnce'>, list: readonly T[]): AsyncGenerator<Captured> {
  for await (const r of atOnce(walk.atOnce ?? 1, list, async (x) => walk.each(x))) {
    if (Array.isArray(r)) yield* r as Captured[];
    else if (r) yield r as Captured;
  }
}

/**
 * Like timeStream. Now and then the last days are read once more, for what is changed, deleted or finished later: some
 * services list something only under the time it was sent.
 */
export function lookAgain<T>(ctx: Ctx, key: string, name: string, walk: TimeWalk<T>, o: { readonly days: number; readonly everyHours: number }): Stream {
  interface State {
    time: Json;
    /** The last such look, and the page one is at. */
    looked: string;
    look?: { from: string; to: string; next?: string };
  }
  return {
    key,
    name,
    async *walk(cursor, older) {
      const s = (cursor ? structuredClone(cursor) : { time: null, looked: ctx.now().toISOString() }) as unknown as State & { run?: true; old?: Json };
      const place = (done = false): Cursor => {
        const t = s.time as { run?: Json; old?: Json } | null;
        const { time, looked, look } = s;
        return { cursor: structuredClone({ time, looked, look, ...(t?.run || look ? { run: true } : {}), ...(t?.old ? { old: { time: true } } : {}) }) as unknown as Json, ...(done && !look ? { done } : {}) };
      };
      async function* again(): AsyncGenerator<Captured | Cursor> {
        const now = ctx.now().getTime();
        if (!s.look && now - Date.parse(s.looked) < o.everyHours * 3_600_000) return;
        let fresh = s.look?.next === undefined;
        s.look ??= { from: new Date(Math.max(now - o.days * 86_400_000, Date.parse(ctx.since ?? '2000-01-01T00:00:00Z'))).toISOString(), to: new Date(now).toISOString() };
        for (;;) {
          let r: Awaited<ReturnType<typeof walk.page>>;
          try {
            r = await walk.page(s.look);
          } catch (err) {
            if (fresh || !ranOut(err)) throw err;
            r = await walk.page({ from: s.look.from, to: s.look.to });
          }
          fresh = true;
          yield* items(walk, r.items);
          if (r.next === undefined) break;
          s.look.next = r.next;
          yield place();
        }
        s.looked = s.look.to;
        delete s.look;
      }
      let due = !older && cursor !== null;
      for await (const x of timeStream(ctx, key, name, walk).walk(s.time, older)) {
        if (!isCursor(x)) {
          yield x;
          continue;
        }
        s.time = x.cursor;
        if (due && !(s.time as { run?: Json }).run) {
          due = false;
          yield* again();
        }
        yield place(x.done);
      }
    },
  };
}

export interface NewestFirst<T> extends Pick<TimeWalk<T>, 'each' | 'atOnce'> {
  /** One page, the newest first. No mark: from the top. */
  page(next: string | undefined): Promise<{ readonly items: readonly T[]; readonly next?: string }>;
  /** The time by which the list is sorted. */
  time(x: T): string | undefined;
  /** So far back everything is looked at again at each run, for what changed. Default an hour. */
  readonly overlapMinutes?: number;
}

/** For a list from new to old that can't be asked by time. */
export function newestFirst<T>(ctx: Ctx, key: string, name: string, walk: NewestFirst<T>): Stream {
  interface State {
    /** Everything up to here is copied. */
    newTo: string;
    run?: { to: string; next?: string };
    old?: { next?: string; begun?: true };
  }
  return {
    key,
    name,
    async *walk(cursor, older) {
      const s = (cursor ? structuredClone(cursor) : { newTo: ctx.now().toISOString(), old: { begun: true } }) as unknown as State;
      const place = (): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(s.run || s.old ? {} : { done: true }) });
      const since = ctx.since ? Date.parse(ctx.since) : 0;
      const ms = (x: T) => Date.parse(walk.time(x) ?? '');
      let fresh = false;
      const page = async (at: { next?: string }) => {
        try {
          return await walk.page(at.next);
        } catch (err) {
          // The mark of an earlier run may have run out: from the top once more. What is known isn't stored twice.
          if (fresh || at.next === undefined || !ranOut(err)) throw err;
          return await walk.page(undefined);
        } finally {
          fresh = true;
        }
      };
      if (cursor && !older) {
        const until = Date.parse(s.newTo) - (walk.overlapMinutes ?? 60) * 60_000;
        s.run ??= { to: ctx.now().toISOString() };
        while (s.run) {
          const r = await page(s.run);
          yield* items(walk, r.items.filter((x) => !(ms(x) < until) && !(ms(x) < since)));
          if (r.next !== undefined && !r.items.some((x) => ms(x) < until)) s.run.next = r.next;
          else {
            s.newTo = s.run.to;
            delete s.run;
          }
          yield place();
        }
      }
      fresh = false;
      while (s.old) {
        const r = await page(s.old);
        yield* items(walk, r.items.filter((x) => !(ms(x) < since)));
        if (r.next !== undefined && !r.items.some((x) => ms(x) < since)) s.old.next = r.next;
        else delete s.old;
        yield place();
      }
    },
  };
}
