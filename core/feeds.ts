/**
 * Services without a direct connection. Their files or messages come through a door: journal e-mail, a folder in S3, an
 * SFTP server, the signed webhook, or Upload. Each row in connectors/_rows becomes a connection like all others.
 */
import { OTHER_SERVER, SERVER_KEY } from './connections.js';
import type { About, Captured, Checked, Connector, Ctx, Cursor, Door, Field, HookRequest, Json, Received, TestResult } from './contract.js';
import { Problem } from './contract.js';
import { domainOf, signsForMany } from './domains.js';
import { sha256, stableJson } from './ids.js';
import { BY_NAME, fileOf, FilesProblem, readFiles, TRIES, type FileProblem, type Filling, type IntakeOptions } from './intake.js';
import type { InFile, Mapping, Reader } from './readers/_reader.js';
import { isChosen, short } from './readers/_records.js';
import { confirmedIn, entriesOf, maySign, OPEN_LABEL, ownDomains, REPORTS_FROM, REPORTS_LABEL, REPORTS_OPEN, REPORTS_SIGNED, SIGNED_LABEL, type Confirmed } from './reports.js';
import { TIME_UP } from './http.js';
import { Looks, type Kept } from './looks.js';
import { openSftp, type RemoteFile, type RemoteFolder, type SftpLogin } from './sftp.js';
import { named } from './stored-file.js';
import { isTimeZone } from './time.js';
import { typeOfName } from './text.js';
import { Tries, type KeptTries } from './tries.js';
import { bodyJson, checkOwnSignature } from './webhook.js';

/** What only feeds get besides the usual. core/context.ts fills it. */
export interface FeedParts {
  readonly mapping?: Mapping;
  /** The time zone of the archive's owner, for files that name none. */
  readonly timeZone: string;
  readonly allReaders: () => Promise<readonly Reader[]>;
  /** The connection's own folder in the intake bucket. `more`: it holds more files than the ones that are given. */
  readonly folder: { list(): Promise<{ readonly files: readonly InFile[]; readonly more: boolean }>; remove(file: InFile): Promise<void>; /** The file that the store didn't give out last. */ refused(): InFile | undefined };
  /** Remembers files that lie on somebody else's server. All that is known is fetched once in a run. */
  readonly seen: () => Promise<SeenFiles>;
  /** See `isStored` in core/archive.ts. */
  readonly stored: (item: Captured) => Promise<boolean>;
  /** The files that were begun and not finished. They aren't part of the cursor, for a run that dies must have written them down. */
  readonly tries: { get(): Promise<KeptTries>; set(tries: KeptTries): Promise<void> };
  /**
   * The journal reports that were kept unopened and whose sender the person has confirmed since, each with the mail in it.
   * Without an `item`: it can't be opened. `done` is called when the item is stored.
   */
  readonly reports: (o: IntakeOptions, confirmed: Confirmed) => AsyncIterable<{ readonly item?: Captured; done(): Promise<void> }>;
  /** This file was kept as it is, because something was wrong with it. The next e-mail names it. */
  readonly unread: (name: string) => void;
}
/** Files on somebody else's server, each by a key made of its path, size and time. */
export interface SeenFiles {
  /** It was read, and everything in it is stored. */
  has(key: string): boolean;
  /** Since when it waits for something that belongs to it. ISO 8601. */
  since(key: string): string | undefined;
  add(key: string): Promise<void>;
  waits(key: string): Promise<void>;
  /** Forgets the files that are no longer on the server. */
  only(keys: ReadonlySet<string>): Promise<void>;
}
export type FeedCtx = Ctx & { readonly feed: FeedParts };

const DOOR_NAMES: Partial<Record<Door, string>> = { email: 'Copies by e-mail', s3: 'Files in a folder of my AWS account', sftp: 'Fetch from an SFTP server', webhook: 'Signed webhook' };
/** Doors a connection can be made for. The others are Upload and the devices. */
const CONNECTION_DOORS: readonly Door[] = ['email', 's3', 'sftp', 'webhook'];
/** So much time is left when the opening of a package stops. The end of the run needs some of it. */
const RESERVE = 60_000;
/** So many rows are written at the same time. */
const WRITES = 25;
const HALF_WRITTEN = /\.(tmp|part|partial|filepart|crdownload)$|(^|\/)\./i;
const DAY = 86_400_000;
/** So long a file that was made for another PGP key waits for the right one, and a list that nobody knows for its columns. After that it is kept as it is. */
const KEY_DAYS = 30;
const LOCKED = /\.(gpg|pgp|asc)$/i;
/** A day in the name of a file or its folder: "260302", "20260302", "2026-03-02", also with a time right behind it. */
const DAY_IN_NAME = /(?<!\d)(?:20)?(\d{2})([-_.]?)(0[1-9]|1[0-2])\2(0[1-9]|[12]\d|3[01])(?:\d{4}|\d{6})?(?!\d)/g;
/** Lists of calls and messages. They are taken away after the files they name, so that no recording is ever left without its list. */
const LIST = /\.(csv|tsv|json|jsonl|ndjson|txt|im|xml\w*)(\.(gz|gpg|pgp|asc))*$/i;

