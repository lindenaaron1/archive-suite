/**
 * One made-up set of messages with every kind the helper has to know, for the tests of both ways: as the Messages
 * database of a Mac and as the messages inside an iPhone backup. All people, numbers and words are invented.
 */
import { MadeUpMessages } from './make-db.js';

export const OWN = '+12025550100';
export const MAYA = '+12025550111';
export const NOAH = '+12025550122';
export const PRIYA = 'priya@example.com';
/** A person the owner tells the archive to leave out. */
export const DOCTOR = '+12025550133';

export interface Story {
  readonly db: MadeUpMessages;
  /** Each message by a name of the test's own. */
  readonly ids: Readonly<Record<string, { rowid: number; guid: string }>>;
  /** The pictures and files, as they lay on the device: "Library/Messages/Attachments/…" or "Library/SMS/Attachments/…". */
  readonly files: ReadonlyArray<{ readonly path: string; readonly data: Buffer }>;
  /** The attachment that hasn't arrived yet, and the path it gets. */
  readonly late: { readonly attachment: number; readonly path: string; readonly data: Buffer };
}
export interface StoryOptions {
  readonly where: 'mac' | 'iphone';
  /** Times in seconds and the tables of an older system: no edits, nothing taken back, no "Recently Deleted". */
  readonly old?: boolean;
  readonly wal?: boolean;
}

/** Bytes that look like nothing in particular, the same for the same name. */
export function madeUpBytes(name: string, size: number): Buffer {
  const b = Buffer.alloc(size);
  let x = [...name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7);
  for (let i = 0; i < size; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    b[i] = x >>> 24;
  }
  return b;
}

const at = (day: string, time: string) => new Date(`2026-${day}T${time}Z`);

