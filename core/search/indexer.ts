/**
 * Keeps the search index up to date. Every item that was stored waits in a list (INDEXQ) until it is in the index. The
 * index is a number of SQLite files in a bucket of its own; new items go into the last one until it is full. A changed
 * file is stored under a new name and the list of files is changed after that, so a search never meets a half-written one.
 * The list says of each file what is in it (numbers.ts), and lies in the bucket too: the row in the table only names it.
 *
 * When the index is made new from the archive, the new one grows beside the old one, with a list and a waiting list
 * (NEXTQ) of its own, and takes its place when it is complete. Until then the old one answers and new items go into both.
 * That needs twice the room for these hours, and no search ever gives a part for the whole. Only where there is no old
 * index to answer from, or a file of it is lost, the new one answers at once, and every answer says that it is a part.
 * Begun again before that part is whole, the next one grows beside the part: only so an item deleted meanwhile goes.
 */
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip, gunzipSync, gzipSync } from 'node:zlib';
import { marksByNotes, readItem, versionKey } from '../archive.js';
import { logError } from '../context.js';
import { takeLease } from '../lease.js';
import { sourceKey, type Item, type ItemRow } from '../item.js';
import { sha256 } from '../ids.js';
import { restoreFiled } from '../same-phone.js';
import { getSettings } from '../settings.js';
import type { Deps, Files, Row } from '../store/types.js';
import { docOf, plainDoc } from './documents.js';
import { numbersOf, type Numbers } from './numbers.js';
import { askForPictures, picturesOf, readPictureTexts } from './pictures.js';
import { Segment, type Doc, type Filters } from './segment.js';
import { ownFolder } from './temporary.js';

/** A file of the index is full at this size. */
const FULL = 64 * 1024 * 1024;
const SAVE_EVERY = 400;
const RESERVE = 60_000;
/** Older items that changed can lie in as many files as there are items. So many are open at the most before a batch. */
const MOST_OPEN = 4;
/** So long the new index is worked on before new items get their turn again. */
const TURN = 120_000;

/** Two indexes can stand side by side, so the row of an item has two fields for the file it is in. */
export interface ItemPlace {
  readonly segment?: string;
  readonly segment2?: string;
}
type Field = keyof ItemPlace;
type Queue = 'INDEXQ' | 'NEXTQ';

export interface SegmentInfo {
  readonly id: string;
  readonly key: string;
  readonly docs: number;
  /** Its size when it is open. */
  readonly bytes: number;
  /** Its size in the bucket, where a full one is packed. */
  readonly stored?: number;
  readonly full: boolean;
  /** Only an index of an earlier version of this program has files without. */
  readonly numbers?: Numbers;
  readonly changedAt?: string;
}

export interface Manifest {
  readonly segments: readonly SegmentInfo[];
  /** The file that holds `segments`. An index of an earlier version has them in the row itself. */
  readonly list?: string;
  /** Some files still lack their numbers. */
  readonly unfinished?: boolean;
  readonly lastAt?: string;
  /** Files nobody needs any more; taken away an hour later, when no search can still be reading them. */
  readonly old?: ReadonlyArray<{ readonly key: string; readonly at: string }>;
  /** Names of files, with a space between: a save is storing them and no list has them yet, or it is taking them away. Still there after a save that was cut off. */
  readonly trying?: string;
  /** The field that names the file of an item in this index. */
  readonly field: Field;
  /** The job that makes the index new. It is there until the new index is complete, so also when that job broke off. */
  readonly making?: string;
  /** The same job, as soon as it has gone through the whole archive. What it found can still wait. */
  readonly walked?: string;
  /** The list of the new index beside this one; empty as long as nothing is in it. Missing: there is no index beside this one. */
  readonly next?: string;
  /** This index itself is the new one and isn't complete. */
  readonly part?: true;
}

export class ListLost extends Error {}

