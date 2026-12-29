/** Fingerprints: SHA-256, a JSON text that doesn't depend on the order of names, and versions made from a record. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** The SHA-256 of a file, read piece by piece. */
export async function hashOf(source: AsyncIterable<Uint8Array>): Promise<string> {
  const h = createHash('sha256');
  for await (const p of source) h.update(p);
  return h.digest('hex');
}

/** JSON with the names in order on every level, so that the same content always gives the same text. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => stableJson(x ?? null)).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/**
 * A version for `Captured.version` made from a record, without the parts that change by themselves (read or unread,
 * counters, links that run out). `without` names fields on the top level.
 */
export function versionOf(record: object, without: readonly string[] = []): string {
  const rest = Object.fromEntries(Object.entries(record).filter(([k]) => !without.includes(k)));
  return sha256(stableJson(rest)).slice(0, 32);
}

/** A random name: letters and digits that can't be mixed up. */
export function randomId(length = 12): string {
  const letters = 'abcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  while (out.length < length) for (const b of randomBytes(length)) if (b < 248 && out.length < length) out += letters[b % letters.length];
  return out;
}

/** Compares two secrets without giving away how much was right. */
export function sameSecret(a: string | Uint8Array, b: string | Uint8Array): boolean {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}

export const toBytes = (d: Uint8Array | string): Uint8Array => (typeof d === 'string' ? Buffer.from(d, 'utf8') : d);

/** A date as ISO 8601, from what services send: ISO text, seconds or milliseconds since 1970. Undefined if it is none. */
export function isoDate(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? undefined : v.toISOString();
  const n = typeof v === 'number' ? v : /^\d{9,16}(\.\d+)?$/.test(String(v)) ? Number(v) : undefined;
  const d = n === undefined ? new Date(String(v)) : new Date(n > 1e14 ? n / 1000 : n > 1e11 ? n : n * 1000);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}
