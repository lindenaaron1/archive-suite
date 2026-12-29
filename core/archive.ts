/**
 * Keeps an item: the original, the attachments, then item.json, then the rows of the catalogue. The rows come last and
 * all at once, so an item counts as kept only when everything of it is stored; a run that broke off is simply repeated.
 * The same item is never stored twice, a changed one becomes a new version, and nothing is ever deleted.
 */
import { Problem, type Attachment, type Captured, type Kind } from './contract.js';
import { LATER, WITHOUT_IT } from './careful/sturdy.js';
import { TOO_LARGE, TRIED_AGAIN, WAITS_FOR_RIGHT } from './http.js';
import { hashOf, isoDate, sha256, toBytes } from './ids.js';
import { itemFolder, itemId, sourceKey, type Item, type ItemFile, type ItemRow, type Way } from './item.js';
import type { Deps, NewRow, Row } from './store/types.js';
import { bareType, cleanType, safeName, tidyText } from './text.js';

/** Words kept in item.json. More than this is only in the original. */
const TEXT_LIMIT = 500_000;

export interface Origin {
  readonly connector: string;
  readonly service: string;
  readonly connection: { readonly id: string; readonly name: string };
  readonly way: Way;
}

export interface Kept {
  /**
   * known: it was in the archive already. gone: the service no longer had it, so there was nothing to keep.
   * incomplete: it was to complete an earlier copy, and a file of it still can't be had; nothing was stored.
   */
  readonly result: 'stored' | 'known' | 'gone' | 'incomplete';
  readonly id: string;
  /** In the order of arrival. 0 for "gone" and "incomplete". */
  readonly versionNumber: number;
  /** Files that never came in all the tries, so that the item is kept without them. */
  readonly lost?: readonly string[];
}

type Head = { n: number; latest: string; deletedAt?: string };
type Part = Pick<Deps, 'archive' | 'table' | 'now'>;

/**
 * SRC#<source> / V#<number>: one row for each version of a message, numbered in the order of arrival. A row is written
 * with `pending` before the files, so that two versions that arrive at the same moment never get the same number, and
 * again without it when the item is complete.
 */
interface VersionEntry extends Row {
  readonly id: string;
  readonly capturedAt: string;
  readonly folder?: string;
  readonly kind?: Kind;
  readonly sentAt?: string;
  readonly versionAt?: string;
  readonly pending?: boolean;
  /** A file of it couldn't be fetched, so it isn't stored yet: how often, and since when. */
  readonly trouble?: { readonly tries: number; readonly since: string };
  /** The same version as the one before it, with a file that was missing there. */
  readonly completes?: boolean;
  /** Of a deletion: a device sent a state from before it again, so the message is there again since this time. */
  readonly backAt?: string;
  /** Of a deletion: a device sent it again, so the message was deleted once more. States up to this time no longer say that it is there. */
  readonly againAt?: string;
}

/** After so many tries over so long a time, an item is kept without the file that never came. */
const FILE_TRIES = 5;
const FILE_TIME = 86_400_000;

/** Behind the version of a copy that completes an earlier one, and of the ones after it. */
const complete = (n: number): string => (n > 1 ? ` complete ${n}` : ' complete');

export const versionKey = (n: number): string => `V#${String(n).padStart(6, '0')}`;
const numberOf = (r: Pick<Row, 'sk'>): number => Number(r.sk.slice(2));
/** The place of a version among the others: the service's own time of it where known, else when it arrived. */
const placeOf = (r: Pick<VersionEntry, 'versionAt' | 'capturedAt' | 'sk'>): string => `${r.versionAt ?? r.capturedAt} ${r.sk}`;

async function versionRows(deps: Pick<Deps, 'table'>, source: string): Promise<VersionEntry[]> {
  const out: VersionEntry[] = [];
  let after: string | undefined;
  do {
    const r = await deps.table.query<VersionEntry>(`SRC#${source}`, { begins: 'V#', after });
    out.push(...r.rows);
    after = r.next;
  } while (after);
  return out;
}

export function versionFor(item: Pick<Captured, 'version' | 'kind' | 'original'>): string {
  if (item.version !== undefined && item.version !== '') return item.version;
  if (item.kind === 'deletion') return 'deleted';
  if (typeof item.original.data === 'function') throw new Problem('format', 'An item without its bytes needs a version.');
  return sha256(item.original.data).slice(0, 32);
}

