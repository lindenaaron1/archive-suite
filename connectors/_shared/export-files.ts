/** What readers of a person's own data export share: finding the pictures a file names, and reading JSON. */
import { Problem, type Attachment } from '../../core/contract.js';
import { parseJson } from '../../core/readers/_json-text.js';
import { fileFault, type InFile, type ReadCtx } from '../../core/readers/_reader.js';

const last = (path: string): string => path.split('/').pop() ?? path;

/**
 * Finds a file by the end of its path, because exports lie in a folder whose name differs each time. If several fit, it
 * is the one that came in with the list `near`. A file that came alone has lost its folder; it is found by its name if
 * that is one that doesn't repeat, unlike "1.jpg".
 */
export function finder(files: readonly InFile[], from: (f: InFile) => InFile = (f) => f): (path: string, near?: InFile) => InFile | undefined {
  const byName = new Map<string, InFile[]>();
  for (const f of files) {
    const name = last(f.name);
    const list = byName.get(name);
    if (list) list.push(f);
    else byName.set(name, [f]);
  }
  return (path, near) => {
    const list = byName.get(last(path)) ?? [];
    const fit = list.filter((f) => f.name === path || f.name.endsWith(`/${path}`));
    if (fit.length) return (near && fit.find((f) => from(f) === from(near))) ?? fit[0];
    const alone = list.filter((f) => f.name === last(path) && from(f) === f);
    return alone.length === 1 && /\d{8}|[0-9a-f-]{30}/i.test(alone[0].name) ? alone[0] : undefined;
  };
}

const sources = new WeakMap<object, InFile>();
export function attach(f: InFile, name = last(f.name)): Attachment {
  const data = () => f.stream();
  sources.set(data, f);
  return { name, ...(f.type ? { type: f.type } : {}), data };
}
/** The file of the export that was attached. */
export const sourceOf = (a: Attachment): InFile | undefined => (typeof a.data === 'function' ? sources.get(a.data) : undefined);

/** One file of many. What can't be read is told, that file is kept as it is, and the reader goes on with the next one. */
export async function* skipDamaged<T>(ctx: ReadCtx, f: InFile, read: () => AsyncIterable<T>): AsyncGenerator<T> {
  try {
    yield* read();
  } catch (err) {
    fileFault(ctx, f, err);
  }
}

/** The beginning of a file, without reading the rest. */
export const startOf = async (f: InFile, bytes = 200): Promise<string> => Buffer.from(await f.random.read(0, Math.min(f.size, bytes))).toString('utf8');

/** A file that is too large, or that the store doesn't give, says so in its own words. Only what can't be understood is damaged. */
export async function readJson<T>(f: InFile, what: string, start = /^\uFEFF?/): Promise<T> {
  const text = Buffer.from(await f.bytes()).toString('utf8').replace(start, '');
  try {
    return parseJson(text) as T;
  } catch {
    throw new Problem('format', `The file ${f.name.split('/').slice(-2).join('/')} of ${what} is damaged.`);
  }
}

/** The objects in a list. What else stands in it is no message and no post. */
export const rowsOf = <T>(list: readonly T[]): T[] => list.filter((x) => typeof x === 'object' && x !== null);
