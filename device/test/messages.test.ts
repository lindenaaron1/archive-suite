/** Every kind of message, read from a made-up database with the tables of a recent system and of an older one. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isLeftOut as coreRule } from '../../core/devices.js';
import { isLeftOut, Messages, NotMessages, Unreadable, type Draft } from '../src/messages.js';
import { attributedBody, MadeUpMessages } from './make-db.js';
import { writePlist } from './make-plist.js';
import { DOCTOR, MAYA, NOAH, OWN, PRIYA, story, type Story } from './story.js';

const folder = mkdtempSync(path.join(tmpdir(), 'archive-helper-messages-'));
let s: Story;
let m: Messages;
const one = (name: string): Draft => {
  const d = m.read(s.ids[name].rowid);
  expect(d, name).toHaveLength(1);
  return d[0];
};

beforeAll(() => {
  s = story(path.join(folder, 'chat.db'), { where: 'mac' });
  m = new Messages(s.db.db);
});
afterAll(() => {
  s.db.close();
  rmSync(folder, { recursive: true, force: true });
});

describe('messages of a recent system', () => {
  it('reads a text message received and one sent, with both people and the time', () => {
    expect(one('oldText').item).toMatchObject({
      id: s.ids.oldText.guid,
      kind: 'message',
      account: OWN,
      from: { address: MAYA },
      to: [{ address: OWN }],
      direction: 'in',
      sentAt: '2021-03-06T15:04:05.000Z',
      conversation: { id: `SMS;-;${MAYA}` },
      text: 'Are we still on for Saturday?',
      extra: { service: 'SMS' },
    });
    expect(one('oldAnswer').item).toMatchObject({ from: { address: OWN }, to: [{ address: MAYA }], direction: 'out', text: 'Yes, ten at the trailhead.', extra: { service: 'SMS' } });
    expect(one('oldText').files).toEqual([]);
  });

  it('reads the words out of attributedBody where the text column is empty', () => {
    expect(one('bodyOnly').item).toMatchObject({ text: 'Bring the blue thermos, please.', direction: 'in', sentAt: '2026-02-02T09:00:00.000Z', extra: { service: 'iMessage' } });
    expect(one('sent').item).toMatchObject({ text: 'Will do. See you at ten.', direction: 'out', from: { address: OWN }, to: [{ address: MAYA }] });
    const long = one('long').item.text!;
    expect(long.startsWith('Größe und Gewicht stimmen 🎒. The list for the trip is long.')).toBe(true);
    expect(long.endsWith('Ende.')).toBe(true);
    expect(Buffer.byteLength(long)).toBeGreaterThan(300);
  });

  it('reads iMessage, SMS, MMS and RCS, and an Apple Account that is an e-mail address', () => {
    expect(one('mms').item).toMatchObject({ title: 'Parking', text: 'Map of the car park', extra: { service: 'MMS' } });
    expect(one('mms').files).toEqual([{ path: '~/Library/Messages/Attachments/c3/03/AT-0003/map.png', name: 'map.png', type: 'image/png', bytes: 900 }]);
    expect(one('rcs').item).toMatchObject({ from: { address: NOAH }, text: 'Running five minutes late.', extra: { service: 'RCS' }, conversation: { id: `RCS;-;${NOAH}` } });
    expect(one('email').item).toMatchObject({ account: 'owner@example.com', from: { address: PRIYA }, to: [{ address: 'owner@example.com' }], extra: { service: 'iMessage' } });
  });

  it('reads pictures and files, and leaves the mark for their place out of the words', () => {
    const photo = one('photo');
    expect(photo.item.text).toBeUndefined();
    expect(photo.files).toEqual([{ path: '~/Library/Messages/Attachments/a1/01/AT-0001/IMG_0001.jpg', name: 'IMG_0001.jpg', type: 'image/jpeg', bytes: 2100 }]);
    expect(one('video').item.text).toBe('The view from the top');
    expect(one('video').files[0]).toMatchObject({ name: 'summit.mov', type: 'video/quicktime', bytes: 150_000 });
    expect(one('voice').item.extra).toMatchObject({ audioMessage: true });
    // A picture that is announced but not here yet has a name and no place.
    expect(one('late').files).toEqual([{ path: undefined, name: 'group-photo.heic', type: 'image/heic', bytes: 3000 }]);
  });

  it('reads a group: its name, everybody in it, replies, and what happened in it', () => {
    const chat = { id: 'iMessage;+;chat100000000000000001', name: 'Hiking club' };
    expect(one('groupIn').item).toMatchObject({ from: { address: NOAH }, to: [{ address: OWN }, { address: MAYA }], conversation: chat, extra: { group: true, service: 'iMessage' } });
    expect(one('groupOut').item).toMatchObject({ from: { address: OWN }, to: [{ address: MAYA }, { address: NOAH }], direction: 'out', conversation: chat, extra: { group: true } });
    expect(one('reply').item).toMatchObject({ text: 'And I bring the gas.', extra: { replyTo: s.ids.groupIn.guid, group: true } });
    expect(one('groupIn').item.extra).not.toHaveProperty('replyTo');
    expect(one('renamed').item).toMatchObject({ title: 'The conversation was named "Hiking club".', extra: { event: 'renamed' } });
    expect(one('renamed').item.text).toBeUndefined();
    expect(one('added').item).toMatchObject({ title: 'A person was added to the conversation.', extra: { event: 'member-added', person: MAYA } });
    expect(one('left').item).toMatchObject({ title: 'A person left the conversation.', extra: { event: 'left' } });
  });

  it('reads reactions: given, taken away again, and any emoji', () => {
    expect(one('loved').item).toMatchObject({ text: 'Loved “Will do. See you at ten.”', extra: { reaction: 'loved', reactionTo: s.ids.sent.guid } });
    expect(one('loved').item.extra).not.toHaveProperty('reactionRemoved');
    expect(one('unliked').item).toMatchObject({ direction: 'out', extra: { reaction: 'liked', reactionRemoved: true, reactionTo: s.ids.bodyOnly.guid } });
    expect(one('emoji').item).toMatchObject({ extra: { reaction: '🎉', reactionTo: s.ids.groupOut.guid, group: true } });
  });

  it('gives an edited message with its earlier words, each as a state of the same message', () => {
    const states = m.read(s.ids.edited.rowid);
    expect(states.map((d) => d.item.text)).toEqual(['Meet at nine.', 'Meet at ten.', 'Meet at ten, at the trailhead.']);
    expect(new Set(states.map((d) => d.item.id))).toEqual(new Set([s.ids.edited.guid]));
    expect(states.map((d) => d.item.sentAt)).toEqual(Array(3).fill('2026-02-08T07:00:00.000Z'));
    expect(states[0].item.extra).toMatchObject({ earlierState: true });
    expect(states[0].item.extra).not.toHaveProperty('editedAt');
    expect(states[2].item.extra).toMatchObject({ editedAt: '2026-02-08T07:02:00.000Z' });
    expect(states[2].item.extra).not.toHaveProperty('earlierState');
    // The whole record with all the earlier words goes along with the present state.
    const original = JSON.parse(states[2].item.original!) as { history: Array<{ text: string; at: string }>; message: { guid: string } };
    expect(original.history.map((h) => h.text)).toEqual(['Meet at nine.', 'Meet at ten.', 'Meet at ten, at the trailhead.']);
    expect(original.history[1].at).toBe('2026-02-08T07:01:00.000Z');
    expect(original.message.guid).toBe(s.ids.edited.guid);
  });

  it('gives a message that was taken back as a deletion, with the time it was sent', () => {
    expect(one('unsent').item).toMatchObject({
      id: s.ids.unsent.guid,
      kind: 'deletion',
      sentAt: '2026-02-08T13:01:00.000Z',
      title: 'This message was taken back by its sender.',
      from: { address: MAYA },
      extra: { unsentAt: '2026-02-08T13:01:00.000Z', firstSentAt: '2026-02-08T13:00:00.000Z' },
    });
    expect(one('unsent').item.text).toBeUndefined();
  });

  it('gives a message in "Recently Deleted" as a deletion that still has its words and its conversation', () => {
    expect(one('deleted').item).toMatchObject({
      kind: 'deletion',
      sentAt: '2026-02-10T09:00:00.000Z',
      title: 'This message was deleted on the device.',
      text: 'The code for the gate is 4412.',
      conversation: { id: `iMessage;-;${MAYA}` },
      to: [{ address: MAYA }],
      extra: { deletedAt: '2026-02-10T09:00:00.000Z', firstSentAt: '2026-02-09T09:00:00.000Z' },
    });
  });

  it('sends along the whole row as the original record, with large bytes only as their fingerprint', () => {
    const original = JSON.parse(one('photo').item.original!) as { message: Record<string, unknown>; handle: string; chat: Record<string, unknown>; members: string[]; attachments: Array<Record<string, unknown>> };
    expect(original.message).toMatchObject({ guid: s.ids.photo.guid, is_from_me: 0, service: 'iMessage', cache_has_attachments: 1 });
    expect(typeof original.message.date).toBe('string');
    expect((original.message.attributedBody as { base64: string }).base64.length).toBeGreaterThan(100);
    expect(original).toMatchObject({ handle: MAYA, members: [MAYA], chat: { chat_identifier: MAYA, style: 45 }, attachments: [{ transfer_name: 'IMG_0001.jpg', total_bytes: 2100 }] });
    const big = s.db.message({ body: 'x', at: new Date('2026-02-20T00:00:00Z'), more: { payload_data: null } });
    s.db.db.prepare('UPDATE message SET payload_data = zeroblob(70000) WHERE ROWID = ?').run(big.rowid);
    const kept = (JSON.parse(m.read(big.rowid)[0].item.original!) as { message: { payload_data: { bytes: number; sha256: string } } }).message.payload_data;
    expect(kept.bytes).toBe(70000);
    expect(kept.sha256).toMatch(/^[0-9a-f]{64}$/);
    s.db.db.prepare('DELETE FROM message WHERE ROWID = ?').run(big.rowid);
  });

  it('gives every message a mark that changes when the message does, and only then', () => {
    const before = new Map(m.stamps());
    expect(before.size).toBe(m.count());
    expect([...before.keys()]).toEqual([...before.keys()].sort((a, b) => a - b));
    expect(new Map(m.stamps())).toEqual(before);

    const plain = s.db.message({ body: 'Meet at the gate.', mine: true, at: new Date('2026-02-21T00:00:00Z') });
    const gone = s.db.message({ body: 'Never mind.', from: 1, chat: 1, at: new Date('2026-02-21T00:01:00Z') });
    const trashed = s.db.message({ body: 'Old plan.', from: 1, chat: 1, at: new Date('2026-02-21T00:02:00Z') });
    const start = new Map(m.stamps());
    s.db.edit(plain.rowid, [{ text: 'Meet at the gate.', at: new Date('2026-02-21T00:00:00Z') }, { text: 'Meet at the gate at 9.', at: new Date('2026-02-21T00:05:00Z') }]);
    s.db.takeBack(gone.rowid, new Date('2026-02-21T00:01:30Z'));
    s.db.delete(trashed.rowid, new Date('2026-02-22T00:00:00Z'));
    s.db.arrived(s.late.attachment, `~/${s.late.path}`);
    const after = new Map(m.stamps());
    const changed = [...after].filter(([id, stamp]) => start.get(id) !== stamp).map(([id]) => id);
    expect(changed.sort((a, b) => a - b)).toEqual([s.ids.late.rowid, plain.rowid, gone.rowid, trashed.rowid].sort((a, b) => a - b));
    for (const stamp of after.values()) expect(stamp).toMatch(/^[A-Za-z0-9_-]{12}$/);
  });

  it('gives nothing for a row that is gone, and refuses a database that is not of Messages', () => {
    expect(m.read(999_999)).toEqual([]);
    const other = new DatabaseSync(':memory:');
    other.exec('CREATE TABLE message (id INTEGER, body TEXT)');
    expect(() => new Messages(other)).toThrow(NotMessages);
    other.close();
  });
});

describe('a message that was taken back, the way systems really store it', () => {
  const day = (time: string) => new Date(`2026-03-01T${time}Z`);
  /** True if the row has a time in this column. */
  const filled = (rowid: number, name: string) => (s.db.db.prepare(`SELECT COALESCE(${name}, 0) != 0 AS v FROM message WHERE ROWID = ?`).get(rowid) as { v: number }).v === 1;

  it('knows it by the parts that the summary names, where Apple\'s own column for it stays at 0', () => {
    const x = s.db.message({ body: 'please forget this', from: 1, chat: 1, at: day('10:00:00') });
    s.db.takeBack(x.rowid, day('10:01:00'));
    expect(filled(x.rowid, 'date_retracted')).toBe(false);
    expect(filled(x.rowid, 'date_edited')).toBe(true);
    const d = m.read(x.rowid);
    expect(d).toHaveLength(1);
    expect(d[0].item).toMatchObject({ id: x.guid, kind: 'deletion', sentAt: '2026-03-01T10:01:00.000Z', title: 'This message was taken back by its sender.', extra: { unsentAt: '2026-03-01T10:01:00.000Z', firstSentAt: '2026-03-01T10:00:00.000Z' } });
    expect(d[0].item.text).toBeUndefined();
    expect(d[0].item.extra).not.toHaveProperty('editedAt');
    expect(d[0].item.extra).not.toHaveProperty('partsTakenBack');
  });

  it('knows it by the column as well, and by parts taken back in a summary that lists no parts', () => {
    const x = s.db.message({ body: 'not for you', from: 1, chat: 1, at: day('11:00:00') });
    s.db.takeBack(x.rowid, day('11:02:00'), { column: true });
    expect(filled(x.rowid, 'date_retracted')).toBe(true);
    expect(m.read(x.rowid)[0].item).toMatchObject({ kind: 'deletion', sentAt: '2026-03-01T11:02:00.000Z', extra: { unsentAt: '2026-03-01T11:02:00.000Z' } });

    const y = s.db.message({ body: 'nor this', from: 1, chat: 1, at: day('11:10:00') });
    s.db.db.prepare('UPDATE message SET text = NULL, attributedBody = NULL, date_edited = ?, date_retracted = 0, message_summary_info = ? WHERE ROWID = ?').run(s.db.time(day('11:11:00')), writePlist({ ust: true, rp: [0] }), y.rowid);
    expect(m.read(y.rowid)[0].item).toMatchObject({ kind: 'deletion', sentAt: '2026-03-01T11:11:00.000Z' });
  });

  it('takes a message of which only one part was taken back as an edit, and says how many parts went', () => {
    const x = s.db.message({ body: 'one two three four', mine: true, from: 1, chat: 1, at: day('12:00:00') });
    s.db.takeBackPart(x.rowid, day('12:03:00'), { parts: [3], of: 4, left: 'one two three' });
    const d = m.read(x.rowid);
    expect(d).toHaveLength(1);
    expect(d[0].item).toMatchObject({ kind: 'message', text: 'one two three', sentAt: '2026-03-01T12:00:00.000Z', extra: { editedAt: '2026-03-01T12:03:00.000Z', partsTakenBack: 1 } });
    expect(d[0].item.extra).not.toHaveProperty('unsentAt');
  });

  it('does not take an edit for a message taken back, although both empty nothing but set the same time', () => {
    // An edited message has words. One whose words are gone and whose summary names no part taken back is left as it is.
    const x = s.db.message({ body: 'only edited', from: 1, chat: 1, at: day('13:00:00') });
    s.db.db.prepare('UPDATE message SET text = NULL, attributedBody = NULL, date_edited = ? WHERE ROWID = ?').run(s.db.time(day('13:01:00')), x.rowid);
    expect(m.read(x.rowid)[0].item).toMatchObject({ kind: 'message', extra: { editedAt: '2026-03-01T13:01:00.000Z' } });
  });

  it('gives the words a message had before it was edited and then taken back, as far as the database still holds them', () => {
    const x = s.db.message({ body: 'first words', from: 1, chat: 1, at: day('14:00:00') });
    const states = [{ d: day('14:00:00').getTime() / 1000 - 978_307_200, t: attributedBody('first words') }, { d: day('14:01:00').getTime() / 1000 - 978_307_200, t: attributedBody('second words') }];
    s.db.db.prepare('UPDATE message SET text = NULL, attributedBody = NULL, date_edited = ?, date_retracted = 0, message_summary_info = ? WHERE ROWID = ?').run(s.db.time(day('14:02:00')), writePlist({ ust: true, ec: { 0: states }, otr: { 0: { lo: 0, le: 12 } }, rp: [0] }), x.rowid);
    const d = m.read(x.rowid);
    expect(d.map((e) => [e.item.kind, e.item.text])).toEqual([['message', 'first words'], ['message', 'second words'], ['deletion', undefined]]);
    expect(d[2].item.sentAt).toBe('2026-03-01T14:02:00.000Z');
  });
});

