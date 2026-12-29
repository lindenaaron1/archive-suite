/** Several mailboxes, people, teams or channels in one connection: new items of all of them first, then older ones in turns. */
import { isCursor, Problem, type Captured, type Ctx, type Cursor, type Json } from './contract.js';
import { walkTime, type TimeWalk } from './paging.js';
import { TOO_MUCH, WALK_BYTES } from './place.js';

export interface Stream {
  /** Short, and the same each time: it stands in the saved place. */
  readonly key: string;
  /** For an error: "pat@example.com". */
  readonly name: string;
  /**
   * Like `pull` of a connector. The cursor holds `run` as long as new items are being read, and `old` (not empty) as long
   * as older ones are open. `older`: new items were read a moment ago, so the first cursor has to come after a step
   * through the older ones.
   */
  walk(cursor: Json, older: boolean): AsyncIterable<Captured | Cursor>;
}

export interface ManyOptions {
  /** Problems of a single stream, which don't have to stop the others. Default: missing right, gone, wrong field. */
  readonly onlyThisOne?: (err: Problem) => boolean;
  /** Problems that are no problem: this stream has nothing to copy. */
  readonly nothing?: (err: Problem) => boolean;
}

/** The stream after which the last run ended. The next run asks the rest for new items, so that every round comes to its end. */
const LAST = '$last';
/** When all streams were last asked for new items. Kept only while older ones are still being copied. */
const SEEN = '$seen';
/** So long older items go on before new ones are asked for again. */
const PAUSE = 5 * 60_000;

const single = (err: Problem): boolean => err.kind === 'permission' || err.kind === 'gone' || err.kind === 'setup';

export function timeStream<T>(ctx: Ctx, key: string, name: string, walk: TimeWalk<T>): Stream {
  let keep: string | undefined;
  // New ones were read a moment ago; this run only goes on with the older ones.
  const page: TimeWalk<T>['page'] = async (range) => (keep !== undefined && range.to > keep ? { items: [] } : walk.page(range));
  return {
    key,
    name,
    async *walk(cursor, older) {
      let skip = older && cursor !== null;
      const saved = cursor as { newTo?: string; run?: unknown } | null;
      keep = skip && !saved?.run ? saved?.newTo : undefined;
      for await (const x of walkTime(ctx, cursor, { ...walk, page })) {
        if (skip && isCursor(x) && !x.done) {
          if (!(x.cursor as { run?: unknown }).run) skip = false;
          continue;
        }
        yield keep !== undefined && isCursor(x) ? { ...x, cursor: { ...(x.cursor as Record<string, Json>), newTo: keep } } : x;
      }
    },
  };
}

/**
 * Use it as the whole `pull`. One stream that is refused doesn't stop the others: the connection then says that this
 * part has a problem. If every stream is refused, the run fails as a whole.
 */
export async function* walkMany(ctx: Ctx, cursor: Json, streams: readonly Stream[], o: ManyOptions = {}): AsyncGenerator<Captured | Cursor> {
  const saved = (cursor ?? {}) as Record<string, Json>;
  const state: Record<string, Json> = Object.fromEntries(streams.filter((s) => saved[s.key] !== undefined).map((s) => [s.key, saved[s.key]]));
  const place = (done = false): Cursor => {
    const text = JSON.stringify(state);
    if (Buffer.byteLength(text) > WALK_BYTES) throw new Problem('setup', TOO_MUCH);
    return { cursor: JSON.parse(text) as Json, ...(done ? { done } : {}) };
  };
  const running = new Map<string, AsyncIterator<Captured | Cursor>>();
  const finished = new Set<string>();
  const troubled = new Set<string>();
  let trouble: Problem | undefined;
  let older = false;

  /** Goes on with one stream up to its next cursor. Says if new items are still being read. */
  async function* step(s: Stream): AsyncGenerator<Captured, boolean> {
    let it = running.get(s.key);
    if (!it) running.set(s.key, (it = s.walk(state[s.key] ?? null, older)[Symbol.asyncIterator]()));
    try {
      for (;;) {
        const r = await it.next();
        if (r.done) {
          finished.add(s.key);
          return false;
        }
        if (!isCursor(r.value)) {
          yield r.value;
          continue;
        }
        state[s.key] = r.value.cursor;
        if (r.value.done) finished.add(s.key);
        return !r.value.done && Boolean((r.value.cursor as { run?: unknown } | null)?.run);
      }
    } catch (err) {
      if (!(err instanceof Problem)) throw err;
      const none = o.nothing?.(err) ?? false;
      if (!none && !(o.onlyThisOne ?? single)(err)) throw err;
      if (!none) {
        trouble ??= new Problem(err.kind, `${s.name}: ${err.message}`, err.more);
        troubled.add(s.key);
        ctx.problemWith(s.name, err);
      }
      finished.add(s.key);
      return false;
    }
  }

  const seen = saved[SEEN] === undefined ? undefined : Date.parse(saved[SEEN] as string);
  older = seen !== undefined && ctx.now().getTime() - seen < PAUSE;
  if (!streams.length) return void (yield place(true));
  const last = streams.findIndex((s) => s.key === saved[LAST]);
  const inTurn = older ? [] : streams.slice((last + 1) % streams.length).filter((s) => state[s.key] !== undefined);
  let savedAt = ctx.now().getTime();
  for (const s of inTurn) {
    let items = 0;
    for (let news = true; news; ) {
      const it = step(s);
      for (;;) {
        const r = await it.next();
        if (r.done) {
          news = r.value;
          break;
        }
        items += 1;
        yield r.value;
      }
      if (news) yield place();
    }
    if (s === inTurn.at(-1)) state[SEEN] = ctx.now().toISOString();
    else state[LAST] = s.key;
    if (state[SEEN]) delete state[LAST];
    // Streams without anything new don't each need a saved place.
    if (items || ctx.now().getTime() - savedAt > 15_000) {
      yield place();
      savedAt = ctx.now().getTime();
    }
  }
  if (older) state[SEEN] = saved[SEEN];
  else state[SEEN] ??= ctx.now().toISOString();
  older = true;
  for (const s of streams) {
    const c = state[s.key] as { run?: unknown; old?: object } | undefined;
    if (c && !c.run && !Object.keys(c.old ?? {}).length) finished.add(s.key);
  }
  for (;;) {
    const open = streams.filter((s) => !finished.has(s.key));
    if (!open.length) break;
    for (const s of open) {
      const before = state[s.key];
      yield* step(s);
      if (state[s.key] !== before) yield place();
    }
  }
  delete state[SEEN];
  // Nothing was to be had at all: that is no part with a problem, it is the connection.
  if (trouble && troubled.size === streams.length) throw trouble;
  yield place(true);
}

/**
 * For services that answer only for a stretch of time, such as 7 days: cuts a longer time into pieces, one after the other.
 * Use it as `page` of a time walk.
 */
export function inPieces<T>(days: number, page: TimeWalk<T>['page']): TimeWalk<T>['page'] {
  return async ({ from, to, next }) => {
    const space = next?.indexOf(' ') ?? -1;
    const start = next === undefined ? from : space < 0 ? next : next.slice(0, space);
    const end = new Date(Math.min(Date.parse(start) + days * 86_400_000, Date.parse(to))).toISOString();
    const r = await page({ from: start, to: end, next: space < 0 ? undefined : next!.slice(space + 1) });
    return { items: r.items, next: r.next !== undefined ? `${start} ${r.next}` : end < to ? end : undefined };
  };
}
