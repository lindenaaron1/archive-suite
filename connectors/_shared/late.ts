/** Recordings and transcripts that a service finishes some time after the call. */
import type { Care } from '../../core/careful/care.js';
import { Problem, type Attachment, type Bytes, type Captured } from '../../core/contract.js';

export interface LateFile {
  readonly name: string;
  readonly type?: string;
  readonly size?: number;
  /** Throws a Problem of the kind "gone" as long as the file isn't there. */
  open(): Promise<Bytes>;
}

/**
 * The files of a new item. As long as `young` they may still come: the item goes on the list to be looked at again, and
 * leaves it as soon as all its files are stored. Call it before the item is given out.
 */
export function lateFiles(care: Care, id: string, files: readonly LateFile[], young: boolean, o: { readonly days?: number; readonly firstMs?: number } = {}): Attachment[] {
  if (young && files.length) care.later(id, o.days ?? 2, o.firstMs ?? 10 * 60_000);
  // A file may be opened more than once, and counts once.
  const there = new Set<LateFile>();
  return files.map((f) =>
    care.file(id, f.name, f.type, async () => {
      const data = await f.open();
      if (there.add(f).size === files.length && young) care.allThere(id);
      return data;
    }, f.size),
  );
}

/**
 * For `again`: the item `id` of the list with all its files. What has come is stored at once. One that still isn't there
 * keeps the item on the list, until its time is over.
 */
export function nowComplete(care: Care, id: string, item: Captured, files: readonly LateFile[]): Captured {
  const late = files.map((f) =>
    care.file(id, f.name, f.type, async () => {
      try {
        return await f.open();
      } catch (err) {
        if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
        throw care.notYet(id, err);
      }
    }, f.size),
  );
  return { ...item, completes: true, attachments: [...(item.attachments ?? []).filter((a) => !files.some((f) => f.name === a.name)), ...late] };
}
