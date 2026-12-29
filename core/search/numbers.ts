/**
 * What the list of index files says about each file, so that most of them never have to be opened: when its items were
 * sent, and how many there are of each service and account.
 */
import type { Segment, Filters } from './segment.js';

export interface Numbers {
  /** Items with a file whose words couldn't be read. */
  readonly unread: number;
  readonly groups: ReadonlyArray<{ readonly connector: string; readonly service: string; readonly account: string; readonly count: number }>;
  readonly connections: readonly string[];
  readonly kinds: readonly string[];
  /**
   * The stretches of time its items lie in, in order: first, last, how many. They are cut at the widest gaps, so one mail
   * dated 1970 or 2038 doesn't make the file count for all the years between.
   */
  readonly times: ReadonlyArray<readonly [string, string, number]>;
  /** The day of the first and of the last item, if only its day is known. The page names it as it is, whatever the time zone. */
  readonly firstDay?: string;
  readonly lastDay?: string;
}

const STRETCHES = 100;
const SHORTEST_GAP = 3_600_000;

export function numbersOf(s: Segment): Numbers {
  const at = s.all<{ at: string }>('SELECT at FROM docs ORDER BY at').map((r) => r.at);
  const gaps: Array<{ i: number; ms: number }> = [];
  for (let i = 1, before = Date.parse(at[0]); i < at.length; i++) {
    if (at[i] === at[i - 1]) continue;
    const now = Date.parse(at[i]);
    if (now - before > SHORTEST_GAP) gaps.push({ i, ms: now - before });
    before = now;
  }
  const dayAt = (end: 'ASC' | 'DESC') => s.all<{ d: string | null }>(`SELECT onday AS d FROM docs ORDER BY at ${end}, onday IS NULL LIMIT 1`)[0]?.d ?? undefined;
  const [firstDay, lastDay] = [dayAt('ASC'), dayAt('DESC')];
  const cuts = [0, ...gaps.sort((a, b) => b.ms - a.ms).slice(0, STRETCHES - 1).map((g) => g.i).sort((a, b) => a - b), at.length];
  return {
    unread: s.all<{ n: number }>('SELECT count(unread) AS n FROM docs')[0].n,
    groups: s.all<{ connector: string; service: string; account: string; count: number }>('SELECT connector, max(service) AS service, account, count(*) AS count FROM docs GROUP BY connector, account').map((r) => ({ ...r })),
    connections: s.all<{ v: string }>('SELECT DISTINCT connection AS v FROM docs').map((r) => r.v),
    kinds: s.all<{ v: string }>('SELECT DISTINCT kind AS v FROM docs').map((r) => r.v),
    times: at.length ? cuts.slice(1).map((end, i) => [at[cuts[i]], at[end - 1], end - cuts[i]] as const) : [],
    ...(firstDay ? { firstDay } : {}),
    ...(lastDay ? { lastDay } : {}),
  };
}

const among = (list: readonly string[] | undefined, v: string): boolean => !list?.length || list.includes(v);

/**
 * An item with only a day lies at noon of it, in the time zone of then: from 2 hours before that day begins in UTC until 24
 * hours after. A search for days compares it by its day, so the times in the list are looked at with this much room.
 */
const hours = (day: string, n: number): string => new Date(Date.parse(day) + n * 3_600_000).toISOString();
const least = (a: string, b: string): string => (a < b ? a : b);
const most = (a: string, b: string): string => (a > b ? a : b);
/** No item outside of this belongs to the search, as far as its time goes. */
const widest = (f: Filters): Filters => ({ ...f, from: f.from && f.fromDay ? least(f.from, hours(f.fromDay, -2)) : f.from, to: f.to && f.toDay ? most(f.to, hours(f.toDay, 25)) : f.to });
/** Every item inside of this belongs to it. */
const surest = (f: Filters): Filters => ({ ...f, from: f.from && f.fromDay ? most(f.from, hours(f.fromDay, 24)) : f.from, to: f.to && f.toDay ? least(f.to, hours(f.toDay, 22)) : f.to });

const touches = (f: Filters, [first, last]: Numbers['times'][number]): boolean => (!f.from || last >= f.from) && (!f.to || first < f.to);
const inside = (f: Filters, [first, last]: Numbers['times'][number]): boolean => (!f.from || first >= f.from) && (!f.to || last < f.to);

/** False: the file certainly holds nothing for this search. */
export function mayHold(n: Numbers | undefined, f: Filters): boolean {
  if (!n) return true;
  const wide = widest(f);
  return (
    n.groups.some((g) => among(f.connectors, g.connector) && among(f.accounts, g.account)) &&
    (!f.connections?.length || f.connections.some((c) => n.connections.includes(c))) &&
    (!f.kinds?.length || f.kinds.some((k) => n.kinds.includes(k))) &&
    (!f.unread || n.unread > 0) &&
    n.times.some((t) => touches(wide, t))
  );
}

/** How many items of the file belong to this search. Not `exact`: that many at least. */
export function known(n: Numbers | undefined, f: Filters): { readonly count: number; readonly exact: boolean } {
  const no = { count: 0, exact: false };
  if (!n || Object.entries(f).some(([name, v]) => v !== undefined && !['connectors', 'accounts', 'from', 'to', 'fromDay', 'toDay'].includes(name))) return no;
  const [wide, sure] = [widest(f), surest(f)];
  const all = n.times.reduce((sum, t) => sum + t[2], 0);
  const mine = n.groups.reduce((sum, g) => sum + (among(f.connectors, g.connector) && among(f.accounts, g.account) ? g.count : 0), 0);
  if (n.times.every((t) => inside(sure, t))) return { count: mine, exact: true };
  if (mine < all) return no;
  return { count: n.times.reduce((sum, t) => sum + (inside(sure, t) ? t[2] : 0), 0), exact: n.times.every((t) => inside(sure, t) || !touches(wide, t)) };
}

/** Stands before (newest first) or after (oldest first) every time there is. */
const EDGE = { newest: '\uffff', oldest: '' } as const;

/**
 * The time at which a file can have its next item for this search, seen from `at` on in this order. Nothing in it comes
 * sooner. Undefined: there is none.
 */
export function nextIn(n: Numbers | undefined, asked: Filters, order: 'newest' | 'oldest', at?: string): string | undefined {
  const f = widest(asked);
  if (order === 'newest') {
    const first = (l: string) => (at !== undefined && at < l ? at : l);
    if (!n) return first(EDGE.newest);
    for (let i = n.times.length - 1; i >= 0; i--) {
      const t = n.times[i];
      if (touches(f, t) && (at === undefined || t[0] <= at)) return first(f.to && f.to < t[1] ? f.to : t[1]);
    }
    return undefined;
  }
  const first = (l: string) => (at !== undefined && at > l ? at : l);
  if (!n) return first(EDGE.oldest);
  for (const t of n.times) if (touches(f, t) && (at === undefined || t[1] >= at)) return first(f.from && f.from > t[0] ? f.from : t[0]);
  return undefined;
}
