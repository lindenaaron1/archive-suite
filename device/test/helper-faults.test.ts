/**
 * The helper as a whole when something around it is not as it should be: an archive that can't take one message or
 * answers with faults, a choice of iPhones that keeps nothing, a clock that was wrong, a protected store that doesn't
 * open, a key that the archive took back. Each time the person has to hear what is true and what to do, and nothing
 * may be lost or sent where it doesn't belong. The archive is the repository's real local mode.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backups, choose, chosen, connect, connectionOf, disconnect, isRunning, keptOf, notesLost, run, setPassword, statusOf, whole } from '../src/helper.js';
import { openNotes, State } from '../src/state.js';
import { fileId, makeBackup } from './make-backup.js';
import { MadeUpMessages } from './make-db.js';
import { tryArchive, type TryArchive } from './try-archive.js';
import { tryHelper, type TryHelper } from './try-helper.js';

const root = mkdtempSync(path.join(tmpdir(), 'archive-helper-states-'));
const MAYA = '+12025550111';
const NOAH = '+12025550133';
const T = (minutes: number) => new Date(Date.UTC(2026, 10, 1, 12, minutes));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NEW_KEY = 'On the web page of your archive open Devices, choose "Make a new key" in the menu beside this computer, and paste the new line into Archive Suite Helper. Don\'t add the computer a second time.';

let a: TryArchive;
const open: Array<{ close(): void }> = [];
beforeAll(async () => {
  a = await tryArchive();
});
afterAll(async () => {
  for (const o of open) o.close();
  await a.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const reports = (h: TryHelper) => h.calls.filter((c) => c === 'POST /device/v1/report').length;

/** A Mac of its own: a home folder with a Messages database, and a helper that is connected with the archive. */
async function mac(name: string): Promise<{ h: TryHelper; db: MadeUpMessages; id: string; maya: number; chat: number }> {
  const home = path.join(root, name);
  mkdirSync(path.join(home, 'Library', 'Messages'), { recursive: true });
  const db = new MadeUpMessages(path.join(home, 'Library', 'Messages', 'chat.db'), { wal: true });
  const maya = db.handle(MAYA);
  const chat = db.chat({ members: [maya], identifier: MAYA });
  const h = tryHelper({ platform: 'darwin', data: path.join(root, `${name}-notes`), home });
  const computer = await a.addComputer(`Mac ${name}`);
  await connect(h, computer.line);
  open.push(db, h);
  return { h, db, id: computer.id, maya, chat };
}

/** What the owner of the archive reads. It holds no number, so that it stays the same while the number changes. */
const NOT_TAKEN = 'There are messages that the archive did not take. The helper sends them again once a day.';

describe('an archive that can\'t take one message', () => {
  for (const status of [500, 400, 413]) {
    it(`keeps all the others and says what is true, when the archive answers ${status} to that one`, async () => {
      const m = await mac(`one-of-sixty-${status}`);
      const made = Array.from({ length: 60 }, (_, i) => m.db.message({ text: `message ${i}`, from: m.maya, chat: m.chat, at: T(i) }));
      m.h.answer = (what, body) => (what === 'POST /device/v1/items' && body.includes('"message 30"') ? new Response('{"error":"The archive can\'t take this."}', { status, headers: { 'content-type': 'application/json' } }) : undefined);

      const first = (await run(m.h))!;
      expect(first).toMatchObject({ ended: 'done', stored: 59, waiting: 0 });
      expect(first.problems).toEqual(['1 message was not taken by the archive. The helper sends it again once a day.']);
      expect(first.toDo).toEqual([]);
      for (const i of [0, 29, 31, 59]) expect(a.versions(made[i].guid), `message ${i}`).toHaveLength(1);
      expect(a.versions(made[30].guid)).toEqual([]);
      // The archive hears of it too, so that its owner can see it on the web page.
      expect(reports(m.h)).toBe(1);
      expect((await a.view(m.id)).report!.problems).toEqual([NOT_TAKEN]);

      m.h.clock += 3 * DAY;
      const later = (await run(m.h))!;
      expect(later).toMatchObject({ ended: 'done', stored: 0, problems: first.problems, toDo: [] });
      expect(later.problems.join(' ')).not.toMatch(/reached|online/);
      expect(m.h.notices).toEqual([]);
      expect(reports(m.h)).toBe(2);
      // A message that came meanwhile is not held up by the one before it.
      const next = m.db.message({ text: 'written three days later', from: m.maya, chat: m.chat, at: T(90) });
      m.h.clock += HOUR;
      expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1 });
      expect(a.versions(next.guid)).toHaveLength(1);

      // The archive was mended: the message goes in with the daily try, and nothing is left to say.
      m.h.answer = undefined;
      m.h.clock += DAY;
      expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1, problems: [] });
      expect(a.versions(made[30].guid)).toHaveLength(1);
      expect((await a.view(m.id)).report!.problems).toEqual([]);
    }, 60_000);
  }

  it('tells an archive that answers with faults apart from one that can\'t be reached, and says after two days whom to ask', async () => {
    const m = await mac('archive-unwell');
    const made = m.db.message({ text: 'written while the archive was unwell', from: m.maya, chat: m.chat, at: T(1) });
    m.h.answer = () => new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'content-type': 'text/html' } });

    const first = (await run(m.h))!;
    expect(first).toMatchObject({ ended: 'trouble', stored: 0 });
    expect(first.problems).toEqual(['The archive answered with a fault at the last look. The helper tries again by itself.']);
    expect(first.toDo).toEqual([]);
    expect(m.h.notices).toEqual([]);
    // No message was marked as one that the archive can't take: the fault is the archive's, not the message's.
    expect(m.h.state.count('mac', 'refused')).toBe(0);

    m.h.clock += 2 * DAY + HOUR;
    const later = (await run(m.h))!;
    expect(later.ended).toBe('trouble');
    expect(later.toDo).toEqual(['The archive has answered with a fault for 2 days. Open its web page and see whether it works. If it doesn\'t, tell the person who set it up. Nothing is lost: the messages wait in Apple\'s own database.']);
    expect(later.problems.join(' ')).not.toMatch(/reached|online/);
    expect(m.h.notices).toEqual(later.toDo);

    m.h.answer = undefined;
    m.h.clock += HOUR;
    const before = reports(m.h);
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1, problems: [], toDo: [] });
    expect(a.versions(made.guid)).toHaveLength(1);
    expect(reports(m.h)).toBe(before + 1);
    expect((await a.view(m.id)).report!.problems).toEqual([]);
  }, 60_000);

  it('tells the owner of the archive only what lasts, in words that stay the same from day to day', async () => {
    const m = await mac('for-the-owner');
    const made = Array.from({ length: 4 }, (_, i) => m.db.message({ text: `while the lists fail ${i}`, from: m.maya, chat: m.chat, at: T(i) }));
    // Every list of messages fails. All the rest gets through, the report too.
    m.h.answer = (what) => (what === 'POST /device/v1/items' ? new Response('{"message":"Internal Server Error"}', { status: 502, headers: { 'content-type': 'application/json' } }) : undefined);
    const notTaken = '3 messages were not taken by the archive. The helper sends them again once a day.';

    const first = (await run(m.h))!;
    expect(first).toMatchObject({ ended: 'trouble', stored: 0, waiting: 1, toDo: [] });
    expect(first.problems).toEqual([notTaken, 'The archive answered with a fault at the last look. The helper tries again by itself.']);
    // The archive sends what it is told on to its owner by e-mail. What passes by itself is not worth a letter.
    expect((await a.view(m.id)).report!.problems).toEqual([NOT_TAKEN]);

    m.h.clock += 2 * DAY + HOUR;
    const second = (await run(m.h))!;
    expect(second.toDo).toEqual(['The archive has answered with a fault for 2 days. Open its web page and see whether it works. If it doesn\'t, tell the person who set it up. Nothing is lost: the messages wait in Apple\'s own database.']);
    const told = (await a.view(m.id)).report!.problems;
    expect(told).toEqual([NOT_TAKEN, 'The archive has answered this computer with a fault for more than two days. Open its web page and see whether it works. If it doesn\'t, tell the person who set it up. Nothing is lost: the messages wait in Apple\'s own database.']);

    m.h.clock += DAY;
    const third = (await run(m.h))!;
    expect(third.toDo[0]).toMatch(/^The archive has answered with a fault for 3 days\./);
    expect((await a.view(m.id)).report!.problems).toEqual(told);

    m.h.answer = undefined;
    m.h.clock += DAY;
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 4, problems: [], toDo: [] });
    expect(made.map((x) => a.versions(x.guid).length)).toEqual([1, 1, 1, 1]);
    expect((await a.view(m.id)).report!.problems).toEqual([]);
  }, 60_000);
});

