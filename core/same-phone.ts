/**
 * What a message of a phone or computer is filed under. The account is part of an item's number, and for a phone it can
 * change: its own number is typed in later, or wiped when the phone is disconnected, or the phone gets another name. The
 * same message must not be stored a second time for that. But two phones can also send the same number for a message,
 * since it is made of the words, the time and the people: a picture sent to both in the same second, or a message in a
 * group on two iPhones. Those are two messages of two people, and both are kept.
 *
 * So the archive remembers for each message and each connected phone what it was filed under, and takes a message of
 * another connection for the same one only if that is certain:
 *  - it came from a phone with the same own number, or
 *  - it is the very same row of the same phone's message store. That is how a phone is recognised that was removed and
 *    connected again as a new one. For an Android phone the row itself shows it, for an iPhone the mark of its backup.
 * One connection is one person's phone, whatever it is called. Only when it names another number than before, and the row
 * doesn't show that it is the same phone, somebody else's phone was put in its place. A computer is different: it may
 * hold the backups of several iPhones. The mark of the backup tells them apart, also where one of them names no number.
 * In every other case the message is stored. A second copy is better than a missing one.
 */
import { Problem } from './contract.js';
import { sha256, stableJson } from './ids.js';
import type { Item } from './item.js';
import { sameAddress } from './readers/_mapping.js';
import type { Deps } from './store/types.js';

const rowsOf = (service: string, sourceId: string): string => `PHONE#${sha256(JSON.stringify([service, sourceId]))}`;
const NAMES = 'PHONE-NAMES';

/** PHONE#<service and number of the message> / <connection>, or <connection>#<account> for a second phone in its place. */
interface FiledRow {
  readonly pk: string;
  readonly sk: string;
  readonly account: string;
  readonly storeRow?: string;
  /** See `Item.phone`. */
  readonly phone?: string;
}

const digits = (a: string): string => a.replace(/\D/g, '');
/** A phone number or an e-mail address. A device may also send words here, such as "number not known"; they name nobody. */
export const namesOwner = (account: string): boolean => /^[^\s@]+@[^\s@]+$/.test(account) || (/^\+?[\d\s().-]+$/.test(account) && digits(account).length >= 5);

/**
 * The fingerprint of a message's row in the store of an Android phone: its number there, its talk, and its times. A text
 * has its time to the thousandth of a second. A picture message has it to the second only, so it counts only with the
 * name the network gave this one delivery; without that it could be the same message on somebody else's phone. Messages
 * of an iPhone have none: Apple gives a message the same number on every phone of a group.
 */
export function storeRowOf(original: string | undefined): string | undefined {
  let o: { sms?: Record<string, unknown>; mms?: Record<string, unknown> } | null;
  try {
    o = original ? (JSON.parse(original) as typeof o) : null;
  } catch {
    return undefined;
  }
  const kind = o?.sms ? 'sms' : 'mms';
  const row = o?.[kind];
  if (!row || typeof row !== 'object' || row._id === undefined || !row.date) return undefined;
  if (kind === 'mms' && !row.tr_id && !row.ct_l) return undefined;
  const fields = kind === 'sms' ? ['_id', 'thread_id', 'date', 'date_sent', 'address'] : ['_id', 'thread_id', 'date', 'date_sent', 'm_id', 'tr_id', 'ct_l'];
  return sha256(stableJson([kind, ...fields.map((f) => row[f] ?? null)])).slice(0, 32);
}

/** One number in two spellings. A number without the code of its town could be that of somebody in another town. */
const sameOwner = (a: string, b: string): boolean => sameAddress(a, b) && (a.includes('@') || digits(a) === digits(b) || (digits(a).length >= 10 && digits(b).length >= 10));

