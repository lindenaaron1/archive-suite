/**
 * Builds a made-up iPhone backup for the tests, plain or encrypted, in the form Apple's programs write since iOS 10.2:
 * Manifest.plist, Status.plist, Info.plist, Manifest.db and the files under the first two letters of their names.
 * The encryption follows the same published descriptions as the reader (keybag.ts names them), written a second time
 * and the other way round, so that the two check each other.
 */
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { archived, writePlist } from './make-plist.js';

export interface MadeUpBackup {
  /** The folder that holds backups, as "…\Apple\MobileSync\Backup". */
  readonly root: string;
  /** The made-up identifier of the iPhone, which is also the name of the backup's folder. */
  readonly udid: string;
  readonly name: string;
  /** The messages database to put in. */
  readonly messages: string;
  /** Changes not yet written into that database, if the test wants the "-wal" file in the backup too. */
  readonly messagesWal?: string;
  /** Pictures and files: where they lay on the iPhone ("Library/SMS/Attachments/…") and what they hold. */
  readonly files?: ReadonlyArray<{ readonly path: string; readonly data: Uint8Array }>;
  readonly password?: string;
  readonly date?: Date;
  readonly finished?: boolean;
  /** Rounds for the two steps from password to key. The real thing uses ten million and ten thousand; tests use few. */
  readonly rounds?: readonly [number, number];
  /** Before iOS 10.2: one step from password to key, and a list of files that isn't encrypted. */
  readonly oldKeys?: boolean;
  readonly system?: string;
}

const tlv = (tag: string, value: Uint8Array | number): Buffer => {
  const v = typeof value === 'number' ? (() => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; })() : Buffer.from(value);
  const head = Buffer.alloc(8);
  head.write(tag, 0, 'latin1');
  head.writeUInt32BE(v.length, 4);
  return Buffer.concat([head, v]);
};
const wrap = (key: Buffer, secret: Buffer): Buffer => {
  const c = createCipheriv('id-aes256-wrap', key, Buffer.from('a6a6a6a6a6a6a6a6', 'hex'));
  return Buffer.concat([c.update(secret), c.final()]);
};
/** AES-256-CBC with an empty start value, filled up to whole blocks. */
const encrypt = (key: Buffer, data: Uint8Array): Buffer => {
  const c = createCipheriv('aes-256-cbc', key, Buffer.alloc(16));
  return Buffer.concat([c.update(data), c.final()]);
};
const classNumber = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

export const fileId = (domain: string, relativePath: string): string => createHash('sha1').update(`${domain}-${relativePath}`).digest('hex');