describe('a choice of iPhones that keeps nothing', () => {
  const folder = path.join(root, 'Backup');
  const database = (name: string, words: string): string => {
    const file = path.join(root, `${name}.db`);
    rmSync(file, { force: true });
    const db = new MadeUpMessages(file);
    const maya = db.handle(MAYA);
    db.message({ text: words, from: maya, chat: db.chat({ members: [maya], identifier: MAYA }), at: T(1) });
    db.close();
    return file;
  };
  const windows = async (name: string): Promise<{ h: TryHelper; folder: string }> => {
    const own = path.join(folder, name);
    mkdirSync(own, { recursive: true });
    const h = tryHelper({ platform: 'win32', data: path.join(root, `${name}-notes`) });
    h.state.set('folders', [own]);
    await connect(h, (await a.addComputer(`Computer ${name}`)).line);
    open.push(h);
    return { h, folder: own };
  };

  it('says so when the only iPhone was unticked, on the page and on the screen', async () => {
    const w = await windows('unticked');
    makeBackup({ root: w.folder, udid: '00008110-000A1B2C3D4E5F60', name: 'Test iPhone', messages: database('unticked', 'kept before the tick was taken away'), date: new Date(w.h.clock - HOUR) });
    expect(await run(w.h)).toMatchObject({ ended: 'done', stored: 1, problems: [] });

    choose(w.h, []);
    w.h.clock += HOUR;
    const st = (await run(w.h))!;
    expect(st.problems).toEqual(['No iPhone is chosen, so no message is kept. Open Archive Suite Helper and tick the iPhone whose messages belong in your archive.']);
    expect(st.toDo).toEqual(st.problems);
    expect(w.h.notices).toEqual(st.problems);
    // Once a day, for as long as it stays so.
    w.h.clock += 5 * DAY;
    expect((await run(w.h))!.toDo).toEqual(st.problems);
    expect(w.h.notices).toEqual([st.problems[0], st.problems[0]]);

    choose(w.h, [backups(w.h)[0].id]);
    makeBackup({ root: w.folder, udid: '00008110-000A1B2C3D4E5F60', name: 'Test iPhone', messages: database('unticked', 'kept before the tick was taken away'), date: new Date(w.h.clock - HOUR) });
    expect(await run(w.h)).toMatchObject({ ended: 'done', problems: [], toDo: [] });
  });

  it('asks which iPhone to keep when it finds two at the first look, and keeps none before the answer', async () => {
    const w = await windows('two-at-once');
    makeBackup({ root: w.folder, udid: '00008110-000A1B2C3D4E5F61', name: 'Maya\u2019s iPhone', messages: database('two-a', 'from the first iPhone'), date: new Date(w.h.clock - HOUR) });
    makeBackup({ root: w.folder, udid: '00008140-0001111122223333', name: 'Work iPhone', messages: database('two-b', 'from the second iPhone'), date: new Date(w.h.clock - 2 * HOUR) });
    const st = (await run(w.h))!;
    expect(st).toMatchObject({ ended: 'done', stored: 0 });
    expect(st.problems).toEqual(['This computer holds backups of more than one iPhone. Open Archive Suite Helper and choose which to keep.']);
    expect(st.toDo).toEqual(st.problems);
    expect(w.h.notices).toEqual(st.problems);
    expect(w.h.calls.filter((c) => c === 'POST /device/v1/items')).toEqual([]);
  });

  it('names a new iPhone beside the one that an earlier version of the helper had noted as chosen', async () => {
    const w = await windows('new-beside-old');
    makeBackup({ root: w.folder, udid: '00008110-000A1B2C3D4E5F62', name: 'Old iPhone', messages: database('old', 'from the old iPhone'), date: new Date(w.h.clock - HOUR) });
    // As the notes looked before the helper wrote down which iPhones the person was asked about.
    w.h.state.set('chosen', [backups(w.h)[0].id]);
    expect(await run(w.h)).toMatchObject({ ended: 'done', stored: 1, problems: [] });

    w.h.clock += DAY;
    makeBackup({ root: w.folder, udid: '00008110-000A1B2C3D4E5F62', name: 'Old iPhone', messages: database('old', 'from the old iPhone'), date: new Date(w.h.clock - HOUR) });
    makeBackup({ root: w.folder, udid: '00008140-0004444455556666', name: 'New iPhone', messages: database('new', 'from the new iPhone'), date: new Date(w.h.clock - HOUR) });
    const st = (await run(w.h))!;
    expect(st.problems).toEqual(['This computer now holds a backup of "New iPhone" too. Its messages are not kept. Open Archive Suite Helper and choose whether to keep them.']);
    expect(st.toDo).toEqual(st.problems);
    expect(w.h.notices).toEqual(st.problems);
  });
});

describe('a look that does not get to an iPhone', () => {
  it('says again what was wrong there, and does not tell the archive that all is well', async () => {
    const folder = path.join(root, 'Backup-not-reached');
    mkdirSync(folder, { recursive: true });
    const h = tryHelper({ platform: 'win32', data: path.join(root, 'not-reached-notes') });
    h.state.set('folders', [folder]);
    const computer = await a.addComputer('Computer not-reached');
    await connect(h, computer.line);
    open.push(h);
    const file = path.join(root, 'not-reached.db');
    const db = new MadeUpMessages(file);
    const maya = db.handle(MAYA);
    const made = db.message({ text: 'behind a backup password', from: maya, chat: db.chat({ members: [maya], identifier: MAYA }), at: T(1) });
    db.close();
    makeBackup({ root: folder, udid: '00008110-000A1B2C3D4E5F61', name: 'Locked iPhone', messages: file, date: new Date(h.clock - HOUR), password: 'made-up password 3' });
    const locked = 'The backup of "Locked iPhone" is encrypted. Open Archive Suite Helper and type the backup password once.';
    expect(await run(h)).toMatchObject({ ended: 'done', stored: 0, problems: [locked], toDo: [locked] });
    expect((await a.view(computer.id)).report!.problems).toEqual([locked]);

    // The owner pauses the connection: now a look ends before it gets to the backup. The password is still missing.
    await a.owner('POST', `/api/connections/${computer.connection}/pause`);
    h.clock += HOUR;
    const paused = (await run(h))!;
    expect(paused.ended).toBe('paused');
    expect(paused.toDo).toEqual([locked]);
    expect(paused.problems).toEqual([locked, 'This connection is paused on the web page of your archive. Nothing is sent until it is switched on again.']);
    expect((await a.view(computer.id)).report!.problems).toEqual([locked]);

    // The password is typed while the connection is paused. From then on nobody is asked for it any more.
    await setPassword(h, backups(h)[0].id, 'made-up password 3');
    h.clock += HOUR;
    expect((await run(h))!.toDo).toEqual([]);
    expect((await a.view(computer.id)).report!.problems).toEqual([]);
    await a.owner('POST', `/api/connections/${computer.connection}/resume`);
    h.clock += HOUR;
    expect(await run(h)).toMatchObject({ ended: 'done', stored: 1, problems: [], toDo: [] });
    expect(a.versions(made.guid)).toHaveLength(1);
  });
});

