/**
 * The one reader step behind all five doors. Files that came in are unpacked (PGP, gz, ZIP, TAR), given to the reader
 * that knows them, and come out as items. A file that isn't an item by itself is kept too, exactly as it came.
 */
import { Problem, type Captured } from './contract.js';
import { TIME_UP } from './http.js';
import { hashOf, sha256, stableJson } from './ids.js';
import { NOBODY, OPEN, readerOf, signOf, STORED, type Looks, type Package } from './looks.js';
import { COLUMNS, isChosen, otherColumns, short, unclearColumns } from './readers/_records.js';
import { NOTE, type InFile, type Mapping, type ReadCtx, type Reader, type ReadItem } from './readers/_reader.js';
import { readTar, type TarFile } from './tar.js';
import { typeOfName } from './text.js';
import { VERSION } from './version.js';
import { Guard, ofZip } from './whole.js';
import { gunzip, inMemory, openZip, type ZipEntry } from './zip.js';
import { MOST_OPENED, openPgp, type PgpKey } from './pgp.js';

export interface IntakeOptions {
  /** Whose messages these are, if a file doesn't say. */
  readonly account: string;
  readonly own: readonly string[];
  readonly timeZone: string;
  readonly mapping?: Mapping;
  /** Only these readers; empty: whichever knows the file. */
  readonly readers?: readonly string[];
  readonly allReaders: readonly Reader[];
  readonly final: boolean;
  readonly pgp?: PgpKey;
  /** Keep each file as an item of its own if no reader takes it whole. Default true. */
  readonly keepFiles?: boolean;
  /**
   * True for a file that is left where it is when it was made for another PGP key, so that it is read once the right key
   * is entered. Not given: such a file is kept as it is at once.
   */
  readonly waitForKey?: (file: InFile) => boolean;
  /**
   * True for a table that is left where it is until the person has said which column is what. `sure`: a reader knows it
   * as a table of its kind. Not given: such a table is kept as it is at once.
   */
  readonly waitForColumns?: (file: InFile, sure: boolean) => boolean;
  readonly openReports?: ReadCtx['openReports'];
  readonly openUnproven?: ReadCtx['openUnproven'];
  readonly googleCopies?: ReadCtx['googleCopies'];
  /** Is anything stored under this number already? */
  readonly has?: ReadCtx['has'];
  /** Is exactly this item stored already? Such items aren't given out again. Many are asked for at the same time. */
  readonly known?: (item: Captured) => Promise<boolean>;
  /** True for a file that no run could get on with. It is kept as it is, and the person is told. */
  readonly givenUp?: (file: InFile) => boolean;
  /** Waited for before the work on a file starts. Of files that are read together it is the one that mostly takes the time. */
  readonly begins?: (file: InFile) => Promise<void>;
  /** Called when a PGP file was opened with `pgp`. */
  readonly unlocked?: () => void;
  /** Most bytes that one file may hold in memory once its packages are opened. `MOST_UNPACKED` unless given. */
  readonly mostUnpacked?: number;
  /** Most bytes of opened packages that are held at the same time, over all files. `MOST_HELD` unless given. */
  readonly mostHeld?: number;
  /** What an earlier run found out about the files in the packages. It is filled further. */
  readonly looks?: Looks;
  /**
   * True: it is noted in `looks` how many items of a file are stored, and that a file in a package is read whole. The
   * next run leaves them out. Whoever sets it stores what is given out before writing `looks` down.
   */
  readonly noteStored?: boolean;
  /**
   * True when the time of the run is nearly over. Then the opening of packages, and the way through what is stored
   * already, stops with a Problem of the kind "limit" (code TIME_UP), and the next run goes on with `looks`.
   */
  timeShort?(): boolean;
  now(): Date;
  log(event: string, numbers?: Readonly<Record<string, number>>): void;
}

export interface IntakeResult {
  /** Names of files that wait for something that hasn't come yet. */
  readonly waiting: ReadonlyMap<string, string>;
  /** Files no reader knows; they are kept as they are. */
  readonly unread: readonly string[];
  /** Names of files that belong together, one list for each file that waits. */
  readonly together?: ReadonlyArray<readonly string[]>;
}
/** The same while it is filled. */
export interface Filling {
  readonly waiting: Map<string, string>;
  readonly unread: string[];
  readonly together?: Array<readonly string[]>;
  /** So many items are in the files so far, with those that were stored before. */
  items?: number;
  /** How many recordings are in a package, by the name of the package as it came in. */
  readonly sounds?: Map<string, number>;
}

export function fileOf(name: string, data: Uint8Array, modified?: string): InFile {
  return {
    name,
    size: data.length,
    modified,
    type: typeOfName(name),
    bytes: async (max = 200 * 1024 * 1024) => {
      if (data.length > max) throw tooLarge(name, max);
      return data;
    },
    stream: async () =>
      (async function* () {
        for (let i = 0; i < data.length; i += 1 << 20) yield data.subarray(i, i + (1 << 20));
      })(),
    random: inMemory(data),
  };
}

/** A file that is held in pieces, as it came out of unpacking. The pieces are never joined unless a reader asks for all of it. */
export function piecesFile(name: string, pieces: readonly Uint8Array[], modified?: string): InFile {
  return heldFile(name, pieces.reduce((n, p) => n + p.length, 0), async () => pieces, modified);
}

