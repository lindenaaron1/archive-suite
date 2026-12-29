/**
 * What goes wrong around one message, and what must not follow from it: a database that is busy for a moment, an
 * archive that can't take one message, a picture that never comes, a conversation that is written late. Each made-up
 * Messages database is read by the helper and sent to the repository's real local mode over HTTP.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Archive } from '../src/archive.js';
import { readLine, type Connection } from '../src/line.js';
import { macSource } from '../src/sources.js';
import { State } from '../src/state.js';
import { pass, SourceProblem, type PassOptions, type PassResult, type Source } from '../src/sync.js';
import { MadeUpMessages } from './make-db.js';
import { writePlist } from './make-plist.js';
import { breathe, tryArchive, type TryArchive } from './try-archive.js';

const root = mkdtempSync(path.join(tmpdir(), 'archive-helper-faults-'));
const MAYA = '+12025550111';
const NOAH = '+12025550144';
const T = (minutes: number) => new Date(Date.UTC(2026, 10, 1, 12, minutes));
const MINUTE = 60_000;
const DAY = 86_400_000;

let a: TryArchive;

interface Sent {
  readonly what: string;
  /** For a list of items: what Apple calls each message, and the body as it went out. */
  readonly ids: string[];
  readonly body: string;
}
/** One Mac of its own for each test: a home folder with a Messages database, its notes, and a line to the archive. */
interface Mac {
  readonly home: string;
  readonly db: MadeUpMessages;
  readonly state: State;
  readonly device: string;
  /** The archive and the key of this computer, as its line holds them. */
  readonly connection: Connection;
  readonly source: Source;
  /** Every request that went to the archive. */
  readonly calls: Sent[];
  /** What the archive answers in place of its own answer, for the tests that need a fault. Nothing: its own answer. */
  answer?: (call: Sent, real: () => Promise<Response>) => Promise<Response | undefined> | undefined;
  /** Milliseconds the helper waits for an answer. */
  patience?: number;
  /** The clock of this computer. */
  clock: number;
  go(o?: Partial<PassOptions>): Promise<PassResult>;
  items(): Sent[];
  flag(rowid: number): string | undefined;
  /** A picture of a message, there or only announced. */
  picture(rowid: number, name: string, data: Buffer | undefined, size?: number): number;
  close(): void;
}
const open: Mac[] = [];

async function mac(name: string): Promise<Mac> {
  const home = path.join(root, name);
  const folder = path.join(home, 'Library', 'Messages');
  mkdirSync(folder, { recursive: true });
  const db = new MadeUpMessages(path.join(folder, 'chat.db'), { wal: true });
  const computer = await a.addComputer(`Mac ${name}`);
  const c: Connection = readLine(computer.line);
  const state = new State(path.join(home, 'notes.db'));
  const calls: Sent[] = [];
  const m: Mac = {
    home,
    db,
    state,
    device: computer.id,
    connection: c,
    source: macSource(db.file, home, { work: path.join(home, 'work') }),
    calls,
    clock: Date.UTC(2026, 10, 2, 9, 0),
    go: (o = {}) => pass({ state, archive: new Archive(c, { fetch: through, patience: m.patience }), sources: [m.source], log: () => undefined, now: () => m.clock, ...o }),
    items: () => calls.filter((x) => x.what === 'POST /device/v1/items'),
    flag: (rowid) => state.rowOf('mac', rowid)?.flag,
    picture(rowid, file, data, size) {
      const rel = `Library/Messages/Attachments/${rowid}/${file}`;
      if (data) {
        mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
        writeFileSync(path.join(home, rel), data);
      }
      return db.attachment(rowid, { path: `~/${rel}`, name: file, type: 'image/jpeg', bytes: data?.length ?? size ?? 0, state: data ? 5 : 0 });
    },
    close() {
      state.close();
      db.close();
    },
  };
  const through: typeof fetch = async (input, init) => {
    await breathe();
    const p = new URL(String(input)).pathname;
    const body = typeof init?.body === 'string' ? init.body : '';
    const call: Sent = { what: `${init?.method ?? 'GET'} ${p}`, ids: p.endsWith('/items') ? (JSON.parse(body) as { items: Array<{ id: string }> }).items.map((i) => i.id) : [], body };
    calls.push(call);
    const held = m.answer?.(call, () => fetch(input, init));
    if (!held) return fetch(input, init);
    // An answer that never comes is given up when the helper's patience is over, as with a real request.
    const givenUp = new Promise<never>((_, fail) => init?.signal?.addEventListener('abort', () => fail(init.signal!.reason as Error)));
    return (await Promise.race([held, givenUp])) ?? fetch(input, init);
  };
  open.push(m);
  return m;
}
/** A conversation with one person, and messages from that person in it. */
function withMaya(m: Mac): { handle: number; chat: number } {
  const handle = m.db.handle(MAYA);
  return { handle, chat: m.db.chat({ members: [handle], identifier: MAYA }) };
}
const texts = () => a.kept().map((i) => i.text);
/** What the web page of the archive says about a message: when it was deleted, and since when it is there again. */
async function mark(guid: string): Promise<{ deleted: boolean; back: boolean }> {
  const { body } = await a.owner<{ deletedAt?: string; backAt?: string }>('GET', `/api/items/${a.versions(guid)[0].id}`);
  return { deleted: body.deletedAt !== undefined, back: body.backAt !== undefined };
}
/** A new computer starts with the numbers that are left out on the owner's other computers. Here they are taken back for this one. */
async function nobodyLeftOut(m: Mac): Promise<void> {
  for (const l of (await a.view(m.device)).leftOut) expect((await a.owner('PUT', `/api/devices/${m.device}/left-out`, { number: l.number, out: false, older: true })).status).toBe(200);
  expect((await a.view(m.device)).leftOut).toEqual([]);
}

beforeAll(async () => {
  a = await tryArchive();
});
afterAll(async () => {
  for (const m of open) m.close();
  await a.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('a fault while one message is read', () => {
  it('loses no message when the database is locked for a moment in the middle', async () => {
    const m = await mac('locked');
    const { handle, chat } = withMaya(m);
    const rows = Array.from({ length: 6 }, (_, i) => m.db.message({ text: `locked ${i}`, from: handle, chat, at: T(i) }));
    let locked = true;
    const flaky: Source = {
      id: m.source.id,
      signature: m.source.signature,
      async open() {
        const o = await m.source.open();
        const read = o.messages.read.bind(o.messages);
        o.messages.read = (rowid, more) => {
          if (locked && rowid === rows[2].rowid) throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
          return read(rowid, more);
        };
        return o;
      },
    };
    const first = await m.go({ sources: [flaky] });
    // Nothing is said about the message itself: the helper only stops reading for this time.
    expect(first).toMatchObject({ ended: 'done', stored: 2, refused: 0, unread: 0, waiting: 4 });
    expect(first.problems).toEqual(['Apple\'s messages could not be read to the end this time. The helper tries again by itself.']);
    expect(first.toDo).toEqual([]);
    expect(m.flag(rows[2].rowid)).toBeUndefined();

    locked = false;
    const second = await m.go({ sources: [flaky] });
    expect(second).toMatchObject({ ended: 'done', stored: 4, refused: 0, unread: 0, waiting: 0, problems: [] });
    expect(a.versions(rows[2].guid).map((i) => i.text)).toEqual(['locked 2']);
    expect(rows.every((r) => a.versions(r.guid).length === 1)).toBe(true);
    expect(await m.go({ sources: [flaky] })).toMatchObject({ stored: 0, known: 0, waiting: 0 });
  });

  it('sets a message aside that stops the reading run after run, sends the ones after it, and tries it again a day later', async () => {
    const m = await mac('damaged');
    const { handle, chat } = withMaya(m);
    const rows = Array.from({ length: 4 }, (_, i) => m.db.message({ text: `damaged ${i}`, from: handle, chat, at: T(i) }));
    let damaged = true;
    const bad: Source = {
      id: m.source.id,
      signature: m.source.signature,
      async open() {
        const o = await m.source.open();
        const read = o.messages.read.bind(o.messages);
        o.messages.read = (rowid, more) => {
          if (damaged && rowid === rows[1].rowid) throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
          return read(rowid, more);
        };
        return o;
      },
    };
    for (let run = 1; run <= 4; run++) {
      const r = await m.go({ sources: [bad] });
      expect(r, `run ${run}`).toMatchObject({ unread: 0, waiting: 3 });
      expect(m.flag(rows[1].rowid)).toBeUndefined();
      m.clock += 5 * MINUTE;
    }
    const fifth = await m.go({ sources: [bad] });
    expect(fifth).toMatchObject({ ended: 'done', stored: 2, unread: 1, refused: 0, waiting: 0 });
    expect(fifth.problems).toEqual(['1 message was in a state the helper could not read. It tries again once a day, and after each update of the helper.']);
    expect(m.flag(rows[1].rowid)).toBe('unread');
    expect(texts()).toEqual(expect.arrayContaining(['damaged 0', 'damaged 2', 'damaged 3']));

    // The same day nothing is read again; a day later it is, and this time the database gives the message.
    damaged = false;
    m.clock += 2 * 3_600_000;
    expect(await m.go({ sources: [bad] })).toMatchObject({ stored: 0, unread: 0 });
    expect(m.flag(rows[1].rowid)).toBe('unread');
    m.clock += DAY;
    expect(await m.go({ sources: [bad] })).toMatchObject({ stored: 1, unread: 0, problems: [] });
    expect(a.versions(rows[1].guid).map((i) => i.text)).toEqual(['damaged 1']);
  });

  it('calls a message that it can\'t make sense of "not read", not "not taken", and reads it again with a newer helper', async () => {
    const m = await mac('odd');
    const { handle, chat } = withMaya(m);
    const rows = Array.from({ length: 3 }, (_, i) => m.db.message({ text: `odd ${i}`, from: handle, chat, at: T(i) }));
    let better = false;
    const odd: Source = {
      id: m.source.id,
      signature: m.source.signature,
      async open() {
        const o = await m.source.open();
        const read = o.messages.read.bind(o.messages);
        o.messages.read = (rowid, more) => {
          if (!better && rowid === rows[0].rowid) throw new TypeError('Cannot read properties of undefined');
          return read(rowid, more);
        };
        return o;
      },
    };
    const first = await m.go({ sources: [odd], version: '1.0.0' });
    expect(first).toMatchObject({ ended: 'done', stored: 2, unread: 1, refused: 0, waiting: 0 });
    expect(first.problems.join(' ')).toContain('could not read');
    expect(first.problems.join(' ')).not.toContain('not taken by the archive');
    m.clock += 5 * MINUTE;
    expect(await m.go({ sources: [odd], version: '1.0.0' })).toMatchObject({ stored: 0, unread: 0 });

    better = true;
    m.clock += 5 * MINUTE;
    expect(await m.go({ sources: [odd], version: '1.0.1' })).toMatchObject({ stored: 1, unread: 0, problems: [] });
    expect(a.versions(rows[0].guid)).toHaveLength(1);
  });
});

describe('the owner\'s own number in the archive', () => {
  it('keeps an edit and a deletion with their message, whatever number later messages and the conversation name', async () => {
    const m = await mac('own');
    const { handle, chat } = withMaya(m);
    const none = { destination_caller_id: null, account: null };
    for (let i = 0; i < 3; i++) m.db.message({ text: `to the first number ${i}`, from: handle, chat, at: T(i), own: '+12025550100' });
    const bare = m.db.message({ text: 'without a number of its own', from: handle, chat, at: T(5), more: none });
    const second = m.db.message({ text: 'second without a number', from: handle, chat, at: T(6), more: none });
    m.db.db.prepare('UPDATE chat SET last_addressed_handle = ?').run('+12025550100');
    expect(await m.go()).toMatchObject({ stored: 5 });

    // Later most messages name another number, the conversation names an address, one message is edited and one deleted.
    for (let i = 0; i < 9; i++) m.db.message({ text: `to the other number ${i}`, from: handle, chat, at: T(10 + i), own: '+12025550199' });
    m.db.edit(bare.rowid, [{ text: 'without a number of its own', at: T(5) }, { text: 'without a number of its own, edited', at: T(40) }]);
    m.db.db.prepare('UPDATE chat SET last_addressed_handle = ?').run('person@example.com');
    m.db.delete(second.rowid, T(55));
    m.clock += 5 * MINUTE;
    await m.go();
    expect(a.versions(bare.guid).map((i) => [i.account, i.versionNumber, i.kind, i.text])).toEqual([
      ['+12025550100', 1, 'message', 'without a number of its own'],
      ['+12025550100', 2, 'edit', 'without a number of its own, edited'],
    ]);
    expect(a.versions(second.guid).map((i) => [i.account, i.versionNumber, i.kind])).toEqual([
      ['+12025550100', 1, 'message'],
      ['+12025550100', 2, 'deletion'],
    ]);
  });
});

describe('a message that was taken back after the archive got it', () => {
  it('becomes a deletion in the archive, not an edit without words', async () => {
    const m = await mac('unsent');
    const { handle, chat } = withMaya(m);
    const gone = m.db.message({ text: 'please forget this', from: handle, chat, at: T(1) });
    expect(await m.go()).toMatchObject({ stored: 1 });
    // Written as published for macOS 15.6.1, 26.5.2 and 27.3: the column for it stays 0.
    m.db.db.prepare('UPDATE message SET text = NULL, attributedBody = NULL, date_edited = ?, date_retracted = 0, message_summary_info = ? WHERE ROWID = ?').run(m.db.time(T(2)), writePlist({ amc: 0, ust: true, otr: { 0: { lo: 0, le: 18 } }, rp: [0] }), gone.rowid);
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 1 });
    const versions = a.versions(gone.guid);
    expect(versions.map((i) => [i.versionNumber, i.kind, i.text])).toEqual([
      [1, 'message', 'please forget this'],
      [2, 'deletion', undefined],
    ]);
    expect(versions[1]).toMatchObject({ title: 'This message was taken back by its sender.', sentAt: T(2).toISOString(), extra: { unsentAt: T(2).toISOString(), firstSentAt: T(1).toISOString() } });
  });
});

