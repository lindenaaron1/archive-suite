/**
 * The lines of a chat that WhatsApp exported. How a line begins depends on the phone and its language:
 *   [02.03.26, 15:05:12] Kim: Hello          iPhone
 *   3/2/26, 3:05 PM - Kim: Hello             Android
 * Nothing in the file says which language it is. So all common forms are understood, and what a file does once it does in
 * each line: a text somebody pasted into a message doesn't start a new one.
 */
import { zonedToUtc } from '../../core/time.js';

/** Marks for the direction of writing. WhatsApp puts them before dates, names and its own words. */
const MARK = /[\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069\ufeff]/;
const MARKS = new RegExp(MARK.source, 'g');
export const unmarked = (s: string): string => s.replace(MARKS, '');
export const startsWithMark = (s: string): boolean => /^\u200e/.test(s);

/** Longer than this no beginning of a line is. */
const HEAD = 100;
/** Zeros of the digits that phones use beside 0 to 9: Arabic, Persian, Hindi, Bengali, Burmese and others. */
const ZEROS = [0x660, 0x6f0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xe50, 0x1040, 0xff10];

/** The beginning of a line in plain signs, and where each of them stands in the line. */
function plainHead(line: string): { readonly text: string; readonly at: readonly number[] } {
  let text = '';
  const at: number[] = [];
  for (let i = 0; i < line.length && i < HEAD; i++) {
    const c = line[i];
    if (MARK.test(c)) continue;
    const code = line.charCodeAt(i);
    const zero = code < 0x660 ? undefined : ZEROS.find((z) => code >= z && code < z + 10);
    text += zero !== undefined ? String(code - zero) : /[\s\u202f\u00a0]/.test(c) ? ' ' : c === '\u060c' ? ',' : c;
    at.push(i);
  }
  at.push(Math.min(line.length, HEAD));
  return { text, at };
}

const DATE = String.raw`(\d{1,4})( ?[./年년-] ?)(\d{1,2})( ?[./月월-] ?)(\d{1,4})([日일.]?)`;
const TIME = String.raw`(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?`;
/** Words beside the time, such as "PM", "klo" or "下午". */
const WORD = String.raw`([^\d:[\]]{0,20}?)`;
const DATE_FIRST = new RegExp(String.raw`^(\[?)${DATE}${WORD}${TIME}${WORD}(\] ?| [-–] |, )`, 'u');
const TIME_FIRST = new RegExp(String.raw`^(\[?)${TIME}${WORD}${DATE}(\] ?| [-–] )`, 'u');

const letters = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{M}]/gu, '');
const PM = new Set(['pm', '下午', '晚上', '中午', '오후', '午後', 'م', 'مساء', 'μμ', 'du', 'ch', 'ös', 'ptg', 'अपराह्न', 'मउ', 'অপরাহ্ণ', 'بظ', 'אחהצ']);
const AM = new Set(['am', '上午', '凌晨', '早上', '清晨', '오전', '午前', 'ص', 'صباحا', 'πμ', 'de', 'sa', 'öö', 'pg', 'पूर्वाह्न', 'मपू', 'পূর্বাহ্ণ', 'قظ', 'לפנהצ']);
/** Words that say nothing about the half of the day: "2.3.2026 klo 15.05", "2.03.26 г., 15:05 ч." */
const SILENT = new Set(['', 'klo', 'kl', 'à', 'a', 'um', 'uhr', 'г', 'ч', 'om', 'at', 'в', 'h', 'alle', 'ore', 'às', 'lúc']);

export interface Head {
  /** The same in each line of one file. */
  readonly form: string;
  /** As they stand there. Which of the first two is the day is known only from the whole file, unless the year is first. */
  readonly a: number;
  readonly b: number;
  readonly year: number;
  readonly yearFirst: boolean;
  /** "/" leaves open which number is the day. */
  readonly sign: string;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  /** A word beside the time that this program doesn't know, though the clock may have twelve hours. */
  readonly unknown?: string;
  /** What follows: the sender and the words, as they stand in the line. */
  readonly rest: string;
}

/** The beginning of a message, or undefined for a line that goes on with the message before it. */
export function headOf(line: string): Head | undefined {
  if (!/^[^A-Za-z]/.test(line)) return undefined;
  const { text, at } = plainHead(line);
  const d = DATE_FIRST.exec(text);
  const t = d ? undefined : TIME_FIRST.exec(text);
  const m = d ?? t;
  if (!m) return undefined;
  const [x, s1, y, s2, z, s3] = d ? m.slice(2, 8) : m.slice(6, 12);
  const [h, min, sec] = d ? m.slice(9, 12) : m.slice(2, 5);
  const words = d ? [letters(m[8]), letters(m[12])] : [letters(m[5])];
  const end = m[m.length - 1].trim();
  if ((m[1] === '[') !== (end === ']')) return undefined;
  // "2026년 3월 2일 오후 3:05, Kim : Hello" is the only form with a comma in this place.
  if (end === ',' && !s1.includes('년')) return undefined;
  const yearFirst = x.length === 4 || /[年년]/.test(s1);
  if (!yearFirst && z.length !== 2 && z.length !== 4) return undefined;
  const pm = words.some((w) => PM.has(w));
  const am = !pm && words.some((w) => AM.has(w));
  const unknown = pm || am ? undefined : words.find((w) => !SILENT.has(w));
  let hour = Number(h);
  if (pm && hour < 12) hour += 12;
  if (am && hour === 12) hour = 0;
  // Some phones count the hours from 1 to 24. The first one after midnight is 24 then, with the new day before it.
  if (hour === 24 && !pm && !am) hour = 0;
  if (hour > 23 || Number(min) > 59 || Number(sec ?? 0) > 59) return undefined;
  const written = yearFirst ? x : z;
  const year = written.length <= 2 ? 2000 + Number(written) : Number(written);
  return {
    form: [m[1], d ? 'date' : 'time', yearFirst, s1.trim(), s2.trim(), s3, written.length, sec !== undefined, end].join(' '),
    a: yearFirst ? Number(y) : Number(x),
    b: yearFirst ? Number(z) : Number(y),
    year: year > 2400 ? year - 543 : year,
    yearFirst,
    sign: s1.trim(),
    hour,
    minute: Number(min),
    second: Number(sec ?? 0),
    ...(unknown ? { unknown } : {}),
    rest: line.slice(at[m[0].length] ?? line.length),
  };
}