/** The same for pieces that are fetched each time they are needed. */
function heldFile(name: string, size: number, held: () => Promise<readonly Uint8Array[]>, modified?: string): InFile {
  return {
    name,
    size,
    modified,
    type: typeOfName(name),
    bytes: async (max = 200 * 1024 * 1024) => {
      if (size > max) throw tooLarge(name, max);
      const pieces = await held();
      return pieces.length === 1 ? pieces[0] : Buffer.concat(pieces);
    },
    stream: async () =>
      (async function* () {
        for (const p of await held()) for (let i = 0; i < p.length; i += 1 << 20) yield p.subarray(i, i + (1 << 20));
      })(),
    random: {
      size,
      read: async (from, to) => {
        const out: Uint8Array[] = [];
        let start = 0;
        for (const p of await held()) {
          if (start >= to) break;
          if (start + p.length > from) out.push(p.subarray(Math.max(0, from - start), to - start));
          start += p.length;
        }
        return out.length === 1 ? out[0] : Buffer.concat(out);
      },
    },
  };
}

/**
 * What came out of the packages of all files that are read in one go. It is held as long as there is room; then the one
 * that wasn't used for the longest time is let go, and is opened again if a reader comes back to it.
 */
class Held {
  private bytes = 0;
  /** The one used last stands at the end. */
  private readonly all = new Map<object, { value: unknown; bytes: number }>();
  constructor(private readonly most: number) {}

  keep<T>(open: (use: (bytes: number) => void) => Promise<T>): () => Promise<T> {
    const key = {};
    let coming: Promise<T> | undefined;
    const fetch = async (): Promise<T> => {
      const mine = { value: undefined as unknown, bytes: 0 };
      try {
        mine.value = await open((n) => {
          mine.bytes += n;
          this.bytes += n;
          for (const [k, x] of this.all) {
            if (this.bytes <= this.most) break;
            this.all.delete(k);
            this.bytes -= x.bytes;
          }
        });
      } catch (err) {
        this.bytes -= mine.bytes;
        throw err;
      }
      this.all.set(key, mine);
      return mine.value as T;
    };
    return () => {
      const there = this.all.get(key);
      if (there) {
        this.all.delete(key);
        this.all.set(key, there);
        return Promise.resolve(there.value as T);
      }
      return (coming ??= fetch().finally(() => (coming = undefined)));
    };
  }
}

export const tooLarge = (name: string, max: number): Problem => new Problem('format', `"${short(name)}" is larger than ${Math.round(max / 1024 / 1024)} MB, too large to be read.`);

/** Sound and pictures are known by their names. Thousands of them come at a time, so nothing is fetched to look at them. */
export const BY_NAME = /\.(wav|mp3|m4a|aac|ogg|opus|amr|flac|wma|gsm|au|vox|g729|spx|mp4|m4v|webm|mkv|mov|avi|wmv|jpe?g|png|gif|heic)$/i;
/** First bytes of a file, for looking at it. */
export const startOf = async (f: InFile): Promise<Uint8Array> => (f.size && !BY_NAME.test(f.name) ? f.random.read(0, Math.min(f.size, 65_536)) : new Uint8Array());

export async function bestReader(f: InFile, readers: readonly Reader[]): Promise<{ reader: Reader; sure: number; what?: string } | undefined> {
  const start = await startOf(f);
  let best: { reader: Reader; sure: number; what?: string } | undefined;
  for (const reader of readers) {
    const l = await reader.look(f, start);
    if (l.sure > (best?.sure ?? 0)) best = { reader, sure: l.sure, what: l.what };
  }
  return best;
}

/**
 * Most that one file from outside may hold in memory once its packages are opened: a TAR, a .gz and a PGP file come out
 * whole, however many files are in them and however deep they are packed. The files of a ZIP are unpacked one by one, when
 * they are read, so all of them together may be larger (`MOST_SHRUNK`); each has to keep to the room when it is held.
 */
export const MOST_UNPACKED = 400 * 1024 * 1024;
/**
 * And so much is held of all files that are read in one go. The function has 1,024 MB: this, one more file that is being
 * opened, and the reader. A single file that holds more than this has the room for itself.
 */
export const MOST_HELD = 300 * 1024 * 1024;
/** Most files that one file from outside may bring, however deep they are packed. */
export const MOST_INSIDE_ONE = 20_000;
/** Most packages among them. Each has to be opened before anything can be noted of what is in it. */
export const MOST_PACKED = 2000;
/** ZIP files in a ZIP have to be unpacked before they can be opened. All of them together may take so many times the room. */
const TIMES_FOR_ZIPS = 5;
/** A ZIP may hold more than the room, for its files are read one by one, but not more than this many times its own size. */
const MOST_SHRUNK = 200;
/** So many files in a package are looked at at the same time, and so many items are looked up. */
const AT_ONCE = 16;
/** Packages in a package are opened a few at a time, as long as they aren't larger than this together. */
const OPENED_TOGETHER = 32 * 1024 * 1024;
/** Items that wait to be looked up hold no more than this in memory, apart from the last of them. */
const LOOKED_UP = 4 * 1024 * 1024;
/** Most that one file inside a TAR may hold. A larger one is left out and named; the package is kept whole. */
const MOST_INSIDE = 200 * 1024 * 1024;
const PACKED = /\.(gpg|pgp|asc|tar\.gz|tgz|tar|gz|zip)$/i;
/** Files of single records. Each may leave out what is empty. */
const RECORDS = /\.(jsonl?|ndjson|xml\w*)$/i;

