/** What the button is doing, as its window shows it. It lies in the browser's memory only and is gone when the browser is closed. */
import type { Outcome } from './queue.js';

export interface Now {
  readonly state: 'working' | 'kept' | 'waits' | 'problem';
  readonly text: string;
  readonly more?: string;
  readonly tabId?: number;
  /** The page it is about. */
  readonly url?: string;
  /** The number of the copy it is about, among the pages that wait. */
  readonly id?: string;
  /** The copy was put on this computer. From then on it can only be sent, or deleted by the person. */
  readonly stored?: boolean;
  /** What to say as soon as the archive has the copy. It is settled before the copy is sent. */
  readonly then?: Then;
  /** Something is missing in what was kept. */
  readonly part?: boolean;
  readonly at: string;
  /** The next page of the weekly round opens now. */
  readonly next?: boolean;
}

export interface Then {
  readonly text: string;
  readonly more: string;
  readonly part: boolean;
}

/** What became of the copy the button's window is about, whichever run sent it. */
export interface Last {
  readonly id: string;
  readonly outcome: Outcome;
}

export type Message =
  | { readonly do: 'archive'; readonly tabId: number }
  /** `again`: also the pages that the archive refused. */
  | { readonly do: 'send'; readonly again?: boolean }
  /** The button's window is open. If the browser had ended the part in the background, this starts it. */
  | { readonly do: 'hello' }
  | { readonly do: 'connected' }
  | { readonly do: 'disconnected' }
  | { readonly do: 'changed' }
  | { readonly do: 'round' }
  | { readonly do: 'skip' }
  | { readonly do: 'stop' };

/** Pages of the browser itself, its store and its settings. */
export const NO_PAGE = 'The browser lets no button work on this page. Open an ordinary web page.';

export const many = (n: number, one: string, more = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : more}`;

/**
 * How wrong the clock of this computer was, in words. `ahead`: seconds. A page can wait before it is sent, so a clock that was
 * ahead was so by at least this much, and one that was behind by at most this much.
 */
export function clockWords(ahead: number): string {
  const s = Math.abs(ahead);
  const [n, unit] = s >= 2 * 86_400 ? [s / 86_400, 'day'] : s >= 2 * 3600 ? [s / 3600, 'hour'] : [s / 60, 'minute'];
  return `The clock of this computer was ${ahead > 0 ? 'at least' : 'about'} ${many(Math.round(n), unit)} ${ahead > 0 ? 'ahead' : 'behind'}, so the time of the page is wrong. The archive has a note of it. Set the clock right if it is still wrong.`;
}
