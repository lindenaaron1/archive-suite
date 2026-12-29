/**
 * Files of messages that came through a webhook. One that can't be had now doesn't hold up the messages behind it: the
 * message is stored and says what is missing, and `pull` fetches the file in a later run.
 */
import { isGeneral, type Care } from '../../core/careful/care.js';
import { Problem, type Attachment, type Bytes, type Captured, type Ctx, type Cursor } from '../../core/contract.js';
import { brokeOff, sturdy, WITHOUT_IT } from '../../core/careful/sturdy.js';
import { TOO_LARGE, TRIED_AGAIN } from '../../core/http.js';

/** What is needed to ask again, by the `sourceId` of the message. `on`: `pull` has taken it over. */
type List = Record<string, { more: string; on?: true }>;
const NAME = 'files-later';
/**
 * The secret store holds no large values. This is room for about 20 to 40 messages whose files can't be had. When it is
 * full, a request stays where it is and is tried again, so nothing is lost.
 */
const ROOM = 30_000;

const read = async (ctx: Ctx): Promise<List> => JSON.parse((await ctx.keep.get(NAME)) || '{}') as List;
/** One after the other: several files of a run may fail at the same moment. */
const turns = new WeakMap<object, Promise<unknown>>();
function change(ctx: Ctx, fn: (list: List) => boolean): Promise<boolean> {
  const p = (turns.get(ctx.keep) ?? Promise.resolve()).then(async () => {
    const list = await read(ctx);
    const text = fn(list) ? JSON.stringify(list) : undefined;
    if (text === undefined) return true;
    if (Buffer.byteLength(text) > ROOM) return false;
    await ctx.keep.set(NAME, text);
    return true;
  });
  turns.set(ctx.keep, p.catch(() => undefined));
  return p;
}

/** For `receive`. `more`: what `again` of the connector needs beside the number of the message, as text. */
export function hookFile(ctx: Ctx, id: string, more: string, f: { readonly name: string; readonly type?: string }, open: () => Promise<Bytes>): Attachment {
  /** What the item says about the file, or what stops the run. */
  const judge = async (err: unknown): Promise<unknown> => {
    // One that broke off in the middle each time goes on the list too: `pull` finds out if it is the whole service.
    if (isGeneral(err) && !brokeOff(err)) return err;
    const p = err as Problem;
    if (p.kind === 'gone' || p.more.code === TOO_LARGE) return p;
    // No room on the list: the request stays, and the run says what is wrong.
    if (!(await change(ctx, (list) => (list[id] ? false : ((list[id] = { more }), true))))) return p;
    return new Problem('gone', `This file couldn't be fetched, and is tried again. ${p.message.replace(/ It is fetched again by itself\.$/, '')}`, { ...p.more, code: TRIED_AGAIN });
  };
  let missing: Problem | undefined;
  return {
    name: f.name,
    type: f.type,
    data: async () => {
      if (missing) throw missing;
      let data: Bytes;
      try {
        data = await sturdy(open, undefined, ctx);
      } catch (err) {
        throw await judge(err);
      }
      if (data instanceof Uint8Array) return data;
      return (async function* () {
        try {
          yield* data;
        } catch (err) {
          const is = await judge(err);
          if (!(is instanceof Problem) || (is.kind !== 'gone' && is.more.code !== TOO_LARGE)) throw is;
          missing = is;
          throw new Problem('network', 'The connection broke off while a file was being fetched. It is fetched again by itself.', { code: WITHOUT_IT });
        }
      })();
    },
  };
}

/** For `pull`: takes over what `receive` couldn't fetch, and forgets what is done. */
export async function* withHookFiles(ctx: Ctx, care: Care, days: number, walk: AsyncIterable<Captured | Cursor>): AsyncGenerator<Captured | Cursor> {
  const list = await read(ctx);
  const fresh = Object.keys(list).filter((id) => !list[id].on && care.later(id, days, 60_000));
  let open = fresh.length > 0 || Object.keys(list).some((id) => list[id].on && !care.waits(id));
  for await (const x of walk) {
    yield x;
    // Whoever is asked for the next one has saved the place, so the list in it holds the new ones for sure.
    if (!open || 'sourceId' in x) continue;
    open = false;
    await change(ctx, (now) => {
      for (const id of fresh) if (now[id]) now[id].on = true;
      for (const id of Object.keys(now)) if (now[id].on && !care.waits(id)) delete now[id];
      return true;
    });
  }
}

/** For `again`: what `receive` wrote down for this message, if it was one of a webhook. */
export const hookMore = async (ctx: Ctx, id: string): Promise<string | undefined> => (await read(ctx))[id]?.more;