/** What is left of that for the file being opened. `name`: the file as it came in. */
interface Room {
  left: number;
  /** So many more files may come out of it. */
  files: number;
  /** And so many of them may be packages. */
  packed: number;
  /** So many bytes of ZIP files inside may still be unpacked. */
  zips: number;
  readonly most: number;
  readonly name: string;
}

/** The code of a problem with the file as it came in. Any other problem with a package inside it concerns only that one. */
const NO_ROOM = 'no-room';
const tooMuch = (room: Room): Problem => new Problem('format', `"${short(room.name)}" holds more than ${Math.max(1, Math.round(room.most / 1024 / 1024))} MB when it is unpacked. That is too much to be read here.`, { code: NO_ROOM });

const tooMany = (room: Room, most = MOST_INSIDE_ONE, what = 'files'): Problem => new Problem('format', `"${short(room.name)}" holds more than ${most.toLocaleString('en-US')} ${what}. That is too many to be read here. Unpack it, and bring the files in several smaller packages.`, { code: NO_ROOM });
/** For a file that no run could get on with. */
export const TRIES = 5;
export const tooSlow = (name: string): Problem => new Problem('format', `"${short(name)}" is too much to be read here: ${TRIES} tries didn't get on with it. Bring it in several smaller files.`);
const timeUp = (): Problem => new Problem('limit', 'The time of this run is over. It goes on by itself.', { code: TIME_UP });
/** No name is longer than this; what an outsider makes of it is cut. Its end says the most. */
const nameInside = (name: string): string => (name.length > 500 ? Buffer.from(name.slice(-500)).toString() : name);

/** `note` hears of a file inside that has to be left out. */
interface Unpacking {
  readonly o: IntakeOptions;
  readonly readers: readonly Reader[];
  readonly held: Held;
  readonly room: Room;
  /** So many packages may be opened at the same time. */
  readonly atOnce: number;
  note(problem: Problem): void;
}

/**
 * The files of the package `f`, opened too where they are packages. A damaged one among them says nothing about the
 * others: it is noted, and they are read.
 */
async function unpackAll(files: readonly InFile[], f: InFile, u: Unpacking, depth: number): Promise<InFile[]> {
  const opens = (g: InFile): boolean => PACKED.test(g.name) && (u.o.pgp !== undefined || !/\.(gpg|pgp|asc)$/i.test(g.name));
  if ((u.room.packed -= files.filter(opens).length) < 0) throw tooMany(u.room, MOST_PACKED, 'packages (.zip, .gz and the like)');
  const out: InFile[] = [];
  for (let i = 0; i < files.length; ) {
    const some: InFile[] = [];
    let packages = 0;
    for (let bytes = 0; i < files.length; i++) {
      if (opens(files[i])) {
        bytes += files[i].size;
        if (packages && (packages >= u.atOnce || bytes > OPENED_TOGETHER)) break;
        packages += 1;
      }
      some.push(files[i]);
    }
    const got = await Promise.allSettled(
      some.map(async (g): Promise<{ readonly files: readonly InFile[]; readonly notes: readonly Problem[] }> => {
        if (!opens(g)) return { files: [g], notes: [] };
        const notes: Problem[] = [];
        try {
          return { files: await unpack(g, { ...u, atOnce: packages > 1 ? 1 : u.atOnce, note: (p) => void notes.push(p) }, depth + 1), notes };
        } catch (err) {
          const fault = err instanceof Problem && err.more.code === NO_ROOM ? undefined : faultOf(err, g.name, u.o);
          if (!fault) throw err;
          return { files: [], notes: [...notes, new Problem(fault.kind, `"${short(g.name)}" in "${short(f.name)}" can't be opened. ${fault.message}`)] };
        }
      }),
    );
    // In their order, so that a run that goes on finds each file at the same place.
    for (const r of got) {
      if (r.status === 'rejected') throw r.reason;
      out.push(...r.value.files);
      r.value.notes.forEach(u.note);
    }
  }
  return out;
}

