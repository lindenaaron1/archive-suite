/**
 * The Windows way from end to end: made-up iPhone backups, plain and encrypted, read by the helper and sent to the
 * repository's real local mode over HTTP. The backups are made by the tests' own code (make-backup.ts).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Archive } from '../src/archive.js';
import { lookAt, type BackupInfo } from '../src/backup.js';
import { readLine, type Connection } from '../src/line.js';
import { fileLog } from '../src/log.js';
import { Messages } from '../src/messages.js';
import { backupSource } from '../src/sources.js';
import { State } from '../src/state.js';
import { pass, type PassOptions, type PassResult } from '../src/sync.js';
import { everything } from './folders.js';
import { makeBackup } from './make-backup.js';
import { MadeUpMessages } from './make-db.js';
import { story, type Story } from './story.js';
import { breathe, tryArchive, type TryArchive } from './try-archive.js';

const sha = (d: Uint8Array) => createHash('sha256').update(d).digest('hex');
const root = mkdtempSync(path.join(tmpdir(), 'archive-helper-win-'));
const backups = path.join(root, 'Apple', 'MobileSync', 'Backup');
const data = path.join(root, 'data');
const work = path.join(data, 'work');
const logFile = path.join(data, 'helper.log');
const log = fileLog(logFile);
const UDID = '00008140-001A2B3C4D5E6F03';
const PASSWORD = 'four words and 1 number';

interface Call {
  readonly what: string;
  readonly ids: string[];
}
/** One archive with one computer connected, and the helper's notes for it. */
class Side {
  readonly calls: Call[] = [];
  /** Runs before a request leaves. */
  before: (call: Call) => void = () => undefined;
  private constructor(readonly a: TryArchive, readonly c: Connection, readonly state: State) {}
  static async start(name: string): Promise<Side> {
    const a = await tryArchive();
    return new Side(a, readLine((await a.addComputer()).line), new State(path.join(data, `${name}.db`)));
  }
  readonly through: typeof fetch = async (input, init) => {
    await breathe();
    const p = new URL(String(input)).pathname;
    const call: Call = { what: `${init?.method ?? 'GET'} ${p}`, ids: p.endsWith('/items') ? (JSON.parse(String(init?.body)) as { items: Array<{ id: string }> }).items.map((i) => i.id) : [] };
    this.calls.push(call);
    this.before(call);
    return fetch(input, init);
  };
  go(info: BackupInfo, o: Partial<PassOptions> & { password?: string; memoryMost?: number } = {}): Promise<PassResult> {
    const { password, memoryMost, ...rest } = o;
    return pass({ state: this.state, archive: new Archive(this.c, { fetch: this.through }), sources: [backupSource(info, { work, memoryMost, password: async () => password })], log, ...rest });
  }
  sent(): string[] {
    return this.calls.filter((x) => x.what === 'POST /device/v1/items').flatMap((x) => x.ids);
  }
  messages() {
    return this.a.kept().filter((i) => i.kind !== 'file');
  }
  async close(): Promise<void> {
    this.state.close();
    await this.a.close();
  }
}

let s: Story;
let file: string;
let rows = 0;
let open: Side;
let locked: Side;
const info = (): BackupInfo => lookAt(path.join(backups, UDID))!;
const inWork = () => (existsSync(work) ? readdirSync(work) : []);

