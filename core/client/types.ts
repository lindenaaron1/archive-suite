/** What the server answers and takes, for the web page and for the server. Only types and a few constants: safe in a browser. */
import type { About, Field, Group, Kind, Mark, Step, TestResult } from '../contract.js';
import type { Item } from '../item.js';
import type { Mapping } from '../readers/_reader.js';
import type { Counts, Order, SearchAnswer } from '../search/search.js';
import type { Hit } from '../search/segment.js';

export type { About, Counts, Field, Group, Hit, Item, Kind, Mapping, Mark, Order, SearchAnswer, Step, TestResult };

/** config.json beside the page. */
export type PageConfig = { readonly mode: 'local'; readonly version: string } | { readonly mode: 'aws'; readonly version: string; readonly region: string; readonly userPoolId: string; readonly clientId: string };

/** Every answer that isn't 2xx. `error` is a sentence for the person. */
export interface ApiError {
  readonly error: string;
  /** Wrong fields of a form: id of the field and a sentence. */
  readonly fields?: Readonly<Record<string, string>>;
  /**
   * With 409, when a connection is to be removed that something still waits for: how many messages its service sent by
   * itself, and how many files lie in its folder, that aren't in the archive yet (1000: that many or more). The same
   * request with "?lose=waiting" removes it all the same.
   */
  readonly waiting?: { readonly messages: number; readonly files: number };
}

/** How a service can be added. */
export type Add =
  /** Fields, then Test. */
  | 'connection'
  /** A phone, a computer or a browser is added under Devices. */
  | 'device'
  /** A person exports a file and uploads it. */
  | 'upload'
  | 'not-possible';

export interface ServiceCard extends About {
  readonly add: Add;
  /** The type of device to add. */
  readonly device?: DeviceType;
  /** There is a sign-in page at the service. */
  readonly signIn: boolean;
  /** What stands behind "Sign in with". */
  readonly signInName?: string;
}
export interface ServiceDetail extends ServiceCard {
  readonly fields: ReadonlyArray<Omit<Field, 'check'>>;
  readonly setup: readonly Step[];
  /** The address some services want before a connection exists. */
  readonly returnAddress: string;
}
export interface ServiceList {
  readonly groups: Readonly<Record<Group, string>>;
  readonly marks: Readonly<Record<Mark, string>>;
  /** Sorted by name, then by `order`: the most automatic way of a service comes first. */
  readonly services: readonly ServiceCard[];
}

/** part: everything is copied except one part (one mailbox, one file), which has a problem. */
export type ConnectionStatus = 'works' | 'copying' | 'new' | 'waiting' | 'failing' | 'part' | 'quiet' | 'sign-in' | 'paused';

export interface ConnectionView {
  readonly id: string;
  readonly service: string;
  readonly serviceName: string;
  readonly way: string;
  readonly group: Group;
  readonly mark: Mark;
  readonly name: string;
  readonly status: ConnectionStatus;
  /** The status as a sentence. */
  readonly statusText: string;
  readonly values: Readonly<Record<string, string>>;
  /** Secret fields that are filled in. Their values are never sent. */
  readonly filled: readonly string[];
  readonly since?: string;
  readonly everyMinutes: number;
  readonly quietDays: number;
  readonly createdAt: string;
  readonly firstCopyAt?: string;
  readonly lastCopyAt?: string;
  readonly lastRunAt?: string;
  readonly lastGoodAt?: string;
  readonly nextRunAt?: string;
  readonly running: boolean;
  readonly count: number;
  /** All older items are copied too. */
  readonly complete: boolean;
  readonly failures: number;
  /** The settings were changed outside the page. The person checks them and saves them all again, changed or not. */
  readonly changedOutside?: true;
  /** Journal reports came that weren't opened, and `partError` asks whose they are. Sent back with `fields`, this number is the answer. */
  readonly reportsTurn?: number;
  /** Senders of journal reports that the person didn't confirm, and how to take that back, in a sentence. */
  readonly reportsRefused?: string;
  readonly lastError?: { readonly at: string; readonly kind: string; readonly message: string };
  /** With the status "part": what is wrong with which part. The rest of the connection works. */
  readonly partError?: { readonly at: string; readonly kind: string; readonly message: string; readonly part: string };
  readonly mapping?: Mapping;
  /** For the steps with a Copy button. */
  readonly addresses: { readonly webhook?: string; readonly mail?: string; readonly folder?: string; readonly signInReturn?: string };
  readonly hasSignIn: boolean;
  readonly signedIn: boolean;
  /** What stands behind "Sign in with". */
  readonly signInName?: string;
  /** The archive looks for new messages itself, every so often. False: they come by themselves. */
  readonly pulls: boolean;
  /** The phone, computer or browser behind it. */
  readonly device?: string;
}
export interface ConnectionDetail extends ConnectionView {
  readonly fields: ReadonlyArray<Omit<Field, 'check'>>;
  readonly setup: readonly Step[];
  readonly about: About;
}
export interface ConnectionList {
  readonly connections: readonly ConnectionView[];
  readonly counts: { readonly all: number; readonly automatic: number; readonly oneClick: number; readonly byHand: number; readonly failing: number; readonly paused: number };
  /** "7 of 8 connections are automatic." */
  readonly sentence: string;
}
export interface NewConnection {
  readonly service: string;
  readonly name?: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly since?: string | null;
  readonly everyMinutes?: number | null;
  readonly quietDays?: number | null;
  readonly mapping?: Mapping | null;
  /** The person said that the account is theirs or that they may archive it. */
  readonly allowed: true;
}