export async function isKnown(deps: Pick<Deps, 'table'>, connector: string, item: Pick<Captured, 'account' | 'sourceId' | 'version'>): Promise<boolean> {
  if (item.version === undefined) return (await deps.table.get(`SRC#${sourceKey(connector, item.account, item.sourceId)}`, 'HEAD')) !== undefined;
  return (await deps.table.get(`ITEM#${itemId(connector, item.account, item.sourceId, item.version)}`, 'META')) !== undefined;
}

const itemAt = async (deps: Pick<Deps, 'archive'>, row: ItemRow): Promise<Item | undefined> => {
  const json = await deps.archive.read(`${row.folder}item.json`);
  return json && (JSON.parse(Buffer.from(json).toString('utf8')) as Item);
};

/** The last completion of the copy in `row`, or this itself. `next`: the version of one more. */
async function lastCopy(deps: Pick<Deps, 'table' | 'archive'>, connector: string, c: Captured, row: ItemRow): Promise<{ item?: Item; row: ItemRow; next: string }> {
  const version = versionFor(c);
  for (let n = 1; ; n++) {
    const next = version + complete(n);
    const item = await itemAt(deps, row);
    const later = item?.missing?.length ? await deps.table.get<ItemRow>(`ITEM#${itemId(connector, c.account, c.sourceId, next)}`, 'META') : undefined;
    if (!later) return { item, row, next };
    row = later;
  }
}

/**
 * Is exactly this item there already, so that `keep` would find nothing to do? One that may bring a file that was missing
 * (`completes`) is there when none is missing in its last completion, or when what is missing there still can't be had.
 */
export async function isStored(deps: Pick<Deps, 'table' | 'archive'>, connector: string, c: Captured): Promise<boolean> {
  const version = versionFor(c);
  const row = await deps.table.get<ItemRow>(`ITEM#${itemId(connector, c.account, c.sourceId, version)}`, 'META');
  if (!row || c.completes !== true) return row !== undefined;
  const last = await lastCopy(deps, connector, c, row);
  if (!last.item?.missing?.length) return true;
  // The first completion says also what is missing for good.
  if (last.row === row) return false;
  const count = (list: ReadonlyArray<{ readonly name: string }>, name: string): number => list.filter((x) => x.name === name).length;
  const have = last.item.files.filter((f) => f.role === 'attachment');
  for (const a of c.attachments ?? []) {
    if (count(c.attachments!, a.name) <= count(have, a.name)) continue;
    try {
      const data = await load(a);
      if (!(data instanceof Uint8Array) && typeof data !== 'string') await data[Symbol.asyncIterator]().return?.();
      return false;
    } catch (err) {
      // Another trouble is for `keep`, which says so.
      if (!isMissing(err)) return false;
    }
  }
  return true;
}

const isGone = (err: unknown): err is Problem => err instanceof Problem && err.kind === 'gone';
/** A file that is kept as "missing" with the reason: the service no longer has it, or it is larger than the connector allows. */
const isMissing = (err: unknown): err is Problem => isGone(err) || (err instanceof Problem && err.more.code === TOO_LARGE);

/** A server that has a fault, doesn't answer or breaks off. It may be this one file, while the service works. */
const inTrouble = (err: unknown): err is Problem => err instanceof Problem && err.more.code !== WITHOUT_IT && err.more.code !== LATER && (err.kind === 'network' || (err.kind === 'service' && (err.more.status ?? 0) >= 500));

/**
 * `givesUp`: for connectors that don't look after such files themselves (core/careful, connectors/_shared/calls.ts). A
 * file in trouble breaks the run off, as nothing may be passed over; after a day of it the item is kept without the file.
 * `lateFile`: this state only adds a file that the one before it lacked. It is stored as its completion, not as an edit.
 * `storeRow`, `phone`: see `Item`.
 */