describe('words in a form the helper doesn\'t know', () => {
  it('keeps the message with its record, says so, and reads it again only with a newer helper', async () => {
    const m = await mac('blank');
    const { handle, chat } = withMaya(m);
    const plain = m.db.message({ body: 'words that can be read', from: handle, chat, at: T(1) });
    const odd = m.db.message({ body: 'words that can not be read', from: handle, chat, at: T(2) });
    m.db.db.prepare('UPDATE message SET attributedBody = ? WHERE ROWID = ?').run(Buffer.from('bplist00 something new'), odd.rowid);
    const first = await m.go({ version: '1.0.0' });
    expect(first).toMatchObject({ ended: 'done', stored: 2, refused: 0, unread: 0 });
    expect(first.problems).toEqual(['1 message was kept without its words in plain form: this helper doesn\'t know the form they are written in. The record of each is in the archive as Apple wrote it. A newer helper reads it again.']);
    expect(first.toDo).toEqual([]);
    expect(m.flag(odd.rowid)).toBe('blank');
    expect(m.flag(plain.rowid)).toBe('ok');
    const [kept] = a.versions(odd.guid);
    expect(kept.text).toBeUndefined();
    expect(kept.extra).toMatchObject({ wordsNotRead: true });
    expect(Buffer.from((JSON.parse(a.originalOf(kept)) as { message: { attributedBody: { base64: string } } }).message.attributedBody.base64, 'base64').toString()).toBe('bplist00 something new');

    // The same helper leaves it alone, and goes on saying so.
    m.calls.length = 0;
    m.clock += 2 * DAY;
    const same = await m.go({ version: '1.0.0' });
    expect(m.items()).toHaveLength(0);
    expect(same.problems).toHaveLength(1);
    // A newer helper reads it again. (This one reads no better, so the archive knows what it sends.)
    m.clock += 5 * MINUTE;
    expect(await m.go({ version: '1.1.0' })).toMatchObject({ stored: 0, known: 1 });
    expect(m.items().map((x) => x.ids)).toEqual([[odd.guid]]);
    expect(m.flag(odd.rowid)).toBe('blank');
  });
});

describe('a message whose conversation is not there', () => {
  it('waits a few minutes for the conversation of a message, so that a left-out person\'s message to a group is not dropped', async () => {
    const m = await mac('late-chat');
    const maya = m.db.handle(MAYA);
    const noah = m.db.handle(NOAH);
    const group = m.db.chat({ members: [maya, noah], identifier: 'chat1', group: true, name: 'Neighbours' });
    expect((await a.owner('PUT', `/api/devices/${m.device}/left-out`, { number: NOAH, out: true })).status).toBe(200);
    // Seen before its row in the conversation is written, it looks like a message between the owner and Noah alone.
    const early = m.db.message({ text: 'to the group, seen early', from: noah, at: T(1) });
    const first = await m.go();
    expect(first).toMatchObject({ ended: 'done', stored: 0, leftOut: 0, waiting: 1 });
    expect(m.flag(early.rowid)).toBe('hold');
    expect(m.items()).toHaveLength(0);

    m.db.db.prepare('INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)').run(group, early.rowid, m.db.time(T(1)));
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 1, leftOut: 0, waiting: 0 });
    expect(a.versions(early.guid)[0]).toMatchObject({ text: 'to the group, seen early', sender: { address: NOAH }, conversation: { name: 'Neighbours' }, extra: { group: true } });
    // With the conversation there in time, nothing waits. A message of Noah alone stays out.
    const inTime = m.db.message({ text: 'to the group, in time', from: noah, chat: group, at: T(2) });
    const alone = m.db.message({ text: 'from Noah alone', from: noah, chat: m.db.chat({ members: [noah], identifier: NOAH }), at: T(3) });
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 1, leftOut: 1, waiting: 0 });
    expect(a.versions(inTime.guid)).toHaveLength(1);
    expect(a.versions(alone.guid)).toHaveLength(0);
    expect(m.flag(alone.rowid)).toBe('left');
  });

  it('sends a message that never gets a conversation as it is, after the wait, when no number is left out', async () => {
    const m = await mac('no-chat');
    await nobodyLeftOut(m);
    const lonely = m.db.message({ text: 'an own message without a conversation', mine: true, at: T(1) });
    expect(await m.go()).toMatchObject({ stored: 0, waiting: 1 });
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 0, waiting: 1 });
    expect(a.versions(lonely.guid)).toHaveLength(0);
    m.clock += 6 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 1, waiting: 0 });
    expect(a.versions(lonely.guid).map((i) => [i.kind, i.text])).toEqual([['message', 'an own message without a conversation']]);
    expect(m.flag(lonely.rowid)).toBe('ok');
    m.clock += 5 * MINUTE;
    m.calls.length = 0;
    await m.go();
    expect(m.calls.map((x) => x.what)).toEqual(['GET /device/v1/settings']);
  });

  it('takes a message that was removed from its conversation for deleted, as newer systems delete', async () => {
    const m = await mac('unlinked');
    const { handle, chat } = withMaya(m);
    const gone = m.db.message({ text: 'the link goes away', mine: true, from: handle, chat, at: T(1) });
    expect(await m.go()).toMatchObject({ stored: 1 });
    m.db.db.prepare('DELETE FROM chat_message_join WHERE message_id = ?').run(gone.rowid);
    m.clock += 5 * MINUTE;
    const noticed = m.clock;
    // It could be on its way to another conversation: nothing is said yet.
    expect(await m.go()).toMatchObject({ stored: 0, waiting: 1 });
    expect(a.versions(gone.guid)).toHaveLength(1);
    m.clock += 11 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 1, waiting: 0 });
    const versions = a.versions(gone.guid);
    expect(versions.map((i) => [i.versionNumber, i.kind])).toEqual([[1, 'message'], [2, 'deletion']]);
    expect(versions[1]).toMatchObject({ title: 'This message was removed from its conversation on the device.', sentAt: new Date(noticed).toISOString(), text: 'the link goes away', extra: { takenOutAt: new Date(noticed).toISOString(), firstSentAt: T(1).toISOString() } });
  });

  it('sends a message that came back from "Recently Deleted" again, as the message it was', async () => {
    const m = await mac('recovered');
    const { handle, chat } = withMaya(m);
    const back = m.db.message({ text: 'deleted and recovered', from: handle, chat, at: T(1) });
    await m.go();
    m.db.delete(back.rowid, T(2));
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 1 });
    m.db.db.prepare('DELETE FROM chat_recoverable_message_join WHERE message_id = ?').run(back.rowid);
    m.db.db.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)').run(chat, back.rowid);
    m.clock += 5 * MINUTE;
    m.calls.length = 0;
    // The archive has this state already as the first one. Whether it shows the message as deleted is the archive's matter.
    expect(await m.go()).toMatchObject({ stored: 0, known: 1, waiting: 0 });
    expect(m.items().map((x) => x.ids)).toEqual([[back.guid]]);
    expect(JSON.parse(m.items()[0].body).items[0]).toMatchObject({ kind: 'message', text: 'deleted and recovered', backAgain: true });
    expect(await mark(back.guid)).toEqual({ deleted: false, back: true });

    // Deleted a second time, now in the other way: it is deleted again. What happens to the row after that, while it
    // stands in no conversation, is no sign that it came back.
    m.db.db.prepare('DELETE FROM chat_message_join WHERE message_id = ?').run(back.rowid);
    await m.go();
    m.clock += 11 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 0, known: 1, waiting: 0 });
    expect(await mark(back.guid)).toEqual({ deleted: true, back: false });
    expect(m.state.rowOf('mac', back.rowid)).toMatchObject({ chat: false, gone: true });
    m.picture(back.rowid, 'announced-late.jpg', undefined, 10);
    m.calls.length = 0;
    await m.go();
    m.clock += 11 * MINUTE;
    await m.go();
    expect(JSON.parse(m.items()[0].body).items).toMatchObject([{ kind: 'deletion' }]);
    expect(await mark(back.guid)).toEqual({ deleted: true, back: false });
  });

  it('keeps it in mind that a message was deleted, also when the archive could not take the message for a while', async () => {
    const m = await mac('recovered-refused');
    const { handle, chat } = withMaya(m);
    const x = m.db.message({ text: 'deleted, recovered, refused at first', from: handle, chat, at: T(1) });
    await m.go();
    m.db.delete(x.rowid, T(2));
    m.clock += 5 * MINUTE;
    await m.go();
    m.db.db.prepare('DELETE FROM chat_recoverable_message_join WHERE message_id = ?').run(x.rowid);
    m.db.db.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)').run(chat, x.rowid);
    m.answer = async (call) => (call.ids.length ? new Response('{}', { status: 413 }) : undefined);
    expect(await m.go()).toMatchObject({ refused: 1 });
    expect(await mark(x.guid)).toEqual({ deleted: true, back: false });
    m.answer = undefined;
    m.clock += DAY;
    expect(await m.go()).toMatchObject({ known: 1 });
    expect(await mark(x.guid)).toEqual({ deleted: false, back: true });
  });

  it('is not said to be there again by a second computer that sees it for the first time in an older copy', async () => {
    const m = await mac('deletes');
    const w = withMaya(m);
    const rows = [1, 2, 3].map((n) => m.db.message({ text: `deleted at the Mac ${n}`, from: w.handle, chat: w.chat, at: T(n) }));
    const picture = randomBytes(1000);
    m.picture(rows[2].rowid, 'seen.jpg', picture);
    expect(await m.go()).toMatchObject({ stored: 3 });
    m.db.db.prepare('DELETE FROM chat_message_join WHERE message_id IN (?, ?)').run(rows[0].rowid, rows[2].rowid);
    m.db.delete(rows[1].rowid, T(9));
    await m.go();
    m.clock += 11 * MINUTE;
    await m.go();
    for (const x of rows) expect(await mark(x.guid)).toEqual({ deleted: true, back: false });

    // The older copy has all three in their conversation. The picture of the third is not on that computer.
    const old = await mac('older-copy');
    const o = withMaya(old);
    const copies = rows.map((x, n) => old.db.message({ guid: x.guid, text: `deleted at the Mac ${n + 1}`, from: o.handle, chat: o.chat, at: T(n + 1) }));
    old.picture(copies[2].rowid, 'seen.jpg', undefined, 1000);
    old.clock = m.clock;
    expect(await old.go()).toMatchObject({ ended: 'done', stored: 1, known: 2, waiting: 0 });
    expect(old.items().some((c) => c.body.includes('backAgain'))).toBe(false);
    for (const x of rows) expect(await mark(x.guid)).toEqual({ deleted: true, back: false });
  });

  it('is sent as edited, not as deleted, when it never stood in a conversation', async () => {
    const m = await mac('never-in-a-chat');
    await nobodyLeftOut(m);
    const x = m.db.message({ text: 'without a conversation from the start', from: m.db.handle(MAYA), at: T(1) });
    await m.go();
    m.clock += 11 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 1 });
    expect(m.state.rowOf('mac', x.rowid)).toMatchObject({ flag: 'ok', chat: false, gone: false });
    m.db.edit(x.rowid, [{ text: 'without a conversation from the start', at: T(1) }, { text: 'and still without one', at: T(2) }]);
    await m.go();
    m.clock += 11 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 1 });
    expect(a.versions(x.guid).map((i) => [i.kind, i.text])).toEqual([['message', 'without a conversation from the start'], ['edit', 'and still without one']]);
  });
});

