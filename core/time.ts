/** Times in files that don't name a time zone, in the ways people and programs write them. */

/** The moment at which a clock in this time zone shows these numbers. */
export function zonedToUtc(y: number, m: number, d: number, h: number, min: number, s: number, ms: number, timeZone: string): Date {
  const wanted = Date.UTC(y, m - 1, d, h, min, s, ms);
  let guess = wanted;
  for (let i = 0; i < 3; i++) {
    const off = shown(guess, timeZone) + ms - guess;
    const next = wanted - off;
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

/** The first moment of a day there. Where the clocks go forward at midnight (Cairo, Beirut) the day begins at one. */
export function startOfDay(y: number, m: number, d: number, timeZone: string): Date {
  const day = Date.UTC(y, m - 1, d);
  let at = zonedToUtc(y, m, d, 0, 0, 0, 0, timeZone).getTime();
  while (shown(at, timeZone) < day) at += 900_000;
  return new Date(at);
}

/** What the clock there shows at this moment, as if it were UTC, in full seconds. */
function shown(at: number, timeZone: string): number {
  const p = Object.fromEntries(formatter(timeZone).formatToParts(new Date(at)).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    formatters.set(timeZone, f);
  }
  return f;
}

export function isTimeZone(name: string): boolean {
  try {
    formatter(name);
    return true;
  } catch {
    return false;
  }
}

export type DateOrder = 'mdy' | 'dmy';
/** A longer text is no time. */
const LONGEST = 200;

const NUMERIC = /^\s*(\d{1,4})[./-](\d{1,2})[./-](\d{1,4})(?:[,T\s]+(\d{1,2})[:.](\d{2})(?:[:.](\d{2})(?:[.,](\d{1,6}))?)?\s*([ap])\.?\s?m\.?)?\s*$/i;
const NUMERIC24 = /^\s*(\d{1,4})[./-](\d{1,2})[./-](\d{1,4})(?:[,T\s]+(\d{1,2})[:.](\d{2})(?:[:.](\d{2})(?:[.,](\d{1,6}))?)?)?\s*$/;

/** Do the dates of a file put the day or the month first? Undefined if every one of them could be both. */
export function dateOrderOf(samples: Iterable<string>): DateOrder | undefined {
  for (const sample of samples) {
    const s = sample.slice(0, LONGEST);
    const m = /^\D*(\d{1,2})[./-](\d{1,2})[./-]\d{2,4}/.exec(s);
    if (!m) continue;
    if (Number(m[1]) > 12) return 'dmy';
    if (Number(m[2]) > 12) return 'mdy';
  }
  return undefined;
}

/** Reads a time. A text with its own zone ("Z", "+02:00", "GMT") keeps it; all others are in `timeZone`. */
export function readTime(value: string, timeZone: string, order: DateOrder = 'mdy'): string | undefined {
  if (value.length > LONGEST) return undefined;
  const text = value.replace(/[\u200e\u200f\u202a-\u202e\u202f\u00a0]/g, ' ').trim();
  if (text === '') return undefined;
  if (/^\d{9,16}(\.\d+)?$/.test(text)) {
    const n = Number(text);
    return new Date(n > 1e14 ? n / 1000 : n > 1e11 ? n : n * 1000).toISOString();
  }
  const m = NUMERIC24.exec(text) ?? NUMERIC.exec(text);
  if (m) {
    let [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (m[1].length === 4) [a, b, c] = [a, b, c];
    else {
      const year = m[3].length <= 2 ? 2000 + c : c;
      [a, b, c] = order === 'dmy' ? [year, b, a] : [year, a, b];
    }
    let h = Number(m[4] ?? 0);
    const half = m[8]?.toLowerCase();
    if (half) h = (h % 12) + (half === 'p' ? 12 : 0);
    if (b < 1 || b > 12 || c < 1 || c > 31 || h > 23 || Number(m[5] ?? 0) > 59 || Number(m[6] ?? 0) > 59) return undefined;
    const ms = m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0;
    return zonedToUtc(a, b, c, h, Number(m[5] ?? 0), Number(m[6] ?? 0), ms, timeZone).toISOString();
  }
  if (/(?:Z|[+-]\d{2}:?\d{2}|\b(?:GMT|UTC|[ECMP][SD]T))\)?$/i.test(text)) {
    const d = new Date(text);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  // "March 2, 2026 3:15 PM" and the like: read as UTC, then moved into the zone.
  const d = new Date(`${text} UTC`);
  if (Number.isNaN(d.getTime())) return undefined;
  return zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds(), timeZone).toISOString();
}

/** "1:02:03", "62", "00:45", "1h 2m 3s" as seconds. */
export function readLength(value: string): number | undefined {
  if (value.length > LONGEST) return undefined;
  const t = value.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  const c = /^(?:(\d+):)?(\d{1,3}):(\d{2})(?:\.\d+)?$/.exec(t);
  if (c) return Number(c[1] ?? 0) * 3600 + Number(c[2]) * 60 + Number(c[3]);
  // ISO 8601, as some phone systems write it: "PT3H27M1S".
  const iso = /^p(?:(\d+)d)?(?:t(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:[.,]\d+)?)s)?)?$/.exec(t);
  if (iso && (iso[1] || iso[2] || iso[3] || iso[4])) return Number(iso[1] ?? 0) * 86_400 + Number(iso[2] ?? 0) * 3600 + Number(iso[3] ?? 0) * 60 + Number((iso[4] ?? '0').replace(',', '.'));
  const w = /^(?:(\d+)\s*h\w*)?\s*(?:(\d+)\s*m\w*)?\s*(?:(\d+)\s*s\w*)?$/.exec(t);
  return w && (w[1] || w[2] || w[3]) ? Number(w[1] ?? 0) * 3600 + Number(w[2] ?? 0) * 60 + Number(w[3] ?? 0) : undefined;
}