export async function keep(deps: Part, origin: Origin, c: Captured, how: { readonly givesUp?: () => boolean; readonly lateFile?: boolean; readonly storeRow?: string; readonly phone?: string } = {}): Promise<Kept> {
  if (!c.sourceId || !c.account) throw new Problem('format', 'The service sent an item without a number or an account.');
  const asSent = versionFor(c);
  const firstId = itemId(origin.connector, c.account, c.sourceId, asSent);
  const first = await deps.table.get<ItemRow>(`ITEM#${firstId}`, 'META');
  // Fetched again for a file that was missing: a copy of its own beside the last one, if that one really misses a file.
  const last = first && c.completes === true ? await lastCopy(deps, origin.connector, c, first) : undefined;
  const completes = last?.item?.missing?.length ? last.item : undefined;
  if (first && !completes) return { result: 'known', id: (last?.row ?? first).id, versionNumber: (last?.row ?? first).versionNumber };
  const version = completes ? last!.next : asSent;
  const id = completes ? itemId(origin.connector, c.account, c.sourceId, version) : firstId;

  const source = sourceKey(origin.connector, c.account, c.sourceId);
  const sent = isoDate(c.sentAt);
  // A completion stands right behind the copy it completes.
  const versionAt = isoDate(c.versionAt) ?? (completes ? (completes.versionAt ?? completes.capturedAt) : undefined);

  // The number and the folder are taken first. A run that broke off finds both again, also on another day.
  let mine: { n: number; folder: string; capturedAt: string; again: boolean; trouble?: VersionEntry['trouble'] } | undefined;
  for (let attempt = 0; attempt < 8 && !mine; attempt++) {
    const rows = await versionRows(deps, source);
    const own = rows.find((r) => r.id === id);
    const capturedAt = own?.capturedAt ?? deps.now().toISOString();
    const n = own ? numberOf(own) : rows.reduce((most, r) => Math.max(most, numberOf(r)), 0) + 1;
    const folder = own?.folder ?? itemFolder(origin.connector, sent ?? capturedAt, id);
    if (own || (await deps.table.putAll([{ row: { pk: `SRC#${source}`, sk: versionKey(n), id, folder, capturedAt, pending: true }, onlyNew: true }]))) mine = { n, folder, capturedAt, again: own !== undefined, trouble: own?.trouble };
  }
  if (!mine) throw new Problem('service', 'The archive was busy with other versions of the same message. It is tried again by itself.');
  const { folder, capturedAt } = mine;
  const versionNumber = mine.n;
  const sentAt = sent ?? capturedAt;

  const files: ItemFile[] = [];
  const missing: Array<{ name: string; reason: string }> = [];
  const taken = new Set<string>();
  const pathFor = (role: ItemFile['role'], name: string): string => {
    let clean = safeName(name);
    for (let n = 2; taken.has(`${role} ${clean.toLowerCase()}`); n++) clean = `${n}-${safeName(name)}`;
    taken.add(`${role} ${clean.toLowerCase()}`);
    return role === 'original' ? `original/${clean}` : `files/${clean}`;
  };
  /** The type as it is stored, and what the sender wrote if that was something else than a media type. */
  const typeOf = (type: string | undefined, name: string): Pick<ItemFile, 'type' | 'typeAsSent'> => {
    const clean = cleanType(type, name);
    return { type: clean, ...(type && bareType(clean) !== bareType(type) ? { typeAsSent: type.slice(0, 200) } : {}) };
  };
  const put = async (role: ItemFile['role'], path: string, name: string, type: string | undefined, data: Parameters<typeof deps.archive.put>[1]) => {
    const t = typeOf(type, name);
    const p = await deps.archive.put(folder + path, data, { type: t.type, onlyNew: true });
    files.push({ path, name, role, ...t, size: p.size, sha256: p.sha256 });
  };

  /** Uses a file that an earlier try stored before it broke off. */
  const useStored = async (role: ItemFile['role'], path: string, name: string, type: string | undefined): Promise<boolean> => {
    const there = mine.again ? await deps.archive.head(folder + path) : undefined;
    if (there) files.push({ path, name, role, ...typeOf(type, name), size: there.size, sha256: there.sha256 ?? (await hashOf(await deps.archive.stream(folder + path))) });
    return there !== undefined;
  };

  /** Takes a file that the copy before has from there. */
  const fromBefore = async (path: string, a: Attachment): Promise<boolean> => {
    const at = last!.row.folder + path;
    if (!completes!.files.some((f) => f.path === path && f.name === a.name) || !(await deps.archive.head(at))) return false;
    await put('attachment', path, a.name, a.type, await deps.archive.stream(at));
    return true;
  };

  const original = c.original.data;
  const originalPath = pathFor('original', c.original.name);
  let bytes: Parameters<typeof deps.archive.put>[1] | undefined;
  try {
    bytes = typeof original === 'function' ? await original() : toBytes(original);
  } catch (err) {
    if (!isGone(err)) throw err;
    // Deleted at the service in the meantime. What an earlier try copied before it broke off is kept all the same.
    if (!(await useStored('original', originalPath, c.original.name, c.original.type))) {
      // Nothing could be copied. The number is given back.
      await deps.table.remove(`SRC#${source}`, versionKey(versionNumber));
      return { result: 'gone', id, versionNumber: 0 };
    }
  }
  if (bytes !== undefined) await put('original', originalPath, c.original.name, c.original.type, bytes);
  const lost: string[] = [];
  /** Counts a try that ended at a file in trouble. True: enough of them, the item is kept without it. */
  const enough = async (err: unknown): Promise<boolean> => {
    if (completes || !inTrouble(err) || !how.givesUp?.()) return false;
    if (lost.length) return true;
    const trouble = { tries: (mine.trouble?.tries ?? 0) + 1, since: mine.trouble?.since ?? deps.now().toISOString() };
    await deps.table.change(`SRC#${source}`, versionKey(versionNumber), { set: { trouble }, mustExist: true });
    return trouble.tries >= FILE_TRIES && deps.now().getTime() - Date.parse(trouble.since) >= FILE_TIME;
  };
  /** Without a file that broke off it may be another version, which gets its own number. This one is taken when the file comes. */
  const another = async (err: unknown): Promise<void> => {
    if (err instanceof Problem && err.more.code === WITHOUT_IT && versionFor(c) !== asSent) await deps.table.remove(`SRC#${source}`, versionKey(versionNumber));
  };
  const without = (a: Attachment, err: Problem): void => {
    lost.push(a.name);
    missing.push({ name: a.name, reason: `This file couldn't be fetched in more than a day of trying, and is not asked for any more. ${err.message.replace(/ It is (fetched|tried) again by itself\.$/, '')}` });
  };
  const all = (c.attachments ?? []).map((a) => ({ a, path: pathFor('attachment', a.name) }));
  /** So many files of this name the copy before has. */
  const had = (name: string): number => completes?.files.filter((f) => f.role === 'attachment' && f.name === name).length ?? 0;
  const isNew = ({ a }: { a: Attachment }): boolean => all.filter((x) => x.a.name === a.name).length > had(a.name);
  /** There is a file now that the copy before lacks. */
  const came = (): boolean => files.some((f) => f.role === 'attachment' && files.filter((x) => x.role === 'attachment' && x.name === f.name).length > had(f.name));
  let waits = false;
  // What was missing goes first. If none of it came, the others needn't be fetched once more.
  const order = [...all.filter(isNew), 'came' as const, ...all.filter((x) => !isNew(x))];
  for (const x of order) {
    if (x === 'came') {
      if (!completes || came()) continue;
      // Still not to be had. The number and the folder stay taken for the next try.
      if (waits) return { result: 'incomplete', id, versionNumber: 0 };
      // Given up or gone. That is said once.
      if (last!.row === first) continue;
      await deps.table.remove(`SRC#${source}`, versionKey(versionNumber));
      return { result: 'known', id: last!.row.id, versionNumber: last!.row.versionNumber };
    }
    const { a, path } = x;
    const type = a.type;
    // An earlier try to complete the copy may have stored this file already. It isn't fetched a second time.
    if (completes && ((await useStored('attachment', path, a.name, type)) || (await fromBefore(path, a)))) continue;
    let data;
    try {
      data = await load(a);
    } catch (err) {
      if (!isMissing(err)) {
        await another(err);
        if (!(await enough(err))) throw err;
        without(a, err as Problem);
        continue;
      }
      if (await useStored('attachment', path, a.name, type)) continue;
      waits ||= err.more.code === WAITS_FOR_RIGHT || err.more.code === TRIED_AGAIN;
      missing.push({ name: a.name, reason: err.message });
      continue;
    }
    try {
      await put('attachment', path, a.name, type, data);
    } catch (err) {
      await another(err);
      if (!(await enough(err))) throw err;
      without(a, err as Problem);
    }
  }

  const orderOf = (f: ItemFile) => all.findIndex((x) => x.path === f.path);
  files.sort((a, b) => orderOf(a) - orderOf(b));

  // The versions that are complete, in their order. One that arrives late may belong before one that is there already.
  const others = (await versionRows(deps, source)).filter((r) => !r.pending && r.id !== id);
  const place = placeOf({ versionAt, capturedAt, sk: versionKey(versionNumber) });
  const before = others.filter((r) => placeOf(r) < place).sort((a, b) => (placeOf(a) < placeOf(b) ? -1 : 1)).at(-1);
  const lateFile = !completes && (how.lateFile === true || c.completes === 'before') ? before : undefined;
  const kind: Kind = completes ? completes.kind : lateFile?.kind ? lateFile.kind : before && (c.kind === 'message' || c.kind === 'post') ? 'edit' : c.kind;
  const text = c.text === undefined ? undefined : tidyText(c.text, TEXT_LIMIT);
  const item: Item = {
    format: 1,
    id,
    connector: origin.connector,
    service: origin.service,
    connection: origin.connection,
    way: origin.way,
    byHand: origin.way === 'upload' || origin.way === 'browser-button',
    account: c.account,
    sourceId: c.sourceId,
    version,
    versionNumber,
    ...(versionAt ? { versionAt } : {}),
    ...(before ? { previousVersion: before.id } : {}),
    ...(completes ? { completes: completes.id } : lateFile ? { completes: lateFile.id } : {}),
    kind,
    sender: c.sender,
    recipients: c.recipients,
    sentAt,
    sentAtKnown: sent !== undefined,
    ...(sent && c.onDay ? { onDay: c.onDay } : {}),
    capturedAt,
    conversation: c.conversation,
    direction: c.direction,
    title: c.title?.slice(0, 2000),
    text: text?.text,
    ...(text?.cut ? { textCut: true } : {}),
    extra: c.extra,
    files,
    ...(missing.length ? { missing } : {}),
    ...(how.storeRow ? { storeRow: how.storeRow } : {}),
    ...(how.phone ? { phone: how.phone } : {}),
  };
  const json = await deps.archive.put(`${folder}item.json`, Buffer.from(JSON.stringify(item, null, 1)), { type: 'application/json', onlyNew: true });
  // If a run before this one got as far as item.json, that file counts, with its own time.
  const stored = json.written ? item : (JSON.parse(Buffer.from((await deps.archive.read(`${folder}item.json`))!).toString('utf8')) as Item);
  const row: ItemRow = {
    pk: `ITEM#${id}`,
    sk: 'META',
    id,
    folder,
    connector: origin.connector,
    connection: origin.connection.id,
    kind: stored.kind,
    sentAt: stored.sentAt,
    capturedAt: stored.capturedAt,
    source,
    versionNumber,
    files: stored.files.length,
    size: stored.files.reduce((n, f) => n + f.size, 0),
    jsonSha256: json.sha256,
  };
  // The row about the whole message is read and written again. Another version that is stored at the same moment does
  // the same, so it is written only as long as it is what was read; else it is read once more.
  for (let attempt = 0; attempt < 20; attempt++) {
    const head = await deps.table.get<Head>(`SRC#${source}`, 'HEAD');
    const newest = (await versionRows(deps, source)).every((r) => r.pending || r.id === id || placeOf(r) < place);
    const deletedAt = c.kind === 'deletion' ? stored.sentAt : head?.deletedAt;
    const rows: NewRow[] = [
      { row: row as unknown as Row, onlyNew: true },
      { row: { pk: `SRC#${source}`, sk: versionKey(versionNumber), id, folder, kind: stored.kind, sentAt: stored.sentAt, capturedAt: stored.capturedAt, ...(stored.versionAt ? { versionAt: stored.versionAt } : {}), ...(stored.completes ? { completes: true } : {}) } },
      { row: { pk: `SRC#${source}`, sk: 'HEAD', n: Math.max(head?.n ?? 0, versionNumber), latest: newest || !head ? id : head.latest, ...(deletedAt ? { deletedAt } : {}) }, when: { n: head?.n, latest: head?.latest, deletedAt: head?.deletedAt } },
      { row: { pk: 'INDEXQ', sk: `${stored.capturedAt}#${id}`, id, folder } },
    ];
    if (await deps.table.putAll(rows)) return { result: 'stored', id, versionNumber, ...(lost.length ? { lost } : {}) };
    // The same item was stored from somewhere else at this moment.
    const other = await deps.table.get<ItemRow>(`ITEM#${id}`, 'META');
    if (other) return { result: 'known', id, versionNumber: other.versionNumber };
  }
  throw new Problem('service', 'The archive was busy with other versions of the same message. It is tried again by itself.');
}

