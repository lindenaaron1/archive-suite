/**
 * Builds a made-up messages database for the tests: the tables and columns of `chat.db` (Mac) and `sms.db` (iPhone) as
 * recent systems have them. Every person, number and word in it is invented.
 */
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { writePlist } from './make-plist.js';

/** Seconds between 1970 and 2001. */
const APPLE_EPOCH = 978_307_200;

/** An attributedBody as Messages writes it: an archived attributed string in the "typedstream" form. */
export function attributedBody(text: string, mutable = false): Buffer {
  const name = (s: string) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s, 'latin1')]);
  const words = Buffer.from(text, 'utf8');
  const length = words.length < 128 ? Buffer.from([words.length]) : words.length < 65536 ? Buffer.from([0x81, words.length & 255, words.length >> 8]) : Buffer.concat([Buffer.from([0x82]), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(words.length); return b; })()]);
  const classes = mutable
    ? [Buffer.from([0x84, 0x84, 0x84]), name('NSMutableAttributedString'), Buffer.from([0x00, 0x84, 0x84]), name('NSAttributedString'), Buffer.from([0x00, 0x84, 0x84]), name('NSObject'), Buffer.from([0x00, 0x85, 0x92, 0x84, 0x84, 0x84]), name('NSMutableString'), Buffer.from([0x01, 0x84, 0x84]), name('NSString'), Buffer.from([0x01, 0x95])]
    : [Buffer.from([0x84, 0x84, 0x84]), name('NSAttributedString'), Buffer.from([0x00, 0x84, 0x84]), name('NSObject'), Buffer.from([0x00, 0x85, 0x92, 0x84, 0x84, 0x84]), name('NSString'), Buffer.from([0x01, 0x94])];
  return Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from('streamtyped', 'latin1'),
    Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40]),
    ...classes,
    Buffer.from([0x84, 0x01, 0x2b]),
    length,
    words,
    // The end of the string, then the run of attributes the real thing carries.
    Buffer.from([0x86, 0x84, 0x02, 0x69, 0x49, 0x01]),
    length,
    Buffer.from([0x92, 0x84, 0x84, 0x84]),
    name('NSDictionary'),
    Buffer.from([0x00, 0x94, 0x84, 0x01, 0x69, 0x01, 0x92, 0x84, 0x96, 0x96]),
    name('__kIMMessagePartAttributeName'),
    Buffer.from([0x86, 0x92, 0x84, 0x84, 0x84]),
    name('NSNumber'),
    Buffer.from([0x00, 0x84, 0x84]),
    name('NSValue'),
    Buffer.from([0x00, 0x94, 0x84, 0x01, 0x2a, 0x84, 0x99, 0x99, 0x00, 0x86, 0x86, 0x86]),
  ]);
}

