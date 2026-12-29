/** The weekly reminder and the person's own list of pages. It only opens them; each one is archived by a click. */
import { Sorry } from './line.js';

export interface Reminder {
  readonly on: boolean;
  /** 0 is Sunday. */
  readonly day: number;
  /** "09:00", in the time of this computer. */
  readonly time: string;
  readonly pages: readonly string[];
}
export interface Round {
  readonly pages: readonly string[];
  /** The page that is open now, from 0. */
  readonly at: number;
  readonly tabId: number;
}

export const NO_REMINDER: Reminder = { on: false, day: 1, time: '09:00', pages: [] };
export const MOST_PAGES = 50;

/** The next time after `now` that it is this day and this time here, also in the week the clocks change. */
export function nextTime(now: Date, day: number, time: string): Date {
  const [h, m] = time.split(':').map(Number);
  for (let ahead = (day - now.getDay() + 7) % 7; ; ahead += 7) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead, h, m);
    if (d > now) return d;
  }
}

/** One address in each line. */
export function readPages(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    let u: URL | undefined;
    try {
      u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(line) ? line : `https://${line}`);
    } catch {
      u = undefined;
    }
    if (!u || !/^https?:$/.test(u.protocol) || !/\./.test(u.hostname)) throw new Sorry(`This is no address of a web page: ${line.slice(0, 100)}`);
    if (!out.includes(u.href)) out.push(u.href);
  }
  if (out.length > MOST_PAGES) throw new Sorry(`The list takes ${MOST_PAGES} pages at the most.`);
  return out;
}