describe('a clock that was wrong for a while', () => {
  it('goes on reporting and reminding when the clock is right again', async () => {
    // A Mac on which Messages was never opened: that is something the person has to do, so there is a reminder.
    const h = tryHelper({ platform: 'darwin', data: path.join(root, 'clock-notes'), home: path.join(root, 'clock') });
    open.push(h);
    await connect(h, (await a.addComputer('Mac clock')).line);
    const m = { h };
    const now = m.h.clock;
    const told = ['This Mac has no messages yet. Open the Messages app and sign in with the Apple Account of your iPhone.'];
    // One look while the clock stood two years ahead: the report and the reminder are noted with that time.
    m.h.clock = now + 730 * DAY;
    expect((await run(m.h))!.toDo).toEqual(told);
    expect(m.h.notices).toEqual(told);
    expect(reports(m.h)).toBe(1);

    m.h.clock = now;
    m.h.calls.length = 0;
    m.h.notices.length = 0;
    expect((await run(m.h))!.toDo).toEqual(told);
    expect(reports(m.h)).toBe(1);
    expect(m.h.notices).toEqual(told);
    // From here on as on any other day: nothing again within the hour, both again when their time has come.
    m.h.clock += HOUR;
    await run(m.h);
    expect(reports(m.h)).toBe(1);
    expect(m.h.notices).toHaveLength(1);
    m.h.clock += DAY;
    await run(m.h);
    expect(reports(m.h)).toBe(2);
    expect(m.h.notices).toHaveLength(2);
  });

  it('is not held back by the note of a run that was written with a clock ahead', async () => {
    const m = await mac('clock-lock');
    m.db.message({ text: 'waits behind a note from the future', from: m.maya, chat: m.chat, at: T(1) });
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      writeFileSync(m.h.places.lock, JSON.stringify({ pid: other.pid, at: m.h.clock + 730 * DAY }));
      expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1 });
    } finally {
      const ended = new Promise((r) => other.once('exit', r));
      other.kill();
      await ended;
    }
  });
});

describe('a protected store that doesn\'t open any more', () => {
  it('says that the key can\'t be read and what to do, sends nothing, and goes on with a new key', async () => {
    const m = await mac('store');
    const before = m.db.message({ text: 'kept before the store was lost', from: m.maya, chat: m.chat, at: T(1) });
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1 });

    m.h.locked = true;
    const waiting = m.db.message({ text: 'written while the key could not be read', from: m.maya, chat: m.chat, at: T(2) });
    m.h.clock += HOUR;
    m.h.calls.length = 0;
    const st = (await run(m.h))!;
    expect(st.ended).toBe('no-key');
    expect(st.problems).toEqual([`The key of this computer can't be read: the keychain of this Mac doesn't give it. Nothing is sent now. ${NEW_KEY}`]);
    expect(st.toDo).toEqual(st.problems);
    expect(m.h.notices).toEqual(st.problems);
    expect(m.h.calls).toEqual([]);
    // Once a day for as long as it stays so, and what the last good look found is not forgotten.
    m.h.clock += 5 * DAY;
    const still = (await run(m.h))!;
    expect(still).toMatchObject({ ended: 'no-key', lastItemAt: T(1).toISOString() });
    expect(m.h.notices).toHaveLength(2);
    expect(m.h.calls).toEqual([]);

    const next = await a.owner<{ line: string }>('POST', `/api/devices/${m.id}/new-key`);
    await connect(m.h, next.body.line);
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1, problems: [], toDo: [] });
    expect(a.versions(before.guid)).toHaveLength(1);
    expect(a.versions(waiting.guid)).toHaveLength(1);
  });
});

describe('a key that the archive doesn\'t take any more', () => {
  it('leads the person to a new key for the same computer, so that a number that was left out stays out', async () => {
    const m = await mac('new-key');
    const noah = m.db.handle(NOAH);
    const withNoah = m.db.chat({ members: [noah], identifier: NOAH });
    const kept = m.db.message({ text: 'for the archive', from: m.maya, chat: m.chat, at: T(1) });
    const own = m.db.message({ text: 'between Noah and me alone', from: noah, chat: withNoah, at: T(2) });
    expect((await a.owner('PUT', `/api/devices/${m.id}/left-out`, { number: NOAH, out: true })).status).toBe(200);
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1 });
    expect(a.versions(own.guid)).toEqual([]);

    const next = await a.owner<{ line: string }>('POST', `/api/devices/${m.id}/new-key`);
    m.h.clock += HOUR;
    const st = (await run(m.h))!;
    expect(st.ended).toBe('not-connected');
    expect(st.toDo).toEqual([`The archive doesn't take the key of this computer any more. ${NEW_KEY}`]);
    expect(m.h.notices).toEqual(st.toDo);
    // The way that would begin a computer without the left-out numbers is not the one the helper sends people.
    expect(st.problems.join(' ')).not.toMatch(/press Add a computer/);

    await connect(m.h, next.body.line);
    const later = m.db.message({ text: 'again between Noah and me', from: noah, chat: withNoah, at: T(3) });
    const more = m.db.message({ text: 'again for the archive', from: m.maya, chat: m.chat, at: T(4) });
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1, problems: [] });
    expect(a.versions(kept.guid)).toHaveLength(1);
    expect(a.versions(more.guid)).toHaveLength(1);
    expect(a.versions(own.guid)).toEqual([]);
    expect(a.versions(later.guid)).toEqual([]);
  });
});