/** What this message is filed under. `sent`: the own number or address the device sent, if any. `name`: what to take without one. */
export async function filedUnder(deps: Pick<Deps, 'table'>, m: { readonly service: string; readonly connection: string; readonly sourceId: string; readonly sent?: string; readonly storeRow?: string; readonly phone?: string; readonly name: () => Promise<string> }): Promise<string> {
  const pk = rowsOf(m.service, m.sourceId);
  const own = m.sent && namesOwner(m.sent) ? m.sent : undefined;
  const marks = { ...(m.storeRow ? { storeRow: m.storeRow } : {}), ...(m.phone ? { phone: m.phone } : {}) };
  for (let n = 0; n < 8; n++) {
    const { rows } = await deps.table.query<FiledRow>(pk);
    const sameRow = (r: FiledRow): boolean => (m.storeRow !== undefined && r.storeRow === m.storeRow) || (m.phone !== undefined && r.phone === m.phone);
    const otherPhone = (r: FiledRow): boolean => m.phone !== undefined && r.phone !== undefined && r.phone !== m.phone;
    const numbered = rows.filter((r) => own && namesOwner(r.account));
    const mine = rows.filter((r) => r.sk.split('#')[0] === m.connection);
    const have = mine.find(sameRow) ?? mine.find((r) => (numbered.includes(r) ? sameOwner(r.account, own!) : !otherPhone(r)));
    if (have) return have.account;
    const same = rows.find(sameRow) ?? numbered.find((r) => sameOwner(r.account, own!));
    const account = same?.account ?? own ?? (await m.name());
    if (await deps.table.putAll([{ row: { pk, sk: mine.length ? `${m.connection}#${account}` : m.connection, account, ...marks }, onlyNew: true }])) return account;
  }
  throw new Problem('service', 'The archive was busy with the same message of another phone. Send it again later.');
}

interface NameRow {
  readonly connection: string;
  /** The phone that has this name, of the several a computer holds the backups of. */
  readonly phone?: string;
}

/**
 * The name a phone's messages are filed under as long as its own number isn't known. No two phones ever have the same
 * one, also not after the first was removed: the second "Android phone" is "Android phone 2". `phone`: which of the
 * phones of this connection it is, if there may be several.
 */
export async function nameOfItsOwn(deps: Pick<Deps, 'table'>, connection: string, name: string, phone?: string): Promise<string> {
  for (let n = 1; ; n++) {
    const as = n === 1 ? name : `${name} ${n}`;
    const key = as.toLowerCase();
    if (await deps.table.change(NAMES, key, { set: { connection, phone }, when: { connection: undefined } })) return as;
    // The name was kept for the connection before anybody knew which phone it is. The first one that comes gets it.
    if (phone && (await deps.table.change(NAMES, key, { set: { phone }, when: { connection, phone: undefined } }))) return as;
    const row = await deps.table.get<NameRow>(NAMES, key);
    if (row && (phone ? row.phone === phone : row.connection === connection)) return as;
  }
}

/** Makes the rows of an item of a phone or computer again, when the catalogue is made again from the archive alone. */
export async function restoreFiled(deps: Pick<Deps, 'table'>, item: Pick<Item, 'way' | 'connector' | 'sourceId' | 'connection' | 'account' | 'storeRow' | 'phone'>): Promise<void> {
  if (item.way !== 'phone' && item.way !== 'computer') return;
  const pk = rowsOf(item.connector, item.sourceId);
  const id = item.connection.id;
  for (;;) {
    // Several messages are restored at the same time. If another one took the first place meanwhile, this one looks again.
    const first = await deps.table.get<FiledRow>(pk, id);
    const sk = !first || first.account === item.account ? id : `${id}#${item.account}`;
    if (sk === id ? first : await deps.table.get(pk, sk)) break;
    const marks = { ...(item.storeRow ? { storeRow: item.storeRow } : {}), ...(item.phone ? { phone: item.phone } : {}) };
    if (await deps.table.putAll([{ row: { pk, sk, account: item.account, ...marks }, onlyNew: true }])) break;
  }
  if (!namesOwner(item.account) && !(await deps.table.get(NAMES, item.account.toLowerCase()))) await deps.table.change(NAMES, item.account.toLowerCase(), { set: { connection: id, phone: item.phone }, when: { connection: undefined } });
}