describe('pictures that are not on this computer', () => {
  it('sends a message again only when one of its pictures has come, and says then that a file came later', async () => {
    const m = await mac('cloud');
    const { handle, chat } = withMaya(m);
    const rows = Array.from({ length: 3 }, (_, i) => {
      const x = m.db.message({ text: `two pictures ${i}`, from: handle, chat, at: T(i) });
      m.picture(x.rowid, 'here.jpg', randomBytes(40_000));
      m.picture(x.rowid, 'cloud.jpg', undefined, 40_000);
      return x;
    });
    const first = await m.go();
    expect(first).toMatchObject({ stored: 3, withoutFile: 3, waiting: 0 });
    expect(first.problems).toEqual(['3 messages were kept without a picture or file that is not on this computer yet. The helper looks for it again.']);
    expect(first.toDo).toEqual([]);
    expect(m.state.rowOf('mac', rows[0].rowid)).toMatchObject({ flag: 'wait', files: 1 });

    // Hour after hour nothing comes: nothing is sent, neither a message nor a file.
    for (let hour = 1; hour <= 3; hour++) {
      m.clock += 61 * MINUTE;
      m.calls.length = 0;
      const r = await m.go();
      expect(r, `hour ${hour}`).toMatchObject({ stored: 0, known: 0, waiting: 0 });
      expect(m.calls.map((x) => x.what), `hour ${hour}`).toEqual(['GET /device/v1/settings']);
      expect(r.problems).toHaveLength(1);
    }

    // The picture of the second message comes, without a change in the database.
    writeFileSync(path.join(m.home, 'Library', 'Messages', 'Attachments', String(rows[1].rowid), 'cloud.jpg'), randomBytes(40_000));
    m.clock += 61 * MINUTE;
    m.calls.length = 0;
    expect(await m.go()).toMatchObject({ stored: 1, known: 0, withoutFile: 0 });
    // Only that message goes out: the archive is asked, names the picture it wants, and is asked again.
    expect(m.calls.map((x) => x.what)).toEqual(['GET /device/v1/settings', 'POST /device/v1/items', 'POST /device/v1/files', 'POST /device/v1/items']);
    expect(m.items().map((x) => x.ids)).toEqual([[rows[1].guid], [rows[1].guid]]);
    const versions = a.versions(rows[1].guid);
    expect(versions.map((i) => i.files.filter((f) => f.role === 'attachment').length)).toEqual([1, 2]);
    expect(versions[0].extra).toMatchObject({ filesNotThere: 1 });
    expect(versions[1].extra).toMatchObject({ fileCameLater: true });
    expect(versions[1].extra).not.toHaveProperty('filesNotThere');
    expect(m.flag(rows[1].rowid)).toBe('ok');

    // After two weeks the helper stops looking, without sending anything again.
    m.clock += 15 * DAY;
    m.calls.length = 0;
    expect(await m.go()).toMatchObject({ stored: 0, known: 0, problems: [] });
    expect(m.items()).toHaveLength(0);
    expect([m.flag(rows[0].rowid), m.flag(rows[2].rowid)]).toEqual(['ok', 'ok']);
  });
});

describe('the same picture in several messages', () => {
  it('gets every one of them into the archive in the same run', async () => {
    const m = await mac('same-picture');
    const picture = randomBytes(120_000);
    const rows = Array.from({ length: 6 }, (_, i) => {
      const handle = m.db.handle(`+1202555012${i}`);
      const x = m.db.message({ text: `holiday ${i}`, mine: true, chat: m.db.chat({ members: [handle], identifier: `+1202555012${i}` }), at: T(i) });
      m.picture(x.rowid, 'IMG.jpg', picture);
      return x;
    });
    const r = await m.go();
    expect(r).toMatchObject({ ended: 'done', stored: 6, waiting: 0, refused: 0, problems: [] });
    for (const x of rows) expect(a.fileOf(a.versions(x.guid)[0], 'IMG.jpg').equals(picture), x.guid).toBe(true);
    m.calls.length = 0;
    m.clock += 5 * MINUTE;
    await m.go();
    expect(m.calls.map((x) => x.what)).toEqual(['GET /device/v1/settings']);
  });

  it('looks again at the next run when the archive goes on asking for a file, and sets the message aside after three runs', async () => {
    const m = await mac('asked-again');
    const { handle, chat } = withMaya(m);
    const fine = m.db.message({ text: 'gets through', from: handle, chat, at: T(1) });
    const stuck = m.db.message({ text: 'its file never counts as there', from: handle, chat, at: T(2) });
    m.picture(stuck.rowid, 'big.jpg', randomBytes(50_000));
    // The archive's answer for this one message is changed on the way back: the file is missing, every time.
    m.answer = async (call, real) => {
      if (!call.ids.includes(stuck.guid)) return undefined;
      const answer = (await (await real()).json()) as { results: Array<{ id: string; result: string; missing?: string[] }> };
      return Response.json({ ...answer, results: answer.results.map((x) => (x.id === stuck.guid ? { id: x.id, result: 'files-missing', missing: [] } : x)) });
    };
    for (let run = 1; run <= 2; run++) {
      const r = await m.go();
      expect(r, `run ${run}`).toMatchObject({ ended: 'done', refused: 0, waiting: 1 });
      expect(m.flag(stuck.rowid)).toBeUndefined();
      // The source does not count as read to its end: the next run looks again without any change in the database.
      expect(m.state.get('done:mac')).toBeUndefined();
      m.clock += 5 * MINUTE;
    }
    expect(m.flag(fine.rowid)).toBe('ok');
    const third = await m.go();
    expect(third).toMatchObject({ ended: 'done', refused: 1, waiting: 0 });
    expect(third.problems).toEqual(['1 message was not taken by the archive. The helper sends it again once a day.']);
    expect(m.flag(stuck.rowid)).toBe('refused');
    expect(m.state.get('done:mac')).toBeDefined();
  });

  it('gives a message no note when the archive\'s answer leaves it out, and sends it again', async () => {
    const m = await mac('short-answer');
    const { handle, chat } = withMaya(m);
    const rows = Array.from({ length: 3 }, (_, i) => m.db.message({ text: `answered ${i}`, from: handle, chat, at: T(i) }));
    let short = true;
    m.answer = async (call, real) => {
      if (!short || !call.ids.length) return undefined;
      const answer = (await (await real()).json()) as { results: unknown[] };
      return Response.json({ ...answer, results: answer.results.slice(0, 2) });
    };
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 2, refused: 0, waiting: 1 });
    expect(m.flag(rows[2].rowid)).toBeUndefined();
    short = false;
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 0, known: 1, refused: 0, waiting: 0 });
    expect(m.flag(rows[2].rowid)).toBe('ok');
  });
});

