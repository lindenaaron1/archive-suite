/**
 * An export of a person's own data as it comes in: one ZIP, several that belong together, or a folder whose files come one
 * by one. Its lists name pictures and files that lie elsewhere in it, so it is read as one thing.
 */
import { Problem, type Attachment, type Captured } from '../../core/contract.js';
import { sha256 } from '../../core/ids.js';
import { isOfTheFile } from '../../core/intake.js';
import { checkFile } from '../../core/whole.js';
import { fileFault, NOTE, type InFile, type ReadCtx, type ReadItem } from '../../core/readers/_reader.js';
import { short } from '../../core/readers/_records.js';
import { sourceOf } from './export-files.js';
import { brief, inZip, isZip } from './packages.js';
import { inTar } from './tar-index.js';

const isTar = (f: Pick<InFile, 'name'>): boolean => /\.tar$/i.test(f.name);
export const isPackage = (f: Pick<InFile, 'name'>): boolean => isZip(f) || isTar(f);

export interface Opened {
  /** The files of all packages under their names in them, and the ones that came by themselves. */
  readonly files: readonly InFile[];
  /** The file that came in: the package, or the file itself. What is said of a file is said of this one. */
  from(f: InFile): InFile;
  /** One entry of a list. One that nobody can make sense of costs only itself: it is left out and counted. */
  entry(f: InFile, make: () => ExportItem | undefined): ExportItem | undefined;
}

export interface ExportItem extends Captured {
  /** The version it has with all of its files. */
  readonly version: string;
  /** The files that it names and that aren't there, for the person. */
  readonly lacks?: string;
  /** They will not come later either, as the export says itself. */
  readonly never?: boolean;
  /** The names of all of its files in their order, those that are there and those that aren't. */
  readonly names?: readonly string[];
}

const withOnly = (version: string, have: readonly string[]): string => `${version} ${have.length ? `with only ${sha256(JSON.stringify(have)).slice(0, 12)}` : 'without files'}`;

/**
 * An item some of whose files aren't there. Its version says which ones it has, so that a later export with more of them,
 * or with others, is a new version, and one that is there with all of them stays as it is.
 */
export function lacking(item: Captured & { readonly version: string }, lacks: string): ReadItem {
  return {
    ...item,
    version: withOnly(item.version, (item.attachments ?? []).map((a) => a.name)),
    unlessStored: item.version,
    extra: { ...item.extra, filesNotInExport: brief(lacks) },
  };
}

/** With more files than this there are too many sets of them to ask for. */
const MOST_FILES = 5;
const mayBePartly = (item: Captured, names: readonly string[]): boolean => !item.attachments?.length && names.length > 1 && names.length <= MOST_FILES;
/**
 * The version in which an item is stored already with some of its files, for one that comes without any. Then this poorer
 * one is left out too. With other words that version is another one, so a change is still stored.
 */
async function partly(ctx: ReadCtx, item: Captured & { readonly version: string }, names: readonly string[]): Promise<string | undefined> {
  if (!mayBePartly(item, names) || !(await ctx.has?.(item))) return undefined;
  const some = Array.from({ length: 2 ** names.length - 2 }, (_x, i) => withOnly(item.version, names.filter((_n, at) => ((i + 1) >> at) & 1)));
  const there = await Promise.all(some.map((v) => ctx.has!(item, v)));
  return some.find((_v, i) => there[i]);
}

export interface ExportSpec {
  /** The lists of messages and posts, by name and content. */
  isList(f: InFile): boolean | Promise<boolean>;
  /** The items of all lists. An item with a file that isn't there says `lacks`. */
  items(ctx: ReadCtx, all: Opened, lists: readonly InFile[]): AsyncIterable<ExportItem>;
  /** What to tell of a package or a list of files without anything to read. */
  nothing(files: readonly InFile[], name: string): Problem;
}

/** False if a number, a list or an object stands where words belong. */
function isSound(c: Captured): boolean {
  const people = [c.sender, ...(c.recipients ?? [])];
  return [c.sourceId, c.version, c.sentAt, c.title, c.text, c.conversation?.id, c.conversation?.name, ...people.flatMap((p) => [p?.name, p?.address])].every((x) => x === undefined || typeof x === 'string');
}

/** A name such as "../../a.txt" leads outside of the package. No export has one, so nothing refers to it. */
const leadsOut = (f: InFile): boolean => /(^|[/\\])\.\.([/\\]|$)/.test(f.name);

