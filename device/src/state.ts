/**
 * What the helper remembers between two runs, in one small database of its own. It holds no message, no word of one and
 * no number of another person: for each message only its row number in Apple's database and a short mark made from
 * lengths and times. A message without a mark, or with another mark than Apple's database gives now, still has to be
 * sent. That is how unsent messages wait: as a pointer into Apple's own database, not as a copy.
 */
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

/**
 * ok: the archive has it. left: its number is left out. wait: the archive has it, but a picture of it wasn't on this
 * computer yet. hold: it has no conversation yet and waits a few minutes for one. refused: the archive didn't take it.
 * unread: the helper could not read it. blank: the archive has it, but its words are in a form this helper can't read.
 * lone: a message that names nobody but the owner, while a number is left out. It is not sent.
 * again: its mark was forgotten, and the message is to be read afresh. Only what the archive has of it is still known.
 */
export type Flag = 'ok' | 'left' | 'wait' | 'hold' | 'refused' | 'unread' | 'blank' | 'lone' | 'again';

export interface Mark {
  readonly stamp: string;
  readonly flag: Flag;
  /** When the flag was set. For wait and hold: since when. */
  readonly at: number;
  /** How many pictures and files were missing when the message was sent. */
  readonly files: number;
  /** True if the message stood in a conversation when it was sent. */
  readonly chat: boolean;
  /** True if the last state the archive got of the message was its deletion. */
  readonly gone: boolean;
}
type Stored = { id: number; stamp: string; flag: Flag; at: number; files: number; chat: number; gone: number };
const markOf = (r: Stored): Mark => ({ stamp: r.stamp, flag: r.flag, at: r.at, files: r.files, chat: r.chat === 1, gone: r.gone === 1 });

/** A time the helper noted, as far as it can be true: one that lies after now was written by a wrong clock and counts as never. */
export const past = (at: number | undefined, now: number): number => (at !== undefined && at <= now ? at : 0);

