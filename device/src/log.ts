/**
 * The helper's log: one line of JSON per event, in its own folder. It says what the helper did and how much, never what
 * a message said or who it was with. Only whole numbers, yes or no, and short fixed words get in; a fault is written
 * with its kind and its short name, not with its own words, which could hold a path or a piece of a message.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

export type LogValue = number | boolean | string | undefined;
export type Log = (event: string, facts?: Readonly<Record<string, LogValue>>) => void;

const MOST = 1024 * 1024;
/** A word of the helper itself: letters, digits and a few signs, short. Anything else is left out of the log. */
const FIXED_WORD = /^[A-Za-z][A-Za-z0-9_.:-]{0,39}$/;

export function safeFacts(facts: Readonly<Record<string, LogValue>> = {}): Record<string, number | boolean | string> {
  const out: Record<string, number | boolean | string> = {};
  for (const [k, v] of Object.entries(facts)) {
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v;
    else if (typeof v === 'string' && FIXED_WORD.test(v) && !/\d{5}/.test(v)) out[k] = v;
  }
  return out;
}

/** What may be said about a fault: its kind, its short name, and the number that SQLite or the archive gave it. */
export function faultOf(err: unknown): { fault: string; code?: string; sqlite?: number; status?: number } {
  const e = err as { name?: unknown; code?: unknown; errcode?: unknown; status?: unknown; constructor?: { name?: string } } | undefined;
  const name = typeof e?.name === 'string' && e.name !== 'Error' ? e.name : (e?.constructor?.name ?? 'Error');
  return {
    fault: FIXED_WORD.test(name) ? name : 'Error',
    ...(typeof e?.code === 'string' && FIXED_WORD.test(e.code) ? { code: e.code } : {}),
    // 5 is "busy", 11 "damaged", 13 "disk full": the number tells apart what the name doesn't.
    ...(typeof e?.errcode === 'number' ? { sqlite: e.errcode } : {}),
    ...(typeof e?.status === 'number' ? { status: e.status } : {}),
  };
}

export function fileLog(file: string, now: () => Date = () => new Date()): Log {
  mkdirSync(path.dirname(file), { recursive: true });
  return (event, facts) => {
    try {
      try {
        if (statSync(file).size > MOST) renameSync(file, `${file}.1`);
      } catch {
        // no log yet
      }
      appendFileSync(file, `${JSON.stringify({ at: now().toISOString(), event: FIXED_WORD.test(event) ? event : 'event', ...safeFacts(facts) })}\n`, { mode: 0o600 });
    } catch {
      // A full disk must not stop the archiving.
    }
  };
}
