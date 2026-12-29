/**
 * Upload by hand: files of any kind go straight into the intake bucket, large ones in parts, and become items when the
 * person presses Keep. Every item says that a person put it in, so it is never taken for an automatic copy.
 */
import { isKnown, isStored, keep, type Origin } from './archive.js';
import type { Services } from './connections.js';
import { Problem, type Captured } from './contract.js';
import { UPLOAD_KIND_NAMES, UPLOAD_KINDS, type NewUpload, type ReadChoice, type UploadForm, type UploadLook, type UploadPlan, type UploadResult } from './client/types.js';
import { hashOf, isoDate, randomId, stableJson, versionOf } from './ids.js';
import { FilesProblem, readFiles, tooSlow, whatIsIn, type Filling } from './intake.js';
import { TIME_UP } from './http.js';
import { Looks, type Kept } from './looks.js';
import type { InFile, Look, Reader } from './readers/_reader.js';
import { getSettings } from './settings.js';
import { storedFile } from './stored-file.js';
import type { Deps, Row } from './store/types.js';
import { safeName, typeOfName } from './text.js';
import { zonedToUtc } from './time.js';
import { openZip } from './zip.js';

const GB = 1024 ** 3;
export const LARGEST_UPLOAD = 5 * GB;
const MOST_FILES = 500;
/** Smaller files go in one piece. */
const ONE_PIECE = 32 * 1024 * 1024;
const PART = 16 * 1024 * 1024;
const LINK_SECONDS = 6 * 3600;
/** So many files stand in one row of the table. A row holds 400 KB at most, and a file with a long name takes about 2 KB. */
const FILES_A_ROW = 40;

interface UploadFile {
  readonly n: number;
  readonly name: string;
  readonly size: number;
  readonly type: string;
  readonly modified?: string;
  readonly key: string;
  readonly upload?: string;
  readonly partSize?: number;
}
export interface UploadRow {
  readonly pk: string;
  readonly sk: 'META';
  readonly id: string;
  readonly form: UploadForm;
  readonly files: readonly UploadFile[];
  readonly createdAt: string;
  /** Files that are whole, by number. */
  readonly ready: Readonly<Record<string, true>>;
  /** The work that keeps this upload, while it is waiting, at work or done. */
  readonly job?: string;
  /** The work that tried to keep it and failed. The person may try again. */
  readonly failedJob?: string;
}

const rowKey = (id: string) => `UP#${id}`;
export const getUpload = async (deps: Pick<Deps, 'table'>, id: string): Promise<UploadRow | undefined> => {
  const row = await deps.table.get<Omit<UploadRow, 'files'> & { readonly files?: readonly UploadFile[] }>(rowKey(id), 'META');
  if (!row) return undefined;
  // The list of files stands in rows of its own, and each finished file has a small row, so that many can finish at the same time.
  const lists = await allRows<Row & { readonly files: readonly UploadFile[] }>(deps, rowKey(id), 'FILES#');
  const ready = await allRows<Row>(deps, rowKey(id), 'READY#');
  // Work that failed, or that is gone, no longer holds the upload: it can be kept again or thrown away.
  const work = row.job && row.job !== 'yes' ? await deps.table.get<Row & { readonly state?: string }>('JOBS', row.job) : undefined;
  const failed = row.job !== undefined && row.job !== 'yes' && (!work || work.state === 'failed');
  return { ...row, files: [...(row.files ?? []), ...lists.flatMap((l) => l.files)], ready: Object.fromEntries(ready.map((r) => [r.sk.slice(6), true as const])), job: failed ? undefined : row.job, ...(failed ? { failedJob: row.job } : {}) };
};

async function allRows<T extends Row>(deps: Pick<Deps, 'table'>, pk: string, begins?: string): Promise<T[]> {
  const out: T[] = [];
  let after: string | undefined;
  do {
    const r = await deps.table.query<T>(pk, { ...(begins ? { begins } : {}), after });
    out.push(...r.rows);
    after = r.next;
  } while (after);
  return out;
}

