/** Joining: screens cut out of a made-up long page are put together again, and the result is the page, row for row. */
import { describe, expect, it } from 'vitest';
import { guesses, joins, moved, pictureNames, pieces, rowMarks, rowsPerPicture } from '../src/join.js';

const WIDTH = 7;
/** A page whose every row is different, except in the empty stretches. */
function page(rows: number, empty: (y: number) => boolean = () => false): Uint8ClampedArray {
  const d = new Uint8ClampedArray(rows * WIDTH * 4).fill(255);
  for (let y = 0; y < rows; y++) {
    if (empty(y)) continue;
    for (let x = 0; x < WIDTH; x++) {
      const i = (y * WIDTH + x) * 4;
      d[i] = (y * 31 + x) & 255;
      d[i + 1] = (y >> 3) & 255;
      d[i + 2] = (y * 7) & 255;
    }
  }
  return d;
}
const cutOut = (p: Uint8ClampedArray, from: number, rows: number) => p.slice(from * WIDTH * 4, (from + rows) * WIDTH * 4);
const marks = (p: Uint8ClampedArray, from: number, rows: number) => rowMarks(cutOut(p, from, rows), WIDTH, rows);

/** Joins as capture.ts does. `off`: how far the page stops from where the scrolling says. */
function join(p: Uint8ClampedArray, screen: number, step: number, off: (n: number) => number): number[] {
  const rows = p.length / WIDTH / 4;
  const taken: number[] = Array.from({ length: Math.min(screen, rows) }, (_, y) => y);
  let at = 0;
  let before = marks(p, 0, screen);
  for (let n = 0; at + screen < rows; n++) {
    const said = Math.min(step, rows - screen - at);
    const next = Math.min(rows - screen, at + said + off(n));
    const after = marks(p, next, screen);
    const m = moved(before, after, [said], 40);
    for (let y = screen - m; y < screen; y++) taken.push(next + y);
    at = next;
    before = after;
  }
  return taken;
}

describe('joining the screens', () => {
  it('gives every row of the page once, in order', () => {
    const p = page(1234);
    expect(join(p, 200, 150, () => 0)).toEqual(Array.from({ length: 1234 }, (_, y) => y));
  });
  it('finds the right row when the page stops a row or two away from where it should', () => {
    const p = page(2000);
    expect(join(p, 200, 150, (n) => [0, 1, -1, 2, -2][n % 5])).toEqual(Array.from({ length: 2000 }, (_, y) => y));
  });
  it('goes by the scrolling where both screens show only empty space', () => {
    const p = page(1000, (y) => y > 100 && y < 900);
    expect(join(p, 200, 150, () => 0)).toHaveLength(1000);
  });
  it('believes the things on the page when a part above grew meanwhile', () => {
    // The page was scrolled by 150, but 60 rows were put in above: the content went up by 90 only.
    const p = page(600);
    expect(moved(marks(p, 0, 200), marks(p, 90, 200), [150, 90], 40)).toBe(90);
    expect(moved(marks(p, 0, 200), marks(p, 90, 200), [90, 150], 40)).toBe(90);
  });
  it('knows whether the rows prove a join', () => {
    const p = page(900, (y) => y >= 500);
    expect(joins(marks(p, 0, 200), marks(p, 150, 200), 150, 40)).toBe(true);
    // Another part of the page, a join that is a row off, and empty space, which proves nothing.
    expect(joins(marks(p, 0, 200), marks(p, 250, 200), 150, 40)).toBe(false);
    expect(joins(marks(p, 0, 200), marks(p, 151, 200), 150, 40)).toBe(false);
    expect(joins(marks(p, 500, 200), marks(p, 650, 200), 150, 40)).toBe(false);
  });
  it('gives no other guess once something on the page confirms the scrolling', () => {
    // A letter that floats by itself went 50 points less, the part of the page around it as far as the page was scrolled.
    expect(guesses(564, 0, new Map([[514, 3], [564, 1]]), true)).toEqual({ moved: [564], doubt: false });
    // The letter is all that the strip shows, so its own way would fit best.
    const p = page(600);
    const after = marks(p, 150, 200);
    const floats = Uint32Array.from(after, (_, y) => (y < 50 ? 0 : after[y - 50]));
    expect(moved(marks(p, 0, 200), floats, [150, 100], 40)).toBe(100);
    expect(moved(marks(p, 0, 200), floats, guesses(150, 0, new Map([[100, 2], [150, 1]]), true).moved, 40)).toBe(150);
  });
  it('lets the pictures decide when something above grew and one thing stayed at its place all the same', () => {
    expect(guesses(150, 60, new Map([[90, 2], [150, 1]]), true)).toEqual({ moved: [150, 90], doubt: false });
    expect(guesses(150, 60, new Map([[90, 2]]), true)).toEqual({ moved: [90, 150], doubt: false });
  });
  it('doubts the scrolling only when nothing confirms it and the page has another height', () => {
    // A list that uses its rows again: a row is found elsewhere, or not among those that went up at all.
    for (const votes of [new Map([[160, 1]]), new Map<number, number>()]) {
      expect(guesses(560, 0, votes, true)).toEqual({ moved: [560, ...votes.keys()], doubt: false });
      expect(guesses(560, -40, votes, true).doubt).toBe(true);
      expect(guesses(560, -40, votes, false).doubt).toBe(false);
    }
  });
  it('never goes further than one screen, and never back', () => {
    const p = page(900);
    expect(moved(marks(p, 0, 200), marks(p, 600, 200), [600], 40)).toBe(200);
    expect(moved(marks(p, 0, 200), marks(p, 0, 200), [-5], 40)).toBe(0);
    expect(moved(marks(p, 0, 200), marks(p, 0, 200), [], 40)).toBe(0);
  });
});

describe('several pictures', () => {
  it('leaves no row out and draws none twice', () => {
    for (const most of [1, 7, 100, 1000]) {
      const rows: number[][] = [];
      let have = 0;
      for (const n of [90, 7, 200, 1, 0, 302]) {
        for (const p of pieces(have, n, most)) for (let i = 0; i < p.rows; i++) (rows[p.picture] ??= [])[p.to + i] = have + p.from + i;
        have += n;
      }
      expect(rows.flat()).toEqual(Array.from({ length: 600 }, (_, y) => y));
      expect(rows.every((r, i) => (i < rows.length - 1 ? r.length === most : r.length <= most))).toBe(true);
    }
  });
  it('keeps each picture small enough to be drawn and opened, also on dense screens', () => {
    for (const w of [320, 1440, 2880, 7680]) {
      expect(rowsPerPicture(w)).toBeLessThanOrEqual(12_000);
      expect(rowsPerPicture(w) * w).toBeLessThanOrEqual(24_000_000);
    }
  });
  it('names them so that they sort', () => {
    expect(pictureNames(1)).toEqual(['page.png']);
    expect(pictureNames(3)).toEqual(['page-1-of-3.png', 'page-2-of-3.png', 'page-3-of-3.png']);
    const many = pictureNames(12);
    expect([...many].sort()).toEqual(many);
  });
});
