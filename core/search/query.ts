/** Turns what a person types into a question for the search index. */

/** The ways one number is written down in the index: all digits, and the last ten. */
export function phoneForms(text: string): string[] {
  const d = text.replace(/\D/g, '');
  if (d.length < 7 || d.length > 15) return [];
  return d.length > 10 ? [d, d.slice(-10)] : [d];
}

/**
 * A number in groups, in all the ways it can stand in a text: exactly as typed, in one piece, with the 1 of the USA and
 * Canada in front, and in their usual groups.
 */
function numberTerm(typed: string): string | undefined {
  const last = phoneForms(typed).at(-1);
  if (!last) return undefined;
  const forms = [last, ...(last.length === 10 ? [`1${last}`, `${last.slice(0, 3)} ${last.slice(3, 6)} ${last.slice(6)}`] : []), typed.replace(/\D+/g, ' ').trim(), ...phoneForms(typed)];
  return `(${[...new Set(forms)].map((f) => `"${f}"`).join(' OR ')})`;
}

/** Groups of digits in which people write a telephone number, so that a minus in front of the first one means all of it. */
const GROUPED = /^(1 )?(\d{3} )?\d{3} \d{4}$/;

const startsWithDate = (s: string): boolean => /^\d{4}-\d{2}-\d{2}(?!\d)/.test(s);
/** A phrase in quotes, a number in groups, or a word; the first two may have a minus in front. */
const PIECE = /(-?)"([^"]*)"|(?<!\S)(-?)(\+?\(?\d[\d\s().-]{5,18}\d)(?![\w:*])|(\S+)/g;
/** The quotes a phone or a Mac puts in by itself. */
const plainQuotes = (s: string): string => s.replace(/[\u201c-\u201f\u00ab\u00bb]/g, '"');

/**
 * Writing without spaces between words, and Korean, where endings stand on the word. For the index a whole sentence of
 * it is one word. So these words are looked for in the text itself, letter for letter, wherever they stand.
 */
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

export interface Query {
  /** The question for the words by their stem, in FTS5. Empty: there is none. */
  readonly fts: string;
  /** The question for the words as they stand in the text, for those with a star. Holds as well. Empty: there is none. */
  readonly begins: string;
  /** Holds as well: one of `words` stands in the text, or one of the two questions is met. `not`: none of it. */
  readonly also: ReadonlyArray<{ readonly words: readonly string[]; readonly fts: string; readonly begins: string; readonly not: boolean }>;
  /** What was typed with a star, for the marks. */
  readonly starts: readonly string[];
  /** There is nothing to look for in what was typed. */
  readonly empty: boolean;
}

/**
 * Words match by their stem (fees = fee), "words in quotes" as a phrase, word* by its beginning, -word leaves out, OR
 * between words takes either. A stem is shorter than its word (terminated: termin), so a beginning is compared with the
 * whole words, which the index holds too. Everything else that has a meaning in FTS5 is quoted, so no input can be an error. What is
 * left out stands behind all the rest: FTS5 reads `a NOT b c` as "a, unless both b and c are there".
 */