describe('a message the archive can\'t take', () => {
  for (const status of [500, 400, 413]) {
    it(`goes on with all the others when the archive answers ${status} to one message, and tries that one again once a day`, async () => {
      const m = await mac(`status-${status}`);
      const { handle, chat } = withMaya(m);
      const rows = Array.from({ length: 60 }, (_, i) => m.db.message({ text: `status ${status} message ${i}.`, from: handle, chat, at: T(i) }));
      let broken = true;
      m.answer = async (call) => (broken && call.what.endsWith('/items') && call.body.includes(`message 30.`) ? new Response('{"error":"x"}', { status }) : undefined);
      const first = await m.go();
      expect(first).toMatchObject({ ended: 'done', stored: 59, refused: 1, waiting: 0 });
      expect(first.problems).toEqual(['1 message was not taken by the archive. The helper sends it again once a day.']);
      expect(first.toDo).toEqual([]);
      expect(m.flag(rows[30].rowid)).toBe('refused');
      expect(a.versions(rows[30].guid)).toHaveLength(0);
      expect(a.versions(rows[59].guid)).toHaveLength(1);
      // The last request with that message held nothing else.
      expect(m.items().filter((x) => x.ids.includes(rows[30].guid)).at(-1)!.ids).toEqual([rows[30].guid]);

      // Later the same day it is left alone. A day later it is tried, alone, and three days later it gets through.
      m.calls.length = 0;
      m.clock += 3 * 3_600_000;
      expect(await m.go()).toMatchObject({ ended: 'done', refused: 0 });
      expect(m.items()).toHaveLength(0);
      m.clock += DAY;
      expect(await m.go()).toMatchObject({ ended: 'done', refused: 1, stored: 0 });
      expect(m.items().map((x) => x.ids)).toEqual([[rows[30].guid]]);
      broken = false;
      m.clock += 3 * DAY;
      expect(await m.go()).toMatchObject({ ended: 'done', refused: 0, stored: 1, problems: [] });
      expect(a.versions(rows[30].guid).map((i) => i.text)).toEqual([`status ${status} message 30.`]);
    }, 60_000);
  }

  it('goes on in the same way when the archive takes too long over one message', async () => {
    const m = await mac('slow');
    const { handle, chat } = withMaya(m);
    const rows = Array.from({ length: 8 }, (_, i) => m.db.message({ text: `slow message ${i}.`, from: handle, chat, at: T(i) }));
    // Long enough that an answer of the real archive never runs out of it, also on a computer that is busy.
    m.patience = 2000;
    m.answer = (call) => (call.what.endsWith('/items') && call.body.includes('message 5.') ? new Promise<Response>(() => undefined) : undefined);
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 7, refused: 1, waiting: 0 });
    expect(m.flag(rows[5].rowid)).toBe('refused');
  }, 60_000);

  it('notes nothing against any message when it is the archive as a whole that answers with a fault', async () => {
    const m = await mac('down');
    const { handle, chat } = withMaya(m);
    const rows = Array.from({ length: 30 }, (_, i) => m.db.message({ text: `down ${i}`, from: handle, chat, at: T(i) }));
    // First everything fails but the first question, then only the lists of items, at last nothing.
    let fails: (call: Sent) => boolean = () => m.calls.length > 1;
    m.answer = async (call) => (fails(call) ? new Response('{"message":"Internal Server Error"}', { status: 502 }) : undefined);
    const first = await m.go();
    expect(first).toMatchObject({ ended: 'trouble', stored: 0, refused: 0, waiting: 30 });
    expect(rows.every((x) => m.flag(x.rowid) === undefined)).toBe(true);

    // A fault on every list of items, while the rest answers: three messages are set aside, then the run ends.
    fails = (call) => call.what.endsWith('/items');
    m.clock += 5 * MINUTE;
    const second = await m.go();
    expect(second).toMatchObject({ ended: 'trouble', stored: 0, refused: 3, waiting: 27 });
    fails = () => false;
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 27, refused: 0, waiting: 0 });
    m.clock += DAY;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 3, refused: 0, problems: [] });
    expect(new Set(texts().filter((t) => t?.startsWith('down ')))).toHaveProperty('size', 30);
  });

  it('comes back later without a note when the archive says "too many requests", and calls no answer at all "offline"', async () => {
    const m = await mac('later');
    const { handle, chat } = withMaya(m);
    const x = m.db.message({ text: 'later', from: handle, chat, at: T(1) });
    m.answer = async (call) => (call.what.endsWith('/items') ? new Response('{}', { status: 429 }) : undefined);
    expect(await m.go()).toMatchObject({ ended: 'trouble', refused: 0, waiting: 1 });
    expect(m.items()).toHaveLength(1);
    m.answer = async (call) => {
      if (call.what.endsWith('/items')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      return undefined;
    };
    expect(await m.go()).toMatchObject({ ended: 'offline', refused: 0, waiting: 1 });
    expect(m.flag(x.rowid)).toBeUndefined();
    m.answer = async () => new Response('<html>Sign in to this network</html>', { status: 200 });
    expect(await m.go()).toMatchObject({ ended: 'trouble', waiting: 1 });
    m.answer = undefined;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 1, waiting: 0 });
  });

  it('puts only so many bytes of files into one request, so that the archive can answer in its time', async () => {
    const m = await mac('bytes');
    const { handle, chat } = withMaya(m);
    for (let i = 0; i < 6; i++) m.picture(m.db.message({ text: `with a film ${i}`, from: handle, chat, at: T(i) }).rowid, `film-${i}.mov`, randomBytes(200_000));
    expect(await m.go({ mostFiles: 500_000 })).toMatchObject({ ended: 'done', stored: 6, waiting: 0 });
    // Each request goes out twice: once to ask, and once more when the files it named are there.
    expect(m.items().map((x) => x.ids.length)).toEqual([2, 2, 2, 2, 2, 2]);
  });
});

describe('an archive that is asked before any file is sent', () => {
  it('sends a file only when the archive wants it, and none for a message the archive has already', async () => {
    const m = await mac('asked-first');
    const { handle, chat } = withMaya(m);
    const film = randomBytes(300_000);
    const x = m.db.message({ text: 'with a film', from: handle, chat, at: T(1) });
    m.picture(x.rowid, 'film.mov', film);
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 1, waiting: 0 });
    // The archive is asked, names the file it wants, gets it, and is asked again.
    expect(m.calls.map((c) => c.what)).toEqual(['GET /device/v1/settings', 'POST /device/v1/items', 'POST /device/v1/files', 'POST /device/v1/items']);
    expect(a.fileOf(a.versions(x.guid)[0], 'film.mov').equals(film)).toBe(true);

    // The notes are gone, as after the helper was installed anew. Everything is asked again, and nothing is uploaded.
    m.state.forget('mac');
    m.state.set('done:mac', undefined);
    m.calls.length = 0;
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 0, known: 1, waiting: 0 });
    expect(m.calls.map((c) => c.what)).toEqual(['GET /device/v1/settings', 'POST /device/v1/items']);
    expect(a.versions(x.guid)).toHaveLength(1);
  });

  it('leaves a long film to the archive\'s own time, goes on with the next message, and asks again at the next look', async () => {
    const m = await mac('long-film');
    const { handle, chat } = withMaya(m);
    const film = randomBytes(9 * 1024 * 1024);
    const x = m.db.message({ text: 'with a long film', from: handle, chat, at: T(1) });
    m.picture(x.rowid, 'long.mov', film);
    const next = m.db.message({ text: 'right after the long film', from: handle, chat, at: T(2) });
    const first = await m.go();
    expect(first).toMatchObject({ ended: 'done', refused: 0, problems: [] });
    expect(a.versions(next.guid)).toHaveLength(1);
    expect(m.flag(next.rowid)).toBe('ok');
    // The archive answered "later" for the film: it reads it in its own time. The helper has sent it once.
    expect(m.calls.filter((c) => c.what === 'POST /device/v1/files')).toHaveLength(1);
    await a.local.idle();
    m.calls.length = 0;
    m.clock += 5 * MINUTE;
    const second = await m.go();
    expect(second).toMatchObject({ ended: 'done', stored: 0, refused: 0, waiting: 0, problems: [] });
    expect(m.calls.some((c) => c.what === 'POST /device/v1/files')).toBe(false);
    expect(m.flag(x.rowid)).toBe('ok');
    expect(a.versions(x.guid)).toHaveLength(1);
    expect(a.fileOf(a.versions(x.guid)[0], 'long.mov').equals(film)).toBe(true);
    expect(m.state.get('done:mac')).toBeDefined();
  }, 60_000);

  it('sends a file a second time when it did not arrive whole', async () => {
    const m = await mac('damaged-on-the-way');
    const { handle, chat } = withMaya(m);
    const picture = randomBytes(200_000);
    const x = m.db.message({ text: 'its picture is damaged on the way', from: handle, chat, at: T(1) });
    m.picture(x.rowid, 'whole.jpg', picture);
    // The file is read three times: to measure it, to send it, and to send it again. The second time it comes out
    // with as many bytes, but other ones.
    let read = 0;
    const source: Source = {
      id: m.source.id,
      signature: () => m.source.signature(),
      async open() {
        const o = await m.source.open();
        return {
          messages: o.messages,
          changed: () => o.changed(),
          close: () => o.close(),
          file(ref) {
            const f = o.file(ref);
            return f && { size: f.size, open: () => (++read === 2 ? Readable.from([Buffer.alloc(f.size, 7)]) : f.open()) };
          },
        };
      },
    };
    expect(await m.go({ sources: [source] })).toMatchObject({ ended: 'done', stored: 1, refused: 0, waiting: 0, problems: [] });
    expect(read).toBe(3);
    expect(m.calls.filter((c) => c.what === 'POST /device/v1/files')).toHaveLength(2);
    expect(a.fileOf(a.versions(x.guid)[0], 'whole.jpg').equals(picture)).toBe(true);
  });

  it('asks again in the same run for what the archive had no time left for', async () => {
    const m = await mac('no-time-left');
    const { handle, chat } = withMaya(m);
    const rows = Array.from({ length: 7 }, (_, i) => m.db.message({ text: `no time ${i}`, from: handle, chat, at: T(i) }));
    // The archive answers as its door does when the time of a request runs out: three of them, and "later" for the rest.
    m.answer = async (call, real) => {
      if (!call.ids.length) return undefined;
      const answer = (await (await real()).json()) as { results: Array<{ id: string; result: string }> };
      return Response.json({ ...answer, results: answer.results.map((x, n) => (n < 3 ? x : { id: x.id, result: 'later' })) });
    };
    const r = await m.go();
    expect(r).toMatchObject({ ended: 'done', waiting: 0, refused: 0, problems: [] });
    expect(r.stored + r.known).toBe(7);
    expect(m.items().map((x) => x.ids.length)).toEqual([7, 4, 1]);
    expect(rows.every((x) => m.flag(x.rowid) === 'ok')).toBe(true);
    expect(m.state.get('done:mac')).toBeDefined();
  });

  it('gives a message no note while the archive says "later", and sets it aside only when that lasts a day', async () => {
    const m = await mac('later-answer');
    const { handle, chat } = withMaya(m);
    const fine = m.db.message({ text: 'taken at once', from: handle, chat, at: T(1) });
    const slow = m.db.message({ text: 'the archive is at work on this one', from: handle, chat, at: T(2) });
    let atWork = true;
    m.answer = async (call, real) => {
      if (!atWork || !call.ids.includes(slow.guid)) return undefined;
      const answer = (await (await real()).json()) as { results: Array<{ id: string; result: string }> };
      return Response.json({ ...answer, results: answer.results.map((x) => (x.id === slow.guid ? { id: x.id, result: 'later' } : x)) });
    };
    const first = await m.go();
    expect(first).toMatchObject({ ended: 'done', stored: 1, refused: 0, waiting: 1, problems: [] });
    // Asked once more in the same run, alone, and then left for the next look.
    expect(m.items().map((x) => x.ids)).toEqual([[fine.guid, slow.guid], [slow.guid]]);
    expect(m.flag(fine.rowid)).toBe('ok');
    expect(m.flag(slow.rowid)).toBeUndefined();
    expect(m.state.get('done:mac')).toBeUndefined();

    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 0, refused: 0, waiting: 1, problems: [] });
    m.clock += DAY;
    const third = await m.go();
    expect(third).toMatchObject({ ended: 'done', refused: 1, waiting: 0 });
    expect(third.problems).toEqual(['1 message was not taken by the archive. The helper sends it again once a day.']);
    expect(m.flag(slow.rowid)).toBe('refused');

    atWork = false;
    m.clock += DAY;
    expect(await m.go()).toMatchObject({ ended: 'done', refused: 0, waiting: 0, problems: [] });
    expect(m.flag(slow.rowid)).toBe('ok');
    expect(m.state.get('slow:mac')).toBeUndefined();
  });
});