/** Opens packages, also one inside the other, unless a reader wants the package itself. Names keep the way inside. */
async function unpack(f: InFile, u: Unpacking, depth = 0): Promise<InFile[]> {
  if (depth > 4) return [f];
  const { o, room, held } = u;
  if (depth && PACKED.test(f.name) && o.timeShort?.()) throw timeUp();
  const name = f.name.toLowerCase();
  /** Counts what is held. Only the first opening is counted against the room of the file. */
  const counted = <T>(open: (use: (bytes: number) => void) => Promise<T>): (() => Promise<T>) => {
    let first = true;
    return held.keep(async (use) => {
      const out = await open((n) => {
        if (first && (room.left -= n) < 0) throw tooMuch(room);
        use(n);
      });
      first = false;
      return out;
    });
  };
  const inPieces = async (as: string, open: (use: (bytes: number) => void) => Promise<readonly Uint8Array[]>): Promise<InFile[]> => {
    const pieces = counted(open);
    const size = (await pieces()).reduce((n, p) => n + p.length, 0);
    return unpack(heldFile(as, size, pieces, f.modified), u, depth + 1);
  };
  if (/\.(gpg|pgp|asc)$/.test(name) && o.pgp) {
    const key = o.pgp;
    return inPieces(f.name.replace(/\.[a-z]+$/i, ''), async (use) => {
      // Read as a stream: only what comes out is held, and a file made for another key is known after its first bytes.
      const pieces = await openPgp(await f.stream(), key, Math.min(MOST_OPENED, room.most));
      use(pieces.reduce((n, p) => n + p.length, 0));
      o.unlocked?.();
      return pieces;
    });
  }
  if (/\.(tar\.gz|tgz|tar|gz|zip)$/.test(name) && ((await bestReader(f, u.readers))?.sure ?? 0) >= 50) return [f];
  if (/\.(tar\.gz|tgz|tar)$/.test(name)) {
    let told = false;
    const files = counted(async (use) => {
      const list: TarFile[] = [];
      const large = (inside: string): void => {
        if (!told) u.note(new Problem('format', `"${short(inside)}" in "${short(f.name)}" is larger than ${Math.round(MOST_INSIDE / 1024 / 1024)} MB, too large to be read.`));
      };
      for await (const e of readTar(name.endsWith('.tar') ? await f.stream() : gunzip(await f.stream(), short(f.name)), MOST_INSIDE, large)) {
        // The empty files count as well: each takes a place in the list.
        use(e.data.length + 512 + e.name.length);
        if (list.push({ ...e, name: nameInside(e.name) }) > MOST_INSIDE_ONE) throw tooMany(room);
      }
      told = true;
      return list;
    });
    if ((room.files -= (await files()).length) < 0) throw tooMany(room);
    const list = (await files()).map((e, i) => heldFile(e.name, e.data.length, async () => [(await files())[i].data], e.modified));
    return unpackAll(list, f, u, depth);
  }
  if (name.endsWith('.gz')) {
    return inPieces(f.name.slice(0, -3), async (use) => {
      // Kept in the pieces it came in: joined, it would be in memory twice for a moment.
      const parts: Uint8Array[] = [];
      for await (const p of gunzip(await f.stream(), short(f.name))) {
        use(p.length);
        parts.push(p);
      }
      return parts;
    });
  }
  if (name.endsWith('.zip')) {
    // It has to be unpacked whole to be opened, unlike the ZIP that came in.
    if (depth && (room.zips -= f.size) < 0) throw tooMuch({ ...room, most: room.most * TIMES_FOR_ZIPS });
    const entries = await openZip(f.random, room.files, () => tooMany(room));
    // Another package beside it may have taken some of them in the meantime.
    if ((room.files -= entries.length) < 0) throw tooMany(room);
    // Nothing that people send shrinks this much. A small file must not fill the archive.
    if (entries.reduce((n, e) => n + e.size, 0) > Math.max(room.most, f.size * MOST_SHRUNK)) throw tooMuch({ ...room, most: Math.max(room.most, f.size * MOST_SHRUNK) });
    const list = entries.map((x) => ({ ...x, name: nameInside(x.name) })).filter((e) => !/(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$)/.test(e.name));
    return unpackAll(list.map((e) => fileInZip(e, held, Math.min(MOST_UNPACKED, room.most))), f, u, depth);
  }
  return [f];
}

/** So many files of a ZIP are looked at to tell what it holds. */
const LOOKED_AT = 200;

/**
 * What a file seems to hold, for the question whether to read it into single messages. For a ZIP it is what most surely
 * stands in it, and a list of calls or messages says more than the sound beside it.
 */
export async function whatIsIn(f: InFile, readers: readonly Reader[]): Promise<{ reader: Reader; sure: number; what?: string } | undefined> {
  const own = await bestReader(f, readers);
  if ((own && own.sure >= 50) || !/\.zip$/i.test(f.name)) return own;
  const all = (await openZip(f.random)).map(zipFile);
  const files = [...all.filter((x) => !BY_NAME.test(x.name)).slice(0, LOOKED_AT), ...all.filter((x) => BY_NAME.test(x.name)).slice(0, 5)];
  let best: Awaited<ReturnType<typeof bestReader>>;
  for (let i = 0; i < files.length; i += 16) {
    // A file inside that can't be opened says nothing about the others.
    for (const l of await Promise.all(files.slice(i, i + 16).map((x) => bestReader(x, readers).catch(() => undefined)))) if (l && l.sure > (best?.sure ?? 0)) best = l;
  }
  return best;
}

/** A file inside a ZIP. It is unpacked only when it is read. */
export const zipFile = (e: ZipEntry): InFile => fileInZip(e, new Held(MOST_HELD), MOST_UNPACKED);