const manifestRow = (deps: Pick<Deps, 'table'>) => deps.table.get<Partial<Manifest>>('INDEX', 'MANIFEST');
const otherField = (f: Field = 'segment'): Field => (f === 'segment' ? 'segment2' : 'segment');

/** `have`: what was read before; its list isn't fetched again if it is still the same. `aside`: the new index beside the one that answers. */
export async function readManifest(deps: Pick<Deps, 'table' | 'index'>, have?: Manifest, aside = false): Promise<Manifest> {
  const row = await manifestRow(deps);
  const { lastAt, old, making, walked, next, part, field = 'segment' } = row ?? {};
  const about = { lastAt, old, making, walked, next, part, field: aside ? otherField(field) : field };
  const list = aside ? next : row?.list;
  if (!list) return { ...about, segments: (!aside && row?.segments) || [] };
  if (list === have?.list) return { ...about, segments: have.segments, list };
  const data = await deps.index.read(list);
  if (!data) throw new ListLost('the list of index files is missing');
  return { ...about, segments: JSON.parse(gunzipSync(data).toString('utf8')) as SegmentInfo[], list };
}

export interface Making {
  /** The index that answers holds only a part of the archive. */
  readonly part: boolean;
  readonly stopped: boolean;
  /** For the person. */
  readonly note: string;
}
/** What to say while the index is being made new, or when that broke off. */
export async function makingNew(deps: Pick<Deps, 'table'>, m: Partial<Manifest>): Promise<Making | undefined> {
  if (!m.making) return undefined;
  const job = await deps.table.get<{ state: string; done: number }>('JOBS', m.making);
  const through = m.walked === m.making;
  const stopped = !through && job?.state !== 'waiting' && job?.state !== 'working';
  const items = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'item' : 'items'}`;
  const holds = items((m.segments ?? []).reduce((n, s) => n + s.docs, 0));
  const again = 'Choose Settings, then Make the search new.';
  const note = m.part
    ? stopped
      ? `Making the search new broke off. The search holds ${holds}, which is only a part of the archive. ${again}`
      : m.next !== undefined
        ? `The search is being made new. Until that is done it holds only a part of the archive: ${holds}. What isn't found now can be there all the same.`
        : `The search is being made new and holds only a part of the archive: ${holds} so far${through && job?.done ? ` of ${items(job.done)}` : ''}. What isn't found now can be there all the same.`
    : stopped
      ? `Making the search new broke off. The search goes on with the one before. To try it again: ${again}`
      : 'The search is being made new. Until that is done the one before answers, and new items still come into it.';
  return { part: !!m.part, stopped, note };
}

/** What isn't in the index yet: new items, and for a search for words those in pictures nobody has read. */
export async function whatWaits(deps: Pick<Deps, 'table'>, f: Filters): Promise<{ items: boolean; pictures: boolean }> {
  const some = async (queue: string) => (await deps.table.query(queue, { limit: 1 })).rows.length > 0;
  const [items, pictures] = await Promise.all([some('INDEXQ'), !!f.q?.trim() && some('PICQ')]);
  return { items, pictures };
}

export async function download(files: Files, key: string, to: string, signal?: AbortSignal): Promise<void> {
  const from = Readable.from(await files.stream(key));
  if (key.endsWith('.gz')) await pipeline(from, createGunzip({ chunkSize: 256 * 1024 }), createWriteStream(to), { signal });
  else await pipeline(from, createWriteStream(to), { signal });
}

/** The words of an archive pack to a third or half, and packing is quicker than sending. */
function packed(file: string): AsyncIterable<Uint8Array> {
  const z = createGzip({ level: 3 });
  createReadStream(file).on('error', (err) => z.destroy(err)).pipe(z);
  return z;
}

/** The files that no search can still be reading. No work in AWS takes over 15 minutes, so a long list, which has to fit into one row, gets shorter sooner. */
const pastUse = (old: Manifest['old'], now: Date) =>
  (old ?? []).filter((x, i, all) => {
    const age = now.getTime() - Date.parse(x.at);
    return age > 3_600_000 || (all.length - i > 1000 && age > 1_200_000);
  });

