// Sends files straight to the storage: small ones in one piece, large ones in parts, a few at the same time.
import type { Job, Mapping, NewUpload, ReadChoice, UploadForm, UploadLook, UploadPlan } from '../../../core/client/types.js';
import { ApiError, NO_CONNECTION, post, throughSignIn } from './api';
import { plainName } from './names';

export const LARGEST = 5 * 1024 ** 3;
export const MOST = 500;
const AT_ONCE = 4;
const TRIES = 4;
const LINKS = 50;

/** One chosen file. The number stays with it, whatever is added or taken away. */
export interface Chosen { readonly id: number; readonly file: File; /** Another app or web page sent it here. */ readonly handed?: boolean }
export const sameFile = (a: File, b: File): boolean => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;

/** Adds files to the list, and says in a sentence which ones can't be added. */
export function addFiles(have: readonly Chosen[], more: readonly File[], handed = false): { readonly files: readonly Chosen[]; readonly refused: readonly string[] } {
  const files = [...have];
  const refused: string[] = [];
  let next = Math.max(-1, ...have.map((c) => c.id)) + 1;
  for (const file of more) {
    if (files.some((c) => sameFile(c.file, file))) continue;
    if (file.size === 0) refused.push(`"${plainName(file.name)}" is empty, or it is a folder. Pack a folder into a ZIP first.`);
    else if (file.size > LARGEST) refused.push(`"${plainName(file.name)}" is larger than 5 GB. Split it into smaller files.`);
    else if (files.length >= MOST) { refused.push(`At most ${MOST} files at a time. Upload the rest afterwards.`); break; }
    else files.push({ id: next++, file, ...(handed ? { handed } : {}) });
  }
  return { files, refused };
}

export const newUpload = (form: UploadForm, files: readonly Chosen[]): NewUpload => ({
  form: { what: form.what, ...(form.who?.trim() ? { who: form.who.trim() } : {}), ...(form.date ? { date: form.date } : {}), ...(form.note?.trim() ? { note: form.note.trim() } : {}) },
  files: files.map(({ file }) => ({ name: plainName(file.name), size: file.size, ...(file.type ? { type: file.type } : {}), ...(file.lastModified > 0 ? { modified: new Date(file.lastModified).toISOString() } : {}) })),
});

/** The browser may no longer read a file that was moved, changed or deleted after it was chosen. */
export class FileGone extends Error { constructor() { super('The file can no longer be read. Was it moved or changed?'); } }
/** Whether the browser may still read a file. A failed PUT looks the same without a connection and without the file. */
export async function readable(file: Blob): Promise<boolean> { try { await file.slice(0, 1).arrayBuffer(); return true; } catch { return false; } }

/** What a failed PUT means for the next try. */
export class SendError extends Error { constructor(readonly status: number, message: string) { super(message); } }
/** The storage refuses a link that is too old with 403. Then a new one helps; other refusals stay. */
const tooOld = (e: unknown): boolean => e instanceof SendError && e.status === 403;
export const worthATry = (e: unknown): boolean => (e instanceof SendError ? e.status === 0 || tooOld(e) || e.status === 408 || e.status === 429 || e.status >= 500 : e instanceof ApiError && (e.status === 0 || e.status === 429 || e.status >= 500));

export type Send = (url: string, headers: Readonly<Record<string, string>>, body: Blob, onSent: (bytes: number) => void, signal: AbortSignal) => Promise<string>;
/** One PUT that tells how far it is. Gives the ETag. */
export const sendByRequest: Send = (url, headers, body, onSent, signal) => new Promise((done, fail) => {
  const x = new XMLHttpRequest();
  const stop = (): void => x.abort();
  const end = (): void => signal.removeEventListener('abort', stop);
  x.open('PUT', url);
  // The browser sets the length itself and allows no page to do so.
  for (const [k, v] of Object.entries(headers)) if (!/^(content-length|host)$/i.test(k)) x.setRequestHeader(k, v);
  x.upload.onprogress = (e) => onSent(e.loaded);
  x.onload = () => { end(); if (x.status >= 200 && x.status < 300) { onSent(body.size); done(x.getResponseHeader('etag') ?? ''); } else fail(new SendError(x.status, 'The storage refused this file.')); };
  x.onerror = () => { end(); fail(new SendError(0, NO_CONNECTION)); };
  x.onabort = () => { end(); fail(new DOMException('Stopped', 'AbortError')); };
  if (signal.aborted) { fail(new DOMException('Stopped', 'AbortError')); return; }
  signal.addEventListener('abort', stop);
  x.send(body);
});

const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((done, fail) => {
  const t = setTimeout(done, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); fail(new DOMException('Stopped', 'AbortError')); }, { once: true });
});

interface Link { readonly url: string; readonly headers?: Readonly<Record<string, string>> }
export interface SendOptions { readonly signal: AbortSignal; readonly onSent: (bytes: number) => void; readonly send?: Send; readonly wait?: number }

/** The parts that arrived, so that "Try again" sends only the rest. */
export type Arrived = Map<number, string>;

