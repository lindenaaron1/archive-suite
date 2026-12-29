/**
 * Reads Apple's message database: `chat.db` on a Mac and `sms.db` in an iPhone backup have the same tables. Only reading.
 * Columns that an older system doesn't have are simply left out, so one reader serves every version.
 *
 * Tables used: message, handle (the other person's number or address), chat, chat_message_join, chat_handle_join,
 * attachment, message_attachment_join, and chat_recoverable_message_join (messages in "Recently Deleted").
 * imessage-exporter by ReagentX was a help in understanding the columns. No code was taken from it.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { DeviceItem } from '../../core/devices.js';
import { sameAddress } from '../../core/readers/_mapping.js';
import { APPLE_EPOCH, asDict, asNumber, parsePlist, type Plist } from './plist.js';
import { readable, textOfTypedStream } from './typedstream.js';

export class NotMessages extends Error {
  constructor() {
    super('This file is not a database of Messages.');
  }
}

/** A picture or file of a message, as the database names it. */
export interface FileRef {
  /** "~/Library/Messages/Attachments/…" on a Mac, "~/Library/SMS/Attachments/…" on an iPhone. */
  readonly path?: string;
  readonly name: string;
  readonly type?: string;
  readonly bytes?: number;
}
export interface Draft {
  readonly item: DeviceItem;
  readonly files: readonly FileRef[];
  /** True if the database has conversations, but this message stands in none (yet, or no longer). */
  readonly loose?: boolean;
  /** True if the message has a body, but the reader found no words in it: a form it doesn't know. */
  readonly blank?: boolean;
  /**
   * The time of the edit that made this state, for a state that came about by an edit. The archive tells the states of a
   * message apart by their words alone, unless it is given more: with this time, words that are edited back to what
   * they were before are a state of their own.
   */
  readonly editAt?: string;
  /** True if nothing says who the other person is. Whether a left-out person was meant can't be told then. */
  readonly nobody?: boolean;
}
/** A row whose content the reader can't make a message of. */
export class Unreadable extends Error {
  constructor(readonly code: string) {
    super('This message could not be read.');
  }
}

type Row = Record<string, null | bigint | number | string | Uint8Array>;