const load = async (a: Attachment) => (typeof a.data === 'function' ? a.data() : a.data);

export async function readItem(deps: Pick<Deps, 'archive' | 'table'>, id: string): Promise<{ item: Item; row: ItemRow } | undefined> {
  if (!/^[0-9a-f]{64}$/.test(id)) return undefined;
  const row = await deps.table.get<ItemRow>(`ITEM#${id}`, 'META');
  const json = row && (await deps.archive.read(`${row.folder}item.json`));
  return row && json ? { row, item: JSON.parse(Buffer.from(json).toString('utf8')) as Item } : undefined;
}

export interface VersionRow {
  readonly id: string;
  readonly kind: Kind;
  readonly sentAt: string;
  readonly capturedAt: string;
  /** True: the same as the version before it, with a file that was missing there. */
  readonly completes?: boolean;
}

/**
 * All versions of the same message in their order, and when it was deleted at the service. A message or post that has a
 * version before it is shown as an edit, also when it arrived first. A copy that completes the one before it is what
 * that one is.
 *
 * `deletedAt` is given as long as the deletion is the last thing known of the message. A message that is there again
 * (a newer state that is no deletion, or a device that sent an earlier state again) has `backAt` in its place: when
 * the archive learned of it. The deletion stays among the versions. If the message came back in a newer state and was
 * deleted once more, `deletedAt` is when the archive learned of that.
 */