describe('the owner\'s own number', () => {
  const none = { destination_caller_id: null, account: null };

  it('takes an empty account as not named, and nothing from the conversation, which can change later', () => {
    const empty = s.db.message({ body: 'the account is only a letter', from: 1, chat: 1, at: new Date('2026-03-02T10:00:00Z'), more: { destination_caller_id: null, account: 'e:' } });
    expect(m.read(empty.rowid)[0].item).toMatchObject({ account: OWN, to: [{ address: OWN }] });
    const bare = s.db.message({ body: 'names no number of its own', from: 1, chat: 1, at: new Date('2026-03-02T10:01:00Z'), more: none });
    const before = m.read(bare.rowid)[0].item.account;
    expect(before).toBe(OWN);
    s.db.db.prepare('UPDATE chat SET last_addressed_handle = ?, account_login = ? WHERE ROWID = 1').run('someone@example.com', 'E:someone@example.com');
    expect(new Messages(s.db.db).read(bare.rowid)[0].item.account).toBe(before);
    s.db.db.prepare('UPDATE chat SET last_addressed_handle = ?, account_login = ? WHERE ROWID = 1').run(OWN, `E:${OWN}`);
  });

  it('keeps the number it once used, although most messages name another one later', () => {
    const file = path.join(folder, 'own.db');
    const db = new MadeUpMessages(file);
    try {
      const h = db.handle(MAYA);
      const chat = db.chat({ members: [h], identifier: MAYA });
      for (let i = 0; i < 3; i++) db.message({ text: `first ${i}`, from: h, chat, at: new Date(`2026-03-03T10:0${i}:00Z`), own: '+12025550100' });
      const bare = db.message({ text: 'names no number', from: h, chat, at: new Date('2026-03-03T10:05:00Z'), more: none });
      const first = new Messages(db.db);
      expect(first.fallback).toBeUndefined();
      expect(first.read(bare.rowid)[0].item.account).toBe('+12025550100');
      expect(first.fallback).toBe('+12025550100');

      for (let i = 0; i < 9; i++) db.message({ text: `then ${i}`, from: h, chat, at: new Date(`2026-03-03T11:0${i}:00Z`), own: '+12025550199' });
      // A reader that is told nothing would count again and take the other number.
      expect(new Messages(db.db).read(bare.rowid)[0].item.account).toBe('+12025550199');
      const later = new Messages(db.db);
      later.fallback = first.fallback;
      expect(later.read(bare.rowid)[0].item).toMatchObject({ account: '+12025550100', to: [{ address: '+12025550100' }] });
    } finally {
      db.close();
    }
  });
});