describe('a message the archive says it could not take now', () => {
  it('goes on with the others, tries that one again at the next looks, and sets it aside after three', async () => {
    const m = await mac('failed-answer');
    const { handle, chat } = withMaya(m);
    const rows = Array.from({ length: 5 }, (_, i) => m.db.message({ text: `could not take ${i}`, from: handle, chat, at: T(i) }));
    let unwell = true;
    m.answer = async (call, real) => {
      if (!unwell || !call.ids.includes(rows[2].guid)) return undefined;
      const answer = (await (await real()).json()) as { results: Array<{ id: string; result: string }> };
      return Response.json({ ...answer, results: answer.results.map((x) => (x.id === rows[2].guid ? { id: x.id, result: 'failed', message: 'The archive could not take this one now. Send it again later.' } : x)) });
    };
    const first = await m.go();
    expect(first).toMatchObject({ ended: 'done', stored: 4, refused: 0, waiting: 1, problems: [] });
    expect(m.flag(rows[2].rowid)).toBeUndefined();
    expect(m.flag(rows[4].rowid)).toBe('ok');
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ ended: 'done', refused: 0, waiting: 1, problems: [] });
    m.clock += 5 * MINUTE;
    const third = await m.go();
    expect(third).toMatchObject({ ended: 'done', refused: 1, waiting: 0 });
    expect(third.problems).toEqual(['1 message was not taken by the archive. The helper sends it again once a day.']);
    expect(m.flag(rows[2].rowid)).toBe('refused');

    unwell = false;
    m.clock += DAY;
    expect(await m.go()).toMatchObject({ ended: 'done', refused: 0, waiting: 0, problems: [] });
    expect(m.flag(rows[2].rowid)).toBe('ok');
  });

  it('notes nothing against any message when the archive could take none of them', async () => {
    const m = await mac('all-failed');
    const { handle, chat } = withMaya(m);
    const rows = Array.from({ length: 30 }, (_, i) => m.db.message({ text: `none taken ${i}`, from: handle, chat, at: T(i) }));
    let unwell = true;
    m.answer = async (call) => (unwell && call.ids.length ? Response.json({ results: call.ids.map((id) => ({ id, result: 'failed' })) }) : undefined);
    for (let run = 1; run <= 4; run++) {
      expect(await m.go(), `run ${run}`).toMatchObject({ ended: 'trouble', stored: 0, refused: 0, waiting: 30 });
      m.clock += 5 * MINUTE;
    }
    expect(rows.every((x) => m.flag(x.rowid) === undefined)).toBe(true);
    expect(m.state.get('tries:mac')).toBeUndefined();
    unwell = false;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 30, refused: 0, waiting: 0, problems: [] });
  });
});

describe('numbers that were left out on another computer', () => {
  it('are left out on a new computer from its first look', async () => {
    const LEFT = '+12025550177';
    const before = await mac('left-out-first');
    expect((await a.owner('PUT', `/api/devices/${before.device}/left-out`, { number: '(202) 555-0177', out: true })).status).toBe(200);

    const m = await mac('left-out-second');
    const { handle, chat } = withMaya(m);
    const person = m.db.handle(LEFT);
    const own = m.db.message({ text: 'between that person and me alone', from: person, chat: m.db.chat({ members: [person], identifier: LEFT }), at: T(1) });
    const kept = m.db.message({ text: 'for the archive, from the new computer', from: handle, chat, at: T(2) });
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 1, leftOut: 1, waiting: 0 });
    // The list was asked for before anything was sent, and the message never left this computer.
    expect(m.calls[0].what).toBe('GET /device/v1/settings');
    expect(m.items().flatMap((x) => x.ids)).toEqual([kept.guid]);
    expect(a.versions(own.guid)).toEqual([]);
    expect(m.flag(own.rowid)).toBe('left');
  });
});

describe('the states of one message', () => {
  it('reach the archive one after the other, and a later one waits while the archive is at work on the one before', async () => {
    const m = await mac('states-in-order');
    const { handle, chat } = withMaya(m);
    const x = m.db.message({ body: 'Meet at nine.', mine: true, from: handle, chat, at: T(1) });
    m.db.edit(x.rowid, [
      { text: 'Meet at nine.', at: T(1) },
      { text: 'Meet at ten.', at: T(2) },
      { text: 'Meet at ten, at the gate.', at: T(3) },
    ]);
    const other = m.db.message({ text: 'another message', from: handle, chat, at: T(4) });
    // For a while the archive answers "later" to every list that holds the edited message, and takes nothing of it.
    let atWork = true;
    m.answer = async (call) => (atWork && call.ids.includes(x.guid) ? Response.json({ results: call.ids.map((id) => ({ id, result: 'later' })) }) : undefined);
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 0, refused: 0, waiting: 2, problems: [] });
    // Only the first state went out. The archive keeps states in the order in which they come.
    expect(m.items().map((c) => c.ids)).toEqual([[x.guid, other.guid], [x.guid, other.guid]]);
    expect(m.items().some((c) => c.body.includes('Meet at ten'))).toBe(false);
    expect(a.versions(x.guid)).toEqual([]);

    atWork = false;
    m.calls.length = 0;
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 2, refused: 0, waiting: 0, problems: [] });
    expect(m.items().map((c) => c.ids)).toEqual([[x.guid, other.guid], [x.guid], [x.guid]]);
    const versions = a.versions(x.guid);
    expect(versions.map((i) => i.text)).toEqual(['Meet at nine.', 'Meet at ten.', 'Meet at ten, at the gate.']);
    expect(versions.map((i) => i.kind)).toEqual(['message', 'edit', 'edit']);
    expect(m.flag(x.rowid)).toBe('ok');
  });
});

describe('a person who is left out, and whose conversation goes away', () => {
  for (const way of ['the link to the conversation is removed', 'they are deleted, and then cleared out of "Recently Deleted"'] as const) {
    it(`stays left out with every message: ${way}`, async () => {
      const m = await mac(way.startsWith('the link') ? 'left-unlinked' : 'left-cleared');
      const PERSON = '+12025550133';
      const person = m.db.handle(PERSON);
      const chat = m.db.chat({ members: [person], identifier: PERSON });
      const w = withMaya(m);
      const ordinary = m.db.message({ text: 'for the archive', from: w.handle, chat: w.chat, at: T(0) });
      const incoming = m.db.message({ text: 'from the person who is left out', from: person, chat, at: T(1) });
      // An own message names nobody in its row: only its conversation says whom it went to.
      const own = m.db.message({ text: 'my answer to that person', mine: true, chat, at: T(2) });
      expect((await a.owner('PUT', `/api/devices/${m.device}/left-out`, { number: PERSON, out: true })).status).toBe(200);
      expect(await m.go()).toMatchObject({ ended: 'done', stored: 1, leftOut: 2, waiting: 0 });
      expect([m.flag(incoming.rowid), m.flag(own.rowid)]).toEqual(['left', 'left']);

      if (way.startsWith('the link')) m.db.db.prepare('DELETE FROM chat_message_join WHERE chat_id = ?').run(chat);
      else {
        m.db.delete(own.rowid, T(5));
        m.db.delete(incoming.rowid, T(5));
        m.clock += 5 * MINUTE;
        expect(await m.go()).toMatchObject({ stored: 0, known: 0, leftOut: 2 });
        m.db.db.exec('DELETE FROM chat_recoverable_message_join');
      }
      // Looked at again and again, also long after the wait for a conversation is over.
      for (const minutes of [5, 11, 60]) {
        m.clock += minutes * MINUTE;
        expect(await m.go(), `${minutes} minutes later`).toMatchObject({ ended: 'done', stored: 0, known: 0, lone: 0, waiting: 0, problems: [] });
      }
      expect([m.flag(incoming.rowid), m.flag(own.rowid)]).toEqual(['left', 'left']);
      expect(a.versions(own.guid)).toEqual([]);
      expect(a.versions(incoming.guid)).toEqual([]);
      // Neither of the two ever left this computer, in any request.
      expect(m.items().flatMap((x) => x.ids)).toEqual([ordinary.guid]);
      expect(m.calls.some((x) => x.body.includes('my answer to that person') || x.body.includes('from the person who is left out'))).toBe(false);
    });
  }

  it('does not send an own message that names nobody while any number is left out, says how many these are, and sends it when no number is left out any more', async () => {
    const m = await mac('lone');
    expect((await a.owner('PUT', `/api/devices/${m.device}/left-out`, { number: '+12025550155', out: true })).status).toBe(200);
    // The conversation was gone before the helper ever saw the message. Whom it was for, nothing says.
    const lone = m.db.message({ text: 'for whom this was, nobody can tell', mine: true, at: T(1) });
    const { handle, chat } = withMaya(m);
    const other = m.db.message({ text: 'an own message in a conversation', mine: true, chat, from: handle, at: T(2) });
    // It waits a little, as every message without a conversation does.
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 1, lone: 0, waiting: 1 });
    m.clock += 11 * MINUTE;
    const told = await m.go();
    expect(told).toMatchObject({ ended: 'done', stored: 0, lone: 1, waiting: 0, toDo: [] });
    expect(told.problems).toEqual(['1 message was not kept, because the helper can\'t tell who the other person is. Apple\'s messages name nobody for it, and a number is or was left out of the archive.']);
    expect(told.lasting).toEqual(['There are messages that were not kept, because the helper can\'t tell who the other person is. Apple\'s messages name nobody for them, and a number is or was left out of the archive.']);
    expect(m.flag(lone.rowid)).toBe('lone');
    expect(a.versions(lone.guid)).toEqual([]);
    expect(m.items().flatMap((x) => x.ids)).toEqual([other.guid]);

    // It goes on saying so, and sends nothing.
    m.calls.length = 0;
    m.clock += DAY;
    expect((await m.go()).problems).toEqual(told.problems);
    expect(m.calls.map((x) => x.what)).toEqual(['GET /device/v1/settings']);

    // No number is left out any more: now it can't be the message of a person who is left out.
    await nobodyLeftOut(m);
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 0, lone: 0, waiting: 1, problems: [] });
    m.clock += 11 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 1, lone: 0, waiting: 0, problems: [] });
    expect(a.versions(lone.guid).map((i) => i.text)).toEqual(['for whom this was, nobody can tell']);
  });
});