export async function versionsOf(deps: Pick<Deps, 'table'>, source: string): Promise<{ versions: VersionRow[]; deletedAt?: string; backAt?: string }> {
  const rows = (await versionRows(deps, source)).filter((r) => !r.pending && r.kind && r.sentAt).sort((x, y) => (placeOf(x) < placeOf(y) ? -1 : 1));
  const versions: VersionRow[] = [];
  for (const r of rows) {
    const before = versions.at(-1);
    const kind = r.completes && before ? before.kind : before && (r.kind === 'message' || r.kind === 'post') ? 'edit' : r.kind!;
    versions.push({ id: r.id, kind, sentAt: r.sentAt!, capturedAt: r.capturedAt, ...(r.completes ? { completes: true } : {}) });
  }
  const { deletedAt, backAt } = lastDeletion(rows) ?? {};
  return { versions, ...(deletedAt ? { deletedAt } : {}), ...(backAt ? { backAt } : {}) };
}

/** The last deletion among the versions, which come in their order, and whether the message is deleted now or there again. */
function lastDeletion(rows: readonly VersionEntry[]): { readonly row: VersionEntry; readonly deletedAt?: string; readonly backAt?: string } | undefined {
  // A copy that only completes an earlier one says nothing new about the message.
  const states = rows.filter((r) => !r.completes);
  const at = states.findLastIndex((r) => r.kind === 'deletion');
  if (at < 0) return undefined;
  const row = states[at];
  const later = states.slice(at + 1);
  const after = later.find((r) => !row.againAt || (r.versionAt ?? r.capturedAt) > row.againAt);
  const backAt = after?.capturedAt ?? row.backAt;
  return backAt ? { row, backAt } : { row, deletedAt: later.length ? row.againAt : row.sentAt };
}