function readForm(f: Partial<UploadForm> | undefined): UploadForm {
  if (!f || !UPLOAD_KINDS.includes(f.what as UploadForm['what'])) throw new Problem('setup', 'Choose what it is.');
  if (f.date && !/^\d{4}-\d{2}-\d{2}$/.test(f.date)) throw new Problem('setup', 'Enter the day it happened as a date.');
  const text = (v: unknown, most: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, most) : undefined);
  const form = { what: f.what!, who: text(f.who, 300), date: f.date || undefined, note: text(f.note, 5000) };
  return Object.fromEntries(Object.entries(form).filter(([, v]) => v !== undefined)) as unknown as UploadForm;
}

export async function startUpload(deps: Deps, input: Partial<NewUpload>): Promise<UploadPlan> {
  const form = readForm(input.form);
  const list = Array.isArray(input.files) ? input.files : [];
  if (!list.length) throw new Problem('setup', 'Choose at least one file.');
  if (list.length > MOST_FILES) throw new Problem('setup', `At most ${MOST_FILES} files at a time.`);
  const id = randomId(16);
  const files: UploadFile[] = [];
  const plan: Array<UploadPlan['files'][number]> = [];
  for (const [n, f] of list.entries()) {
    const name = String(f?.name ?? '').slice(0, 300) || `file ${n + 1}`;
    const size = Number(f?.size);
    if (!Number.isInteger(size) || size < 0) throw new Problem('setup', `"${name.slice(0, 80)}" has no size.`);
    if (size === 0) throw new Problem('setup', `"${name.slice(0, 80)}" is empty.`);
    if (size > LARGEST_UPLOAD) throw new Problem('setup', `"${name.slice(0, 80)}" is larger than 5 GB.`);
    const type = typeof f.type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(f.type) ? f.type : typeOfName(name);
    const key = `uploads/${id}/${n}/${safeName(name)}`;
    const base = { n, name, size, type, modified: isoDate(f.modified), key };
    if (size <= ONE_PIECE) {
      files.push(base);
      plan.push({ n, put: await deps.intake.uploadLink(key, { seconds: LINK_SECONDS, type, size }) });
    } else {
      const upload = await deps.intake.startParts(key, type);
      files.push({ ...base, upload, partSize: PART });
      plan.push({ n, parts: { size: PART, count: Math.ceil(size / PART) } });
    }
  }
  // The lists first: an upload that is there has all of its files.
  for (let i = 0; i < files.length; i += FILES_A_ROW) await deps.table.put({ pk: rowKey(id), sk: `FILES#${String(i / FILES_A_ROW).padStart(3, '0')}`, files: files.slice(i, i + FILES_A_ROW).map(tidy) });
  await deps.table.put({ pk: rowKey(id), sk: 'META', id, form, createdAt: deps.now().toISOString() });
  return { id, files: plan };
}
const tidy = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

function fileOfUpload(u: UploadRow, n: unknown): UploadFile {
  const f = u.files.find((x) => x.n === Number(n));
  if (!f) throw new Problem('gone', 'There is no such file in this upload.');
  return f;
}

/** Addresses for the parts of a large file. A file that goes in one piece is its own part 1: a new address for it, when the first one is too old. */
export async function partLinks(deps: Deps, u: UploadRow, input: { file?: unknown; parts?: unknown }): Promise<Array<{ part: number; url: string; headers?: Readonly<Record<string, string>> }>> {
  const f = fileOfUpload(u, input.file);
  const parts = Array.isArray(input.parts) ? input.parts.map(Number) : [];
  if (!f.upload && parts.length === 1 && parts[0] === 1) return [{ part: 1, ...(await deps.intake.uploadLink(f.key, { seconds: LINK_SECONDS, type: f.type, size: f.size })) }];
  const count = f.upload ? Math.ceil(f.size / f.partSize!) : 0;
  if (!parts.length || parts.length > 100 || parts.some((p) => !Number.isInteger(p) || p < 1 || p > count)) throw new Problem('setup', 'Ask for up to 100 parts of a large file.');
  return Promise.all(parts.map(async (part) => ({ part, url: await deps.intake.partLink(f.key, f.upload!, part, LINK_SECONDS) })));
}