describe('what the reader can\'t make a message of', () => {
  it('says so when a body holds its words in a form it doesn\'t know, and keeps the body in the record', () => {
    const x = s.db.message({ body: 'words in a new form', from: 1, chat: 1, at: new Date('2026-03-04T10:00:00Z') });
    s.db.db.prepare('UPDATE message SET attributedBody = ? WHERE ROWID = ?').run(Buffer.from('bplist00 something new'), x.rowid);
    const [d] = m.read(x.rowid);
    expect(d.blank).toBe(true);
    expect(d.item.text).toBeUndefined();
    expect(d.item.extra).toMatchObject({ wordsNotRead: true });
    expect(Buffer.from((JSON.parse(d.item.original!) as { message: { attributedBody: { base64: string } } }).message.attributedBody.base64, 'base64').toString()).toBe('bplist00 something new');
    // A picture alone has a body without words too, but in the form the reader knows.
    expect(one('photo').blank).toBeUndefined();
    expect(one('photo').item.extra).not.toHaveProperty('wordsNotRead');
    expect(one('bodyOnly').blank).toBeUndefined();
  });

  it('refuses a row without Apple\'s name for the message, in place of calling it kept', () => {
    const x = s.db.message({ guid: '', body: 'no name', from: 1, chat: 1, at: new Date('2026-03-04T11:00:00Z') });
    expect(() => m.read(x.rowid)).toThrow(Unreadable);
    s.db.db.prepare('DELETE FROM message WHERE ROWID = ?').run(x.rowid);
  });
});