/** `most`: a larger one can only be read from its start to its end, not from any place. */
function fileInZip(e: ZipEntry, held: Held, most: number): InFile {
  const all = held.keep(async (use) => {
    if (e.size > most) throw tooLarge(e.name, most);
    use(e.size);
    return e.bytes(most);
  });
  let whole = false;
  const file: InFile = {
    name: e.name,
    size: e.size,
    modified: e.modified,
    type: typeOfName(e.name),
    bytes: async (max = 200 * 1024 * 1024) => {
      if (e.size > max) throw tooLarge(e.name, max);
      return whole ? all() : e.bytes(max);
    },
    stream: async () => e.stream(),
    random: {
      size: e.size,
      read: async (a, b) => {
        // The first bytes come from the stream, so that looking at a large file doesn't unpack all of it.
        if (a === 0 && b <= 65_536 && !whole) return e.start(b);
        whole = true;
        return (await all()).subarray(a, b);
      },
    },
  };
  return ofZip(file, e);
}

/** The file itself as an item. The same bytes are never kept twice. `reason`: why it could not be read into messages. */
export async function wholeFile(f: InFile, o: Pick<IntakeOptions, 'account'>, reason?: string): Promise<Captured> {
  return {
    sourceId: `file ${await hashOf(await f.stream())}`,
    version: 'file',
    kind: 'file',
    account: o.account,
    sentAt: f.modified,
    title: short(f.name),
    original: { name: short(f.name), type: f.type ?? typeOfName(f.name), data: () => f.stream() },
    extra: { file: f.name.slice(0, 300), ...(reason ? { unread: true, reason: reason.slice(0, 300) } : {}) },
  };
}

/**
 * True if an error is the file's own fault: it is damaged, made for another key, or its reader stumbles over it. The
 * store, the network and the clock are no fault of the file; such an error ends the step and the file is tried again.
 */
export function isOfTheFile(err: unknown): boolean {
  if (err instanceof Problem) return err.kind === 'format' || err.kind === 'key';
  for (let e = err as { name?: unknown; code?: unknown; syscall?: unknown; $metadata?: unknown; $fault?: unknown; cause?: unknown } | undefined, depth = 0; e && typeof e === 'object' && depth < 3; e = e.cause as typeof e, depth++) {
    // An answer of AWS, an error of the file system or of the network.
    if (e.$metadata !== undefined || e.$fault !== undefined || e.syscall !== undefined) return false;
    if (typeof e.code === 'string' && /^(E(?!RR_)[A-Z0-9_]+|UND_ERR_\w+|ERR_(STREAM_PREMATURE_CLOSE|SOCKET_\w+|TLS_\w+|HTTP2_\w+))$/.test(e.code)) return false;
    if (e.name === 'AbortError' || e.name === 'TimeoutError') return false;
  }
  return true;
}

/** The problem of one file that the other files don't have to wait for; undefined if the error isn't the file's. */
function faultOf(err: unknown, name: string, o: Pick<IntakeOptions, 'log'>): Problem | undefined {
  if (!isOfTheFile(err)) return undefined;
  if (err instanceof Problem) return err;
  o.log(`reader-error-${String((err as { name?: unknown })?.name ?? 'Error').replace(/[^A-Za-z]/g, '').slice(0, 40)}`);
  return new Problem('format', `"${short(name)}" can't be read: the reader stumbled over something in it.`);
}

/**
 * All files that came in together, as items. `result` is filled while it runs. A file that can't be read ends the step
 * with a Problem after the good files are through; the damaged one is kept as it is. So one file never holds up the
 * files behind it.
 */