describe('Apple\'s messages that can\'t be read at look after look', () => {
  it('says at once that the Messages database of a Mac is damaged, tells the owner of the archive, and does not report that nothing waits', async () => {
    const home = path.join(root, 'damaged-page');
    mkdirSync(path.join(home, 'Library', 'Messages'), { recursive: true });
    const file = path.join(home, 'Library', 'Messages', 'chat.db');
    const db = new MadeUpMessages(file);
    const maya = db.handle(MAYA);
    const chat = db.chat({ members: [maya], identifier: MAYA });
    db.db.exec('BEGIN');
    for (let i = 0; i < 400; i++) db.message({ text: `on a damaged disk ${i} ${'x'.repeat(200)}`, from: maya, chat, at: T(i) });
    db.db.exec('COMMIT');
    const top = (db.db.prepare('SELECT rootpage AS p FROM sqlite_master WHERE name = \'message\'').get() as { p: number }).p;
    db.close();
    // One page in the middle of the table of messages is overwritten, as a disk that fails does it.
    const PAGE = 4096;
    const f = openSync(file, 'r+');
    const first = Buffer.alloc(PAGE);
    readSync(f, first, 0, PAGE, (top - 1) * PAGE);
    const child = first.readUInt32BE(first.readUInt16BE(12 + 2 * (first.readUInt16BE(3) >> 1)));
    expect(child).toBeGreaterThan(1);
    expect(child * PAGE).toBeLessThanOrEqual(statSync(file).size);
    writeSync(f, Buffer.alloc(PAGE, 0x5a), 0, PAGE, (child - 1) * PAGE);
    closeSync(f);

    const h = tryHelper({ platform: 'darwin', data: path.join(root, 'damaged-page-notes'), home });
    open.push(h);
    const computer = await a.addComputer('Mac damaged-page');
    await connect(h, computer.line);
    const damaged = 'The Messages database of this Mac is damaged, so the helper can\'t read it. Restart the Mac and open the Messages app once. If it stays so, ask Apple Support how to repair Messages.';
    const st = (await run(h))!;
    expect(st).toMatchObject({ ended: 'done', stored: 0, notRead: true });
    expect(st.problems).toEqual([damaged]);
    expect(st.toDo).toEqual([damaged]);
    expect(h.notices).toEqual([damaged]);
    const told = (await a.view(computer.id)).report!;
    expect(told.problems).toEqual([damaged]);
    // Whether anything waits, the helper doesn't know: so it doesn't say "nothing".
    expect(told.waiting).toBeUndefined();

    // Day after day the same, with one reminder a day.
    for (let d = 0; d < 3; d++) {
      h.clock += DAY;
      expect((await run(h))!.toDo).toEqual([damaged]);
    }
    expect(h.notices).toEqual([damaged, damaged, damaged, damaged]);
    expect((await a.view(computer.id)).report).toMatchObject({ problems: [damaged] });
    expect((await a.view(computer.id)).report!.waiting).toBeUndefined();
  }, 60_000);

  it('says the same when the damage is at the very beginning of the database, where its list of tables stands', async () => {
    const home = path.join(root, 'damaged-beginning');
    mkdirSync(path.join(home, 'Library', 'Messages'), { recursive: true });
    const file = path.join(home, 'Library', 'Messages', 'chat.db');
    const db = new MadeUpMessages(file);
    const maya = db.handle(MAYA);
    db.message({ text: 'behind a damaged beginning', from: maya, chat: db.chat({ members: [maya], identifier: MAYA }), at: T(1) });
    db.close();
    const f = openSync(file, 'r+');
    writeSync(f, Buffer.alloc(4096 - 100, 0x5a), 0, 4096 - 100, 100);
    closeSync(f);
    const h = tryHelper({ platform: 'darwin', data: path.join(root, 'damaged-beginning-notes'), home });
    open.push(h);
    await connect(h, (await a.addComputer('Mac damaged-beginning')).line);
    const damaged = 'The Messages database of this Mac is damaged, so the helper can\'t read it. Restart the Mac and open the Messages app once. If it stays so, ask Apple Support how to repair Messages.';
    const st = (await run(h))!;
    expect(st).toMatchObject({ ended: 'done', stored: 0, notRead: true });
    expect(st.toDo).toEqual([damaged]);
    expect(h.notices).toEqual([damaged]);
  });

  it('tells the person and the owner after a day in which a backup could never be read, and says meanwhile that it could not read it', async () => {
    const folder = path.join(root, 'Backup-not-read');
    mkdirSync(folder, { recursive: true });
    const h = tryHelper({ platform: 'win32', data: path.join(root, 'not-read-notes') });
    h.state.set('folders', [folder]);
    const computer = await a.addComputer('Computer not-read');
    await connect(h, computer.line);
    open.push(h);
    const file = path.join(root, 'not-read.db');
    const db = new MadeUpMessages(file);
    const maya = db.handle(MAYA);
    const made = db.message({ text: 'in a backup that can\'t be read', from: maya, chat: db.chat({ members: [maya], identifier: MAYA }), at: T(1) });
    db.close();
    /** A new backup, as Apple's program makes one every day. `whole`: with its messages; otherwise a folder lies where they should be. */
    const backUp = (whole: boolean): void => {
      const made = makeBackup({ root: folder, udid: '00008110-000A1B2C3D4E5F6A', name: 'Test iPhone', messages: file, date: new Date(h.clock - HOUR) });
      if (whole) return;
      const id = fileId('HomeDomain', 'Library/SMS/sms.db');
      const at = path.join(made, id.slice(0, 2), id);
      expect(existsSync(at)).toBe(true);
      rmSync(at);
      mkdirSync(at);
    };

    backUp(false);
    const first = (await run(h))!;
    expect(first).toMatchObject({ ended: 'done', stored: 0, toDo: [], notRead: true });
    expect(h.notices).toEqual([]);
    expect((await a.view(computer.id)).report!.waiting).toBeUndefined();
    expect((await a.view(computer.id)).report!.problems).toEqual([]);

    h.clock += 12 * HOUR;
    backUp(false);
    expect(await run(h)).toMatchObject({ toDo: [], notRead: true });

    h.clock += 12 * HOUR;
    backUp(false);
    const notRead = 'The helper has not been able to read the backup of "Test iPhone" for more than a day. Make a new one: connect the iPhone to this computer by cable, open Apple Devices (or iTunes) and press Back Up Now. If it stays so, install the newest Archive Suite Helper.';
    const later = (await run(h))!;
    expect(later).toMatchObject({ ended: 'done', stored: 0, notRead: true });
    expect(later.toDo).toEqual([notRead]);
    expect(later.problems).toEqual([notRead]);
    expect(h.notices).toEqual([notRead]);
    expect((await a.view(computer.id)).report!.problems).toEqual([notRead]);
    expect((await a.view(computer.id)).report!.waiting).toBeUndefined();

    // A backup that can be read: all of it is over, and the count is said again.
    h.clock += HOUR;
    backUp(true);
    const good = (await run(h))!;
    expect(good).toMatchObject({ ended: 'done', stored: 1, waiting: 0, problems: [], toDo: [] });
    expect(good.notRead).toBeUndefined();
    expect(a.versions(made.guid)).toHaveLength(1);
    expect((await a.view(computer.id)).report).toMatchObject({ problems: [], waiting: 0 });
    // One bad look afterwards begins a new day.
    h.clock += HOUR;
    backUp(false);
    expect(await run(h)).toMatchObject({ toDo: [], notRead: true });
  }, 60_000);

  it('tells the person after a day in which the Messages database of a Mac was busy at every look', async () => {
    const home = path.join(root, 'busy-for-a-day');
    mkdirSync(path.join(home, 'Library', 'Messages'), { recursive: true });
    const db = new MadeUpMessages(path.join(home, 'Library', 'Messages', 'chat.db'));
    const maya = db.handle(MAYA);
    const h = tryHelper({ platform: 'darwin', data: path.join(root, 'busy-for-a-day-notes'), home });
    const computer = await a.addComputer('Mac busy-for-a-day');
    await connect(h, computer.line);
    open.push(db, h);
    const m = { h, db, id: computer.id };
    const made = db.message({ text: 'behind a lock that stays', from: maya, chat: db.chat({ members: [maya], identifier: MAYA }), at: T(1) });
    const lock = db;
    lock.db.exec('BEGIN EXCLUSIVE');
    const first = (await run(m.h))!;
    expect(first).toMatchObject({ ended: 'done', stored: 0, problems: [], toDo: [], notRead: true });
    m.h.clock += DAY;
    expect((await run(m.h))!.toDo).toEqual([]);
    m.h.clock += HOUR;
    const notRead = 'The helper has not been able to read the messages of this Mac for more than a day. Restart the Mac. If it stays so, install the newest Archive Suite Helper.';
    const later = (await run(m.h))!;
    expect(later.toDo).toEqual([notRead]);
    expect(m.h.notices).toEqual([notRead]);
    expect((await a.view(m.id)).report!.problems).toEqual([notRead]);
    lock.db.exec('COMMIT');
    m.h.clock += HOUR;
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1, problems: [], toDo: [] });
    expect(a.versions(made.guid)).toHaveLength(1);
  }, 60_000);
});

