/** Files that are refused one by one, while the right for files is there. */
import { Problem, type Attachment } from '../../core/contract.js';

/**
 * For services where the list and its files need the same right: the list came, so a refusal concerns this file alone.
 * It is tried again like every file in trouble, and never counts as a missing right, which would stop the copy.
 */
export async function onlyThisFile<T>(text: string, open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (err) {
    throw err instanceof Problem && err.kind === 'permission' ? new Problem('service', text, { ...err.more, status: err.more.status ?? 403 }) : err;
  }
}

/**
 * For the last try, when the item has something else that is new: the rest isn't held back any longer for a file that
 * never came. The item is completed without it and says so.
 */
export const givenUp = (a: Attachment): Attachment => ({
  ...a,
  data: async () => {
    try {
      return typeof a.data === 'function' ? await a.data() : a.data;
    } catch (err) {
      throw err instanceof Problem && err.kind === 'gone' ? new Problem('gone', 'This file couldn\'t be fetched in all the days it was tried, and is not asked for any more.') : err;
    }
  },
});

/** Whether a right is there, as far as the service says it. */
export type Right = 'there' | 'missing' | 'unknown';

/** Asks once in a run, and once more only if the whole service was in trouble. */
export function askedOnce<T = Right>(ask: () => Promise<T>): () => Promise<T> {
  let known: Promise<T> | undefined;
  return () =>
    (known ??= ask().catch((err: unknown) => {
      known = undefined;
      throw err;
    }));
}

/**
 * For services where files need a right of their own. A file that is refused while the right is there is noted as missing
 * for good, and nothing waits for it. Only a right that is missing for sure is told, and the file is fetched once it is
 * there. As long as nobody can say, the file is tried again like any other in trouble. `waits`: true to try it again
 * also when the right is there, because the refusal may still pass.
 */
export async function refusedFile(err: unknown, right: () => Promise<Right>, o: { readonly file: string | (() => string); readonly right: string; readonly waits?: () => boolean }): Promise<unknown> {
  if (!(err instanceof Problem) || err.kind !== 'permission') return err;
  const is = await right();
  if (is === 'missing') return new Problem('permission', o.right, err.more);
  const file = typeof o.file === 'string' ? o.file : o.file();
  return is === 'there' && !o.waits?.() ? new Problem('gone', file, err.more) : new Problem('service', file, { ...err.more, status: 403 });
}
