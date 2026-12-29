/**
 * Longer work with a progress to look at: ZIP files, checks of many items, keeping an upload, a new search index. A job
 * writes down how far it is and goes on there when its time is up or when a run broke off.
 */
import archiver from 'archiver';
import { once } from 'node:events';
import { checkItem, readItem } from './archive.js';
import type { Services } from './connections.js';
import { logError, plainError } from './context.js';
import { plainName } from './text.js';
import { Problem } from './contract.js';
import type { Job, JobKind, ReadChoice, UploadResult, WrongItem } from './client/types.js';
import { hashOf, randomId } from './ids.js';
import type { Item, ItemRow } from './item.js';
import type { Reader } from './readers/_reader.js';
import { makingNew, rebuildStep, whatWaits, type Manifest } from './search/indexer.js';
import type { Searcher } from './search/search.js';
import type { Filters } from './search/segment.js';
import type { Deps, Row } from './store/types.js';
import { clearUpload, gaveUp, getUpload, keepFile, type UploadRow } from './uploads.js';

/** What a search finds, or named items. */
export interface Which {
  readonly filters?: Filters;
  readonly ids?: readonly string[];
}
export type JobInput = Which | { readonly upload: string; readonly read: readonly ReadChoice[] } | Record<string, never>;

interface FilePart {
  readonly key: string;
  readonly name: string;
  readonly size: number;
  readonly items: number;
}
export interface JobRow {
  readonly pk: 'JOBS';
  readonly sk: string;
  readonly id: string;
  readonly kind: JobKind;
  readonly state: Job['state'];
  readonly createdAt: string;
  readonly finishedAt?: string;
  readonly done: number;
  readonly total?: number;
  readonly message: string;
  readonly input: JobInput;
  /** Where to go on, for a rebuild. */
  readonly place?: string;
  readonly parts?: readonly FilePart[];
  readonly wrong?: readonly string[];
  /** How many items weren't as they were stored; `wrong` names the first thousand. */
  readonly wrongCount?: number;
  readonly wrongItems?: readonly WrongItem[];
  /** What the search lacked when the list of this work was made, as a sentence. Empty: nothing. */
  readonly notAll?: string;
  readonly results?: readonly UploadResult[];
  readonly runningUntil?: string;
  /** Runs since the last progress, without those that ended with a fault. */
  readonly tries?: number;
  /** Runs since the last progress that ended with a fault of the store or of the program. */
  readonly faults?: number;
}

const DAYS_KEPT = 7;
/** So many runs in a row may end without any progress. */
const TRIES = 5;
/** And so many with a fault. */
const FAULTS = 3;
/** A new ZIP is begun after this size, so that each one can be opened everywhere and made in one run. */
const ZIP_SIZE = 2 * 1024 ** 3;
const RESERVE = 60_000;
const START_TEXT: Readonly<Record<JobKind, string>> = { zip: 'The ZIP is being made.', check: 'The items are being compared with their SHA-256 values.', upload: 'The files are being stored.', rebuild: 'The archive is being gone through for the new search.' };
const many = (n: number): string => n.toLocaleString('en-US');
const place = (id: string) => `exports/${id}/`;

export async function startJob(deps: Deps, kind: JobKind, input: JobInput, id = randomId(14)): Promise<JobRow> {
  const row: JobRow = { pk: 'JOBS', sk: id, id, kind, state: 'waiting', createdAt: deps.now().toISOString(), done: 0, message: START_TEXT[kind], input };
  await deps.table.put(JSON.parse(JSON.stringify(row)) as Row);
  await deps.starter.start({ do: 'job', job: id });
  return row;
}

/**
 * Starts making the search new. Gives nothing while a new one is being made: beginning again throws away what that one
 * has, so the person has to want it (`again`), for example because they deleted an item since.
 */
export async function startRebuild(deps: Deps, again: boolean): Promise<JobRow | undefined> {
  if (!again) {
    const making = await makingNew(deps, (await deps.table.get<Manifest>('INDEX', 'MANIFEST')) ?? {});
    // One that was pressed a moment ago stands only among the jobs.
    if ((making && !making.stopped) || (await listJobs(deps)).some((j) => j.kind === 'rebuild' && (j.state === 'waiting' || j.state === 'working'))) return undefined;
  }
  return startJob(deps, 'rebuild', {});
}