/**
 * The indexer has work also when nothing new comes in: files that nobody needs any more are due to go (they hold words of
 * messages), an index of an earlier version waits for its numbers, or a new index isn't complete. This asks only the table: the clock can't read the index.
 */
export async function indexNeedsCare(deps: Pick<Deps, 'table' | 'now'>): Promise<boolean> {
  const row = await manifestRow(deps);
  if (pastUse(row?.old, deps.now()).length || row?.trying || row?.unfinished || row?.segments?.length) return true;
  return !!row?.making && (row.walked === row.making || (row.next !== undefined && (await deps.table.query('NEXTQ', { limit: 1 })).rows.length > 0));
}

type QueueRow = Row & { readonly id: string; readonly folder: string; readonly again?: boolean };

class Writer {
  private readonly open = new Map<string, { segment: Segment; file: string; full: boolean }>();
  private readonly folder = ownFolder('archive-index-');
  /** `aside`: this is the new index beside the one that answers. */
  constructor(private readonly deps: Deps, private manifest: Manifest, private readonly aside: boolean) {
    mkdirSync(this.folder, { recursive: true });
  }

  private async segment(id: string | undefined): Promise<{ id: string; segment: Segment } | undefined> {
    const info = id === undefined ? this.manifest.segments.find((s) => !s.full) : this.manifest.segments.find((s) => s.id === id);
    if (id !== undefined && !info && !this.open.has(id)) return undefined;
    const name = info?.id ?? id ?? [...this.open].find(([, o]) => !o.full)?.[0] ?? randomBytes(6).toString('hex');
    const have = this.open.get(name);
    if (have) return { id: name, segment: have.segment };
    const file = path.join(this.folder, `${name}.db`);
    if (info) await download(this.deps.index, info.key, file);
    const segment = new Segment(file);
    this.open.set(name, { segment, file, full: info?.full ?? false });
    return { id: name, segment };
  }

  /** Puts documents in and gives the file each went to. `at`: the file an item is in already. */
  async put(docs: ReadonlyArray<{ doc: Doc; at?: string }>): Promise<Map<string, string>> {
    const by = new Map<string, Doc[]>();
    for (const d of docs) {
      const s = (d.at !== undefined && (await this.segment(d.at))) || (await this.segment(undefined))!;
      by.set(s.id, [...(by.get(s.id) ?? []), d.doc]);
    }
    const where = new Map<string, string>();
    for (const [id, list] of by) {
      this.open.get(id)!.segment.put(list);
      for (const d of list) where.set(d.id, id);
    }
    return where;
  }

  get field(): Field {
    return this.manifest.field;
  }

  get files(): number {
    return this.open.size;
  }

  /** Files of an index that an earlier version of this program made. */
  get withoutNumbers(): string[] {
    return this.manifest.segments.filter((s) => !s.numbers).map((s) => s.id);
  }

  /** Stores a file once more, now with its numbers in the list. */
  async renew(id: string): Promise<void> {
    await this.segment(id);
    await this.save();
  }