export async function finishFile(deps: Deps, u: UploadRow, input: { file?: unknown; parts?: unknown }): Promise<void> {
  const f = fileOfUpload(u, input.file);
  if (u.ready[f.n]) return;
  if (f.upload) {
    const count = Math.ceil(f.size / f.partSize!);
    const parts = (Array.isArray(input.parts) ? (input.parts as Array<{ part: number; etag: string }>) : []).map((p) => ({ part: Number(p?.part), etag: String(p?.etag ?? '') })).sort((a, b) => a.part - b.part);
    if (parts.length !== count || parts.some((p, i) => p.part !== i + 1 || !p.etag)) throw new Problem('setup', 'Some parts of this file are missing.');
    if (!(await deps.intake.head(f.key))) await deps.intake.finishParts(f.key, f.upload, parts);
  }
  const there = await deps.intake.head(f.key);
  if (!there || there.size !== f.size) throw new Problem('setup', `"${f.name.slice(0, 80)}" didn't arrive whole. Send it again.`);
  await deps.table.put({ pk: rowKey(u.id), sk: `READY#${f.n}` });
}

const uploaded = (deps: Pick<Deps, 'intake'>, f: UploadFile) => storedFile(deps.intake, { key: f.key, size: f.size, modified: f.modified }, f.name);

/** Looks at the finished files and names the ones that can be read into single messages. */
export async function lookAtUpload(deps: Deps, u: UploadRow, readers: readonly Reader[]): Promise<UploadLook[]> {
  const files = u.files.filter((x) => u.ready[x.n]).map((f) => ({ f, file: uploaded(deps, f) }));
  const found: Array<{ f: UploadFile; file: InFile; best?: Look & { readonly reader: Reader }; unsure?: true }> = [];
  for (const { f, file } of files) {
    const best = await whatIsIn(file, readers).catch(() => undefined); // a damaged file is kept as it is
    found.push({ f, file, best: best && best.sure >= 50 && !(await onlySound(best, file)) ? best : undefined });
  }
  // Sound looks the same whoever recorded it, and alone it says nothing about its call.
  const calls = readers.find((r) => r.id === CALLS);
  const isSound = (file: InFile) => calls !== undefined && isWhole(calls, file);
  const sound = files.some(({ file }) => isSound(file));
  for (const x of found) {
    if (x.best || isSound(x.file)) continue;
    // A table with headings nobody knows: the person can say which column is what. Beside sound it is a list of calls.
    const reader = sound ? calls : readers.find((r) => r.id === 'csv');
    const look = await reader?.look(x.file, await x.file.random.read(0, Math.min(x.file.size, LOOKED_AT)));
    if (reader && look && look.sure > 0) Object.assign(x, { best: { reader, ...look }, unsure: true });
  }
  // The reader of the lists that came with the sound takes it too.
  const lists = new Set(found.flatMap(({ best }) => (best?.reader.together ? [best.reader] : [])));
  const out: UploadLook[] = [];
  for (const { f, file, best, unsure } of found) {
    let is = best;
    let besideList = false;
    if (!is) {
      for (const reader of lists) {
        const look = isWhole(reader, file) ? await reader.look(file, new Uint8Array()) : undefined;
        if (look && look.sure >= 50) is = { reader, ...look };
      }
      // A picture alone says nothing. A list of messages that came with it may name it.
      const names = is ? undefined : [...lists].find((r) => r.beside?.(file));
      if (names) { is = { reader: names, sure: 50, what: 'A file that may belong to the messages beside it' }; besideList = true; }
    }
    const beside = besideList || (is !== undefined && isWhole(is.reader, file) && is.reader.together === true);
    // A file that can't be read is told when it is kept.
    const unclearDate = is?.reader.unclearDate ? await is.reader.unclearDate(file).catch(() => undefined) : undefined;
    // Sound has no columns: they are asked for the list beside it.
    out.push({ n: f.n, name: f.name, ...(is ? { reader: { id: is.reader.id, name: is.reader.name, what: is.what ?? is.reader.name, needsColumns: is.reader.columns !== undefined && !isWhole(is.reader, file), ...(unclearDate ? { unclearDate } : {}), ...(unsure ? { unsure } : {}), ...(beside ? { beside } : {}) } } : {}) });
  }
  return out;
}
/** The reader of recordings and the lists of calls beside them. */
const CALLS = 'recordings';
const LOOKED_AT = 64 * 1024;
/** Sound without a list that says which call it is, alone or in a ZIP. Kept as a file it is all there; read, it would stand there twice. */
async function onlySound(best: { readonly reader: Reader }, file: InFile): Promise<boolean> {
  if (isWhole(best.reader, file)) return best.reader.together === true;
  if (best.reader.id !== CALLS || !/\.zip$/i.test(file.name)) return false;
  return !(await openZip(file.random)).some((e) => /\.(csv|json|xml|txt)$/i.test(e.name));
}
const isWhole = (reader: Reader, file: InFile): boolean => (typeof reader.whole === 'function' ? reader.whole(file) : reader.whole === true);