export class State {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(readonly file: string) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 10000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS notes (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS rows (source TEXT NOT NULL, id INTEGER NOT NULL, stamp TEXT NOT NULL, flag TEXT NOT NULL, at INTEGER NOT NULL, files INTEGER NOT NULL DEFAULT 0, chat INTEGER NOT NULL DEFAULT 0, gone INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (source, id)) WITHOUT ROWID;
      `);
    } catch (err) {
      // A file that is no database stays open otherwise, and could not be moved aside.
      this.db.close();
      throw err;
    }
    // Notes of an earlier helper lack these columns.
    const have = new Set((this.db.prepare('PRAGMA table_info(rows)').all() as Array<{ name: string }>).map((c) => c.name));
    for (const name of ['files', 'chat', 'gone']) {
      if (have.has(name)) continue;
      try {
        this.db.exec(`ALTER TABLE rows ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
      } catch {
        // The page and a run opened the notes at the same moment, and the other one added it.
      }
    }
  }

  private sql(text: string): StatementSync {
    let s = this.statements.get(text);
    if (!s) this.statements.set(text, (s = this.db.prepare(text)));
    return s;
  }

  get<T>(name: string): T | undefined {
    const r = this.sql('SELECT value FROM notes WHERE name = ?').get(name) as { value: string } | undefined;
    return r ? (JSON.parse(r.value) as T) : undefined;
  }
  set(name: string, value: unknown): void {
    if (value === undefined) this.sql('DELETE FROM notes WHERE name = ?').run(name);
    else this.sql('INSERT INTO notes (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value').run(name, JSON.stringify(value));
  }

  /** Forgets every note whose name begins with these letters, as "done:" for all sources. */
  forgetNotes(start: string): void {
    this.sql('DELETE FROM notes WHERE substr(name, 1, ?) = ?').run(start.length, start);
  }
  /** Throws, with the number SQLite gives a damaged file, if the notes can't be read to their end. */
  check(): void {
    const found = this.db.prepare('PRAGMA quick_check(1)').get() as Record<string, unknown> | undefined;
    if (found && Object.values(found)[0] !== 'ok') throw Object.assign(new Error('The notes are damaged.'), { errcode: 11 });
  }

  /** The marks of one source, by row number. */
  marks(source: string): Map<number, Mark> {
    const out = new Map<number, Mark>();
    for (const r of this.sql('SELECT id, stamp, flag, at, files, chat, gone FROM rows WHERE source = ?').iterate(source) as IterableIterator<Stored>) out.set(r.id, markOf(r));
    return out;
  }
  mark(source: string, id: number, stamp: string, flag: Flag, at: number, more: { readonly files?: number; readonly chat?: boolean; readonly gone?: boolean } = {}): void {
    this.sql('INSERT INTO rows (source, id, stamp, flag, at, files, chat, gone) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (source, id) DO UPDATE SET stamp = excluded.stamp, flag = excluded.flag, at = excluded.at, files = excluded.files, chat = excluded.chat, gone = excluded.gone').run(source, id, stamp, flag, at, more.files ?? 0, more.chat ? 1 : 0, more.gone ? 1 : 0);
  }
  rowOf(source: string, id: number): Mark | undefined {
    const r = this.sql('SELECT id, stamp, flag, at, files, chat, gone FROM rows WHERE source = ? AND id = ?').get(source, id) as Stored | undefined;
    return r ? markOf(r) : undefined;
  }
  /**
   * Forgets marks, so that their messages are looked at again. Says how many. With a flag, the archive stays the same:
   * that it has a message from a conversation, or as deleted, is then still known. Without that the helper could not
   * tell any more that a message is gone from the phone, or that it is there again.
   */
  forget(source: string, flag?: Flag): number {
    if (!flag) return Number(this.sql('DELETE FROM rows WHERE source = ?').run(source).changes);
    // No message has an empty stamp: it differs from what Apple's database gives, whatever that is.
    const kept = this.sql("UPDATE rows SET stamp = '', flag = 'again', at = 0, files = 0 WHERE source = ? AND flag = ? AND (chat = 1 OR gone = 1)").run(source, flag);
    return Number(kept.changes) + Number(this.sql('DELETE FROM rows WHERE source = ? AND flag = ?').run(source, flag).changes);
  }
  /** Forgets the mark of one message. */
  unmark(source: string, id: number): void {
    this.sql('DELETE FROM rows WHERE source = ? AND id = ?').run(source, id);
  }
  count(source: string, flag: Flag): number {
    return (this.sql('SELECT count(*) AS n FROM rows WHERE source = ? AND flag = ?').get(source, flag) as { n: number }).n;
  }
  /** How many marks with one of these flags were set at or before a time, or by a clock that ran ahead of `now`. */
  due(source: string, flags: readonly Flag[], before: number, now: number): number {
    let n = 0;
    for (const flag of flags) n += (this.sql('SELECT count(*) AS n FROM rows WHERE source = ? AND flag = ? AND (at <= ? OR at > ?)').get(source, flag, before, now) as { n: number }).n;
    return n;
  }
  sources(): string[] {
    return (this.sql('SELECT DISTINCT source FROM rows').all() as Array<{ source: string }>).map((r) => r.source);
  }
  /** Several changes at once: all or none. */
  together<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = work();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  close(): void {
    this.statements.clear();
    this.db.close();
  }
}

/** True for the two faults with which SQLite says that a file is damaged (11) or is no database at all (26). */
export const isDamaged = (err: unknown): boolean => [11, 26].includes((err as { errcode?: unknown } | undefined)?.errcode as number);

/**
 * Opens the helper's notes. Notes that are damaged are moved aside under the name "notes.db.damaged", and new ones are
 * begun: `lost` is then true. The new notes know no archive, so the person has to paste a line again. The archive
 * itself has lost nothing, and takes no message a second time. One exception: a message that names no number of the
 * owner is filed under the one that most messages name. The helper remembers that number in its notes. Where the owner
 * got another number since, a helper without those notes takes the new one, once most messages name it, and the archive
 * keeps these messages once more under it. So it is after lost notes, and just as well when a new or a second computer
 * is connected with the same archive. It happens once, and the second copy has the same words.
 */
export function openNotes(file: string): { state: State; lost: boolean } {
  let state: State | undefined;
  try {
    state = new State(file);
    state.check();
    return { state, lost: false };
  } catch (err) {
    try {
      state?.close();
    } catch {
      // it never opened
    }
    if (!isDamaged(err)) throw err;
  }
  const gone = { force: true, maxRetries: 5, retryDelay: 200 };
  try {
    rmSync(`${file}.damaged`, gone);
    renameSync(file, `${file}.damaged`);
  } catch {
    // Another part of the helper moved it at the same moment, or the system holds it: then it is taken away.
    rmSync(file, gone);
  }
  for (const end of ['-wal', '-shm', '-journal']) rmSync(file + end, gone);
  state = new State(file);
  state.set('lostNotes', true);
  return { state, lost: true };
}