  async save(): Promise<void> {
    const now = this.deps.now();
    const changed = this.open.size > 0;
    // Both indexes have this list together, so it is read anew. Only one indexer works at a time.
    const row = await manifestRow(this.deps);
    let trying = row?.trying;
    // What a save that was cut off left behind. It goes in an hour like the others: should that run still be alive, its last file can come later than this.
    const old = [...(row?.old ?? []), ...(trying?.split(' ') ?? []).map((key) => ({ key, at: now.toISOString() }))];
    if (!changed && !trying && !pastUse(old, now).length) return;
    /** Each step only if nobody else has taken one since: a run whose lease is over could name a file that is due to go. */
    const step = async (c: { set?: Record<string, unknown>; remove?: string[] }, next?: string) => {
      const ok = await this.deps.table.change('INDEX', 'MANIFEST', { set: { ...c.set, trying: next }, remove: [...(c.remove ?? []), ...(next === undefined ? ['trying'] : [])], when: { trying } });
      if (!ok) throw new Error('another indexer has been at work');
      trying = next;
    };
    const next = new Map(this.manifest.segments.map((s) => [s.id, s]));
    // Nobody reads the new index yet, so what is replaced in it can go at once.
    const at = this.aside ? new Date(0).toISOString() : now.toISOString();
    const ready: Array<{ file: string; info: SegmentInfo }> = [];
    for (const [id, o] of this.open) {
      const docs = o.segment.count;
      const numbers = numbersOf(o.segment);
      o.segment.close();
      this.open.delete(id); // closed once more, it would hide the fault that comes after this
      const bytes = statSync(o.file).size;
      const full = o.full || bytes >= FULL;
      ready.push({ file: o.file, info: { id, key: `search/${id}-${randomBytes(5).toString('hex')}.db${full ? '.gz' : ''}`, docs, bytes, full, numbers, changedAt: now.toISOString() } });
    }
    const list = changed ? `search/list-${randomBytes(8).toString('hex')}.json.gz` : this.manifest.list;
    // Written down before the first one is stored, so that none of them stays for good if this is cut off.
    if (changed) await step({ set: { old } }, [...ready.map((r) => r.info.key), list].join(' '));
    for (const { file, info } of ready) {
      const put = await this.deps.index.put(info.key, info.full ? packed(file) : (createReadStream(file) as AsyncIterable<Uint8Array>), { type: info.full ? 'application/gzip' : 'application/vnd.sqlite3' });
      const before = next.get(info.id);
      if (before) old.push({ key: before.key, at });
      next.set(info.id, { ...info, stored: put.size });
      rmSync(file, { force: true });
    }
    const gone = pastUse(old, now);
    const segments = [...next.values()];
    if (changed && list) {
      if (this.manifest.list) old.push({ key: this.manifest.list, at });
      await this.deps.index.put(list, gzipSync(JSON.stringify(segments)), { type: 'application/gzip' });
    }
    const lacks = segments.some((s) => !s.numbers);
    const about = this.aside ? { next: list } : { list, lastAt: now.toISOString(), ...(lacks ? { unfinished: true } : {}) };
    await step({ set: { old: old.filter((x) => !gone.includes(x)), ...(changed ? about : {}) }, remove: changed && !this.aside ? ['segments', ...(lacks ? [] : ['unfinished'])] : [] }, gone.map((x) => x.key).join(' ') || undefined);
    this.manifest = { ...this.manifest, list, segments };
    for (const x of gone) await this.deps.index.remove(x.key);
    if (gone.length) await step({});
  }

  close(): void {
    for (const o of this.open.values()) o.segment.close();
    this.open.clear();
    rmSync(this.folder, { recursive: true, force: true });
  }
}

async function inBatches<T, R>(list: readonly T[], most: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(most, list.length) }, async () => {
    for (let i = next++; i < list.length; i = next++) out[i] = await f(list[i]);
  }));
  return out;
}

export interface IndexResult {
  readonly state: 'done' | 'more' | 'busy';
  readonly indexed: number;
}