export interface ItemView {
  readonly item: Item;
  readonly versions: ReadonlyArray<{ readonly id: string; readonly number: number; readonly kind: Kind; readonly sentAt: string; readonly capturedAt: string; /** The same as the version before it, with a file that was missing there. */ readonly completes?: boolean }>;
  /** When it was deleted at the service. If it had come back in a newer state before: when the archive learned that it was deleted once more. The copy stays. Not given for a message that is there again. */
  readonly deletedAt?: string;
  /** It was deleted and is there again: when the archive learned of it. The deletion stays among the versions. */
  readonly backAt?: string;
  /** Words found in pictures. `note` has to stand beside them. */
  readonly pictures: { readonly note: string; readonly texts: ReadonlyArray<{ readonly path: string; readonly name: string; readonly text: string }> };
  /** Files whose words the search doesn't know, and why. Missing: the search itself can't be read at the moment. */
  readonly unread?: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
  readonly itemJsonSha256: string;
  /** Where it lies in the bucket. */
  readonly folder: string;
}

export interface CheckAnswer {
  readonly ok: boolean;
  readonly files: ReadonlyArray<{ readonly name: string; readonly path: string; readonly expected: string; readonly found: string | null; readonly ok: boolean }>;
}

/** Without a title and a service the item itself can't be read any more. */
export interface WrongItem { readonly id: string; readonly kind?: Kind; readonly title?: string; readonly service?: string; readonly sentAt?: string; readonly onDay?: string; readonly capturedAt?: string }
export type JobKind = 'zip' | 'check' | 'upload' | 'rebuild';
/** Instead of a Job: the search is being made new already, and nothing was started. Send `again: true` to begin again with the first item. */
export interface RebuildUnderWay { readonly underWay: true }
export interface Job {
  readonly id: string;
  readonly kind: JobKind;
  readonly state: 'waiting' | 'working' | 'done' | 'failed';
  readonly createdAt: string;
  readonly finishedAt?: string;
  readonly done: number;
  readonly total?: number;
  /** What it does or did, or why it failed. */
  readonly message: string;
  /** zip: the finished files. The links work for an hour; ask for the job again for new ones. */
  readonly files?: ReadonlyArray<{ readonly name: string; readonly size: number; readonly items: number; readonly url: string }>;
  /** zip, check: the search didn't hold everything when it was asked. `message` says why. */
  readonly notAll?: true;
  /** check: items that are not as they were stored. zip: items that couldn't be read whole. */
  readonly wrong?: readonly string[];
  /** What a person knows the first of them by. */
  readonly wrongItems?: readonly WrongItem[];
  /** upload: what came out of each file. */
  readonly results?: readonly UploadResult[];
}

export const UPLOAD_KINDS = ['email', 'text', 'social', 'website', 'call', 'letter', 'other'] as const;
export type UploadKind = (typeof UPLOAD_KINDS)[number];
export const UPLOAD_KIND_NAMES: Readonly<Record<UploadKind, string>> = { email: 'E-mail', text: 'Text message', social: 'Social media', website: 'Website', call: 'Call', letter: 'Letter', other: 'Other' };

