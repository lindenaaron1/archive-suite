// The boxes a person fills in for a service.
import type { Field as CoreField } from '../../../core/client/types.js';

export type Field = Omit<CoreField, 'check'>;
export type Values = Readonly<Record<string, string>>;

export const isSecret = (f: Field): boolean => f.kind === 'secret' || f.kind === 'secret-file';
/** What each box starts with. A switch that nothing is said about starts with "no". */
export const startValues = (fields: readonly Field[], have: Values = {}): Record<string, string> =>
  Object.fromEntries(fields.map((f) => [f.id, isSecret(f) ? '' : have[f.id] ?? f.start ?? (f.kind === 'yes-no' ? 'no' : '')]));
/** A box is only there while the box it depends on has one of the right values. */
export const isShown = (f: Field, values: Values): boolean => !f.when || f.when.is.includes(values[f.when.field] ?? '');

/** Boxes of file deliveries that most people leave empty. They are folded away until one of them holds something or is wrong. */
const SELDOM = ['pgpKey', 'pgpPassphrase', 'account', 'own', 'timeZone'];
export const isSeldom = (f: Field, all: readonly Field[]): boolean => f.optional === true && SELDOM.includes(f.id) && all.some((x) => x.id === 'own');

/** What is missing, said before anything is sent. The archive looks at the rest. */
export function missing(fields: readonly Field[], values: Values, filled: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) if (isShown(f, values) && !f.optional && !(values[f.id] ?? '').trim() && !(isSecret(f) && filled.includes(f.id))) out[f.id] = 'Fill this in.';
  return out;
}

/**
 * Only what changed. A secret box that stays empty keeps the saved secret; `dropped`: saved secrets to delete. `all`: also
 * every other box as the person sees it. One that isn't shown goes empty, so that nothing unseen is confirmed.
 */
export function changed(fields: readonly Field[], values: Values, saved: Values, dropped: readonly string[] = [], all = false): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) {
    const v = values[f.id] ?? '';
    if (isSecret(f)) { if (v.trim()) out[f.id] = v; else if (dropped.includes(f.id)) out[f.id] = ''; }
    else if (all) out[f.id] = isShown(f, values) ? v : '';
    else if (v !== (saved[f.id] ?? '')) out[f.id] = v;
  }
  return out;
}

const HOUR = 60;
const DAY = 24 * HOUR;
export const everyWords = (minutes: number): string => {
  if (!Number.isFinite(minutes) || minutes <= 0) return 'Not known';
  const [n, one] = minutes % DAY === 0 ? [minutes / DAY, 'day'] : minutes % HOUR === 0 ? [minutes / HOUR, 'hour'] : [minutes, 'minute'];
  return n === 1 ? `Every ${one}` : `Every ${n} ${one}s`;
};
export const EVERY = [5, 15, 30, HOUR, 6 * HOUR, DAY, 7 * DAY] as const;
export const everyOptions = (now: number, most = 7 * DAY): Array<{ value: string; label: string }> => [...new Set([...EVERY, now])].filter((m) => m <= most && m > 0).sort((a, b) => a - b).map((m) => ({ value: String(m), label: everyWords(m) }));
export const quietWords = (days: number): string => (days === 0 ? 'Never' : `After ${days} ${days === 1 ? 'day' : 'days'} without anything new`);
export const quietOptions = (now: number): Array<{ value: string; label: string }> => [...new Set([0, 1, 2, 4, 7, 14, 30, 90, now])].filter((n) => n >= 0).sort((a, b) => a - b).map((d) => ({ value: String(d), label: quietWords(d) }));