describe('a helper that is connected anew, or disconnected, while a run goes on', () => {
  /** Does `what` when the helper sends its nth list of messages, before that list goes out. */
  const atList = (h: TryHelper, n: number, what: () => Promise<unknown>): { lists: () => number } => {
    const inner = h.fetch!;
    let lists = 0;
    (h as { fetch: typeof fetch }).fetch = async (input, init) => {
      if (new URL(String(input)).pathname === '/device/v1/items' && ++lists === n) await what();
      return inner(input, init);
    };
    return { lists: () => lists };
  };

  it('ends the run before its next request when the line of another archive is pasted, and the other archive gets everything', async () => {
    const m = await mac('another-archive');
    const made = Array.from({ length: 60 }, (_, i) => m.db.message({ text: `for whichever archive ${i}`, from: m.maya, chat: m.chat, at: T(i) }));
    const b = await tryArchive();
    try {
      const two = await b.addComputer('Mac at the other archive');
      const seen = atList(m.h, 2, () => connect(m.h, two.line));
      // The look that the page starts right then ends at once: the old run has its turn still. So the run that was
      // going on begins once more by itself, for the new connection, and the web page has its report without a wait.
      expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 60, waiting: 0, problems: [] });
      expect(connectionOf(m.h)).toMatchObject({ address: b.address, device: two.id });
      expect((await b.view(two.id)).report).toMatchObject({ waiting: 0, problems: [] });
      // The second list was on its way when the line was pasted. Nothing was asked of the first archive after it.
      expect(seen.lists()).toBe(2 + 3);
      const first = new Set(a.kept().map((i) => i.sourceId));
      // On a slow computer connecting can outlast the time that the second list has. Then it isn't kept there.
      expect([25, 50]).toContain(made.filter((x) => first.has(x.guid)).length);
      // What the first archive took is no note about the other one.
      expect(b.kept().map((i) => i.sourceId).sort()).toEqual(made.map((x) => x.guid).sort());
      expect(keptOf(m.h)).toBe(60);
    } finally {
      await b.close();
    }
  }, 60_000);

  it('sends nothing more once the person has pressed Disconnect', async () => {
    const m = await mac('disconnected-meanwhile');
    const made = Array.from({ length: 60 }, (_, i) => m.db.message({ text: `not after Disconnect ${i}`, from: m.maya, chat: m.chat, at: T(i) }));
    const seen = atList(m.h, 1, () => disconnect(m.h));
    m.h.calls.length = 0;
    expect(await run(m.h)).toBeUndefined();
    // The one list that was on its way went out. No other followed, and no report.
    expect(seen.lists()).toBe(1);
    expect(m.h.calls.filter((c) => c === 'POST /device/v1/report')).toEqual([]);
    const kept = new Set(a.kept().map((i) => i.sourceId));
    expect(made.filter((x) => kept.has(x.guid)).length).toBeLessThanOrEqual(25);
    expect(connectionOf(m.h)).toBeUndefined();
    expect(m.h.secrets.all.size).toBe(0);
  }, 60_000);

  for (const pictures of [1, 3]) it(`sends no further picture and no message after it, when Disconnect is pressed while the first of ${pictures} is on its way`, async () => {
    const m = await mac(`disconnected-upload-${pictures}`);
    for (let i = 0; i < pictures; i++) {
      const x = m.db.message({ text: `with a large picture ${i}`, from: m.maya, chat: m.chat, at: T(i) });
      const data = randomBytes(600_000);
      const file = path.join('Library', 'Messages', 'Attachments', `large-${i}.jpg`);
      mkdirSync(path.join(m.h.home, path.dirname(file)), { recursive: true });
      writeFileSync(path.join(m.h.home, file), data);
      m.db.attachment(x.rowid, { path: `~/${file.replaceAll('\\', '/')}`, name: `large-${i}.jpg`, type: 'image/jpeg', bytes: data.length });
    }
    // The place for the pictures is a server of this test, which counts what reaches it.
    let puts = 0;
    const store = createServer((q, r) => {
      puts++;
      q.resume();
      q.on('end', () => void disconnect(m.h).then(() => r.end()));
    });
    await new Promise<void>((done) => store.listen(0, '127.0.0.1', done));
    try {
      const url = `http://127.0.0.1:${(store.address() as AddressInfo).port}/picture`;
      m.h.answer = (what, body) => (what === 'POST /device/v1/files' ? Response.json({ files: (JSON.parse(body) as { files: Array<{ sha256: string }> }).files.map((f) => ({ sha256: f.sha256, have: false, url })) }) : undefined);
      m.h.calls.length = 0;
      expect(await run(m.h)).toBeUndefined();
      expect(puts).toBe(1);
      const asked = m.h.calls.indexOf('POST /device/v1/files');
      expect(asked).toBeGreaterThanOrEqual(0);
      expect(m.h.calls.slice(asked + 1)).toEqual([]);
      expect(m.h.state.count('mac', 'ok')).toBe(0);
    } finally {
      store.closeAllConnections();
      await new Promise((done) => store.close(done));
    }
  }, 60_000);

  /** Does `what` while the protected store is asked for the key the next time. The store then gives what it held before. */
  const atKey = (h: TryHelper, what: () => Promise<unknown>): void => {
    const secrets = h.secrets as { get: (name: string) => Promise<string | undefined> };
    const get = secrets.get;
    secrets.get = async (name) => {
      const value = await get(name);
      if (name === 'key') {
        secrets.get = get;
        await what();
      }
      return value;
    };
  };

  it('says and notes nothing when it is disconnected while its key is read, whether the key was there or not', async () => {
    const m = await mac('disconnected-key');
    m.db.message({ text: 'before anything', from: m.maya, chat: m.chat, at: T(1) });
    await run(m.h);
    for (const lost of [false, true]) {
      const next = await a.owner<{ line: string }>('POST', `/api/devices/${m.id}/new-key`);
      await connect(m.h, next.body.line);
      if (lost) m.h.secrets.all.clear();
      const before = statusOf(m.h);
      m.h.calls.length = 0;
      m.h.clock += 2 * DAY;
      atKey(m.h, () => disconnect(m.h));
      expect(await run(m.h)).toBeUndefined();
      expect(m.h.calls).toEqual([]);
      expect(m.h.notices).toEqual([]);
      expect(m.h.state.get('noKey')).toBeUndefined();
      expect(statusOf(m.h)).toEqual(before);
    }
  });

  it('goes on with the new key at once when the line is pasted while the old key can\'t be read', async () => {
    const m = await mac('connected-key');
    const made = m.db.message({ text: 'sent with the new key', from: m.maya, chat: m.chat, at: T(1) });
    m.h.secrets.all.clear();
    const next = await a.owner<{ line: string }>('POST', `/api/devices/${m.id}/new-key`);
    atKey(m.h, () => connect(m.h, next.body.line));
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1, problems: [], toDo: [] });
    expect(m.h.state.get('noKey')).toBeUndefined();
    expect(m.h.notices).toEqual([]);
    expect(a.versions(made.guid)).toHaveLength(1);
  });

  it('keeps the notes when the new line is of the same computer at the same archive', async () => {
    const m = await mac('same-archive');
    const made = m.db.message({ text: 'sent before the new key', from: m.maya, chat: m.chat, at: T(1) });
    expect(await run(m.h)).toMatchObject({ stored: 1 });
    const next = await a.owner<{ line: string }>('POST', `/api/devices/${m.id}/new-key`);
    await connect(m.h, next.body.line);
    expect(keptOf(m.h)).toBe(1);
    m.h.calls.length = 0;
    m.h.clock += HOUR;
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 0 });
    expect(m.h.calls.filter((c) => c === 'POST /device/v1/items')).toEqual([]);
    expect(a.versions(made.guid)).toHaveLength(1);
  });

  it('reports at its next look after a new key, also when nothing is new, so that the web page can say that it is connected', async () => {
    const m = await mac('new-key-report');
    await run(m.h);
    const before = (await a.view(m.id)).seenAt!;
    const made = await a.owner<{ line: string }>('POST', `/api/devices/${m.id}/new-key`);
    await connect(m.h, made.body.line);
    m.h.calls.length = 0;
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 0 });
    expect(m.h.calls).toContain('POST /device/v1/report');
    expect(Date.parse((await a.view(m.id)).seenAt!)).toBeGreaterThan(Date.parse(before));
    // Only once: the look after it has nothing to say.
    m.h.calls.length = 0;
    await run(m.h);
    expect(m.h.calls).not.toContain('POST /device/v1/report');
  });

  it('begins with empty notes at another archive for an iPhone whose backup is not on this computer just then', async () => {
    const folder = path.join(root, 'Backup-unplugged');
    mkdirSync(folder, { recursive: true });
    const h = tryHelper({ platform: 'win32', data: path.join(root, 'unplugged-notes') });
    h.state.set('folders', [folder]);
    open.push(h);
    await connect(h, (await a.addComputer('Computer unplugged')).line);
    const file = path.join(root, 'unplugged.db');
    const db = new MadeUpMessages(file);
    const maya = db.handle(MAYA);
    const made = db.message({ text: 'on a drive that is unplugged for a while', from: maya, chat: db.chat({ members: [maya], identifier: MAYA }), at: T(1) });
    db.close();
    const date = new Date(h.clock - HOUR);
    makeBackup({ root: folder, udid: '00008110-000A1B2C3D4E5F6B', name: 'Test iPhone', messages: file, date });
    expect(await run(h)).toMatchObject({ ended: 'done', stored: 1 });

    // The drive with the backup is unplugged while the line of another archive is pasted, and plugged in again.
    const b = await tryArchive();
    try {
      const unplugged = path.join(root, 'the drive, unplugged');
      renameSync(path.join(folder, '00008110-000A1B2C3D4E5F6B'), unplugged);
      expect(backups(h)).toEqual([]);
      await connect(h, (await b.addComputer('Computer unplugged')).line);
      expect(keptOf(h)).toBe(0);
      // A look while the drive is away finds no iPhone.
      h.clock += HOUR;
      expect(await run(h)).toMatchObject({ ended: 'done', stored: 0 });
      // The same backup, file for file: nothing in it says that there is something to send.
      renameSync(unplugged, path.join(folder, '00008110-000A1B2C3D4E5F6B'));
      h.clock += HOUR;
      expect(await run(h)).toMatchObject({ ended: 'done', stored: 1, problems: [] });
      expect(b.versions(made.guid)).toHaveLength(1);
    } finally {
      await b.close();
    }
  }, 60_000);
});

