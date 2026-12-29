import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Hit, SearchAnswer } from '../../core/client/types.js';
import { itemsOf, moreOf } from '../src/lib/show';
import { NoRows, Row } from '../src/pages/Archive';

const seen = (a: Partial<SearchAnswer>, filters = {}, busy = false): string => renderToStaticMarkup(<NoRows answer={{ items: [], total: 0, notes: [], waiting: false, ...a }} filters={filters} busy={busy} onMore={() => undefined} />).replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/\s+/g, ' ').trim();

describe('a search without rows', () => {
  it('a row of the list says that the sender of its item is in doubt', () => {
    const hit: Hit = { id: 'a1', connector: 'journal-mail', service: 'Journal e-mail', connection: 'c1', account: 'pat@example.com', kind: 'message', sentAt: '2026-03-02T14:00:00.000Z', sentAtKnown: true, capturedAt: '2026-03-02T14:00:05.000Z', title: 'Shares', people: 'Pat', snippet: 'Please sell', version: 1, byHand: false, files: 0, unread: false, readByComputer: false };
    const row = (h: Hit): string => renderToStaticMarkup(<Row hit={h} zone="UTC" picked={false} onPick={() => undefined} />);
    expect(row({ ...hit, doubt: true })).toContain('Sender in doubt');
    expect(row(hit)).not.toContain('in doubt');
  });
  it('never says that nothing is there before everything was looked through', () => {
    const stopped = { next: 'x', atLeast: true, stopped: { read: 9, of: 40 } } as const;
    for (const filters of [{}, { q: ['garden'] }]) {
      expect(seen(stopped, filters)).toBe('Nothing to show so far The archive is large, and not all of it was looked through yet. Look further');
      expect(seen({ ...stopped, total: 3 }, filters)).toContain('3 or more items found. They are shown as soon as');
    }
    expect(seen(stopped, {}, true)).toMatch(/Looking$/);
    expect(seen({}, { q: ['garden'] })).toContain('Nothing was found');
    expect(seen({})).toContain('The archive is empty');
  });
  it('says neither that nothing is there nor that the archive is empty while the search holds only a part', () => {
    for (const filters of [{}, { q: ['garden'] }]) expect(seen({ part: true, atLeast: true }, filters)).toMatch(/^Nothing was found so far The search doesn't hold the whole archive/);
  });
  it('says when the number is only what was found so far', () => {
    expect([itemsOf({ total: 1 }), itemsOf({ total: 1200 }), itemsOf({ total: 1200, atLeast: true })]).toEqual(['1 item', '1,200 items', '1,200 or more items']);
    expect([moreOf(50, { total: 1200 }), moreOf(50, { total: 1200, atLeast: true })]).toEqual(['Show more (50 of 1,200)', 'Show more (50 of 1,200 or more)']);
  });
});