export function story(file: string, o: StoryOptions): Story {
  const db = new MadeUpMessages(file, { seconds: o.old, old: o.old, wal: o.wal });
  const folder = o.where === 'mac' ? 'Library/Messages/Attachments' : 'Library/SMS/Attachments';
  const ids: Record<string, { rowid: number; guid: string }> = {};
  const files: Array<{ path: string; data: Buffer }> = [];
  const attach = (message: number, name: string, type: string, size: number, part: string): void => {
    const path = `${folder}/${part}/${name}`;
    const data = madeUpBytes(name, size);
    files.push({ path, data });
    db.attachment(message, { path: `~/${path}`, name, type, bytes: size });
  };

  const maya = db.handle(MAYA);
  const mayaSms = db.handle(MAYA, 'SMS');
  const noah = db.handle(NOAH);
  const noahRcs = db.handle(NOAH, 'RCS');
  const priya = db.handle(PRIYA);
  const doctor = db.handle(DOCTOR, 'SMS');

  const withMaya = db.chat({ members: [maya], identifier: MAYA, own: OWN });
  const mayaTexts = db.chat({ members: [mayaSms], identifier: MAYA, service: 'SMS', own: OWN });
  const withNoah = db.chat({ members: [noahRcs], identifier: NOAH, service: 'RCS', own: OWN });
  const withPriya = db.chat({ members: [priya], identifier: PRIYA, own: 'owner@example.com' });
  const club = db.chat({ members: [maya, noah], identifier: 'chat100000000000000001', group: true, name: 'Hiking club', own: OWN });
  const withDoctor = db.chat({ members: [doctor], identifier: DOCTOR, service: 'SMS', own: OWN });

  // An old text message, with its words in the `text` column and nothing else.
  ids.oldText = db.message({ text: 'Are we still on for Saturday?', from: mayaSms, chat: mayaTexts, at: new Date('2021-03-06T15:04:05Z'), service: 'SMS', more: { attributedBody: null } });
  ids.oldAnswer = db.message({ text: 'Yes, ten at the trailhead.', mine: true, from: mayaSms, chat: mayaTexts, at: new Date('2021-03-06T15:06:00Z'), service: 'SMS', more: { attributedBody: null } });
  // Newer systems keep the words only in `attributedBody`.
  ids.bodyOnly = db.message({ body: 'Bring the blue thermos, please.', from: maya, chat: withMaya, at: at('02-02', '09:00:00') });
  ids.sent = db.message({ body: 'Will do. See you at ten.', mine: true, from: maya, chat: withMaya, at: at('02-02', '09:01:30') });
  ids.long = db.message({ body: `Größe und Gewicht stimmen 🎒. ${'The list for the trip is long. '.repeat(12)}Ende.`, mutable: true, from: maya, chat: withMaya, at: at('02-02', '09:05:00') });
  // A picture alone: the words are only the mark for the place of the file.
  ids.photo = db.message({ body: '\uFFFC', from: maya, chat: withMaya, at: at('02-03', '18:20:00') });
  attach(ids.photo.rowid, 'IMG_0001.jpg', 'image/jpeg', 2100, 'a1/01/AT-0001');
  // A large file goes to the archive by an address of its own.
  ids.video = db.message({ body: '\uFFFCThe view from the top', mine: true, from: maya, chat: withMaya, at: at('02-03', '18:25:00') });
  attach(ids.video.rowid, 'summit.mov', 'video/quicktime', 150_000, 'b2/02/AT-0002');
  // A text message with a picture is an MMS, whatever the column says.
  ids.mms = db.message({ text: 'Map of the car park', from: mayaSms, chat: mayaTexts, at: at('02-04', '07:45:00'), service: 'SMS', subject: 'Parking', more: { attributedBody: null } });
  attach(ids.mms.rowid, 'map.png', 'image/png', 900, 'c3/03/AT-0003');
  ids.rcs = db.message({ body: 'Running five minutes late.', from: noahRcs, chat: withNoah, at: at('02-04', '09:55:00'), service: 'RCS' });
  ids.email = db.message({ body: 'The invoice is attached to my e-mail.', from: priya, chat: withPriya, at: at('02-05', '11:00:00'), own: 'owner@example.com' });

  // A group, with what happens in one.
  ids.groupIn = db.message({ body: 'Who brings the stove?', from: noah, chat: club, at: at('02-06', '08:00:00') });
  ids.groupOut = db.message({ body: 'I do.', mine: true, chat: club, at: at('02-06', '08:01:00') });
  ids.reply = db.message({ body: 'And I bring the gas.', from: maya, chat: club, at: at('02-06', '08:02:00'), replyTo: ids.groupIn.guid });
  ids.renamed = db.message({ from: noah, chat: club, at: at('02-06', '08:03:00'), event: { type: 2, title: 'Hiking club' } });
  ids.added = db.message({ from: noah, chat: club, at: at('02-06', '08:04:00'), event: { type: 1, action: 0, other: maya } });
  ids.left = db.message({ from: noah, chat: club, at: at('02-06', '20:00:00'), event: { type: 3, action: 0 } });

  // Reactions: one given, one taken away again, and since iOS 18 any emoji.
  ids.loved = db.message({ body: 'Loved “Will do. See you at ten.”', from: maya, chat: withMaya, at: at('02-07', '10:00:00'), reaction: { to: ids.sent.guid, type: 2000 } });
  ids.unliked = db.message({ body: 'Removed a like from “Bring the blue thermos, please.”', mine: true, from: maya, chat: withMaya, at: at('02-07', '10:01:00'), reaction: { to: ids.bodyOnly.guid, type: 3001 } });
  if (!o.old) ids.emoji = db.message({ body: 'Reacted 🎉 to “I do.”', from: noah, chat: club, at: at('02-07', '10:02:00'), reaction: { to: ids.groupOut.guid, type: 2006, emoji: '🎉' } });
  ids.voice = db.message({ body: '\uFFFC', from: maya, chat: withMaya, at: at('02-07', '12:00:00'), more: { is_audio_message: 1 } });
  attach(ids.voice.rowid, 'Audio Message.caf', 'audio/x-caf', 4000, 'd4/04/AT-0004');

  if (!o.old) {
    ids.edited = db.message({ body: 'Meet at nine.', mine: true, from: maya, chat: withMaya, at: at('02-08', '07:00:00') });
    db.edit(ids.edited.rowid, [
      { text: 'Meet at nine.', at: at('02-08', '07:00:00') },
      { text: 'Meet at ten.', at: at('02-08', '07:01:00') },
      { text: 'Meet at ten, at the trailhead.', at: at('02-08', '07:02:00') },
    ]);
    ids.unsent = db.message({ body: 'Wrong chat, sorry.', from: maya, chat: withMaya, at: at('02-08', '13:00:00') });
    db.takeBack(ids.unsent.rowid, at('02-08', '13:01:00'));
    ids.deleted = db.message({ body: 'The code for the gate is 4412.', mine: true, from: maya, chat: withMaya, at: at('02-09', '09:00:00') });
    db.delete(ids.deleted.rowid, at('02-10', '09:00:00'));
  }

  // A picture that is announced but hasn't arrived on this computer.
  ids.late = db.message({ body: '\uFFFCHere is the group photo', from: maya, chat: withMaya, at: at('02-11', '16:00:00') });
  const lateName = 'group-photo.heic';
  const late = { attachment: db.attachment(ids.late.rowid, { path: null, name: lateName, type: 'image/heic', bytes: 3000, state: 0 }), path: `${folder}/e5/05/AT-0005/${lateName}`, data: madeUpBytes(lateName, 3000) };

  ids.doctorIn = db.message({ text: 'Your appointment is on Monday at 8.', from: doctor, chat: withDoctor, at: at('02-12', '08:00:00'), service: 'SMS', more: { attributedBody: null } });
  ids.doctorOut = db.message({ text: 'Thank you, I will be there.', mine: true, from: doctor, chat: withDoctor, at: at('02-12', '08:05:00'), service: 'SMS', more: { attributedBody: null } });
  return { db, ids, files, late };
}
