/**
 * The contract between a connector and the rest of the program. A connector only says how one service is asked for its
 * messages. Storing, waiting, going on after a failure, secrets, the search and the pages are the same for all of them.
 * connectors/README.md shows step by step how to write one.
 */
import type { Http } from './http.js';
import type { BrowserPages } from './browser-page.js';

/** Where a service stands in the list on the page. */
export type Group = 'email' | 'text' | 'social' | 'chat' | 'voice' | 'web' | 'notes';

export const GROUPS: Readonly<Record<Group, string>> = {
  email: 'E-mail',
  text: 'Text messages',
  social: 'Social media',
  chat: 'Chat and team tools',
  voice: 'Calls and recordings',
  web: 'Websites and files',
  notes: 'Notes and assistants',
};

/** What an item is. The writer turns a changed "message" or "post" into an "edit" by itself. */
export type Kind = 'message' | 'edit' | 'deletion' | 'call' | 'recording' | 'post' | 'file';

/** How much a person still has to do after the setup. */
export type Mark = 'automatic' | 'one-click' | 'by-hand';

export const MARKS: Readonly<Record<Mark, string>> = {
  automatic: 'Automatic',
  'one-click': 'One click now and then',
  'by-hand': 'By hand',
};

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json | undefined };

/** Something a person types in or chooses when a service is added. */
export interface Field {
  /** Short name in the code, letters and digits: "clientId". */
  readonly id: string;
  /** The name above the box, as the service itself calls it where possible. */
  readonly label: string;
  /**
   * text: one line. secret: one line, kept in the secret store and never shown again. secret-file: a longer secret, pasted
   * or taken from a file. long-text: several lines. list: one entry a line. choice: one of `choices`. yes-no, date, number.
   */
  readonly kind: 'text' | 'secret' | 'secret-file' | 'long-text' | 'list' | 'choice' | 'yes-no' | 'date' | 'number';
  readonly help?: string;
  /** Shown in the empty box. Always made up. */
  readonly example?: string;
  readonly optional?: boolean;
  /** The value it starts with. */
  readonly start?: string;
  readonly choices?: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  /** Shown only while another field has one of these values. */
  readonly when?: { readonly field: string; readonly is: readonly string[] };
  /** Says in plain words what is wrong with a value, or nothing. Runs on the server when a connection is saved. `all`: the values of all fields, as they are saved. */
  readonly check?: (value: string, all?: Readonly<Record<string, string>>) => string | undefined;
}

export const isSecret = (f: Pick<Field, 'kind'>): boolean => f.kind === 'secret' || f.kind === 'secret-file';

/** One plain instruction. The page numbers them. */
export interface Step {
  readonly text: string;
  readonly link?: Link;
  /** Shows a value of this connection with a Copy button: its webhook address, return address, mail address, folder or key. */
  readonly copy?: 'webhook-address' | 'webhook-key' | 'return-address' | 'mail-address' | 'folder';
}

export interface Link {
  readonly label: string;
  readonly url: string;
}

/** What Test says. `ok: false` always carries a sentence that tells the person what to do. */
export interface TestResult {
  readonly ok: boolean;
  /** Plain words: "Works. Found 12 mailboxes." or "The key was refused. Make a new one in step 2." */
  readonly message: string;
  /** What Test saw, as short lines: names of mailboxes, channels, numbers. No message text. */
  readonly found?: readonly string[];
}

/** Somebody who takes part: an address, a number or a name, as the service gives it. */
export interface Person {
  readonly name?: string;
  /** E-mail address, phone number, user name or number at the service. */
  readonly address?: string;
}

/** A picture, document or recording that belongs to an item. */
export interface Attachment {
  readonly name: string;
  /** Media type, "image/png". Guessed from the name when left out. */
  readonly type?: string;
  /**
   * The bytes, or a function that fetches them. Prefer the function: it runs only when the item is new. When it throws a
   * Problem of the kind "gone", or the file is larger than the limit of `ctx.http.bytes`, the item is kept without the
   * file and says so; any other error stops before the item.
   */
  readonly data: Uint8Array | (() => Promise<Bytes>);
}

/** Bytes at once, or piece by piece (`ctx.http.stream`) for files that may be larger than 100 MB. */
export type Bytes = Uint8Array | AsyncIterable<Uint8Array>;

