/**
 * For services that have only a full list, and no list of changes: goes through all pages each time, compares a short mark
 * of every entry with the last time, and asks for the details of new and changed ones only. What isn't in the list any
 * more is asked for one by one, because an entry can also slip away between two pages.
 */
import { Problem, type Captured, type Ctx, type Cursor, type Json } from '../contract.js';
import { sha256, stableJson } from '../ids.js';
import { WALK_BYTES } from '../place.js';
import type { Care } from './care.js';

/** So much of the walk's room in the saved place is left free, for what stands beside the list. */
const BESIDE = 20_000;

export interface Sweep<T> {
  /** One page, the newest or last changed entries first. `next` as long as there are more. The first page has no mark. */
  page(next: string | undefined): Promise<{ readonly items: readonly T[]; readonly next?: string }>;
  id(x: T): string;
  /** Everything that says that something is new: a time of change, a number of comments. */
  mark(x: T): unknown;
  /** Everything to keep of a new or changed entry. */
  each(x: T): AsyncIterable<Captured> | Promise<readonly Captured[]>;
  /** For an entry that left the list: its deletion, or nothing if the service still has it. */
  left?(id: string): Promise<Captured | undefined>;
  /** What a person calls such an entry, for an error: "A video". */
  readonly one: string;
  /**
   * Bytes of the saved place this list may take. Default: nearly all the room a walk has. Give less when the connector
   * keeps more beside it. Entries beyond it are asked for each time.
   */
  readonly room?: number;
}

interface State {
  /** Number at the service: seven letters of the mark and the round in which it was last seen, "a" or "b". */
  seen: Record<string, string>;
  round: 'a' | 'b';
  /** The page a run ended at. */
  run?: { next?: string };
  /** The first round isn't finished yet. */
  first?: true;
}

export async function* sweep<T>(ctx: Ctx, care: Care, cursor: Json, o: Sweep<T>): AsyncGenerator<Captured | Cursor> {
  const s: State = cursor ? (structuredClone(cursor) as unknown as State) : { seen: {}, round: 'a', first: true };
  const place = (done?: boolean): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(done ? { done } : {}) });
  const room = Math.min(o.room ?? WALK_BYTES, WALK_BYTES) - BESIDE;
  let size = Buffer.byteLength(JSON.stringify(s.seen));
  let last = ctx.now().getTime();
  let work = 0;
  const pauseHere = () => {
    if (++work < 4 && ctx.now().getTime() - last < 20_000) return false;
    work = 0;
    last = ctx.now().getTime();
    return true;
  };

  async function* one(x: T): AsyncGenerator<Captured | Cursor> {
    const id = o.id(x);
    const mark = sha256(stableJson(o.mark(x))).slice(0, 7);
    const before = s.seen[id];
    if (before?.slice(0, 7) !== mark) {
      try {
        yield* await o.each(x);
        care.works(id);
      } catch (err) {
        if ((await care.own(err)).kind !== 'gone') await care.only(id, o.one, err);
        // Without its mark it is looked at again in the next round.
        if (before) s.seen[id] = before.slice(0, 7) + s.round;
        return;
      }
      if (before === undefined) {
        size += Buffer.byteLength(JSON.stringify(id)) + 12;
        if (size > room) return;
      }
      s.seen[id] = mark + s.round;
      if (pauseHere()) yield place();
    } else s.seen[id] = mark + s.round;
  }

  // The first round of a large account takes many runs. What is new since then comes first.
  if (cursor && s.first && s.run?.next !== undefined) for (const x of (await o.page(undefined)).items) if (!s.seen[o.id(x)]) yield* one(x);

  let resumed = s.run?.next !== undefined;
  s.run ??= {};
  for (;;) {
    let r: Awaited<ReturnType<typeof o.page>>;
    try {
      r = await o.page(s.run.next);
    } catch (err) {
      // The mark of a page may have run out since the last run. Then the round starts again; what is known is passed over.
      if (!resumed || !(err instanceof Problem) || ![400, 404, 410, 422].includes(err.more.status ?? 0)) throw err;
      r = await o.page(undefined);
    }
    resumed = false;
    care.works('list');
    for (const x of r.items) yield* one(x);
    if (r.next === undefined) break;
    s.run = { next: r.next };
    yield place();
  }

  for (const id of Object.keys(s.seen).filter((k) => !s.seen[k].endsWith(s.round))) {
    const deletion = await o.left?.(id);
    if (deletion) yield deletion;
    if (deletion || !o.left) delete s.seen[id];
    else s.seen[id] = s.seen[id].slice(0, 7) + s.round;
    if (pauseHere()) {
      s.run = {};
      yield place();
    }
  }
  s.round = s.round === 'a' ? 'b' : 'a';
  delete s.run;
  delete s.first;
  yield place(true);
}
