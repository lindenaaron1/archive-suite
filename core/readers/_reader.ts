/**
 * A reader takes a file or a set of files, as a service sends or exports them, apart into single items. It never asks
 * where they come from: journal mail, the S3 folder, SFTP, a webhook and Upload all end here.
 *
 * One file each: core/readers/<id>.ts, or connectors/<id>/reader.ts next to a connector. `export default` a Reader;
 * scripts/generate.mjs finds it. Test it with `describeReader` of core/testkit.ts.
 */
import type { Captured } from '../contract.js';
import type { RandomAccess } from '../zip.js';

/** A file that came in. Large files are read piece by piece. */
export interface InFile {
  /** With folders, as it lay in a ZIP or on the server: "2026/12/call-1.wav". */
  readonly name: string;
  readonly size: number;
  readonly type?: string;
  /** When it was changed last, ISO 8601, if known. */
  readonly modified?: string;
  /** All of it. Refuses more than `max` bytes, 200 MB if nothing is said. */
  bytes(max?: number): Promise<Uint8Array>;
  stream(): Promise<AsyncIterable<Uint8Array>>;
  /** For formats that are read from any place, such as ZIP (`openZip`). */
  readonly random: RandomAccess;
}

export interface ReadCtx {
  /** Whose messages these are, when a file doesn't say: what the person entered for it, or else the connection's own id. Never a name that can change. */
  readonly account: string;
  /** The person's own addresses, numbers and names, to tell sent from received. May be empty. */
  readonly own: readonly string[];
  /** Which column is which, for readers with `mapping`. */
  readonly mapping?: Mapping;
  /** Time zone for files that don't name one: "America/New_York". */
  readonly timeZone: string;
  /** True: no more files will come (an upload, or files that waited for a day). Use what is there. */
  readonly final: boolean;
  now(): Date;
  /**
   * Files this reader couldn't use yet, because a part is missing (audio without its call details). They are offered
   * again, together with `beside`: files that were used but belong to the ones that wait. What belongs together stays
   * together until it is complete or has waited for a day.
   */
  wait(file: InFile, reason: string, beside?: readonly InFile[]): void;
  /**
   * Is anything stored under this number already? Without `version` in whatever version, with it exactly this one. Asked
   * before a call is given out without its recording: one that is stored with it must not get a later version that says
   * it is missing.
   */
  has?(item: { readonly account: string; readonly sourceId: string }, version?: string): Promise<boolean>;
  /**
   * A file that was handed in through `beside` or that `whole` is true for, and that no item uses. It is kept as it is,
   * like any file that nobody reads.
   */
  unused?(file: InFile): void;
  /**
   * For e-mail. The address the mail is proven to come from, or only the domain that signed it, when the person has
   * confirmed it as that of their own mail service: a journal report is opened then, and the mail in it counts as the
   * real one. Not given: such a report is kept as the mail it is, for anybody can write one.
   */
  readonly openReports?: string;
  /**
   * For e-mail. True: the person chose to open reports that nothing proves, and this one came from a mail server that may
   * send for their mail service. The mail in it is an item with a number of its own, and says that nothing proves it.
   */
  readonly openUnproven?: boolean;
  /**
   * For e-mail. True: these are the copies of Google Workspace. False: they come from another service, so the line in
   * which Google names a hidden recipient isn't read. Not given: nobody knows.
   */
  readonly googleCopies?: boolean;
  /** Tables that wait until the person says which column is what. What may belong to them has to wait too. */
  readonly unclear?: readonly InFile[];
  /** One of several files can't be read. Call it through `fileFault`. */
  fault?(file: InFile, err: unknown): void;
  log(event: string, numbers?: Readonly<Record<string, number>>): void;
}

/** An item as a reader gives it out. */
export interface ReadItem extends Captured {
  /**
   * For a message whose pictures aren't in this export: the version it would have with all of them. If that one is stored,
   * this poorer one is left out. If its words have changed since, that version is another one, and it is stored.
   * True: it is stored only where nothing stands under its number yet, for a call whose recording never came: the one
   * that is stored may have it.
   * No reader leaves such an item out by itself, because the page says how many came out of the file, and a run that goes
   * on counts the items to find its place.
   */
  readonly unlessStored?: string | true;
}