describe('a message the archive has, of a person who is left out later', () => {
  it('is only said to be deleted when it was edited and lost its conversation between two looks: none of the new words goes out', async () => {
    const m = await mac('left-out-later');
    await nobodyLeftOut(m);
    const PERSON = '+12025550157';
    const chat = m.db.chat({ members: [m.db.handle(PERSON)], identifier: PERSON });
    const own = m.db.message({ text: 'the first words', mine: true, chat, subject: 'a subject', at: T(1) });
    const back = m.db.message({ text: 'taken back later', mine: true, chat, subject: 'a second subject', at: T(2) });
    expect(await m.go()).toMatchObject({ stored: 2 });

    expect((await a.owner('PUT', `/api/devices/${m.device}/left-out`, { number: PERSON, out: true })).status).toBe(200);
    m.db.edit(own.rowid, [{ text: 'the first words', at: T(1) }, { text: 'words in the middle', at: T(3) }, { text: 'the last words', at: T(4) }]);
    m.picture(own.rowid, 'added.jpg', Buffer.from('a made-up picture'));
    m.db.db.prepare('UPDATE message SET subject = ? WHERE ROWID = ?').run('another subject', own.rowid);
    m.db.edit(back.rowid, [{ text: 'taken back later', at: T(2) }, { text: 'edited before it was taken back', at: T(3) }]);
    m.db.db.prepare('UPDATE message SET text = NULL, attributedBody = NULL, date_retracted = ? WHERE ROWID = ?').run(m.db.time(T(5)), back.rowid);
    m.db.db.prepare('DELETE FROM chat_message_join WHERE chat_id = ?').run(chat);
    m.calls.length = 0;
    m.clock += 5 * MINUTE;
    const noticed = m.clock;
    await m.go();
    m.clock += 11 * MINUTE;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 2, lone: 0, waiting: 0, problems: [] });
    for (const words of ['the first words', 'words in the middle', 'the last words', 'subject', 'added.jpg', 'taken back later', 'edited before', PERSON]) expect(m.items().some((c) => c.body.includes(words)), words).toBe(false);
    const versions = a.versions(own.guid);
    expect(versions.map((i) => [i.kind, i.text])).toEqual([['message', 'the first words'], ['deletion', undefined]]);
    expect(versions[1]).toMatchObject({ title: 'This message was removed from its conversation on the device.', sentAt: new Date(noticed).toISOString(), recipients: [], extra: { takenOutAt: new Date(noticed).toISOString(), firstSentAt: T(1).toISOString() } });
    expect(versions[1].files.filter((f) => f.role === 'attachment')).toEqual([]);
    expect(a.versions(back.guid).map((i) => [i.kind, i.text, i.title])).toEqual([['message', 'taken back later', 'a second subject'], ['deletion', undefined, 'This message was taken back by its sender.']]);
    expect(await mark(own.guid)).toEqual({ deleted: true, back: false });
    await nobodyLeftOut(m);
  });
});

describe('what the archive has of a message, when the list of numbers changes', () => {
  /** A Mac whose archive has one message with a person, and a way to leave that person out and to take that back. */
  const withPerson = async (name: string, PERSON: string) => {
    const m = await mac(name);
    await nobodyLeftOut(m);
    const chat = m.db.chat({ members: [m.db.handle(PERSON)], identifier: PERSON });
    const leaveOut = async (out: boolean): Promise<void> => {
      expect((await a.owner('PUT', `/api/devices/${m.device}/left-out`, { number: PERSON, out, older: !out })).status).toBe(200);
      m.clock += 5 * MINUTE;
    };
    return { m, chat, leaveOut };
  };

  it('a deleted message that was recovered while its number was left out is there again afterwards', async () => {
    const { m, chat, leaveOut } = await withPerson('recovered-left-out', '+12025550161');
    const x = m.db.message({ text: 'deleted, left out, recovered', mine: true, chat, at: T(1) });
    expect(await m.go()).toMatchObject({ stored: 1 });
    m.db.delete(x.rowid, T(2));
    m.clock += 11 * MINUTE;
    await m.go();
    m.clock += 11 * MINUTE;
    await m.go();
    expect(await mark(x.guid)).toEqual({ deleted: true, back: false });

    await leaveOut(true);
    m.db.db.prepare('DELETE FROM chat_recoverable_message_join WHERE message_id = ?').run(x.rowid);
    m.db.db.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)').run(chat, x.rowid);
    m.calls.length = 0;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 0, known: 0, leftOut: 1 });
    expect(m.items()).toEqual([]);
    expect(m.state.rowOf('mac', x.rowid)).toMatchObject({ flag: 'left', gone: true });

    await leaveOut(false);
    expect(await m.go()).toMatchObject({ ended: 'done', known: 1, leftOut: 0, waiting: 0 });
    expect(await mark(x.guid)).toEqual({ deleted: false, back: true });
    expect(m.state.rowOf('mac', x.rowid)).toMatchObject({ flag: 'ok', chat: true, gone: false });
  });

  it('a message that was edited and deleted while its number was left out is said to be gone afterwards, not only edited', async () => {
    const { m, chat, leaveOut } = await withPerson('purged-left-out', '+12025550162');
    const x = m.db.message({ text: 'as the archive has it', mine: true, chat, at: T(1) });
    expect(await m.go()).toMatchObject({ stored: 1 });
    await leaveOut(true);
    m.db.edit(x.rowid, [{ text: 'as the archive has it', at: T(1) }, { text: 'edited while left out', at: T(3) }]);
    expect(await m.go()).toMatchObject({ stored: 0, leftOut: 1 });
    m.db.db.prepare('DELETE FROM chat_message_join WHERE chat_id = ?').run(chat);
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 0, leftOut: 1 });

    await leaveOut(false);
    await m.go();
    m.clock += 11 * MINUTE;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 1, waiting: 0 });
    expect(a.versions(x.guid).at(-1)).toMatchObject({ kind: 'deletion' });
    expect(await mark(x.guid)).toEqual({ deleted: true, back: false });
  });

  it('a message that waits to be read afresh keeps what is known of it, also when the archive can\'t be reached and the message is not in the database for a while', async () => {
    const { m, chat, leaveOut } = await withPerson('afresh-later', '+12025550163');
    const x = m.db.message({ text: 'read afresh later', mine: true, chat, at: T(1) });
    await m.go();
    await leaveOut(true);
    m.db.edit(x.rowid, [{ text: 'read afresh later', at: T(1) }, { text: 'edited', at: T(3) }]);
    expect(await m.go()).toMatchObject({ leftOut: 1 });
    await leaveOut(false);
    m.answer = (call) => (call.ids.length ? Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })) : undefined);
    expect(await m.go()).toMatchObject({ ended: 'offline', stored: 0 });
    expect(m.state.rowOf('mac', x.rowid)).toMatchObject({ flag: 'again', chat: true });
    m.answer = undefined;
    m.db.db.exec('PRAGMA foreign_keys = OFF');
    m.db.db.prepare('UPDATE message SET ROWID = 900 WHERE ROWID = ?').run(x.rowid);
    await m.go();
    expect(m.state.rowOf('mac', x.rowid)).toMatchObject({ flag: 'again', chat: true });
  });

  it('a message the archive never had is forgotten whole', async () => {
    const m = await mac('never-had');
    m.state.mark('mac', 1, 'a stamp', 'left', m.clock);
    m.state.mark('mac', 2, 'a stamp', 'left', m.clock, { chat: true, files: 2 });
    m.state.mark('mac', 3, 'a stamp', 'left', m.clock, { gone: true });
    m.state.mark('mac', 4, 'a stamp', 'ok', m.clock, { chat: true });
    expect(m.state.forget('mac', 'left')).toBe(3);
    expect(m.state.rowOf('mac', 1)).toBeUndefined();
    expect(m.state.rowOf('mac', 2)).toEqual({ stamp: '', flag: 'again', at: 0, files: 0, chat: true, gone: false });
    expect(m.state.rowOf('mac', 3)).toMatchObject({ stamp: '', flag: 'again', chat: false, gone: true });
    expect(m.state.rowOf('mac', 4)).toMatchObject({ stamp: 'a stamp', flag: 'ok' });
    // For another archive nothing is kept.
    expect(m.state.forget('mac')).toBe(3);
    expect(m.state.marks('mac').size).toBe(0);
  });

  it('a message whose new words the archive refused, and that then lost its conversation, is said to be gone', async () => {
    const { m, chat } = await withPerson('refused-then-gone', '+12025550164');
    const x = m.db.message({ text: 'taken at first', mine: true, chat, at: T(1) });
    expect(await m.go()).toMatchObject({ stored: 1 });
    m.db.edit(x.rowid, [{ text: 'taken at first', at: T(1) }, { text: 'refused', at: T(3) }]);
    m.answer = async (call) => (call.ids.length ? new Response('{}', { status: 413 }) : undefined);
    expect(await m.go()).toMatchObject({ refused: 1 });
    // It is noted against the message, and what the archive had of it before stays known.
    expect(m.state.rowOf('mac', x.rowid)).toMatchObject({ flag: 'refused', chat: true, gone: false });
    m.answer = undefined;
    m.db.db.prepare('DELETE FROM chat_message_join WHERE message_id = ?').run(x.rowid);
    await m.go();
    m.clock += 11 * MINUTE;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 1, waiting: 0 });
    expect(a.versions(x.guid).at(-1)).toMatchObject({ kind: 'deletion' });
    expect(await mark(x.guid)).toEqual({ deleted: true, back: false });
  });
});

