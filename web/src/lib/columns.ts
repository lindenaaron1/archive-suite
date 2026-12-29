// Which column of a table is what.
import type { ColumnsAnswer, ConnectionDetail, Mapping, ReaderView, SearchAnswer } from '../../../core/client/types.js';
import { bare, count } from './show';
import { FileGone } from './upload';

/** The readers whose tables may need a choice. A connection without a list of readers may get any table. */
export const tableReaders = (all: readonly ReaderView[], named: readonly string[] | undefined): ReaderView[] =>
  all.filter((r) => r.targets.length > 0 && (named?.length ? named.includes(r.id) : r.id === 'csv'));

/** A folder or an SFTP server without a list of kinds: any table may come, so its columns can be chosen before the first one. */
export const takesAnyFile = (a: Pick<ConnectionDetail['about'], 'doors' | 'readers'>): boolean => !a.readers?.length && (a.doors ?? []).some((d) => d === 's3' || d === 'sftp');

/**
 * What to say of tables that came into such a folder and that nobody could read: they are kept as files, and the
 * connection works. It is certain only as long as nothing but files came out of it. `chosen`: the columns are chosen by now.
 */
export function keptTables(files: Pick<SearchAnswer, 'items' | 'total' | 'next'> | null, all: number | undefined, endings: readonly string[], chosen: boolean): string | null {
  if (!files || files.next || all !== files.total) return null;
  const n = files.items.filter((i) => endings.some((e) => bare(i.title).trim().toLowerCase().endsWith(e.toLowerCase()))).length;
  if (!n) return null;
  const what = n === 1 ? '1 table was kept only as a file, because its columns' : `${count(n)} tables were kept only as files, because their columns`;
  return chosen ? `${what} weren't known then. Put ${n === 1 ? 'it' : 'them'} into the folder once more to have ${n === 1 ? 'it' : 'them'} read.` : `${what} aren't known.`;
}

/** The reader for a file: by its ending; the first one otherwise. */
export const readerFor = (readers: readonly ReaderView[], fileName: string): ReaderView | undefined =>
  readers.find((r) => r.endings.some((e) => fileName.toLowerCase().endsWith(e.toLowerCase()))) ?? readers[0];

export const SAMPLE_BYTES = 3 * 1024 * 1024;
/** The start of a table is enough. A table with lines may be cut after a line; JSON and XML can't be cut. */
export function cutSample(name: string, bytes: Uint8Array, whole: boolean): Uint8Array | null {
  if (whole) return bytes;
  if (!/\.(csv|tsv|txt)$/i.test(name)) return null;
  const at = bytes.lastIndexOf(10);
  return at > 0 ? bytes.subarray(0, at + 1) : null;
}
export async function sampleOf(file: File): Promise<Uint8Array | null> {
  const start = await file.slice(0, SAMPLE_BYTES).arrayBuffer().catch(() => { throw new FileGone(); });
  return cutSample(file.name, new Uint8Array(start), file.size <= SAMPLE_BYTES);
}
export function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export type Choice = Readonly<Record<string, string>>;
export const startChoice = (reader: ReaderView, answer: Pick<ColumnsAnswer, 'columns' | 'guess'>, have?: Mapping): Record<string, string> => {
  const from = have && Object.values(have.columns).some((c) => answer.columns.includes(c)) ? have.columns : answer.guess.columns;
  return Object.fromEntries(reader.targets.map((t) => [t.id, from[t.id] && answer.columns.includes(from[t.id]!) ? from[t.id]! : '']));
};
/** The columns shown first: what must be there, what was found or chosen before, and what a person would miss most. */
const ALWAYS = ['from', 'to', 'text'];
export const isMain = (t: ReaderView['targets'][number], guess: Mapping['columns'], have?: Mapping['columns']): boolean => Boolean(t.needed || guess[t.id] || have?.[t.id] || ALWAYS.includes(t.id));
/** What still has to be chosen. */
export const missingTargets = (reader: ReaderView, choice: Choice): string[] => reader.targets.filter((t) => t.needed && !choice[t.id]).map((t) => t.label);

export type DateOrder = 'auto' | 'mdy' | 'dmy';
export function mappingOf(choice: Choice, order: DateOrder, timeZone: string): Mapping {
  return { columns: Object.fromEntries(Object.entries(choice).filter(([, c]) => c)), ...(timeZone.trim() ? { timeZone: timeZone.trim() } : {}), ...(order === 'auto' ? {} : { options: { dateOrder: order } }) };
}
/** The first values of a column, to see what it holds. */
export const examples = (answer: ColumnsAnswer, column: string): string => {
  const i = answer.columns.indexOf(column);
  return i < 0 ? '' : [...new Set(answer.sample.map((r) => (r[i] ?? '').trim()).filter(Boolean))].slice(0, 3).join(' · ');
};
