// The search of the Archive page and its address: /archive?q=garden&service=gmail&from=2026-01-01
import type { Counts, Kind } from '../../../core/client/types.js';

export const NAMES = ['q', 'person', 'service', 'connection', 'account', 'kind', 'direction', 'conversation', 'from', 'to', 'files', 'byHand', 'unread'] as const;
export type Name = (typeof NAMES)[number];
export const MANY: readonly Name[] = ['service', 'connection', 'account', 'kind'];
export type Filters = Readonly<Partial<Record<Name, readonly string[]>>>;
export type Order = 'newest' | 'oldest' | 'best';

export function filtersFrom(query: URLSearchParams): Filters {
  const out: Partial<Record<Name, string[]>> = {};
  for (const n of NAMES) { const v = query.getAll(n).map((x) => x.trim()).filter(Boolean); if (v.length) out[n] = MANY.includes(n) ? v : v.slice(0, 1); }
  return out;
}
/** Without words there is no "best". */
export const orderFrom = (query: URLSearchParams): Order => { const o = query.get('order'); return o === 'oldest' || (o === 'best' && query.get('q')?.trim()) ? o : 'newest'; };

export function addressOf(filters: Filters, order: Order = 'newest'): string {
  const p = new URLSearchParams();
  for (const n of NAMES) for (const v of filters[n] ?? []) if (v.trim()) p.append(n, v.trim());
  if (order !== 'newest') p.set('order', order);
  const s = p.toString();
  return s ? `/archive?${s}` : '/archive';
}
export function askFor(filters: Filters, order: Order, after?: string): string {
  const p = new URLSearchParams(addressOf(filters, order).split('?')[1] ?? '');
  if (after) p.set('after', after);
  p.set('limit', '50');
  return `/api/items?${p}`;
}
/** The accounts of the chosen services with the number of their items. Two services may share an account. */
export function accountsOf(counts: Pick<Counts, 'services'> | null, services?: readonly string[]): Array<readonly [string, number]> {
  const sum = new Map<string, number>();
  for (const s of counts?.services ?? []) if (!services || services.includes(s.connector)) for (const a of s.accounts) sum.set(a.account, (sum.get(a.account) ?? 0) + a.count);
  return [...sum];
}
/** For a ZIP or a check of everything that was found. */
export const bodyOf = (filters: Filters): Record<string, string | readonly string[]> => Object.fromEntries(Object.entries(filters).map(([k, v]) => [k, MANY.includes(k as Name) ? v : v[0]!]));
export const isEmpty = (f: Filters): boolean => Object.keys(f).length === 0;
/** "From" is a later day than "To": nothing can lie between them. */
export const backwards = (f: Filters): boolean => Boolean(f.from?.[0] && f.to?.[0] && f.from[0] > f.to[0]);

export const KINDS: ReadonlyArray<{ readonly value: Kind; readonly label: string }> = [
  { value: 'message', label: 'Messages' }, { value: 'edit', label: 'Edited messages' }, { value: 'deletion', label: 'Deletions' }, { value: 'call', label: 'Calls' }, { value: 'recording', label: 'Recordings' }, { value: 'post', label: 'Posts' }, { value: 'file', label: 'Files' },
];
