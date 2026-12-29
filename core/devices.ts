/**
 * Phones, the computer helper and the browser button. Each has a key of its own that is shown once and can be taken back.
 * What they send ends in the same archive as everything else.
 */
import { isKnown, keep, seenAgain, versionsOf } from './archive.js';
import { addConnection, getConnection, removeConnection, type Connection, type Entry, type Services } from './connections.js';
import { Problem, WrongSignature, type Attachment, type Captured, type HookRequest, type Kind, type Person } from './contract.js';
import { logError } from './context.js';
import type { DeviceReport, DeviceType, DeviceView, LeftOut } from './client/types.js';
import { hashOf, isoDate, randomId, sameSecret, sha256, versionOf } from './ids.js';
import { sourceKey, type Way } from './item.js';
import { sameAddress } from './readers/_mapping.js';
import { countArrivals, originOf } from './run.js';
import { filedUnder, nameOfItsOwn, storeRowOf } from './same-phone.js';
import type { Deps, Row } from './store/types.js';
import { cleanType, typeOfName } from './text.js';
import { checkTime, SIGNATURE_HEADER, signDevice, TIME_HEADER } from './webhook.js';

export const DEVICE_HEADER = 'x-archive-device';
/** The row in the list of services that belongs to each type, and how its items came in. */
export const DEVICE_SERVICES: Readonly<Record<DeviceType, { readonly service: string; readonly way: Way }>> = {
  android: { service: 'android-messages', way: 'phone' },
  iphone: { service: 'iphone-messages', way: 'computer' },
  browser: { service: 'saved-pages', way: 'browser-button' },
};
/** A phone or computer that says nothing for this long is reported to the owner. */
export const SILENT_AFTER = 24 * 3_600_000;
const DAY = 24 * 3_600_000;
/** While a phone or computer is set up, problems come and go within minutes. For this long after it was added they are held back. */
export const SETTLING = 3_600_000;
/** Files of a device wait here until their item comes. */
const deviceFile = (id: string, hash: string) => `device/${id}/${hash}`;
/** Items whose files are too large for the door wait here for the worker. */
const waitingItems = (id: string) => `device/${id}/items/`;
const LARGEST_FILE = 2 * 1024 ** 3;
/** Uploaded files of one item up to this size are checked and copied at the door. Larger ones are left to the worker. */
export const AT_THE_DOOR = 8 * 1024 * 1024;
/** The door has less than half a minute for a request. After this time it starts no further item of it. */
export const DOOR_MS = 12_000;

export interface Device {
  readonly pk: 'DEVICES';
  readonly sk: string;
  readonly id: string;
  readonly type: DeviceType;
  readonly name: string;
  readonly connection: string;
  readonly createdAt: string;
  readonly seenAt?: string;
  readonly report?: DeviceReport;
  readonly told?: boolean;
  /** The problems the owner was last told about, and when. */
  readonly toldProblems?: { readonly text: string; readonly at: string };
  /** What its messages are filed under as long as its own number isn't known, and the name it had when that was settled. */
  readonly filed?: { readonly name: string; readonly as: string };
}
/** `older`: archived again together with the messages from before. */
type LeftRow = Row & LeftOut & { readonly out: boolean; readonly changedAt: string; readonly older?: boolean };
/** A number that was left out and is archived again from this moment on. */
export interface ArchivedAgain {
  readonly number: string;
  readonly from: string;
}

export const listDevices = async (deps: Pick<Deps, 'table'>): Promise<Device[]> => [...(await deps.table.query<Device>('DEVICES')).rows].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
export const getDevice = (deps: Pick<Deps, 'table'>, id: string): Promise<Device | undefined> => deps.table.get<Device>('DEVICES', id);
const secretName = (id: string) => `device/${id}`;

/** The numbers that were left out on phones and computers that were removed. */
const GONE = 'DEV-GONE';
const leftRows = async (deps: Pick<Deps, 'table'>, pk: string): Promise<LeftRow[]> => {
  const out: LeftRow[] = [];
  let after: string | undefined;
  do {
    const page = await deps.table.query<LeftRow>(pk, { begins: 'LEFT#', after });
    out.push(...page.rows);
    after = page.next;
  } while (after);
  return out;
};

export async function leftOutOf(deps: Pick<Deps, 'table'>, id: string): Promise<LeftOut[]> {
  return (await leftRows(deps, `DEV#${id}`)).filter((r) => r.out).map(({ number, name, since }) => ({ number, ...(name ? { name } : {}), since }));
}

/** The numbers that are archived again, but not their messages from before. */
const againOf = async (deps: Pick<Deps, 'table'>, id: string): Promise<ArchivedAgain[]> => (await leftRows(deps, `DEV#${id}`)).filter((r) => !r.out && !r.older).map((r) => ({ number: r.number, from: r.changedAt }));