describe('a message and its conversation', () => {
  it('says when a message stands in no conversation, and marks it anew when it gets one', () => {
    const x = s.db.message({ body: 'to the club', from: 3, at: new Date('2026-03-05T10:00:00Z') });
    const before = new Map(m.stamps()).get(x.rowid);
    const [alone] = m.read(x.rowid);
    // Without its conversation it looks like a message between two people.
    expect(alone.loose).toBe(true);
    expect(alone.item).toMatchObject({ from: { address: NOAH }, to: [{ address: OWN }], conversation: { id: NOAH } });
    expect(alone.item.extra).not.toHaveProperty('group');

    const club = Number((s.db.db.prepare("SELECT ROWID AS id FROM chat WHERE display_name = 'Hiking club'").get() as { id: number }).id);
    s.db.db.prepare('INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, 0)').run(club, x.rowid);
    expect(new Map(m.stamps()).get(x.rowid)).not.toBe(before);
    const [joined] = m.read(x.rowid);
    expect(joined.loose).toBeUndefined();
    expect(joined.item).toMatchObject({ to: [{ address: OWN }, { address: MAYA }], conversation: { name: 'Hiking club' }, extra: { group: true } });
    expect(one('bodyOnly').loose).toBeUndefined();
    expect(one('deleted').loose).toBeUndefined();
  });

  it('gives a message that was taken out of its conversation as a deletion, when it is told that it stood in one', () => {
    const x = s.db.message({ body: 'out of the conversation', mine: true, from: 1, chat: 1, at: new Date('2026-03-05T11:00:00Z') });
    s.db.db.prepare('DELETE FROM chat_message_join WHERE message_id = ?').run(x.rowid);
    expect(m.read(x.rowid)[0]).toMatchObject({ loose: true, item: { kind: 'message', text: 'out of the conversation' } });
    const [gone] = m.read(x.rowid, { unlinkedAt: '2026-03-05T12:00:00.000Z' });
    expect(gone.item).toMatchObject({ id: x.guid, kind: 'deletion', sentAt: '2026-03-05T12:00:00.000Z', title: 'This message was removed from its conversation on the device.', text: 'out of the conversation', extra: { takenOutAt: '2026-03-05T12:00:00.000Z', firstSentAt: '2026-03-05T11:00:00.000Z' } });
    // A message that stands in its conversation is never taken for one that was removed.
    expect(m.read(s.ids.bodyOnly.rowid, { unlinkedAt: '2026-03-05T12:00:00.000Z' })[0].item.kind).toBe('message');
  });
});