export async function* readFiles(files: readonly InFile[], o: IntakeOptions, result: Filling): AsyncGenerator<Captured> {
  const readers = o.readers?.length ? o.allReaders.filter((r) => o.readers!.includes(r.id)) : o.allReaders;
  const problems: FileProblem[] = [];
  const held = new Held(o.mostHeld ?? MOST_HELD);
  /** Why a file is kept as it is though it should have become messages. */
  const reasons = new Map<InFile, string>();
  const groups = new Map<Reader, InFile[]>();
  /** Which file, as it came in, a file inside belongs to. */
  const outer = new Map<InFile, InFile>();
  const keepWhole = new Set<InFile>();
  /** Files that no reader knows by themselves. */
  const nobodys: InFile[] = [];
  /** Files that stay where they are until the person has entered the right key or chosen the columns. */
  const stays = new Set<InFile>();
  /** What was said of a file already. Many files in one package may have the same trouble. */
  const said = new Map<InFile, Set<string>>();
  let troubles = 0;
  const blame = (from: InFile, fault: Problem, o2: { readonly waits?: boolean; readonly sure?: boolean; readonly more?: number } = {}): void => {
    troubles += 1;
    const told = said.get(from) ?? new Set();
    said.set(from, told);
    if (!told.has(fault.message)) problems.push({ file: o2.more ? `${short(from.name)} and ${o2.more} more` : from.name, kind: fault.kind === 'key' ? 'key' : 'format', message: fault.message, ...(o2.waits ? { waits: true } : {}), ...(o2.sure ? { sure: true } : {}), ...(fault.more.code === NOTE ? { read: true } : {}) });
    told.add(fault.message);
    if (o2.waits) return void stays.add(from);
    keepWhole.add(from);
    if (!reasons.has(from) && fault.more.code !== NOTE) reasons.set(from, fault.message);
  };
  /** Tables whose columns nobody knows yet. */
  const unclear: InFile[] = [];
  const waitsForColumns = (from: InFile, fault: Problem, sure: boolean): boolean => fault.more.code === COLUMNS && o.waitForColumns?.(from, sure) === true;

  type Seen = { readonly g: InFile; readonly reader?: Reader; readonly fault?: Problem; readonly stored?: boolean };
  /** Which reader takes a file. A table that isn't known by its headings is read if the columns were chosen for such a one. */
  const lookAt = async (g: InFile): Promise<Seen> => {
    const best = await bestReader(g, readers);
    if (!best || best.sure >= 50) return { g, reader: best?.reader };
    const { reader } = best;
    if (!reader.columns || best.sure < 10 || !(isChosen(o.mapping) || (o.readers?.length && o.waitForColumns))) return { g };
    const needed = (reader.targets ?? []).filter((t) => t.needed);
    if (!isChosen(o.mapping)) return { g, fault: unclearColumns(g.name, needed.map((t) => t.label)) };
    const named = o.readers !== undefined && o.readers.length > 0;
    let columns: readonly string[];
    try {
      ({ columns } = await reader.columns(g));
    } catch (err) {
      // In a folder for files of any kind it is a file like any other, unless a reader knows it.
      if (named || !isOfTheFile(err)) throw err;
      return { g };
    }
    const chosen = Object.entries(o.mapping.columns).filter(([, c]) => c);
    const there = chosen.filter(([, c]) => columns.includes(c)).map(([t]) => t);
    // The first line of a table names all of its columns; a record may leave out what is empty.
    const all = !named && !RECORDS.test(g.name);
    if (needed.every((t) => there.includes(t.id)) && (all ? there.length === chosen.length : there.length * 2 > chosen.length)) return { g, reader };
    // A folder for files of any kind may hold tables that aren't messages at all. They are kept as they are.
    return named ? { g, fault: otherColumns(g.name) } : { g };
  };
  /** The same for a file in a package, where a damaged one says nothing about the others. */
  const lookInside = async (g: InFile): Promise<Seen> => {
    try {
      return await lookAt(g);
    } catch (err) {
      const fault = faultOf(err, g.name, o);
      if (!fault) throw err;
      return { g, fault };
    }
  };
  /** What is known of a file that came in. It holds only as long as the file is read in the same way, by the same program. */
  const packageOf = (f: InFile, count: number): Package | undefined => o.looks?.package(sha256(stableJson([VERSION, f.name, f.size, f.modified ?? '', readers.map((r) => r.id), o.mapping ?? {}, o.account, o.own, o.timeZone])).slice(0, 24), count);
  /** Where it is noted how far a file is read. */
  const marks = new Map<InFile, { readonly of: Package; readonly at: number }>();
  const inTime = (): void => {
    if (o.timeShort?.()) throw timeUp();
  };
  const count = (items: number): void => void (result.items = (result.items ?? 0) + items);
  /** The files in a package. What an earlier run found out isn't looked at again. */
  const lookInto = async (f: InFile, list: readonly InFile[]): Promise<Seen[]> => {
    const known = packageOf(f, list.length);
    const signs = known?.signs;
    if (o.noteStored) count(known?.items ?? 0);
    const out: Seen[] = [];
    for (let i = 0; i < list.length; i += AT_ONCE) {
      let looked = false;
      out.push(
        ...(await Promise.all(
          list.slice(i, i + AT_ONCE).map(async (g, n): Promise<Seen> => {
            const sign = signs?.[i + n] ?? OPEN;
            if (known && o.noteStored) marks.set(g, { of: known, at: i + n });
            if (sign === STORED) return { g, stored: true };
            if (sign === NOBODY) return { g };
            if (readers[readerOf(sign)]) return { g, reader: readers[readerOf(sign)] };
            looked = true;
            const seen = await lookInside(g);
            // Trouble with a file isn't noted: it is told in each run.
            if (signs && !seen.fault) signs[i + n] = seen.reader ? signOf(readers.indexOf(seen.reader)) : NOBODY;
            return seen;
          }),
        )),
      );
      if (looked && i + AT_ONCE < list.length) inTime();
    }
    return out;
  };
  const open = async (f: InFile): Promise<{ readonly f: InFile; readonly inside?: readonly Seen[]; readonly notes: readonly Problem[]; readonly fault?: Problem }> => {
    const notes: Problem[] = [];
    if (o.givenUp?.(f)) return { f, notes, fault: tooSlow(f.name) };
    try {
      if (!PACKED.test(f.name)) return { f, inside: [await lookAt(f)], notes };
      const most = o.mostUnpacked ?? MOST_UNPACKED;
      const list = await unpack(f, { o, readers, held, room: { left: most, most, files: MOST_INSIDE_ONE, packed: MOST_PACKED, zips: most * TIMES_FOR_ZIPS, name: f.name }, atOnce: AT_ONCE, note: (p) => void notes.push(p) });
      return { f, inside: list.length === 1 && list[0] === f ? [await lookAt(f)] : await lookInto(f, list), notes };
    } catch (err) {
      const fault = faultOf(err, f.name, o);
      if (!fault) throw err;
      return { f, notes, fault };
    }
  };

  for (let i = 0; i < files.length; ) {
    // Packages one after the other, for they take memory; plain files a few at a time, for there may be thousands.
    let to = i + 1;
    if (!PACKED.test(files[i].name)) while (to < files.length && to - i < 16 && !PACKED.test(files[to].name)) to += 1;
    await o.begins?.(largest(files.slice(i, to)));
    const some = await Promise.all(files.slice(i, to).map(open));
    i = to;
    for (const { f, inside, notes, fault } of some) {
      for (const p of fault ? [...notes, fault] : notes) blame(f, p, { waits: p.kind === 'key' && o.waitForKey?.(f) === true });
      if (fault) continue;
      if (inside!.length !== 1 || inside![0].g !== f) {
        keepWhole.add(f);
        result.sounds?.set(f.name, inside!.filter((s) => BY_NAME.test(s.g.name)).length);
      }
      for (const s of inside!) {
        outer.set(s.g, f);
        if (s.stored) continue;
        if (s.reader) {
          const group = groups.get(s.reader);
          if (group) group.push(s.g);
          else groups.set(s.reader, [s.g]);
        } else if (s.fault) {
          const waits = waitsForColumns(f, s.fault, false);
          if (waits) unclear.push(s.g);
          blame(f, s.fault, { waits });
        } else {
          nobodys.push(s.g);
        }
      }
    }
  }
  const nobodyReads = (g: InFile): void => {
    if (outer.get(g) === g) keepWhole.add(g);
    result.unread.push(g.name);
  };
  // A picture says nothing by itself, but a list that came with it may name it.
  for (const g of nobodys) {
    const reader = [...groups.keys()].find((r) => r.together && r.beside?.(g));
    if (reader) groups.get(reader)!.push(g);
    else nobodyReads(g);
  }

  const waitingFiles = new Set<InFile>();
  for (const [reader, group] of groups) {
    for (const g of group) {
      const whole = typeof reader.whole === 'function' ? reader.whole(g) : reader.whole === true;
      if (!whole) keepWhole.add(outer.get(g)!);
    }
    /** What this reader gave already, for its question whether something is stored. It may still be on its way. */
    const given = new Set<string>();
    type Numbered = Pick<Captured, 'account' | 'sourceId'>;
    const wasGiven = (x: Numbered, version?: string): boolean => given.has([x.account, x.sourceId, ...(version === undefined ? [] : [version])].join('\u0000'));
    const isStored = async (x: Numbered, version?: string): Promise<boolean> => {
      if (version !== undefined && o.known) return o.known({ account: x.account, sourceId: x.sourceId, version, kind: 'message', original: { name: '', type: '', data: '' } });
      return (await o.has?.(x, version)) === true;
    };
    const ctx: ReadCtx = {
      account: o.account,
      own: o.own,
      mapping: o.mapping,
      timeZone: o.timeZone,
      final: o.final,
      openReports: o.openReports,
      openUnproven: o.openUnproven,
      googleCopies: o.googleCopies,
      now: o.now,
      wait: (f, reason, beside = []) => {
        const from = outer.get(f) ?? f;
        waitingFiles.add(from);
        // It is read again from its start, or what waits in it would be counted as stored.
        const mark = marks.get(f);
        mark?.of.anew(mark.at);
        result.waiting.set(from.name, reason);
        if (beside.length) result.together?.push([...new Set([f, ...beside].map((x) => (outer.get(x) ?? x).name))]);
      },
      fault: (file, err) => {
        const fault = faultOf(err, file.name, o);
        if (!fault) throw err;
        const from = outer.get(file) ?? file;
        blame(from, fault, { waits: waitsForColumns(from, fault, true), sure: true });
      },
      unused: (f) => {
        if (outer.has(f)) nobodyReads(f);
      },
      has: async (x, version) => wasGiven(x, version) || (await isStored(x, version)),
      unclear,
      log: o.log,
    };
    // A damaged file must not hold up the others, so files that don't need each other are read one by one.
    const lots = reader.together ? [group] : group.map((g) => [g]);
    for (const lot of lots) {
      const before = troubles;
      const from = outer.get(lot[0])!;
      const inside = lot.length === 1 && from !== lot[0];
      await o.begins?.(lot.length === 1 ? from : largest(lot.map((g) => outer.get(g)!)));
      // Files that are read by themselves give their items in the same order each time, so counting is enough.
      if (o.noteStored && !reader.together && from === lot[0] && o.looks) marks.set(from, { of: packageOf(from, 1)!, at: 0 });
      const mark = reader.together ? undefined : marks.get(lot[0]);
      // A package is always kept as it came, so an item from it can do without a file that is damaged there.
      const packed = lot.some((g) => outer.get(g) !== g || PACKED.test(g.name));
      const guard = packed ? new Guard((fault, g) => blame((g && outer.get(g)) ?? from, fault)) : undefined;
      const items = reader.read(ctx, lot)[Symbol.asyncIterator]();
      const end: { over: boolean; broken?: { readonly err: unknown } } = { over: false };
      const next = async (): Promise<ReadItem | undefined> => {
        try {
          const r = await items.next();
          if (!r.done) return r.value;
        } catch (err) {
          end.broken = { err };
        }
        end.over = true;
        return undefined;
      };
      let n = 0;
      try {
        const stored = mark?.of.stored(mark.at) ?? 0;
        count(stored);
        while (n < stored && !end.over) {
          if (await next()) n += 1;
          if (n % AT_ONCE === 0 && n < stored) inTime();
        }
        while (!end.over) {
          const some: Captured[] = [];
          /** Those of them that are there in another version already, which stays as it is, and those the table is asked about. */
          const there = new Set<Captured>();
          const asked: Array<[Captured, string | undefined]> = [];
          for (let bytes = 0; some.length < (o.known ? AT_ONCE : 1) && bytes < LOOKED_UP; ) {
            const got = await next();
            if (!got) break;
            const { unlessStored, ...c } = got;
            if (unlessStored !== undefined) {
              const version = unlessStored === true ? undefined : unlessStored;
              if (wasGiven(c, version)) there.add(c);
              else asked.push([c, version]);
            }
            some.push(c);
            bytes += heldBy(c);
            if (reader.together) given.add(`${c.account}\u0000${c.sourceId}`).add(`${c.account}\u0000${c.sourceId}\u0000${c.version ?? ''}`);
          }
          await Promise.all(asked.map(async ([c, version]) => { if (await isStored(c, version)) there.add(c); }));
          const known = o.known ? await Promise.all(some.map((c) => there.has(c) || o.known!(c))) : [];
          for (const [i, c] of some.entries()) {
            n += 1;
            count(1);
            if (!waitingFiles.has(from)) mark?.of.goOn(mark.at, n);
            if (known[i] || there.has(c)) continue;
            const out = inside ? { ...c, extra: { ...c.extra, fromFile: from.name.slice(0, 300) } } : c;
            yield guard ? guard.item(out) : out;
          }
          // Whoever stores new items looks at the time. Here nobody does.
          if (!end.over && known.length && known.every(Boolean)) inTime();
        }
        await guard?.end();
        if (mark && waitingFiles.has(from)) mark.of.anew(mark.at);
        // Whoever goes on asks for the next item only when this file is through. What had trouble is read again, so that it is told again.
        if (mark && inside && !waitingFiles.has(from) && !end.broken && troubles === before) mark.of.through(mark.at, n);
      } finally {
        if (!end.over) await items.return?.();
      }
      if (end.broken) {
        const { err } = end.broken;
        const fault = faultOf(err, lot[0].name, o);
        if (!fault) throw err;
        // The reader gave up on all of them, so all of them are kept as they are.
        const all = [...new Set(lot.map((g) => outer.get(g)!))];
        if (waitsForColumns(from, fault, true)) {
          for (const g of all) blame(g, fault, { waits: true, sure: true });
          continue;
        }
        blame(from, fault, { more: all.length - 1 });
        for (const g of all) {
          keepWhole.add(g);
          if (!reasons.has(g) && fault.more.code !== NOTE) reasons.set(g, fault.message);
        }
      }
    }
  }

  if (o.keepFiles !== false) {
    for (const f of keepWhole) {
      if (waitingFiles.has(f) || stays.has(f)) continue;
      await o.begins?.(f);
      yield await wholeFile(f, o, reasons.get(f));
    }
  }
  if (problems.length) throw new FilesProblem(problems.map((p) => p.message), problems.some((p) => p.kind === 'key') ? 'key' : 'format', problems);
}

