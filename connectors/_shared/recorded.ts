/** Recordings that lie as files beside their details, as recording systems export them: what their readers share. */
import { Problem, type Attachment, type Captured } from '../../core/contract.js';
import { fileFault, NOTE, type InFile, type ReadCtx } from '../../core/readers/_reader.js';
import { typeOfName } from '../../core/text.js';

/** Sound, and screens and calls with a picture. */
export const MEDIA = /\.(wav|mp3|m4a|aac|ogg|opus|amr|flac|wma|gsm|au|vox|g729|spx|mp4|m4v|webm|mkv|mov|avi|wmv)$/i;

export const baseName = (name: string): string => name.split(/[/\\]/).pop() ?? name;
/** Folder and name without the ending, in small letters: the same for a recording and the details beside it. */
export const besideName = (name: string): string => name.replace(/\\/g, '/').replace(/\.[a-z0-9]{1,5}$/i, '').toLowerCase();

const typeOf = (f: InFile): string => f.type ?? typeOfName(f.name);
export const asOriginal = (f: InFile): Captured['original'] => ({ name: baseName(f.name).slice(0, 80), type: typeOf(f), data: async () => f.stream() });
export const asAttachment = (f: InFile): Attachment => ({ name: baseName(f.name).slice(0, 80), type: typeOf(f), data: async () => f.stream() });
/** Stands in the item with its reason, because the file never came. */
export const notThere = (name: string, reason: string): Attachment => ({ name, data: () => Promise.reject(new Problem('gone', reason)) });

/** A recording whose details never came. It is kept, so that nothing is lost. */
export const loneRecording = (f: InFile, account: string): Captured => ({
  sourceId: `${baseName(f.name).toLowerCase()} ${f.size}`,
  version: 'recording',
  kind: 'recording',
  account,
  sentAt: f.modified,
  title: baseName(f.name).slice(0, 80),
  original: asOriginal(f),
  extra: { withoutCallDetails: true },
});

/** "Incoming call, 3:05, busy" */
export function titleOf(what: string, direction: Captured['direction'], seconds?: number, result?: string): string {
  const way = direction === 'in' ? 'Incoming ' : direction === 'out' ? 'Outgoing ' : direction === 'internal' ? 'Internal ' : '';
  const name = `${way}${way ? what.toLowerCase() : what}`;
  const s = Math.round(seconds ?? 0);
  const two = (n: number) => String(n).padStart(2, '0');
  const length = s > 0 ? (s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`) : '';
  return [name, length, result ?? ''].filter(Boolean).join(', ');
}

/** What was said, one line for each turn: "Pat: Hello." */
export function turns(parts: Iterable<{ readonly who?: string; readonly words?: string }>): string {
  const out: string[] = [];
  let last: string | undefined;
  for (const { who, words } of parts) {
    const w = (words ?? '').trim();
    if (!w) continue;
    if (out.length && who === last) out[out.length - 1] += ` ${w}`;
    else out.push(who ? `${who}: ${w}` : w);
    last = who;
  }
  return out.join('\n');
}

/**
 * What `read` makes of a whole file, or undefined if the file is damaged or larger than `max`. A fault on the way to the
 * file says nothing about the file: it ends the run, and the next run reads the file again.
 */
export async function unlessDamaged<T>(f: InFile, max: number, read: (data: Uint8Array) => T | Promise<T>): Promise<T | undefined> {
  let data: Uint8Array;
  try {
    data = await f.bytes(max);
  } catch (err) {
    if (err instanceof Problem && err.kind === 'format') return undefined;
    throw err;
  }
  try {
    return await read(data);
  } catch (err) {
    // The bytes are here: whatever goes wrong now is the file's own.
    return err instanceof Problem && err.kind !== 'format' ? Promise.reject(err) : undefined;
  }
}

/**
 * Damaged files among many: the reader goes on with the others. Each damaged file is kept as it is, and the person is
 * told which one it was: file by file where the intake takes that, else in one sentence at the end.
 */
export class Damaged {
  private readonly said: string[] = [];
  constructor(private readonly ctx: ReadCtx) {}

  /** Runs `read` for this file; that it can't be read is noted, everything else that goes wrong ends the run. */
  async *skip<T>(file: InFile, read: () => AsyncIterable<T>): AsyncGenerator<T> {
    try {
      yield* read();
    } catch (err) {
      if (this.ctx.fault) fileFault(this.ctx, file, err);
      else if (err instanceof Problem && err.kind === 'format') this.said.push(err.message);
      else throw err;
    }
  }

  /** `read`: the file was read all the same. */
  note(file: InFile, message: string, read = false): void {
    if (this.ctx.fault) fileFault(this.ctx, file, new Problem('format', message, read ? { code: NOTE } : {}));
    else this.said.push(message);
  }

  tell(): void {
    if (this.said.length) throw new Problem('format', `${this.said.slice(0, 3).join(' ')}${this.said.length > 3 ? ` And ${this.said.length - 3} more.` : ''}`);
  }
}
