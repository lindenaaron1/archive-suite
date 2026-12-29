import { expect, it } from 'vitest';
import { Problem } from '../../core/contract.js';
import { fromMark } from './marks.js';

it('begins again for a saved mark that ran out, and never for one of the same run', async () => {
  let good = true;
  const asked: Array<string | undefined> = [];
  const page = fromMark(
    async (mark) => {
      asked.push(mark);
      if (mark === 'old' || (mark && !good)) throw new Problem('format', 'Bad mark.', { status: 400 });
      return { next: 'two' };
    },
    (p) => p.next,
  );
  expect(await page('old')).toEqual({ next: 'two' });
  expect(asked).toEqual(['old', undefined]);
  await page('two');
  good = false;
  await expect(page('two')).rejects.toThrow('Bad mark.');
});
