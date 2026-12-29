/** The two places messages are read from: the Messages database of a Mac, and the backups of an iPhone on a Windows computer. */
import { closeSync, createReadStream, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BackupChanged, BackupProblem, NeedsPassword, openBackup, placeInBackup, type BackupInfo } from './backup.js';
import { KeybagError, WrongPassword } from './keybag.js';
import { Messages, NotMessages } from './messages.js';
import { NotADatabase, openSnapshot } from './snapshot.js';
import { isDamaged } from './state.js';
import { NO_SPACE, noSpace, SourceProblem, type FileSource, type OpenSource, type Source } from './sync.js';

const stampOf = (file: string): string => {
  try {
    const s = statSync(file);
    return `${s.size}.${Math.round(s.mtimeMs)}`;
  } catch {
    return '-';
  }
};

/** False only when the system refuses: a file that isn't there is another matter. */
const mayRead = (file: string): boolean => {
  try {
    closeSync(openSync(file, 'r'));
    return true;
  } catch (err) {
    return !['EPERM', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '');
  }
};

/**
 * The Messages database of this Mac. It is opened for reading only, in place: Messages goes on writing to it, and what
 * it has written but not yet moved into the main file (the "-wal" file) is read too. Pictures lie beside it in
 * `Attachments`; the database names each with its path.
 *
 * SQLite would make the two files that go with such a database ("-wal" and "-shm") if they were missing. So that the
 * helper never makes a file in the folder of Messages, a database without them is read from a copy instead.
 *
 * One file there does change while the helper reads: "chat.db-shm". It holds no message. It is the list in which every
 * reader of such a database, Messages itself too, notes that it is reading, and SQLite writes the helper's place into
 * it. The database and its "-wal" file stay byte for byte as they were.
 *
 * A copy lies in the helper's own work folder while one run reads it, and is deleted when the run ends: a database of
 * a Mac without its two files, and any database too large for memory. From a backup with a password, that copy is
 * the opened database, so for that time it is protected only as the rest of the user's own files are.
 */
export interface MacSourceOptions {
  readonly work: string;
  readonly memoryMost?: number;
  /** Milliseconds to wait for a database that Messages is writing to just now. */
  readonly wait?: number;
}

