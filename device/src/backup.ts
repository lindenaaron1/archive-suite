/**
 * Finds the backups that Apple's program makes of an iPhone on this computer, and reads the messages out of one. Nothing
 * in a backup folder is ever written, renamed or locked: the small files are read in one go, the two databases are
 * copied before they are opened, and pictures are read through with other programs free to change them meanwhile.
 *
 * A backup is a folder named after the iPhone. Manifest.plist says whether it is encrypted and holds the keys,
 * Status.plist says whether it is finished, and Manifest.db lists every file: where it lay on the iPhone (`domain`,
 * `relativePath`) and the name it has in the folder (`fileID`, kept under its first two letters). The messages are
 * "HomeDomain", "Library/SMS/sms.db"; their pictures are "MediaDomain", "Library/SMS/Attachments/…".
 * In an encrypted backup every file has a key of its own, wrapped by a class key (keybag.ts), and is AES-256-CBC with an
 * empty start value; its true length stands in its record.
 */
import { createDecipheriv, createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { Transform, type Readable } from 'node:stream';
import { fileKey, parseKeybag, unlock, type Keys } from './keybag.js';
import { archivedRoot, asBytes, asDict, asNumber, asText, parsePlist, type Dict } from './plist.js';
import { NotADatabase, openSnapshot, type Snapshot } from './snapshot.js';

export interface BackupInfo {
  readonly folder: string;
  /** A short name for the helper's own notes. It doesn't give away which iPhone it is. */
  readonly id: string;
  /** As the person named the iPhone. */
  readonly name: string;
  readonly system?: string;
  /** When Apple's program finished it. */
  readonly date?: Date;
  readonly encrypted: boolean;
  /** False while Apple's program is still writing it. */
  readonly finished: boolean;
  /** Made by a system so old that the list of files has another form. */
  readonly tooOld: boolean;
  /** Changes with every new backup. */
  readonly signature: string;
}

export class NeedsPassword extends Error {
  constructor() {
    super('This backup is encrypted. Its password is needed once.');
  }
}
export class BackupChanged extends Error {
  constructor() {
    super('Apple\'s program changed the backup while it was read. It is read again next time.');
  }
}
export class BackupProblem extends Error {}

const stamp = (file: string): string => {
  try {
    const s = statSync(file);
    return `${s.size}.${Math.round(s.mtimeMs)}`;
  } catch {
    return '-';
  }
};
const filesStamp = (folder: string): string => ['Status.plist', 'Manifest.plist', 'Manifest.db'].map((n) => stamp(path.join(folder, n))).join('|');

function readPlist(file: string): Dict | undefined {
  try {
    return asDict(parsePlist(readFileSync(file)));
  } catch {
    return undefined;
  }
}

/** Where Apple's programs keep backups. The Apple Devices app and iTunes from the Microsoft Store use the first folder on Windows, iTunes from Apple's own site the second. */
export function usualFolders(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'win32') return [env.USERPROFILE && path.win32.join(env.USERPROFILE, 'Apple', 'MobileSync', 'Backup'), env.APPDATA && path.win32.join(env.APPDATA, 'Apple Computer', 'MobileSync', 'Backup')].filter((f): f is string => !!f);
  if (platform === 'darwin') return env.HOME ? [path.posix.join(env.HOME, 'Library', 'Application Support', 'MobileSync', 'Backup')] : [];
  return [];
}

export function lookAt(folder: string): BackupInfo | undefined {
  const manifest = readPlist(path.join(folder, 'Manifest.plist'));
  if (!manifest) return undefined;
  const status = readPlist(path.join(folder, 'Status.plist'));
  const phone = asDict(manifest.Lockdown);
  const date = status?.Date instanceof Date ? status.Date : manifest.Date instanceof Date ? manifest.Date : undefined;
  const udid = asText(phone.UniqueDeviceID) ?? path.basename(folder);
  return {
    folder,
    // Letters only: a row of digits would look like a phone number to the helper's own log, which leaves such words out.
    id: `b${[...createHash('sha256').update(udid.toLowerCase()).digest().subarray(0, 12)].map((n) => String.fromCharCode(97 + (n % 26))).join('')}`,
    name: asText(phone.DeviceName) ?? 'iPhone',
    system: asText(phone.ProductVersion),
    date,
    encrypted: manifest.IsEncrypted === true,
    finished: status !== undefined && asText(status.SnapshotState) === 'finished',
    tooOld: !existsSync(path.join(folder, 'Manifest.db')) && existsSync(path.join(folder, 'Manifest.mbdb')),
    signature: createHash('sha256').update(`${date?.toISOString()}|${asText(status?.UUID)}|${filesStamp(folder)}`).digest('hex').slice(0, 16),
  };
}

/** Every backup in these folders, the newest first. */
export function findBackups(folders: readonly string[]): BackupInfo[] {
  const found: BackupInfo[] = [];
  for (const root of folders) {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      const b = lookAt(path.join(root, name));
      if (b) found.push(b);
    }
  }
  return found.sort((a, b) => (b.date?.getTime() ?? 0) - (a.date?.getTime() ?? 0));
}

export interface BackupFile {
  readonly size: number;
  open(): Readable;
}
export interface OpenBackup {
  readonly messages: DatabaseSync;
  /** Where the copies of the two databases are held: for the report of the tests. */
  readonly kept: readonly ['memory' | 'file', 'memory' | 'file'];
  /** A file by the place it had on the iPhone. Undefined if the backup doesn't hold it. */
  file(domain: string, relativePath: string): BackupFile | undefined;
  /** True as soon as Apple's program has changed the backup since it was opened. */
  changed(): boolean;
  close(): void;
}
export interface OpenOptions {
  readonly password?: string;
  readonly work: string;
  readonly memoryMost?: number;
}