/**
 * Small notes beside a deletion, in its folder: "back" when a device sent an earlier state again, "deleted" when it sent
 * the deletion again after that. The newest one counts. They say in the archive itself what is in the row, so the
 * catalogue can be made again from the archive alone.
 */
const notesIn = (folder: string): string => `${folder}state/`;
const noteOf = (at: string, state: 'back' | 'deleted'): string => `${at.replaceAll(':', '-')}-${state}.json`;

/** What the row of a deletion says about the time after it, by the notes in its folder. */
export async function marksByNotes(deps: Pick<Deps, 'archive'>, folder: string): Promise<{ readonly backAt?: string; readonly againAt?: string }> {
  let backAt: string | undefined;
  let againAt: string | undefined;
  let after: string | undefined;
  do {
    const page = await deps.archive.list(notesIn(folder), { after });
    for (const f of page.files) {
      const found = /(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d\.\d+Z)-(back|deleted)\.json$/.exec(f.key);
      if (!found) continue;
      const at = `${found[1]}T${found[2]}:${found[3]}:${found[4]}`;
      backAt = found[5] === 'back' ? at : undefined;
      if (found[5] === 'deleted') againAt = at;
    }
    after = page.next;
  } while (after);
  return { ...(backAt ? { backAt } : {}), ...(againAt ? { againAt } : {}) };
}

