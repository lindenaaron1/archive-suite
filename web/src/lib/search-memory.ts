// The last search as it was left, so that "Back" from an item leads to the same rows, ticks and place on the page.
import type { Hit, SearchAnswer } from '../../../core/client/types.js';
import { cameBack } from './router';

export interface SearchMemory {
  readonly href: string;
  readonly items: readonly Hit[];
  readonly answer: SearchAnswer;
  readonly picked: readonly string[];
  /** How far the page was scrolled, counted from the top of the list. */
  readonly place: number;
}
let last: SearchMemory | null = null;
export const rememberSearch = (m: SearchMemory): void => { last = m; };
export const forgetSearch = (): void => { last = null; };
/** Where the last search stands. */
export const lastSearch = (): string | null => last?.href ?? null;
/** What was found there, when the person comes back to it. A search that is opened anew asks the archive again. */
export const leftAs = (href: string): SearchMemory | null => (last?.href === href && cameBack() ? last : null);