export async function runIndexer(deps: Deps, budgetMs: number): Promise<IndexResult> {
  const release = await takeLease(deps, 'LEASE', budgetMs + 60_000);
  if (!release) return { state: 'busy', indexed: 0 };
  const end = Date.now() + budgetMs;
  const readPictures = (await getSettings(deps)).readPictures;
  let indexed = 0;
  let pictures = 0;
  // Items at which the last run broke down without a word, for example for lack of memory, are taken one at a time.
  const trying = await deps.table.get<{ ids: string[]; n: number }>('INDEX', 'TRYING');
  const hard = new Map((trying?.ids ?? []).map((id) => [id, trying!.n]));
  /** Puts what waits into an index until nothing waits (true) or the time is up. `beside`: a new index is being made, and it gets the same items. */
  const fill = async (queue: Queue, until: number, beside: boolean): Promise<boolean> => {
    const aside = queue === 'NEXTQ';
    const writer = new Writer(deps, await readManifest(deps, undefined, aside), aside);
    let waiting: QueueRow[] = [];
    let where = new Map<string, string>();
    const save = async () => {
      // An item knows its file before the list of files has it. The other way round a run that is cut off between the two
      // would put the items of a full file into the next one again. A name that isn't in the list counts as none.
      await inBatches([...where], 16, ([id, at]) => deps.table.change(`ITEM#${id}`, 'META', { set: { [writer.field]: at }, mustExist: true }));
      await writer.save();
      await inBatches(waiting, 16, async (r) => {
        if (beside) await deps.table.put({ ...r, pk: 'NEXTQ' });
        await deps.table.remove(r.pk, r.sk);
      });
      waiting = [];
      where = new Map();
    };
    try {
      for (let after: string | undefined; ; ) {
        if (until - Date.now() < RESERVE) {
          await save();
          return false;
        }
        const { rows, next } = await deps.table.query<QueueRow>(queue, { limit: hard.size ? 1 : 50, after });
        if (!rows.length) break;
        after = rows[rows.length - 1].sk;
        const n = Math.max(0, ...rows.map((r) => hard.get(r.id) ?? 0)) + 1;
        await deps.table.put({ pk: 'INDEX', sk: 'TRYING', ids: rows.map((r) => r.id), n });
        const docs = await inBatches(rows, 6, async (r) => {
          const found = await readItem(deps, r.id);
          if (!found) return undefined;
          const { item, row } = found;
          const doc = n > 3 ? plainDoc(item) : await docOf(deps, item, row.folder).catch((err) => {
            deps.log({ event: 'index-item', id: r.id, ...logError(err) });
            return plainDoc(item);
          });
          if (readPictures && picturesOf(item).length && !r.again && (await readPictureTexts(deps, item.id)) === undefined) {
            await askForPictures(deps, item);
            pictures += 1;
          }
          return { doc, at: (row as ItemRow & ItemPlace)[writer.field] };
        });
        for (const r of rows) hard.delete(r.id);
        for (const [id, at] of await writer.put(docs.filter((d) => d !== undefined))) where.set(id, at);
        indexed += rows.length;
        waiting.push(...rows);
        if (waiting.length >= SAVE_EVERY || writer.files > MOST_OPEN) {
          await save();
          after = undefined;
        } else if (!next) break;
      }
      await save();
      for (const id of writer.withoutNumbers) {
        if (until - Date.now() < RESERVE) return false;
        await writer.renew(id);
      }
      return true;
    } finally {
      writer.close();
    }
  };
  try {
    for (;;) {
      const beside = (await manifestRow(deps))?.next !== undefined;
      if (!(await fill('INDEXQ', end, beside))) return { state: 'more', indexed };
      if (beside && !(await fill('NEXTQ', Math.min(end, Date.now() + RESERVE + TURN), false))) {
        if (end - Date.now() < RESERVE) return { state: 'more', indexed };
      } else if (!(await finishNew(deps))) return { state: 'done', indexed };
    }
  } finally {
    // Still there only when the whole program was brought down.
    await deps.table.remove('INDEX', 'TRYING');
    await release();
    if (indexed) deps.log({ event: 'index', indexed });
    if (pictures) await deps.starter.start({ do: 'read-text' });
  }
}

/** As soon as the walk through the archive is over and nothing of it waits any more, the new index is complete and takes the place of the old one. */
async function finishNew(deps: Deps): Promise<boolean> {
  const row = await manifestRow(deps);
  if (!row?.making || row.walked !== row.making) return false;
  const beside = row.next !== undefined;
  // Read after the row: the walk writes down that it is over when all it found is on the list.
  if ((await deps.table.query(beside ? 'NEXTQ' : 'INDEXQ', { limit: 1 })).rows.length) return false;
  const over = ['making', 'walked', 'part', 'next'];
  if (!beside) return deps.table.change('INDEX', 'MANIFEST', { remove: over });
  const at = deps.now().toISOString();
  const before = await filesOf(deps);
  return deps.table.change('INDEX', 'MANIFEST', {
    set: { field: otherField(row.field), lastAt: at, old: [...(row.old ?? []), ...before.map((key) => ({ key, at }))], ...(row.next ? { list: row.next } : { segments: [] }) },
    remove: [...over, 'unfinished', row.next ? 'segments' : 'list'],
  });
}