/**
 * A device sent a state again that the archive has already. That is how it says what the message is now: one that was
 * deleted and is there again loses the mark of its deletion, and a deletion that is sent again puts the mark back, also
 * when the message had come back in a newer state.
 * No version is stored for it, only a note beside the deletion; the versions stay as they are.
 */
export async function seenAgain(deps: Pick<Deps, 'archive' | 'table' | 'now'>, connector: string, item: Pick<Captured, 'account' | 'sourceId' | 'kind'>): Promise<void> {
  const source = sourceKey(connector, item.account, item.sourceId);
  const head = await deps.table.get<Head>(`SRC#${source}`, 'HEAD');
  if (!head?.deletedAt) return;
  const last = lastDeletion((await versionRows(deps, source)).filter((r) => !r.pending && r.kind).sort((x, y) => (placeOf(x) < placeOf(y) ? -1 : 1)));
  const deleted = item.kind === 'deletion';
  // Said already.
  if (!last?.row.folder || deleted === (last.deletedAt !== undefined)) return;
  const at = deps.now().toISOString();
  await deps.archive.put(notesIn(last.row.folder) + noteOf(at, deleted ? 'deleted' : 'back'), Buffer.from(JSON.stringify({ format: 1, state: deleted ? 'deleted' : 'back', at })), { type: 'application/json', onlyNew: true });
  await deps.table.change(last.row.pk, last.row.sk, { ...(deleted ? { set: { againAt: at }, remove: ['backAt'] } : { set: { backAt: at } }), mustExist: true });
}

export interface CheckedFile {
  readonly name: string;
  readonly path: string;
  /** Written down when it was stored. */
  readonly expected: string;
  /** Of the file as it lies there now; null: the file is missing. */
  readonly found: string | null;
  readonly ok: boolean;
}

/** Reads every file of an item again and compares its SHA-256 with the one written down at the start. */
export async function checkItem(deps: Pick<Deps, 'archive' | 'table'>, id: string, hash: (data: AsyncIterable<Uint8Array>) => Promise<string>): Promise<{ ok: boolean; files: CheckedFile[] } | undefined> {
  const row = /^[0-9a-f]{64}$/.test(id) ? await deps.table.get<ItemRow>(`ITEM#${id}`, 'META') : undefined;
  if (!row) return undefined;
  const one = async (path: string, name: string, expected: string): Promise<CheckedFile> => {
    const there = await deps.archive.head(row.folder + path);
    const found = there ? await hash(await deps.archive.stream(row.folder + path)) : null;
    return { name, path, expected, found, ok: found === expected };
  };
  const files = [await one('item.json', 'item.json', row.jsonSha256)];
  const json = await deps.archive.read(`${row.folder}item.json`);
  let item: Item | undefined;
  try {
    item = json && (JSON.parse(Buffer.from(json).toString('utf8')) as Item);
  } catch {
    item = undefined; // already told by the first line
  }
  for (const f of item?.files ?? []) files.push(await one(f.path, f.name, f.sha256));
  return { ok: files.every((f) => f.ok), files };
}
