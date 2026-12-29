/**
 * The Mac way from end to end: a made-up Messages database, open and written to as Messages does, read by the helper
 * and sent to the repository's real local mode over HTTP. Nothing of the archive is made up here.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Archive } from '../src/archive.js';
import { readLine, type Connection } from '../src/line.js';
import { fileLog } from '../src/log.js';
import { Messages } from '../src/messages.js';
import { macSource } from '../src/sources.js';
import { State } from '../src/state.js';
import { pass, SourceProblem, type PassOptions, type PassResult } from '../src/sync.js';
import { MadeUpMessages } from './make-db.js';
import { DOCTOR, MAYA, NOAH, OWN, story, type Story } from './story.js';
import { breathe, tryArchive, type TryArchive } from './try-archive.js';

const sha = (d: Uint8Array) => createHash('sha256').update(d).digest('hex');
const root = mkdtempSync(path.join(tmpdir(), 'archive-helper-mac-'));
const home = path.join(root, 'home');
const folder = path.join(home, 'Library', 'Messages');
const database = path.join(folder, 'chat.db');
const data = path.join(root, 'data');
const work = path.join(data, 'work');
const log = fileLog(path.join(data, 'helper.log'));

let a: TryArchive;
let computer: { line: string; id: string; connection: string };
let c: Connection;
let s: Story;
let state: State;
let rows = 0;
/** What Apple calls the eleventh to fifteenth message: the third lot of five. */
let third: string[] = [];

interface Call {
  readonly what: string;
  readonly ids: string[];
}
const calls: Call[] = [];
/** What the network does with a request: let it through, fail before it leaves, or lose the answer on the way back. */
let net: (call: Call, nth: number) => 'ok' | 'fail' | 'lose-answer' = () => 'ok';
const through: typeof fetch = async (input, init) => {
  await breathe();
  const p = new URL(String(input)).pathname;
  const call: Call = { what: `${init?.method ?? 'GET'} ${p}`, ids: p.endsWith('/items') ? (JSON.parse(String(init?.body)) as { items: Array<{ id: string }> }).items.map((i) => i.id) : [] };
  calls.push(call);
  const how = net(call, calls.filter((x) => x.what === call.what).length);
  if (how === 'fail') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const r = await fetch(input, init);
  if (how === 'lose-answer') {
    await r.arrayBuffer();
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  }
  return r;
};
const sentItems = () => calls.filter((x) => x.what === 'POST /device/v1/items');
const go = (o: Partial<PassOptions> = {}): Promise<PassResult> => pass({ state, archive: new Archive(c, { fetch: through }), sources: [macSource(database, home, { work })], log, ...o });
const messages = () => a.kept().filter((i) => i.kind !== 'file');
/** The folder of Messages as it is: every file with its size, and for the database and its "-wal" what they hold. */
const snapshot = () =>
  readdirSync(folder)
    .filter((n) => n.startsWith('chat.db'))
    .map((n) => `${n}|${statSync(path.join(folder, n)).size}|${n.endsWith('-shm') ? '' : sha(readFileSync(path.join(folder, n)))}`)
    .sort();