/** One message, call, post or file of the service, ready to be kept. */
export interface Captured {
  /**
   * The service's own number for it, the same each time it is seen. Together with `account` it has to be the only one of
   * its kind. An edit keeps the number of the message it changes.
   */
  readonly sourceId: string;
  /**
   * Changes when the message changed at the service: an edit time, a revision, an etag. Left out: made from `original`, so
   * leave it out only if the service answers byte for byte the same each time. `versionOf()` makes one from chosen parts.
   */
  readonly version?: string;
  /**
   * When this version came to be at the service: the time of the edit, ISO 8601. Versions of one message are put in this
   * order, whichever arrives first. Give it when a webhook and `pull` can bring the versions of a message out of order.
   */
  readonly versionAt?: string;
  /**
   * True: the same version as before, fetched again because a file of it couldn't be had then. It is stored beside the
   * first copy and shown as its completion, never as an edit. Where the first copy misses nothing, it changes nothing.
   * The help for missing files sets it (core/careful/care.ts). 'before': it has a version of its own and differs from the
   * one before it only by such a file. It is shown as the completion of that one.
   */
  readonly completes?: boolean | 'before';
  readonly kind: Kind;
  /** Whose copy this is: mailbox, phone number, workspace, page. The service's own id, never a name that can change. */
  readonly account: string;
  readonly sender?: Person;
  readonly recipients?: readonly Person[];
  /** When it was sent, called, posted or saved, ISO 8601 with a time zone. Left out only if the service doesn't say. */
  readonly sentAt?: string;
  /** Only the day is known: 2026-03-02. `sentAt` is then noon of it, for the order; the pages show the day alone. */
  readonly onDay?: string;
  readonly conversation?: { readonly id: string; readonly name?: string };
  readonly direction?: 'in' | 'out' | 'internal';
  /** Subject, title or file name. */
  readonly title?: string;
  /** The words, for the search and for reading on the page. Plain text. */
  readonly text?: string;
  /**
   * Exactly what the service sent for this one item. A function runs only when the item is new, and needs `version`. When
   * it throws a Problem of the kind "gone", the item no longer exists at the service: nothing is kept, and the run goes on.
   */
  readonly original: { readonly name: string; readonly type: string; readonly data: Uint8Array | string | (() => Promise<Bytes>) };
  readonly attachments?: readonly Attachment[];
  /** More that is worth showing: length of a call, web address, status. Short values, no message text. */
  readonly extra?: Readonly<Record<string, string | number | boolean>>;
}

/**
 * A place to go on from. Yield one after every page whose items were all yielded. The program stores the items first and
 * reads `cursor` only after that, so nothing is skipped when a run breaks off, and `cursor` may be a getter that looks at
 * what storing the items brought. It is whatever the connector needs, as JSON.
 */
export interface Cursor {
  readonly cursor: Json;
  /** True when everything up to now is copied. A run that ends without it goes on at the next look. */
  readonly done?: boolean;
}

export const isCursor = (x: Captured | Cursor): x is Cursor => 'cursor' in x;

/** A request that came to the connection's own address, exactly as received. */
export interface HookRequest {
  readonly method: string;
  /** The path after the connection's address: "" or "/something". */
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  /** Names in lower case. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  /** When it arrived, ISO 8601. `receive` may run minutes or days later. */
  readonly receivedAt?: string;
}