/** What is to be read, as it stands in the work. */
interface Choice extends ReadChoice {
  /** It is read together with a file further down the list. */
  readonly later?: true;
  /** The files before it that are read together with this one. */
  readonly with?: readonly number[];
}

/**
 * Files that were uploaded in one go and are read by the same reader belong together: a list of calls and its
 * recordings, or a package and the chats that name its files. A ZIP is a delivery of its own, unless there are single
 * files beside it, or the service packs one export into several of them. Lists of different accounts, or with different
 * answers about their dates, are never read together. A picture for which nobody chose an account is offered to each of
 * them, because only the list that names it can say whose it is. The last list brings the whole lot.
 */
function together(u: UploadRow, choices: readonly ReadChoice[], readers: readonly Reader[]): Choice[] {
  const out: Choice[] = choices.map((c) => ({ ...c }));
  const fileOf = (c: ReadChoice) => u.files.find((f) => f.n === c.n)!;
  for (const reader of readers.filter((r) => r.together)) {
    const all = choices.filter((c) => c.reader === reader.id).sort((a, b) => u.files.indexOf(fileOf(a)) - u.files.indexOf(fileOf(b)));
    const isLoose = (c: ReadChoice) => isWhole(reader, { name: fileOf(c).name, size: fileOf(c).size } as InFile);
    const groups = new Map<string, ReadChoice[]>();
    const groupOf = (c: ReadChoice) => stableJson([c.account ?? '', (reader.unclearDate && c.mapping?.options?.dateOrder) || '']);
    for (const c of all) if (!isLoose(c)) groups.set(groupOf(c), [...(groups.get(groupOf(c)) ?? []), c]);
    const accounts = new Set(all.map((c) => c.account).filter(Boolean)).size;
    let lots: ReadChoice[][];
    if (groups.size < 2) lots = accounts > 1 ? [] : [all];
    // A sound that no list names becomes a recording of its own, so it can't be offered to several lists.
    else if (!reader.beside) lots = accounts > 1 ? [] : [all];
    else lots = [...groups.values()].map((lists) => all.filter((c) => lists.includes(c) || (isLoose(c) && (!c.account || c.account === lists[0].account))));
    for (const lot of lots) {
      if (lot.length < 2 || (!reader.parts && lot.every((c) => /\.zip$/i.test(fileOf(c).name)))) continue;
      const last = lot.findLast((c) => !isLoose(c)) ?? lot[lot.length - 1];
      const first = <K extends keyof ReadChoice>(k: K) => lot.map((c) => c[k]).find((v) => v !== undefined);
      const put = (c: Choice) => void (out[out.findIndex((x) => x.n === c.n)] = c);
      for (const c of lot) if (c !== last) put({ n: c.n, reader: c.reader, later: true });
      put(tidy({ n: last.n, reader: last.reader, account: first('account'), own: first('own'), timeZone: first('timeZone'), mapping: first('mapping'), with: lot.filter((c) => c !== last).map((c) => c.n) }));
    }
  }
  return out;
}