describe('whom a message was with', () => {
  const at = new Date('2026-03-06T10:00:00Z');
  const unlink = (rowid: number) => s.db.db.prepare('DELETE FROM chat_message_join WHERE message_id = ?').run(rowid);
  const present = (rowid: number) => m.read(rowid).at(-1)!;

  it('is taken from the name of the conversation where its list of members is empty, but not from the name of a group', () => {
    const empty = s.db.chat({ members: [], identifier: DOCTOR });
    const own = present(s.db.message({ body: 'to the doctor', mine: true, chat: empty, at }).rowid);
    expect(own.item.to).toEqual([{ address: DOCTOR }]);
    expect(own.nobody).toBeUndefined();
    expect(isLeftOut(own.item, ['(202) 555-0133'])).toBe(true);
    // The record says what the database says: nobody is in the list.
    expect(JSON.parse(own.item.original!)).toMatchObject({ members: [], chat: { chat_identifier: DOCTOR } });
    const group = present(s.db.message({ body: 'to a group', mine: true, chat: s.db.chat({ members: [], identifier: 'chat100000000000000009', group: true }), at }).rowid);
    expect(group.item.to).toEqual([]);
    expect(group.nobody).toBeUndefined();
    // The same name in a row that doesn't say that it is a group: still nobody's number, and it is not known who was meant.
    const unmarked = present(s.db.message({ body: 'to a group that is not marked as one', mine: true, chat: s.db.chat({ members: [], identifier: 'chat100000000000000010' }), at }).rowid);
    expect(unmarked.item.to).toEqual([]);
    expect(unmarked.nobody).toBe(true);
  });

  it('can\'t be told when neither the row nor a conversation names anybody but the owner, in both directions', () => {
    const named = s.db.message({ body: 'from Noah', from: 3, chat: 3, at });
    const incoming = s.db.message({ body: 'from somebody', chat: 1, at });
    const outgoing = s.db.message({ body: 'to somebody', mine: true, chat: 1, at });
    for (const x of [named, incoming, outgoing]) expect(present(x.rowid).nobody).toBeUndefined();
    for (const x of [named, incoming, outgoing]) unlink(x.rowid);
    expect([named, incoming, outgoing].map((x) => present(x.rowid).nobody ?? false)).toEqual([false, true, true]);
    // A note to oneself stands in a conversation with oneself: it is known who was meant.
    const self = s.db.chat({ members: [s.db.handle(OWN)], identifier: OWN });
    expect(present(s.db.message({ body: 'milk, bread', mine: true, chat: self, at }).rowid).nobody).toBeUndefined();
  });
});

