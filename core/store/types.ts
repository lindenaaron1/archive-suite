/**
 * What the program keeps things in, as small interfaces. In AWS: S3, DynamoDB, Secrets Manager, SNS and Lambda
 * (core/store/aws.ts). In the local mode: a folder (core/store/local.ts). In tests: memory (core/store/memory.ts).
 */
import type { Bytes, Json } from '../contract.js';

export type { Bytes };

export interface FileInfo {
  readonly key: string;
  readonly size: number;
  readonly type?: string;
  /** Known when the program itself wrote the file in one piece. */
  readonly sha256?: string;
  readonly etag?: string;
  readonly modified?: string;
}

export interface Put {
  /** False: a file with this name was there already and stays as it is. */
  readonly written: boolean;
  readonly sha256: string;
  readonly size: number;
}

/** Thrown when a file was to be read as it was, and there is another one under its name by now, or none. */
export class FileChanged extends Error {
  override readonly name = 'FileChanged';
  constructor() {
    super('The file was replaced or taken away in the meantime.');
  }
}

/** A place for files: the archive bucket, the intake bucket or the index bucket. */
export interface Files {
  /** `onlyNew`: never replaces a file. The numbers in the answer are always those of the file that is stored. */
  put(key: string, data: Bytes, options: { readonly type: string; readonly onlyNew?: boolean }): Promise<Put>;
  head(key: string): Promise<FileInfo | undefined>;
  /** The whole file. Undefined if there is none. */
  read(key: string): Promise<Uint8Array | undefined>;
  /** From `from` up to, not including, `to`. Throws if there is no such file. With `etag`: only that very file, else `FileChanged`. */
  stream(key: string, range?: { readonly from: number; readonly to: number }, only?: { readonly etag?: string }): Promise<AsyncIterable<Uint8Array>>;
  list(prefix: string, options?: { readonly after?: string; readonly limit?: number }): Promise<{ readonly files: readonly FileInfo[]; readonly next?: string }>;
  /** With `etag`: only that very file. False if there is another one under its name by now; that one stays. */
  remove(key: string, only?: { readonly etag?: string }): Promise<boolean>;
  /** An address that opens this one file for a short time without a sign-in. */
  link(key: string, options: { readonly seconds: number; readonly fileName?: string; readonly type?: string; readonly download?: boolean }): Promise<string>;
  /** An address that takes one file by PUT. */
  uploadLink(key: string, options: { readonly seconds: number; readonly type: string; readonly size: number }): Promise<{ readonly url: string; readonly headers: Readonly<Record<string, string>> }>;
  /** Large files in parts. Every part but the last has the same size, 5 MB or more. */
  startParts(key: string, type: string): Promise<string>;
  partLink(key: string, upload: string, part: number, seconds: number): Promise<string>;
  finishParts(key: string, upload: string, parts: ReadonlyArray<{ readonly part: number; readonly etag: string }>): Promise<void>;
  dropParts(key: string, upload: string): Promise<void>;
}

export type Row = { readonly pk: string; readonly sk: string } & { readonly [name: string]: unknown };

export interface Change {
  readonly set?: Readonly<Record<string, unknown>>;
  readonly add?: Readonly<Record<string, number>>;
  readonly remove?: readonly string[];
  /** Only if the field has this value now; undefined: only if it isn't there. */
  readonly when?: Readonly<Record<string, string | number | boolean | undefined>>;
  /** Only if there is such a row. */
  readonly mustExist?: boolean;
}

export interface NewRow {
  readonly row: Row;
  readonly onlyNew?: boolean;
  /** Only if the row that is there now has these values; undefined: only if the field, or the whole row, isn't there. */
  readonly when?: Change['when'];
}

/** The catalogue: rows with a two-part name. */
export interface Table {
  get<T = Row>(pk: string, sk: string): Promise<T | undefined>;
  put(row: Row): Promise<void>;
  /** All rows or none. False if one marked `onlyNew` is there already, or if one with `when` isn't as it says. At most 25 rows. */
  putAll(rows: readonly NewRow[]): Promise<boolean>;
  /** False if a condition wasn't met. Makes the row if there is none. */
  change(pk: string, sk: string, change: Change): Promise<boolean>;
  remove(pk: string, sk: string): Promise<void>;
  /** The rows of one pk in the order of sk. */
  query<T = Row>(pk: string, options?: { readonly begins?: string; readonly after?: string; readonly limit?: number; readonly newestFirst?: boolean }): Promise<{ readonly rows: readonly T[]; readonly next?: string }>;
}

/** Keys and sign-ins. One entry for each connection or device. */
export interface Secrets {
  get(name: string): Promise<Readonly<Record<string, string>> | undefined>;
  /** `mustExist`: only in the place of an entry that is there. False if there is none; nothing is written then. */
  set(name: string, values: Readonly<Record<string, string>>, only?: { readonly mustExist?: boolean }): Promise<boolean>;
  remove(name: string): Promise<void>;
}

/** Work that is started and goes on by itself. */
export type Work =
  /** `hooksOnly`: started for webhooks that wait. The service itself is asked only if it is due anyway. */
  | { readonly do: 'capture'; readonly connection: string; readonly hooksOnly?: boolean }
  | { readonly do: 'index' }
  | { readonly do: 'read-text' }
  | { readonly do: 'intake'; readonly connection?: string }
  | { readonly do: 'job'; readonly job: string }
  /** Items of a phone or computer whose files are too large for the door. */
  | { readonly do: 'device'; readonly device: string };

export interface Starter {
  start(work: Work, options?: { readonly browser?: boolean }): Promise<void>;
}

/** Of an address for notices. waits: AWS asked, and nobody has confirmed yet. off: ended, or never asked. */
export type NoticeState = 'on' | 'waits' | 'off';

/** Messages to the owner. */
export interface Notifier {
  tell(message: { readonly subject: string; readonly text: string }): Promise<void>;
  /** Whether the notices reach this address. Not there where nobody has to confirm anything. */
  state?(email: string): Promise<NoticeState>;
}

export type Log = (line: Readonly<Record<string, string | number | boolean | undefined>>) => void;

/** Everything a part of the program needs, handed in from outside. */
export interface Deps {
  readonly archive: Files;
  readonly intake: Files;
  readonly index: Files;
  readonly table: Table;
  readonly secrets: Secrets;
  readonly starter: Starter;
  readonly notifier: Notifier;
  readonly now: () => Date;
  readonly log: Log;
  /** The address of the web page, "https://....cloudfront.net", without a slash at the end. */
  readonly address: () => Promise<string>;
  /** Domain for journal e-mail, if the owner set one up. */
  readonly mailDomain?: string;
  readonly mode: 'aws' | 'local';
  /** Name of the intake bucket, or the folder in the local mode. */
  readonly intakePlace: string;
  /** Bytes that the address of the page sent out in the last 24 hours. Undefined: there is no such address yet. */
  readonly pageTraffic?: () => Promise<number | undefined>;
  /** Local mode and tests: the made-up service of the example may answer on this computer. No other connection may ask there. */
  readonly allowLocal?: boolean;
  /** Tests: stands in for the internet. */
  readonly fetch?: import('../http.js').Fetch;
  readonly wait?: (ms: number) => Promise<void>;
  readonly browser?: import('../browser-page.js').BrowserPages;
}

export type { Json };