export const UPLOAD_ORIGIN: Origin = { connector: 'upload', service: 'Uploaded by hand', connection: { id: 'upload', name: 'Upload' }, way: 'upload' };

/** Checks what is to be read before the work starts, so that a wrong choice is told at once. */
export function readChoices(u: UploadRow, input: unknown, readers: readonly Reader[]): ReadChoice[] {
  if (u.job) throw new Problem('setup', 'This upload is being kept already.');
  const missing = u.files.filter((f) => !u.ready[f.n]);
  if (missing.length) throw new Problem('setup', `Not everything has arrived yet: ${missing.slice(0, 3).map((f) => f.name.slice(0, 60)).join(', ')}${missing.length > 3 ? ' ...' : ''}`);
  const choices = (Array.isArray(input) ? (input as ReadChoice[]) : []).map((r) => {
    const f = fileOfUpload(u, r?.n);
    if (!readers.some((x) => x.id === r.reader)) throw new Problem('setup', 'There is no such reader.');
    return tidy({ n: f.n, reader: r.reader, account: r.account ? String(r.account).slice(0, 300) : undefined, own: Array.isArray(r.own) ? r.own.map(String).slice(0, 200) : undefined, timeZone: r.timeZone ? String(r.timeZone) : undefined, mapping: r.mapping });
  });
  return together(u, choices, readers);
}

/** The service a reader's files come from, if exactly one row says so. */
function originFor(services: Services, reader: string): Origin {
  const own = services.all.filter((e) => e.about.type === 'files' && e.about.readers?.includes(reader));
  return own.length === 1 ? { connector: own[0].about.id, service: own[0].about.service, connection: UPLOAD_ORIGIN.connection, way: 'upload' } : UPLOAD_ORIGIN;
}

/** Said of a file that no run could get on with. The file itself is stored by then. */
export const gaveUp = (name: string): string => `${tooSlow(name).message} The file is kept as it is.`;

/**
 * Makes items of one file: itself, and what a reader finds in it. Can be repeated: nothing is kept twice. `unfinished`:
 * the time was over; "moved" if this run got on with it, else "stuck". `read`: false for a file that no run could get
 * on with.
 */