describe('messages of an older system', () => {
  it('reads times in seconds and does without the newer tables and columns', () => {
    const old = story(path.join(folder, 'old.db'), { where: 'iphone', old: true });
    try {
      const columns = (old.db.db.prepare('PRAGMA table_info(message)').all() as Array<{ name: string }>).map((c) => c.name);
      expect(columns).not.toContain('date_edited');
      expect(columns).not.toContain('message_summary_info');
      const r = new Messages(old.db.db);
      expect((old.db.db.prepare('SELECT date FROM message WHERE ROWID = ?').get(old.ids.bodyOnly.rowid) as { date: number }).date).toBeLessThan(1e10);
      expect(r.read(old.ids.bodyOnly.rowid)[0].item).toMatchObject({ text: 'Bring the blue thermos, please.', sentAt: '2026-02-02T09:00:00.000Z', from: { address: MAYA } });
      expect(r.read(old.ids.oldText.rowid)[0].item.sentAt).toBe('2021-03-06T15:04:05.000Z');
      expect(r.read(old.ids.loved.rowid)[0].item.extra).toMatchObject({ reaction: 'loved' });
      expect(r.read(old.ids.photo.rowid)[0].files[0].path).toBe('~/Library/SMS/Attachments/a1/01/AT-0001/IMG_0001.jpg');
      expect([...r.stamps()]).toHaveLength(r.count());
      for (const [rowid] of r.stamps()) expect(r.read(rowid).length).toBe(1);
    } finally {
      old.db.close();
    }
  });
});

describe('numbers that are left out', () => {
  it('follows the same rule as the archive itself', () => {
    const drafts = [...m.stamps()].flatMap(([rowid]) => m.read(rowid));
    expect(drafts.length).toBeGreaterThan(25);
    for (const numbers of [[], [DOCTOR], ['(202) 555-0133'], [MAYA], [MAYA, NOAH], ['priya@example.com'], [OWN]]) {
      for (const d of drafts) expect(isLeftOut(d.item, numbers), `${d.item.text} / ${numbers.join()}`).toBe(coreRule(d.item, numbers));
    }
    const out = (name: string, numbers: string[]) => isLeftOut(m.read(s.ids[name].rowid)[0].item, numbers);
    expect(out('doctorIn', [DOCTOR])).toBe(true);
    expect(out('doctorOut', ['202-555-0133'])).toBe(true);
    expect(out('bodyOnly', [DOCTOR])).toBe(false);
    // A group is left out only when everybody else in it is.
    expect(out('groupIn', [MAYA])).toBe(false);
    expect(out('groupIn', [MAYA, NOAH])).toBe(true);
    expect(out('groupOut', [NOAH])).toBe(false);
  });
});