/**
 * Starts the work that keeps an upload. While it waits or runs, a second start is refused. After work that failed the
 * person may start again; what is in the archive by then is known and not stored twice.
 */
export async function keepUpload(deps: Deps, u: UploadRow, read: readonly ReadChoice[]): Promise<JobRow> {
  const id = randomId(14);
  if (!(await deps.table.change(`UP#${u.id}`, 'META', { set: { job: id }, when: { job: u.failedJob }, mustExist: true }))) throw new Problem('setup', 'This upload is being kept already.');
  return startJob(deps, 'upload', { upload: u.id, read }, id);
}

export const getJob = (deps: Pick<Deps, 'table'>, id: string): Promise<JobRow | undefined> => deps.table.get<JobRow>('JOBS', id);

export async function viewJob(deps: Pick<Deps, 'index'>, j: JobRow): Promise<Job> {
  const shown = Math.max(j.done, (j as { shown?: number }).shown ?? 0);
  const files = j.state === 'done' && j.parts ? await Promise.all(j.parts.map(async (p) => ({ name: p.name, size: p.size, items: p.items, url: await deps.index.link(p.key, { seconds: 3600, fileName: p.name, type: 'application/zip', download: true }) }))) : undefined;
  return { id: j.id, kind: j.kind, state: j.state, createdAt: j.createdAt, finishedAt: j.finishedAt, done: shown, total: j.total, message: j.message, files, ...(j.notAll ? { notAll: true as const } : {}), wrong: j.wrong, ...(j.wrongItems ? { wrongItems: j.wrongItems } : {}), results: j.results };
}