/** Sends one file and says it is whole. */
export async function sendFile(upload: string, plan: UploadPlan['files'][number], file: File, arrived: Arrived, { signal, onSent, send = sendByRequest, wait = 1000 }: SendOptions): Promise<void> {
  const base = `/api/uploads/${encodeURIComponent(upload)}`;
  const again = async <T,>(work: (turn: number) => Promise<T>): Promise<T> => {
    for (let turn = 0; ; turn++) {
      signal.throwIfAborted();
      try { return await throughSignIn(() => work(turn), signal); } catch (e) {
        if (e instanceof SendError && !(await readable(file))) throw new FileGone();
        if (turn >= TRIES - 1 || !worthATry(e)) throw e;
        await pause(wait * 2 ** turn, signal);
      }
    }
  };
  if (plan.put) {
    let link: Link = plan.put;
    let old = false;
    if (!arrived.has(1)) arrived.set(1, await again(async () => {
      if (old) link = (await post<{ parts: readonly Link[] }>(`${base}/parts`, { file: plan.n, parts: [1] })).parts[0]!;
      old = false;
      try { return await send(link.url, link.headers ?? {}, file, onSent, signal); } catch (e) { old = tooOld(e); throw e; }
    }));
    onSent(file.size);
    await again(() => post(`${base}/finish`, { file: plan.n }));
    return;
  }
  const { size, count } = plan.parts!;
  const lengthOf = (part: number): number => Math.min(size, file.size - (part - 1) * size);
  const under = new Map<number, number>();
  const tell = (): void => onSent(Math.min(file.size, [...arrived.keys()].reduce((s, p) => s + lengthOf(p), 0) + [...under.values()].reduce((s, b) => s + b, 0)));
  const rest = Array.from({ length: count }, (_, i) => i + 1).filter((p) => !arrived.has(p));
  const links = new Map<number, string>();
  let asking: Promise<void> | null = null;
  const linkOf = async (part: number, fresh: boolean): Promise<string> => {
    if (fresh) links.delete(part);
    while (!links.has(part)) {
      asking ??= (async () => {
        const want = [part, ...rest.filter((p) => p !== part && p > part && !links.has(p) && !arrived.has(p))].slice(0, LINKS);
        const a = await post<{ parts: ReadonlyArray<{ part: number; url: string }> }>(`${base}/parts`, { file: plan.n, parts: want });
        for (const p of a.parts) links.set(p.part, p.url);
      })().finally(() => { asking = null; });
      await asking;
    }
    return links.get(part)!;
  };
  tell();
  const queue = [...rest];
  const worker = async (): Promise<void> => {
    for (let part = queue.shift(); part !== undefined; part = queue.shift()) {
      const p = part;
      const etag = await again(async (turn) => {
        const url = await linkOf(p, turn > 0);
        try { return await send(url, {}, file.slice((p - 1) * size, p * size), (b) => { under.set(p, b); tell(); }, signal); } catch (e) { under.delete(p); tell(); throw e; }
      });
      arrived.set(p, etag);
      under.delete(p);
      tell();
    }
  };
  // All of them end before the file fails: no part goes on sending behind "Try again".
  const ends = await Promise.allSettled(Array.from({ length: Math.min(AT_ONCE, rest.length) }, worker));
  const bad = ends.find((e) => e.status === 'rejected');
  if (bad) throw bad.reason;
  await again(() => post(`${base}/finish`, { file: plan.n, parts: [...arrived].sort(([a], [b]) => a - b).map(([part, etag]) => ({ part, etag })) }));
}

/**
 * The work that keeps an upload, when the answer to Keep was lost on its way. `before`: the work there was before Keep was
 * pressed; `names`: the files as they were sent. The newest work stands first.
 */
export const workOf = (jobs: readonly Job[], before: ReadonlySet<string>, names: readonly string[]): Job | null =>
  jobs.find((j) => j.kind === 'upload' && !before.has(j.id) && (j.total === undefined || j.total === names.length) && (j.results ?? []).every((r) => names[r.n]?.slice(0, 300) === r.name)) ?? null;

/** What the person answered about one file that can be read. */
export interface Reading { readonly on: boolean; readonly account: string; readonly own: string; readonly mapping?: Mapping; readonly missing: readonly string[]; /** What stands first in its dates, if the file doesn't show it. */ readonly dayFirst?: boolean }
export type Known = UploadLook & { readonly reader: NonNullable<UploadLook['reader']> };
/** A file that is known is read unless the person says no; a table nobody knows only if they say yes. */
export const startReading = (look: Known): Reading => ({ on: !look.reader.unsure, account: '', own: '', missing: [] });
/** The answer to "Is 3/4/2026 April 3 or March 4?". It counts for all files of the upload that don't show it. */
export const withDayFirst = (looks: readonly Known[], reading: Readonly<Record<number, Reading>>, dayFirst: boolean): Record<number, Reading> =>
  ({ ...reading, ...Object.fromEntries(looks.filter((l) => l.reader.unclearDate).map((l) => [l.n, { ...(reading[l.n] ?? startReading(l)), dayFirst }])) });