export async function* readExport(ctx: ReadCtx, files: readonly InFile[], spec: ExportSpec): AsyncGenerator<ReadItem> {
  const outer = new Map<InFile, InFile>();
  const damaged = new Set<InFile>();
  const all: InFile[] = [];
  for (const f of files) {
    if (!isPackage(f)) {
      all.push(f);
      continue;
    }
    try {
      for (const x of isTar(f) ? await inTar(f) : await inZip(f)) {
        if (leadsOut(x)) continue;
        outer.set(x, f);
        all.push(x);
      }
    } catch (err) {
      fileFault(ctx, f, err);
      damaged.add(f);
    }
  }
  const from = (f: InFile): InFile => outer.get(f) ?? f;
  /** So many entries of a file that came in were left out. */
  const strange = new Map<InFile, number>();
  const opened: Opened = {
    files: all,
    from,
    entry: (f, make) => {
      try {
        const item = make();
        if (item && !isSound(item)) throw new TypeError('a value of another kind');
        return item;
      } catch (err) {
        if (!isOfTheFile(err)) throw err;
        strange.set(from(f), (strange.get(from(f)) ?? 0) + 1);
        return undefined;
      }
    },
  };
  const lists: InFile[] = [];
  for (const f of all) if (await spec.isList(f)) lists.push(f);

  const wait = (reason: string): void => {
    const [first, ...rest] = files.filter((f) => !damaged.has(f));
    if (first) ctx.wait(first, reason, rest);
    for (const f of rest) ctx.wait(f, reason);
  };
  if (!lists.length) {
    const packages = files.filter((f) => isPackage(f) && !damaged.has(f));
    const loose = files.filter((f) => !isPackage(f));
    const problem = spec.nothing(all, (packages[0] ?? files[0])?.name ?? '');
    // Other parts may still be on their way, but not to an export in another format.
    if (!ctx.final && !all.some((f) => /\.html?$/i.test(f.name))) return wait('Its messages haven\'t come yet.');
    if (packages.length) for (const f of packages) fileFault(ctx, f, problem);
    else if (loose.length && !ctx.unused) throw problem;
    for (const f of loose) ctx.unused?.(f);
    return;
  }

  if (!ctx.final) {
    // The files of a folder, and the parts of a large export, come one after the other. All of it waits for what is named.
    const quiet: ReadCtx = { ...ctx, fault: () => undefined };
    const isNew = async ({ lacks, never: _never, names = [], ...item }: ExportItem): Promise<boolean> => !(await ctx.has?.(item, item.version)) && !(await ctx.has?.(item, lacking(item, lacks!).version)) && !(await partly(ctx, item, names));
    const anyNew = async (some: readonly ExportItem[]): Promise<boolean> => (await Promise.all(some.map(isNew))).includes(true);
    let some: ExportItem[] = [];
    let waits = false;
    for await (const item of spec.items(quiet, opened, lists)) {
      if (!item.lacks || item.never || some.push(item) < AT_ONCE) continue;
      waits = await anyNew(some);
      some = [];
      // One is enough to wait for all of it. A large export isn't gone through to its end for that.
      if (waits) break;
    }
    if (waits || (await anyNew(some))) return wait('Some of its messages name files that haven\'t come yet.');
    strange.clear();
  }
  const used = new Set<InFile>();
  const checked = new Map<InFile, Promise<unknown>>();
  /** What is wrong with a file in a package, if anything. */
  const faultIn = (f: InFile): Promise<unknown> => {
    const known = checked.get(f) ?? checkFile(f).then(() => undefined, (err: unknown) => err ?? new Error('unknown'));
    checked.set(f, known);
    return known;
  };
  const finished = async ({ lacks, never: _never, names = [], ...item }: ExportItem): Promise<ReadItem> => {
    let out: ReadItem = lacks ? lacking(item, lacks) : item;
    if (!item.attachments?.length) {
      const richer = lacks && mayBePartly(item, names) && !(await ctx.has?.(item, item.version)) && !(await ctx.has?.(item, out.version)) ? await partly(ctx, item, names) : undefined;
      return richer ? { ...out, unlessStored: richer } : out;
    }
    // Where the message is there with all of its files, it is left out. What came with it has to be kept by itself then.
    if (lacks && (await ctx.has?.(item, item.version))) return out;
    if (!(await ctx.has?.(item, out.version))) {
      const whole: Attachment[] = [];
      const broken: string[] = [];
      for (const a of item.attachments) {
        const f = sourceOf(a);
        const err = f && (await faultIn(f));
        if (err) {
          fileFault(ctx, from(f), err);
          broken.push(`${a.name} (damaged)`);
        } else whole.push(a);
      }
      if (broken.length) out = lacking({ ...item, attachments: whole }, [lacks, ...broken].filter(Boolean).join(', '));
    }
    for (const a of out.attachments!) {
      const f = sourceOf(a);
      if (f) used.add(f);
    }
    return out;
  };
  yield* sideBySide(spec.items(ctx, opened, lists), finished);
  for (const [f, n] of strange) fileFault(ctx, f, new Problem('format', `${n === 1 ? 'One entry' : `${n.toLocaleString('en-US')} entries`} in "${short(f.name)}" can't be read and ${n === 1 ? 'was' : 'were'} left out.`, { code: NOTE }));
  const isList = new Set(lists);
  for (const f of files) if (!isPackage(f) && !used.has(f) && !isList.has(f)) ctx.unused?.(f);
}

const AT_ONCE = 16;
/** So many letters of items are held at the same time. */
const MOST_HELD = 4 * 1024 * 1024;

/** Finishes a few items at the same time, and gives them out in their order. */
async function* sideBySide(items: AsyncIterable<ExportItem>, finish: (item: ExportItem) => Promise<ReadItem>): AsyncGenerator<ReadItem> {
  let some: ExportItem[] = [];
  let held = 0;
  try {
    for await (const item of items) {
      some.push(item);
      held += typeof item.original.data === 'function' ? 0 : item.original.data.length;
      if (some.length < AT_ONCE && held < MOST_HELD) continue;
      const ready = await Promise.all(some.map(finish));
      some = [];
      held = 0;
      yield* ready;
    }
  } catch (err) {
    // What was read before the fault stays.
    yield* await Promise.all(some.map(finish));
    throw err;
  }
  yield* await Promise.all(some.map(finish));
}

/** One list of many. What can't be read is told of the file that came in, and the others go on. */
export async function* skipDamaged(ctx: ReadCtx, all: Opened, f: InFile, read: () => AsyncIterable<ExportItem> | Iterable<ExportItem>): AsyncGenerator<ExportItem> {
  try {
    yield* read();
  } catch (err) {
    fileFault(ctx, all.from(f), err);
  }
}