const int = (v: unknown): number => (typeof v === 'bigint' || typeof v === 'number' ? Number(v) : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const bytes = (v: unknown): Uint8Array | undefined => (v instanceof Uint8Array && v.length ? v : undefined);
/** The owner's own number or address as a row names it: "P:+1…" or "E:name@…" without the letter in front. Empty is the same as not named. */
const ownOf = (v: unknown): string | undefined => str(str(v)?.replace(/^[a-z]:/i, '').trim());

/**
 * A time of the database as ISO 8601. Apple counts from the start of 2001: older systems in seconds, newer ones in
 * billionths of a second. No real time in seconds is anywhere near as large as one in billionths, so the size tells which.
 */
export function appleTime(v: unknown): string | undefined {
  const n = typeof v === 'bigint' || typeof v === 'number' ? Number(v) : Number.NaN;
  if (!Number.isFinite(n) || n === 0) return undefined;
  const seconds = Math.abs(n) > 1e11 ? n / 1e9 : n;
  const d = new Date(Math.round((seconds + APPLE_EPOCH) * 1000));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** A row as JSON keeps it: whole numbers stay numbers where they can, bytes become base64, large bytes their fingerprint. */
function plainRow(r: Row | undefined): Record<string, unknown> | undefined {
  if (!r) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (typeof v === 'bigint') out[k] = v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
    else if (v instanceof Uint8Array) out[k] = v.length <= 64 * 1024 ? { base64: Buffer.from(v).toString('base64') } : { bytes: v.length, sha256: createHash('sha256').update(v).digest('hex') };
    else out[k] = v;
  }
  return out;
}

const REACTIONS: Readonly<Record<number, string>> = { 0: 'loved', 1: 'liked', 2: 'disliked', 3: 'laughed', 4: 'emphasized', 5: 'questioned', 6: 'emoji', 7: 'sticker' };

/** What happened in a group, in plain words. The numbers are in the original record. */
function eventOf(type: number, action: number, title: string | undefined): { event: string; title: string } | undefined {
  if (type === 0) return undefined;
  if (type === 1) return action === 1 ? { event: 'member-removed', title: 'A person was removed from the conversation.' } : { event: 'member-added', title: 'A person was added to the conversation.' };
  if (type === 2) return { event: 'renamed', title: title ? `The conversation was named "${title}".` : 'The name of the conversation was removed.' };
  if (type === 3) return action === 0 ? { event: 'left', title: 'A person left the conversation.' } : { event: 'picture-changed', title: 'The picture of the conversation was changed.' };
  return { event: `kind-${type}`, title: 'Something other than a message happened in the conversation.' };
}

/** The same rule as the archive's own: true if everybody but the owner of the phone is left out. A group with somebody else in it is kept. */
export function isLeftOut(item: Pick<DeviceItem, 'from' | 'to' | 'account' | 'direction'>, numbers: readonly string[]): boolean {
  if (!numbers.length) return false;
  const all = item.direction === 'out' ? (item.to ?? []) : [...(item.from ? [item.from] : []), ...(item.to ?? []).filter((p) => p.address && item.account && !sameAddress(p.address, item.account))];
  const others = all.map((p) => p.address ?? '').filter((a) => a && !(item.account && sameAddress(a, item.account)));
  return others.length > 0 && others.every((a) => numbers.some((n) => sameAddress(n, a)));
}

/**
 * The numbers that are left out for this message. One that is archived again counts from that moment on, so what was
 * sent before stays out. A deletion says beside its own time when the message was sent.
 */
export function outWhenSent(item: Pick<DeviceItem, 'sentAt' | 'extra'>, numbers: readonly string[], again: ReadonlyArray<{ readonly number: string; readonly from: string }>): readonly string[] {
  const sent = Date.parse(String(item.extra?.firstSentAt ?? item.sentAt));
  return [...numbers, ...again.filter((a) => !(sent >= Date.parse(a.from))).map((a) => a.number)];
}

const TAKEN_BACK = 'This message was taken back by its sender.';
const DELETED = 'This message was deleted on the device.';
const REMOVED = 'This message was removed from its conversation on the device.';

/** Of a deletion only that it happened, and when: no words, no subject, no files, no record and no earlier states. */
export function onlyDeletion(d: Draft): Draft {
  const { id, account, from, sentAt, direction, extra = {} } = d.item;
  const times = Object.fromEntries(['unsentAt', 'deletedAt', 'takenOutAt', 'firstSentAt'].filter((k) => extra[k] !== undefined).map((k) => [k, extra[k]]));
  return { item: { id, kind: 'deletion', account, from, to: [], sentAt, direction, title: extra.unsentAt ? TAKEN_BACK : extra.deletedAt ? DELETED : REMOVED, extra: times }, files: [], ...(d.loose ? { loose: true } : {}) };
}

export class Messages {
  private readonly columns: ReadonlySet<string>;
  private readonly tables: ReadonlySet<string>;
  private readonly statements = new Map<string, StatementSync>();
  private readonly handles = new Map<number, string | undefined>();
  private readonly members = new Map<number, string[]>();
  /**
   * The owner's own number or address for messages that don't name it. Whoever opens the database gives the one that
   * was used before, so that a message keeps its place in the archive whatever is written to the database later.
   */
  fallback: string | undefined;

  constructor(private readonly db: DatabaseSync) {
    this.tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name));
    this.columns = new Set(this.tables.has('message') ? (db.prepare('PRAGMA table_info(message)').all() as Array<{ name: string }>).map((r) => r.name) : []);
    if (!this.columns.has('guid') || !this.tables.has('handle')) throw new NotMessages();
  }

  private sql(text: string): StatementSync {
    let s = this.statements.get(text);
    if (!s) {
      s = this.db.prepare(text);
      s.setReadBigInts(true);
      this.statements.set(text, s);
    }
    return s;
  }

  private get hasFiles(): boolean {
    return this.tables.has('attachment') && this.tables.has('message_attachment_join');
  }
  private get hasRecentlyDeleted(): boolean {
    return this.tables.has('chat_recoverable_message_join');
  }
  private get hasChats(): boolean {
    return this.tables.has('chat') && this.tables.has('chat_message_join');
  }

  count(): number {
    return int((this.sql('SELECT count(*) AS n FROM message').get() as { n: bigint }).n);
  }

  /**
   * Every message with a short mark that changes when the message does: an edit, a message taken back, a picture that
   * has arrived, a deletion, or the conversation it stands in (which can be written a moment after the message itself).
   * Comparing marks is how the helper finds what is new without reading every message again.
   */
  *stamps(): IterableIterator<[rowid: number, stamp: string]> {
    const column = (name: string, or: string) => (this.columns.has(name) ? `COALESCE(m.${name}, ${or})` : or);
    const parts = [
      column('date', '0'),
      column('date_edited', '0'),
      column('date_retracted', '0'),
      'COALESCE(length(m.text), -1)',
      this.columns.has('attributedBody') ? 'COALESCE(length(m.attributedBody), -1)' : '-1',
      this.hasFiles
        ? "COALESCE((SELECT group_concat(a.ROWID || ':' || COALESCE(a.transfer_state, 0) || ':' || COALESCE(a.total_bytes, 0) || ':' || (a.filename IS NOT NULL)) FROM message_attachment_join j JOIN attachment a ON a.ROWID = j.attachment_id WHERE j.message_id = m.ROWID), '')"
        : "''",
      this.hasRecentlyDeleted ? 'COALESCE((SELECT max(r.delete_date) FROM chat_recoverable_message_join r WHERE r.message_id = m.ROWID), 0)' : '0',
      this.hasChats ? "COALESCE((SELECT group_concat(c.chat_id) FROM (SELECT j.chat_id FROM chat_message_join j WHERE j.message_id = m.ROWID ORDER BY j.chat_id) c), '')" : "''",
    ];
    const s = this.db.prepare(`SELECT m.ROWID AS id, ${parts.join(" || '.' || ")} AS stamp FROM message m ORDER BY m.ROWID`);
    for (const r of s.iterate() as IterableIterator<{ id: number; stamp: string }>) yield [r.id, createHash('sha1').update(r.stamp).digest('base64url').slice(0, 12)];
  }

  private handle(id: number): string | undefined {
    if (!id) return undefined;
    if (!this.handles.has(id)) this.handles.set(id, str((this.sql('SELECT id FROM handle WHERE ROWID = ?').get(id) as Row | undefined)?.id));
    return this.handles.get(id);
  }

  private chatOf(message: number): Row | undefined {
    if (!this.hasChats) return undefined;
    const now = this.sql('SELECT c.* FROM chat c JOIN chat_message_join j ON j.chat_id = c.ROWID WHERE j.message_id = ? ORDER BY c.ROWID LIMIT 1').get(message) as Row | undefined;
    if (now || !this.hasRecentlyDeleted) return now;
    return this.sql('SELECT c.* FROM chat c JOIN chat_recoverable_message_join j ON j.chat_id = c.ROWID WHERE j.message_id = ? ORDER BY c.ROWID LIMIT 1').get(message) as Row | undefined;
  }

  private membersOf(chat: number): string[] {
    let m = this.members.get(chat);
    if (!m) {
      m = this.tables.has('chat_handle_join') ? (this.sql('SELECT h.id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id WHERE j.chat_id = ? ORDER BY h.ROWID').all(chat) as Row[]).map((r) => str(r.id)).filter((a): a is string => a !== undefined) : [];
      this.members.set(chat, m);
    }
    return m;
  }

  /** The owner's own number or address where a message doesn't name it: the one most messages name, found once and then kept. */
  private ownFallback(): string {
    if (this.fallback === undefined) {
      const most = (column: string) => (this.columns.has(column) ? ownOf((this.sql(`SELECT ${column} AS a FROM message WHERE ${column} IS NOT NULL AND length(${column}) > 2 GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`).get() as Row | undefined)?.a) : undefined);
      this.fallback = most('destination_caller_id') ?? most('account') ?? 'iPhone';
    }
    return this.fallback;
  }

  /**
   * What `message_summary_info` says about an edited or taken-back message: the words of earlier states, oldest first
   * (`ec`), the parts the message has (`otr`), and the parts that were taken back (`rp`).
   */
  private summary(info: Uint8Array | undefined): { history: Array<{ part: number; at?: string; text?: string }>; parts: number[]; takenBack: number[] } {
    const none = { history: [], parts: [], takenBack: [] };
    if (!info) return none;
    let p: Plist;
    try {
      p = parsePlist(info);
    } catch {
      return none;
    }
    const history: Array<{ part: number; at?: string; text?: string }> = [];
    for (const [part, states] of Object.entries(asDict(asDict(p).ec))) {
      if (!Array.isArray(states)) continue;
      for (const s of states) {
        const d = asDict(s);
        history.push({ part: Number(part), at: appleTime(asNumber(d.d)), text: readable(textOfTypedStream(d.t instanceof Uint8Array ? d.t : undefined)) });
      }
    }
    const numbers = (list: readonly unknown[]): number[] => list.map((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : asNumber(v as Plist))).filter((n): n is number => n !== undefined && Number.isInteger(n));
    const rp = asDict(p).rp;
    return { history: history.sort((a, b) => a.part - b.part), parts: numbers(Object.keys(asDict(asDict(p).otr))), takenBack: numbers(Array.isArray(rp) ? rp : []) };
  }

  /**
   * One message as the archive takes it. An edited message whose earlier words the database still holds gives those
   * first, each as an older state of the same message, and its present state last. Nothing if the row is gone.
   *
   * `unlinkedAt`: the message stood in a conversation when it was sent to the archive and stands in none any more.
   * Newer systems delete a message that way. It is then given as a deletion at that time.
   */
  read(rowid: number, o: { readonly unlinkedAt?: string } = {}): Draft[] {
    const m = this.sql('SELECT * FROM message WHERE ROWID = ?').get(rowid) as Row | undefined;
    if (!m) return [];
    const guid = str(m.guid);
    // Without Apple's own name for it, a message has no place in the archive.
    if (!guid) throw new Unreadable('no-guid');

    const fromMe = int(m.is_from_me) === 1;
    const other = this.handle(int(m.handle_id));
    const chat = this.chatOf(rowid);
    const loose = this.hasChats && !chat;
    const joined = chat ? this.membersOf(int(chat.ROWID)) : [];
    // A conversation between two people is named by the other person's number or address. That helps where its list of
    // members is empty. The name of a group ("chat" and a number) names nobody.
    const between = chat && int(chat.style) !== 43 ? str(chat.chat_identifier) : undefined;
    const members = joined.length ? joined : chat ? (between && !/^chat\d+$/i.test(between) ? [between] : []) : other ? [other] : [];
    // Only what the row itself says, or else the one remembered number: the conversation is no help here, because what
    // it names can change later, and with another account the archive would take an edit for a new message.
    const own = ownOf(m.destination_caller_id) ?? ownOf(m.account) ?? this.ownFallback();
    const group = int(chat?.style) === 43 || members.length > 1;
    const others = members.filter((a) => !sameAddress(a, own));
    // In a conversation with members it is known who was meant, also if that is the owner alone.
    const nobody = !group && !others.length && (loose || !members.length) && !(other && !sameAddress(other, own));

    const attachments = this.hasFiles ? (this.sql('SELECT a.* FROM attachment a JOIN message_attachment_join j ON j.attachment_id = a.ROWID WHERE j.message_id = ? ORDER BY a.ROWID').all(rowid) as Row[]) : [];
    const files: FileRef[] = attachments.map((a) => {
      const path = str(a.filename);
      return { path, name: str(a.transfer_name) ?? path?.split('/').pop() ?? 'file', type: str(a.mime_type), bytes: int(a.total_bytes) || undefined };
    });

    const body = bytes(m.attributedBody);
    const inBody = str(m.text) === undefined ? textOfTypedStream(body) : undefined;
    const text = readable(str(m.text) ?? inBody);
    // A body in which no string is found at all has a form this reader doesn't know. (A body that holds only a picture
    // does have a string: the mark where the picture belongs.)
    const blank = str(m.text) === undefined && body !== undefined && inBody === undefined;
    const sentAt = appleTime(m.date);
    const editedAt = appleTime(m.date_edited);
    const retractedAt = appleTime(m.date_retracted);
    const deletedAt = this.hasRecentlyDeleted ? appleTime((this.sql('SELECT max(delete_date) AS d FROM chat_recoverable_message_join WHERE message_id = ?').get(rowid) as Row | undefined)?.d) : undefined;
    const { history, parts, takenBack } = this.summary(bytes(m.message_summary_info));

    const service = str(m.service) ?? 'SMS';
    const reactionType = int(m.associated_message_type);
    const reactionTo = str(m.associated_message_guid)?.replace(/^(p:\d+\/|bp:)/, '');
    const reaction = reactionTo && reactionType >= 2000 && reactionType < 4000 ? (reactionType % 1000 === 6 ? (str(m.associated_message_emoji) ?? 'emoji') : (REACTIONS[reactionType % 1000] ?? 'other')) : undefined;
    const event = eventOf(int(m.item_type), int(m.group_action_type), str(m.group_title));
    const replyTo = str(m.thread_originator_guid);
    /*
     * "Undo Send". Apple's column for it, `date_retracted`, stays 0 on the systems people have looked at. There the
     * words are emptied, `date_edited` is set, and `message_summary_info` names the parts that were taken back (`rp`)
     * beside all parts of the message (`otr`). Both ways are read: the column where a system fills it, and the parts
     * where it doesn't. Taken back as a whole, the message is a deletion. With a part left, it is an edit that says how
     * many parts went.
     *
     * Sources: issue 370 of openclaw/imsg on GitHub (macOS 15.6.1 and 26.5.2); pull request 12 of
     * mulatta/imessage-database on GitHub (macOS 27.3); Magnet Forensics, "iOS 16: What Digital Investigators Need to Know".
     */
    const noWords = text === undefined && !blank;
    const everyPart = parts.length > 0 && parts.every((p) => takenBack.includes(p));
    const byColumn = retractedAt !== undefined && noWords && files.length === 0;
    const byParts = editedAt !== undefined && noWords && takenBack.length > 0 && (everyPart || (parts.length === 0 && files.length === 0));
    const unsent = byColumn || byParts;
    const unsentAt = retractedAt ?? (byParts ? editedAt : undefined);
    const unlinkedAt = loose && !unsent ? o.unlinkedAt : undefined;

    const extra: Record<string, string | number | boolean> = {
      service: service === 'SMS' && (files.length > 0 || group || str(m.subject)) ? 'MMS' : service,
      ...(group ? { group: true } : {}),
      ...(replyTo && replyTo !== guid ? { replyTo } : {}),
      ...(reaction ? { reaction, reactionTo: reactionTo!, ...(reactionType >= 3000 ? { reactionRemoved: true } : {}) } : {}),
      ...(reactionTo && reactionType === 1000 ? { stickerOn: reactionTo } : {}),
      ...(event ? { event: event.event } : {}),
      ...(event && this.handle(int(m.other_handle)) ? { person: this.handle(int(m.other_handle))! } : {}),
      ...(editedAt && !unsent ? { editedAt } : {}),
      ...(unsentAt ? { unsentAt } : {}),
      ...(takenBack.length && !unsent ? { partsTakenBack: takenBack.length } : {}),
      ...(deletedAt ? { deletedAt } : {}),
      ...(unlinkedAt ? { takenOutAt: unlinkedAt } : {}),
      ...(blank ? { wordsNotRead: true } : {}),
      ...(int(m.is_audio_message) === 1 ? { audioMessage: true } : {}),
      ...(str(m.balloon_bundle_id) ? { app: str(m.balloon_bundle_id)! } : {}),
      ...(int(m.error) !== 0 ? { error: int(m.error) } : {}),
    };

    const base: DeviceItem = {
      id: guid,
      kind: 'message',
      account: own,
      from: fromMe ? { address: own } : other ? { address: other } : undefined,
      to: (fromMe ? others : [own, ...others.filter((a) => !other || !sameAddress(a, other))]).map((address) => ({ address })),
      sentAt,
      conversation: chat ? { id: str(chat.guid) ?? str(chat.chat_identifier) ?? guid, ...(str(chat.display_name) ? { name: str(chat.display_name) } : {}) } : other ? { id: other } : undefined,
      direction: fromMe ? 'out' : 'in',
      title: str(m.subject) ?? event?.title,
      text,
      extra,
    };
    const original = JSON.stringify({
      message: plainRow(m),
      ...(other ? { handle: other } : {}),
      ...(chat ? { chat: plainRow(chat), members: joined } : {}),
      ...(attachments.length ? { attachments: attachments.map(plainRow) } : {}),
      ...(history.length ? { history } : {}),
      ...(deletedAt ? { deletedAt } : {}),
    });

    const drafts: Draft[] = [];
    // Earlier words are given as states of their own only where they are the whole message: one part, no pictures.
    // The last of them is the present state, except in a message that was taken back: there all of them are earlier.
    const whole = history.every((h) => h.part === 0) && files.length === 0;
    const earlier = !whole ? [] : unsent ? history : history.slice(0, -1);
    earlier.forEach((h, n) => {
      if (h.text === undefined) return;
      const { editedAt: _edited, unsentAt: _unsent, partsTakenBack: _parts, deletedAt: _deleted, takenOutAt: _out, wordsNotRead: _blank, ...then } = extra;
      // The first of them is the message as it was sent. Each later one came about by an edit, at the time noted with it.
      drafts.push({ item: { ...base, text: h.text, extra: { ...then, earlierState: true } }, files: [], ...(n > 0 && h.at ? { editAt: h.at } : {}) });
    });
    // The present words of an edited message: the time of their edit is the one noted with them among the earlier words,
    // so that this state is known again when it has become an earlier one. Without such a note it is the time in the row.
    const last = history[history.length - 1];
    const editAt = !editedAt || unsent ? undefined : whole && last?.at && last.text === text ? last.at : editedAt;
    // A deletion carries the time it happened; the time the message was sent goes along beside it.
    const gone = { ...extra, ...(sentAt ? { firstSentAt: sentAt } : {}) };
    const more = { ...(loose ? { loose } : {}), ...(blank ? { blank } : {}), ...(nobody ? { nobody } : {}) };
    if (unsent) drafts.push({ item: { ...base, kind: 'deletion', sentAt: unsentAt, title: TAKEN_BACK, extra: gone, original }, files, ...more });
    else if (deletedAt) drafts.push({ item: { ...base, kind: 'deletion', sentAt: deletedAt, title: base.title ?? DELETED, extra: gone, original }, files, ...more });
    else if (unlinkedAt) drafts.push({ item: { ...base, kind: 'deletion', sentAt: unlinkedAt, title: base.title ?? REMOVED, extra: gone, original }, files, ...more });
    else drafts.push({ item: { ...base, original }, files, ...more, ...(editAt ? { editAt } : {}) });
    return drafts;
  }
}