export interface HookReply {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** What `check` found out about a request that is genuine. */
export interface Checked {
  /** The answer the service wants in the place of a plain 200, for example to prove the address. */
  readonly reply?: HookReply;
  /** True: there is nothing to copy in this request (a proof of the address, a ping). It is answered and not kept. */
  readonly skip?: boolean;
}

/** Items of a webhook. */
export interface Received {
  readonly items: readonly Captured[];
  /** True: something changed that this request doesn't hold. `pull` runs right after it, not at the usual time. */
  readonly lookSoon?: boolean;
}

/** What a connector gets to work with. Everything comes from here, so that tests can replace it. */
export interface Ctx {
  readonly connection: { readonly id: string; readonly name: string };
  /** The value of a field, without spaces around it. "" when an optional field is empty. */
  field(id: string): string;
  /** The entries of a list field: one a line or with commas between. */
  list(id: string): string[];
  /** Calls to the service. Waits as the service asks, tries again, knows the time that is left. */
  readonly http: Http;
  now(): Date;
  /** Waits. Never use setTimeout: a test runs on a clock of its own. */
  wait(ms: number): Promise<void>;
  /** Milliseconds left in this run. */
  timeLeft(): number;
  /** How far back to copy, ISO 8601. Undefined: everything the service still has. */
  readonly since?: string;
  /** Small secrets the connector itself has to keep, such as a renewed sign-in. Kept in the secret store. */
  readonly keep: {
    get(name: string): Promise<string | undefined>;
    set(name: string, value: string): Promise<void>;
    /** Like `get`, but read from the store again: what another run of the same connection kept in the meantime. */
    latest?(name: string): Promise<string | undefined>;
  };
  /** Is this item already in the archive? Saves a second download of the original. */
  known(item: Pick<Captured, 'account' | 'sourceId' | 'version'>): Promise<boolean>;
  /** Addresses of this connection. */
  readonly addresses: { readonly webhook: string; readonly signInReturn: string };
  /** The key of this connection for signed webhooks. */
  readonly webhookKey: string;
  /** A line for the log. Numbers only: words of a message or a secret can't get in this way. */
  log(event: string, numbers?: Readonly<Record<string, number>>): void;
  /**
   * Trouble with one part only: one mailbox, one team, one file. Say it and go on with the rest; don't throw it. The run
   * then ends as "copied, but one part has a problem": the person sees the sentence and gets an e-mail if it stays, and
   * the other parts are looked at as often as always. `part` is the name of the part for the person: "pat@example.com".
   * Trouble with the whole service (a wrong key, a limit, no connection) is still thrown.
   */
  problemWith(part: string, problem: unknown): void;
  /**
   * Something the person should know that is no fault and may stay as it is: numbers that send no texts, a limit of the
   * service. It is written down once under the earlier notes of the connection, which works as before: no part counts as
   * failing, and no e-mail goes out. Say it when it begins or grows, and keep in the saved place that it was said.
   */
  remark(part: string, text: string): void;
  /**
   * The place to save when storing an item breaks a run off. `careful` uses it: what was stored without a file since
   * the last saved place stands on its list, and would be forgotten otherwise. `kept` is told each item that is in the
   * archive: stored now, or known and not opened again.
   */
  onBreak?(place: () => Json, kept?: (item: Captured, result: 'stored' | 'known') => void): void;
  /** Only for connectors with `needs: ['browser']`. */
  readonly browser?: BrowserPages;
}

/** Sign-in on the service's own page with a return to the archive (OAuth 2.0 authorization code). */
export interface SignIn {
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly scopes: readonly string[];
  /** Which fields hold the app's id and secret. */
  readonly clientId: string;
  readonly clientSecret?: string;
  /** What the service calls the app's id in its addresses and forms. Default "client_id". */
  readonly clientIdName?: string;
  /** How the app proves itself at the token address. Default "body". */
  readonly clientAuth?: 'body' | 'basic';
  /** How the token address wants its request. Default "form". */
  readonly tokenBody?: 'form' | 'json';
  /** Proof key (PKCE). Default true. */
  readonly proofKey?: boolean;
  /** Between the scopes. Default a space. */
  readonly scopeSeparator?: string;
  /** More for the authorize address, such as access_type=offline. */
  readonly extra?: Readonly<Record<string, string>>;
}

export interface Connector {
  /** Same as the folder name: small letters, digits, hyphens. */
  readonly id: string;
  readonly name: string;
  readonly group: Group;
  readonly fields: readonly Field[];
  readonly setup: readonly Step[];
  /** The button "Sign in with ...". A function when an address depends on a field. Use `accessToken(ctx, connector)`. */
  readonly signIn?: SignIn | ((field: (id: string) => string) => SignIn);
  /** How often to look, in minutes. Default 15. */
  readonly everyMinutes?: number;
  /** After how many days without anything new the owner is told. Default 7; 0 = never, for quiet services. */
  readonly quietDays?: number;
  /** Runs where a browser is there. Only for pictures of public pages. */
  readonly needs?: readonly 'browser'[];
  /** Checks the key and the rights. Reads only. Finishes in 20 seconds. */
  test(ctx: Ctx): Promise<TestResult>;
  /** New items first, then older ones, with a cursor after every page. `cursor` is null the first time. */
  pull?(ctx: Ctx, cursor: Json): AsyncIterable<Captured | Cursor>;
  /**
   * A webhook, first part. Runs at once and has a few seconds. It only proves that the request is genuine: the time stamp
   * and the signature (core/webhook.ts); a wrong one throws WrongSignature and nothing is kept. Where the service asks
   * for a proof of the address, it answers that with `{ reply, skip: true }`. It stores nothing and fetches nothing.
   * After it the program keeps the request, answers the service with 200, and calls `receive` later.
   */
  check?(ctx: Ctx, request: HookRequest): Checked | void | Promise<Checked | void>;
  /**
   * A webhook, second part: turns a request that `check` let in into items. It has the time of a normal run, so it may
   * fetch files. It may run minutes later, or days later when the connection was paused, and more than once for the same
   * request: don't check the time stamp here, and give the same `sourceId` and `version` each time.
   * The body is as it came. Of the headers and the query only what holds no key has its value, such as the content type
   * and the kind of event (core/hooks.ts); the others say "left out".
   */
  receive?(ctx: Ctx, request: HookRequest): Promise<readonly Captured[] | Received>;
}

/** A connector that takes webhooks needs both parts. */
type Complete<C> = C extends { readonly receive: unknown } ? (C extends { readonly check: (...a: never[]) => unknown } ? unknown : { readonly check: NonNullable<Connector['check']> }) : unknown;

/** Says in one place that a connector has the right shape; gives it back unchanged. */
export const defineConnector = <C extends Connector>(c: C & Complete<C>): Connector => c;

// --- about.json and the rows without a connector ------------------------------------------------------------------------

/** A way in that files and feeds use. "phone" and "computer" are the Android app and the computer helper. */
export type Door = 'email' | 's3' | 'sftp' | 'webhook' | 'upload' | 'phone' | 'computer' | 'browser-button';

/** connectors/<id>/about.json, and connectors/_rows/<id>.json for a service without a connector of its own. */
export interface About {
  /** Folder or file name. */
  readonly id: string;
  /** The service as people know it. Several ways of one service share this name exactly. */
  readonly service: string;
  readonly group: Group;
  /** This way in a few words: "Direct connection", "Export file", "Copy by e-mail". */
  readonly way: string;
  /** 1 is shown first. The most automatic way of a service gets the lowest number. */
  readonly order: number;
  readonly mark: Mark;
  /** What is copied, one sentence. */
  readonly copies: string;
  /** What is missed, one sentence. "Nothing known." if so. */
  readonly misses: string;
  /** Plan, role or approval it needs. */
  readonly needs: string;
  /** What the service itself charges for this way, if anything. */
  readonly cost?: string;
  /** The service's own pages this was built from. */
  readonly official: readonly Link[];
  /** A: the service's page was read on `readOn`. B: known, but its page wasn't read or didn't open. */
  readonly sure: 'A' | 'B';
  readonly readOn?: string;
  /** Limits a person should know: how far back, how often, how much. */
  readonly limits?: string;
  /** Always "made-up data", until somebody ran it with a real account. Only a row of the type not-possible has none. */
  readonly tested?: 'made-up data' | 'real account';
  /** Other words people search for: old names, products of the maker. */
  readonly search?: readonly string[];
  /** The maker has to review the app first. The page then shows screenshots and upload right beside it. */
  readonly review?: boolean;