describe('a computer that stands on the web page a second time', () => {
  it('sends an own message under the number it had there, also when the owner has another number by now', async () => {
    const m = await mac('second-entry');
    // A message as some systems leave it: its row names none of the owner's numbers.
    const nameless = m.db.message({ text: 'which number was it sent from?', mine: true, chat: m.chat, at: T(1), more: { destination_caller_id: null, account: null } });
    m.db.message({ text: 'to the old number', from: m.maya, chat: m.chat, own: '+12025550100', at: T(2) });
    expect(await run(m.h)).toMatchObject({ stored: 2 });
    for (let i = 0; i < 5; i++) m.db.message({ text: `to the new number ${i}`, from: m.maya, chat: m.chat, own: '+12025550101', at: T(3 + i) });
    await connect(m.h, (await a.addComputer('Mac second-entry, again')).line);
    expect(keptOf(m.h)).toBe(0);
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 5 });
    expect(a.versions(nameless.guid)).toHaveLength(1);
  });

  it('keeps nothing of one archive in its notes for another', async () => {
    const m = await mac('nothing-of-the-first');
    m.db.message({ text: 'in both archives', from: m.maya, chat: m.chat, at: T(1) });
    await run(m.h);
    const b = await tryArchive();
    try {
      const mark = () => {
        m.h.state.set('own:mac', '+12025550100');
        m.h.state.set('slow:mac', { 1: m.h.clock });
      };
      mark();
      await connect(m.h, (await a.addComputer('Mac nothing-of-the-first, again')).line);
      expect([m.h.state.get('own:mac'), m.h.state.get('slow:mac')]).toEqual(['+12025550100', undefined]);
      mark();
      await connect(m.h, (await b.addComputer('Mac nothing-of-the-first')).line);
      expect([m.h.state.get('own:mac'), m.h.state.get('slow:mac')]).toEqual([undefined, undefined]);
    } finally {
      await b.close();
    }
  });

  it('leaves what was deleted marked as deleted in the archive, and so does a computer whose notes were lost', async () => {
    const m = await mac('still-deleted');
    const gone = [m.db.message({ text: 'its conversation was removed', from: m.maya, chat: m.chat, at: T(1) }), m.db.message({ text: 'moved to Recently Deleted', from: m.maya, chat: m.chat, at: T(2) })];
    expect(await run(m.h)).toMatchObject({ stored: 2 });
    m.db.db.prepare('DELETE FROM chat_message_join WHERE message_id = ?').run(gone[0].rowid);
    m.db.delete(gone[1].rowid, T(3));
    const twoLooks = async (h: TryHelper): Promise<void> => {
      await run(h);
      h.clock += HOUR;
      expect(await run(h)).toMatchObject({ ended: 'done', waiting: 0 });
      h.clock += HOUR;
    };
    const marks = async () => Promise.all(gone.map(async (x) => {
      const { body } = await a.owner<{ deletedAt?: string; backAt?: string }>('GET', `/api/items/${a.versions(x.guid)[0].id}`);
      return [body.deletedAt !== undefined, body.backAt !== undefined];
    }));
    await twoLooks(m.h);
    expect(await marks()).toEqual([[true, false], [true, false]]);

    await connect(m.h, (await a.addComputer('Mac still-deleted, again')).line);
    await twoLooks(m.h);
    expect(await marks()).toEqual([[true, false], [true, false]]);

    // The notes are gone, the key is still in the protected store. A new line is pasted.
    m.h.state.close();
    for (const end of ['', '-wal', '-shm']) rmSync(m.h.places.state + end, { force: true });
    const h = tryHelper({ platform: 'darwin', data: m.h.places.data, home: m.h.home });
    open.splice(open.indexOf(m.h), 1, h);
    await connect(h, (await a.addComputer('Mac still-deleted, once more')).line);
    await twoLooks(h);
    expect(await marks()).toEqual([[true, false], [true, false]]);
    expect(gone.map((x) => a.versions(x.guid).length)).toEqual([2, 2]);
  }, 60_000);
});