/** Of files that are read together it is mostly the largest that takes the time. Sound isn't read before it is stored. */
const largest = (files: readonly InFile[]): InFile => files.reduce((a, b) => (Number(BY_NAME.test(a.name)) - Number(BY_NAME.test(b.name)) || b.size - a.size) > 0 ? b : a);

/** So many bytes of an item are in memory already. */
const heldBy = (c: Captured): number => [c.original.data, ...(c.attachments ?? []).map((a) => a.data)].reduce((n, d) => n + (typeof d === 'function' ? 0 : d.length), 0);

/** One file that couldn't be read into single messages. */
export interface FileProblem {
  /** Its name as it came in. */
  readonly file: string;
  readonly kind: 'format' | 'key';
  readonly message: string;
  /** True: it was left where it is and is read when the right key is entered or the columns are chosen. Else it is kept as it is. */
  readonly waits?: boolean;
  /** True: a reader knows it as a table of its kind. Else it may be a list of something else altogether. */
  readonly sure?: boolean;
  /** True: it was read all the same, and this only tells something about it. */
  readonly read?: boolean;
}

/** Some files couldn't be read into single messages. They are kept as they are. "key": one of them was made for another key. */
export class FilesProblem extends Problem {
  constructor(
    readonly each: readonly string[],
    kind: 'format' | 'key' = 'format',
    /** The same, file by file. */
    readonly files: readonly FileProblem[] = [],
  ) {
    super(kind, `${each.slice(0, 3).join(' ')}${each.length > 3 ? ` And ${each.length - 3} more.` : ''} ${files.length && files.every((f) => f.waits) ? `The file waits and is read when ${files.every((f) => f.kind === 'key') ? 'the right key is entered' : 'that is done'}.` : 'The file is kept as it is.'}`);
  }
}

