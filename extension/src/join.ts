/** The arithmetic of joining: where one screen goes on in the next, and which picture each row belongs to. */

/** A number for each row of a picture (RGBA). Rows that look the same have the same number. */
export function rowMarks(data: Uint8ClampedArray, width: number, height: number): Uint32Array {
  const marks = new Uint32Array(height);
  for (let y = 0, i = 0; y < height; y++) {
    let h = 2166136261;
    for (let x = 0; x < width; x++, i += 4) h = Math.imul(h ^ (data[i] | (data[i + 1] << 8) | (data[i + 2] << 16)), 16777619);
    marks[y] = h >>> 0;
  }
  return marks;
}

/**
 * How many rows the page moved up between two screens. `guesses` say where it should be (from the scrolling, and from
 * where things on the page have gone). The rows that both screens show decide: the guess that fits them best counts,
 * moved by a row or two if need be, because zoomed pages stop between two rows. The first guess counts if the rows say nothing.
 */
export function moved(before: Uint32Array, after: Uint32Array, guesses: readonly number[], compare: number, reach = 2): number {
  const rows = before.length;
  const within = (m: number) => Math.min(Math.max(Math.round(m), 0), rows);
  let best = within(guesses[0] ?? 0);
  let bestFit = 0;
  for (const guess of guesses) {
    for (let k = 0; k <= reach * 2; k++) {
      // 0, 1, -1, 2, -2: the nearest first.
      const m = Math.round(guess) + (k % 2 ? (k + 1) / 2 : -k / 2);
      if (m < 0 || m > rows) continue;
      let fit = 0;
      for (let y = Math.max(rows - compare, m, 1); y < rows; y++) {
        // A row that looks like the one above it (empty space) fits everywhere, so it proves nothing.
        if (before[y] === after[y - m] && before[y] !== before[y - 1]) fit++;
      }
      if (fit > bestFit) {
        bestFit = fit;
        best = m;
      }
    }
  }
  return best;
}

/**
 * Where the next screen should go on. `scrolled`: how far the page was scrolled. `grown`: how much higher the page became
 * meanwhile. `votes`: how far the things went that both screens show, and how many of them went as far. `there`: whether
 * any of them was still there.
 */
export function guesses(scrolled: number, grown: number, votes: ReadonlyMap<number, number>, there: boolean): { readonly moved: number[]; readonly doubt: boolean } {
  const said = [...votes].sort((a, b) => b[1] - a[1]).map(([m]) => m);
  const near = (to: number) => said.some((m) => Math.abs(m - to) <= 1);
  // Something above that went away or came explains a difference if the whole page is lower or higher by as much.
  const because = scrolled - grown;
  // Once something confirms the scrolling, what a thing that moves by itself says is no guess: its own picture would fit best.
  if (near(scrolled)) return { moved: Math.abs(grown) > 1 && near(because) ? [scrolled, because] : [scrolled], doubt: false };
  if (near(because)) return { moved: [because, scrolled], doubt: false };
  // Lists that use their rows again for other posts move them about, so a single row proves nothing against the scrolling.
  // Nor is it a reason for doubt, as long as the page is as high as before.
  if (!said.length || votes.get(said[0]) === 1) return { moved: [scrolled, ...said].slice(0, 5), doubt: there && grown !== 0 };
  return { moved: [...said, scrolled].slice(0, 5), doubt: false };
}

/** Whether the rows themselves prove that the page moved up by `m`: most of those that say something in the strip both screens show are the same. */
export function joins(before: Uint32Array, after: Uint32Array, m: number, compare: number): boolean {
  let say = 0;
  let same = 0;
  for (let y = Math.max(before.length - compare, m, 1); y < before.length; y++) {
    if (before[y] === before[y - 1]) continue;
    say++;
    if (before[y] === after[y - m]) same++;
  }
  return same >= 3 && same * 2 >= say;
}

/** Pictures higher than this are hard to open, and a browser draws none higher than 16,384 rows. */
export const MOST_ROWS = 12_000;
/** Points of one picture. Four bytes each are needed while it is drawn. */
export const MOST_POINTS = 24_000_000;

export const rowsPerPicture = (width: number): number => Math.max(1, Math.min(MOST_ROWS, Math.floor(MOST_POINTS / width)));

export interface Piece {
  /** Which picture, from 0. */
  readonly picture: number;
  /** First row in that picture. */
  readonly to: number;
  /** First row in what is added. */
  readonly from: number;
  readonly rows: number;
}

/** Where `rows` rows go that are added after `have` rows. A row is never cut and never drawn twice. */
export function pieces(have: number, rows: number, most: number): Piece[] {
  const out: Piece[] = [];
  for (let from = 0; from < rows; ) {
    const at = have + from;
    const n = Math.min(rows - from, most - (at % most));
    out.push({ picture: Math.floor(at / most), to: at % most, from, rows: n });
    from += n;
  }
  return out;
}

export function pictureNames(n: number): string[] {
  const digits = String(n).length;
  return n === 1 ? ['page.png'] : Array.from({ length: n }, (_, i) => `page-${String(i + 1).padStart(digits, '0')}-of-${n}.png`);
}