const SCHEMA = `
CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE, id TEXT NOT NULL, country TEXT, service TEXT NOT NULL, uncanonicalized_id TEXT, person_centric_id TEXT, UNIQUE (id, service));
CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, style INTEGER, state INTEGER, account_id TEXT, properties BLOB, chat_identifier TEXT, service_name TEXT, room_name TEXT, account_login TEXT, is_archived INTEGER DEFAULT 0, last_addressed_handle TEXT, display_name TEXT, group_id TEXT, is_filtered INTEGER DEFAULT 0, successful_query INTEGER, engram_id TEXT, server_change_token TEXT, ck_sync_state INTEGER DEFAULT 0, original_group_id TEXT, last_read_message_timestamp INTEGER DEFAULT 0, cloudkit_record_id TEXT, last_addressed_sim_id TEXT, is_blackholed INTEGER DEFAULT 0, syndication_date INTEGER DEFAULT 0, syndication_type INTEGER DEFAULT 0, is_recovered INTEGER DEFAULT 0, is_deleting_incoming_messages INTEGER DEFAULT 0);
CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, replace INTEGER DEFAULT 0, service_center TEXT, handle_id INTEGER DEFAULT 0, subject TEXT, country TEXT, attributedBody BLOB, version INTEGER DEFAULT 0, type INTEGER DEFAULT 0, service TEXT, account TEXT, account_guid TEXT, error INTEGER DEFAULT 0, date INTEGER, date_read INTEGER, date_delivered INTEGER, is_delivered INTEGER DEFAULT 0, is_finished INTEGER DEFAULT 0, is_emote INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0, is_empty INTEGER DEFAULT 0, is_delayed INTEGER DEFAULT 0, is_auto_reply INTEGER DEFAULT 0, is_prepared INTEGER DEFAULT 0, is_read INTEGER DEFAULT 0, is_system_message INTEGER DEFAULT 0, is_sent INTEGER DEFAULT 0, has_dd_results INTEGER DEFAULT 0, is_service_message INTEGER DEFAULT 0, is_forward INTEGER DEFAULT 0, was_downgraded INTEGER DEFAULT 0, is_archive INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0, cache_roomnames TEXT, was_data_detected INTEGER DEFAULT 0, was_deduplicated INTEGER DEFAULT 0, is_audio_message INTEGER DEFAULT 0, is_played INTEGER DEFAULT 0, date_played INTEGER, item_type INTEGER DEFAULT 0, other_handle INTEGER DEFAULT 0, group_title TEXT, group_action_type INTEGER DEFAULT 0, share_status INTEGER DEFAULT 0, share_direction INTEGER DEFAULT 0, is_expirable INTEGER DEFAULT 0, expire_state INTEGER DEFAULT 0, message_action_type INTEGER DEFAULT 0, message_source INTEGER DEFAULT 0, associated_message_guid TEXT, associated_message_type INTEGER DEFAULT 0, balloon_bundle_id TEXT, payload_data BLOB, expressive_send_style_id TEXT, associated_message_range_location INTEGER DEFAULT 0, associated_message_range_length INTEGER DEFAULT 0, time_expressive_send_played INTEGER, message_summary_info BLOB, ck_sync_state INTEGER DEFAULT 0, ck_record_id TEXT, ck_record_change_tag TEXT, destination_caller_id TEXT, is_corrupt INTEGER DEFAULT 0, reply_to_guid TEXT, sort_id INTEGER, is_spam INTEGER DEFAULT 0, has_unseen_mention INTEGER DEFAULT 0, thread_originator_guid TEXT, thread_originator_part TEXT, syndication_ranges TEXT, synced_syndication_ranges TEXT, was_delivered_quietly INTEGER DEFAULT 0, did_notify_recipient INTEGER DEFAULT 0, date_retracted INTEGER, date_edited INTEGER, was_detonated INTEGER DEFAULT 0, part_count INTEGER, is_stewie INTEGER DEFAULT 0, is_sos INTEGER DEFAULT 0, is_critical INTEGER DEFAULT 0, bia_reference_id TEXT, is_kt_verified INTEGER DEFAULT 0, fallback_hash TEXT, associated_message_emoji TEXT, is_pending_satellite_send INTEGER DEFAULT 0, needs_relay INTEGER DEFAULT 0, schedule_type INTEGER DEFAULT 0, schedule_state INTEGER DEFAULT 0, sent_or_received_off_grid INTEGER DEFAULT 0);
CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, created_date INTEGER DEFAULT 0, start_date INTEGER DEFAULT 0, filename TEXT, uti TEXT, mime_type TEXT, transfer_state INTEGER DEFAULT 0, is_outgoing INTEGER DEFAULT 0, user_info BLOB, transfer_name TEXT, total_bytes INTEGER DEFAULT 0, is_sticker INTEGER DEFAULT 0, sticker_user_info BLOB, attribution_info BLOB, hide_attachment INTEGER DEFAULT 0, ck_sync_state INTEGER DEFAULT 0, ck_server_change_token_blob BLOB, ck_record_id TEXT, original_guid TEXT UNIQUE NOT NULL, is_commsafety_sensitive INTEGER DEFAULT 0, emoji_image_content_identifier TEXT, emoji_image_short_description TEXT, preview_generation_state INTEGER DEFAULT 0);
CREATE TABLE chat_handle_join (chat_id INTEGER REFERENCES chat (ROWID) ON DELETE CASCADE, handle_id INTEGER REFERENCES handle (ROWID) ON DELETE CASCADE, UNIQUE (chat_id, handle_id));
CREATE TABLE chat_message_join (chat_id INTEGER REFERENCES chat (ROWID) ON DELETE CASCADE, message_id INTEGER REFERENCES message (ROWID) ON DELETE CASCADE, message_date INTEGER DEFAULT 0, PRIMARY KEY (chat_id, message_id));
CREATE TABLE message_attachment_join (message_id INTEGER REFERENCES message (ROWID) ON DELETE CASCADE, attachment_id INTEGER REFERENCES attachment (ROWID) ON DELETE CASCADE, UNIQUE (message_id, attachment_id));
CREATE TABLE chat_recoverable_message_join (chat_id INTEGER REFERENCES chat (ROWID) ON DELETE CASCADE, message_id INTEGER REFERENCES message (ROWID) ON DELETE CASCADE, delete_date INTEGER, ck_sync_state INTEGER DEFAULT 0, PRIMARY KEY (chat_id, message_id), CHECK (delete_date != 0));
CREATE TABLE deleted_messages (ROWID INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE, guid TEXT NOT NULL);
CREATE INDEX message_attachment_join_idx_message_id ON message_attachment_join (message_id);
CREATE INDEX chat_message_join_idx_message_id_only ON chat_message_join (message_id);
`;
/** The tables of a system before iOS 16 and macOS 13: no edits, nothing taken back, no "Recently Deleted". */
const OLD = (sql: string): string =>
  sql
    .replace(/CREATE TABLE chat_recoverable_message_join[^;]+;/, '')
    .replace(/, date_retracted INTEGER, date_edited INTEGER.*sent_or_received_off_grid INTEGER DEFAULT 0\)/, ')')
    .replace(', message_summary_info BLOB', '');