export function macSource(database: string, home: string, o: MacSourceOptions): Source {
  const folder = path.dirname(database);
  const told = 'This Mac hasn\'t allowed the helper to read Messages yet. Open Archive Suite Helper and follow the step "Full Disk Access".';
  const damaged = 'The Messages database of this Mac is damaged, so the helper can\'t read it. Restart the Mac and open the Messages app once. If it stays so, ask Apple Support how to repair Messages.';
  return {
    id: 'mac',
    says: {
      damaged,
      notRead: 'The helper has not been able to read the messages of this Mac for more than a day. Restart the Mac. If it stays so, install the newest Archive Suite Helper.',
    },
    // A Mac tells size and time of a file also to a program that may not read it. Without the right the mark is another
    // one, so that the next look opens the database and says what is missing, even if nothing new was written.
    signature: () => `${mayRead(database) ? '' : 'closed|'}${stampOf(database)}|${stampOf(`${database}-wal`)}`,
    async open(): Promise<OpenSource> {
      // A first look with the plainest of means tells apart: not there, not allowed, or there.
      const head = Buffer.alloc(100);
      try {
        const fd = openSync(database, 'r');
        try {
          readSync(fd, head, 0, 100, 0);
        } finally {
          closeSync(fd);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'EACCES') throw new SourceProblem('no-access', told);
        if (code === 'ENOENT') throw new SourceProblem('no-messages', 'This Mac has no messages yet. Open the Messages app and sign in with the Apple Account of your iPhone.');
        throw new SourceProblem('busy', '');
      }
      const size = (name: string): number => {
        try {
          return statSync(name).size;
        } catch {
          return -1;
        }
      };
      const writesAhead = head[18] === 2 || head[19] === 2;
      const both = size(`${database}-wal`) >= 0 && size(`${database}-shm`) >= 0;
      let db: DatabaseSync;
      let close: () => void;
      try {
        if (writesAhead && !both) {
          const wal = size(`${database}-wal`);
          const copy = await openSnapshot(() => createReadStream(database), size(database), { work: o.work, memoryMost: o.memoryMost, ...(wal > 0 ? { wal: { open: () => createReadStream(`${database}-wal`), size: wal } } : {}) });
          db = copy.db;
          close = copy.close;
        } else {
          db = new DatabaseSync(database, { readOnly: true });
          close = () => db.close();
        }
      } catch (err) {
        if (noSpace(err)) throw new SourceProblem('no-space', NO_SPACE);
        throw noAccess(err) ? new SourceProblem('no-access', told) : new SourceProblem('busy', '');
      }
      try {
        // Waits a moment if Messages is writing just now, then gives up until the next run.
        db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.round(o.wait ?? 4000))}; PRAGMA query_only = 1`);
        const messages = new Messages(db);
        messages.count();
        const file = (ref: { path?: string }): FileSource | undefined => {
          if (!ref.path) return undefined;
          const at = path.resolve(ref.path.startsWith('~/') ? path.join(home, ref.path.slice(2)) : ref.path);
          // Only what lies in the folder of Messages is ever read.
          if (!at.startsWith(folder + path.sep)) return undefined;
          try {
            const s = statSync(at);
            return s.isFile() ? { size: s.size, open: () => createReadStream(at) } : undefined;
          } catch {
            return undefined;
          }
        };
        return { messages, file, changed: () => false, close };
      } catch (err) {
        close();
        if (err instanceof NotMessages) throw new SourceProblem('not-messages', 'The Messages database of this Mac has a form the helper doesn\'t know.');
        if (noAccess(err)) throw new SourceProblem('no-access', told);
        if ((err as { errcode?: unknown }).errcode === 11) throw new SourceProblem('damaged', damaged);
        if (/not a database|malformed/i.test(err instanceof Error ? err.message : '')) throw new SourceProblem('not-messages', 'The Messages database of this Mac can\'t be read: it is damaged or has a form the helper doesn\'t know.');
        // Busy: said only if it goes on (the helper counts the runs).
        throw new SourceProblem('busy', '');
      }
    },
  };
}
const noAccess = (err: unknown): boolean => /authorization denied|not permitted|permission denied|EPERM|EACCES/i.test(err instanceof Error ? err.message : '') || ['EPERM', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '');

export interface BackupSourceOptions {
  readonly work: string;
  /** The backup password, when the person has given one. */
  readonly password: () => Promise<string | undefined>;
  readonly memoryMost?: number;
}

/** One iPhone's newest backup. */
export function backupSource(info: BackupInfo, o: BackupSourceOptions): Source {
  const again = 'connect the iPhone to this computer by cable, open Apple Devices (or iTunes) and press Back Up Now.';
  const damaged = `The messages in the backup of "${info.name}" are damaged, so the helper can't read them. Make a new backup: ${again}`;
  return {
    id: info.id,
    phone: info.id,
    says: {
      damaged,
      notRead: `The helper has not been able to read the backup of "${info.name}" for more than a day. Make a new one: ${again} If it stays so, install the newest Archive Suite Helper.`,
    },
    signature: () => info.signature,
    async open(): Promise<OpenSource> {
      if (!info.finished) throw new SourceProblem('backup-running', '');
      let b;
      try {
        b = await openBackup(info, { work: o.work, memoryMost: o.memoryMost, password: info.encrypted ? await o.password() : undefined });
      } catch (err) {
        if (err instanceof NeedsPassword) throw new SourceProblem('needs-password', `The backup of "${info.name}" is encrypted. Open Archive Suite Helper and type the backup password once.`);
        if (err instanceof WrongPassword) throw new SourceProblem('wrong-password', `The backup password for "${info.name}" doesn't fit any more. Open Archive Suite Helper and type the new one.`);
        if (err instanceof BackupChanged) throw new SourceProblem('backup-running', '');
        if (err instanceof BackupProblem) throw new SourceProblem('backup-problem', `${err.message} (${info.name})`);
        if (err instanceof KeybagError || err instanceof NotADatabase) throw new SourceProblem('backup-damaged', `The backup of "${info.name}" could not be opened: ${err.message}`);
        const code = (err as NodeJS.ErrnoException).code;
        // Apple's program is working on the files right now.
        if (code === 'EBUSY' || code === 'EPERM' || code === 'ENOENT') throw new SourceProblem('backup-running', '');
        throw err;
      }
      try {
        const messages = new Messages(b.messages);
        const file = (ref: { path?: string }): FileSource | undefined => {
          const place = ref.path ? placeInBackup(ref.path) : undefined;
          return place ? b.file(place.domain, place.relativePath) : undefined;
        };
        return { messages, file, changed: b.changed, close: b.close };
      } catch (err) {
        b.close();
        if (err instanceof NotMessages) throw new SourceProblem('not-messages', `The messages in the backup of "${info.name}" have a form the helper doesn't know.`);
        if (isDamaged(err)) throw new SourceProblem('damaged', damaged);
        throw err;
      }
    },
  };
}