describe('the choice of iPhones, when one of them is not there just then', () => {
  it('keeps the tick of an iPhone whose backup is on a drive that is unplugged', async () => {
    const folder = path.join(root, 'Backup-two-drives');
    mkdirSync(folder, { recursive: true });
    const h = tryHelper({ platform: 'win32', data: path.join(root, 'two-drives-notes') });
    h.state.set('folders', [folder]);
    open.push(h);
    const file = path.join(root, 'two-drives.db');
    const db = new MadeUpMessages(file);
    db.message({ text: 'of either iPhone', from: db.handle(MAYA), at: T(1) });
    db.close();
    const one = { root: folder, udid: '00008110-000A1B2C3D4E5F6C', name: 'First iPhone', messages: file, date: new Date(h.clock - HOUR) };
    const two = { root: folder, udid: '00008140-0007777788889999', name: 'Second iPhone', messages: file, date: new Date(h.clock - HOUR) };
    makeBackup(one);
    makeBackup(two);
    const [first, second] = [backups(h).find((x) => x.name === 'First iPhone')!.id, backups(h).find((x) => x.name === 'Second iPhone')!.id];
    choose(h, [first, second]);

    rmSync(path.join(folder, two.udid), { recursive: true });
    // The page shows one iPhone now. Its box is unticked and ticked again.
    choose(h, []);
    choose(h, [first]);
    makeBackup(two);
    expect(chosen(h, backups(h)).map((x) => x.name).sort()).toEqual(['First iPhone', 'Second iPhone']);
    // Nobody is asked about the second one as if it were new.
    expect(h.state.get<string[]>('decided')!.sort()).toEqual([first, second].sort());
  });
});

describe('one run at a time', () => {
  /** A program that runs for a while and is none of the helper's. */
  const stranger = () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const end = async (p: ReturnType<typeof stranger>): Promise<void> => {
    const ended = new Promise((r) => p.once('exit', r));
    p.kill();
    await ended;
  };

  it('is not held back for hours by the note of a run that died, when another program has its number now', async () => {
    const m = await mac('number-of-another-program');
    m.db.message({ text: 'waits behind the note of a dead run', from: m.maya, chat: m.chat, at: T(1) });
    const other = stranger();
    try {
      // A run that began a minute ago may still go on: it has ten minutes to say so.
      writeFileSync(m.h.places.lock, JSON.stringify({ pid: other.pid, at: m.h.clock - 60_000 }));
      expect(isRunning(m.h)).toBe(true);
      expect(await run(m.h)).toBeUndefined();
      // It has said nothing for more than ten minutes: whatever has that number now, it is no run of the helper.
      m.h.clock += 10 * 60_000;
      expect(isRunning(m.h)).toBe(false);
      expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1 });
      expect(existsSync(m.h.places.lock)).toBe(false);
    } finally {
      await end(other);
    }
  });

  it('waits for a run that has gone on for two hours and still says that it does', async () => {
    const m = await mac('long-run');
    m.db.message({ text: 'not sent twice at once', from: m.maya, chat: m.chat, at: T(1) });
    const other = stranger();
    try {
      writeFileSync(m.h.places.lock, JSON.stringify({ pid: other.pid, at: m.h.clock - 2 * HOUR, beat: m.h.clock - 60_000 }));
      expect(isRunning(m.h)).toBe(true);
      expect(await run(m.h)).toBeUndefined();
    } finally {
      await end(other);
    }
    // The program has ended: its note holds nobody back, and the page doesn't say that the helper is looking.
    expect(isRunning(m.h)).toBe(false);
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1 });
  });

  it('says again and again that it still goes on, for as long as a run takes', async () => {
    const m = await mac('still-going');
    m.db.message({ text: 'sent by a slow run', from: m.maya, chat: m.chat, at: T(1) });
    const inner = m.h.fetch!;
    const notes: Array<{ pid?: number; at?: number; beat?: number }> = [];
    let running = false;
    (m.h as { fetch: typeof fetch }).fetch = async (input, init) => {
      if (new URL(String(input)).pathname === '/device/v1/items') {
        // The archive takes its time, and the clock goes on.
        for (let i = 0; i < 3; i++) {
          m.h.clock += 4 * 60_000;
          await new Promise((r) => setTimeout(r, 150));
          notes.push(JSON.parse(readFileSync(m.h.places.lock, 'utf8')));
        }
        running = isRunning(m.h);
      }
      return inner(input, init);
    };
    const began = m.h.clock;
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1 });
    expect(notes.map((n) => [n.pid, n.at, n.beat])).toEqual([4, 8, 12].map((minutes) => [process.pid, began, began + minutes * 60_000]));
    // Twelve minutes after it began, the run still counts as going on: it said so a moment ago.
    expect(running).toBe(true);
    expect(readdirSync(m.h.places.data).filter((name) => name.startsWith('running'))).toEqual([]);
  });
});

describe('the count of messages kept', () => {
  it('holds a message whose words this helper could not read, as the archive has its record', async () => {
    const m = await mac('kept-count');
    m.db.message({ text: 'in plain words', from: m.maya, chat: m.chat, at: T(1) });
    const blank = m.db.message({ from: m.maya, chat: m.chat, at: T(2), more: { text: null } });
    m.db.db.prepare('UPDATE message SET attributedBody = ? WHERE ROWID = ?').run(Buffer.from('bplist00 in a form of a later year'), blank.rowid);
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 2 });
    expect(m.h.state.count('mac', 'blank')).toBe(1);
    expect(a.versions(blank.guid)).toHaveLength(1);
    expect(keptOf(m.h)).toBe(2);
  });

  it('tells the owner of the archive the same words on six days on which one more such message came', async () => {
    const m = await mac('one-more-each-day');
    const said = new Set<string>();
    const forPerson = new Set<string>();
    for (let d = 0; d < 6; d++) {
      const x = m.db.message({ from: m.maya, chat: m.chat, at: T(d), more: { text: null } });
      m.db.db.prepare('UPDATE message SET attributedBody = ? WHERE ROWID = ?').run(Buffer.from(`bplist00 unknown form ${d}`), x.rowid);
      const st = (await run(m.h))!;
      expect(st.toDo).toEqual([]);
      forPerson.add(st.problems.join(' '));
      said.add(JSON.stringify((await a.view(m.id)).report!.problems));
      m.h.clock += DAY;
    }
    expect([...said]).toEqual([JSON.stringify(['There are messages that were kept without their words in plain form: this helper doesn\'t know the form they are written in. The record of each is in the archive as Apple wrote it. A newer helper reads them again.'])]);
    // The person reads on the helper's page how many they are.
    expect(forPerson.size).toBe(6);
  }, 60_000);
});

