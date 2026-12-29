import { isCursor, Problem } from '../../core/contract.js';
import { isWhole, type Care } from '../../core/careful/care.js';
import type { Stream } from '../../core/many.js';

/**
 * One part of several for walkMany, such as a table, a region or a list. Its trouble is its own as long as the service
 * still answers `probe`: the other parts go on, and the connection says which one doesn't.
 */
export const partOf = (care: Care, s: Stream, probe: () => Promise<unknown>): Stream => ({
  ...s,
  async *walk(at, older) {
    try {
      for await (const x of s.walk(at, older)) {
        // A place says that the service answered, also when there was nothing new. Nobody asks for what stands behind the last one.
        if (isCursor(x)) care.works(s.key);
        yield x;
      }
      care.works(s.key);
    } catch (err) {
      if (err instanceof Problem && err.kind === 'service')
        await probe().catch((all: unknown) => {
          if (isWhole(all)) throw all;
        });
      await care.only(s.key, s.name, err);
    }
  },
});