describe('a message that names nobody, while a number is left out', () => {
  it('is not sent with new words either, when the archive has it and its conversation is still there', async () => {
    const m = await mac('nobody-edited');
    await nobodyLeftOut(m);
    // The conversation has no list of members, and its name says nothing about anybody.
    const chat = m.db.chat({ members: [], identifier: 'chat100000000000000011' });
    const x = m.db.message({ text: 'to nobody in particular', mine: true, chat, at: T(1) });
    expect(await m.go()).toMatchObject({ stored: 1 });
    expect((await a.owner('PUT', `/api/devices/${m.device}/left-out`, { number: '+12025550165', out: true })).status).toBe(200);
    m.db.edit(x.rowid, [{ text: 'to nobody in particular', at: T(1) }, { text: 'with new words', at: T(3) }]);
    m.calls.length = 0;
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 0, known: 0, lone: 1, waiting: 0 });
    expect(m.items()).toEqual([]);
    expect(m.calls.some((c) => c.body.includes('with new words'))).toBe(false);
    expect(a.versions(x.guid).map((i) => [i.kind, i.text])).toEqual([['message', 'to nobody in particular']]);
    await nobodyLeftOut(m);
  });

  it('is left out by the name of its conversation when that has no list of members', async () => {
    const m = await mac('no-members');
    const PERSON = '+12025550158';
    expect((await a.owner('PUT', `/api/devices/${m.device}/left-out`, { number: PERSON, out: true })).status).toBe(200);
    const own = m.db.message({ text: 'to a person who is left out', mine: true, chat: m.db.chat({ members: [], identifier: PERSON }), at: T(1) });
    expect(await m.go()).toMatchObject({ stored: 0, leftOut: 1, lone: 0 });
    expect(m.items()).toEqual([]);
    expect(a.versions(own.guid)).toEqual([]);
    await nobodyLeftOut(m);
  });

  it('is not sent when it came in without a sender, also after its conversation went away and the list of numbers changed', async () => {
    const m = await mac('no-sender');
    const PERSON = '+12025550159';
    const chat = m.db.chat({ members: [m.db.handle(PERSON)], identifier: PERSON });
    expect((await a.owner('PUT', `/api/devices/${m.device}/left-out`, { number: PERSON, out: true })).status).toBe(200);
    const x = m.db.message({ text: 'from nobody, as the row has it', chat, at: T(1) });
    expect(await m.go()).toMatchObject({ stored: 0, leftOut: 1 });
    m.db.db.prepare('DELETE FROM chat_message_join WHERE chat_id = ?').run(chat);
    expect((await a.owner('PUT', `/api/devices/${m.device}/left-out`, { number: '+12025550160', out: true })).status).toBe(200);
    await m.go();
    m.clock += 11 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 0, lone: 1, waiting: 0 });
    expect(m.items()).toEqual([]);
    expect(a.versions(x.guid)).toEqual([]);
    await nobodyLeftOut(m);
  });
});

describe('an own message without a conversation, when the conversation comes late', () => {
  it('goes by the conversation then: left out with a person who is left out, sent with anybody else', async () => {
    const m = await mac('lone-then-linked');
    const OUT = '+12025550156';
    expect((await a.owner('PUT', `/api/devices/${m.device}/left-out`, { number: OUT, out: true })).status).toBe(200);
    const forOut = m.db.message({ text: 'for the person who is left out, linked late', mine: true, at: T(1) });
    const forMaya = m.db.message({ text: 'for Maya, linked late', mine: true, at: T(2) });
    await m.go();
    m.clock += 11 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 0, lone: 2 });

    const out = m.db.handle(OUT);
    const link = m.db.db.prepare('INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)');
    link.run(m.db.chat({ members: [out], identifier: OUT }), forOut.rowid, m.db.time(T(1)));
    link.run(withMaya(m).chat, forMaya.rowid, m.db.time(T(2)));
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 1, leftOut: 1, lone: 0, waiting: 0, problems: [] });
    expect([m.flag(forOut.rowid), m.flag(forMaya.rowid)]).toEqual(['left', 'ok']);
    expect(a.versions(forOut.guid)).toEqual([]);
    expect(a.versions(forMaya.guid).map((i) => i.text)).toEqual(['for Maya, linked late']);
    await nobodyLeftOut(m);
  });
});

describe('rows that the database can\'t give', () => {
  /** The source of a Mac whose database fails on some rows, with the number SQLite gives the fault. It notes the order of reading. */
  const failing = (m: Mac, bad: ReadonlySet<number>, errcode: number, order: number[] = []): Source => ({
    id: m.source.id,
    signature: m.source.signature,
    async open() {
      const o = await m.source.open();
      const read = o.messages.read.bind(o.messages);
      o.messages.read = (rowid, more) => {
        order.push(rowid);
        if (bad.has(rowid)) throw Object.assign(new Error(errcode === 11 ? 'database disk image is malformed' : 'disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode });
        return read(rowid, more);
      };
      return o;
    },
  });

  it('sets rows aside at once that SQLite calls damaged, sends the message behind them at the same look, and tries them a day later after what is new', async () => {
    const m = await mac('damaged-rows');
    const { handle, chat } = withMaya(m);
    const bad = new Set<number>();
    for (let i = 0; i < 14; i++) bad.add(m.db.message({ text: `on a damaged page ${i}`, from: handle, chat, at: T(i) }).rowid);
    const good = m.db.message({ text: 'behind fourteen damaged rows', from: handle, chat, at: T(20) });
    const order: number[] = [];
    const source = failing(m, bad, 11, order);
    const first = await m.go({ sources: [source] });
    expect(first).toMatchObject({ ended: 'done', stored: 1, unread: 14, waiting: 0, toDo: [] });
    expect(first.problems).toEqual(['14 messages were in a state the helper could not read. It tries again once a day, and after each update of the helper.']);
    expect(a.versions(good.guid)).toHaveLength(1);

    const next = m.db.message({ text: 'written the day after', from: handle, chat, at: T(60) });
    m.clock += DAY + MINUTE;
    order.length = 0;
    expect(await m.go({ sources: [source] })).toMatchObject({ ended: 'done', stored: 1, unread: 14, waiting: 0 });
    expect(order[0]).toBe(next.rowid);
    expect(order).toHaveLength(15);
    expect(a.versions(next.guid)).toHaveLength(1);
  });

  it('gives a row that was set aside one try a day, and does not stop the reading for it a second time', async () => {
    const m = await mac('set-aside-once');
    const { handle, chat } = withMaya(m);
    const rows = Array.from({ length: 3 }, (_, i) => m.db.message({ text: `disk fault ${i}`, from: handle, chat, at: T(i) }));
    const source = failing(m, new Set([rows[1].rowid]), 10);
    // A fault of the disk says nothing about the message: it stops the reading, look after look, until the fifth.
    for (let look = 1; look <= 4; look++) {
      expect(await m.go({ sources: [source] }), `look ${look}`).toMatchObject({ unread: 0, waiting: 2 });
      m.clock += 5 * MINUTE;
    }
    expect(await m.go({ sources: [source] })).toMatchObject({ stored: 1, unread: 1, waiting: 0 });
    expect(m.flag(rows[1].rowid)).toBe('unread');

    const next = m.db.message({ text: 'written the day after the disk fault', from: handle, chat, at: T(60) });
    m.clock += DAY + MINUTE;
    const later = await m.go({ sources: [source] });
    expect(later).toMatchObject({ ended: 'done', stored: 1, unread: 1, waiting: 0 });
    expect(later.problems).toEqual(['1 message was in a state the helper could not read. It tries again once a day, and after each update of the helper.']);
    expect(a.versions(next.guid)).toHaveLength(1);
    expect(m.state.get('stuck:mac')).toBeUndefined();
  });
});

describe('messages the archive answers "failed" to at every look', () => {
  it('hold up neither a second iPhone nor the later looks: after a day they are set aside and tried once a day', async () => {
    const m = await mac('always-failed');
    const second = await mac('always-failed-second');
    const { handle, chat } = withMaya(m);
    const w = withMaya(second);
    const bad = [0, 1, 2].map((i) => m.db.message({ text: `the archive can't take this ${i}`, from: handle, chat, at: T(i) }));
    const ids = new Set(bad.map((x) => x.guid));
    const other = second.db.message({ text: 'from the second iPhone', from: w.handle, chat: w.chat, at: T(9) });
    let unwell = true;
    m.answer = async (call) => (unwell && call.ids.length > 0 && call.ids.every((id) => ids.has(id)) ? Response.json({ results: call.ids.map((id) => ({ id, result: 'failed' })) }) : undefined);
    const sources: Source[] = [m.source, { id: 'second', signature: () => second.source.signature(), open: () => second.source.open() }];

    // The second source is read in the same look, although the archive took nothing from the first.
    const first = await m.go({ sources });
    expect(first).toMatchObject({ ended: 'done', stored: 1, refused: 0, waiting: 3, problems: [] });
    expect(a.versions(other.guid)).toHaveLength(1);
    for (let look = 0; look < 6; look++) {
      m.clock += 30 * MINUTE;
      expect(await m.go({ sources }), `look ${look}`).toMatchObject({ refused: 0, waiting: 3 });
    }
    expect(bad.map((x) => m.flag(x.rowid))).toEqual([undefined, undefined, undefined]);

    // A day of it: the three are set aside, and the look ends as one in which the archive works.
    m.clock += DAY;
    const aside = await m.go({ sources });
    expect(aside).toMatchObject({ ended: 'done', refused: 3, waiting: 0, toDo: [] });
    expect(aside.problems).toEqual(['3 messages were not taken by the archive. The helper sends them again once a day.']);
    expect(bad.map((x) => m.flag(x.rowid))).toEqual(['refused', 'refused', 'refused']);

    // Later the same day nothing is sent. A day later each is tried once, and set aside again at once.
    m.calls.length = 0;
    m.clock += 3 * 3_600_000;
    expect(await m.go({ sources })).toMatchObject({ ended: 'done', refused: 0 });
    expect(m.items()).toHaveLength(0);
    m.clock += DAY;
    expect(await m.go({ sources })).toMatchObject({ ended: 'done', refused: 3, waiting: 0 });
    m.clock += 30 * MINUTE;
    m.calls.length = 0;
    expect(await m.go({ sources })).toMatchObject({ ended: 'done', refused: 0, waiting: 0 });
    expect(m.items()).toHaveLength(0);

    unwell = false;
    m.clock += DAY;
    expect(await m.go({ sources })).toMatchObject({ ended: 'done', stored: 3, refused: 0, waiting: 0, problems: [] });
    const kept = a.kept().map((i) => i.sourceId);
    expect(bad.map((x) => kept.filter((id) => id === x.guid).length)).toEqual([1, 1, 1]);
  }, 60_000);
});

describe('words that are edited back to what they were', () => {
  it('are a state of their own in the archive, after the two before them', async () => {
    const m = await mac('edited-back');
    const { handle, chat } = withMaya(m);
    const x = m.db.message({ text: 'meet at 5', from: handle, chat, at: T(1) });
    expect(await m.go()).toMatchObject({ stored: 1 });
    m.db.edit(x.rowid, [{ text: 'meet at 5', at: T(1) }, { text: 'meet at 6', at: T(2) }]);
    m.clock += 30 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 1 });
    m.db.edit(x.rowid, [{ text: 'meet at 5', at: T(1) }, { text: 'meet at 6', at: T(2) }, { text: 'meet at 5', at: T(3) }]);
    m.clock += 30 * MINUTE;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 1, waiting: 0, problems: [] });
    const versions = a.versions(x.guid);
    expect(versions.map((i) => [i.versionNumber, i.kind, i.text])).toEqual([
      [1, 'message', 'meet at 5'],
      [2, 'edit', 'meet at 6'],
      [3, 'edit', 'meet at 5'],
    ]);
    expect(versions[2].extra).toMatchObject({ editedAt: T(3).toISOString() });
    // The archive knows all three now: nothing is sent again.
    m.calls.length = 0;
    m.clock += 30 * MINUTE;
    await m.go();
    expect(m.calls.map((c) => c.what)).toEqual(['GET /device/v1/settings']);
  });

  it('reach the archive as three states also when the helper sees the message only after both edits', async () => {
    const m = await mac('edited-back-unseen');
    const { handle, chat } = withMaya(m);
    const x = m.db.message({ text: 'the first words', from: handle, chat, at: T(1) });
    m.db.edit(x.rowid, [{ text: 'the first words', at: T(1) }, { text: 'other words', at: T(2) }, { text: 'the first words', at: T(3) }]);
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 1, waiting: 0 });
    expect(a.versions(x.guid).map((i) => [i.versionNumber, i.kind, i.text])).toEqual([
      [1, 'message', 'the first words'],
      [2, 'edit', 'other words'],
      [3, 'edit', 'the first words'],
    ]);
    // The notes are lost: every state is asked again, and the archive knows each of them.
    m.state.forget('mac');
    m.state.set('done:mac', undefined);
    m.clock += 5 * MINUTE;
    expect(await m.go()).toMatchObject({ stored: 0, known: 1 });
    expect(a.versions(x.guid)).toHaveLength(3);
  });
});

