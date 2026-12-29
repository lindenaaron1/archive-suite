/** Page marks of a service, saved between two runs. */
import { markRanOut } from '../../core/paging.js';

/**
 * Reads pages. A saved mark that the service doesn't know any more: the list is read again from its first page, and what
 * is stored already isn't stored twice. A mark that was given in this run and is refused is a fault.
 */
export function fromMark<T>(get: (mark?: string) => Promise<T>, next: (page: T) => string | undefined, ranOut: (err: unknown) => boolean = markRanOut): (mark?: string) => Promise<T> {
  const made = new Set<string>();
  return async (mark) => {
    let page: T;
    try {
      page = await get(mark);
    } catch (err) {
      if (mark === undefined || made.has(mark) || !ranOut(err)) throw err;
      page = await get();
    }
    const n = next(page);
    if (n !== undefined) made.add(n);
    return page;
  };
}