  // Only for rows without a connector:
  /** feed: the service sends or lays out files. files: a person exports a file. recordings: audio with call details. not-possible. */
  readonly type?: 'feed' | 'files' | 'recordings' | 'not-possible';
  /** The doors it can use, best first. */
  readonly doors?: readonly Door[];
  /** The readers that understand its files (core/readers or connectors/<id>/reader.ts). Empty: stored as it is. */
  readonly readers?: readonly string[];
  readonly steps?: readonly Step[];
  /** So many days without anything new are usual. After them the owner is told. 0: never. Not given: 4 with an SFTP server, else the usual number. */
  readonly quietDays?: number;
  /** not-possible: why, and what to do instead. */
  readonly reason?: string;
  readonly instead?: string;
  /** Hidden outside the local mode with its made-up service. */
  readonly demo?: boolean;
}

// --- Problems ---------------------------------------------------------------------------------------------------------------

/**
 * key: the key or sign-in was refused. permission: a right or a plan is missing. limit: the service asks to come back
 * later. service: the service has a fault. network: it can't be reached. setup: a field is wrong. format: an answer or a
 * file that can't be understood. gone: this one thing no longer exists. signature: a webhook that isn't genuine.
 */
export type ProblemKind = 'key' | 'permission' | 'limit' | 'service' | 'network' | 'setup' | 'format' | 'gone' | 'signature';

/** An error whose message is a plain sentence for the person. Never put a secret or words of a message in it. */
export class Problem extends Error {
  override readonly name: string = 'Problem';
  constructor(
    readonly kind: ProblemKind,
    message: string,
    /** For the log and for code: a status number, the service's own short error code. */
    readonly more: { readonly status?: number; readonly code?: string; readonly retryAt?: Date } = {},
  ) {
    super(message);
  }
}

/** A webhook whose signature or time stamp is wrong. Answered with 401, and nothing is kept. */
export class WrongSignature extends Problem {
  override readonly name = 'WrongSignature';
  constructor(message = 'The signature of this message is missing or wrong.') {
    super('signature', message);
  }
}