export async function listJobs(deps: Pick<Deps, 'table'>): Promise<JobRow[]> {
  return [...(await deps.table.query<JobRow>('JOBS')).rows].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

/** Throws away jobs and their ZIP files after a week. The archive isn't touched. */
export async function clearJobs(deps: Deps): Promise<void> {
  const old = new Date(deps.now().getTime() - DAYS_KEPT * 86_400_000).toISOString();
  for (const j of await listJobs(deps)) {
    if (j.createdAt >= old || !['done', 'failed'].includes(j.state)) continue;
    for (const f of (await deps.index.list(place(j.id))).files) await deps.index.remove(f.key);
    await deps.table.remove('JOBS', j.id);
  }
}

export interface JobTools {
  readonly services: Services;
  readonly readers: readonly Reader[];
  readonly searcher: Pick<Searcher, 'ids'>;
}

/** Works on a job until it is done or the time is up. */
export async function runJob(deps: Deps, tools: JobTools, id: string, budgetMs: number): Promise<'done' | 'more' | 'busy'> {
  const started = deps.now().getTime();
  const now = deps.now().toISOString();
  const j = await getJob(deps, id);
  if (!j || j.state === 'done' || j.state === 'failed') return 'done';
  if (j.runningUntil && j.runningUntil > now) return 'busy';
  const tries = (j.tries ?? 0) + 1;
  if (!(await deps.table.change('JOBS', id, { set: { state: 'working', runningUntil: new Date(started + budgetMs + 60_000).toISOString(), tries }, when: { runningUntil: j.runningUntil }, mustExist: true }))) return 'busy';
  /** What is counted up to now, without this run. It begins anew with each step forward. */
  let counted = { tries: j.tries ?? 0, faults: j.faults ?? 0 };
  const change = (set: Record<string, unknown>, remove: string[] = []) => {
    if (set.tries === 0) counted = { tries: 0, faults: 0 };
    return deps.table.change('JOBS', id, { set: JSON.parse(JSON.stringify(set.tries === 0 ? { ...set, faults: 0 } : set)) as Record<string, unknown>, remove, mustExist: true });
  };
  const timeLeft = () => budgetMs - (deps.now().getTime() - started);
  const end = async (state: 'done' | 'failed', set: Record<string, unknown>) => {
    // The page Archive says from now on that it broke off, and whether the search holds everything.
    if (state === 'failed' && j.kind === 'rebuild') set = { message: `${String(set.message)} What the search holds until then stands on the page Archive.` };
    await change({ ...set, state, finishedAt: deps.now().toISOString() }, ['runningUntil', 'tries', 'faults']);
    deps.log({ event: 'job', job: id, kind: j.kind, state, ms: deps.now().getTime() - started });
    return 'done' as const;
  };
  try {
    // An upload uses one more run: it leaves the file out that five runs didn't get on with.
    if (tries > (j.kind === 'upload' ? TRIES + 1 : TRIES)) return await end('failed', { message: 'This couldn\'t be finished after five tries. Try it with fewer items.' });
    const step = await { zip, check, upload, rebuild }[j.kind](deps, tools, j, change, timeLeft);
    if (step) return await end('done', step);
    await change({}, ['runningUntil']);
    return 'more';
  } catch (err) {
    if (err instanceof Problem) return await end('failed', { message: err.message });
    deps.log({ event: 'job-error', job: id, kind: j.kind, ...logError(err) });
    if (counted.faults + 1 >= FAULTS) return await end('failed', { message: plainError(err).message.replace(' It is tried again by itself.', ' Start it again.') });
    // A fault says nothing about the file of an upload that is being read.
    await deps.table.change('JOBS', id, { set: { tries: counted.tries, faults: counted.faults + 1 }, remove: ['runningUntil'], mustExist: true });
    return 'more';
  }
}

type Step = (deps: Deps, tools: JobTools, j: JobRow, change: (set: Record<string, unknown>) => Promise<boolean>, timeLeft: () => number) => Promise<Record<string, unknown> | undefined>;

/** Why a search doesn't find everything at this moment, as a sentence; empty if it does. */
async function lacks(deps: Deps, f: Filters): Promise<string> {
  const row = await deps.table.get<Partial<Manifest>>('INDEX', 'MANIFEST');
  if ((await makingNew(deps, row ?? {}))?.part) return 'The search held only a part of the archive, because it was being made new or that had broken off. What it didn\'t hold is missing here. Do it once more when the page Archive no longer says so.';
  const waits = await whatWaits(deps, f);
  if (waits.items) return 'New items were still being added to the search and are not among them. Do it once more when the page Archive no longer says so.';
  return waits.pictures ? 'Words in some pictures were still being read. Items that only such words would find are not among them. Do it once more when the page Archive no longer says so.' : '';
}

/** The list of a job's items, written down once, so that new items don't move the places. */
async function idsOf(deps: Deps, tools: JobTools, j: JobRow, change: (set: Record<string, unknown>) => Promise<boolean>): Promise<string[]> {
  const key = `${place(j.id)}ids.txt`;
  const which = j.input as Which;
  let list = await deps.index.read(key);
  if (!list) {
    const ids: string[] = [];
    // Written down before the list: a run that is cut off behind the list finds it there and doesn't look again.
    await change({ notAll: which.ids ? '' : await lacks(deps, which.filters ?? {}) });
    if (which.ids) ids.push(...new Set(which.ids));
    else for await (const id of tools.searcher.ids(which.filters ?? {})) ids.push(id);
    list = Buffer.from(ids.join('\n'));
    await deps.index.put(key, list, { type: 'text/plain' });
    await change({ total: ids.length });
  }
  return Buffer.from(list).toString('utf8').split('\n').filter(Boolean);
}

// --- ZIP -------------------------------------------------------------------------------------------------------------------

const NUMBER = /^[+-][\d\s().-]+$/;
/**
 * A cell for a table. A program for tables never takes it for a formula. In much of Europe such a program parts the
 * cells at ";", whatever stands in quotes, so what follows a separator within the text is looked at like a beginning.
 */
const cell = (v: unknown): string => {
  let s = v === undefined || v === null ? '' : String(v);
  if (/^[\t\r]/.test(s) || (/^[\s"]*[=@+-]/.test(s) && !NUMBER.test(s.trim()))) s = `'${s}`;
  s = s.replace(/([;\t\r\n](?:(?![;\t\r\n])[\s"])*)([=@+-][^;\t\r\n]*)/g, (all: string, before: string, rest: string) => (NUMBER.test(rest) ? all : `${before}'${rest}`));
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const LIST_HEAD = ['folder', 'service', 'account', 'kind', 'sent (UTC)', 'captured (UTC)', 'from', 'to', 'with', 'title', 'uploaded by hand', 'version', 'id', 'doubt about the sender'];
const people = (l: Item['recipients']) => (l ?? []).map((p) => [p.name, p.address && (p.name ? `<${p.address}>` : p.address)].filter(Boolean).join(' ')).join('; ');

/** A folder name a person can read: "2026-03-02 1405 gmail 1a2b3c4d5e6f". */
export const zipFolder = (i: Pick<Item, 'sentAt' | 'onDay' | 'connector' | 'id'>): string => `${(i.onDay ?? i.sentAt).slice(0, 10)}/${(i.onDay ?? i.sentAt).slice(0, 10)}${i.onDay ? '' : ` ${i.sentAt.slice(11, 16).replace(':', '')}`} ${i.connector} ${i.id.slice(0, 16)}`;

const PACKED = /^(audio|video|image)\/|zip|pdf|gzip|compressed/;
const README = `This ZIP was made by Archive Suite.

Each item has a folder of its own:
  item.json     who, when and what, with the SHA-256 value of every file
  original/     exactly what the service sent
  files/        attachments

list.csv        all items in this ZIP as a table
SHA256SUMS.txt  the SHA-256 value of every file, as it was written down when the item was stored

To compare the files with their values:
  Mac or Linux: open a terminal in this folder and run   shasum -a 256 -c SHA256SUMS.txt
  Windows:      Get-FileHash "path of a file"   shows the value of one file
`;

const notAll = async (deps: Deps, j: JobRow): Promise<string> => (await getJob(deps, j.id))?.notAll ?? '';
/** So many items with a fault are named as a person knows them. The page shows no more. */
const NAMED = 50;
/** Never throws: a name that can't be had leaves the number. */
const wrongItems = (deps: Deps, ids: readonly string[]): Promise<WrongItem[]> =>
  Promise.all(ids.slice(0, NAMED).map(async (id): Promise<WrongItem> => {
    const item = (await readItem(deps, id).catch(() => undefined))?.item;
    if (item && typeof item.service === 'string') return { id, kind: item.kind, title: String(item.title ?? '').slice(0, 200) || undefined, service: item.service, ...(item.onDay ? { onDay: item.onDay } : item.sentAtKnown ? { sentAt: item.sentAt } : {}), capturedAt: item.capturedAt };
    const row = await deps.table.get<ItemRow>(`ITEM#${id}`, 'META').catch(() => undefined);
    return { id, ...(row ? { kind: row.kind, capturedAt: row.capturedAt } : {}) };
  }));
/** What is left of longer work at the pace it has, if that is long. */
export function howLong(done: number, left: number, ms: number): string {
  const minutes = (left * ms) / done / 60_000;
  if (minutes < 10) return '';
  return ` At this pace it takes about ${minutes < 100 ? `${Math.round(minutes / 10) * 10} minutes` : `${Math.round(minutes / 60)} hours`} more.`;
}

const zip: Step = async (deps, tools, j, change, timeLeft) => {
  const ids = await idsOf(deps, tools, j, change);
  const missing = await notAll(deps, j);
  if (!ids.length) throw new Problem('setup', `There is nothing to put into a ZIP.${missing && ` ${missing}`}`);
  const parts = [...(j.parts ?? [])];
  const wrong = [...(j.wrong ?? [])];
  let wrongCount = j.wrongCount ?? 0;
  let before: string | undefined;
  /** An item counts once, however many of its files are gone. */
  const lacking = (id: string): void => {
    if (before !== id && (wrongCount += 1) <= 1000) wrong.push(id);
    before = id;
  };
  let at = j.done;
  while (at < ids.length) {
    if (parts.length > (j.parts?.length ?? 0) && timeLeft() < 5 * 60_000) return undefined;
    const from = at;
    const day = j.createdAt.slice(0, 10);
    const name = `archive-${day}${parts.length ? `-${parts.length + 1}` : ''}.zip`;
    const key = `${place(j.id)}${name}`;
    const sums: string[] = [];
    const lacks: string[] = [];
    const list: string[] = [LIST_HEAD.join(',')];
    let size = 0;
    const z = archiver('zip', { zlib: { level: 6 }, forceZip64: false });
    let broken: unknown;
    const fill = (async () => {
      const add = async (data: Buffer | AsyncIterable<Uint8Array>, path: string, options: { store?: boolean; date?: Date } = {}) => {
        const { Readable } = await import('node:stream');
        const source = Buffer.isBuffer(data) ? data : Readable.from(data);
        const finished = once(z, 'entry');
        if (source instanceof Readable) source.on('error', (err) => z.destroy(err));
        z.append(source, { name: path, ...options } as archiver.EntryData);
        await finished;
      };
      const began = Date.now();
      let shown = began;
      while (at < ids.length && size < ZIP_SIZE && (at === from || timeLeft() > 3 * 60_000)) {
        const id = ids[at];
        const found = await readItem(deps, id).catch((err: unknown) => {
          if (err instanceof SyntaxError) return undefined;
          throw err;
        });
        at += 1;
        if (!found) {
          lacks.push(`${id}  the item can't be read in the archive`);
          lacking(id);
          continue;
        }
        const { item, row } = found;
        const folder = zipFolder(item);
        const date = new Date(item.sentAt);
        await add(Buffer.from((await deps.archive.read(`${row.folder}item.json`))!), `${folder}/item.json`, { date });
        sums.push(`${row.jsonSha256}  ${folder}/item.json`);
        for (const f of item.files) {
          if (!(await deps.archive.head(row.folder + f.path))) {
            lacks.push(`${id}  ${folder}/${f.path} is no longer in the archive`);
            lacking(id);
            continue;
          }
          await add(await deps.archive.stream(row.folder + f.path), `${folder}/${f.path}`, { store: PACKED.test(f.type), date });
          sums.push(`${f.sha256}  ${folder}/${f.path}`);
          size += f.size;
        }
        list.push([folder, item.service, item.account, item.kind, item.onDay ?? (item.sentAtKnown ? item.sentAt : ''), item.capturedAt, people(item.sender ? [item.sender] : []), people(item.recipients), item.way === 'upload' ? item.extra?.who : '', item.title, item.byHand ? 'yes' : 'no', item.versionNumber, item.id, typeof item.extra?.senderDoubt === 'string' ? item.extra.senderDoubt : ''].map((v) => cell(typeof v === 'string' ? plainName(v) : v)).join(','));
        if (Date.now() - shown > 2000) {
          shown = Date.now();
          await change({ shown: at, message: START_TEXT.zip + howLong(at - from, ids.length - at, shown - began) });
        }
      }
      await add(Buffer.from(`\ufeff${list.join('\r\n')}\r\n`), 'list.csv');
      await add(Buffer.from(`${sums.join('\n')}\n`), 'SHA256SUMS.txt');
      if (lacks.length) await add(Buffer.from(`Not in this ZIP, though the search found it:\n${lacks.join('\n')}\n`), 'MISSING.txt');
      if (missing) await add(Buffer.from(`This ZIP doesn't hold everything that was asked for.\n${missing}\n`), 'NOT-COMPLETE.txt');
      await add(Buffer.from(README), 'READ-ME.txt');
      await z.finalize();
    })().catch((err: unknown) => {
      broken = err;
      z.destroy(err as Error);
    });
    try {
      const put = await deps.index.put(key, z as unknown as AsyncIterable<Uint8Array>, { type: 'application/zip' });
      await fill;
      if (broken) throw broken;
      parts.push({ key, name, size: put.size, items: list.length - 1 });
    } catch (err) {
      await fill;
      throw broken ?? err;
    }
    await change({ parts, done: at, wrong, wrongCount, tries: 0 });
  }
  const lost = wrongCount ? ` But ${many(wrongCount)} of ${many(ids.length)} items can't be read whole in the archive. MISSING.txt in the ZIP names them.` : '';
  return { parts, done: at, ...(wrong.length ? { wrongItems: await wrongItems(deps, wrong) } : {}), message: `${parts.length === 1 ? 'The ZIP is ready' : `${parts.length} ZIP files are ready`}${missing ? `, but not complete. ${missing}` : '.'}${lost}` };
};

// --- The others ------------------------------------------------------------------------------------------------------------

const check: Step = async (deps, tools, j, change, timeLeft) => {
  const ids = await idsOf(deps, tools, j, change);
  const wrong = [...(j.wrong ?? [])];
  let wrongCount = j.wrongCount ?? 0;
  for (let at = j.done; at < ids.length; at += 20) {
    if (at > j.done && timeLeft() < RESERVE) return undefined;
    const answers = await Promise.all(ids.slice(at, at + 20).map(async (id) => ({ id, r: await checkItem(deps, id, hashOf) })));
    for (const { id, r } of answers) if (!r?.ok && (wrongCount += 1) <= 1000) wrong.push(id);
    await change({ done: Math.min(at + 20, ids.length), wrong, wrongCount, tries: 0 });
  }
  const n = ids.length;
  const missing = await notAll(deps, j);
  const but = missing && ` But not everything was looked at. ${missing}`;
  if (!n) return { done: 0, message: `There is nothing to check.${missing && ` ${missing}`}` };
  return { done: n, wrong, ...(wrong.length ? { wrongItems: await wrongItems(deps, wrong) } : {}), message: (wrongCount ? `${many(wrongCount)} of ${many(n)} items are not as they were stored.` : `${n === 1 ? 'The item is' : `${missing ? 'These' : 'All'} ${many(n)} items are`} exactly as stored.`) + but };
};

const upload: Step = async (deps, tools, j, change, timeLeft) => {
  const input = j.input as { upload: string; read: readonly ReadChoice[] };
  const u = await getUpload(deps, input.upload);
  if (!u) {
    if (j.results?.length) return { message: 'The files are in the archive.' }; // only the tidying up was still open
    throw new Problem('gone', 'This upload is no longer there.');
  }
  const results = [...(j.results ?? [])];
  /** So many runs before this one, one after the other, got no further. They all had the first of the files left. */
  let tries = j.tries ?? 0;
  try {
    for (const f of u.files.slice(results.length)) {
      if (results.length > (j.results?.length ?? 0) && timeLeft() < RESERVE) return undefined;
      const { unfinished, ...r } = await keepFile(deps, tools.services, tools.readers, u, f.n, input.read.find((x) => x.n === f.n), () => timeLeft() > RESERVE, tries < TRIES);
      if (unfinished && (unfinished === 'moved' || tries + 1 < TRIES)) {
        // What was read is known next time, so each run gets further. One that didn't is counted.
        await change({ ...(unfinished === 'moved' ? { tries: 0 } : {}), message: `${f.name.slice(0, 80)}: ${many(r.messages ?? 0)} messages so far.` });
        return undefined;
      }
      results.push(unfinished ? { ...r, problem: gaveUp(f.name) } : r);
      tries = 0;
      await change({ results, done: results.length, total: u.files.length, tries: 0 });
    }
  } finally {
    await deps.starter.start({ do: 'index' });
  }
  await clearUpload(deps, u);
  const messages = results.reduce((n, r) => n + (r.messages ?? 0), 0);
  return { results, done: results.length, total: u.files.length, message: `${results.length === 1 ? 'One file is' : `${many(results.length)} files are`} in the archive${messages ? `, with ${many(messages)} single ${messages === 1 ? 'message' : 'messages'}` : ''}.` };
};

const rebuild: Step = async (deps, _tools, j, change, timeLeft) => {
  let after = j.place;
  let done = j.done;
  for (let first = true; ; first = false) {
    if (!first && timeLeft() < RESERVE) return undefined;
    const r = await rebuildStep(deps, { after, fresh: j.id }, Math.min(30_000, Math.max(1000, timeLeft() - RESERVE)));
    if (r.busy) {
      await change({ tries: 0 });
      continue;
    }
    if (r.given) throw new Problem('gone', 'Making the search new was begun once more after this. The later one goes on.');
    done += r.items;
    after = r.next;
    if (!after) break;
    await change({ place: after, done, tries: 0 });
  }
  await deps.starter.start({ do: 'index' });
  return { done, message: `${many(done)} ${done === 1 ? 'item was' : 'items were'} found in the archive and ${done === 1 ? 'is' : 'are'} being taken into the new search. In a large archive that takes hours. When the notice about it on the page Archive is gone, the new search is in use.` };
};
