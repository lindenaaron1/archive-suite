/** Reading iPhone backups: found, opened plain and encrypted, never changed, and read from a copy. */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BackupChanged, BackupProblem, checkPassword, findBackups, lookAt, NeedsPassword, openBackup, placeInBackup, usualFolders, type BackupInfo } from '../src/backup.js';
import { KeybagError, WrongPassword } from '../src/keybag.js';
import { Messages } from '../src/messages.js';
import { canHoldInMemory, clearWork, NotADatabase } from '../src/snapshot.js';
import { everything } from './folders.js';
import { fileId, makeBackup } from './make-backup.js';
import { story, type Story } from './story.js';

const root = mkdtempSync(path.join(tmpdir(), 'archive-helper-backup-'));
const backups = path.join(root, 'Backup');
const work = path.join(root, 'work');
const PASSWORD = 'träumerei 44 ✓';
let made: Story;
let messagesFile: string;
let plain: BackupInfo;
let locked: BackupInfo;

const all = async (r: Readable): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for await (const p of r as AsyncIterable<Buffer>) parts.push(p);
  return Buffer.concat(parts);
};
const info = (udid: string): BackupInfo => lookAt(path.join(backups, udid))!;
const where = canHoldInMemory() ? 'memory' : 'file';

beforeAll(() => {
  messagesFile = path.join(root, 'made', 'sms.db');
  mkdirSync(path.dirname(messagesFile), { recursive: true });
  made = story(messagesFile, { where: 'iphone' });
  made.db.close();
  makeBackup({ root: backups, udid: '00008120-000A1B2C3D4E5F01', name: 'Maya\u2019s iPhone', messages: messagesFile, files: made.files, date: new Date('2026-02-12T21:00:00Z') });
  makeBackup({ root: backups, udid: '00008130-000F9E8D7C6B5A02', name: 'Work iPhone', messages: messagesFile, files: made.files, password: PASSWORD, date: new Date('2026-02-13T06:30:00Z'), system: '26.2' });
  mkdirSync(path.join(backups, 'not a backup'));
  writeFileSync(path.join(backups, 'not a backup', 'notes.txt'), 'nothing');
  plain = info('00008120-000A1B2C3D4E5F01');
  locked = info('00008130-000F9E8D7C6B5A02');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('finding backups', () => {
  it('knows where Apple\'s programs keep them', () => {
    expect(usualFolders({ USERPROFILE: 'C:\\Users\\someone', APPDATA: 'C:\\Users\\someone\\AppData\\Roaming' }, 'win32')).toEqual(['C:\\Users\\someone\\Apple\\MobileSync\\Backup', 'C:\\Users\\someone\\AppData\\Roaming\\Apple Computer\\MobileSync\\Backup']);
    expect(usualFolders({ HOME: '/Users/someone' }, 'darwin')).toEqual(['/Users/someone/Library/Application Support/MobileSync/Backup']);
    expect(usualFolders({}, 'linux')).toEqual([]);
  });

  it('lists each backup with its name, date and state, the newest first', () => {
    const found = findBackups([path.join(root, 'no such folder'), backups]);
    expect(found.map((b) => b.name)).toEqual(['Work iPhone', 'Maya\u2019s iPhone']);
    expect(found[0]).toMatchObject({ encrypted: true, finished: true, tooOld: false, system: '26.2', date: new Date('2026-02-13T06:30:00Z') });
    expect(found[1]).toMatchObject({ encrypted: false, finished: true, system: '18.2' });
    // The helper's own name for a backup has letters only and doesn't give away the iPhone's number.
    for (const b of found) expect(b.id).toMatch(/^b[a-z]{12}$/);
    expect(found[0].id).not.toBe(found[1].id);
    expect(lookAt(path.join(backups, 'not a backup'))).toBeUndefined();
  });

  it('sees a backup that Apple\'s program is still writing, one that changed, and one that is too old', () => {
    makeBackup({ root: backups, udid: 'still-running', name: 'Third', messages: messagesFile, finished: false });
    expect(info('still-running').finished).toBe(false);
    const before = info('still-running').signature;
    makeBackup({ root: backups, udid: 'still-running', name: 'Third', messages: messagesFile, finished: true, date: new Date('2026-02-14T00:00:00Z') });
    expect(info('still-running')).toMatchObject({ finished: true });
    expect(info('still-running').signature).not.toBe(before);
    rmSync(path.join(backups, 'still-running'), { recursive: true });

    const old = path.join(backups, 'very-old');
    mkdirSync(old);
    copyFileSync(path.join(plain.folder, 'Manifest.plist'), path.join(old, 'Manifest.plist'));
    writeFileSync(path.join(old, 'Manifest.mbdb'), 'mbdb\u0005\u0000');
    expect(lookAt(old)).toMatchObject({ tooOld: true, finished: false });
    return expect(openBackup(lookAt(old)!, { work })).rejects.toThrow(BackupProblem);
  });

  it('finds the place of a picture inside a backup and nothing outside the messages', () => {
    expect(placeInBackup('~/Library/SMS/Attachments/a1/01/AT-0001/IMG_0001.jpg')).toEqual({ domain: 'MediaDomain', relativePath: 'Library/SMS/Attachments/a1/01/AT-0001/IMG_0001.jpg' });
    expect(placeInBackup('/var/mobile/Library/SMS/Attachments/x/y.png')).toEqual({ domain: 'MediaDomain', relativePath: 'Library/SMS/Attachments/x/y.png' });
    expect(placeInBackup('~/Library/SMS/../Preferences/secret.plist')).toBeUndefined();
    expect(placeInBackup('~/Library/Preferences/secret.plist')).toBeUndefined();
    expect(placeInBackup('C:\\Windows\\win.ini')).toBeUndefined();
  });
});

describe('reading a backup', () => {
  it('reads the messages and pictures of a plain backup from a copy, and changes nothing in the backup', async () => {
    const before = everything(plain.folder);
    const b = await openBackup(plain, { work });
    try {
      expect(b.kept).toEqual([where, where]);
      const messages = new Messages(b.messages);
      expect(messages.count()).toBeGreaterThan(20);
      expect(messages.read(made.ids.bodyOnly.rowid)[0].item.text).toBe('Bring the blue thermos, please.');
      for (const f of made.files) {
        const place = placeInBackup(`~/${f.path}`)!;
        const got = b.file(place.domain, place.relativePath)!;
        expect(got.size).toBe(f.data.length);
        expect((await all(got.open())).equals(f.data)).toBe(true);
      }
      expect(b.file('MediaDomain', 'Library/SMS/Attachments/no/such/file.jpg')).toBeUndefined();
      // A folder stands in the list too, but it is no file.
      expect(b.file('HomeDomain', 'Library/SMS')).toBeUndefined();
      expect(b.changed()).toBe(false);
      // The copy can't be written to either.
      expect(() => b.messages.exec('DELETE FROM message')).toThrow();
    } finally {
      b.close();
    }
    expect(everything(plain.folder)).toEqual(before);
    expect(existsSync(work) ? readdirSync(work) : []).toEqual([]);
  });

  it('opens an encrypted backup with its password and gives every file with its true length', async () => {
    const before = everything(locked.folder);
    // What lies in the folder is not readable without the key.
    expect(readFileSync(path.join(locked.folder, 'Manifest.db')).subarray(0, 15).toString('latin1')).not.toBe('SQLite format 3');
    const id = fileId('HomeDomain', 'Library/SMS/sms.db');
    expect(readFileSync(path.join(locked.folder, id.slice(0, 2), id)).subarray(0, 15).toString('latin1')).not.toBe('SQLite format 3');

    const b = await openBackup(locked, { work, password: PASSWORD });
    try {
      const messages = new Messages(b.messages);
      expect(messages.read(made.ids.long.rowid)[0].item.text).toContain('Größe und Gewicht stimmen 🎒');
      for (const f of made.files) {
        const place = placeInBackup(`~/${f.path}`)!;
        const got = b.file(place.domain, place.relativePath)!;
        // On the disk the file is filled up to whole blocks of 16 bytes; the helper gives exactly the bytes of the picture.
        expect(statSync(path.join(locked.folder, fileId(place.domain, place.relativePath).slice(0, 2), fileId(place.domain, place.relativePath))).size).toBeGreaterThan(f.data.length);
        expect(got.size).toBe(f.data.length);
        expect((await all(got.open())).equals(f.data)).toBe(true);
      }
    } finally {
      b.close();
    }
    expect(everything(locked.folder)).toEqual(before);
    expect(existsSync(work) ? readdirSync(work) : []).toEqual([]);
  });

  it('asks for the password, and says so when it is wrong', async () => {
    await expect(openBackup(locked, { work })).rejects.toThrow(NeedsPassword);
    await expect(openBackup(locked, { work, password: '' })).rejects.toThrow(NeedsPassword);
    await expect(openBackup(locked, { work, password: 'the passcode of the phone' })).rejects.toThrow(WrongPassword);
    await expect(openBackup(locked, { work, password: PASSWORD.toUpperCase() })).rejects.toThrow(WrongPassword);
    await expect(checkPassword(locked, 'wrong')).rejects.toThrow(WrongPassword);
    await expect(checkPassword(locked, PASSWORD)).resolves.toBeUndefined();
    await expect(checkPassword(plain, PASSWORD)).rejects.toThrow(BackupProblem);
    expect(existsSync(work) ? readdirSync(work) : []).toEqual([]);
  });

  it('opens the older form of an encrypted backup, where the list of files is not encrypted', async () => {
    makeBackup({ root: backups, udid: 'older-form', name: 'Old iPhone', messages: messagesFile, files: made.files.slice(0, 1), password: 'twelve apples', oldKeys: true, system: '10.1' });
    const b = await openBackup(info('older-form'), { work, password: 'twelve apples' });
    try {
      expect(new Messages(b.messages).count()).toBeGreaterThan(20);
      const place = placeInBackup(`~/${made.files[0].path}`)!;
      expect((await all(b.file(place.domain, place.relativePath)!.open())).equals(made.files[0].data)).toBe(true);
    } finally {
      b.close();
    }
    await expect(openBackup(info('older-form'), { work, password: 'thirteen apples' })).rejects.toThrow(WrongPassword);
    rmSync(path.join(backups, 'older-form'), { recursive: true });
  });

  it('keeps a copy that is too large for memory in its own folder and deletes it afterwards', async () => {
    for (const [which, password] of [[plain, undefined], [locked, PASSWORD]] as const) {
      const b = await openBackup(which, { work, password, memoryMost: 0 });
      expect(b.kept).toEqual(['file', 'file']);
      expect(readdirSync(work).filter((n) => n.endsWith('.db'))).toHaveLength(2);
      // The copy holds everything; the backup's own file was not opened as a database.
      expect(new Messages(b.messages).read(made.ids.sent.rowid)[0].item.text).toBe('Will do. See you at ten.');
      b.close();
      expect(readdirSync(work)).toEqual([]);
    }
    // What a crash left behind is deleted at the next start: the copies, which have names of the helper's own making.
    writeFileSync(path.join(work, '0a1b2c3d4e5f607182.db'), 'left over');
    writeFileSync(path.join(work, '0a1b2c3d4e5f607182.db-wal'), 'left over');
    writeFileSync(path.join(work, 'letter.txt'), 'not the helper\'s');
    clearWork(work);
    expect(readdirSync(work)).toEqual(['letter.txt']);
    rmSync(path.join(work, 'letter.txt'));
    clearWork(path.join(root, 'no such folder'));
  });

  it('reads what the iPhone had not yet written into the database itself (the "-wal" file)', async () => {
    const file = path.join(root, 'made', 'wal', 'sms.db');
    mkdirSync(path.dirname(file), { recursive: true });
    const s = story(file, { where: 'iphone', wal: true });
    s.db.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0');
    const count = new Messages(s.db.db).count();
    const late = s.db.message({ body: 'Written a second before the backup.', mine: true, at: new Date('2026-02-13T10:00:00Z') });
    // Both files are copied while the database is open, as a backup takes them.
    copyFileSync(file, `${file}.copy`);
    copyFileSync(`${file}-wal`, `${file}.copy-wal`);
    s.db.close();
    expect(statSync(`${file}.copy-wal`).size).toBeGreaterThan(0);

    for (const password of [undefined, 'a password']) {
      makeBackup({ root: backups, udid: 'with-wal', name: 'Fourth', messages: `${file}.copy`, messagesWal: `${file}.copy-wal`, password });
      const before = everything(path.join(backups, 'with-wal'));
      const b = await openBackup(info('with-wal'), { work, password });
      try {
        expect(b.kept[1]).toBe('file');
        const messages = new Messages(b.messages);
        expect(messages.count()).toBe(count + 1);
        expect(messages.read(late.rowid)[0].item.text).toBe('Written a second before the backup.');
      } finally {
        b.close();
      }
      expect(everything(path.join(backups, 'with-wal'))).toEqual(before);
      expect(readdirSync(work)).toEqual([]);
    }
    // Without the "-wal" file the database opens all the same, with what it held before.
    makeBackup({ root: backups, udid: 'with-wal', name: 'Fourth', messages: `${file}.copy` });
    const b = await openBackup(info('with-wal'), { work });
    expect(new Messages(b.messages).count()).toBe(count);
    b.close();
    rmSync(path.join(backups, 'with-wal'), { recursive: true });
  });

  it('notices a new backup that starts while the old one is read', async () => {
    makeBackup({ root: backups, udid: 'changing', name: 'Fifth', messages: messagesFile, files: made.files, date: new Date('2026-02-13T08:00:00Z') });
    const first = info('changing');
    const b = await openBackup(first, { work });
    expect(b.changed()).toBe(false);
    // Apple's program starts again: the state changes first.
    const status = path.join(first.folder, 'Status.plist');
    writeFileSync(status, readFileSync(status));
    utimesSync(status, new Date(), new Date(Date.now() + 5000));
    expect(b.changed()).toBe(true);
    // What was copied before can still be read to its end.
    expect(new Messages(b.messages).count()).toBeGreaterThan(20);
    b.close();
    expect(info('changing').signature).not.toBe(first.signature);

    // A list of files that is replaced during the opening itself.
    const slow = info('changing');
    const stale: BackupInfo = { ...slow };
    const opening = openBackup(stale, { work, memoryMost: 0 });
    utimesSync(path.join(slow.folder, 'Manifest.db'), new Date(), new Date(Date.now() + 9000));
    await expect(opening).rejects.toThrow(BackupChanged);
    expect(readdirSync(work)).toEqual([]);
    rmSync(path.join(backups, 'changing'), { recursive: true });
  });

  it('says what is wrong with a damaged backup and leaves nothing behind', async () => {
    const folder = makeBackup({ root: backups, udid: 'damaged', name: 'Sixth', messages: messagesFile });
    const list = path.join(folder, 'Manifest.db');
    const good = readFileSync(list);
    writeFileSync(list, Buffer.concat([Buffer.from('not a database'), good.subarray(14)]));
    await expect(openBackup(info('damaged'), { work })).rejects.toThrow(NotADatabase);
    await expect(openBackup(info('damaged'), { work, memoryMost: 0 })).rejects.toThrow(NotADatabase);
    writeFileSync(list, good);
    const id = fileId('HomeDomain', 'Library/SMS/sms.db');
    rmSync(path.join(folder, id.slice(0, 2), id));
    await expect(openBackup(info('damaged'), { work })).rejects.toThrow('This backup holds no messages.');
    rmSync(list);
    await expect(openBackup(info('damaged'), { work })).rejects.toThrow(BackupProblem);

    // Encrypted, with keys that are cut off.
    const other = makeBackup({ root: backups, udid: 'damaged-keys', name: 'Seventh', messages: messagesFile, password: 'p' });
    const manifest = readFileSync(path.join(other, 'Manifest.plist'));
    const at = manifest.indexOf('WPKY', 0, 'latin1');
    manifest.fill(0, at, at + 40);
    writeFileSync(path.join(other, 'Manifest.plist'), manifest);
    await expect(openBackup(info('damaged-keys'), { work, password: 'p' })).rejects.toThrow(KeybagError);
    expect(readdirSync(work)).toEqual([]);
    rmSync(folder, { recursive: true });
    rmSync(other, { recursive: true });
  });
});
