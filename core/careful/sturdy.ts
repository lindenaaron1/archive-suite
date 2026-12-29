/** Large files over a connection that may break. */
import { createHash } from 'node:crypto';
import { Problem, type Bytes, type Ctx } from '../contract.js';

const TRIES = 3;
/** Breaks before the second and the third try. */
const WAITS = [2000, 10_000];
/** A further try is begun only if so much of the run is left when it takes as long as the one before. */
const LEAVE = 60_000;
const BROKE = 'broke';
const CHANGED = 'changed';
/** Not the connection: what was fetched before doesn't fit what comes now. */
const changed = (): Problem => new Problem('network', 'A file changed while it was being fetched. It is fetched again by itself.', { code: CHANGED });

/** All tries of `sturdy` ended in the middle of the file. That may be this one file, while the service works. */
export const brokeOff = (err: unknown): boolean => err instanceof Problem && (err.more.code === BROKE || err.more.code === CHANGED);

/**
 * `more.code` of a Problem: a file couldn't be read to its end, and was noted as one that is tried again. Whoever stores
 * the item begins it once more: the file is then said to be missing, and the item is kept without it.
 */
export const WITHOUT_IT = 'without-it';

/**
 * `more.code` of a Problem: the file that broke off is all there is of the item, and the connector asks for the whole item
 * again later. Whoever stores it lets it go for now, and goes on with the others.
 */
export const LATER = 'later';

/**
 * Opens the file, and opens it again when the connection breaks off in the middle: what is there already is compared
 * and left out. `size`, if the service names one: a file that ends too early is asked for once more. With `ctx` there is
 * a short wait before each further try, and none is begun that the time of the run has no room for.
 */
export async function sturdy(open: () => Promise<Bytes>, size?: number, ctx?: Pick<Ctx, 'now' | 'wait' | 'timeLeft'>): Promise<Bytes> {
  const first = await open();
  if (first instanceof Uint8Array) return first;
  return (async function* () {
    const have = createHash('sha256');
    let length = 0;
    let source: Bytes = first;
    let shortBefore = -1;
    for (let attempt = 1; ; attempt++) {
      const again = createHash('sha256');
      const began = ctx?.now().getTime() ?? 0;
      let skip = attempt === 1 ? 0 : length;
      try {
        for await (let part of source instanceof Uint8Array ? [source] : source) {
          if (skip) {
            const old = part.subarray(0, skip);
            again.update(old);
            skip -= old.length;
            if (skip) continue;
            if (again.digest('hex') !== have.copy().digest('hex')) throw changed();
            part = part.subarray(old.length);
          }
          if (!part.length) continue;
          have.update(part);
          length += part.length;
          yield part;
        }
        if (skip) throw changed();
        // Twice the same length: then the service's number is wrong, not the file.
        if (size === undefined || length >= size || shortBefore === length || attempt >= TRIES) return;
        shortBefore = length;
      } catch (err) {
        // A connection that broke off comes as an error of the program, or from `ctx.http.stream` as a problem of the
        // network without a code. Everything else is no reason to open the file again.
        if (err instanceof Problem && (err.kind !== 'network' || err.more.code !== undefined)) throw err;
        const took = (ctx?.now().getTime() ?? 0) - began;
        const wait = WAITS[attempt - 1] ?? 0;
        if (attempt >= TRIES || (ctx && ctx.timeLeft() < took + wait + LEAVE)) throw new Problem('network', 'The connection broke off while a file was being fetched. It is fetched again by itself.', { code: BROKE });
        await ctx?.wait(wait);
      }
      source = await open();
    }
  })();
}