beforeAll(async () => {
  file = path.join(root, 'phone', 'sms.db');
  mkdirSync(path.dirname(file), { recursive: true });
  s = story(file, { where: 'iphone' });
  rows = new Messages(s.db.db).count();
  s.db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  [open, locked] = await Promise.all([Side.start('plain'), Side.start('encrypted')]);
});
afterAll(async () => {
  s.db.close();
  await open.close();
  await locked.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A new backup of the made-up iPhone, as Apple's program would write it over the old one. */
function backUp(o: { password?: string; finished?: boolean; date?: string; withLate?: boolean } = {}): BackupInfo {
  makeBackup({ root: backups, udid: UDID, name: 'Noah\u2019s iPhone', messages: file, files: [...s.files, ...(o.withLate ? [s.late] : [])], password: o.password, finished: o.finished, date: new Date(o.date ?? '2026-02-12T22:00:00Z') });
  return info();
}

describe('Windows: a backup that is not encrypted', () => {
  it('takes every message and picture out of the backup, the oldest first, and changes nothing in it', async () => {
    const b = backUp();
    const before = everything(b.folder);
    const r = await open.go(b);
    expect(r).toMatchObject({ ended: 'done', stored: rows, known: 0, refused: 0, waiting: 0, withoutFile: 1, codes: [], lastItemAt: '2026-02-12T08:05:00.000Z' });
    expect(everything(b.folder)).toEqual(before);
    expect(inWork()).toEqual([]);

    const all = (s.db.db.prepare('SELECT guid FROM message ORDER BY ROWID').all() as Array<{ guid: string }>).map((m) => m.guid);
    expect([...new Set(open.sent())]).toEqual(all);
    expect(open.messages()).toHaveLength(rows + 2);
    expect(open.a.versions(s.ids.oldText.guid)[0]).toMatchObject({ connector: 'iphone-messages', way: 'computer', text: 'Are we still on for Saturday?', sentAt: '2021-03-06T15:04:05.000Z' });
    expect(open.a.versions(s.ids.edited.guid).map((i) => i.text)).toEqual(['Meet at nine.', 'Meet at ten.', 'Meet at ten, at the trailhead.']);
    expect(open.a.versions(s.ids.unsent.guid)[0].kind).toBe('deletion');
    // The pictures lie in the backup under names made from their place on the iPhone.
    for (const [name, fileName] of [['photo', 'IMG_0001.jpg'], ['video', 'summit.mov'], ['mms', 'map.png']] as const) {
      const made = s.files.find((f) => f.path.endsWith(`/${fileName}`))!;
      const item = open.a.versions(s.ids[name].guid)[0];
      expect(item.files.filter((f) => f.role === 'attachment')).toMatchObject([{ name: fileName, size: made.data.length, sha256: sha(made.data) }]);
      expect(open.a.fileOf(item, fileName).equals(made.data)).toBe(true);
    }
  });

  it('doesn\'t open the same backup a second time', async () => {
    open.calls.length = 0;
    expect(await open.go(info())).toMatchObject({ ended: 'done', stored: 0, known: 0 });
    expect(open.calls.map((x) => x.what)).toEqual(['GET /device/v1/settings']);
  });

  it('sends only what is new or changed when Apple\'s program has made a new backup', async () => {
    const added = s.db.message({ body: 'Back at the car.', from: 1, chat: 1, at: new Date('2026-02-14T17:00:00Z') });
    s.db.edit(s.ids.sent.rowid, [{ text: 'Will do. See you at ten.', at: new Date('2026-02-02T09:01:30Z') }, { text: 'Will do. See you at eleven.', at: new Date('2026-02-14T17:05:00Z') }]);
    s.db.arrived(s.late.attachment, `~/${s.late.path}`);
    s.db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const old = info();
    const b = backUp({ date: '2026-02-14T22:00:00Z', withLate: true });
    expect(b.id).toBe(old.id);
    expect(b.signature).not.toBe(old.signature);

    open.calls.length = 0;
    const r = await open.go(b);
    expect(r).toMatchObject({ ended: 'done', stored: 3, known: 0, withoutFile: 0, waiting: 0 });
    expect(new Set(open.sent())).toEqual(new Set([added.guid, s.ids.sent.guid, s.ids.late.guid]));
    expect(open.a.versions(s.ids.sent.guid).map((i) => [i.kind, i.text])).toEqual([['message', 'Will do. See you at ten.'], ['edit', 'Will do. See you at eleven.']]);
    expect(open.a.fileOf(open.a.versions(s.ids.late.guid)[1], 'group-photo.heic').equals(s.late.data)).toBe(true);
    expect(inWork()).toEqual([]);
  });

  it('leaves a backup alone while Apple\'s program is still writing it, and says nothing', async () => {
    const m = s.db.message({ body: 'Half a backup.', from: 1, chat: 1, at: new Date('2026-02-15T09:00:00Z') });
    s.db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const running = backUp({ date: '2026-02-15T22:00:00Z', finished: false, withLate: true });
    expect(await open.go(running)).toMatchObject({ ended: 'done', stored: 0, codes: ['backup-running'], problems: [], toDo: [] });
    expect(open.a.versions(m.guid)).toEqual([]);
    expect(await open.go(backUp({ date: '2026-02-15T22:10:00Z', withLate: true }))).toMatchObject({ ended: 'done', stored: 1, codes: [] });
    expect(open.a.versions(m.guid)).toHaveLength(1);
  });

  it('stops when a new backup starts while it reads, and takes the rest from the new backup', async () => {
    const added = Array.from({ length: 12 }, (_, i) => s.db.message({ body: `Message ${i} before the new backup.`, from: 1, chat: 1, at: new Date(Date.UTC(2026, 1, 16, 9, i)) }));
    s.db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const b = backUp({ date: '2026-02-16T22:00:00Z', withLate: true });
    // While the first list of messages is on its way, Apple's program starts the next backup.
    let touched = false;
    open.before = (call) => {
      if (call.what !== 'POST /device/v1/items' || touched) return;
      touched = true;
      const status = path.join(b.folder, 'Status.plist');
      writeFileSync(status, readFileSync(status));
      utimesSync(status, new Date(), new Date(Date.now() + 7000));
    };
    open.calls.length = 0;
    const first = await open.go(b, { batch: 5 });
    open.before = () => undefined;
    expect(touched).toBe(true);
    expect(first).toMatchObject({ ended: 'done', stored: 5, waiting: 7 });
    expect(readFileSync(logFile, 'utf8')).toContain('"event":"source-changed"');
    expect(inWork()).toEqual([]);

    const last = s.db.message({ body: 'Only in the newest backup.', from: 1, chat: 1, at: new Date('2026-02-17T09:00:00Z') });
    s.db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const second = await open.go(backUp({ date: '2026-02-17T22:00:00Z', withLate: true }), { batch: 5 });
    expect(second).toMatchObject({ ended: 'done', stored: 8, known: 0, waiting: 0 });
    // Each of them went out exactly once.
    for (const m of [...added, last]) expect(open.sent().filter((id) => id === m.guid), m.guid).toHaveLength(1);
    for (const m of [...added, last]) expect(open.a.versions(m.guid)).toHaveLength(1);
  });
});

describe('Windows: an encrypted backup', () => {
  it('asks for the backup password once, in words the person can act on', async () => {
    const b = backUp({ password: PASSWORD, date: '2026-02-18T22:00:00Z', withLate: true });
    expect(b.encrypted).toBe(true);
    const none = await locked.go(b);
    expect(none).toMatchObject({ ended: 'done', stored: 0, codes: ['needs-password'] });
    expect(none.toDo).toEqual(['The backup of "Noah\u2019s iPhone" is encrypted. Open Archive Suite Helper and type the backup password once.']);
    const wrong = await locked.go(b, { password: 'the passcode 123456' });
    expect(wrong).toMatchObject({ ended: 'done', stored: 0, codes: ['wrong-password'] });
    expect(wrong.toDo[0]).toMatch(/doesn't fit any more/);
    expect(locked.messages()).toEqual([]);
    expect(inWork()).toEqual([]);
  });

  it('opens it with the right password and takes every message and picture, with nothing decrypted left on the disk', async () => {
    const b = info();
    const before = everything(b.folder);
    const total = new Messages(s.db.db).count();
    // Held in memory where the system can do that, and once more through the helper's own folder as for a very large backup.
    // The time of the first run is up as soon as its first list of messages has gone out.
    const start = Date.now();
    let lists = 0;
    locked.before = (call) => void (call.what === 'POST /device/v1/items' && (lists += 1));
    const r = await locked.go(b, { password: PASSWORD, batch: 10, budget: 5 * 60_000, now: () => start + (lists ? 10 * 60_000 : 0) });
    locked.before = () => undefined;
    expect(r).toMatchObject({ ended: 'budget', stored: 10, waiting: total - 10 });
    expect(inWork()).toEqual([]);
    const rest = await locked.go(b, { password: PASSWORD, memoryMost: 0 });
    expect(rest).toMatchObject({ ended: 'done', refused: 0, waiting: 0, withoutFile: 0, codes: [] });
    expect(r.stored + rest.stored).toBe(total);
    expect(everything(b.folder)).toEqual(before);
    expect(inWork()).toEqual([]);

    expect(locked.messages()).toHaveLength(total + 3);
    expect(locked.a.versions(s.ids.long.guid)[0].text).toContain('Größe und Gewicht stimmen 🎒');
    for (const [name, fileName] of [['photo', 'IMG_0001.jpg'], ['video', 'summit.mov'], ['voice', 'Audio Message.caf'], ['late', 'group-photo.heic']] as const) {
      const made = [...s.files, s.late].find((f) => f.path.endsWith(`/${fileName}`))!;
      const item = locked.a.versions(s.ids[name].guid)[0];
      expect(item.files.filter((f) => f.role === 'attachment')).toMatchObject([{ name: fileName, size: made.data.length, sha256: sha(made.data) }]);
      expect(locked.a.fileOf(item, fileName).equals(made.data)).toBe(true);
    }
  });

  it('says so when the password was changed in Apple\'s program, and goes on with the new one', async () => {
    const m = s.db.message({ body: 'After the password was changed.', from: 1, chat: 1, at: new Date('2026-02-19T09:00:00Z') });
    s.db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const b = backUp({ password: 'a new password 2', date: '2026-02-19T22:00:00Z', withLate: true });
    expect((await locked.go(b, { password: PASSWORD })).codes).toEqual(['wrong-password']);
    expect(await locked.go(b, { password: 'a new password 2' })).toMatchObject({ ended: 'done', stored: 1, known: 0 });
    expect(locked.a.versions(m.guid)).toHaveLength(1);
  });
});

describe('Windows: the iPhones of two people, backed up on one computer', () => {
  it('a message to a group with both is kept for each of them, though one of the phones names no number of its own', async () => {
    const side = await Side.start('two phones');
    try {
      const guid = 'A1B2C3D4-0000-4000-8000-000000000001';
      const phone = (udid: string, name: string, own?: string): BackupInfo => {
        const db = new MadeUpMessages(path.join(root, `${udid}.db`));
        const from = db.handle('+12025550147');
        const chat = db.chat({ members: [from, db.handle('+12025550163')], identifier: 'chat77', group: true });
        db.message({ guid, body: 'Dinner at seven, all of you?', from, chat, at: new Date('2026-02-11T18:00:00Z'), ...(own ? { own } : { more: { destination_caller_id: null, account: null } }) });
        db.db.close();
        makeBackup({ root: backups, udid, name, messages: path.join(root, `${udid}.db`), date: new Date('2026-02-12T22:00:00Z') });
        return lookAt(path.join(backups, udid))!;
      };
      const [one, two] = [phone('00008140-001A2B3C4D5E6F11', 'iPhone of Pat', '+12025550100'), phone('00008140-001A2B3C4D5E6F12', 'iPhone of Kim')];
      expect(await side.go(one)).toMatchObject({ ended: 'done', stored: 1, known: 0 });
      expect(await side.go(two)).toMatchObject({ ended: 'done', stored: 1, known: 0 });
      const kept = side.messages();
      expect(kept.map((i) => [i.sourceId, i.account, i.phone])).toEqual(expect.arrayContaining([[guid, '+12025550100', one.id], [guid, 'My computer', two.id]]));
      // The mark says nothing about the phone itself.
      expect(JSON.stringify(kept)).not.toContain('001A2B3C4D5E6F');
    } finally {
      await side.close();
    }
  });
});

describe('Windows: what the helper leaves behind', () => {
  it('keeps no word of a message, no number and no password in its notes or its log', () => {
    open.state.close();
    locked.state.close();
    const secret = ['thermos', 'trailhead', 'Saturday', '2025550', 'example.com', 'Hiking', 'IMG_0001', 'summit', PASSWORD, 'a new password', UDID, 'Noah', open.c.key, locked.c.key];
    const kept = readdirSync(data, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
    expect(kept.length).toBeGreaterThanOrEqual(3);
    for (const e of kept) {
      const bytes = readFileSync(path.join(e.parentPath, e.name));
      for (const word of secret) {
        expect(bytes.includes(Buffer.from(word, 'utf8')), `"${word}" in ${e.name}`).toBe(false);
        expect(bytes.includes(Buffer.from(word, 'utf16le')), `"${word}" in ${e.name}`).toBe(false);
      }
    }
    expect(inWork()).toEqual([]);
    // Opened again only so that the end of the tests can close them.
    Object.assign(open, { state: new State(path.join(data, 'plain.db')) });
    Object.assign(locked, { state: new State(path.join(data, 'encrypted.db')) });
  });
});