/** The names of all files of an index and of its list. A list that is lost or damaged names none. */
async function filesOf(deps: Pick<Deps, 'table' | 'index'>, aside = false): Promise<string[]> {
  const m = await readManifest(deps, undefined, aside).catch(() => undefined);
  const row = await manifestRow(deps);
  const list = aside ? row?.next : row?.list;
  return [...(m?.segments.map((s) => s.key) ?? []), ...(list ? [list] : [])];
}

// --- Making the index new from the archive --------------------------------------------------------------------------------

/** Writes the catalogue rows of an item again out of its item.json, if they are missing. */
export async function restoreRows(deps: Pick<Deps, 'archive' | 'table'>, key: string): Promise<{ item: Item; folder: string } | undefined> {
  const json = await deps.archive.read(key);
  if (!json) return undefined;
  const item = JSON.parse(Buffer.from(json).toString('utf8')) as Item;
  const folder = key.slice(0, -'item.json'.length);
  const source = sourceKey(item.connector, item.account, item.sourceId);
  const meta: ItemRow = {
    pk: `ITEM#${item.id}`, sk: 'META', id: item.id, folder, connector: item.connector, connection: item.connection.id, kind: item.kind, sentAt: item.sentAt, capturedAt: item.capturedAt,
    source, versionNumber: item.versionNumber, files: item.files.length, size: item.files.reduce((n, f) => n + f.size, 0), jsonSha256: sha256(json),
  };
  const version = { id: item.id, folder, kind: item.kind, sentAt: item.sentAt, capturedAt: item.capturedAt, ...(item.versionAt ? { versionAt: item.versionAt } : {}), ...(item.completes ? { completes: true } : {}) };
  // Each step looks what is there (a look costs a tenth of a write), and the item's own row comes last. So a rebuild that
  // broke off anywhere is simply done again.
  // Two items of an older archive may carry the same number. The second one takes the next number that is free.
  for (let n = item.versionNumber; ; n++) {
    const have = await deps.table.get<{ id: string; pending?: boolean; backAt?: string; againAt?: string }>(`SRC#${source}`, versionKey(n));
    if (have && have.id !== item.id) continue;
    // Read after the row: a phone that says something new at this moment writes its note first.
    const marks = item.kind === 'deletion' ? await marksByNotes(deps, folder) : {};
    // Pending: its files are all there, but the run that stored them broke off before it wrote the rows.
    if (have && !have.pending && have.backAt === marks.backAt && have.againAt === marks.againAt) break;
    const row: Row = { pk: `SRC#${source}`, sk: versionKey(n), ...version, ...marks };
    if (await deps.table.putAll([have ? { row, when: { id: item.id, backAt: have.backAt, againAt: have.againAt } } : { row, onlyNew: true }])) break;
    n -= 1; // It was changed at this moment. The same number is looked at again.
  }
  for (;;) {
    // Several versions of one message are restored at the same time; the highest number stays.
    const head = await deps.table.get<{ n: number; deletedAt?: string }>(`SRC#${source}`, 'HEAD');
    const deletedAt = item.kind === 'deletion' && head?.deletedAt !== item.sentAt ? { deletedAt: item.sentAt } : {};
    const newest = !head || head.n < item.versionNumber ? { n: item.versionNumber, latest: item.id } : {};
    const set = { ...newest, ...deletedAt };
    if (!Object.keys(set).length || (await deps.table.change(`SRC#${source}`, 'HEAD', { set, when: { n: head?.n } }))) break;
  }
  await restoreFiled(deps, item);
  if (!(await deps.table.get(meta.pk, 'META'))) await deps.table.putAll([{ row: meta as unknown as Row, onlyNew: true }]);
  return { item, folder };
}