export type Order = 'dmy' | 'mdy';

/** Finds out from all lines of a file whether the day or the month stands first. */
export class OrderFinder {
  private first: Head | undefined;
  private firstAbove = false;
  private secondAbove = false;
  /** Lines whose day and month differ, so that the order matters. */
  private open = false;
  private last: { dmy: number; mdy: number } | undefined;
  private back = { dmy: 0, mdy: 0 };
  private byFiles = { dmy: 0, mdy: 0 };

  constructor(private readonly latest: number) {}

  add(h: Head): void {
    this.first ??= h;
    if (h.yearFirst) return;
    if (h.a > 12) this.firstAbove = true;
    if (h.b > 12) this.secondAbove = true;
    if (h.a !== h.b) this.open = true;
    const at = (month: number, day: number) => Date.UTC(h.year, month - 1, day, h.hour, h.minute, h.second);
    const now = { dmy: at(h.b, h.a), mdy: at(h.a, h.b) };
    // Two days: phones travel, and clocks are set.
    const slack = 48 * 3600_000;
    for (const o of ['dmy', 'mdy'] as const) if ((this.last && now[o] < this.last[o] - slack) || now[o] > this.latest + slack) this.back[o] += 1;
    this.last = now;
    // WhatsApp writes the day into the names of its files, always with the year first.
    const named = /(?:^|\D)(20\d{2})-?(\d{2})-?(\d{2})(?:-\d\d-\d\d-\d\d\.|-WA\d{4})/.exec(h.rest.slice(0, 1000));
    if (named && h.a !== h.b && Number(named[1]) === h.year) {
      if (Number(named[2]) === h.b && Number(named[3]) === h.a) this.byFiles.dmy += 1;
      if (Number(named[2]) === h.a && Number(named[3]) === h.b) this.byFiles.mdy += 1;
    }
  }

  /** "both": the dates contradict each other. Undefined: it can't be decided. */
  order(): Order | 'both' | undefined {
    if (this.firstAbove && this.secondAbove) return 'both';
    if (this.firstAbove) return 'dmy';
    if (this.secondAbove) return 'mdy';
    if (!this.open) return 'dmy'; // the year is first, or day and month are the same number everywhere
    // Nobody writes the month first with a point or a line between the numbers.
    if (this.first && this.first.sign !== '/') return 'dmy';
    const { dmy, mdy } = this.byFiles;
    if (dmy !== mdy && (!dmy || !mdy)) return dmy ? 'dmy' : 'mdy';
    // A chat goes forward in time. With the wrong order it jumps back, or into the future.
    if (!this.back.dmy !== !this.back.mdy) return this.back.dmy ? 'mdy' : 'dmy';
    return undefined;
  }
}

/** The time as the phone showed it. Undefined: there is no such day. */
export function shownTime(h: Head, order: Order): string | undefined {
  const [month, day] = h.yearFirst || order === 'mdy' ? [h.a, h.b] : [h.b, h.a];
  const d = new Date(Date.UTC(h.year, month - 1, day));
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day || h.year < 2009) return undefined;
  const two = (n: number) => String(n).padStart(2, '0');
  return `${h.year}-${two(month)}-${two(day)} ${two(h.hour)}:${two(h.minute)}:${two(h.second)}`;
}

/** The beginning of an hour as a moment. Clocks are changed at full hours, and asking for each message would take most of the time. */
const hours = new Map<string, readonly [number, number?]>();
const HOUR = 3600_000;

/** The beginning of an hour. In autumn one hour comes twice: then both. */
function beginnings(y: number, m: number, d: number, h: number, timeZone: string): readonly [number, number?] {
  const at = zonedToUtc(y, m, d, h, 0, 0, 0, timeZone).getTime();
  const clock = new Intl.DateTimeFormat('en-US', { timeZone, day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  const shows = clock.format(at);
  if (clock.format(at - HOUR) === shows) return [at - HOUR, at];
  return clock.format(at + HOUR) === shows ? [at, at + HOUR] : [at];
}

/** Messages don't always lie in their order. In the hour that comes twice, a step back of more than this is the second time. */
const STEP_BACK = 120_000;

/**
 * The same as a moment. Many messages have the same minute: the thousandths keep them in the order of the file. `before`
 * is the moment of the message before it.
 */
export function momentOf(shown: string, timeZone: string, nth: number, before?: string): string {
  const [y, m, d, h, min, s] = shown.split(/\D/).map(Number);
  const key = `${timeZone} ${shown.slice(0, 13)}`;
  let start = hours.get(key);
  if (start === undefined) {
    if (hours.size > 5000) hours.clear();
    hours.set(key, (start = beginnings(y, m, d, h, timeZone)));
  }
  const inHour = (min * 60 + s) * 1000 + Math.min(nth, 999);
  const [first, second] = start;
  const again = second !== undefined && before !== undefined && Date.parse(before) - (first + inHour) > STEP_BACK && Date.parse(before) < second + HOUR;
  return new Date((again ? second : first) + inHour).toISOString();
}