export async function viewDevice(deps: Pick<Deps, 'table' | 'now'>, d: Device): Promise<DeviceView> {
  // One that was added and never reported is silent too, a day after it was added.
  const silent = d.type !== 'browser' && deps.now().getTime() - Date.parse(d.seenAt ?? d.createdAt) > SILENT_AFTER;
  return { id: d.id, type: d.type, name: d.name, connection: d.connection, createdAt: d.createdAt, seenAt: d.seenAt, state: silent ? 'silent' : !d.seenAt ? 'new' : 'on', report: d.report, leftOut: await leftOutOf(deps, d.id) };
}

/** What the QR code and the pasted line hold. */
export async function deviceLine(deps: Pick<Deps, 'address'>, d: Pick<Device, 'id' | 'type'>, key: string): Promise<string> {
  return `AS1.${Buffer.from(JSON.stringify({ a: await deps.address(), d: d.id, k: key, t: d.type })).toString('base64url')}`;
}

export async function addDevice(deps: Deps, services: Services, input: { readonly type?: unknown; readonly name?: unknown }): Promise<{ device: Device; line: string }> {
  const type = input.type as DeviceType;
  const entry = DEVICE_SERVICES[type] && services.get(DEVICE_SERVICES[type].service);
  if (!entry?.connector) throw new Problem('setup', 'Choose a phone, a computer or a browser.');
  const name = String(input.name ?? '').trim().slice(0, 80) || { android: 'Android phone', iphone: 'iPhone', browser: 'Browser' }[type];
  const c = await addConnection(deps, entry, { name });
  const id = randomId(12);
  const key = randomId(40);
  await deps.secrets.set(secretName(id), { key });
  const device: Device = { pk: 'DEVICES', sk: id, id, type, name, connection: c.id, createdAt: deps.now().toISOString() };
  await deps.table.put(device as unknown as Row);
  await deps.table.change('CONNECTIONS', c.id, { set: { device: id }, mustExist: true });
  // A new phone or computer starts with the numbers that are left out on the owner's other phones and computers. Else
  // the first thing it sends could be the messages of a person the owner wanted left out, and the archive never deletes.
  // That holds for a phone that was removed, too: it may be the same one that is connected again.
  if (type !== 'browser') {
    const there: LeftRow[] = [];
    for (const other of await listDevices(deps)) if (other.id !== id && other.type !== 'browser') there.push(...(await leftRows(deps, `DEV#${other.id}`)));
    const taken: string[] = [];
    const take = async (l: LeftRow): Promise<void> => {
      if (!l.out || taken.some((n) => sameAddress(n, l.number))) return;
      taken.push(l.number);
      await setLeftOut(deps, entry, device, { number: l.number, name: l.name, out: true, at: l.since });
    };
    for (const l of there) await take(l);
    // Unless it was taken back since then on a phone that is still there.
    const gone = await leftRows(deps, GONE);
    for (const l of gone) if (!there.some((t) => !t.out && t.changedAt > l.changedAt && sameAddress(t.number, l.number))) await take(l);
    // Of a number that is archived again nothing from before that moment comes in here either. The newest word counts.
    for (const l of [...there, ...gone].filter((x) => !x.out).sort((a, b) => (a.changedAt > b.changedAt ? -1 : 1))) {
      if (taken.some((n) => sameAddress(n, l.number))) continue;
      taken.push(l.number);
      await deps.table.put({ ...l, pk: `DEV#${id}` });
    }
  }
  return { device, line: await deviceLine(deps, device, key) };
}

/** Makes a new key. The old one stops working at once. */
export async function newKey(deps: Deps, d: Device): Promise<string> {
  const key = randomId(40);
  await deps.secrets.set(secretName(d.id), { key });
  await deps.table.change('DEVICES', d.id, { set: { keyAt: deps.now().toISOString() }, mustExist: true });
  keys.delete(d.id);
  return deviceLine(deps, d, key);
}

export async function renameDevice(deps: Pick<Deps, 'table'>, d: Device, name: unknown): Promise<void> {
  const n = String(name ?? '').trim().slice(0, 80);
  if (!n) throw new Problem('setup', 'Give it a name.');
  await deps.table.change('DEVICES', d.id, { set: { name: n }, mustExist: true });
  await deps.table.change('CONNECTIONS', d.connection, { set: { name: n }, mustExist: true });
}

/**
 * Takes the key back and forgets the device. Everything it sent stays in the archive, and the numbers that were left out
 * on it are kept for the next phone. The newest word about a number counts, on whichever phone it was said. A browser
 * copies pages, not people, so nothing of it is handed on.
 */
export async function removeDevice(deps: Deps, d: Device): Promise<void> {
  const gone = await leftRows(deps, GONE);
  for (const l of d.type === 'browser' ? [] : await leftRows(deps, `DEV#${d.id}`)) {
    const have = gone.find((g) => sameAddress(g.number, l.number));
    if (!have || have.changedAt < l.changedAt) await deps.table.put({ ...l, pk: GONE, sk: have?.sk ?? l.sk });
  }
  await deps.table.remove('DEVICES', d.id); // from here on nothing of it is taken any more
  await deps.secrets.remove(secretName(d.id));
  keys.delete(d.id);
  const { rows } = await deps.table.query(`DEV#${d.id}`);
  for (const r of rows) await deps.table.remove(r.pk, r.sk);
  await removeConnection(deps, d.connection);
}