/** What a file seems to hold, for the question "Read it into single messages?" */
export interface Look {
  /** 0 to 100: how sure the reader is that the file is for it. 0 = not at all. */
  readonly sure: number;
  /** "A WhatsApp chat", for the page. */
  readonly what?: string;
}

/** Column or path for each target, and fixed choices. Kept with the connection. */
export interface Mapping {
  readonly columns: Readonly<Record<string, string>>;
  readonly timeZone?: string;
  /** For recordings: how the audio file is found: by the name in a column, or by the same name as the details file. */
  readonly options?: Readonly<Record<string, string>>;
}

export interface Reader {
  /** The file name of the reader. */
  readonly id: string;
  /** "Text files (.eml, .mbox)" */
  readonly name: string;
  /** Endings for the file chooser: [".eml", ".mbox"]. */
  readonly endings: readonly string[];
  /** Looks at name, size and the first bytes only. */
  look(file: InFile, start: Uint8Array): Look | Promise<Look>;
  /**
   * Takes all files that came in together. Yields each item as soon as it is read. Throws a Problem of the kind "format"
   * for a file it can't read; items yielded before stay. `sourceId` must come out the same when the file is read again.
   */
  read(ctx: ReadCtx, files: readonly InFile[]): AsyncIterable<ReadItem>;
  /**
   * True: the original of an item is the whole file (one .eml = one mail). Else the file itself is kept as an item of its
   * own as well.
   */
  readonly whole?: boolean | ((file: InFile) => boolean);
  /** True: files that came in together belong together and are read in one go. Else each file is read by itself. */
  readonly together?: boolean;
  /** For `together`: True where one export comes in several ZIP files, so that ZIP files belong together too. */
  readonly parts?: boolean;
  /**
   * For `together`: may this file, which no reader knows by itself, be one that a list of this reader names? By its
   * name alone. It is handed in only when a list has come too, and `read` calls `unused` for those it has no use for.
   */
  beside?(file: InFile): boolean;
  /**
   * True: it takes files that many services write alike (any sound file), so in a feed it reads only where the row of the
   * service names it.
   */
  readonly onlyWhenNamed?: boolean;
  /** Asks the person which column is which. Gives the names in the file, a first guess, and a few lines to look at. */
  columns?(file: InFile): Promise<{ readonly columns: readonly string[]; readonly guess: Mapping; readonly sample: ReadonlyArray<readonly string[]> }>;
  /**
   * An example of a date, such as "3/4/26", if the file doesn't show whether the day or the month stands first. Then the
   * person is asked, and the answer comes as `mapping.options.dateOrder`: "dmy" or "mdy".
   */
  unclearDate?(file: InFile): Promise<string | undefined>;
  /** What a mapping can fill. */
  readonly targets?: ReadonlyArray<{ readonly id: string; readonly label: string; readonly needed?: boolean }>;
}

/**
 * For a reader that takes many files together: one of them can't be read. Hand in what was caught and go on with the
 * next file. If the fault is the file's own, that file is kept as it is and the person is told; if it is not (the store
 * didn't answer), the error is thrown again and everything is tried again later.
 */
export function fileFault(ctx: ReadCtx, file: InFile, err: unknown): void {
  if (!ctx.fault) throw err;
  ctx.fault(file, err);
}

/** How many of these calls, whose recordings aren't here, are new. Long lists name calls of many days, so the table is asked for 25 at a time. */
export async function notStored(ctx: ReadCtx, calls: ReadonlyArray<{ readonly account: string; readonly sourceId: string }>): Promise<number> {
  let n = 0;
  for (let i = 0; i < calls.length; i += 25) n += (await Promise.all(calls.slice(i, i + 25).map((c) => ctx.has?.(c) ?? false))).filter((there) => !there).length;
  return n;
}

/**
 * The code of a problem of the kind "format" that only tells something: the file was read all the same. It is kept as it
 * came, but isn't marked as one that couldn't be read.
 */
export const NOTE = 'note';

export const defineReader = (r: Reader): Reader => r;
