/**
 * The helper as a whole, one run after the other as the background job does them: connecting, reading, the daily
 * report, the reminders and every state the person can get into. The archive is the repository's real local mode.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backups, choose, connect, connectionOf, disconnect, isRunning, run, setPassword, statusOf } from '../src/helper.js';
import { Sorry } from '../src/line.js';
import { Messages } from '../src/messages.js';
import { VERSION } from '../src/places.js';
import { makeBackup } from './make-backup.js';
import { MadeUpMessages } from './make-db.js';
import { madeUpBytes, MAYA, OWN, story, type Story } from './story.js';
import { tryArchive, type TryArchive } from './try-archive.js';
import { tryHelper, type TryHelper } from './try-helper.js';

const root = mkdtempSync(path.join(tmpdir(), 'archive-helper-whole-'));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let a: TryArchive;
let other: TryArchive;

beforeAll(async () => {
  [a, other] = await Promise.all([tryArchive(), tryArchive()]);
});
afterAll(async () => {
  await a.close();
  await other.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const sorry = async (work: Promise<unknown>): Promise<string> => {
  const err = await work.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(Sorry);
  return (err as Error).message;
};
const reports = (h: TryHelper) => h.calls.filter((c) => c === 'POST /device/v1/report').length;

describe('the helper on Windows', () => {
  const folder = path.join(root, 'Backup');
  const phone = path.join(root, 'phone');
  let h: TryHelper;
  let computer: { line: string; id: string; connection: string };
  let s: Story;
  let work: Story;
  let rows = 0;
  const backUp = (o: { second?: boolean; at: number; password?: string }) =>
    makeBackup({ root: folder, udid: o.second ? '00008150-002B3C4D5E6F7A04' : '00008140-001A2B3C4D5E6F03', name: o.second ? 'Work iPhone' : 'Maya\u2019s iPhone', messages: (o.second ? work : s).db.file, files: [...(o.second ? work : s).files, (o.second ? work : s).late], date: new Date(o.at), password: o.password });

  beforeAll(async () => {
    mkdirSync(phone, { recursive: true });
    mkdirSync(folder, { recursive: true });
    s = story(path.join(phone, 'sms.db'), { where: 'iphone' });
    s.db.arrived(s.late.attachment, `~/${s.late.path}`);
    work = story(path.join(phone, 'work-sms.db'), { where: 'iphone' });
    work.db.arrived(work.late.attachment, `~/${work.late.path}`);
    rows = new Messages(s.db.db).count();
    h = tryHelper({ platform: 'win32', data: path.join(root, 'windows-data') });
    h.state.set('folders', [folder]);
    computer = await a.addComputer('The computer in the hall');
  });
  afterAll(() => {
    s.db.close();
    work.db.close();
    h.close();
  });

  it('says that it isn\'t connected yet, and tells the archive nothing', async () => {
    expect(await run(h)).toMatchObject({ ended: 'not-set-up', stored: 0, problems: ['This computer isn\'t connected with an archive yet. Open Archive Suite Helper and paste the line from the web page.'] });
    expect(h.calls).toEqual([]);
    expect(isRunning(h)).toBe(false);
  });

  it('takes the line only if the archive answers to it, and keeps the key in the protected store alone', async () => {
    expect(await sorry(connect(h, 'AS1.abc'))).toMatch(/cut off/);
    const gone = await a.addComputer('Taken away again');
    await a.owner('DELETE', `/api/devices/${gone.id}`);
    expect(await sorry(connect(h, gone.line))).toMatch(/doesn't take this line any more.+choose "Make a new key" in the menu beside this computer, and paste the new line\.$/);
    const nowhere = `AS1.${Buffer.from(JSON.stringify({ a: 'http://127.0.0.1:9', d: 'abcdefghij12', k: 'k'.repeat(40), t: 'iphone' })).toString('base64url')}`;
    expect(await sorry(connect(h, nowhere))).toMatch(/didn't answer/);
    expect(connectionOf(h)).toBeUndefined();
    expect(h.secrets.all.size).toBe(0);

    const r = await connect(h, `  ${computer.line}\n`);
    expect(r.address).toBe(a.address);
    expect(connectionOf(h)).toEqual({ address: a.address, device: computer.id });
    const key = (JSON.parse(Buffer.from(computer.line.slice(4), 'base64url').toString('utf8')) as { k: string }).k;
    expect(h.secrets.all.get('key')).toBe(key);
    for (const file of [h.places.state, `${h.places.state}-wal`, h.places.log]) expect(existsSync(file) && readFileSync(file).includes(Buffer.from(key)), file).toBe(false);
  });

  it('asks for a first backup while there is none, on the page, in its report and once on the screen', async () => {
    const st = (await run(h))!;
    expect(st.ended).toBe('done');
    expect(st.problems).toEqual(['No backup of an iPhone was found on this computer yet. Connect the iPhone by cable, open Apple Devices (or iTunes) and press Back Up Now.']);
    expect(h.notices).toEqual(st.problems);
    expect((await a.view(computer.id)).report).toMatchObject({ version: VERSION, waiting: 0, problems: st.problems });
    expect((await a.view(computer.id)).state).toBe('on');
    await run(h);
    expect(h.notices).toHaveLength(1);
  });

  it('reads the first backup, and reports that all is well', async () => {
    backUp({ at: h.clock - HOUR });
    expect(backups(h).map((b) => b.name)).toEqual(['Maya\u2019s iPhone']);
    const before = reports(h);
    const st = (await run(h))!;
    expect(st).toMatchObject({ ended: 'done', stored: rows, waiting: 0, problems: [], lastItemAt: '2026-02-12T08:05:00.000Z' });
    expect(st.lastStoredAt).toBe(new Date(h.clock).toISOString());
    expect(statusOf(h)).toEqual(st);
    expect(a.kept().filter((i) => i.kind !== 'file')).toHaveLength(rows + 2);
    // What is wrong has changed (nothing is, now), so the archive hears of it at once.
    expect(reports(h)).toBe(before + 1);
    const report = (await a.view(computer.id)).report!;
    expect(report).toMatchObject({ version: VERSION, waiting: 0, problems: [], lastItemAt: '2026-02-12T08:05:00.000Z' });
    expect(report.os).toMatch(/^(Windows|macOS|linux) /);
    expect(existsSync(h.places.work) ? readdirSync(h.places.work) : []).toEqual([]);
  });

  it('reports again when half a day has passed, not at every run', async () => {
    const before = reports(h);
    await run(h);
    h.clock += 6 * HOUR;
    await run(h);
    expect(reports(h)).toBe(before);
    h.clock += 5 * HOUR + 55 * 60_000;
    expect((await run(h))!.stored).toBe(0);
    expect(reports(h)).toBe(before + 1);
    h.clock += HOUR;
    await run(h);
    expect(reports(h)).toBe(before + 1);
  });

  it('reminds the person when no new backup came for two days, once a day, until one comes', async () => {
    const made = backups(h)[0].date!.getTime();
    h.clock = made + 2 * DAY - 60_000;
    expect((await run(h))!.problems).toEqual([]);
    expect(h.notices).toHaveLength(1);

    h.clock = made + 2 * DAY + 60_000;
    const st = (await run(h))!;
    expect(st.problems).toHaveLength(1);
    expect(st.problems[0]).toMatch(/^No new backup of "Maya\u2019s iPhone" for 2 days: the last one is from .+\. Connect the iPhone to this computer by cable, open Apple Devices \(or iTunes\) and press Back Up Now\. The iPhone asks for its passcode\.$/);
    expect(h.notices).toHaveLength(2);
    expect(h.notices[1]).toBe(st.problems[0]);
    // The owner of the archive hears of it too, in words that stay the same from day to day: the archive writes to
    // them whenever the words change.
    const told = (await a.view(computer.id)).report!.problems;
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/^The last backup of "Maya\u2019s iPhone" is from .+\. Messages since then are not in the archive\. Connect the iPhone to this computer by cable, open Apple Devices \(or iTunes\) and press Back Up Now\. The iPhone asks for its passcode\.$/);

    h.clock += 5 * HOUR;
    await run(h);
    expect(h.notices).toHaveLength(2);
    h.clock += 20 * HOUR;
    const next = (await run(h))!;
    expect(next.problems[0]).toMatch(/for 3 days/);
    expect(h.notices).toHaveLength(3);
    expect((await a.view(computer.id)).report!.problems).toEqual(told);

    const m = s.db.message({ body: 'After the long weekend.', from: 1, chat: 1, at: new Date('2026-02-20T08:00:00Z') });
    backUp({ at: h.clock - 10 * 60_000 });
    expect(await run(h)).toMatchObject({ ended: 'done', stored: 1, problems: [] });
    expect(a.versions(m.guid)).toHaveLength(1);
    expect((await a.view(computer.id)).report!.problems).toEqual([]);
  });

  it('goes on with its iPhone when the backup of a second one appears, says that the new one is not kept, and asks for the password of an encrypted backup', async () => {
    backUp({ second: true, at: h.clock - 5 * 60_000, password: 'two phones 1 password' });
    const [second, first] = backups(h);
    expect([first.name, second.name]).toEqual(['Maya\u2019s iPhone', 'Work iPhone']);
    const meanwhile = s.db.message({ body: 'While a second iPhone came into the house.', from: 1, chat: 1, at: new Date('2026-02-20T09:00:00Z') });
    backUp({ at: h.clock - 60_000 });
    const st = (await run(h))!;
    // The iPhone that was kept so far is kept on. The new one is not, and that is said, on the page and on the screen.
    expect(st).toMatchObject({ ended: 'done', stored: 1 });
    expect(a.versions(meanwhile.guid)).toHaveLength(1);
    expect(st.problems).toEqual(['This computer now holds a backup of "Work iPhone" too. Its messages are not kept. Open Archive Suite Helper and choose whether to keep them.']);
    expect(st.toDo).toEqual(st.problems);
    expect(h.notices.at(-1)).toBe(st.problems[0]);

    choose(h, [first.id, second.id]);
    h.clock += DAY + HOUR;
    const locked = (await run(h))!;
    expect(locked.problems).toEqual(['The backup of "Work iPhone" is encrypted. Open Archive Suite Helper and type the backup password once.']);
    expect(h.notices.at(-1)).toBe(locked.problems[0]);

    expect(await sorry(setPassword(h, second.id, ''))).toBe('Type the backup password.');
    expect(await sorry(setPassword(h, 'bnosuchbackup', 'x'))).toBe('This backup is no longer on this computer.');
    expect(await sorry(setPassword(h, second.id, '123456'))).toBe('This password doesn\'t open the backup of "Work iPhone". It is the one you set in Apple Devices or iTunes under "Encrypt local backup", not the passcode of the iPhone.');
    expect(h.secrets.all.has(`password-${second.id}`)).toBe(false);
    await setPassword(h, second.id, 'two phones 1 password');
    expect(h.secrets.all.get(`password-${second.id}`)).toBe('two phones 1 password');

    const open = (await run(h))!;
    expect(open).toMatchObject({ ended: 'done', stored: new Messages(work.db.db).count(), problems: [] });
    expect(a.versions(work.ids.bodyOnly.guid)).toHaveLength(1);
    // Only the chosen one is read from now on. The other was shown and not ticked: nothing more is said about it.
    choose(h, [first.id]);
    work.db.message({ body: 'Not chosen any more.', from: 1, chat: 1, at: new Date('2026-02-21T08:00:00Z') });
    backUp({ second: true, at: h.clock - 60_000, password: 'two phones 1 password' });
    expect(await run(h)).toMatchObject({ ended: 'done', stored: 0, problems: [] });
  });

  it('lets only one run work at a time, and isn\'t stopped by a run that died', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      writeFileSync(h.places.lock, JSON.stringify({ pid: child.pid, at: h.clock }));
      expect(isRunning(h)).toBe(true);
      expect(await run(h)).toBeUndefined();
      // A run that hangs for hours no longer counts.
      writeFileSync(h.places.lock, JSON.stringify({ pid: child.pid, at: h.clock - 4 * HOUR }));
      expect(await run(h)).toMatchObject({ ended: 'done' });
      writeFileSync(h.places.lock, JSON.stringify({ pid: child.pid, at: h.clock }));
    } finally {
      const ended = new Promise((r) => child.once('exit', r));
      child.kill();
      await ended;
    }
    expect(await run(h)).toMatchObject({ ended: 'done' });
    expect(isRunning(h)).toBe(false);
    writeFileSync(h.places.lock, 'half written');
    expect(await run(h)).toMatchObject({ ended: 'done' });
  });

  it('keeps everything waiting while the archive can\'t be reached, and says so after two days', async () => {
    const m = s.db.message({ body: 'Written while offline.', from: 1, chat: 1, at: new Date('2026-02-22T08:00:00Z') });
    backUp({ at: h.clock - 60_000 });
    h.offline = true;
    const before = h.notices.length;
    expect(await run(h)).toMatchObject({ ended: 'offline', stored: 0, problems: [] });
    h.clock += DAY;
    backUp({ at: h.clock - 60_000 });
    expect((await run(h))!.problems).toEqual([]);
    expect(h.notices).toHaveLength(before);
    h.clock += DAY + HOUR;
    backUp({ at: h.clock - 60_000 });
    const st = (await run(h))!;
    expect(st.problems).toEqual(['The archive could not be reached for 2 days. Is this computer online? Nothing is lost: the messages wait in Apple\'s own database.']);
    expect(h.notices.at(-1)).toBe(st.problems[0]);
    expect(a.versions(m.guid)).toEqual([]);

    h.offline = false;
    expect(await run(h)).toMatchObject({ ended: 'done', stored: 1, problems: [] });
    expect(a.versions(m.guid)).toHaveLength(1);
  });

  it('says that the owner has paused the connection', async () => {
    await a.owner('POST', `/api/connections/${computer.connection}/pause`);
    expect(await run(h)).toMatchObject({ ended: 'paused', problems: ['This connection is paused on the web page of your archive. Nothing is sent until it is switched on again.'] });
    // The owner paused it themselves, on the page that shows it: the archive is not told a problem for it.
    expect((await a.view(computer.id)).report!.problems).toEqual([]);
    await a.owner('POST', `/api/connections/${computer.connection}/resume`);
    expect(await run(h)).toMatchObject({ ended: 'done', problems: [] });
  });

  it('asks for a new line when the archive no longer takes its key, and goes on with it where it was', async () => {
    const next = await a.owner<{ line: string }>('POST', `/api/devices/${computer.id}/new-key`);
    const m = s.db.message({ body: 'After the new key.', from: 1, chat: 1, at: new Date('2026-02-23T08:00:00Z') });
    backUp({ at: h.clock - 60_000 });
    h.clock += DAY + HOUR;
    backUp({ at: h.clock - 60_000 });
    const st = (await run(h))!;
    expect(st.ended).toBe('not-connected');
    // A new key for the same computer keeps the numbers that were left out. A computer added anew would not.
    expect(st.problems[0]).toBe('The archive doesn\'t take the key of this computer any more. On the web page of your archive open Devices, choose "Make a new key" in the menu beside this computer, and paste the new line into Archive Suite Helper. Don\'t add the computer a second time.');
    expect(st.toDo).toEqual([st.problems[0]]);
    expect(h.notices.at(-1)).toBe(st.problems[0]);
    expect(h.state.get('refusedKey')).toBe(true);

    await connect(h, next.body.line);
    expect(h.state.get('refusedKey')).toBeUndefined();
    h.calls.length = 0;
    expect(await run(h)).toMatchObject({ ended: 'done', stored: 1, problems: [] });
    expect(a.versions(m.guid)).toHaveLength(1);
  });

  it('starts again from the beginning with another archive, and forgets everything when it is disconnected', async () => {
    const there = await other.addComputer();
    await connect(h, there.line);
    expect(connectionOf(h)).toEqual({ address: other.address, device: there.id });
    expect(h.state.sources()).toEqual([]);
    const total = new Messages(s.db.db).count();
    expect(await run(h)).toMatchObject({ ended: 'done', stored: total });
    expect(other.kept().filter((i) => i.kind !== 'file').length).toBeGreaterThan(total);

    await disconnect(h);
    expect(connectionOf(h)).toBeUndefined();
    expect(h.secrets.all.size).toBe(0);
    expect(await run(h)).toMatchObject({ ended: 'not-set-up' });
  });
});

describe('the helper on a Mac', () => {
  const home = path.join(root, 'mac-home');
  const dir = path.join(home, 'Library', 'Messages');
  let h: TryHelper;
  let db: MadeUpMessages;
  let computer: { line: string; id: string; connection: string };

  beforeAll(async () => {
    h = tryHelper({ platform: 'darwin', data: path.join(root, 'mac-data'), home });
    computer = await a.addComputer('The Mac');
    await connect(h, computer.line);
  });
  afterAll(() => {
    db?.close();
    h.close();
  });

  it('says what to do while this Mac has no messages', async () => {
    const st = (await run(h))!;
    expect(st.problems).toEqual(['This Mac has no messages yet. Open the Messages app and sign in with the Apple Account of your iPhone.']);
    expect(h.notices).toEqual(st.problems);
    expect(h.state.get('access')).toBeUndefined();
  });

  it('reads Messages where the Mac keeps them and notes that it was allowed to', async () => {
    mkdirSync(dir, { recursive: true });
    db = new MadeUpMessages(path.join(dir, 'chat.db'), { wal: true });
    const maya = db.handle(MAYA);
    const chat = db.chat({ members: [maya], identifier: MAYA, own: OWN });
    const m = db.message({ body: 'Read from the Mac.', from: maya, chat, at: new Date('2026-03-05T10:00:00Z') });
    expect(await run(h)).toMatchObject({ ended: 'done', stored: 1, problems: [] });
    expect(h.state.get('access')).toBe('yes');
    expect(a.versions(m.guid)).toMatchObject([{ text: 'Read from the Mac.', connection: { name: 'The Mac' } }]);
    expect((await a.view(computer.id)).report).toMatchObject({ problems: [], waiting: 0 });
  });

  it('says nothing about a database that is busy for a moment, and something after half an hour of it', async () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    db = new MadeUpMessages(path.join(dir, 'chat.db'));
    const maya = db.handle(MAYA);
    const m = db.message({ body: 'Behind the lock.', from: maya, chat: db.chat({ members: [maya], identifier: MAYA, own: OWN }), at: new Date('2026-03-06T10:00:00Z') });
    db.db.exec('BEGIN EXCLUSIVE');
    for (let i = 0; i < 5; i++) expect((await run(h))!.problems).toEqual([]);
    expect((await run(h))!.problems).toEqual(['The Messages database of this Mac has been busy for a while. The helper keeps trying.']);
    expect(h.notices).toHaveLength(1);
    db.db.exec('COMMIT');
    expect(await run(h)).toMatchObject({ ended: 'done', stored: 1, problems: [] });
    expect(a.versions(m.guid)).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('tells the person to give Full Disk Access when the Mac doesn\'t let it read', async () => {
    db.close();
    chmodSync(path.join(dir, 'chat.db'), 0o000);
    h.clock += 2 * DAY;
    const st = (await run(h))!;
    chmodSync(path.join(dir, 'chat.db'), 0o600);
    expect(st.problems).toEqual(['This Mac hasn\'t allowed the helper to read Messages yet. Open Archive Suite Helper and follow the step "Full Disk Access".']);
    expect(h.state.get('access')).toBe('no');
    expect(h.notices.at(-1)).toBe(st.problems[0]);
    db = new MadeUpMessages(path.join(root, 'unused.db'));
    await run(h);
    expect(h.state.get('access')).toBe('yes');
  });

  it('finds the pictures beside a database that was named by hand', async () => {
    const copied = path.join(root, 'copied');
    const folder = path.join(copied, 'Library', 'Messages');
    mkdirSync(path.join(folder, 'Attachments', 'aa'), { recursive: true });
    const elsewhere = new MadeUpMessages(path.join(folder, 'chat.db'));
    const picture = madeUpBytes('lake.jpg', 3000);
    writeFileSync(path.join(folder, 'Attachments', 'aa', 'lake.jpg'), picture);
    const maya = elsewhere.handle(MAYA);
    const m = elsewhere.message({ body: 'The lake this morning.', from: maya, chat: elsewhere.chat({ members: [maya], identifier: MAYA, own: OWN }), at: new Date('2026-03-08T07:00:00Z') });
    elsewhere.attachment(m.rowid, { path: '~/Library/Messages/Attachments/aa/lake.jpg', name: 'lake.jpg', type: 'image/jpeg', bytes: picture.length });
    elsewhere.close();
    const second = tryHelper({ platform: 'darwin', data: path.join(root, 'mac-data-2'), home: path.join(root, 'nobody-home') });
    try {
      await connect(second, (await a.addComputer('The second Mac')).line);
      second.state.set('database', path.join(folder, 'chat.db'));
      expect(await run(second)).toMatchObject({ ended: 'done', stored: 1, waiting: 0, problems: [] });
      const item = a.versions(m.guid)[0];
      expect(item.files.filter((x) => x.role === 'attachment')).toMatchObject([{ name: 'lake.jpg', size: picture.length }]);
      expect(a.fileOf(item, 'lake.jpg').equals(picture)).toBe(true);
    } finally {
      second.close();
    }
  });
});