// --- Left-out numbers ------------------------------------------------------------------------------------------------------

const leftKey = (number: string) => `LEFT#${number.toLowerCase().replace(/[\s().-]/g, '').slice(0, 200)}`;

/**
 * Writes down that a number is left out, or that it no longer is. The newest change counts, wherever it was made. That a
 * number was left out, and since when, becomes an item of the archive too. A number that is archived again counts from
 * that moment on, unless the person wants the `older` messages too: only the helper on the computer can still bring them.
 */
export async function setLeftOut(deps: Deps, entry: Entry, d: Device, change: { readonly number: string; readonly name?: string; readonly out: boolean; readonly at: string; readonly older?: boolean }): Promise<void> {
  const number = change.number.trim().slice(0, 200);
  if (!number) throw new Problem('setup', 'Give a phone number or an address.');
  // A device's clock may be wrong. A change is never later than now, or nothing could change it again.
  const now = deps.now().toISOString();
  const at = change.at > now ? now : change.at;
  // The same number may be written in another way on the phone and on the page. Its row keeps the first spelling.
  const rows = await leftRows(deps, `DEV#${d.id}`);
  const have = rows.find((r) => r.sk === leftKey(number)) ?? rows.find((r) => sameAddress(r.number, number));
  if (have && ((have.changedAt >= at && have.changedAt <= now) || have.out === change.out)) return;
  if (!have && !change.out) return;
  const since = change.out ? at : (have?.since ?? at);
  const spelled = have?.number ?? number;
  const sk = have?.sk ?? leftKey(number);
  const name = change.name ?? have?.name;
  // Taken back before the device said its first word: nothing was left out yet, and a slip in typing costs no message.
  const unused = !d.seenAt && have !== undefined && have.since >= d.createdAt;
  const older = !change.out && (unused || (change.older === true && d.type === 'iphone'));
  const record = { number: spelled, ...(name ? { name: name.slice(0, 100) } : {}), out: change.out, since, changedAt: at, ...(older ? { older } : {}) };
  const c = await getConnection(deps, d.connection);
  if (c) {
    await keep(deps, originOf(entry, c, DEVICE_SERVICES[d.type].way), {
      sourceId: `left out ${sk.slice(5)}`,
      version: `${change.out ? 'out' : 'in'} ${at}`,
      kind: 'file',
      account: await nameOf(deps, d),
      sentAt: at,
      title: change.out ? `Messages with ${spelled} are left out from now on` : `Messages with ${spelled} are archived again${older ? ', also the older ones that were left out' : ' from now on'}`,
      original: { name: 'left-out.json', type: 'application/json', data: JSON.stringify(record) },
    });
  }
  await deps.table.put({ pk: `DEV#${d.id}`, sk, ...record });
}

// --- Requests of a device --------------------------------------------------------------------------------------------------

const keys = new Map<string, { key: string; at: number; keyAt?: string }>();

/** Finds the device and checks its signature. Nothing of the request is read before. */
export async function signedDevice(deps: Deps, r: Pick<HookRequest, 'method' | 'headers' | 'body'>, path: string): Promise<Device> {
  const id = r.headers[DEVICE_HEADER] ?? '';
  const device = /^[a-z0-9]{12}$/.test(id) ? await getDevice(deps, id) : undefined;
  if (!device) throw new WrongSignature('This device is not connected any more. Connect it again on the web page.');
  const keyAt = (device as { keyAt?: string }).keyAt;
  let k = keys.get(id);
  if (!k || k.keyAt !== keyAt || Date.now() - k.at > 10 * 60_000) {
    const s = await deps.secrets.get(secretName(id));
    k = { key: s?.key ?? '', at: Date.now(), keyAt };
    keys.set(id, k);
  }
  const time = r.headers[TIME_HEADER];
  if (!k.key || !sameSecret(signDevice(k.key, time ?? '', r.method, path, r.body), (r.headers[SIGNATURE_HEADER] ?? '').trim().toLowerCase())) throw new WrongSignature('The key of this device is wrong. Connect it again on the web page.');
  // After the signature, so that only the real device learns that its clock is wrong.
  checkTime(time, deps.now(), 10);
  return device;
}

export interface DeviceFile {
  readonly name: string;
  readonly type?: string;
  readonly sha256?: string;
  readonly size?: number;
  /** The bytes as base64, for small files. */
  readonly data?: string;
}
export interface DeviceItem {
  readonly id: string;
  readonly version?: string;
  readonly kind?: Kind;
  /** The phone's own number or address. */
  readonly account?: string;
  /** A fixed mark of the phone, from a computer that may hold the backups of several. */
  readonly phone?: string;
  readonly from?: Person;
  readonly to?: readonly Person[];
  readonly sentAt?: string;
  readonly conversation?: { readonly id: string; readonly name?: string };
  readonly direction?: 'in' | 'out';
  readonly title?: string;
  readonly text?: string;
  /** The record exactly as the device's store holds it, as text. */
  readonly original?: string;
  readonly files?: readonly DeviceFile[];
  readonly extra?: Readonly<Record<string, string | number | boolean>>;
  /**
   * True: the device had written down for itself that this message was deleted, and now it is there again. Only that
   * takes the mark of a deletion away. A device that sees the message for the first time knows nothing of a deletion.
   */
  readonly backAgain?: boolean;
}
/**
 * What became of one item. stored, known, left-out and refused are final: the device forgets the item. files-missing:
 * upload the files named and send it again. later: the archive is at work on it, or had no time left; send it again
 * with the next request. failed: the archive couldn't take this one now; send it again later, and go on with the others.
 */