export interface NewMessage {
  readonly guid?: string;
  /** Kept in the `text` column, as older systems and many SMS do. */
  readonly text?: string;
  /** Kept only in `attributedBody`, as newer systems do. */
  readonly body?: string;
  readonly mutable?: boolean;
  readonly from?: number;
  readonly mine?: boolean;
  readonly chat?: number;
  readonly at: Date;
  readonly service?: 'iMessage' | 'SMS' | 'RCS';
  /** The owner's own number or address. */
  readonly own?: string;
  readonly subject?: string;
  readonly replyTo?: string;
  readonly reaction?: { readonly to: string; readonly type: number; readonly emoji?: string };
  readonly event?: { readonly type: number; readonly action?: number; readonly title?: string; readonly other?: number };
  readonly more?: Readonly<Record<string, string | number | null>>;
}

export class MadeUpMessages {
  readonly db: DatabaseSync;
  private n = 0;
  /** How long the words of each message are, as the system notes it for a message that was edited or taken back. */
  private readonly lengths = new Map<number, number>();
  constructor(readonly file: string, readonly o: { readonly seconds?: boolean; readonly wal?: boolean; readonly old?: boolean } = {}) {
    this.db = new DatabaseSync(file);
    if (o.wal) this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(o.old ? OLD(SCHEMA) : SCHEMA);
  }
  /** A time as this database counts it: seconds since 2001 on old systems, billionths of a second on newer ones. */
  time(d: Date): bigint {
    const seconds = BigInt(Math.round(d.getTime() / 1000) - APPLE_EPOCH);
    return this.o.seconds ? seconds : seconds * 1_000_000_000n + BigInt(d.getTime() % 1000) * 1_000_000n;
  }
  handle(id: string, service = 'iMessage'): number {
    return Number(this.db.prepare('INSERT INTO handle (id, service, country) VALUES (?, ?, ?)').run(id, service, 'us').lastInsertRowid);
  }
  chat(o: { readonly members: readonly number[]; readonly identifier: string; readonly group?: boolean; readonly name?: string; readonly service?: string; readonly own?: string }): number {
    const service = o.service ?? 'iMessage';
    const id = Number(this.db.prepare('INSERT INTO chat (guid, style, state, chat_identifier, service_name, display_name, account_login, last_addressed_handle) VALUES (?, ?, 3, ?, ?, ?, ?, ?)').run(`${service};${o.group ? '+' : '-'};${o.identifier}`, o.group ? 43 : 45, o.identifier, service, o.name ?? '', o.own ? `E:${o.own}` : null, o.own ?? null).lastInsertRowid);
    for (const m of o.members) this.db.prepare('INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)').run(id, m);
    return id;
  }
  message(m: NewMessage): { rowid: number; guid: string } {
    const guid = m.guid ?? randomUUID().toUpperCase();
    const own = m.own ?? '+12025550100';
    const fields: Record<string, string | number | bigint | null | Uint8Array> = {
      guid,
      text: m.text ?? null,
      attributedBody: m.body !== undefined ? attributedBody(m.body, m.mutable) : m.text !== undefined ? attributedBody(m.text) : null,
      handle_id: m.from ?? 0,
      service: m.service ?? 'iMessage',
      account: `${own.includes('@') ? 'E' : 'P'}:${own}`,
      destination_caller_id: own,
      date: this.time(m.at),
      is_from_me: m.mine ? 1 : 0,
      is_finished: 1,
      is_sent: m.mine ? 1 : 0,
      subject: m.subject ?? null,
      ...(m.replyTo ? { thread_originator_guid: m.replyTo, thread_originator_part: '0:0:5' } : {}),
      ...(m.reaction ? { associated_message_guid: `p:0/${m.reaction.to}`, associated_message_type: m.reaction.type, ...(m.reaction.emoji ? { associated_message_emoji: m.reaction.emoji } : {}) } : {}),
      ...(m.event ? { item_type: m.event.type, group_action_type: m.event.action ?? 0, group_title: m.event.title ?? null, other_handle: m.event.other ?? 0 } : {}),
      sort_id: ++this.n,
      ...m.more,
    };
    if (this.o.old) for (const k of ['associated_message_emoji']) delete fields[k];
    const names = Object.keys(fields);
    const rowid = Number(this.db.prepare(`INSERT INTO message (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(fields)).lastInsertRowid);
    if (m.chat) this.db.prepare('INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)').run(m.chat, rowid, this.time(m.at));
    this.lengths.set(rowid, (m.body ?? m.text ?? '').length);
    return { rowid, guid };
  }
  /** A picture or file of a message. `path` is how the database names it: "~/Library/Messages/Attachments/…" or "~/Library/SMS/Attachments/…". */
  attachment(message: number, a: { readonly path: string | null; readonly name: string; readonly type?: string; readonly bytes: number; readonly state?: number }): number {
    const guid = randomUUID().toUpperCase();
    const id = Number(this.db.prepare('INSERT INTO attachment (guid, original_guid, filename, transfer_name, mime_type, total_bytes, transfer_state, uti) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(guid, guid, a.path, a.name, a.type ?? null, a.bytes, a.state ?? 5, 'public.data').lastInsertRowid);
    this.db.prepare('INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?, ?)').run(message, id);
    this.db.prepare('UPDATE message SET cache_has_attachments = 1 WHERE ROWID = ?').run(message);
    return id;
  }
  /** The file of a picture has arrived, as after a download from iCloud. */
  arrived(attachment: number, path: string): void {
    this.db.prepare('UPDATE attachment SET filename = ?, transfer_state = 5 WHERE ROWID = ?').run(path, attachment);
  }
  /** An edit as the system notes it: the new words in the body, and the earlier ones with their times in `message_summary_info`. */
  edit(rowid: number, states: ReadonlyArray<{ readonly text: string; readonly at: Date }>): void {
    const last = states[states.length - 1];
    const info = writePlist({ ust: true, ec: { 0: states.map((s) => ({ d: s.at.getTime() / 1000 - APPLE_EPOCH, t: attributedBody(s.text) })) }, otr: { 0: { lo: 0, le: last.text.length } } });
    this.db.prepare('UPDATE message SET text = NULL, attributedBody = ?, date_edited = ?, message_summary_info = ? WHERE ROWID = ?').run(attributedBody(last.text), this.time(last.at), info, rowid);
  }
  /**
   * "Undo Send" as the systems that people have looked at leave it: the words are gone, the row stays, `date_edited` is
   * set and `date_retracted` stays 0. `message_summary_info` names the parts that were taken back (`rp`) beside all
   * parts of the message (`otr`). With `column`, Apple's own column for it is filled as well.
   */
  takeBack(rowid: number, at: Date, o: { readonly column?: boolean } = {}): void {
    const info = writePlist({ amc: 0, ust: true, otr: { 0: { lo: 0, le: this.lengths.get(rowid) ?? 0 } }, rp: [0] });
    this.db.prepare('UPDATE message SET text = NULL, attributedBody = NULL, date_edited = ?, date_retracted = ?, message_summary_info = ? WHERE ROWID = ?').run(this.time(at), o.column ? this.time(at) : 0, info, rowid);
  }
  /** One part of a message of several parts is taken back: the other parts stay, with the words that are left. */
  takeBackPart(rowid: number, at: Date, o: { readonly parts: readonly number[]; readonly of: number; readonly left: string }): void {
    const otr = Object.fromEntries(Array.from({ length: o.of }, (_, n) => [n, { lo: n, le: 1 }]));
    this.db.prepare('UPDATE message SET text = NULL, attributedBody = ?, date_edited = ?, date_retracted = 0, message_summary_info = ? WHERE ROWID = ?').run(attributedBody(o.left), this.time(at), writePlist({ amc: 0, ust: true, otr, rp: [...o.parts] }), rowid);
  }
  /** Deleted by the owner: the message moves to "Recently Deleted". */
  delete(rowid: number, at: Date): void {
    const j = this.db.prepare('SELECT chat_id FROM chat_message_join WHERE message_id = ?').get(rowid) as { chat_id: number };
    this.db.prepare('DELETE FROM chat_message_join WHERE message_id = ?').run(rowid);
    this.db.prepare('INSERT INTO chat_recoverable_message_join (chat_id, message_id, delete_date) VALUES (?, ?, ?)').run(j.chat_id, rowid, this.time(at));
  }
  close(): void {
    this.db.close();
  }
}