beforeAll(async () => {
  a = await tryArchive();
  computer = await a.addComputer('The Mac in the study');
  c = readLine(computer.line);
  mkdirSync(folder, { recursive: true });
  s = story(database, { where: 'mac', wal: true });
  // Messages keeps its database open, with the newest changes not yet in the main file.
  s.db.db.exec('PRAGMA wal_autocheckpoint = 0');
  for (const f of s.files) {
    mkdirSync(path.dirname(path.join(home, f.path)), { recursive: true });
    writeFileSync(path.join(home, f.path), f.data);
  }
  rows = new Messages(s.db.db).count();
  state = new State(path.join(data, 'notes.db'));
  expect((await a.owner('PUT', `/api/devices/${computer.id}/left-out`, { number: '(202) 555-0133', out: true })).status).toBe(200);
});
afterAll(async () => {
  state.close();
  s.db.close();
  await a.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('a Mac: the first time', () => {
  it('starts with the oldest messages, and loses nothing when the connection breaks in the middle', async () => {
    expect(statSync(`${database}-wal`).size).toBeGreaterThan(0);
    const before = snapshot();
    // The third lot of five messages reaches the archive, but its answer gets lost.
    third = (s.db.db.prepare('SELECT guid FROM message ORDER BY ROWID LIMIT 5 OFFSET 10').all() as Array<{ guid: string }>).map((m) => m.guid);
    net = (call) => (call.what === 'POST /device/v1/items' && call.ids.some((id) => third.includes(id)) ? 'lose-answer' : 'ok');
    const r = await go({ batch: 5 });
    expect(r).toMatchObject({ ended: 'offline', stored: 10, known: 0, waiting: rows - 10 });
    // The helper tried that list once more at once, in case only an idle connection had been closed.
    const lost = sentItems().filter((x) => x.ids.some((id) => third.includes(id)));
    expect(lost.map((x) => x.ids)).toEqual([third, third]);
    expect(sentItems().at(-1)).toBe(lost[1]);
    expect(sentItems()[0].ids[0]).toBe(s.ids.oldText.guid);
    expect(messages()).toHaveLength(15);
    // Nothing in the folder of Messages was changed or added.
    expect(snapshot()).toEqual(before);
  });

  it('goes on where it stopped after a restart, and the archive takes nothing twice', async () => {
    net = () => 'ok';
    state.close();
    state = new State(path.join(data, 'notes.db'));
    const r = await go({ batch: 5 });
    expect(r).toMatchObject({ ended: 'done', known: 5, leftOut: 2, refused: 0, waiting: 0, withoutFile: 1, lastItemAt: '2026-02-11T16:00:00.000Z' });
    expect(r.stored).toBe(rows - 10 - 5 - 2);

    // Every message went out in the order of the database. Only these went more than once: the five whose answer was
    // lost; the one with a large file, because the archive is asked first and names the file it wants; and the edited
    // one, whose three states go one after the other.
    const all = (s.db.db.prepare('SELECT ROWID AS id, guid FROM message ORDER BY ROWID').all() as Array<{ id: number; guid: string }>).filter((m) => ![s.ids.doctorIn.guid, s.ids.doctorOut.guid].includes(m.guid));
    const inOrder = [...new Set(sentItems().flatMap((x) => x.ids))];
    expect(inOrder).toEqual(all.map((m) => m.guid));
    const times = (guid: string) => sentItems().filter((x) => x.ids.includes(guid)).length;
    const again = all.filter((m) => times(m.guid) > 1).map((m) => m.guid);
    expect(again).toEqual([s.ids.video.guid, ...third, s.ids.edited.guid]);
    expect(again.map(times)).toEqual([2, 3, 3, 3, 3, 3, 3]);

    // One item for each message, and one more for each of the two earlier states of the edited one.
    expect(messages()).toHaveLength(rows - 2 + 2);
    expect(new Set(messages().map((i) => i.sourceId)).size).toBe(rows - 2);
    expect(messages().every((i) => i.connector === 'iphone-messages' && i.way === 'computer' && !i.byHand)).toBe(true);
  });

  it('keeps each message as it was: people, time, words, conversation', () => {
    const [old] = a.versions(s.ids.oldText.guid);
    expect(old).toMatchObject({ kind: 'message', account: OWN, sender: { address: MAYA }, recipients: [{ address: OWN }], direction: 'in', sentAt: '2021-03-06T15:04:05.000Z', sentAtKnown: true, text: 'Are we still on for Saturday?', conversation: { id: `SMS;-;${MAYA}` }, extra: { service: 'SMS' } });
    expect(a.versions(s.ids.sent.guid)[0]).toMatchObject({ sender: { address: OWN }, recipients: [{ address: MAYA }], direction: 'out', text: 'Will do. See you at ten.' });
    expect(a.versions(s.ids.long.guid)[0].text).toContain('Größe und Gewicht stimmen 🎒');
    expect(a.versions(s.ids.groupIn.guid)[0]).toMatchObject({ sender: { address: NOAH }, recipients: [{ address: OWN }, { address: MAYA }], conversation: { name: 'Hiking club' }, extra: { group: true } });
    expect(a.versions(s.ids.reply.guid)[0].extra).toMatchObject({ replyTo: s.ids.groupIn.guid });
    expect(a.versions(s.ids.renamed.guid)[0]).toMatchObject({ title: 'The conversation was named "Hiking club".', extra: { event: 'renamed' } });
    expect(a.versions(s.ids.loved.guid)[0].extra).toMatchObject({ reaction: 'loved', reactionTo: s.ids.sent.guid });
    expect(a.versions(s.ids.unliked.guid)[0].extra).toMatchObject({ reaction: 'liked', reactionRemoved: true });
    expect(a.versions(s.ids.emoji.guid)[0].extra).toMatchObject({ reaction: '🎉' });
    expect(a.versions(s.ids.rcs.guid)[0].extra).toMatchObject({ service: 'RCS' });
    expect(a.versions(s.ids.mms.guid)[0]).toMatchObject({ title: 'Parking', extra: { service: 'MMS' } });
    // The whole row of Apple's database lies beside each item as its original record.
    const record = old.files.find((f) => f.role === 'original')!;
    expect(record.type).toBe('application/json');
  });

  it('keeps the earlier words of an edited message, a message taken back and a deleted one', () => {
    const edited = a.versions(s.ids.edited.guid);
    expect(edited.map((i) => i.text)).toEqual(['Meet at nine.', 'Meet at ten.', 'Meet at ten, at the trailhead.']);
    expect(edited.map((i) => i.versionNumber)).toEqual([1, 2, 3]);
    expect(edited.map((i) => i.kind)).toEqual(['message', 'edit', 'edit']);
    expect(edited[2].extra).toMatchObject({ editedAt: '2026-02-08T07:02:00.000Z' });
    expect(a.versions(s.ids.unsent.guid)).toMatchObject([{ kind: 'deletion', sentAt: '2026-02-08T13:01:00.000Z', title: 'This message was taken back by its sender.', extra: { firstSentAt: '2026-02-08T13:00:00.000Z' } }]);
    expect(a.versions(s.ids.deleted.guid)).toMatchObject([{ kind: 'deletion', text: 'The code for the gate is 4412.', extra: { deletedAt: '2026-02-10T09:00:00.000Z' } }]);
  });

  it('keeps pictures and files byte for byte, the small ones and the large one', () => {
    for (const [name, file] of [['photo', 'IMG_0001.jpg'], ['video', 'summit.mov'], ['mms', 'map.png'], ['voice', 'Audio Message.caf']] as const) {
      const item = a.versions(s.ids[name].guid)[0];
      const made = s.files.find((f) => f.path.endsWith(`/${file}`))!;
      expect(item.files.filter((f) => f.role === 'attachment')).toMatchObject([{ name: file, size: made.data.length, sha256: sha(made.data) }]);
      expect(a.fileOf(item, file).equals(made.data)).toBe(true);
    }
    // The large one went to an address of its own, not inside the list of messages.
    expect(calls.filter((x) => x.what === 'POST /device/v1/files').length).toBeGreaterThan(0);
    expect(a.versions(s.ids.video.guid)[0].text).toBe('The view from the top');
    // The picture that hasn't arrived is said to be missing; the message itself is kept.
    expect(a.versions(s.ids.late.guid)).toMatchObject([{ text: 'Here is the group photo', extra: { filesNotThere: 1 } }]);
    expect(a.versions(s.ids.late.guid)[0].files.filter((f) => f.role === 'attachment')).toEqual([]);
  });

  it('never sends the messages with a number that is left out', () => {
    expect(a.versions(s.ids.doctorIn.guid)).toEqual([]);
    expect(a.versions(s.ids.doctorOut.guid)).toEqual([]);
    expect(state.count('mac', 'left')).toBe(2);
    expect(sentItems().some((x) => x.ids.includes(s.ids.doctorIn.guid))).toBe(false);
  });
});

describe('a Mac: afterwards', () => {
  it('sends nothing when nothing is new', async () => {
    calls.length = 0;
    const r = await go();
    expect(r).toMatchObject({ ended: 'done', stored: 0, known: 0, waiting: 0 });
    expect(calls.map((x) => x.what)).toEqual(['GET /device/v1/settings']);
    expect(r.problems).toEqual(['1 message was kept without a picture or file that is not on this computer yet. The helper looks for it again.']);
    expect(r.toDo).toEqual([]);
  });

  it('waits while there is no connection, and sends what came meanwhile when it is back', async () => {
    net = () => 'fail';
    const added = s.db.message({ body: 'Did you get home all right?', from: 1, chat: 1, at: new Date('2026-02-13T20:00:00Z') });
    const marks = state.count('mac', 'ok');
    const r = await go();
    expect(r).toMatchObject({ ended: 'offline', stored: 0 });
    expect(state.count('mac', 'ok')).toBe(marks);
    expect(a.versions(added.guid)).toEqual([]);

    // The connection breaks after the archive was reached, while the messages are on their way.
    net = (call) => (call.what === 'POST /device/v1/items' ? 'fail' : 'ok');
    expect(await go()).toMatchObject({ ended: 'offline', stored: 0, waiting: 1 });
    expect(state.count('mac', 'ok')).toBe(marks);

    net = () => 'ok';
    calls.length = 0;
    expect(await go()).toMatchObject({ ended: 'done', stored: 1, waiting: 0, lastItemAt: '2026-02-13T20:00:00.000Z' });
    expect(sentItems().map((x) => x.ids)).toEqual([[added.guid]]);
    expect(a.versions(added.guid)).toMatchObject([{ text: 'Did you get home all right?' }]);
  });

  it('sends an edit, a message taken back, a deletion and a picture that arrived late as new states of the same messages', async () => {
    const count = messages().length;
    s.db.edit(s.ids.sent.rowid, [{ text: 'Will do. See you at ten.', at: new Date('2026-02-02T09:01:30Z') }, { text: 'Will do. See you at ten sharp.', at: new Date('2026-02-14T08:00:00Z') }]);
    s.db.takeBack(s.ids.rcs.rowid, new Date('2026-02-14T08:01:00Z'));
    s.db.delete(s.ids.email.rowid, new Date('2026-02-14T08:02:00Z'));
    mkdirSync(path.dirname(path.join(home, s.late.path)), { recursive: true });
    writeFileSync(path.join(home, s.late.path), s.late.data);
    s.db.arrived(s.late.attachment, `~/${s.late.path}`);

    calls.length = 0;
    const r = await go();
    expect(r).toMatchObject({ ended: 'done', stored: 4, known: 0, withoutFile: 0, waiting: 0 });
    expect(r.problems).toEqual([]);
    expect(new Set(sentItems().flatMap((x) => x.ids))).toEqual(new Set([s.ids.sent.guid, s.ids.rcs.guid, s.ids.email.guid, s.ids.late.guid]));
    expect(messages()).toHaveLength(count + 4);

    expect(a.versions(s.ids.sent.guid).map((i) => [i.kind, i.text])).toEqual([['message', 'Will do. See you at ten.'], ['edit', 'Will do. See you at ten sharp.']]);
    expect(a.versions(s.ids.rcs.guid).map((i) => [i.kind, i.text])).toEqual([['message', 'Running five minutes late.'], ['deletion', undefined]]);
    expect(a.versions(s.ids.email.guid).map((i) => [i.kind, i.text])).toEqual([['message', 'The invoice is attached to my e-mail.'], ['deletion', 'The invoice is attached to my e-mail.']]);
    const late = a.versions(s.ids.late.guid);
    expect(late).toHaveLength(2);
    expect(late[1].files.filter((f) => f.role === 'attachment')).toMatchObject([{ name: 'group-photo.heic', sha256: sha(s.late.data) }]);
    expect(a.fileOf(late[1], 'group-photo.heic').equals(s.late.data)).toBe(true);
    expect(state.count('mac', 'wait')).toBe(0);
  });

  it('looks again for a picture that isn\'t there, an hour later and not at every run', async () => {
    const m = s.db.message({ body: '\uFFFCThe receipt', from: 1, chat: 1, at: new Date('2026-02-14T09:00:00Z') });
    const place = 'Library/Messages/Attachments/f6/06/AT-0006/receipt.pdf';
    s.db.attachment(m.rowid, { path: `~/${place}`, name: 'receipt.pdf', type: 'application/pdf', bytes: 5000 });
    let now = Date.now();
    expect(await go({ now: () => now })).toMatchObject({ stored: 1, withoutFile: 1 });
    expect(state.rowOf('mac', m.rowid)).toMatchObject({ flag: 'wait' });
    calls.length = 0;
    now += 10 * 60_000;
    await go({ now: () => now });
    expect(sentItems()).toEqual([]);

    // The file comes without any change in the database, as after a download in the background.
    const bytes = Buffer.from('%PDF-1.4 a made-up receipt');
    mkdirSync(path.dirname(path.join(home, place)), { recursive: true });
    writeFileSync(path.join(home, place), bytes);
    now += 55 * 60_000;
    expect(await go({ now: () => now })).toMatchObject({ stored: 1, withoutFile: 0 });
    expect(a.versions(m.guid).map((i) => i.files.filter((f) => f.role === 'attachment').length)).toEqual([0, 1]);
    expect(a.fileOf(a.versions(m.guid)[1], 'receipt.pdf').equals(bytes)).toBe(true);
    expect(state.rowOf('mac', m.rowid)).toMatchObject({ flag: 'ok' });

    // A picture that never comes is given up after two weeks; its message stays kept without it.
    const never = s.db.message({ body: '\uFFFCLost in the cloud', from: 1, chat: 1, at: new Date('2026-02-14T09:30:00Z') });
    s.db.attachment(never.rowid, { path: null, name: 'lost.jpg', type: 'image/jpeg', bytes: 100, state: 0 });
    await go({ now: () => now });
    expect(state.rowOf('mac', never.rowid)).toMatchObject({ flag: 'wait' });
    now += 15 * 86_400_000;
    const last = await go({ now: () => now });
    expect(state.rowOf('mac', never.rowid)).toMatchObject({ flag: 'ok' });
    expect(last.problems).toEqual([]);
  });

  it('takes up a number again from the moment on when the owner no longer leaves it out, and the older messages only if they want them', async () => {
    const say = async (number: string, out: boolean, more: object = {}) => expect((await a.owner('PUT', `/api/devices/${computer.id}/left-out`, { number, out, ...more })).status).toBe(200);
    await say('(202) 555-0133', false);
    expect(await go()).toMatchObject({ ended: 'done', stored: 0, leftOut: 2 });
    expect(a.versions(s.ids.doctorIn.guid)).toEqual([]);
    const doctor = s.db.handle(DOCTOR, 'RCS');
    const later = s.db.message({ body: 'The results are here.', from: doctor, chat: s.db.chat({ members: [doctor], identifier: DOCTOR }), at: new Date(Date.now() + 1000) });
    expect(await go()).toMatchObject({ stored: 1, leftOut: 0 });
    expect(a.versions(later.guid)).toHaveLength(1);

    await say('(202) 555-0133', true);
    await go();
    await say('(202) 555-0133', false, { older: true });
    const r = await go();
    expect(r).toMatchObject({ ended: 'done', stored: 2, leftOut: 0 });
    expect(a.versions(s.ids.doctorIn.guid)).toMatchObject([{ text: 'Your appointment is on Monday at 8.', sender: { address: DOCTOR } }]);
    expect(state.count('mac', 'left')).toBe(0);

    await say(NOAH, true);
    const alone = s.db.message({ body: 'Only for you.', from: 4, chat: 3, at: new Date('2026-02-15T10:00:00Z'), service: 'RCS' });
    const inGroup = s.db.message({ body: 'For everybody.', from: 3, chat: 5, at: new Date('2026-02-15T10:01:00Z') });
    expect(await go()).toMatchObject({ stored: 1, leftOut: 1 });
    expect(a.versions(alone.guid)).toEqual([]);
    expect(a.versions(inGroup.guid)).toHaveLength(1);
    await say(NOAH, false, { older: true });
    expect(await go()).toMatchObject({ stored: 1, leftOut: 0 });
  });

  it('sends nothing while the owner has paused the connection, and everything when it is on again', async () => {
    expect((await a.owner('POST', `/api/connections/${computer.connection}/pause`)).status).toBeLessThan(300);
    const m = s.db.message({ body: 'Sent during the pause.', mine: true, from: 1, chat: 1, at: new Date('2026-02-16T10:00:00Z') });
    calls.length = 0;
    expect(await go()).toMatchObject({ ended: 'paused', stored: 0 });
    expect(sentItems()).toEqual([]);
    expect((await a.owner('POST', `/api/connections/${computer.connection}/resume`)).status).toBeLessThan(300);
    expect(await go()).toMatchObject({ ended: 'done', stored: 1 });
    expect(a.versions(m.guid)).toHaveLength(1);
  });

  it('gets along with a clock that is wrong, and says so', async () => {
    const m = s.db.message({ body: 'What time is it?', from: 1, chat: 1, at: new Date('2026-02-16T11:00:00Z') });
    const wrong = () => Date.now() + 25 * 60_000;
    const r = await pass({ state, archive: new Archive(c, { fetch: through, now: wrong }), sources: [macSource(database, home, { work })], log });
    expect(r).toMatchObject({ ended: 'done', stored: 1 });
    expect(r.toDo).toEqual(['The clock of this computer is wrong by more than five minutes. Set it right.']);
    expect(a.versions(m.guid)).toHaveLength(1);
  });

  it('holds the same messages back when its notes are lost: the archive knows them all', async () => {
    const before = messages().length;
    const fresh = new State(path.join(data, 'other-notes.db'));
    calls.length = 0;
    const r = await pass({ state: fresh, archive: new Archive(c, { fetch: through }), sources: [macSource(database, home, { work })], log });
    fresh.close();
    expect(r).toMatchObject({ ended: 'done', stored: 0, refused: 0 });
    expect(r.known).toBe(new Messages(s.db.db).count());
    expect(messages()).toHaveLength(before);
  });

  it('stops for good when the archive no longer knows its key', async () => {
    const next = await a.owner<{ line: string }>('POST', `/api/devices/${computer.id}/new-key`);
    s.db.message({ body: 'After the key was changed.', from: 1, chat: 1, at: new Date('2026-02-17T10:00:00Z') });
    expect(await go()).toMatchObject({ ended: 'not-connected', stored: 0 });
    c = readLine(next.body.line);
    expect(await go()).toMatchObject({ ended: 'done', stored: 1 });
  });

  it('stops when its time is up and goes on at the next run', async () => {
    for (let i = 0; i < 12; i++) s.db.message({ body: `Number ${i} of many.`, from: 1, chat: 1, at: new Date(Date.UTC(2026, 1, 18, 10, i)) });
    let now = Date.now();
    // Each look at the clock is a minute later: time is up after the first lists.
    const r = await go({ batch: 3, budget: 5 * 60_000, now: () => (now += 60_000) });
    expect(r.ended).toBe('budget');
    expect(r.stored).toBeGreaterThan(0);
    expect(r.stored).toBeLessThan(12);
    expect(r.waiting).toBe(12 - r.stored);
    const rest = await go();
    expect(rest).toMatchObject({ ended: 'done', stored: 12 - r.stored, waiting: 0 });
  });
});

describe('a Mac: what the helper leaves behind', () => {
  it('reads pictures only from the folder of Messages', async () => {
    writeFileSync(path.join(home, 'private.txt'), 'not a picture of a message');
    mkdirSync(path.join(home, 'Library', 'Messages', 'Attachments', 'zz'), { recursive: true });
    writeFileSync(path.join(home, 'Library', 'Messages', 'Attachments', 'zz', 'ok.txt'), 'a file of a message');
    const open = await macSource(database, home, { work }).open();
    try {
      expect(open.file({ name: 'x', path: '~/Library/Messages/Attachments/zz/ok.txt' })?.size).toBe(19);
      expect(open.file({ name: 'x', path: path.join(home, 'Library', 'Messages', 'Attachments', 'zz', 'ok.txt') })?.size).toBe(19);
      expect(open.file({ name: 'x', path: '~/private.txt' })).toBeUndefined();
      expect(open.file({ name: 'x', path: '~/Library/Messages/Attachments/../../../private.txt' })).toBeUndefined();
      expect(open.file({ name: 'x', path: path.join(home, 'private.txt') })).toBeUndefined();
      expect(open.file({ name: 'x', path: '~/Library/Messages/Attachments/zz' })).toBeUndefined();
      expect(open.file({ name: 'x' })).toBeUndefined();
    } finally {
      open.close();
    }
  });

  it('keeps no word of a message and no number in its notes or its log', () => {
    state.close();
    const texts = (s.db.db.prepare('SELECT text FROM message WHERE text IS NOT NULL').all() as Array<{ text: string }>).map((r) => r.text);
    const secret = [...texts, 'thermos', 'trailhead', 'Saturday', '2025550', '5550111', 'example.com', 'Hiking', 'IMG_0001', 'summit', c.key, s.ids.bodyOnly.guid];
    const kept = readdirSync(data, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
    expect(kept.map((e) => e.name).filter((n) => n.startsWith('notes.db') || n === 'helper.log').length).toBeGreaterThanOrEqual(2);
    for (const e of kept) {
      const bytes = readFileSync(path.join(e.parentPath, e.name));
      for (const word of secret) {
        expect(bytes.includes(Buffer.from(word, 'utf8')), `"${word}" in ${e.name}`).toBe(false);
        expect(bytes.includes(Buffer.from(word, 'utf16le')), `"${word}" in ${e.name}`).toBe(false);
      }
    }
    // Between two runs there is no copy of anything: only the notes and the log.
    expect(existsSync(work) ? readdirSync(work) : []).toEqual([]);
    const lines = readFileSync(path.join(data, 'helper.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.some((l) => l.event === 'run-ended' && l.ended === 'done')).toBe(true);
    expect(lines.some((l) => l.event === 'not-sent' && l.why === 'ECONNRESET')).toBe(true);
    for (const l of lines) for (const v of Object.values(l)) expect(typeof v === 'number' || typeof v === 'boolean' || /^[A-Za-z0-9_.:-]{1,40}$/.test(String(v))).toBe(true);
    state = new State(path.join(data, 'notes.db'));
  });
});

describe('a Mac: the database in every state', () => {
  const other = path.join(root, 'second-home');
  const dir = path.join(other, 'Library', 'Messages');
  const file = path.join(dir, 'chat.db');
  const notes = () => new State(':memory:');
  const run = async (st: State) => pass({ state: st, archive: new Archive(c, { fetch: through }), sources: [macSource(file, other, { work })], log });
  const fill = (o: { wal?: boolean }) => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const db = new MadeUpMessages(file, o);
    const h = db.handle(MAYA);
    const chat = db.chat({ members: [h], identifier: MAYA, own: OWN });
    return { db, h, chat };
  };

  it('reads a database that was closed in "-wal" mode without making any file beside it', async () => {
    const { db, h, chat } = fill({ wal: true });
    const m = db.message({ body: 'Closed and at rest.', from: h, chat, at: new Date('2026-03-01T10:00:00Z') });
    db.close();
    expect(readdirSync(dir)).toEqual(['chat.db']);
    expect(readFileSync(file)[18]).toBe(2);
    const before = sha(readFileSync(file));
    const st = notes();
    expect(await run(st)).toMatchObject({ ended: 'done', stored: 1 });
    expect(a.versions(m.guid)).toHaveLength(1);
    expect(readdirSync(dir)).toEqual(['chat.db']);
    expect(sha(readFileSync(file))).toBe(before);
    expect(existsSync(work) ? readdirSync(work) : []).toEqual([]);
    st.close();
  });

  it('reads what is committed while Messages is in the middle of writing, and the rest at the next run', async () => {
    const { db, h, chat } = fill({ wal: true });
    const st = notes();
    try {
      const first = db.message({ body: 'Written before.', from: h, chat, at: new Date('2026-03-02T10:00:00Z') });
      db.db.exec('BEGIN IMMEDIATE');
      const second = db.message({ body: 'Being written right now.', from: h, chat, at: new Date('2026-03-02T10:01:00Z') });
      expect(await run(st)).toMatchObject({ ended: 'done', stored: 1 });
      expect(a.versions(first.guid)).toHaveLength(1);
      expect(a.versions(second.guid)).toEqual([]);
      db.db.exec('COMMIT');
      expect(await run(st)).toMatchObject({ ended: 'done', stored: 1 });
      expect(a.versions(second.guid)).toHaveLength(1);
    } finally {
      db.close();
      st.close();
    }
  });

  it('waits when the database is locked, without a word to the person, and reads it when it is free', async () => {
    const { db, h, chat } = fill({});
    const st = notes();
    try {
      const m = db.message({ body: 'Behind a lock.', from: h, chat, at: new Date('2026-03-03T10:00:00Z') });
      db.db.exec('BEGIN EXCLUSIVE');
      const started = Date.now();
      const r = await run(st);
      expect(r).toMatchObject({ ended: 'done', stored: 0, codes: ['busy'], problems: [], toDo: [] });
      expect(Date.now() - started).toBeGreaterThan(3000);
      expect(a.versions(m.guid)).toEqual([]);
      db.db.exec('COMMIT');
      expect(await run(st)).toMatchObject({ ended: 'done', stored: 1, codes: [] });
    } finally {
      db.close();
      st.close();
    }
  }, 30_000);

  it('says in plain words when there are no messages, no permission, or another kind of file', async () => {
    rmSync(dir, { recursive: true, force: true });
    const st = notes();
    const none = await run(st);
    expect(none).toMatchObject({ ended: 'done', codes: ['no-messages'] });
    expect(none.toDo[0]).toMatch(/Open the Messages app and sign in/);

    mkdirSync(dir, { recursive: true });
    const wrong = new DatabaseSync(file);
    wrong.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
    wrong.close();
    expect(await run(st)).toMatchObject({ codes: ['not-messages'] });
    writeFileSync(file, 'this is no database at all, only some words that are long enough to fill the first hundred bytes of the file.');
    expect((await run(st)).codes).toEqual(['not-messages']);

    // A file the system doesn't let the helper open, as before Full Disk Access is given.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const { db } = fill({ wal: true });
      db.close();
      chmodSync(file, 0o000);
      const closed = await run(st);
      chmodSync(file, 0o600);
      expect(closed.codes).toEqual(['no-access']);
      expect(closed.toDo[0]).toMatch(/Full Disk Access/);
      await expect(macSource(file, other, { work }).open().then((o) => o.close())).resolves.toBeUndefined();
    }
    const problem = await macSource(path.join(dir, 'nothing.db'), other, { work }).open().catch((err: unknown) => err);
    expect(problem).toBeInstanceOf(SourceProblem);
    st.close();
  });
});