/** Can this index go on answering until the new one is complete? Not if its list or one of its files is lost or cut off. */
async function canAnswer(deps: Pick<Deps, 'table' | 'index'>): Promise<boolean> {
  const m = await readManifest(deps).catch((err: unknown) => {
    if (err instanceof ListLost || err instanceof SyntaxError || (err as { code?: string }).code?.startsWith('Z_')) return undefined;
    throw err;
  });
  if (!m?.segments.length) return false;
  const there = await inBatches(m.segments, 16, async (s) => {
    const have = await deps.index.head(s.key);
    return !!have && (s.stored === undefined || have.size === s.stored);
  });
  return there.every(Boolean);
}

/** Begins a new index, beside the one that answers if that one is whole, else in its place. */
async function beginNew(deps: Pick<Deps, 'index' | 'table' | 'now'>, id: string): Promise<void> {
  const row = await manifestRow(deps);
  const answers = await canAnswer(deps);
  const at = deps.now().toISOString();
  // What an earlier try left beside it. Nobody ever read it.
  const left = row?.next === undefined ? [] : (await filesOf(deps, true)).map((key) => ({ key, at: new Date(0).toISOString() }));
  const old = [...(row?.old ?? []), ...left];
  // Also beside a part that an earlier try left. What was deleted since then stays in that part, and goes with it.
  if (answers) await deps.table.change('INDEX', 'MANIFEST', { set: { making: id, next: '', old }, remove: ['walked'] });
  else await deps.table.change('INDEX', 'MANIFEST', { set: { making: id, part: true, segments: [], old: [...old, ...(await filesOf(deps)).map((key) => ({ key, at }))] }, remove: ['walked', 'next', 'list', 'unfinished'] });
}

/**
 * One piece of a rebuild: walks through the archive from `after` on, restores missing rows and puts every item on the list
 * of the indexer. `fresh`, the number of the job: a new index is begun first. `busy` says that an indexer was at work all
 * the time, so that nothing was done yet; `given`, that a later job has begun another one.
 */
export async function rebuildStep(deps: Pick<Deps, 'archive' | 'index' | 'table' | 'now'>, o: { readonly after?: string; readonly fresh?: string }, budgetMs: number): Promise<{ next?: string; items: number; busy?: boolean; given?: boolean }> {
  const until = Date.now() + budgetMs;
  if (o.fresh && !o.after) {
    // An indexer that is just finishing would strike items off the waiting list that it put into the old index.
    let release = await takeLease(deps, 'LEASE', 60_000);
    while (!release && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 200));
      release = await takeLease(deps, 'LEASE', 60_000);
    }
    if (!release) return { items: 0, busy: true };
    try {
      await beginNew(deps, o.fresh);
    } finally {
      await release();
    }
  }
  const row = o.fresh ? await manifestRow(deps) : undefined;
  if (row?.making !== o.fresh) return { items: 0, given: true };
  const queue: Queue = row?.next === undefined ? 'INDEXQ' : 'NEXTQ';
  let items = 0;
  let after = o.after;
  do {
    const page = await deps.archive.list('items/', { after, limit: 1000 });
    const jsons = page.files.filter((f) => f.key.endsWith('/item.json'));
    await inBatches(jsons, 16, async (f) => {
      const r = await restoreRows(deps, f.key);
      if (!r) return;
      await deps.table.put({ pk: queue, sk: `${r.item.capturedAt}#${r.item.id}`, id: r.item.id, folder: r.folder });
      items += 1;
    });
    after = page.next;
  } while (after && Date.now() < until);
  if (!after && o.fresh) await deps.table.change('INDEX', 'MANIFEST', { set: { walked: o.fresh }, when: { making: o.fresh } });
  return { next: after, items };
}