/** Journal reports come from Microsoft 365 and Exchange only. */
const takesReports = (about: About): boolean => about.id === 'microsoft365-mail-journal' || about.id === 'journal-mail';
/** What the person has confirmed as their own mail service; undefined if this service never sends such reports. */
export const reportsFrom = (about: About, ctx: Pick<Ctx, 'field'>): Confirmed | undefined => (takesReports(about) ? confirmedIn((id) => ctx.field(id)) : undefined);
function checkSenders(v: string): string | undefined {
  for (const e of entriesOf(v)) {
    const d = domainOf(e);
    if (!d || !/^([^\s<>@"():\\]{1,200}@)?[^@]+$/.test(e) || !e.endsWith(d)) return 'Only addresses, or domains such as example.onmicrosoft.com.';
    if (d === e && signsForMany(d)) return `Many people have an address at ${d}. Enter the whole address.`;
  }
  return undefined;
}
function checkSigners(v: string, all: Readonly<Record<string, string>> = {}): string | undefined {
  const own = ownDomains([all.account, ...entriesOf(all.own)]);
  for (const e of entriesOf(v)) {
    if (domainOf(e) !== e) return 'Only domains, such as example.onmicrosoft.com.';
    if (signsForMany(e)) return `Many people and firms send through ${e}, so its signature doesn't show whose a report is.`;
    if (!maySign(e, own)) return `Only the domain that Microsoft 365 gave you, which ends with onmicrosoft.com, or a domain of your own addresses. If ${e} is yours, enter it under "Own addresses, numbers and names" too.`;
  }
  return undefined;
}
/** What the person reads before switching it on. */
const OPEN_HELP =
  'Off unless you switch it on. Microsoft 365 may send its journal reports without a signature, and then nothing proves who made them. Switch this on only if you expect such reports and nobody but your own mail service knows the address of this connection. Whoever learns the address could then write false e-mails into your archive. It stands in every e-mail that came to it, so whoever gets such an e-mail as a file can read it there. Only reports are opened that a mail server of Microsoft 365, or one that may send for a domain of your own addresses, sent to this address. A report stays closed where somebody else is proven to have sent it, or where a signature shows that another domain made it. A signature that doesn\'t show that counts as none. Each e-mail opened this way is an item of its own and says that nothing proves its sender. This was never tried with a real report.';

export const doorsOf = (about: About): Door[] => (about.doors ?? []).filter((d) => CONNECTION_DOORS.includes(d));

function fieldsFor(about: About): Field[] {
  const doors = doorsOf(about);
  const several = doors.length > 1;
  const at = (door: Door): Pick<Field, 'when'> => (several ? { when: { field: 'door', is: [door] } } : {});
  const packed = doors.filter((d) => d === 's3' || d === 'sftp');
  return [
    ...(several ? [{ id: 'door', label: 'How do the messages come?', kind: 'choice' as const, start: doors[0], choices: doors.map((d) => ({ value: d, label: DOOR_NAMES[d]! })) }] : []),
    ...(doors.includes('sftp')
      ? ([
          { id: 'host', label: 'SFTP server', kind: 'text', example: 'sftp.example.com', check: (v: string) => (/^[a-z0-9.:-]+$/i.test(v) ? undefined : 'Only the name of the server, such as sftp.example.com.'), ...at('sftp') },
          { id: 'port', label: 'Port', kind: 'number', start: '22', ...at('sftp') },
          { id: 'user', label: 'User name', kind: 'text', ...at('sftp') },
          { id: 'password', label: 'Password', kind: 'secret', optional: true, help: 'Leave it empty if the service works with an SSH key.', ...at('sftp') },
          { id: 'sshKey', label: 'SSH private key', kind: 'secret-file', optional: true, ...at('sftp') },
          { id: 'sshPassphrase', label: 'Passphrase of the SSH key', kind: 'secret', optional: true, ...at('sftp') },
          { id: 'path', label: 'Folder on the server', kind: 'text', optional: true, example: '/outgoing', ...at('sftp') },
          { id: 'only', label: 'Only files with this in their name', kind: 'text', optional: true, ...at('sftp') },
        ] satisfies Field[])
      : []),
    ...(packed.length
      ? ([
          { id: 'pgpKey', label: 'PGP private key', kind: 'secret-file', optional: true, help: 'Only if the service locks its files with PGP (.gpg, .pgp).', ...(several && packed.length < doors.length ? { when: { field: 'door', is: packed } } : {}) },
          { id: 'pgpPassphrase', label: 'Passphrase of the PGP key', kind: 'secret', optional: true, ...(several && packed.length < doors.length ? { when: { field: 'door', is: packed } } : {}) },
        ] satisfies Field[])
      : []),
    { id: 'account', label: 'Whose messages are these?', kind: 'text', optional: true, example: 'pat@example.com', help: 'An address, number or name. It is used when a file doesn\'t say it.' },
    { id: 'own', label: 'Own addresses, numbers and names', kind: 'list', optional: true, help: 'One a line. They tell sent from received.' },
    ...(takesReports(about) ? [{ id: REPORTS_FROM, label: REPORTS_LABEL, kind: 'list' as const, optional: true, example: 'example.onmicrosoft.com', help: 'Only for Microsoft 365 and Exchange. This page tells you when the first report arrives, and from where. Enter its whole address, or the domain. With the domain, a report from anybody who has a mailbox there is believed.', check: checkSenders, ...at('email') }, { id: REPORTS_SIGNED, label: SIGNED_LABEL, kind: 'list' as const, optional: true, example: 'example.onmicrosoft.com', help: 'Only if this page asks for it. The signature proves the domain, but not which sender in it made a report. To take it back, delete the domain and save.', check: checkSigners, ...at('email') }, { id: REPORTS_OPEN, label: OPEN_LABEL, kind: 'yes-no' as const, optional: true, help: OPEN_HELP, ...at('email') }] : []),
    { id: 'timeZone', label: 'Time zone of the files', kind: 'text', optional: true, example: 'America/New_York', help: 'Only if the files don\'t name one. Empty: yours.', check: (v) => (isTimeZone(v) ? undefined : 'Use a name such as America/New_York or Europe/Berlin.') },
  ];
}

const doorOf = (about: About, ctx: Pick<Ctx, 'field'>): Door => (doorsOf(about).length > 1 ? (ctx.field('door') as Door) : doorsOf(about)[0]);

export async function intakeOptions(about: About, ctx: FeedCtx, final: boolean): Promise<IntakeOptions> {
  const has = (id: string) => fieldsFor(about).some((f) => f.id === id);
  const pgpKey = has('pgpKey') ? ctx.field('pgpKey') : '';
  return {
    // Part of every item's number, so it must never change by itself: what the person entered, or the connection's own id.
    account: ctx.field('account') || ctx.connection.id,
    own: ctx.list('own').length ? ctx.list('own') : [ctx.field('account')].filter(Boolean),
    timeZone: ctx.field('timeZone') || ctx.feed.timeZone,
    mapping: ctx.feed.mapping,
    readers: about.readers,
    // Readers that take any sound file read only for the services whose files are such.
    allReaders: (await ctx.feed.allReaders()).filter((r) => about.readers?.length || about.type === 'recordings' || !r.onlyWhenNamed),
    // In whatever version: a call that is stored with its recording is there.
    has: ({ account, sourceId }) => ctx.known({ account, sourceId }),
    final,
    pgp: pgpKey ? { privateKey: pgpKey, passphrase: ctx.field('pgpPassphrase') } : undefined,
    now: ctx.now,
    log: ctx.log,
  };
}

interface Source {
  readonly files: readonly InFile[];
  /** The file that couldn't be fetched last. */
  refused(): InFile | undefined;
  /** There are more files than these, and they come in the next go. */
  readonly more?: boolean;
  /** Since when a file is there, or waits. */
  since(file: InFile): string | undefined;
  /** Called for a file that waits for something. */
  waits?(file: InFile): Promise<void>;
  /** Called when everything of the file is stored. */
  done(file: InFile): Promise<void>;
}

/** How many files are done, and what waits: a lot in which nothing has changed isn't read again until its time is over. */
interface Place {
  readonly files: number;
  readonly waits?: { readonly of: string; readonly until: string };
  /** What is known already of the files that are being read. */
  readonly looks?: Kept;
  /** Goes up with each run that didn't get on with a file (core/tries.ts), so that none of them ends where it began. */
  readonly tries?: number;
  /** A sign for the PGP key that has opened a file. */
  readonly opened?: string;
}
const placeOf = (cursor: Json): Place => {
  const c = cursor as Partial<Place> | null;
  return { files: c?.files ?? 0, ...(c?.waits ? { waits: c.waits } : {}), ...(c?.looks ? { looks: c.looks } : {}), ...(c?.tries ? { tries: c.tries } : {}), ...(c?.opened ? { opened: c.opened } : {}) };
};

const daysIn = (name: string): string[] => [...name.matchAll(DAY_IN_NAME)].map((m) => `${m[1]}${m[3]}${m[4]}`);
/** The number of a firm may look like a day: "f260315.msg.260302.xml". It is one that all names have beside their own day. */
export function noDay(names: readonly string[]): string | undefined {
  const all = names.map(daysIn).filter((d) => d.length);
  return all.length > 1 && all.every((d) => d.length > 1) ? all[0].find((x) => all.every((d) => d.includes(x))) : undefined;
}
/** May they be of the same delivery? They name the same day, or, where one of them names none, they came within a day. */
export function sameDelivery(a: InFile, b: InFile, age: (f: InFile) => number, no?: string): boolean {
  const [x, y] = [a, b].map((f) => daysIn(f.name)).map((d) => (no !== undefined && d.includes(no) ? d.toSpliced(d.indexOf(no), 1) : d));
  return x.length && y.length ? x.some((d) => y.includes(d)) : Math.abs(age(a) - age(b)) < DAY;
}

/** Names that belong together, in groups: whoever shares a file with somebody else is in the same group. */
export function groupsOf(names: Iterable<string>, together: Iterable<readonly string[]>): string[][] {
  const above = new Map<string, string>();
  const top = (n: string): string => {
    let t = n;
    while (above.get(t)! !== t) t = above.get(t)!;
    for (let x = n; x !== t; ) {
      const next = above.get(x)!;
      above.set(x, t);
      x = next;
    }
    return t;
  };
  for (const n of names) above.set(n, n);
  for (const [first, ...more] of together) for (const n of more) if (above.has(first) && above.has(n)) above.set(top(n), top(first));
  const groups = new Map<string, string[]>();
  for (const n of above.keys()) {
    const t = top(n);
    const g = groups.get(t);
    if (g) g.push(n);
    else groups.set(t, [n]);
  }
  return [...groups.values()];
}

/** The place to go on from is which files are left, so the cursor only counts and says what waits. */
async function* readSource(about: About, ctx: FeedCtx, source: Source, place: Place): AsyncGenerator<Captured | Cursor> {
  const o: IntakeOptions = { ...(await intakeOptions(about, ctx, false)), known: ctx.feed.stored };
  const readers = about.readers?.length ? o.allReaders.filter((r) => about.readers!.includes(r.id)) : o.allReaders;
  const together = readers.some((r) => r.together) && (about.type === 'recordings' || (about.readers?.length ?? 0) > 0);
  if (together && source.more) throw new Problem('setup', `More than ${source.files.length.toLocaleString('en-US')} files wait here. Files of one delivery belong together, so none of them is read. Let the service deliver fewer files at a time, or take some of them out and put them back later.`);
  const now = ctx.now().getTime();
  const total = ctx.timeLeft();
  const age = (f: InFile): number => now - Date.parse(source.since(f) ?? ctx.now().toISOString());
  const listOf = (files: readonly InFile[]) => sha256(stableJson([files.map((f) => `${f.name} ${f.size} ${f.modified ?? ''}`).sort(), o.account, o.own, o.timeZone, o.mapping ?? null, about.readers ?? []]));
  const key = o.pgp && sha256(o.pgp.privateKey).slice(0, 16);
  /** Whether the key of the connection has opened a file already: then it is the right one. */
  let opened = key !== undefined && place.opened === key;
  const openedKey = (): Partial<Place> => (opened ? { opened: key } : {});
  if (together && place.waits && now < Date.parse(place.waits.until) && place.waits.of === listOf(source.files)) return yield { cursor: { files: place.files, waits: place.waits, ...openedKey() } as unknown as Json, done: true };

  const waitForKey = (f: InFile): boolean => age(f) < KEY_DAYS * DAY;
  // A table of messages or calls waits until the columns are chosen, however long. Whether a list that nobody knows is
  // one at all isn't sure. Beside recordings it mostly is, and they would lose their call details without it.
  const always = (sure: boolean): boolean => sure || about.type === 'recordings';
  // Where files of any kind come and the columns are chosen, a table that lacks one of them is a file like any other.
  const anyKind = about.type !== 'recordings' && !about.readers?.length && isChosen(o.mapping);
  const waitForColumns = (f: InFile, sure: boolean): boolean => !anyKind && (always(sure) || age(f) < KEY_DAYS * DAY);
  const looks = new Looks(place.looks);
  /** Locked files that were made for another key. */
  const otherKey = new Set<string>();
  let told = false;
  let n = place.files;
  let done = 0;
  /** Items that weren't in the archive before. */
  let fresh = 0;
  const left = new Set(source.files);
  const until: number[] = [];
  const noDelivery = noDay(source.files.map((f) => f.name));

  // A file that is too much for a run must not hold up the others (core/tries.ts).
  const tries = new Tries({ kept: source.files.length ? await ctx.feed.tries.get() : { of: {} }, now: ctx.now(), files: source.files, write: ctx.feed.tries.set, place: () => `${fresh} ${stableJson(looks.kept())}` });
  /**
   * Is it read after the others? Files that are read one by one only change their order. Files that belong together are
   * read without one that isn't given out only when that has been so for a day: a short fault must not take a list and
   * its recordings apart.
   */
  const isLate = (f: InFile): boolean => tries.of(f) > 0 || (together && now - Date.parse(tries.refused(f) ?? ctx.now().toISOString()) >= DAY);
  /** The file that is tried once more. The others were read before it, so what goes wrong now is its doing. */
  let trying: InFile | undefined;
  /** The files that had their turn in this run, and all that were read to their end. */
  const tried = new Set<InFile>();
  const read = new Set<InFile>();
  /** What the person is told, at the end of the run. The page and the e-mail name the first one, so a file that was too much comes first. */
  const problems: Array<{ readonly file: string; readonly kind: Problem['kind']; readonly message: string; readonly tooMuch: boolean; readonly waits: boolean; readonly lost: { readonly now: number; readonly later: number } }> = [];
  /** How many recordings were stored in this run without the details of their call. */
  let alone = 0;
  /** How many files wait with one that isn't read in this run. */
  const withAside = new Map<InFile, string>();
  const tooMuch = (f: InFile): Problem =>
    new Problem(
      'format',
      (tries.of(f) > TRIES
        ? `"${short(f.name)}" is too much to be read here, and even to be kept as it is. It is tried again once a day. Take it out of the folder, and bring it in several smaller files.`
        : `"${short(f.name)}" was too much for ${tries.of(f)} runs. The file waits and is tried again, ${TRIES} times in all, the last time a day after the first. Then it is kept as it is.`) + (withAside.get(f) ?? ''),
    );
  const at = (more: Partial<Place> = {}): Cursor => ({ cursor: { files: n, ...more, ...openedKey(), ...(tries.sum ? { tries: tries.sum } : {}) } as unknown as Json });

  /** What is known of a file that comes later: one that is new may lie before it. */
  const others = (): Partial<Place> => (looks.notAsked() ? { looks: looks.notAsked() } : {});

  const finish = async function* (files: readonly InFile[]): AsyncGenerator<Cursor> {
    const inOrder = [...files.filter((f) => !LIST.test(f.name)), ...files.filter((f) => LIST.test(f.name))];
    yield at(others()); // everything before this is stored when the next line runs
    // Lists only when all the others are gone: if the run ends in between, the rest is known by what is stored.
    tries.stored();
    for (let i = 0; i < inOrder.length; ) {
      const list = LIST.test(inOrder[i].name);
      const some = inOrder.slice(i, i + 16).filter((f) => LIST.test(f.name) === list);
      await Promise.all(some.map((f) => source.done(f)));
      for (const f of some) {
        left.delete(f);
        tries.gone(f);
      }
      i += some.length;
      n += some.length;
      done += some.length;
      yield at(others());
    }
  };
  const go = async function* (files: readonly InFile[], final: boolean): AsyncGenerator<Captured | Cursor> {
    const result: Filling & { readonly together: Array<readonly string[]>; readonly sounds: Map<string, number> } = { waiting: new Map(), unread: [], together: [], sounds: new Map() };
    /** Files that were too much for a run and aren't read in this go. */
    const aside = files.filter((f) => isLate(f) && !tried.has(f));
    const inHand = aside.length ? files.filter((f) => !aside.includes(f)) : files;
    let faults: readonly FileProblem[] = [];
    let given = 0;
    const here = () => at({ looks: looks.kept() });
    const begins = (f: InFile): Promise<void> => tries.begin(trying ?? f);
    try {
      for await (const c of readFiles(inHand, { ...o, final, waitForKey, waitForColumns, looks, noteStored: true, givenUp: (f) => tries.givenUp(f), begins, unlocked: () => void (opened = true), timeShort: () => ctx.timeLeft() < RESERVE }, result)) {
        yield c;
        fresh += 1;
        given += 1;
        if (final && c.kind === 'recording' && c.extra?.withoutCallDetails === true) alone += 1;
        // A place to stop in a long list. The next run goes on behind what is stored.
        if (given % 25 === 0) yield here();
        // A run stores four items side by side (core/run.ts): only with the fifth one it is sure that one of them is
        // stored. The first of them may be what kills the run. It is written once for a file, however many follow.
        if (given % 5 === 0) await tries.gotOn();
      }
    } catch (err) {
      // The time was over. The next run goes on with what is known by now.
      if (err instanceof Problem && err.more.code === TIME_UP) {
        tries.timeUp();
        yield here();
      }
      if (!(err instanceof FilesProblem)) throw err;
      told = true;
      faults = err.files;
    }
    tries.through(inHand);
    for (const f of inHand) read.add(f);
    if (aside.length) told = true;
    /** Files that stay where they are until the right key is entered, the columns are chosen or they are tried again, each with those that wait for it. */
    const stay = new Map<string, Set<string>>([...faults.filter((p) => p.waits).map((p) => p.file), ...aside.map((f) => f.name)].map((name) => [name, new Set()]));
    const closed = files.filter((f) => aside.includes(f) || faults.some((p) => p.waits && p.kind === 'key' && p.file === f.name));
    // What belongs together stays together until all of it has come, or until it has waited for a day.
    const byName = new Map(files.map((f) => [f.name, f]));
    const ready: InFile[] = [];
    const old: InFile[] = [];
    const waits: InFile[] = [];
    for (const names of groupsOf(byName.keys(), result.together)) {
      const group = names.map((x) => byName.get(x)!);
      const waiting = group.filter((f) => result.waiting.has(f.name));
      const staying = names.filter((x) => stay.has(x));
      const oldest = Math.max(...(waiting.length ? waiting : group).map(age));
      if (!waiting.length && !staying.length) {
        // Calls that are stored already make their list look ready. If the sound for them lies in a file that is read
        // later, it needs the list once more, or it would be stored again as a recording that nobody knows.
        const needed = together && oldest < KEY_DAYS * DAY && !group.every((f) => BY_NAME.test(f.name)) && aside.some((l) => group.some((f) => sameDelivery(l, f, age, noDelivery)));
        (needed ? waits : ready).push(...group);
        continue;
      }
      waits.push(...group);
      // What these wait for may be in a file of the same delivery that nobody could open or read yet.
      if (!staying.length && oldest < KEY_DAYS * DAY) staying.push(...closed.filter((l) => group.some((f) => sameDelivery(l, f, age, noDelivery))).map((l) => l.name));
      for (const x of staying) for (const g of names) if (!stay.has(g)) stay.get(x)!.add(g);
      if (staying.length) continue;
      if (oldest > DAY && !final) old.push(...group);
      else until.push(now + Math.max(0, DAY - oldest));
    }
    const sounds = (x: string): number => result.sounds.get(x) ?? Number(BY_NAME.test(x));
    /** How many files wait with this one, as a sentence. Recordings are counted in packages too, for they are what a person looks for. */
    const withIt = (name: string): string => {
      const others = [...stay.get(name)!];
      const n = [name, ...others].reduce((sum, x) => sum + sounds(x), 0);
      const recordings = about.type === 'recordings' && n > 0 && others.every((x) => sounds(x) > 0);
      const what = recordings ? ['recording waits', 'recordings wait'] : about.type === 'recordings' ? ['other file waits', 'other files wait'] : ['file with messages waits', 'files with messages wait'];
      const count = recordings ? n : others.length;
      return count ? ` ${count.toLocaleString('en-US')} ${what[count === 1 ? 0 : 1]} with it.` : '';
    };
    const soundsOf = (of: readonly InFile[]): number => of.reduce((n, f) => n + sounds(f.name), 0);
    // One file with a problem is one part with a problem: the other files are read, and the look counts.
    for (const file of new Set(faults.map((p) => p.file))) {
      const all = faults.filter((p) => p.file === file);
      // Several things may be wrong in a package. What the person can do something about comes first, with what becomes of the file.
      const waiting = all.find((p) => p.waits);
      const other = all.find((p) => !p.waits);
      const then =
        waiting?.kind === 'key'
          ? `The file waits, ${KEY_DAYS} days at most, and is read when the right key is entered.`
          : waiting?.sure
            ? 'The file waits and is read then.'
            : always(false)
              ? `The file waits and is read then. If it is no list of calls, take ${result.sounds.has(file) ? `"${short(file)}"` : 'it'} out of the folder.`
              : `The file waits, ${KEY_DAYS} days at most, and is read then.`;
      const more = all.length - Number(waiting !== undefined) - Number(other !== undefined);
      const andMore = more ? ` And ${more.toLocaleString('en-US')} more ${more === 1 ? 'problem' : 'problems'} in it.` : '';
      const message = waiting ? `${waiting.message} ${then}${withIt(file)}${other ? ` Besides: ${other.message}` : ''}${andMore}` : `${other!.message}${andMore} The file is kept as it is.`;
      const f = byName.get(file);
      const tooMuch = f !== undefined && tries.givenUp(f);
      // The recordings that waited for a list that is given up now.
      const lost = tooMuch && about.type === 'recordings' && !sounds(file) ? waits.filter((x) => result.waiting.has(x.name) && sameDelivery(f, x, age, noDelivery)) : [];
      problems.push({ file, kind: (waiting ?? other!).kind, message, tooMuch, waits: waiting !== undefined, lost: { now: soundsOf(lost.filter((x) => old.includes(x))), later: soundsOf(lost.filter((x) => !old.includes(x))) } });
      if (LOCKED.test(file) && all.some((p) => p.kind === 'key')) otherKey.add(file);
    }
    for (const f of aside) withAside.set(f, withIt(f.name));
    for (let i = 0; i < waits.length; i += WRITES) await Promise.all(waits.slice(i, i + WRITES).map((f) => source.waits?.(f)));
    yield* finish(ready);
    // The last look is one over everything that belongs together, so that what is there isn't called missing.
    if (old.length) yield* go(old, true);
  };
  const due = tries.due(source.files).filter((f) => !together || isLate(f));
  let broke = true;
  try {
    const first = together ? [source.files] : source.files.filter((f) => !due.includes(f)).map((f) => [f]);
    for (const lot of first) {
      if (!lot.length) continue;
      // A file that is begun now would be counted for nothing.
      if (done > 0 && ctx.timeLeft() < RESERVE) return yield at(others());
      yield* go(lot, false);
      looks.forget();
    }
    for (const f of due) {
      // It gets a run of its own, as good as.
      if (done > 0 && ctx.timeLeft() < total / 2) return yield at(others());
      tried.add((trying = f));
      yield* go(together ? source.files.filter((x) => left.has(x)) : [f], false);
      looks.forget();
    }
    broke = false;
  } finally {
    // The first time it may only have begun at the end of a run.
    for (const f of source.files) if (tries.of(f) > 1 && !read.has(f)) ctx.problemWith(short(f.name), tooMuch(f));
    const there = new Set([...left].map((f) => f.name));
    for (const p of [...problems.filter((x) => x.tooMuch), ...problems.filter((x) => !x.tooMuch)]) {
      ctx.problemWith(short(p.file), new Problem(p.kind, p.message + withoutDetails(Math.min(p.lost.now, alone), 'are') + withoutDetails(p.lost.later, 'will be')));
      if (!p.waits && !there.has(p.file)) ctx.feed.unread(short(p.file));
    }
    // If the store is down, this can't be written either; the fault that is on its way says so. A run that ends because
    // its time is over has had no fault.
    await tries.end(broke && ctx.timeLeft() >= RESERVE ? { at: source.refused() } : undefined).catch(() => ctx.log('tries-not-written'));
  }
  const waits = together && !told && left.size > 0 && until.length > 0 ? { of: listOf([...left]), until: new Date(Math.min(...until) + 1000).toISOString() } : undefined;
  // What is known of a file that is tried again later stays, or it would look like news each time.
  const later = source.files.some((f) => isLate(f) && !read.has(f));
  yield { ...at({ ...(later ? others() : {}), ...(waits ? { waits } : {}) }), ...(source.more && done > 0 ? {} : { done: true }) };
  // Not one locked file could ever be opened: that is no trouble with a file, the key of the connection is the wrong one.
  if (!opened && otherKey.size > 0 && source.files.every((f) => !LOCKED.test(f.name) || otherKey.has(f.name))) {
    throw new Problem('key', `${otherKey.size === 1 ? 'The PGP file couldn\'t be opened: it was' : `None of the ${otherKey.size} PGP files could be opened: they were`} made for another key than the one of this connection. Enter the right PGP key here, or give the service your public key again. Files that wait are read then.`);
  }
}

/** " 3 recordings that waited for it are stored without their call details." */
const withoutDetails = (n: number, how: 'are' | 'will be'): string =>
  n ? ` ${n === 1 ? 'One recording' : `${n.toLocaleString('en-US')} recordings`} that waited for it ${how === 'are' && n === 1 ? 'is' : how} stored without ${n === 1 ? 'its' : 'their'} call details.` : '';

function loginOf(ctx: Ctx, serverKey: string | undefined): SftpLogin {
  if (!ctx.field('password') && !ctx.field('sshKey')) throw new Problem('setup', 'Give a password or an SSH key for the SFTP server.');
  return { host: ctx.field('host'), port: Number(ctx.field('port')) || 22, user: ctx.field('user'), password: ctx.field('password'), privateKey: ctx.field('sshKey'), passphrase: ctx.field('sshPassphrase'), serverKey };
}

const openServer = async (ctx: Ctx): Promise<RemoteFolder> => {
  const [host, key] = ((await ctx.keep.get(SERVER_KEY)) ?? '').split(' ');
  const same = host === ctx.field('host');
  let other: string | undefined;
  try {
    const server = await openSftp({ ...loginOf(ctx, same ? key : undefined), onOtherServer: (k) => void (other = `${host} ${k}`) });
    if (!same) await ctx.keep.set(SERVER_KEY, `${ctx.field('host')} ${server.serverKey}`);
    // The right one is back, so nobody is asked about the other one any more.
    if (await ctx.keep.get(OTHER_SERVER)) await ctx.keep.set(OTHER_SERVER, '');
    return server;
  } catch (err) {
    // Remembered, so that the owner says yes to this key and to no other one (core/connections.ts).
    if (other && other !== (await ctx.keep.get(OTHER_SERVER))) await ctx.keep.set(OTHER_SERVER, other);
    throw err;
  }
};

async function* pullSftp(about: About, ctx: FeedCtx, place: Place): AsyncGenerator<Captured | Cursor> {
  const server = await openServer(ctx);
  try {
    const only = ctx.field('only').toLowerCase();
    const now = ctx.now().getTime();
    const files: InFile[] = [];
    const keys = new Map<InFile, string>();
    let refused: InFile | undefined;
    const keyOf = (f: RemoteFile) => `${f.path} ${f.size} ${f.modified ?? ''}`;
    const list = await server.list(ctx.field('path'));
    const seen = await ctx.feed.seen();
    if (list.length) await seen.only(new Set(list.map(keyOf)));
    for (const f of list) {
      if (HALF_WRITTEN.test(f.name) || (only && !f.name.toLowerCase().includes(only))) continue;
      if (f.modified && now - Date.parse(f.modified) < 2 * 60_000) continue; // may still be written
      if (ctx.since && f.modified && f.modified < ctx.since) continue;
      const key = keyOf(f);
      if (seen.has(key)) continue;
      const file = named({
        name: f.name,
        size: f.size,
        modified: f.modified,
        type: typeOfName(f.name),
        bytes: async (max = 200 * 1024 * 1024) => {
          if (f.size > max) throw new Problem('format', `"${f.name}" is too large to be read.`);
          return all(server.stream(f.path));
        },
        stream: async () => server.stream(f.path),
        random: { size: f.size, read: (a, b) => (b > a ? all(server.stream(f.path, { from: a, to: b })) : Promise.resolve(new Uint8Array())) },
      }, (x) => void (refused = x));
      keys.set(file, key);
      files.push(file);
    }
    // The time a file has on the server may be the time of the call, long before it was laid there.
    yield* readSource(about, ctx, { files, refused: () => refused, since: (f) => seen.since(keys.get(f)!), waits: (f) => seen.waits(keys.get(f)!), done: (f) => seen.add(keys.get(f)!) }, place);
  } finally {
    server.close();
  }
}

async function all(s: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const p of s) parts.push(p);
  return Buffer.concat(parts);
}

const NAME_OF_TYPE: Readonly<Record<string, string>> = { 'application/json': 'body.json', 'application/x-ndjson': 'body.jsonl', 'text/csv': 'body.csv', 'application/xml': 'body.xml', 'text/xml': 'body.xml', 'message/rfc822': 'body.eml', 'application/zip': 'body.zip' };

const nameOf = (request: HookRequest): string => decodeName(request.headers['x-archive-file']) ?? NAME_OF_TYPE[(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()] ?? 'body.json';

/** At the door: is it signed with this connection's key, and not older than a few minutes? An empty request is a try of the address. */
function check(ctx: Ctx, request: HookRequest): Checked {
  checkOwnSignature(ctx.webhookKey, request, ctx.now());
  if (!request.body.length) return { skip: true };
  // Whoever sends something that isn't JSON at all hears of it at once.
  if (nameOf(request).startsWith('body.json') && bodyJson(request) === undefined) throw new Problem('format', 'The body of this request is not JSON.');
  return {};
}

/** Later, in a run: reads the request that `check` let in. */
async function receive(about: About, ctx: FeedCtx, request: HookRequest): Promise<Received> {
  if (!request.body.length) return { items: [] };
  const name = nameOf(request);
  const items: Captured[] = [];
  const o = await intakeOptions(about, ctx, true);
  // Single messages in JSON are items by themselves; nothing else has to be kept of the request.
  const plain = name.startsWith('body.json');
  for await (const c of readFiles([fileOf(name, request.body)], { ...o, readers: about.readers?.length ? [...about.readers, 'json'] : undefined, keepFiles: !plain }, { waiting: new Map(), unread: [] })) items.push(c);
  if (plain && !items.length) throw new Problem('format', 'There is no message in this request.');
  return { items };
}

function decodeName(v: string | undefined): string | undefined {
  if (!v) return undefined;
  try {
    return decodeURIComponent(v).slice(0, 300);
  } catch {
    return v.slice(0, 300);
  }
}

async function test(about: About, ctx: FeedCtx): Promise<TestResult> {
  const door = doorOf(about, ctx);
  if (door === 'sftp') {
    const server = await openServer(ctx);
    try {
      const files = await server.list(ctx.field('path'), 1);
      return { ok: true, message: files.length ? `Works. The folder holds ${files.length} files.` : 'The sign-in works. The folder is empty at the moment.', found: files.slice(-5).map((f) => f.name) };
    } finally {
      server.close();
    }
  }
  if (door === 's3') {
    const { files: waiting, more } = await ctx.feed.folder.list();
    return { ok: true, message: waiting.length ? `${more ? 'More than ' : ''}${waiting.length} files wait in the folder. They are read within a few minutes.` : 'The folder is ready. Put a file in, and it is read within a few minutes.' };
  }
  return { ok: true, message: door === 'email' ? 'The address is ready. Set the service up to send there. The first copy shows up on this page.' : 'The address is ready. The first message shows up on this page.' };
}

/** Stored reports, opened. What says that one waits is taken away only when its mail is stored. */
async function* openReports(reports: ReturnType<FeedParts['reports']>, place: Place): AsyncGenerator<Captured | Cursor> {
  let done: Array<() => Promise<void>> = [];
  const finish = async function* (): AsyncGenerator<Cursor> {
    yield { cursor: { ...place } }; // everything before this is stored when the next line runs
    await Promise.all(done.map((f) => f()));
    done = [];
  };
  for await (const r of reports) {
    if (r.item) yield r.item;
    done.push(r.done);
    if (done.length >= WRITES) yield* finish();
  }
  if (done.length) yield* finish();
}

const DOOR_STEPS: Partial<Record<Door, Connector['setup'][number]>> = {
  email: { text: 'Copies by e-mail: give the service this address.', copy: 'mail-address' },
  s3: { text: 'Folder: put the files here, or let the service write them here.', copy: 'folder' },
  webhook: { text: 'Webhook: send the messages to this address, signed with the key of this connection.', copy: 'webhook-address' },
};

/** Doors that belong to a device: it brings the messages itself, so there are no fields and nothing to fetch. */
export const DEVICE_DOORS: Partial<Record<Door, 'android' | 'iphone' | 'browser'>> = { phone: 'android', computer: 'iphone', 'browser-button': 'browser' };

/** A connection for a row, or nothing if the row has no door a connection can be made for. */
export function feedConnector(about: About): Connector | undefined {
  const doors = doorsOf(about);
  if (about.type === 'not-possible') return undefined;
  if (!doors.length) {
    const device = about.doors?.map((d) => DEVICE_DOORS[d]).find(Boolean);
    if (!device) return undefined;
    return { id: about.id, name: about.service, group: about.group, fields: [], setup: about.steps ?? [], ...(device === 'browser' ? { quietDays: 0 } : {}), test: async () => ({ ok: true, message: 'Ready.' }) };
  }
  const cast = (ctx: Ctx) => ctx as FeedCtx;
  return {
    id: about.id,
    name: about.service,
    group: about.group,
    fields: fieldsFor(about),
    setup: [...(about.steps ?? []), ...doors.flatMap((d) => (DOOR_STEPS[d] ? [DOOR_STEPS[d]!] : [])), ...(doors.includes('webhook') ? [{ text: 'The key for the signature.', copy: 'webhook-key' as const }] : [])],
    everyMinutes: 30,
    ...(about.quietDays !== undefined ? { quietDays: about.quietDays } : {}),
    test: (ctx) => test(about, cast(ctx)),
    async *pull(ctx, cursor) {
      const place = placeOf(cursor);
      const c = cast(ctx);
      const door = doorOf(about, ctx);
      if (door === 'sftp') yield* pullSftp(about, c, place);
      else if (door === 's3') yield* readSource(about, c, { ...(await c.feed.folder.list()), refused: () => c.feed.folder.refused(), since: (f) => f.modified, done: (f) => c.feed.folder.remove(f) }, place);
      else {
        const confirmed = door === 'email' ? reportsFrom(about, ctx) : undefined;
        if (confirmed && (confirmed.from.length + confirmed.signed.length || confirmed.open)) yield* openReports(c.feed.reports(await intakeOptions(about, c, true), confirmed), place);
        yield { cursor: { ...place }, done: true };
      }
    },
    ...(doors.includes('webhook') ? { check, receive: (ctx: Ctx, r: HookRequest) => receive(about, cast(ctx), r) } : {}),
  };
}
