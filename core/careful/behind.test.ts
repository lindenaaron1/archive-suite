import { describe, expect, it } from 'vitest';
import type { Ctx, Json } from '../contract.js';
import { WALK_BYTES } from '../place.js';
import { NoRoom, type Behind } from './behind.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The second walk by hand: a page of the usual one was saved at `sure`. */
function hand(behind?: Behind) {
  const at = { now: Date.parse('2026-03-02T12:00:00Z'), sure: 'page 1' as Json, short: false };
  const room = new NoRoom(behind, () => at.sure, () => at.now);
  const said = (): string[] => {
    const told: string[] = [];
    room.tell({ problemWith: (_part: string, p: Error) => void told.push(p.message) } as unknown as Ctx, 'The list');
    return told;
  };
  /** One page of the second walk. `bad`: finds no room; `refused`: lacks a right. Gives those that were asked for. */
  const page = (ids: readonly string[], o: { readonly bad?: string; readonly refused?: string; readonly shortAt?: string; readonly to: Json }) => {
    const asked: string[] = [];
    for (const id of ids) {
      at.short = id === o.shortAt;
      if (room.passes(id)) continue;
      asked.push(id);
      if (id === o.bad || id === o.refused) room.add(id, id === o.refused);
    }
    at.short = false;
    return { asked, on: room.reached(o.to) };
  };
  const begin = () => room.begin(() => at.short);
  return { at, room, said, page, begin };
}

describe('the second walk', () => {
  it('stops at the first file that finds no room, and goes on from there the next time', () => {
    const { room, page, begin } = hand({ at: 'page 1', files: 4 });
    const ids = ['a', 'b', 'c', 'd'];
    begin();
    expect(page(ids, { bad: 'b', to: 'page 2' })).toEqual({ asked: ['a', 'b'], on: false });
    expect(room.behind).toMatchObject({ at: 'page 1', from: 'b' });
    begin();
    expect(page(ids, { to: 'page 2' })).toEqual({ asked: ['b', 'c', 'd'], on: true });
    expect(room.behind).toMatchObject({ at: 'page 2' });
    expect(room.behind!.from).toBeUndefined();
  });

  it('goes on in the middle of a page that takes longer than a run', () => {
    const { room, page, begin } = hand({ at: 'page 1', files: 4 });
    begin();
    expect(page(['a', 'b', 'c'], { shortAt: 'c', to: 'page 2' })).toEqual({ asked: ['a', 'b'], on: false });
    expect(room.behind).toMatchObject({ at: 'page 1', from: 'c' });
  });

  it('goes past files that lack a right, and comes back to the first of them when there is room, or after a week', () => {
    const { at, room, page, begin, said } = hand({ at: 'page 1', files: 4 });
    begin();
    expect(page(['a', 'b'], { to: 'page 2' }).on).toBe(true);
    expect(page(['c', 'd'], { refused: 'c', to: 'page 3' })).toEqual({ asked: ['c', 'd'], on: true });
    expect(page(['e', 'f'], { refused: 'f', to: 'page 4' }).on).toBe(true);
    room.atEnd();
    // Some services give things only in later runs, so the end is walked for two days.
    expect([room.due(true), room.behind]).toMatchObject([false, { at: 'page 4' }]);
    expect(said()).toEqual([expect.stringContaining('no more room for files that lack a right. More files are missing')]);
    at.now += 2 * DAY;
    expect(room.due(false)).toBe(true);
    begin();
    room.atEnd();
    expect(room.behind).toMatchObject({ at: 'page 2', rights: true });
    expect(said()).toHaveLength(1);
    expect([room.due(false), room.due(true)]).toEqual([false, true]);
    at.now += 7 * DAY;
    expect(room.due(false)).toBe(true);
    begin();
    expect(page(['c', 'd', 'e', 'f'], { to: 'page 4' }).on).toBe(true);
    room.atEnd();
    expect(said()).toEqual([]);
    at.now += 2 * DAY;
    begin();
    room.atEnd();
    expect(room.behind).toBeUndefined();
  });

  it('waits for room while only files that lack a right were left out, and begins at once for any other', () => {
    const { at, room, said } = hand();
    room.passes('a');
    room.add('a', true);
    room.settle();
    expect(room.behind).toMatchObject({ at: 'page 1', from: 'a', files: 1, rights: true });
    expect(room.due(false)).toBe(false);
    at.sure = 'page 9';
    room.passes('b');
    room.add('b', true);
    room.settle();
    expect([room.behind, room.due(false)]).toMatchObject([{ at: 'page 1', files: 2 }, false]);
    expect(said()).toEqual([expect.stringContaining('2 more files are missing')]);
    room.passes('c');
    room.add('c');
    room.settle();
    expect([room.behind, room.due(false)]).toMatchObject([{ at: 'page 1', files: 3 }, true]);
    expect(said()).toEqual([expect.stringMatching(/^The list is full\. 3 more files are missing/)]);
  });

  it('says no number once it has begun, for nobody knows then how many are left', () => {
    const { begin, said } = hand({ at: 'page 1', files: 1214 });
    expect(said()).toEqual([expect.stringContaining('1214 more files are missing')]);
    begin();
    expect(said()).toEqual([expect.stringMatching(/^The list is full\. More files are missing/)]);
  });

  it('comes back to the beginning for a file that had to make room on the list', () => {
    const one = hand();
    one.room.passes('x');
    one.room.add('x', true);
    one.room.putOff();
    one.room.settle();
    expect(one.room.behind).toMatchObject({ at: null, rights: true, files: 2 });
    expect(one.room.behind!.from).toBeUndefined();
    // It is under way already: it goes on, and then begins again.
    const two = hand({ at: 'page 5', files: 1 });
    two.room.putOff();
    expect(two.room.behind).toMatchObject({ at: 'page 5', back: { at: null } });
    const none = hand();
    none.room.putOff();
    expect(none.room.behind).toMatchObject({ at: null, rights: true });
  });

  it('keeps its places within the room of one', () => {
    const large = (n: number) => 'x'.repeat(n * WALK_BYTES);
    const { room } = hand({ at: large(0.3), files: 1, back: { at: large(0.3) } });
    room.fit(large(0.3));
    expect(room.behind).toEqual({ at: large(0.3), files: 1, back: { at: large(0.3) } });
    room.fit(large(0.5));
    expect(room.behind).toEqual({ at: large(0.3), files: 1, back: { at: null } });
    room.fit(large(0.8));
    expect(room.behind).toEqual({ at: null, files: 1, back: { at: null } });
  });
});