/** The short form for a whole lot of files. Only `what` is needed. */
export interface UploadForm {
  readonly what: UploadKind;
  readonly who?: string;
  /** The day it happened: 2026-03-02. */
  readonly date?: string;
  readonly note?: string;
}
export interface NewUpload {
  readonly form: UploadForm;
  readonly files: ReadonlyArray<{ readonly name: string; readonly size: number; readonly type?: string; /** ISO 8601 */ readonly modified?: string }>;
}
export interface UploadPlan {
  readonly id: string;
  readonly files: ReadonlyArray<{
    readonly n: number;
    /** One PUT with these headers. */
    readonly put?: { readonly url: string; readonly headers: Readonly<Record<string, string>> };
    /** Or `count` parts of `size` bytes (the last one is shorter). Ask for the addresses with POST …/parts. */
    readonly parts?: { readonly size: number; readonly count: number };
  }>;
}
/** What a file seems to be. */
export interface UploadLook {
  readonly n: number;
  readonly name: string;
  /** A reader that knows this file: offer "Read it into single messages?" */
  readonly reader?: {
    readonly id: string;
    readonly name: string;
    readonly what: string;
    readonly needsColumns: boolean;
    /** A table with headings nobody knows. It may hold something else than messages, so the person is asked. */
    readonly unsure?: true;
    /** Sound beside a list of calls. It needs no question of its own: it is read with the list. */
    readonly beside?: true;
    /** An example out of the file, "3/4/26", if it doesn't show whether the day or the month stands first. Ask, and send `mapping: { columns: {}, options: { dateOrder: 'dmy' | 'mdy' } }`. */
    readonly unclearDate?: string;
  };
}
export interface ReadChoice {
  readonly n: number;
  readonly reader: string;
  /** Whose messages these are, if the file doesn't say. */
  readonly account?: string;
  readonly own?: readonly string[];
  readonly timeZone?: string;
  readonly mapping?: Mapping;
}
export interface UploadResult {
  readonly n: number;
  readonly name: string;
  /** The file itself as an item. */
  readonly item: string;
  /** It was in the archive already, with the same form. */
  readonly known: boolean;
  /** Single messages read out of it. */
  readonly messages?: number;
  readonly problem?: string;
}

export type DeviceType = 'android' | 'iphone' | 'browser';
export interface DeviceReport {
  readonly at: string;
  readonly version?: string;
  readonly os?: string;
  /** Items that still wait on the device. */
  readonly waiting?: number;
  readonly lastItemAt?: string;
  /** Sentences the device wants to say: "RCS chats are switched on." */
  readonly problems: readonly string[];
}
export interface LeftOut {
  readonly number: string;
  readonly name?: string;
  /** Left out since then. */
  readonly since: string;
}
export interface DeviceView {
  readonly id: string;
  readonly type: DeviceType;
  readonly name: string;
  readonly connection: string;
  readonly createdAt: string;
  /** Last time anything came from it. */
  readonly seenAt?: string;
  /** new: hasn't reported yet. on. silent: nothing for more than a day (phones and computers). */
  readonly state: 'new' | 'on' | 'silent';
  readonly report?: DeviceReport;
  readonly leftOut: readonly LeftOut[];
}
/** Shown once, right after adding a device or making a new key. */
export interface DeviceKey {
  readonly device: DeviceView;
  /** To paste: "AS1." and letters. The QR code holds the same. */
  readonly line: string;
  /** The QR code as an SVG picture. */
  readonly qr: string;
}

export interface SettingsView {
  readonly ownerEmail: string;
  readonly everyMinutes: number;
  readonly quietDays: number;
  readonly timeZone: string;
  /** False on the very first visit: then the page sets the zone of the person. */
  readonly timeZoneSet: boolean;
  readonly readPictures: boolean;
  readonly mode: 'aws' | 'local';
  readonly version: string;
  readonly address: string;
  /** Domain of the journal addresses, if one was set up. */
  readonly mailDomain?: string;
  readonly intakePlace: string;
  readonly returnAddress: string;
  /** Why no notice reaches the owner, and what to do. Only there if none does. */
  readonly noticesOff?: string;
}

export interface GuideView {
  readonly answers: Readonly<Record<string, unknown>>;
  readonly finished: boolean;
}
export interface ReaderView {
  readonly id: string;
  readonly name: string;
  readonly endings: readonly string[];
  /** Not empty: a person can say which column is which. */
  readonly targets: ReadonlyArray<{ readonly id: string; readonly label: string; readonly needed?: boolean }>;
}
export interface ColumnsAnswer {
  readonly columns: readonly string[];
  readonly guess: Mapping;
  readonly sample: ReadonlyArray<readonly string[]>;
}
