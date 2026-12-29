import { Problem } from './contract.js';
import type { InFile } from './readers/_reader.js';
import { TIME_UP } from './http.js';
import { FileChanged, type FileInfo, type Files } from './store/types.js';
import { short } from './readers/_records.js';
import { typeOfName } from './text.js';

/** Why the store didn't give a file out. Undefined: the error comes from somewhere else. */
function refusal(err: unknown, name: string): Problem | undefined {
  const e = err as { $metadata?: { httpStatusCode?: number }; code?: unknown; syscall?: unknown } | undefined;
  if (err instanceof Problem || !e || (e.$metadata === undefined && e.syscall === undefined && typeof e.code !== 'string')) return undefined;
  const status = e.$metadata?.httpStatusCode;
  if (status === 403 || e.code === 'EACCES' || e.code === 'EPERM')
    return new Problem('permission', `"${name}" may not be read: the store refuses it. Mostly it is locked with a key of AWS (KMS) that the archive has no right to. Put it into the folder again without that lock, or take it out. It is tried again by itself.`, { status });
  return new Problem('network', `"${name}" couldn't be fetched from the folder${status ? ` (${status})` : ''}. It is tried again by itself.`, { status });
}

/** The same file, but one that can't be fetched is told by its name. `onFault`: which one it was. */
export function named(f: InFile, onFault: (f: InFile) => void): InFile {
  const told = (err: unknown): unknown => {
    const why = refusal(err, short(f.name)) ?? err;
    if (why instanceof Problem && (why.kind === 'permission' || why.kind === 'network')) onFault(file);
    return why;
  };
  const telling = async <T>(get: () => Promise<T>): Promise<T> => {
    try {
      return await get();
    } catch (err) {
      throw told(err);
    }
  };
  const pieces = async function* (all: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    try {
      yield* all;
    } catch (err) {
      throw told(err);
    }
  };
  const file: InFile = {
    ...f,
    bytes: (max) => telling(() => f.bytes(max)),
    stream: async () => pieces(await telling(() => f.stream())),
    random: { size: f.random.size, read: (from, to) => telling(() => f.random.read(from, to)) },
  };
  return file;
}

/**
 * A file in a bucket, as readers want it. If its etag is known, only that very file is read: when a newer one takes its
 * name meanwhile, the step ends and is done again with the newer one, so that never half of each is stored.
 */
export function storedFile(files: Files, f: FileInfo, name: string): InFile {
  const open = async (range?: { from: number; to: number }): Promise<AsyncIterable<Uint8Array>> => {
    try {
      return await files.stream(f.key, range, { etag: f.etag });
    } catch (err) {
      if (err instanceof FileChanged) throw new Problem('limit', `"${(name.split('/').pop() ?? name).slice(0, 80)}" was replaced while it was read. The new one is read next.`, { code: TIME_UP });
      throw err;
    }
  };
  const piece = async (from: number, to: number) => {
    const parts: Uint8Array[] = [];
    if (to > from) for await (const p of await open({ from, to })) parts.push(p);
    return Buffer.concat(parts);
  };
  return {
    name,
    size: f.size,
    modified: f.modified,
    type: typeOfName(name),
    bytes: async (max = 200 * 1024 * 1024) => {
      if (f.size > max) throw new Problem('format', `"${(name.split('/').pop() ?? name).slice(0, 80)}" is larger than ${Math.round(max / 1024 / 1024)} MB, too large to be read.`);
      return piece(0, f.size);
    },
    stream: () => open(),
    random: { size: f.size, read: piece },
  };
}
