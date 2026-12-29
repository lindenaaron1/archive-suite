/**
 * Opens a database of a backup without touching the backup: the bytes are copied first, and only the copy is opened.
 * A copy that fits is held in memory and never written anywhere. A larger one goes into the helper's own work folder
 * and is deleted when the reading ends; whatever a crash left there is deleted at the next start.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, createWriteStream, existsSync, ftruncateSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface Snapshot {
  readonly db: DatabaseSync;
  readonly kept: 'memory' | 'file';
  close(): void;
}
export interface SnapshotOptions {
  /** The helper's own work folder. */
  readonly work: string;
  /** Up to this many bytes a copy is held in memory. */
  readonly memoryMost?: number;
  /** Changes that were not yet written into the database itself (its "-wal" file), if the backup holds them. */
  readonly wal?: { readonly open: () => Readable; readonly size: number };
}

type WithDeserialize = DatabaseSync & { deserialize?: (bytes: Uint8Array) => void };
export const canHoldInMemory = (): boolean => typeof (DatabaseSync.prototype as WithDeserialize).deserialize === 'function';

const HEADER = 'SQLite format 3\u0000';

/** The length a database says it has: the size of a page times the number of pages. Undefined if the header doesn't say. */
function lengthInHeader(head: Uint8Array): number | undefined {
  if (head.length < 100 || Buffer.from(head.subarray(0, 16)).toString('latin1') !== HEADER) return undefined;
  const b = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  const page = b.readUInt16BE(16) === 1 ? 65536 : b.readUInt16BE(16);
  const pages = b.readUInt32BE(28);
  return pages > 0 && b.readUInt32BE(24) === b.readUInt32BE(92) ? page * pages : undefined;
}

/**
 * Bytes 18 and 19 of the header say whether the database writes through a "-wal" file. A copy without that file is
 * opened as an ordinary database: SQLite's own advice for a copy that is only read.
 */
const WAL = 2;
const ORDINARY = Buffer.from([1, 1]);

export class NotADatabase extends Error {
  constructor() {
    super('This file of the backup is not a database. The backup password may be wrong, or the backup is damaged.');
  }
}

export async function openSnapshot(open: () => Readable, size: number, o: SnapshotOptions): Promise<Snapshot> {
  const wal = o.wal && o.wal.size > 0 ? o.wal : undefined;
  if (!wal && canHoldInMemory() && size <= (o.memoryMost ?? 256 * 1024 * 1024)) {
    const parts: Buffer[] = [];
    for await (const p of open() as AsyncIterable<Buffer>) parts.push(p);
    let all = Buffer.concat(parts);
    if (all.length < 100 || all.subarray(0, 16).toString('latin1') !== HEADER) throw new NotADatabase();
    const length = lengthInHeader(all);
    if (length !== undefined && length < all.length) all = all.subarray(0, length);
    if (all[18] === WAL || all[19] === WAL) ORDINARY.copy(all, 18);
    const db = new DatabaseSync(':memory:');
    try {
      (db as WithDeserialize).deserialize!(all);
      db.exec('PRAGMA query_only = 1');
      db.prepare('SELECT count(*) FROM sqlite_master').get();
    } catch (err) {
      db.close();
      throw err instanceof Error && /not a database|malformed/i.test(err.message) ? new NotADatabase() : err;
    }
    return { db, kept: 'memory', close: () => db.close() };
  }

  mkdirSync(o.work, { recursive: true });
  const file = path.join(o.work, `${randomBytes(9).toString('hex')}.db`);
  const remove = () => {
    for (const end of ['', '-wal', '-shm', '-journal']) rmSync(file + end, { force: true });
  };
  try {
    await pipeline(open(), createWriteStream(file, { mode: 0o600 }));
    const fd = openSync(file, 'r+');
    try {
      const head = Buffer.alloc(100);
      readSync(fd, head, 0, 100, 0);
      if (head.subarray(0, 16).toString('latin1') !== HEADER) throw new NotADatabase();
      const length = lengthInHeader(head);
      if (!wal && length !== undefined && length < statSync(file).size) ftruncateSync(fd, length);
      if (!wal && (head[18] === WAL || head[19] === WAL)) writeSync(fd, ORDINARY, 0, 2, 18);
    } finally {
      closeSync(fd);
    }
    if (wal) {
      // The copy is the helper's own, so the changes may be written into it. Apple's file is not touched.
      await pipeline(wal.open(), createWriteStream(`${file}-wal`, { mode: 0o600 }));
      const whole = new DatabaseSync(file);
      try {
        whole.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        whole.exec('PRAGMA journal_mode = DELETE');
      } finally {
        whole.close();
      }
    }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.prepare('SELECT count(*) FROM sqlite_master').get();
    } catch (err) {
      db.close();
      throw err instanceof Error && /not a database|malformed/i.test(err.message) ? new NotADatabase() : err;
    }
    return {
      db,
      kept: 'file',
      close: () => {
        db.close();
        remove();
      },
    };
  } catch (err) {
    remove();
    throw err;
  }
}

/** A copy in the work folder has a name of the helper's own making: 18 signs out of 0 to 9 and a to f. */
const COPY = /^[0-9a-f]{18}\.db(-wal|-shm|-journal)?$/;

/**
 * Deletes copies that an earlier run left behind, for example after the power went. Only the helper's own copies:
 * the folder can lie in one that the person named, beside files of their own.
 */
export function clearWork(work: string): void {
  if (!existsSync(work)) return;
  for (const name of readdirSync(work)) if (COPY.test(name)) rmSync(path.join(work, name), { force: true, maxRetries: 5, retryDelay: 200 });
}

/** A file only this user's programs read, in a folder that is made if it is missing. */
export function writePrivate(file: string, data: string | Uint8Array): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data, { mode: 0o600 });
}
