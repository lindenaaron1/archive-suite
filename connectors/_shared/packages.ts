/** Exports that come as one package: the chat and the files it names belong together, so the reader takes the package as a whole. */
import { Problem } from '../../core/contract.js';
import { MOST_INSIDE_ONE, MOST_UNPACKED, zipFile } from '../../core/intake.js';
import type { InFile } from '../../core/readers/_reader.js';
import { openZip } from '../../core/zip.js';

export const isZip = (f: Pick<InFile, 'name'>): boolean => /\.zip$/i.test(f.name);
/** Nothing that people send shrinks more than this. A small file must not fill the archive. */
const MOST_SHRUNK = 200;
/** Files that computers add to a package by themselves. */
const EXTRA = /(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$|desktop\.ini$)/i;

const lists = new WeakMap<InFile, Promise<readonly InFile[]>>();

/**
 * The files in a ZIP. Only their list is read; each is unpacked when it is asked for. A name is never used as a place on
 * a disk, so one that leads outside of the package is only a name that nothing refers to.
 */
export function inZip(f: InFile): Promise<readonly InFile[]> {
  let list = lists.get(f);
  if (!list) lists.set(f, (list = open(f)));
  return list;
}

async function open(f: InFile): Promise<readonly InFile[]> {
  const entries = await openZip(f.random, MOST_INSIDE_ONE, () => new Problem('format', `The ZIP file holds more than ${MOST_INSIDE_ONE.toLocaleString('en-US')} files. Unpack it, and bring the files in several smaller packages.`));
  if (entries.reduce((n, e) => n + e.size, 0) > Math.max(MOST_UNPACKED, f.size * MOST_SHRUNK)) throw new Problem('format', 'The ZIP file holds far more than its size allows for. That is too much to be read here.');
  return entries.filter((e) => !EXTRA.test(e.name)).map(zipFile);
}

/** For `look`: the names in a ZIP. None if it can't be opened; whoever reads it says why. */
export async function namesInZip(f: InFile): Promise<readonly string[]> {
  try {
    return (await inZip(f)).map((x) => x.name);
  } catch (err) {
    if (err instanceof Problem && err.kind === 'format') return [];
    throw err;
  }
}

export const lastOf = (name: string): string => name.split('/').pop() ?? name;
/** The folder of a file with the slash at its end; "" at the top. */
export const folderOf = (name: string): string => name.slice(0, name.lastIndexOf('/') + 1);
/** Text that a reader shows beside an item has an end. */
export const brief = (s: string, most = 1000): string => (s.length > most ? s.slice(0, most) : s);