/** Lets through the first `size` bytes. An encrypted file is filled up to a whole block; its record says where it ends. */
const cut = (size: number): Transform => {
  let left = size;
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      const part = left >= chunk.length ? chunk : chunk.subarray(0, left);
      left -= part.length;
      done(null, part);
    },
  });
};
const decrypted = (file: string, key: Buffer, size?: number): Readable => {
  const d = createDecipheriv('aes-256-cbc', key, Buffer.alloc(16));
  d.setAutoPadding(false);
  const source = createReadStream(file);
  source.on('error', (err) => d.destroy(err));
  const plain = source.pipe(d);
  if (size === undefined) return plain;
  const end = cut(size);
  plain.on('error', (err) => end.destroy(err));
  return plain.pipe(end);
};

export async function openBackup(info: BackupInfo, o: OpenOptions): Promise<OpenBackup> {
  if (info.tooOld) throw new BackupProblem('This backup was made by a system older than iOS 10. The helper can\'t read it.');
  const before = filesStamp(info.folder);
  const manifest = readPlist(path.join(info.folder, 'Manifest.plist'));
  const listFile = path.join(info.folder, 'Manifest.db');
  if (!manifest || !existsSync(listFile)) throw new BackupProblem('This backup has no list of its files.');

  let keys: Keys | undefined;
  let listKey: Buffer | undefined;
  if (manifest.IsEncrypted === true) {
    if (o.password === undefined || o.password === '') throw new NeedsPassword();
    const bag = asBytes(manifest.BackupKeyBag);
    if (!bag) throw new BackupProblem('This backup is encrypted, but its keys are missing.');
    keys = await unlock(parseKeybag(bag), o.password);
    const wrapped = asBytes(manifest.ManifestKey);
    if (wrapped) {
      if (wrapped.length < 28) throw new BackupProblem('The key of this backup\'s list of files is damaged.');
      listKey = fileKey(keys, Buffer.from(wrapped).readUInt32LE(0), wrapped.subarray(4));
    }
  }

  const copies: Snapshot[] = [];
  const closeAll = () => {
    for (const c of copies.splice(0)) c.close();
  };
  try {
    const list = await openSnapshot(() => (listKey ? decrypted(listFile, listKey) : createReadStream(listFile)), statSync(listFile).size, o);
    copies.push(list);
    let find: StatementSync;
    try {
      find = list.db.prepare('SELECT fileID, file FROM Files WHERE relativePath = ? AND domain = ? AND flags = 1');
    } catch {
      throw new NotADatabase();
    }

    const file = (domain: string, relativePath: string): BackupFile | undefined => {
      const row = find.get(relativePath, domain) as { fileID: string; file: Uint8Array | null } | undefined;
      if (!row || !/^[0-9a-f]{40}$/i.test(row.fileID)) return undefined;
      const at = path.join(info.folder, row.fileID.slice(0, 2), row.fileID);
      let onDisk: number;
      try {
        onDisk = statSync(at).size;
      } catch {
        return undefined;
      }
      if (!keys) return { size: onDisk, open: () => createReadStream(at) };
      let record: Dict;
      try {
        record = archivedRoot(parsePlist(row.file ?? new Uint8Array()));
      } catch {
        return undefined;
      }
      const size = asNumber(record.Size) ?? 0;
      const wrapped = asBytes(asDict(record.EncryptionKey)['NS.data']);
      const clas = asNumber(record.ProtectionClass);
      if (!wrapped || wrapped.length < 28 || clas === undefined || size > onDisk) return size === 0 && onDisk === 0 ? { size: 0, open: () => createReadStream(at) } : undefined;
      const key = fileKey(keys, clas, wrapped.subarray(4));
      return { size, open: () => decrypted(at, key, size) };
    };

    const db = file('HomeDomain', 'Library/SMS/sms.db');
    if (!db) throw new BackupProblem('This backup holds no messages.');
    const wal = file('HomeDomain', 'Library/SMS/sms.db-wal');
    const messages = await openSnapshot(db.open, db.size, { ...o, wal });
    copies.push(messages);
    const changed = () => filesStamp(info.folder) !== before;
    if (changed()) throw new BackupChanged();
    return { messages: messages.db, kept: [list.kept, messages.kept], file, changed, close: closeAll };
  } catch (err) {
    closeAll();
    throw err;
  }
}

/** Tries a password on an encrypted backup. Throws WrongPassword if it doesn't fit. Takes some seconds. */
export async function checkPassword(info: BackupInfo, password: string): Promise<void> {
  const bag = asBytes(readPlist(path.join(info.folder, 'Manifest.plist'))?.BackupKeyBag);
  if (!bag) throw new BackupProblem('This backup is encrypted, but its keys are missing.');
  await unlock(parseKeybag(bag), password);
}

/** Where a picture of a message lies in a backup. The database names it as it lay on the iPhone. */
export function placeInBackup(pathInDatabase: string): { domain: string; relativePath: string } | undefined {
  const p = pathInDatabase.replace(/^~\//, '').replace(/^\/var\/mobile\//, '').replace(/^\/private\/var\/mobile\//, '');
  return p.startsWith('Library/SMS/') && !p.split('/').includes('..') ? { domain: 'MediaDomain', relativePath: p } : undefined;
}