export function readQuery(typed: string): Query {
  type Term = { readonly fts?: string; readonly word?: string; readonly begins?: string };
  const wanted: Term[][] = [];
  const left: Term[] = [];
  let or = false;
  const add = (term: Term, leaveOut: boolean): void => {
    if (leaveOut) return void left.push(term);
    if (or && wanted.length) wanted[wanted.length - 1].push(term);
    else wanted.push([term]);
    or = false;
  };
  const starts: string[] = [];
  const plain = (w: string): Term => (NO_SPACES.test(w) ? { word: w } : { fts: `"${w}"` });
  const word = (whole: string): void => {
    if (/^(OR|AND|NOT)$/.test(whole)) {
      if (whole === 'OR') or = true;
      return;
    }
    const leaveOut = whole.length > 1 && whole.startsWith('-');
    const w = (leaveOut ? whole.slice(1) : whole).replace(/["*]/g, '').trim();
    if (!hasWord(w)) return;
    if (!whole.endsWith('*')) return add(plain(w), leaveOut);
    if (!NO_SPACES.test(w)) starts.push(w);
    // The whole words are kept without their places, so a beginning of several (2024-03*) is looked for in the text.
    add(NO_SPACES.test(w) ? { word: w } : ONE_WORD.test(w) ? { begins: `"${w}"*` } : { word: w, fts: `"${w}"*` }, leaveOut);
  };
  for (const m of plainQuotes(typed.slice(0, 1000)).matchAll(PIECE)) {
    if (m[2] !== undefined) {
      if (hasWord(m[2])) add(plain(m[2].trim()), m[1] === '-');
    } else if (m[4] !== undefined) {
      // "2024 2025" can be one number in groups or two numbers, so both are looked for. Behind a minus only the first of two is left out.
      const parts = /[+(]/.test(m[4]) ? [] : m[4].split(/\s+/).filter(hasWord);
      const two = parts.length > 1;
      const number = startsWithDate(m[4]) || (two && m[3] && !GROUPED.test(m[4].replace(/\D+/g, ' '))) ? undefined : numberTerm(m[4]);
      if (number) add({ fts: two ? `(${number} OR (${parts.map((p) => `"${p}"`).join(' AND ')}))` : number }, m[3] === '-');
      else for (const w of (m[3] + m[4]).split(/\s+/)) if (w) word(w);
    } else word(m[5]);
  }
  if (!wanted.length) return { fts: '', begins: '', also: [], starts, empty: true };
  const of = (g: readonly Term[], what: keyof Term): string[] => g.flatMap((t) => t[what] ?? []);
  /** The groups that one of the two questions can answer alone. */
  const only = (what: 'fts' | 'begins') => wanted.filter((g) => g.every((t) => t[what] && Object.keys(t).length === 1));
  const ask = (what: 'fts' | 'begins') => only(what).map((g) => (g.length > 1 ? `(${of(g, what).join(' OR ')})` : of(g, what)[0])).join(' AND ');
  const all = ask('fts');
  const out = left.filter((t) => !t.word && t.fts).map((t) => t.fts!);
  const alone = [...only('fts'), ...only('begins')];
  const either = (g: readonly Term[], not: boolean) => ({ words: of(g, 'word'), fts: of(g, 'fts').join(' OR '), begins: of(g, 'begins').join(' OR '), not });
  // FTS5 needs something to look for in front of NOT.
  const apart = left.filter((t) => !all || t.word || t.begins);
  return {
    fts: all && out.length ? `(${all})${out.map((x) => ` NOT ${x}`).join('')}` : all,
    begins: ask('begins'),
    also: [...wanted.filter((g) => !alone.includes(g)).map((g) => either(g, false)), ...(apart.length ? [either(apart, true)] : [])],
    starts,
    empty: false,
  };
}

/** What is typed under Person. Nothing is left out there, and a hyphen stands in a name. A part of a number is enough. */
export function readPerson(typed: string): Query {
  const q = readQuery(typed.replace(/["\u201c-\u201f-]/g, ' '));
  const digits = /^[+\d\s().-]+$/.test(typed) ? typed.replace(/\D/g, '') : '';
  return digits.length < 4 ? q : { fts: '', begins: '', also: [{ words: [digits], fts: q.fts, begins: '', not: false }], starts: [], empty: false };
}

/** One word for the index, whatever its writing. */
const ONE_WORD = /^[\p{L}\p{N}]+$/u;
const hasWord = (s: string) => /[\p{L}\p{N}]/u.test(s);

/** What of the input couldn't be used, in plain words, so that a search never quietly looks for less. */
export function notUsed(typed: string, person = ''): string[] {
  const out: string[] = [];
  if (person.trim() && readPerson(person).empty) out.push('There is no name or number under Person.');
  else if (/(^|\s)(NOT\s|-\S)/.test(person)) out.push('Under Person nothing can be left out. A minus or NOT there has no effect.');
  if (/(^|\s)NOT(\s|$)/.test(typed)) out.push('To leave a word out, put a minus in front of it: -word');
  if (typed.trim() && readQuery(typed).empty && !/(^|\s)NOT(\s|$)/.test(typed)) out.push(/(^|\s)-\S*[\p{L}\p{N}]/u.test(plainQuotes(typed)) ? 'Write a word to look for beside the one to leave out.' : 'There is no word in this search.');
  return out;
}