export type ItemResult = { readonly id: string; readonly result: 'stored' | 'known' | 'left-out' | 'files-missing' | 'refused' | 'later' | 'failed'; readonly message?: string; readonly missing?: readonly string[] };

const KINDS: readonly Kind[] = ['message', 'deletion', 'call', 'recording', 'post', 'file'];
const HASH = /^[0-9a-f]{64}$/;

/** True if everybody but the owner of the phone is left out. A group with somebody else in it is kept. */
export function isLeftOut(item: Pick<DeviceItem, 'from' | 'to' | 'account' | 'direction'>, numbers: readonly string[]): boolean {
  if (!numbers.length) return false;
  const all = item.direction === 'out' ? (item.to ?? []) : [...(item.from ? [item.from] : []), ...(item.to ?? []).filter((p) => p.address && item.account && !sameAddress(p.address, item.account))];
  const named = all.map((p) => p.address ?? '').filter((a) => a);
  const others = named.filter((a) => !(item.account && sameAddress(a, item.account)));
  // A phone can be wrong about its own number. That must never make the only other person disappear.
  const who = others.length ? others : named;
  return who.length > 0 && who.every((a) => numbers.some((n) => sameAddress(n, a)));
}

/** Of the numbers that are archived again those that were not yet when this message was sent. A deletion says beside its own time when that was. */
function outWhenSent(i: DeviceItem, again: readonly ArchivedAgain[]): string[] {
  const sent = isoDate((i.extra as { firstSentAt?: unknown } | null | undefined)?.firstSentAt ?? i.sentAt);
  return again.filter((a) => !sent || sent < a.from).map((a) => a.number);
}

/**
 * Attachments out of what came with the request or was uploaded before. Names the ones that are missing. `bytes`: how
 * much of it lies in uploaded files. `check`: read each uploaded file once and compare it with its SHA-256; a damaged
 * one is removed, so that the device gets a new address for it.
 */
async function filesOf(deps: Deps, d: Device, files: readonly DeviceFile[], check: boolean): Promise<{ attachments: Attachment[]; missing: string[]; used: string[]; bytes: number }> {
  const attachments: Attachment[] = [];
  const missing: string[] = [];
  const used: string[] = [];
  let bytes = 0;
  for (const f of files) {
    const name = String(f.name ?? '').slice(0, 300) || 'file';
    const type = f.type || typeOfName(name);
    if (typeof f.data === 'string') {
      const data = Buffer.from(f.data, 'base64');
      if (f.sha256 && sha256(data) !== f.sha256) missing.push(f.sha256);
      else attachments.push({ name, type, data });
      continue;
    }
    const hash = String(f.sha256 ?? '');
    const key = deviceFile(d.id, hash);
    const there = HASH.test(hash) ? await deps.intake.head(key) : undefined;
    if (!there) {
      missing.push(hash);
      continue;
    }
    if (check && (await hashOf(await deps.intake.stream(key))) !== hash) {
      await deps.intake.remove(key);
      missing.push(hash);
      continue;
    }
    bytes += there.size;
    used.push(key);
    attachments.push({ name, type, data: () => deps.intake.stream(key) });
  }
  return { attachments, missing, used, bytes };
}

const text = (v: unknown, most: number): string | undefined => (typeof v === 'string' && v !== '' ? v.slice(0, most) : undefined);
const personOf = (p: Person | undefined): Person | undefined => (p && typeof p === 'object' ? { ...(text(p.name, 200) ? { name: text(p.name, 200) } : {}), ...(text(p.address, 300) ? { address: text(p.address, 300) } : {}) } : undefined);

/** What the messages of this device are filed under without a number of its own. */
async function nameOf(deps: Deps, d: Device): Promise<string> {
  if (d.filed?.name === d.name) return d.filed.as;
  const as = await nameOfItsOwn(deps, d.connection, d.name);
  await deps.table.change('DEVICES', d.id, { set: { filed: { name: d.name, as } }, mustExist: true });
  return as;
}

