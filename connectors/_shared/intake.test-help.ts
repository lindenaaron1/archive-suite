/** Files through the real intake: opened, looked at and handed to whoever knows them, as in a run. */
import type { Captured } from '../../core/contract.js';
import { fileOf, FilesProblem, readFiles, type IntakeOptions } from '../../core/intake.js';
import type { InFile } from '../../core/readers/_reader.js';
import { collect } from '../../core/store/memory.js';
import { readers } from '../generated.js';

export interface Arrived {
  readonly items: readonly Captured[];
  readonly waiting: readonly string[];
  readonly together: ReadonlyArray<readonly string[]>;
  readonly unread: readonly string[];
  /** What the person is told of files that can't be read. */
  readonly told: readonly string[];
}

export async function arrive(files: Readonly<Record<string, Uint8Array | string>> | readonly InFile[], o: Partial<IntakeOptions> = {}): Promise<Arrived> {
  const list = Array.isArray(files) ? (files as readonly InFile[]) : Object.entries(files as Record<string, Uint8Array | string>).map(([name, data]) => fileOf(name, Buffer.from(data as never)));
  const waiting = new Map<string, string>();
  const unread: string[] = [];
  const together: Array<readonly string[]> = [];
  const items: Captured[] = [];
  let told: string[] = [];
  try {
    for await (const c of readFiles(list, { account: 'pat', own: [], timeZone: 'UTC', allReaders: readers, final: true, now: () => new Date('2026-03-02T12:00:00Z'), log: () => undefined, ...o }, { waiting, unread, together })) items.push(c);
  } catch (err) {
    if (!(err instanceof FilesProblem)) throw err;
    told = err.files.map((f) => `${f.file}: ${f.message}`);
  }
  return { items, waiting: [...waiting.keys()], together, unread, told };
}

/** The files of all items with what is in them: "rose.jpg: made-up picture". */
export async function filesOf(items: readonly Captured[]): Promise<string[]> {
  const out: string[] = [];
  for (const a of items.flatMap((i) => i.attachments ?? [])) {
    const data = typeof a.data === 'function' ? await a.data() : a.data;
    out.push(`${a.name}: ${Buffer.from(data instanceof Uint8Array || typeof data === 'string' ? (data as Uint8Array) : await collect(data)).toString('utf8')}`);
  }
  return out.sort();
}