describe('words that go back and forth', () => {
  it('are each a state of their own, seen one by one, also when Apple notes the time of an edit in two places a little apart', async () => {
    const m = await mac('back-and-forth');
    const { handle, chat } = withMaya(m);
    const x = m.db.message({ text: 'five', from: handle, chat, at: T(1) });
    expect(await m.go()).toMatchObject({ stored: 1 });
    const states = [{ text: 'five', at: T(1) }];
    for (const [n, words] of ['six', 'seven', 'six', 'seven'].entries()) {
      states.push({ text: words, at: T(n + 2) });
      m.db.edit(x.rowid, states);
      m.db.db.prepare('UPDATE message SET date_edited = ? WHERE ROWID = ?').run(m.db.time(new Date(T(n + 2).getTime() + 2000)), x.rowid);
      m.clock += 5 * MINUTE;
      expect(await m.go(), `edit ${n + 1}`).toMatchObject({ ended: 'done', stored: 1, waiting: 0 });
    }
    expect(a.versions(x.guid).map((i) => [i.versionNumber, i.kind, i.text])).toEqual([[1, 'message', 'five'], [2, 'edit', 'six'], [3, 'edit', 'seven'], [4, 'edit', 'six'], [5, 'edit', 'seven']]);
  });
});

describe('a deleted message whose picture is gone', () => {
  it('is kept as deleted, and nobody is told that a picture is missing: the archive has it from before', async () => {
    const m = await mac('deleted-with-picture');
    const { handle, chat } = withMaya(m);
    const x = m.db.message({ text: 'with a picture, deleted later', from: handle, chat, at: T(1) });
    const picture = randomBytes(50_000);
    m.picture(x.rowid, 'seen.jpg', picture);
    expect(await m.go()).toMatchObject({ stored: 1, withoutFile: 0 });
    m.db.delete(x.rowid, T(3));
    rmSync(path.join(m.home, 'Library', 'Messages', 'Attachments', String(x.rowid), 'seen.jpg'));
    m.clock += 30 * MINUTE;
    expect(await m.go()).toMatchObject({ ended: 'done', stored: 1, withoutFile: 0, waiting: 0, problems: [] });
    expect(m.flag(x.rowid)).toBe('ok');
    const versions = a.versions(x.guid);
    expect(versions.map((i) => i.kind)).toEqual(['message', 'deletion']);
    expect(a.fileOf(versions[0], 'seen.jpg').equals(picture)).toBe(true);
  });
});

describe('an archive that forgets an uploaded file after each request', () => {
  it('still gets every message of one picture: the helper sends the picture again for as long as that gets a message through', async () => {
    const m = await mac('one-by-one');
    const picture = randomBytes(120_000);
    const rows = Array.from({ length: 5 }, (_, i) => {
      const handle = m.db.handle(`+1202555017${i}`);
      const x = m.db.message({ text: `one picture for five ${i}`, mine: true, chat: m.db.chat({ members: [handle], identifier: `+1202555017${i}` }), at: T(i) });
      m.picture(x.rowid, 'IMG.jpg', picture);
      return x;
    });
    // Every message of a list reaches the archive in a request of its own. So the uploaded picture is there for the
    // first message that names it, and gone for the next: the archive keeps an upload only until its request is through.
    const single = new Archive(m.connection);
    m.answer = async (call) => {
      if (!call.what.endsWith('/items')) return undefined;
      const { items } = JSON.parse(call.body) as { items: Parameters<Archive['items']>[0] };
      const results = [];
      let settings;
      for (const item of items) {
        const one = await single.items([item]);
        results.push(...one.results);
        settings = one.settings;
      }
      return Response.json({ results, settings });
    };
    const r = await m.go();
    expect(r).toMatchObject({ ended: 'done', stored: 5, refused: 0, waiting: 0, problems: [] });
    const kept = a.kept();
    for (const x of rows) expect(kept.filter((i) => i.sourceId === x.guid).map((i) => i.files.filter((f) => f.role === 'attachment').map((f) => [f.name, f.size])), x.guid).toEqual([[['IMG.jpg', picture.length]]]);
    expect(a.fileOf(kept.find((i) => i.sourceId === rows[4].guid)!, 'IMG.jpg').equals(picture)).toBe(true);
    // The picture went up once for each message.
    expect(m.calls.filter((c) => c.what === 'POST /device/v1/files')).toHaveLength(5);
  }, 60_000);
});

describe('a disk that is full', () => {
  it('is told to the person at once, and the messages are sent when there is room again', async () => {
    const m = await mac('disk-full');
    const { handle, chat } = withMaya(m);
    const made = m.db.message({ text: 'waits for room on the disk', from: handle, chat, at: T(1) });
    let full = true;
    const source: Source = {
      id: m.source.id,
      signature: () => m.source.signature(),
      async open() {
        // As the system says it when the copy of a database can't be written.
        if (full) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -4055, syscall: 'write' });
        return m.source.open();
      },
    };
    const told = 'The disk of this computer is full, so the helper can\'t read Apple\'s messages. Make some room on it.';
    const first = await m.go({ sources: [source] });
    expect(first).toMatchObject({ ended: 'done', stored: 0, codes: ['no-space'], notRead: ['mac'] });
    expect(first.problems).toEqual([told]);
    expect(first.toDo).toEqual([told]);
    full = false;
    m.clock += 5 * MINUTE;
    expect(await m.go({ sources: [source] })).toMatchObject({ ended: 'done', stored: 1, codes: [], notRead: [], problems: [], toDo: [] });
    expect(a.versions(made.guid)).toHaveLength(1);
  });
});

describe('a disk that is full in the middle of the reading', () => {
  it('is told to the person at once', async () => {
    const m = await mac('disk-full-later');
    const { handle, chat } = withMaya(m);
    m.db.message({ text: 'behind a disk without room', from: handle, chat, at: T(1) });
    const source: Source = {
      id: m.source.id,
      signature: () => m.source.signature(),
      async open() {
        const o = await m.source.open();
        // SQLite's own word for it, when it finds no room for what it has to put in order.
        o.messages.stamps = () => {
          throw Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
        };
        return o;
      },
    };
    const told = 'The disk of this computer is full, so the helper can\'t read Apple\'s messages. Make some room on it.';
    expect(await m.go({ sources: [source] })).toMatchObject({ ended: 'done', stored: 0, codes: ['no-space'], notRead: ['mac'], problems: [told], toDo: [told] });
  });
});

describe('a source that can\'t be read, and a computer that was off in between', () => {
  it('is told only when a day has passed and more than two looks have failed', async () => {
    const m = await mac('off-for-a-weekend');
    let bad = true;
    const source: Source = { id: m.source.id, says: m.source.says, signature: () => m.source.signature(), open: () => (bad ? Promise.reject(new SourceProblem('busy', '')) : m.source.open()) };
    const look = () => m.go({ sources: [source] });
    expect(await look()).toMatchObject({ toDo: [], notRead: ['mac'] });
    m.clock += 3 * DAY;
    // The first look after the weekend: one more that failed says little.
    expect(await look()).toMatchObject({ toDo: [], notRead: ['mac'] });
    m.clock += 5 * MINUTE;
    expect((await look()).toDo).toEqual(['The helper has not been able to read the messages of this Mac for more than a day. Restart the Mac. If it stays so, install the newest Archive Suite Helper.']);
    // A good look ends it, and the count begins anew.
    bad = false;
    m.db.message({ text: 'after the weekend', from: m.db.handle(MAYA), at: T(1) });
    expect(await look()).toMatchObject({ toDo: [], notRead: [] });
    bad = true;
    m.db.message({ text: 'one more', from: 1, at: T(2) });
    for (const wait of [0, 2 * DAY]) {
      m.clock += wait;
      expect(await look()).toMatchObject({ toDo: [], notRead: ['mac'] });
    }
  });
});