function captured(account: string, i: DeviceItem, attachments: readonly Attachment[]): Captured {
  const { files: _files, original: _original, ...rest } = i;
  const hashes = (i.files ?? []).map((f) => f.sha256 ?? (f.data ? sha256(Buffer.from(f.data, 'base64')) : ''));
  const kind = i.kind ?? 'message';
  return {
    sourceId: i.id,
    // Names from the address book may change later; they don't make a new version.
    version: i.version ?? (kind === 'deletion' ? 'deleted' : versionOf({ text: i.text, title: i.title, sentAt: i.sentAt, hashes })),
    kind,
    account,
    sender: personOf(i.from),
    recipients: (i.to ?? []).slice(0, 500).map((p) => personOf(p) ?? {}),
    sentAt: isoDate(i.sentAt),
    conversation: i.conversation?.id ? { id: String(i.conversation.id).slice(0, 300), ...(i.conversation.name ? { name: String(i.conversation.name).slice(0, 300) } : {}) } : undefined,
    direction: i.direction === 'in' || i.direction === 'out' ? i.direction : undefined,
    title: text(i.title, 2000),
    text: text(i.text, 1_000_000),
    original: { name: 'message.json', type: 'application/json', data: i.original ?? JSON.stringify({ ...rest, files: (i.files ?? []).map((f, n) => ({ name: f.name, type: f.type, sha256: hashes[n] })) }) },
    attachments,
    extra: Object.fromEntries(Object.entries(i.extra ?? {}).slice(0, 30).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)).map(([k, v]) => [k.slice(0, 60), typeof v === 'string' ? v.slice(0, 2000) : v])),
  };
}

async function deviceEntry(deps: Deps, services: Services, d: Device): Promise<{ c: Connection; entry: Entry }> {
  const c = await getConnection(deps, d.connection);
  const entry = services.get(DEVICE_SERVICES[d.type].service);
  if (!c || !entry) throw new WrongSignature('This device is not connected any more. Connect it again on the web page.');
  return { c, entry };
}

/** The button cuts a longer web address here. */
const LONGEST_ADDRESS = 2000;

/**
 * What the key of a browser may send: a web page as it was at one click. It belongs to the website of its address, whatever
 * else the item says, and names nobody. Undefined if the item is something else, or its address isn't the one it is numbered by.
 */
