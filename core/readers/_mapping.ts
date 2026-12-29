/** Which column is what: the shared part of the CSV, JSON and recording readers. */
import { sha256, stableJson } from '../ids.js';
import type { Mapping } from './_reader.js';

export interface Target {
  readonly id: string;
  readonly label: string;
  readonly needed?: boolean;
  /** Names that usually mean this, in small letters without spaces and signs. */
  readonly names: readonly string[];
}

const plain = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');

/** A first guess by the names of the columns: the same name first, then one that contains it. */
export function guessColumns(columns: readonly string[], targets: readonly Target[]): Record<string, string> {
  const out: Record<string, string> = {};
  const used = new Set<object>();
  // A table with more columns than this is no list of messages or calls.
  const all = columns.slice(0, 2000).filter((c) => c.length < 1000).map((name) => ({ name, whole: plain(name), last: plain(name.slice(name.lastIndexOf('.') + 1)) }));
  for (const exact of [true, false]) {
    for (const t of targets) {
      if (out[t.id]) continue;
      for (const n of t.names) {
        const c = all.find((x) => !used.has(x) && (exact ? x.whole === n || x.last === n : n.length > 4 && x.whole.includes(n)));
        if (!c) continue;
        out[t.id] = c.name;
        used.add(c);
        break;
      }
    }
  }
  return out;
}

export function pick(record: Readonly<Record<string, unknown>>, mapping: Mapping, target: string): string {
  const column = mapping.columns[target];
  if (!column) return '';
  const v = record[column] ?? (column.includes('.') ? at(record, column) : undefined);
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'object' ? one(x) : String(x))).join(', ');
  return typeof v === 'object' ? one(v) : String(v).trim();
}

const one = (o: unknown): string => {
  const p = o as { address?: unknown; name?: unknown; number?: unknown; email?: unknown };
  return String(p.address ?? p.number ?? p.email ?? p.name ?? '');
};

/** A value by its path: "call.from.number". */
export function at(record: unknown, path: string): unknown {
  let v: unknown = record;
  for (const k of path.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined;
  return v;
}

/** The paths of all single values in a record. */
export function paths(record: unknown, before = '', depth = 0): string[] {
  if (!record || typeof record !== 'object' || Array.isArray(record) || depth > 4) return before ? [before] : [];
  return Object.entries(record).flatMap(([k, v]) => paths(v, before ? `${before}.${k}` : k, depth + 1));
}

/** Numbers for records that have none: made from the content, with a counter for equal ones. */
export function numberer(): (record: unknown) => string {
  const seen = new Map<string, number>();
  return (record) => {
    const h = sha256(stableJson(record)).slice(0, 40);
    const n = (seen.get(h) ?? 0) + 1;
    seen.set(h, n);
    return n === 1 ? h : `${h}-${n}`;
  };
}

/** "Kim Muster <kim@example.net>; +1 555 555 0100" as people. */
export function peopleOf(text: string, name = ''): Array<{ name?: string; address?: string }> {
  const parts = text.split(/[;,\n]+/).map((s) => s.trim()).filter(Boolean);
  const out = parts.map((p) => {
    // "Kim Muster <kim@example.net>": looked for from the end, so that a long text costs no more than its length.
    const open = p.endsWith('>') ? p.indexOf('<', p.lastIndexOf('>', p.length - 2) + 1) : -1;
    if (open >= 0 && open < p.length - 2) {
      const before = p.slice(0, open).trim();
      return { ...(before ? { name: before.replace(/^"|"$/g, '') } : {}), address: p.slice(open + 1, -1).trim() };
    }
    return /@|^\+?[\d\s().-]{5,}$/.test(p) ? { address: p } : { name: p };
  });
  if (name && out.length <= 1) return [{ ...out[0], name }];
  return out;
}

/**
 * The same phone number or address, whatever way it is written. No country is assumed. The phone and computer parts
 * compare numbers by the same rule, so that a number left out on one side is left out on the other.
 */
export function sameAddress(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x === y) return x !== '';
  // A name or an e-mail address is the same only letter for letter.
  const name = /[\p{L}@]/u;
  if (name.test(x) || name.test(y)) return false;
  // Zeros in front are a way of dialling, not a part of the number.
  const dx = x.replace(/\D/g, '').replace(/^0+/, '');
  const dy = y.replace(/\D/g, '').replace(/^0+/, '');
  if (dx.length < 7 || dy.length < 7) return false;
  if (dx === dy) return true;
  const [long, short] = dx.length >= dy.length ? [dx, dy] : [dy, dx];
  // With and without the code of the country or of the town.
  if (long.length > short.length && long.endsWith(short)) return true;
  if (short.length <= 10 || long.slice(-10) !== short.slice(-10)) return false;
  // Both name a country, and the last ten digits are the same: "8" in front inside the country and "7" from outside, or
  // one more digit behind the code of the country, as some countries write mobile numbers.
  const f = long.slice(0, -10);
  const g = short.slice(0, -10);
  return (f === '7' && g === '8') || (f === '8' && g === '7') || (f.length === g.length + 1 && f.startsWith(g));
}

/** Who was compared with the person's own addresses already. In a large room the same people stand with every message. */
const compared = new WeakMap<readonly string[], WeakMap<object, boolean>>();
export function directionOf(text: string, from: ReadonlyArray<{ address?: string; name?: string }>, to: ReadonlyArray<{ address?: string; name?: string }>, own: readonly string[]): 'in' | 'out' | undefined {
  const t = plain(text);
  if (/^(in|inbound|incoming|received|receive|i)$/.test(t)) return 'in';
  if (/^(out|outbound|outgoing|sent|send|o)$/.test(t)) return 'out';
  const known = compared.get(own) ?? new WeakMap<object, boolean>();
  compared.set(own, known);
  const mine = (p: { address?: string; name?: string }): boolean => {
    const before = known.get(p);
    if (before !== undefined) return before;
    const is = own.some((o) => sameAddress(o, p.address ?? '') || sameAddress(o, p.name ?? ''));
    known.set(p, is);
    return is;
  };
  if (from.some(mine)) return 'out';
  if (to.some(mine)) return 'in';
  return undefined;
}