export async function keepFile(deps: Deps, services: Services, readers: readonly Reader[], u: UploadRow, n: number, choice: Choice | undefined, inTime: () => boolean, read = true): Promise<UploadResult & { unfinished?: 'moved' | 'stuck' }> {
  const f = fileOfUpload(u, n);
  const settings = await getSettings(deps);
  if (!(await deps.intake.head(f.key))) throw new Problem('gone', `"${f.name.slice(0, 80)}" is no longer there. Upload it again.`);
  const { form } = u;
  const [y, m, d] = (form.date ?? '').split('-').map(Number);
  // Noon only gives the item its place among the others. What is shown is the day.
  const when = form.date ? { sentAt: zonedToUtc(y, m, d, 12, 0, 0, 0, settings.timeZone).toISOString(), onDay: form.date } : {};
  const who: Record<string, string> = form.who ? { who: form.who } : {};
  const item: Captured = {
    sourceId: `file ${await hashOf(await deps.intake.stream(f.key))}`,
    // The same file with another note becomes a new version, so that no word a person wrote is lost.
    version: versionOf({ form, name: f.name }),
    kind: 'file',
    account: 'Upload',
    ...when,
    title: f.name,
    text: form.note,
    original: { name: f.name, type: f.type, data: () => deps.intake.stream(f.key) },
    extra: { what: UPLOAD_KIND_NAMES[form.what], ...who, ...(f.modified ? { fileChanged: f.modified } : {}) },
  };
  const kept = await keep(deps, UPLOAD_ORIGIN, item);
  const result = { n, name: f.name, item: kept.id, known: kept.result === 'known' };
  if (!choice) return result;
  const keptRow = (of: number) => `KEPT#${of}`;
  if (choice.later) {
    await deps.table.put({ pk: rowKey(u.id), sk: keptRow(n), item: kept.id });
    return result;
  }
  if (!read) return { ...result, problem: gaveUp(f.name) };
  const lot = [...(choice.with ?? []).map((x) => fileOfUpload(u, x)), f];
  // The messages of a lot name the list they stand in, not the sound beside it.
  const reader = readers.find((r) => r.id === choice.reader);
  const list = [f, ...lot].find((x) => reader && !isWhole(reader, uploaded(deps, x)));
  const from = list && list !== f ? ((await deps.table.get<{ readonly item: string }>(rowKey(u.id), keptRow(list.n)))?.item ?? kept.id) : kept.id;

  const origin = originFor(services, choice.reader);
  let problem: string | undefined;
  // What a run before this one found out about the files in a package.
  const place = `LOOKS#${n}`;
  const before = await deps.table.get<Row & { readonly looks?: Kept }>(rowKey(u.id), place);
  const looks = new Looks(before?.looks);
  const filling: Filling = { waiting: new Map(), unread: [], items: 0 };
  let stored = 0;
  const goOn = async () => {
    const now = looks.kept();
    const moved = stored > 0 || stableJson(now) !== stableJson(before?.looks ?? {});
    if (moved) await deps.table.put({ pk: rowKey(u.id), sk: place, looks: now });
    return { ...result, messages: filling.items, unfinished: moved ? ('moved' as const) : ('stuck' as const) };
  };
  /** Nothing says when a sound without call details was recorded, but the person may have. */
  const asKept = (c: Captured): Captured => ({ ...c, ...(c.extra?.withoutCallDetails ? when : {}), extra: { ...who, ...c.extra, fromUpload: from } });
  try {
    const found = readFiles(
      lot.map((x) => uploaded(deps, x)),
      {
        has: ({ account, sourceId }) => isKnown(deps, origin.connector, { account, sourceId }),
        known: (c) => isStored(deps, origin.connector, asKept(c)),
        account: choice.account || 'Upload', own: choice.own ?? [], timeZone: choice.timeZone || settings.timeZone, mapping: choice.mapping, readers: [choice.reader], allReaders: readers, final: true, keepFiles: false, looks, noteStored: true, timeShort: () => !inTime(),
        now: deps.now, log: (event, numbers) => deps.log({ event: `reader: ${event}`.slice(0, 100), ...numbers }),
      },
      filling,
    );
    for await (const c of found) {
      if ((await keep(deps, origin, asKept(c))).result === 'stored') stored += 1;
      if (!inTime()) return await goOn();
    }
    if (!filling.items) problem = 'No single messages were found in this file. It is kept as it is.';
  } catch (err) {
    if (err instanceof Problem && err.more.code === TIME_UP) return goOn();
    if (!(err instanceof Problem) || err.kind !== 'format') throw err;
    problem = err instanceof FilesProblem ? err.message : `${err.message} The file is kept as it is.`;
  }
  return { ...result, messages: filling.items, ...(problem ? { problem } : {}) };
}

/** Takes the uploaded copies away after everything is stored. */
export async function clearUpload(deps: Deps, u: UploadRow): Promise<void> {
  for (const f of u.files) await deps.intake.remove(f.key);
  for (const r of await allRows<Row>(deps, rowKey(u.id))) await deps.table.remove(r.pk, r.sk);
}

/** A person closed the page in the middle: what arrived is thrown away on their word. */
export async function dropUpload(deps: Deps, u: UploadRow): Promise<void> {
  if (u.job) throw new Problem('setup', 'This upload is being kept already.');
  for (const f of u.files) if (f.upload && !u.ready[f.n]) await deps.intake.dropParts(f.key, f.upload);
  await clearUpload(deps, u);
}