export function makeBackup(o: MadeUpBackup): string {
  const folder = path.join(o.root, o.udid);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const date = o.date ?? new Date();

  // The keys: one for each protection class, each wrapped with the key made from the password.
  const classKeys = new Map<number, Buffer>();
  let bag: Buffer | undefined;
  if (o.password !== undefined) {
    const [first, second] = o.rounds ?? [1000, 100];
    const salt = randomBytes(20);
    const firstSalt = randomBytes(20);
    const step = o.oldKeys ? Buffer.from(o.password, 'utf8') : pbkdf2Sync(Buffer.from(o.password, 'utf8'), firstSalt, first, 32, 'sha256');
    const fromPassword = pbkdf2Sync(step, salt, second, 32, 'sha1');
    const parts = [tlv('VERS', 5), tlv('TYPE', 1), tlv('UUID', randomBytes(16)), tlv('HMCK', randomBytes(40)), tlv('WRAP', 0), tlv('SALT', salt), tlv('ITER', second)];
    if (!o.oldKeys) parts.push(tlv('DPWT', 1), tlv('DPIC', first), tlv('DPSL', firstSalt));
    for (const clas of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
      const key = randomBytes(32);
      classKeys.set(clas, key);
      parts.push(tlv('UUID', randomBytes(16)), tlv('CLAS', clas), tlv('WRAP', 2), tlv('KTYP', 0), tlv('WPKY', wrap(fromPassword, key)));
    }
    bag = Buffer.concat(parts);
  }

  const listFile = path.join(folder, 'Manifest.db');
  const list = new DatabaseSync(listFile);
  list.exec('CREATE TABLE Files (fileID TEXT PRIMARY KEY, domain TEXT, relativePath TEXT, flags INTEGER, file BLOB); CREATE TABLE Properties (key TEXT PRIMARY KEY, value BLOB); CREATE INDEX FilesDomainIdx ON Files(domain); CREATE INDEX FilesRelativePathIdx ON Files(relativePath); CREATE INDEX FilesFlagsIdx ON Files(flags);');
  const add = list.prepare('INSERT INTO Files (fileID, domain, relativePath, flags, file) VALUES (?, ?, ?, ?, ?)');
  const put = (domain: string, relativePath: string, data: Uint8Array) => {
    const id = fileId(domain, relativePath);
    mkdirSync(path.join(folder, id.slice(0, 2)), { recursive: true });
    const clas = 3;
    const record: Record<string, string | number> = { RelativePath: relativePath, Size: data.length, ProtectionClass: clas, Flags: 0, Mode: 33188, UserID: 501, GroupID: 501, InodeNumber: 1000 + Math.floor(Math.random() * 100000), LastModified: Math.floor(date.getTime() / 1000), LastStatusChange: Math.floor(date.getTime() / 1000), Birth: Math.floor(date.getTime() / 1000) };
    if (bag) {
      const key = randomBytes(32);
      writeFileSync(path.join(folder, id.slice(0, 2), id), encrypt(key, data));
      add.run(id, domain, relativePath, 1, archived(record, 'MBFile', { EncryptionKey: Buffer.concat([classNumber(clas), wrap(classKeys.get(clas)!, key)]) }));
    } else {
      writeFileSync(path.join(folder, id.slice(0, 2), id), data);
      add.run(id, domain, relativePath, 1, archived(record, 'MBFile'));
    }
  };
  // Folders stand in the list too, without a file of their own.
  add.run(fileId('HomeDomain', 'Library/SMS'), 'HomeDomain', 'Library/SMS', 2, archived({ RelativePath: 'Library/SMS', Size: 0, ProtectionClass: 0, Flags: 0, Mode: 16877 }, 'MBFile'));
  put('HomeDomain', 'Library/SMS/sms.db', readFileSync(o.messages));
  if (o.messagesWal) put('HomeDomain', 'Library/SMS/sms.db-wal', readFileSync(o.messagesWal));
  put('HomeDomain', 'Library/Preferences/com.apple.example.plist', writePlist({ made: 'up' }));
  for (const f of o.files ?? []) put('MediaDomain', f.path, f.data);
  list.close();

  let listKey: Buffer | undefined;
  if (bag && !o.oldKeys) {
    const key = randomBytes(32);
    listKey = Buffer.concat([classNumber(3), wrap(classKeys.get(3)!, key)]);
    writeFileSync(listFile, encrypt(key, readFileSync(listFile)));
  }

  writeFileSync(
    path.join(folder, 'Manifest.plist'),
    writePlist({
      IsEncrypted: bag !== undefined,
      ...(bag ? { BackupKeyBag: bag } : {}),
      ...(listKey ? { ManifestKey: listKey } : {}),
      Version: '10.0',
      Date: date,
      SystemDomainsVersion: '24.0',
      WasPasscodeSet: true,
      Lockdown: { DeviceName: o.name, ProductType: 'iPhone16,1', ProductVersion: o.system ?? '18.2', BuildVersion: '22C152', UniqueDeviceID: o.udid, SerialNumber: 'MADEUP000001' },
      Applications: {},
    }),
  );
  writeFileSync(path.join(folder, 'Status.plist'), writePlist({ BackupState: 'new', Date: date, IsFullBackup: false, SnapshotState: o.finished === false ? 'uploading' : 'finished', UUID: randomBytes(16).toString('hex').toUpperCase(), Version: '3.3' }));
  writeFileSync(
    path.join(folder, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>Device Name</key>\n\t<string>${o.name.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</string>\n\t<key>Last Backup Date</key>\n\t<date>${date.toISOString().replace(/\.\d+Z$/, 'Z')}</date>\n\t<key>Product Version</key>\n\t<string>${o.system ?? '18.2'}</string>\n\t<key>Unique Identifier</key>\n\t<string>${o.udid.toUpperCase()}</string>\n</dict>\n</plist>\n`,
  );
  return folder;
}