describe('notes of the helper that are damaged', () => {
  it('are moved aside, and the helper says that it has to be connected again', async () => {
    const data = path.join(root, 'damaged-notes');
    mkdirSync(data, { recursive: true });
    const file = path.join(data, 'notes.db');
    const before = new State(file);
    before.set('connection', { address: 'https://archive.example.com', device: 'dev_made_up' });
    for (let i = 0; i < 2000; i++) before.mark('mac', i, `stamp ${i}`, 'ok', 1);
    before.close();
    rmSync(`${file}-wal`, { force: true });
    rmSync(`${file}-shm`, { force: true });
    // A page in the middle of the file is overwritten.
    const size = statSync(file).size;
    expect(size).toBeGreaterThan(5 * 4096);
    const f = openSync(file, 'r+');
    writeSync(f, Buffer.alloc(4096, 0x5a), 0, 4096, 3 * 4096);
    closeSync(f);

    const notes = openNotes(file);
    expect(notes.lost).toBe(true);
    expect(statSync(`${file}.damaged`).size).toBe(size);
    expect(notes.state.get('connection')).toBeUndefined();
    expect(notes.state.get('lostNotes')).toBe(true);
    notes.state.close();
    // Opened a second time, the new notes are kept, and still say what happened.
    const again = openNotes(file);
    expect(again.lost).toBe(false);
    expect(again.state.get('lostNotes')).toBe(true);
    again.state.close();

    const h = tryHelper({ platform: 'darwin', data, home: path.join(root, 'damaged-notes-home') });
    open.push(h);
    const told = `The helper's notes on this computer were lost. Nothing is sent until it is connected again. ${NEW_KEY}`;
    const st = (await run(h))!;
    expect(st).toMatchObject({ ended: 'not-set-up', problems: [told], toDo: [told] });
    expect(h.notices).toEqual([told]);
    expect(h.calls).toEqual([]);
    // Once a day, until a line is pasted.
    h.clock += HOUR;
    await run(h);
    expect(h.notices).toHaveLength(1);
    h.clock += DAY;
    await run(h);
    expect(h.notices).toHaveLength(2);

    mkdirSync(path.join(root, 'damaged-notes-home', 'Library', 'Messages'), { recursive: true });
    const db = new MadeUpMessages(path.join(root, 'damaged-notes-home', 'Library', 'Messages', 'chat.db'), { wal: true });
    open.push(db);
    const maya = db.handle(MAYA);
    const made = db.message({ text: 'sent with the new notes', from: maya, chat: db.chat({ members: [maya], identifier: MAYA }), at: T(1) });
    await connect(h, (await a.addComputer('Mac damaged-notes')).line);
    expect(h.state.get('lostNotes')).toBeUndefined();
    expect(await run(h)).toMatchObject({ ended: 'done', stored: 1, problems: [], toDo: [] });
    expect(a.versions(made.guid)).toHaveLength(1);
  });

  it('are missed also when their file is gone or empty, as long as the key shows that this computer was connected', async () => {
    const told = `The helper's notes on this computer were lost. Nothing is sent until it is connected again. ${NEW_KEY}`;
    for (const how of ['gone', 'empty'] as const) {
      const m = await mac(`notes-${how}`);
      await run(m.h);
      m.h.state.close();
      for (const end of ['-wal', '-shm']) rmSync(m.h.places.state + end, { force: true });
      if (how === 'gone') rmSync(m.h.places.state);
      else writeFileSync(m.h.places.state, '');
      const h = tryHelper({ platform: 'darwin', data: m.h.places.data, home: m.h.home });
      open.splice(open.indexOf(m.h), 1, h);
      for (const [name, value] of m.h.secrets.all) h.secrets.all.set(name, value);
      expect(await run(h), how).toMatchObject({ ended: 'not-set-up', problems: [told], toDo: [told] });
      expect(h.notices).toEqual([told]);
      expect(await notesLost(h)).toBe(true);
      const next = await a.owner<{ line: string }>('POST', `/api/devices/${m.id}/new-key`);
      await connect(h, next.body.line);
      expect(await notesLost(h)).toBe(false);
      expect(await run(h)).toMatchObject({ ended: 'done', toDo: [] });

      // Disconnected by the person, it is no computer that lost something. The same for one that was never connected.
      await disconnect(h);
      expect(await notesLost(h)).toBe(false);
      expect(await run(h)).toMatchObject({ ended: 'not-set-up', toDo: [] });
      expect(h.notices).toHaveLength(1);
    }
    const fresh = tryHelper({ platform: 'darwin', data: path.join(root, 'never-connected'), home: root });
    open.push(fresh);
    expect(await notesLost(fresh)).toBe(false);
  });

  it('are also notes that are no database at all', () => {
    const file = path.join(root, 'no-database', 'notes.db');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'This was a database once. '.repeat(400));
    const notes = openNotes(file);
    expect(notes.lost).toBe(true);
    expect(readFileSync(`${file}.damaged`, 'utf8')).toMatch(/^This was a database once\./);
    notes.state.set('folders', ['C:\\made-up']);
    notes.state.close();
    const again = openNotes(file);
    expect(again.lost).toBe(false);
    expect(again.state.get('folders')).toEqual(['C:\\made-up']);
    again.state.close();
  });
});

describe('the right to read Messages, when it is taken back', () => {
  // The system itself refuses the reading: on Windows by an entry in the file's list of rights, elsewhere by its mode.
  const icacls = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
  const everyone = '*S-1-1-0';
  const refuse = (file: string): void => void (process.platform === 'win32' ? execFileSync(icacls, [file, '/deny', `${everyone}:(R)`], { stdio: 'ignore' }) : chmodSync(file, 0o000));
  const allow = (file: string): void => void (process.platform === 'win32' ? execFileSync(icacls, [file, '/remove:d', everyone], { stdio: 'ignore' }) : chmodSync(file, 0o600));

  it.skipIf(process.platform !== 'win32' && process.getuid?.() === 0)('is told at the next look, also when no message was written since the last one', async () => {
    const m = await mac('right-taken-back');
    const file = path.join(root, 'right-taken-back', 'Library', 'Messages', 'chat.db');
    const made = m.db.message({ text: 'read while it was allowed', from: m.maya, chat: m.chat, at: T(1) });
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 1, problems: [], toDo: [] });
    expect(m.h.state.get('access')).toBe('yes');
    // Nothing new is written, so a look has nothing to read.
    m.h.clock += HOUR;
    m.h.calls.length = 0;
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 0, problems: [] });

    const told = 'This Mac hasn\'t allowed the helper to read Messages yet. Open Archive Suite Helper and follow the step "Full Disk Access".';
    refuse(file);
    try {
      m.h.clock += HOUR;
      const st = (await run(m.h))!;
      expect(st.problems).toEqual([told]);
      expect(st.toDo).toEqual([told]);
      expect(m.h.notices).toEqual([told]);
      expect(m.h.state.get('access')).toBe('no');
      expect((await a.view(m.id)).report!.problems).toEqual([told]);
    } finally {
      allow(file);
    }
    m.h.clock += HOUR;
    expect(await run(m.h)).toMatchObject({ ended: 'done', stored: 0, problems: [], toDo: [] });
    expect(m.h.state.get('access')).toBe('yes');
    expect(a.versions(made.guid)).toHaveLength(1);
  });
});

describe('a text that is longer than a notice of the system', () => {
  it('ends after a whole sentence', () => {
    expect(whole('A short one.')).toBe('A short one.');
    const name = 'x'.repeat(200);
    expect(whole(`The backup of "${name}" is old. Is it plugged in? ${'Do this. '.repeat(20)}`, 260)).toMatch(/Do this\.$/);
    expect(whole(`The backup of "${name}" is old. Is it plugged in? Then do ${'this and '.repeat(20)}that.`, 260)).toBe(`The backup of "${name}" is old. Is it plugged in?`);
    expect(whole('y'.repeat(400))).toHaveLength(300);
    // A sentence that ends exactly where the room does is kept.
    expect(whole(`${'z'.repeat(298)}. More.`)).toBe(`${'z'.repeat(298)}.`);
    expect(whole(`${'z'.repeat(299)}. More.`)).toHaveLength(300);
  });

  it('is still whole in the notice and in the report when an iPhone has a long name', async () => {
    const folder = path.join(root, 'Backup-long-name');
    mkdirSync(folder, { recursive: true });
    const h = tryHelper({ platform: 'win32', data: path.join(root, 'long-name-notes') });
    h.state.set('folders', [folder]);
    open.push(h);
    const computer = await a.addComputer('Computer long-name');
    await connect(h, computer.line);
    const file = path.join(root, 'long-name.db');
    new MadeUpMessages(file).close();
    const name = 'The iPhone of the whole family, for the lake, the mountains and the long way home in between, bought in the spring of last year';
    makeBackup({ root: folder, udid: '00008110-000A1B2C3D4E5F6C', name, messages: file, date: new Date(h.clock - 5 * DAY) });
    await run(h);
    expect(h.notices).toHaveLength(1);
    for (const text of [...h.notices, ...(await a.view(computer.id)).report!.problems]) {
      expect(text).toContain(name);
      expect(text).toMatch(/[.?]$/);
      expect(text.length).toBeLessThanOrEqual(300);
    }
  });
});