/** The files of the same service that are read under another account than this one. */
export const otherAccounts = (looks: readonly Known[], reading: Readonly<Record<number, Reading>>, n: number): readonly Known[] => {
  const mine = looks.find((l) => l.n === n);
  const account = reading[n]?.account.trim();
  return !mine || !account || !reading[n]!.on ? [] : looks.filter((l) => l.n !== n && !l.reader.beside && l.reader.id === mine.reader.id && reading[l.n]?.on && reading[l.n]!.account.trim() !== account);
};
/** The person said that the account of this file is the one of all files of its service. */
export const withAccount = (looks: readonly Known[], reading: Readonly<Record<number, Reading>>, n: number): Record<number, Reading> =>
  ({ ...reading, ...Object.fromEntries(otherAccounts(looks, reading, n).map((l) => [l.n, { ...reading[l.n]!, account: reading[n]!.account.trim() }])) });
/** "WhatsApp chat export (ZIP or TXT)" as "all files of WhatsApp". Kinds of files that belong to no service have no name of one. */
export const filesOf = (reader: { readonly id: string; readonly name: string }): string =>
  ['csv', 'json', 'mail', 'recordings', 'ice-chat'].includes(reader.id) ? 'all files of this kind' : `all files of ${reader.name.replace(/^(?:Calls|Kept chats) of /, '').split(/ \(|:/)[0]!.replace(/(?: chat| export| data archive)+$/, '')}`;
/** The dates of this file are to be read, and nobody has said yet what stands first in them. */
export const asksForDay = (look: Known, r: Reading | undefined): boolean => look.reader.unclearDate !== undefined && r?.on === true && r.dayFirst === undefined;
/** "3/4/2026" as both days it may mean; null if it is written in another way. */
export function bothDays(date: string): { readonly dayFirst: string; readonly monthFirst: string } | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(date);
  if (!m) return null;
  const name = (day: string, month: string): string | null => {
    const d = new Date(Date.UTC(Number(m[3]!.length === 2 ? `20${m[3]}` : m[3]), Number(month) - 1, Number(day)));
    return d.getUTCDate() === Number(day) && d.getUTCMonth() === Number(month) - 1 ? new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' }).format(d) : null;
  };
  const dayFirst = name(m[1]!, m[2]!);
  const monthFirst = name(m[2]!, m[1]!);
  return dayFirst && monthFirst ? { dayFirst, monthFirst } : null;
}
/** What is to be read. Sound beside a list, or pictures beside chats, go with it. */
export function readChoices(looks: readonly Known[], reading: Readonly<Record<number, Reading>>): ReadChoice[] {
  const lists = looks.filter((l) => !l.reader.beside && reading[l.n]?.on);
  return looks.flatMap((l): ReadChoice[] => {
    if (l.reader.beside) return lists.some((x) => x.reader.id === l.reader.id) ? [{ n: l.n, reader: l.reader.id }] : [];
    if (!lists.includes(l)) return [];
    const r = reading[l.n]!;
    const own = namesOf(r.own);
    const mapping = l.reader.unclearDate && r.dayFirst !== undefined ? { ...r.mapping, columns: r.mapping?.columns ?? {}, options: { ...r.mapping?.options, dateOrder: r.dayFirst ? 'dmy' : 'mdy' } } : r.mapping;
    return [{ n: l.n, reader: l.reader.id, ...(r.account.trim() ? { account: r.account.trim() } : {}), ...(own.length ? { own } : {}), ...(mapping ? { mapping } : {}) }];
  });
}

/** "a@example.com, (555) 555-0100" as single names. */
export const namesOf = (text: string): string[] => [...new Set(text.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean))];

// --- What the phone's Share menu sent ------------------------------------------------------------------------------------

const SHARED = 'shared-files';
/** Takes the files the service worker put aside. They stay there until `dropShared`; `taken` fills with their places. */
export async function takeShared(store: Pick<CacheStorage, 'open'>, taken: Request[] = []): Promise<File[]> {
  const cache = await store.open(SHARED);
  const out: File[] = [];
  for (const key of await cache.keys()) {
    const r = await cache.match(key);
    if (!r) continue;
    taken.push(key);
    let name = '';
    try { name = decodeURIComponent(r.headers.get('x-name') ?? ''); } catch { /* the number is the name */ }
    const modified = Number(r.headers.get('x-modified'));
    out.push(new File([await r.blob()], name || `file ${out.length + 1}`, { type: r.headers.get('content-type') ?? '', ...(modified > 0 ? { lastModified: modified } : {}) }));
  }
  return out;
}
/** Deletes those that were taken. What was shared since then stays. */
export const dropShared = async (store: Pick<CacheStorage, 'open'>, taken: readonly Request[]): Promise<void> => { const cache = await store.open(SHARED); await Promise.all(taken.map((key) => cache.delete(key))); };
/** Deletes all of them. */
export const forgetShared = async (store: Pick<CacheStorage, 'delete'>): Promise<void> => { await store.delete(SHARED); };