function pageOf(i: DeviceItem): DeviceItem | undefined {
  const address = typeof i.extra?.address === 'string' ? i.extra.address : '';
  if (i.kind !== 'file' || !/^https?:\/\//i.test(address) || !URL.canParse(address)) return undefined;
  // The number of a page is its address. A longer one than 300 signs is told apart by its SHA-256.
  const long = /^(.{230})#([0-9a-f]{64})$/s.exec(i.id);
  const fits = i.id === address || (address.length > 300 && long?.[1] === address.slice(0, 230) && (address.length >= LONGEST_ADDRESS || long[2] === sha256(address)));
  if (!fits) return undefined;
  return { id: i.id, version: i.version, kind: 'file', account: new URL(address).hostname, sentAt: i.sentAt, title: i.title, text: i.text, original: i.original, files: i.files, extra: i.extra };
}

/** The time of a click, which puts the states of a page in their order. The clock of a computer may run ahead; a click is never later than now. */
function clickedAt(deps: Pick<Deps, 'now'>, takenAt: string | undefined): string | undefined {
  const now = deps.now().toISOString();
  return takenAt && takenAt > now ? now : takenAt;
}

/**
 * Where a state belongs that the archive gets only after the deletion of its message, from a device that doesn't say that
 * the message is back: right before the deletion. It comes from a first look at an older copy, or at what a deletion
 * left behind, and is no sign that the message is there again.
 */
async function beforeDeletion(deps: Deps, service: string, m: Captured): Promise<string | undefined> {
  if (m.kind === 'deletion') return undefined;
  const { versions, deletedAt } = await versionsOf(deps, sourceKey(service, m.account, m.sourceId));
  const deletion = deletedAt === undefined ? undefined : versions.findLast((v) => v.kind === 'deletion' && !v.completes);
  return deletion && new Date(Date.parse(deletion.capturedAt) - 1).toISOString();
}

interface Taking {
  readonly d: Device;
  readonly name: string;
  readonly origin: ReturnType<typeof originOf>;
  readonly service: string;
  readonly numbers: readonly string[];
  readonly again: readonly ArchivedAgain[];
  /** The names of the phones without a number of their own, by their marks. */
  readonly names: Map<string, Promise<string>>;
}

/** What the messages of this phone are filed under without a number. A computer may hold the backups of several. */
function nameFor(deps: Deps, t: Taking, phone: string | undefined): Promise<string> {
  if (!phone) return Promise.resolve(t.name);
  let name = t.names.get(phone);
  if (!name) t.names.set(phone, (name = nameOfItsOwn(deps, t.d.connection, t.d.name, phone)));
  return name;
}

/**
 * One item. `door`: there is little time, so an item with large files is only written down for the worker, and after
 * `until` nothing more is begun. `used`: uploaded files that are no longer needed once the whole request is through.
 */
async function takeOne(deps: Deps, t: Taking, i: DeviceItem, door: { readonly until: number } | undefined, used: Set<string>): Promise<ItemResult & { readonly waits?: boolean }> {
  const id = typeof i?.id === 'string' ? i.id.slice(0, 300) : '';
  const person = (p: unknown): boolean => typeof p === 'object' && p !== null && !Array.isArray(p);
  if (!id || (i.kind !== undefined && !KINDS.includes(i.kind)) || (i.from !== undefined && !person(i.from)) || (i.to !== undefined && (!Array.isArray(i.to) || !i.to.every(person))) || (i.files !== undefined && (!Array.isArray(i.files) || i.files.some((f) => !f || typeof f !== 'object')))) {
    return { id, result: 'refused', message: 'This item has no id, or a field of it has the wrong form.' };
  }
  const saves = t.d.type === 'browser';
  if (saves) {
    const page = pageOf({ ...i, id });
    if (!page) return { id, result: 'refused', message: 'The button in the browser saves web pages, each under its own address, and nothing else.' };
    i = page;
  }
  try {
    if (isLeftOut(i, t.numbers)) return { id, result: 'left-out' };
    // Known already: said before any file is looked at, so a device asks first and uploads only what is wanted.
    const uploaded = (i.files ?? []).filter((f) => typeof f?.data !== 'string' && HASH.test(String(f?.sha256 ?? ''))).map((f) => deviceFile(t.d.id, String(f.sha256)));
    const storeRow = storeRowOf(text(i.original, Infinity));
    // A saved page belongs to its website, whichever browser saved it. Only messages are filed under a phone.
    const site = saves ? text(i.account, 300) : undefined;
    const phone = t.d.type === 'iphone' ? text(i.phone, 100) : undefined;
    const account = site ?? await filedUnder(deps, { service: t.service, connection: t.d.connection, sourceId: id, sent: text(i.account, 300), storeRow, phone, name: () => nameFor(deps, t, phone) });
    const asked = captured(account, { ...i, id }, []);
    if (isLeftOut(i, [...t.numbers, ...outWhenSent(i, t.again)]) && !(await isKnown(deps, t.service, { account, sourceId: id }))) return { id, result: 'left-out' };
    if (await isKnown(deps, t.service, asked)) {
      for (const key of uploaded) used.add(key);
      // A message that came back after its deletion is sent as the state it was in before, and the device says so.
      if (asked.kind === 'deletion' || i.backAgain === true) await seenAgain(deps, t.service, asked);
      return { id, result: 'known' };
    }
    if (door && deps.now().getTime() > door.until) return { id, result: 'later' };
    const look = await filesOf(deps, t.d, i.files ?? [], false);
    if (look.missing.length) return { id, result: 'files-missing', missing: look.missing };
    if (door && look.bytes > AT_THE_DOOR) {
      const body = Buffer.from(JSON.stringify({ ...i, id }));
      await deps.intake.put(`${waitingItems(t.d.id)}${sha256(body)}.json`, body, { type: 'application/json' });
      return { id, result: 'later', waits: true };
    }
    const { attachments, missing, used: mine } = look.bytes ? await filesOf(deps, t.d, i.files ?? [], true) : look;
    if (missing.length) return { id, result: 'files-missing', missing };
    const versionAt = saves ? clickedAt(deps, isoDate(i.sentAt)) : i.backAgain === true ? undefined : await beforeDeletion(deps, t.service, asked);
    const k = await keep(deps, t.origin, { ...captured(account, { ...i, id }, attachments), ...(versionAt ? { versionAt } : {}) }, { lateFile: (i.extra as { fileCameLater?: unknown } | null | undefined)?.fileCameLater === true, storeRow, phone });
    for (const key of mine) used.add(key);
    return { id, result: k.result === 'stored' ? 'stored' : 'known' };
  } catch (err) {
    if (err instanceof Problem && err.kind === 'format') return { id, result: 'refused', message: err.message };
    // One item the archive stumbles over doesn't hold up the others. The device keeps it and sends it again.
    deps.log({ event: 'device-item-error', device: t.d.id, ...logError(err) });
    return { id, result: 'failed', message: 'The archive could not take this one now. Send it again later.' };
  }
}

async function taking(deps: Deps, services: Services, d: Device): Promise<Taking & { readonly c: Connection; readonly entry: Entry }> {
  const { c, entry } = await deviceEntry(deps, services, d);
  return { d, c, entry, name: await nameOf(deps, d), service: entry.about.id, origin: originOf(entry, c, DEVICE_SERVICES[d.type].way), numbers: (await leftOutOf(deps, d.id)).map((l) => l.number), again: await againOf(deps, d.id), names: new Map() };
}

/**
 * Takes up to 100 items at the door. Each gets an answer of its own, and the request is always answered in time: what
 * can't be done in it is answered with "later". The device forgets only what is stored, known, left out or refused.
 */
export async function takeItems(deps: Deps, services: Services, d: Device, items: unknown): Promise<ItemResult[]> {
  if (!Array.isArray(items) || items.length > 100) throw new Problem('format', 'Send a list of at most 100 items.');
  const t = await taking(deps, services, d);
  const door = { until: deps.now().getTime() + DOOR_MS };
  const used = new Set<string>();
  const results: ItemResult[] = [];
  let waits = false;
  for (const i of items as DeviceItem[]) {
    const { waits: w, ...r } = await takeOne(deps, t, i, door, used);
    if (w) waits = true;
    results.push(r);
  }
  // Only now: the same file may belong to several items of one request.
  for (const key of used) await deps.intake.remove(key);
  const stored = results.filter((r) => r.result === 'stored').length;
  await countArrivals(deps, t.entry, t.c, stored);
  if (stored) await deps.starter.start({ do: 'index' });
  if (waits) await deps.starter.start({ do: 'device', device: d.id });
  await seen(deps, d);
  deps.log({ event: 'device-items', device: d.id, type: d.type, items: items.length, stored, leftOut: results.filter((r) => r.result === 'left-out').length, later: results.filter((r) => r.result === 'later').length, failed: results.filter((r) => r.result === 'failed').length });
  return results;
}

/**
 * The worker's part: items with large files that the door wrote down. It has the time to read each file. The device
 * learns what became of them when it sends them again: "known", or "files-missing" if a file arrived damaged.
 */
export async function takeWaitingItems(deps: Deps, services: Services, deviceId: string, budgetMs: number): Promise<{ stored: number; more: boolean }> {
  const d = await getDevice(deps, deviceId);
  if (!d) return { stored: 0, more: false };
  const t = await taking(deps, services, d);
  const until = deps.now().getTime() + budgetMs - 60_000;
  const used = new Set<string>();
  let stored = 0;
  let more = false;
  const { files } = await deps.intake.list(waitingItems(d.id), { limit: 1000 });
  for (const f of files) {
    if (deps.now().getTime() > until) {
      more = true;
      break;
    }
    const body = await deps.intake.read(f.key);
    let item: DeviceItem | undefined;
    try {
      item = body && (JSON.parse(Buffer.from(body).toString('utf8')) as DeviceItem);
    } catch {
      item = undefined;
    }
    const r = item ? await takeOne(deps, t, item, undefined, used) : undefined;
    if (r?.result === 'stored') stored += 1;
    // What failed stays written down and is tried by the next start; the device sends it again as well.
    if (r?.result !== 'failed') await deps.intake.remove(f.key);
  }
  for (const key of used) await deps.intake.remove(key);
  await countArrivals(deps, t.entry, t.c, stored);
  if (stored) await deps.starter.start({ do: 'index' });
  deps.log({ event: 'device-waiting-items', device: d.id, type: d.type, items: files.length, stored });
  return { stored, more };
}

/** Addresses for files that are too large to stand in a request. */
export async function askForFiles(deps: Deps, d: Device, files: unknown): Promise<Array<{ sha256: string; have: boolean; url?: string; headers?: Readonly<Record<string, string>> }>> {
  if (!Array.isArray(files) || files.length > 100) throw new Problem('format', 'Send a list of at most 100 files.');
  const out = [];
  for (const f of files as DeviceFile[]) {
    const hash = String(f?.sha256 ?? '');
    const size = Number(f?.size);
    if (!HASH.test(hash) || !Number.isInteger(size) || size < 0 || size > LARGEST_FILE) throw new Problem('format', 'Each file needs its SHA-256 in small letters and its size, up to 2 GB.');
    const key = deviceFile(d.id, hash);
    const have = await deps.intake.head(key);
    if (have?.size === size) out.push({ sha256: hash, have: true });
    else out.push({ sha256: hash, have: false, ...(await deps.intake.uploadLink(key, { seconds: 3600, type: cleanType(f.type, ''), size })) });
  }
  return out;
}

export interface DeviceSettings {
  /** The owner paused this connection: go on collecting, send later. */
  readonly paused: boolean;
  readonly leftOut: ReadonlyArray<{ readonly number: string; readonly since: string }>;
  /** Numbers that were left out before: what was sent before `from` stays out. */
  readonly archivedAgain: readonly ArchivedAgain[];
  /** Send a report at least this often. */
  readonly reportHours: number;
  /** The archive's clock. */
  readonly now: string;
}
export async function deviceSettings(deps: Deps, d: Device): Promise<DeviceSettings> {
  const c = await getConnection(deps, d.connection);
  return { paused: c?.state === 'paused', leftOut: (await leftOutOf(deps, d.id)).map(({ number, since }) => ({ number, since })), archivedAgain: await againOf(deps, d.id), reportHours: 12, now: deps.now().toISOString() };
}

/** The daily word of a phone or computer: it runs, and how it is. */
export async function takeReport(deps: Deps, services: Services, d: Device, r: Record<string, unknown>): Promise<DeviceSettings> {
  const { entry } = await deviceEntry(deps, services, d);
  // The key of a browser may be taken with a laptop. It decides about nobody whose messages are left out.
  for (const l of d.type !== 'browser' && Array.isArray(r.leftOut) ? (r.leftOut as Array<{ number?: unknown; name?: unknown; since?: unknown; at?: unknown; out?: unknown }>).slice(0, 1000) : []) {
    const at = isoDate(l.at ?? l.since) ?? deps.now().toISOString();
    if (typeof l.number === 'string' && l.number.trim()) await setLeftOut(deps, entry, d, { number: l.number, name: text(l.name, 100), out: l.out !== false, at });
  }
  const number = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
  const report: DeviceReport = {
    at: deps.now().toISOString(),
    version: text(r.version, 40),
    os: text(r.os, 80),
    waiting: number(r.waiting),
    lastItemAt: isoDate(r.lastItemAt),
    problems: (Array.isArray(r.problems) ? r.problems : []).filter((p): p is string => typeof p === 'string').slice(0, 10).map((p) => p.slice(0, 300)),
  };
  await seen(deps, d, Object.fromEntries(Object.entries(report).filter(([, v]) => v !== undefined)) as unknown as DeviceReport);
  await tellProblems(deps, d, report.problems);
  deps.log({ event: 'device-report', device: d.id, type: d.type, waiting: report.waiting, problems: report.problems.length });
  return deviceSettings(deps, d);
}

/**
 * What a phone or computer says is wrong with it reaches the owner by e-mail: when it is new, when it changed (once a
 * day at the most), and when it is over. In the first hour after it was added nothing is sent: what it still reports
 * when the hour is over is told then (`tellHeldProblems`). The words of a browser stand on its page only: its key is
 * easier to take than that of a phone, and an e-mail from the archive is trusted.
 */
async function tellProblems(deps: Deps, d: Device, problems: readonly string[]): Promise<void> {
  const now = deps.now();
  const text = problems.join('\n');
  const told = d.toldProblems;
  if (!text) {
    if (!told) return;
    await deps.table.change('DEVICES', d.id, { remove: ['toldProblems'], mustExist: true });
    await deps.notifier.tell({ subject: `Archive Suite: ${d.name} reports no problem any more`, text: `"${d.name}" no longer reports a problem.\n\n${await deps.address()}/devices` }).catch((err) => deps.log({ event: 'notice-error', ...logError(err) }));
    return;
  }
  if (told && (told.text === text || now.getTime() - Date.parse(told.at) < DAY)) return;
  if (!told && now.getTime() - Date.parse(d.createdAt) < SETTLING) return;
  await deps.table.change('DEVICES', d.id, { set: { toldProblems: { text, at: now.toISOString() } }, mustExist: true });
  await deps.notifier
    .tell({
      subject: `Archive Suite: ${d.name} reports a problem`,
      text: d.type === 'browser'
        ? `The button in the browser "${d.name}" reports a problem. What it says stands on the page Devices.\n\n${await deps.address()}/devices`
        : `"${d.name}" reports:\n\n${problems.map((p) => `- ${p}`).join('\n')}\n\nThese are the words of the ${d.type === 'android' ? 'app on the phone' : 'helper on the computer'}. Nothing is lost: messages wait on the device and are copied when the problem is gone.\n\n${await deps.address()}/devices`,
    })
    .catch((err) => deps.log({ event: 'notice-error', ...logError(err) }));
}

async function seen(deps: Deps, d: Device, report?: DeviceReport): Promise<void> {
  await deps.table.change('DEVICES', d.id, { set: { seenAt: deps.now().toISOString(), ...(report ? { report } : {}) }, ...(d.told ? { remove: ['told'] } : {}), mustExist: true });
  if (d.told) await deps.notifier.tell({ subject: `Archive Suite: ${d.name} is back`, text: `"${d.name}" has reported again. What waited on it is being copied now.\n\n${await deps.address()}/devices` });
}

/** The problems of the first hour of a phone or computer, as far as its last report still names them. */
export async function tellHeldProblems(deps: Deps): Promise<number> {
  let told = 0;
  for (const d of await listDevices(deps)) {
    if (d.toldProblems || !d.report?.problems?.length || deps.now().getTime() - Date.parse(d.createdAt) < SETTLING) continue;
    await tellProblems(deps, d, d.report.problems);
    told += 1;
  }
  return told;
}

/** Tells the owner once about each phone or computer that has said nothing for a day. */
export async function checkSilentDevices(deps: Deps): Promise<number> {
  let told = 0;
  for (const d of await listDevices(deps)) {
    if (d.type === 'browser' || d.told || deps.now().getTime() - Date.parse(d.seenAt ?? d.createdAt) <= SILENT_AFTER) continue;
    if ((await getConnection(deps, d.connection))?.state !== 'on') continue;
    if (!(await deps.table.change('DEVICES', d.id, { set: { told: true }, when: { told: undefined }, mustExist: true }))) continue;
    told += 1;
    await deps.notifier
      .tell({
        subject: d.seenAt ? `Archive Suite: nothing from ${d.name} for a day` : `Archive Suite: ${d.name} has never reported`,
        text: d.seenAt
          ? `"${d.name}" hasn't reported since ${d.seenAt.slice(0, 16).replace('T', ' ')} (UTC). ${d.type === 'android' ? 'Is the phone switched on and online? Open the app once.' : 'Is the computer switched on and online?'} Nothing is lost: messages wait on the device and are copied when it is back.\n\n${await deps.address()}/devices`
          : `"${d.name}" was added on ${d.createdAt.slice(0, 16).replace('T', ' ')} (UTC) and has never reported. ${d.type === 'android' ? 'Was the code scanned in the app on the phone?' : 'Was the line pasted into the helper on the computer?'} Until then nothing of it is copied. If it isn't wanted any more, remove it on the page.\n\n${await deps.address()}/devices`,
      })
      .catch((err) => deps.log({ event: 'notice-error', ...logError(err) }));
  }
  return told;
}
