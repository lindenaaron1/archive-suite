/**
 * The helper as a whole: connects this computer with the archive, finds where the messages are, does one run, reports
 * to the archive once a day and reminds the person when something needs them.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Archive, NoConnection, NotConnected, Refused, Unwell, type DeviceSettings } from './archive.js';
import { checkPassword, findBackups, usualFolders, type BackupInfo } from './backup.js';
import { WrongPassword } from './keybag.js';
import { readLine, Sorry, type Connection } from './line.js';
import { faultOf, fileLog, type Log } from './log.js';
import { mac } from './mac.js';
import { osName, places as findPlaces, VERSION, type Places } from './places.js';
import { macSecrets, SecretsProblem, windowsSecrets, type Secrets } from './secrets.js';
import { clearWork } from './snapshot.js';
import { backupSource, macSource } from './sources.js';
import { openNotes, past, type State } from './state.js';
import { pass, type PassResult, type Source } from './sync.js';
import { windows } from './windows.js';

export interface Background {
  install(): Promise<void>;
  remove(): Promise<void>;
  there(): Promise<boolean>;
  runNow(): Promise<void>;
  /** True if the system took the notice. */
  notify(text: string): Promise<boolean>;
  /** Ends every other part of the helper that still runs. */
  stopOthers(): Promise<void>;
  /** Opens a file of the helper in the person's own browser. */
  open(file: string): void;
  start(command: string): void;
  reveal?(): void;
  settings?(): void;
}

export interface Helper {
  readonly platform: NodeJS.Platform;
  readonly places: Places;
  readonly state: State;
  readonly secrets: Secrets;
  readonly log: Log;
  readonly background: Background;
  readonly now: () => number;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  /** Milliseconds one run may take. */
  readonly budget?: number;
  readonly memoryMost?: number;
  /** Milliseconds to wait for a database that is busy. */
  readonly busyWait?: number;
  /** Milliseconds between two notes of a run that it still goes on. */
  readonly beat?: number;
}

/** The helper without its notes: enough to end what runs and to take the helper away, also when the notes can't be opened. */
export function helperParts(): Omit<Helper, 'state'> {
  const p = findPlaces();
  const platform = process.platform;
  return {
    platform,
    places: p,
    secrets: platform === 'win32' ? windowsSecrets(p.secrets) : macSecrets(),
    log: fileLog(p.log),
    background: platform === 'win32' ? windows(p) : mac(p),
    now: Date.now,
    home: os.homedir(),
    env: process.env,
  };
}

export function openHelper(parts: Omit<Helper, 'state'> = helperParts()): Helper {
  const notes = openNotes(parts.places.state);
  if (notes.lost) parts.log('notes-lost');
  return { ...parts, state: notes.state };
}

export interface Status {
  readonly at: string;
  /** As a run ends, and: not-set-up (no archive yet), no-key (the key of this computer can't be read), failed (a fault inside the helper). */
  readonly ended: PassResult['ended'] | 'not-set-up' | 'no-key' | 'failed';
  readonly stored: number;
  readonly waiting: number;
  readonly lastItemAt?: string;
  /** When the archive last took something new. */
  readonly lastStoredAt?: string;
  readonly problems: readonly string[];
  /** Those of the problems that the person has to do something about. */
  readonly toDo: readonly string[];
  /** True if this look could not read Apple's messages, or not to their end. How many wait is not known then. */
  readonly notRead?: boolean;
}

const DAY = 86_400_000;
const days = (ms: number): string => {
  const n = Math.floor(ms / DAY);
  return `${n} ${n === 1 ? 'day' : 'days'}`;
};
const day = (d: Date): string => d.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });

export const connectionOf = (h: Pick<Helper, 'state'>): { address: string; device: string } | undefined => h.state.get('connection');

async function secret(h: Helper, name: string): Promise<string | undefined> {
  try {
    return await h.secrets.get(name);
  } catch (err) {
    h.log('secret-not-read', faultOf(err));
    return undefined;
  }
}

/**
 * What the person is told when a key stopped working. A new key keeps this computer's one entry on the web page, with
 * the numbers that were left out for it. Added a second time, the computer would stand there twice, and the entry that
 * falls silent would be reported to the owner. With the sentence before it, it has to fit into a notice (MOST_WORDS).
 */
const NEW_KEY = 'On the web page of your archive open Devices, choose "Make a new key" in the menu beside this computer, and paste the new line into Archive Suite Helper. Don\'t add the computer a second time.';

/** A notice of the system and a problem in a report hold so many signs. */
const MOST_WORDS = 300;
/** A text that is longer, as with a long name in it, ends after its last whole sentence that fits. */
export function whole(text: string, most = MOST_WORDS): string {
  if (text.length <= most) return text;
  const end = Math.max(...['. ', '? '].map((sign) => text.lastIndexOf(sign, most - 1)));
  return end > 0 ? text.slice(0, end + 1) : text.slice(0, most);
}

/** Takes the pasted line, tries it against the archive, and keeps it only if the archive answers to it. */
export async function connect(h: Helper, line: string): Promise<{ address: string; settings: DeviceSettings }> {
  const c: Connection = readLine(line);
  let settings: DeviceSettings;
  try {
    settings = await new Archive(c, { fetch: h.fetch, patience: 30_000 }).settings();
  } catch (err) {
    h.log('connect-failed', faultOf(err));
    if (err instanceof NotConnected) throw new Sorry('The archive doesn\'t take this line any more: a newer one was made, or the computer was removed there. On the web page of your archive open Devices, choose "Make a new key" in the menu beside this computer, and paste the new line.');
    if (err instanceof NoConnection) throw new Sorry('The archive in this line didn\'t answer. Check that this computer is online, then try again.');
    if (err instanceof Unwell || err instanceof Refused) throw new Sorry('The address in this line answered, but not as an archive does. Try again in a few minutes. If it stays so, make a new line on the web page of your archive.');
    throw err;
  }
  // The archive that the notes were made for. It stays noted when the computer is disconnected.
  const before = h.state.get<{ address: string; device: string }>('notesOf') ?? connectionOf(h);
  try {
    await h.secrets.set('key', c.key);
  } catch (err) {
    h.log('secret-not-kept', faultOf(err));
    throw new Sorry(h.platform === 'darwin' ? 'The keychain of this Mac didn\'t take the key. Unlock the keychain (sign out and in again), then paste the line once more.' : 'Windows didn\'t take the key into its protected store. Sign out of Windows and in again, then paste the line once more.');
  }
  h.state.together(() => {
    // Another archive doesn't have what the old one got: its notes begin empty, for every iPhone that was ever read,
    // also one whose backup is not on this computer just now.
    if (before && (before.address !== c.address || before.device !== c.device)) {
      for (const s of h.state.sources()) h.state.forget(s);
      for (const name of ['leftOut', 'report', 'status', 'lastItemAt', 'wrong', 'busy']) h.state.set(name, undefined);
      for (const start of ['done:', 'left:', 'tries:', 'slow:', 'stuck:', 'files:', 'bad:']) h.state.forgetNotes(start);
      // The same archive under another name for this computer has the messages already, filed under the number the
      // helper used for those that name none of the owner's. With another one it would keep them a second time.
      if (before.address !== c.address) h.state.forgetNotes('own:');
    }
    h.state.set('connection', { address: c.address, device: c.device });
    h.state.set('notesOf', { address: c.address, device: c.device });
    newLink(h);
    // Without "report" the next look reports at once: the web page waits for that word to say that the computer is connected.
    for (const name of ['refusedKey', 'noKey', 'offlineSince', 'troubleSince', 'failedSince', 'reminded', 'lostNotes', 'report']) h.state.set(name, undefined);
  });
  h.log('connected');
  return { address: c.address, settings };
}

/**
 * A number that changes whenever the helper is connected or disconnected. A run notes it when it begins, and ends
 * before its next request when the number is another one: what it would send belongs to the connection before.
 */
const linkOf = (h: Pick<Helper, 'state'>): number => h.state.get<number>('link') ?? 0;
const newLink = (h: Pick<Helper, 'state'>): void => h.state.set('link', linkOf(h) + 1);

/** Forgets the archive and the secrets. What was sent stays in the archive. A run that goes on ends before its next request. */
export async function disconnect(h: Helper): Promise<void> {
  h.state.together(() => {
    for (const name of ['connection', 'refusedKey', 'noKey', 'offlineSince', 'troubleSince', 'failedSince', 'reminded', 'wrong', 'lostNotes']) h.state.set(name, undefined);
    newLink(h);
  });
  await h.secrets.clear();
  h.log('disconnected');
}

/**
 * True if the notes were lost: damaged and moved aside, or empty or gone, so that new ones began without a word. The key
 * in the protected store shows that this computer was connected. When the person disconnects it, the key goes too, and
 * the notes say which archive they were made for.
 */
export async function notesLost(h: Helper): Promise<boolean> {
  if (connectionOf(h)) return false;
  if (h.state.get('lostNotes') === true) return true;
  if (h.state.get('notesOf') !== undefined || (await secret(h, 'key')) === undefined) return false;
  // A line may have been pasted while the protected store was asked.
  return h.state.together(() => {
    if (connectionOf(h)) return false;
    h.state.set('lostNotes', true);
    h.log('notes-lost');
    return true;
  });
}

/** The newest backup of each iPhone on this computer. */
export function backups(h: Pick<Helper, 'state' | 'env' | 'platform'>): BackupInfo[] {
  const seen = new Set<string>();
  return findBackups(h.state.get<string[]>('folders') ?? usualFolders(h.env, h.platform)).filter((b) => !seen.has(b.id) && seen.add(b.id));
}
/** The backups the person chose. With one iPhone there is nothing to choose. */
export function chosen(h: Pick<Helper, 'state'>, all: readonly BackupInfo[]): BackupInfo[] {
  const ids = h.state.get<string[]>('chosen');
  return ids ? all.filter((b) => ids.includes(b.id)) : all.length === 1 ? [...all] : [];
}

export async function setPassword(h: Helper, id: string, password: string): Promise<void> {
  const b = backups(h).find((x) => x.id === id);
  if (!b) throw new Sorry('This backup is no longer on this computer.');
  if (!password) throw new Sorry('Type the backup password.');
  try {
    await checkPassword(b, password);
  } catch (err) {
    if (err instanceof WrongPassword) throw new Sorry(`This password doesn't open the backup of "${b.name}". It is the one you set in Apple Devices or iTunes under "Encrypt local backup", not the passcode of the iPhone.`);
    throw new Sorry(`The backup of "${b.name}" could not be opened. Make a new backup and try again.`);
  }
  try {
    await h.secrets.set(`password-${id}`, password);
  } catch (err) {
    if (!(err instanceof SecretsProblem)) throw err;
    h.log('secret-not-kept', faultOf(err));
    throw new Sorry('The protected store of this computer can\'t be opened now, so the password was not kept. Paste a new line from the web page of your archive in step 1, then type the password again.');
  }
  h.state.set(`done:${id}`, undefined);
  // The password opens the backup: what the last look said about it is no longer true.
  const { [id]: _gone, ...rest } = h.state.get<Record<string, string>>('wrong') ?? {};
  h.state.set('wrong', Object.keys(rest).length ? rest : undefined);
  h.log('password-kept');
}

/**
 * Where the messages are read from, and what is wrong there. `owner`: the same problems for the owner of the archive, who
 * gets them by e-mail whenever they change. So these stay the same from day to day as long as nothing has changed.
 */
function sourcesOf(h: Helper): { sources: Source[]; problems: string[]; owner: string[] } {
  const problems: string[] = [];
  const old: string[] = [];
  const stays: string[] = [];
  if (h.platform === 'darwin') {
    const named = h.state.get<string>('database');
    // Messages names its pictures from the home folder ("~/Library/Messages/Attachments/…"). A database that was named
    // by hand and lies in a "Library/Messages" of its own has its pictures beside it.
    const own = named && path.basename(path.dirname(named)) === 'Messages' && path.basename(path.dirname(path.dirname(named))) === 'Library' ? path.dirname(path.dirname(path.dirname(named))) : undefined;
    return { sources: [macSource(named ?? path.join(h.home, 'Library', 'Messages', 'chat.db'), own ?? h.home, { work: h.places.work, memoryMost: h.memoryMost, wait: h.busyWait })], problems, owner: problems };
  }
  const all = backups(h);
  // With one iPhone there is nothing to choose. The helper notes it all the same, so that it goes on with this iPhone
  // when the backup of a second one appears.
  if (all.length === 1 && h.state.get<string[]>('chosen') === undefined) {
    h.state.set('chosen', [all[0].id]);
    h.state.set('decided', [all[0].id]);
  }
  const mine = chosen(h, all);
  const decided = new Set(h.state.get<string[]>('decided') ?? h.state.get<string[]>('chosen') ?? []);
  if (!all.length) problems.push('No backup of an iPhone was found on this computer yet. Connect the iPhone by cable, open Apple Devices (or iTunes) and press Back Up Now.');
  else if (!mine.length && all.length > 1 && h.state.get<string[]>('chosen') === undefined) problems.push('This computer holds backups of more than one iPhone. Open Archive Suite Helper and choose which to keep.');
  else if (!mine.length) problems.push('No iPhone is chosen, so no message is kept. Open Archive Suite Helper and tick the iPhone whose messages belong in your archive.');
  // An iPhone the person has never been asked about: its messages are not kept, and that must not go unsaid.
  else for (const b of all) if (!mine.some((x) => x.id === b.id) && !decided.has(b.id)) problems.push(`This computer now holds a backup of "${b.name}" too. Its messages are not kept. Open Archive Suite Helper and choose whether to keep them.`);
  const sources: Source[] = [];
  for (const b of mine) {
    sources.push(backupSource(b, { work: h.places.work, memoryMost: h.memoryMost, password: () => secret(h, `password-${b.id}`) }));
    const age = b.date ? h.now() - b.date.getTime() : 0;
    // Apple's program decides when a backup runs. All the helper can do is say so.
    if (age < 2 * DAY) continue;
    const what = 'Connect the iPhone to this computer by cable, open Apple Devices (or iTunes) and press Back Up Now. The iPhone asks for its passcode.';
    old.push(`No new backup of "${b.name}" for ${days(age)}: the last one is from ${day(b.date!)}. ${what}`);
    stays.push(`The last backup of "${b.name}" is from ${day(b.date!)}. Messages since then are not in the archive. ${what}`);
  }
  return { sources, problems: [...problems, ...old], owner: [...problems, ...stays] };
}

/**
 * The person's choice of iPhones, made on the page. Every backup that was shown then counts as decided, ticked or not.
 * An iPhone whose backup is not on this computer just now, as on a drive that is unplugged, was not shown: it keeps
 * its tick.
 */
export function choose(h: Pick<Helper, 'state' | 'env' | 'platform'>, ids: readonly string[]): void {
  const all = backups(h).map((b) => b.id);
  h.state.together(() => {
    const absent = (list: readonly string[] | undefined): string[] => (list ?? []).filter((id) => !all.includes(id));
    h.state.set('chosen', [...ids.filter((id) => all.includes(id)), ...absent(h.state.get<string[]>('chosen'))]);
    h.state.set('decided', [...all, ...absent(h.state.get<string[]>('decided'))]);
  });
}

/** What the lock file says: which program runs, since when, and when it last said that it still does. */
interface Turn {
  readonly pid?: number;
  readonly at?: number;
  readonly beat?: number;
}
/** A run says this often that it still goes on. */
const BEAT = 30_000;
/**
 * A run that has said nothing for this long is taken for dead, even if a program with its number runs: the system
 * gives the number of a program that ended to a later one, which can be any program.
 */
const SILENT = 10 * 60_000;

/** True while the run that wrote the lock goes on, as far as can be told. */
function holds(t: Turn, now: number): boolean {
  let alive = false;
  try {
    if (t.pid) alive = process.kill(t.pid, 0);
  } catch (err) {
    alive = (err as NodeJS.ErrnoException).code === 'EPERM';
  }
  // A time that lies ahead was written by a wrong clock: such a note doesn't hold anybody back.
  const age = now - (t.at ?? 0);
  const quiet = now - (t.beat ?? t.at ?? 0);
  return alive && age >= 0 && age < 3 * 3_600_000 && quiet >= 0 && quiet < SILENT;
}
function turnOf(file: string): Turn | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Turn;
  } catch {
    // not there, or half written
    return undefined;
  }
}

/** One run at a time, also when the person presses "Look now" while the background job runs. */
function takeTurn(h: Helper): { beat(): void; done(): void } | undefined {
  const file = h.places.lock;
  const at = h.now();
  let mine = JSON.stringify({ pid: process.pid, at });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, mine, { flag: 'wx', mode: 0o600 });
      return {
        // Written beside the lock and then put in its place, so that nobody ever reads half of it.
        beat() {
          try {
            if (readFileSync(file, 'utf8') !== mine) return;
            const next = JSON.stringify({ pid: process.pid, at, beat: h.now() });
            writeFileSync(`${file}.new`, next, { mode: 0o600 });
            renameSync(`${file}.new`, file);
            mine = next;
          } catch {
            // The next beat tries again.
          }
        },
        done() {
          try {
            if (readFileSync(file, 'utf8') === mine) rmSync(file, { force: true });
          } catch {
            // gone already
          }
        },
      };
    } catch {
      const other = turnOf(file) ?? {};
      if (other.pid !== process.pid && holds(other, h.now())) return undefined;
      rmSync(file, { force: true });
    }
  }
  return undefined;
}

/** Messages the archive has confirmed, all in all: also those that still wait for a picture, and those whose words this helper can't read. */
export const keptOf = (h: Pick<Helper, 'state'>): number => h.state.sources().reduce((n, s) => n + h.state.count(s, 'ok') + h.state.count(s, 'wait') + h.state.count(s, 'blank'), 0);

export const statusOf = (h: Pick<Helper, 'state'>): Status | undefined => {
  const s = h.state.get<Status>('status');
  return s ? { ...s, toDo: s.toDo ?? [] } : undefined;
};
/** True while a run goes on. A lock that a run left behind when it died doesn't count. */
export const isRunning = (h: Pick<Helper, 'places' | 'now'>): boolean => {
  const t = turnOf(h.places.lock);
  return t !== undefined && holds(t, h.now());
};

/** A reminder on the screen, once a day at most, only for what the person has to do something about. */
async function remind(h: Helper, toDo: readonly string[]): Promise<void> {
  if (!toDo.length) {
    h.state.set('reminded', undefined);
    return;
  }
  if (h.now() - past(h.state.get<number>('reminded'), h.now()) < DAY) return;
  h.state.set('reminded', h.now());
  const more = toDo.length === 1 ? '' : ' There is more: open Archive Suite Helper.';
  await h.background.notify(whole(toDo[0], MOST_WORDS - more.length) + more).catch((err: unknown) => h.log('notice-failed', faultOf(err)));
}

/** Since when something has been going on without a break, noted under a name. Undefined ends it. */
function since(h: Helper, name: string, going: boolean): number | undefined {
  const start = going ? past(h.state.get<number>(name), h.now()) || h.now() : undefined;
  h.state.set(name, start);
  return start;
}

/**
 * One run: read, send, report, remind. Undefined if another run is going on, or if the helper was disconnected meanwhile.
 * When a line is pasted while the run goes on, the look that the page starts finds the lock taken and ends at once. So
 * this run looks once more by itself, for the new connection.
 */
export async function run(h: Helper): Promise<Status | undefined> {
  for (;;) {
    const link = linkOf(h);
    const turn = takeTurn(h);
    if (!turn) return undefined;
    const beat = setInterval(() => turn.beat(), h.beat ?? BEAT);
    beat.unref();
    let status: Status | undefined;
    try {
      status = await look(h, link);
    } finally {
      clearInterval(beat);
      turn.done();
    }
    if (linkOf(h) === link || !connectionOf(h)) return status;
  }
}

/** What a run does while it has its turn. `link`: the connection it is for. */
async function look(h: Helper, link: number): Promise<Status | undefined> {
  clearWork(h.places.work);
  const goesOn = (): boolean => linkOf(h) === link;
  const before = statusOf(h);
  const at = new Date(h.now()).toISOString();
  const save = (s: Omit<Status, 'at'>): Status => {
    const status = { at, ...s };
    // Not when the helper was connected anew meanwhile: what this run found is then no word about the new connection.
    h.state.together(() => (goesOn() ? h.state.set('status', status) : undefined));
    return status;
  };
  const asBefore = { stored: 0, waiting: before?.waiting ?? 0, lastItemAt: before?.lastItemAt, lastStoredAt: before?.lastStoredAt };

  const c = connectionOf(h);
  if (!c) {
    h.log('not-set-up');
    const lost = await notesLost(h);
    if (!goesOn()) return undefined;
    if (lost) {
      // With the notes went the address of the archive. The person hears of it once a day.
      const text = `The helper's notes on this computer were lost. Nothing is sent until it is connected again. ${NEW_KEY}`;
      const status = save({ ended: 'not-set-up', stored: 0, waiting: 0, problems: [text], toDo: [text] });
      await remind(h, status.toDo);
      return status;
    }
    return save({ ended: 'not-set-up', stored: 0, waiting: 0, problems: ['This computer isn\'t connected with an archive yet. Open Archive Suite Helper and paste the line from the web page.'], toDo: [] });
  }
  // A protected store that can't be opened any more (the account's password was reset, the files were moved to another
  // computer), or one that lost the key: nothing can be sent, and only a new line helps. The person is told.
  const key = await secret(h, 'key');
  // The person may have disconnected the computer or pasted a line while the store was asked.
  h.state.together(() => (goesOn() ? h.state.set('noKey', key ? undefined : true) : undefined));
  if (!goesOn()) {
    h.log('run-stopped');
    return undefined;
  }
  if (!key) {
    h.log('no-key');
    const text = `The key of this computer can't be read: ${h.platform === 'darwin' ? 'the keychain of this Mac' : 'Windows'} doesn't give it. Nothing is sent now. ${NEW_KEY}`;
    const status = save({ ...asBefore, ended: 'no-key', problems: [text], toDo: [text] });
    await remind(h, status.toDo);
    return status;
  }
  const archive = new Archive({ ...c, key }, { fetch: h.fetch });

  const found = sourcesOf(h);
  const { sources } = found;
  const problems = [...found.problems];
  const toDo = [...found.problems];
  /** What the report tells the owner of the archive: only what lasts, in words that don't change while nothing else does. */
  const owner = [...found.owner];
  const tell = (text: string, o: { readonly first?: boolean; readonly owner?: string } = {}): void => {
    if (o.first) {
      problems.unshift(text);
      toDo.unshift(text);
    } else {
      problems.push(text);
      toDo.push(text);
    }
    if (o.owner) owner.push(o.owner);
  };
  let r: PassResult | undefined;
  try {
    r = await pass({ state: h.state, archive, sources, log: h.log, now: h.now, budget: h.budget, version: VERSION, goesOn });
  } catch (err) {
    h.log('run-failed', faultOf(err));
  }
  // The person pasted another line or disconnected while this run went on. The notes are no longer this run's to
  // write: it says nothing, reports nothing and reminds of nothing.
  if (!goesOn()) {
    h.log('run-stopped');
    return undefined;
  }
  const ended: Status['ended'] = r?.ended ?? 'failed';

  // A run that ended early, or found a source busy, can't say how that source is. What was wrong there at the last
  // look is said again: else a paused connection or a long run would look as if a missing password had been typed.
  const lastLook = h.state.get<Record<string, string>>('wrong') ?? {};
  const wrong: Record<string, string> = {};
  for (const s of sources) {
    const line = !r || r.unknown.includes(s.id) ? lastLook[s.id] : r.wrong[s.id];
    if (line) wrong[s.id] = line;
  }
  h.state.set('wrong', Object.keys(wrong).length ? wrong : undefined);
  const again = sources.filter((s) => (!r || r.unknown.includes(s.id)) && wrong[s.id]).map((s) => wrong[s.id]);
  if (r) {
    problems.push(...r.problems);
    toDo.push(...r.toDo);
    // For the owner in an order that doesn't depend on how far this run got: the clock, the sources, single messages.
    const ofSources = new Set(Object.values(r.wrong));
    owner.push(...r.toDo.filter((p) => !ofSources.has(p)), ...sources.map((s) => wrong[s.id]).filter((p) => p !== undefined), ...r.lasting);
    // Whether the Mac lets the helper read Messages is known only after a run that got as far as trying.
    if (h.platform === 'darwin' && (r.ended === 'done' || r.ended === 'budget')) h.state.set('access', r.codes.includes('no-access') ? 'no' : r.codes.length ? h.state.get('access') : 'yes');
    // Messages that is busy for a moment is nothing to tell. Half an hour of it is.
    const busy = r.codes.includes('busy') ? (h.state.get<number>('busy') ?? 0) + 1 : 0;
    h.state.set('busy', busy || undefined);
    if (busy >= 6) problems.push('The Messages database of this Mac has been busy for a while. The helper keeps trying.');
  } else owner.push(...again);
  problems.push(...again);
  toDo.push(...again);
  // The key counts as refused until a run shows that the archive takes it again, or a new line is pasted.
  if (ended === 'not-connected') h.state.set('refusedKey', true);
  else if (ended === 'done' || ended === 'budget' || ended === 'paused') h.state.set('refusedKey', undefined);
  if (ended === 'not-connected') tell(`The archive doesn't take the key of this computer any more. ${NEW_KEY}`, { first: true });
  if (ended === 'paused') problems.push('This connection is paused on the web page of your archive. Nothing is sent until it is switched on again.');

  // What goes on for days is said to the person; what passes by itself only stands on the page.
  const offline = since(h, 'offlineSince', ended === 'offline');
  if (offline !== undefined && h.now() - offline >= 2 * DAY) tell(`The archive could not be reached for ${days(h.now() - offline)}. Is this computer online? Nothing is lost: the messages wait in Apple's own database.`);
  const trouble = since(h, 'troubleSince', ended === 'trouble');
  if (ended === 'trouble') problems.push('The archive answered with a fault at the last look. The helper tries again by itself.');
  const ask = 'Open its web page and see whether it works. If it doesn\'t, tell the person who set it up. Nothing is lost: the messages wait in Apple\'s own database.';
  if (trouble !== undefined && h.now() - trouble >= 2 * DAY) tell(`The archive has answered with a fault for ${days(h.now() - trouble)}. ${ask}`, { owner: `The archive has answered this computer with a fault for more than two days. ${ask}` });
  const failed = since(h, 'failedSince', ended === 'failed');
  if (ended === 'failed') problems.push('Something went wrong inside the helper. It tries again by itself.');
  const renew = 'Install the newest Archive Suite Helper over this one. Nothing is lost: the messages wait in Apple\'s own database.';
  if (failed !== undefined && h.now() - failed >= DAY) tell(`The helper has failed at every look for ${days(h.now() - failed)}. ${renew}`, { owner: `The helper on this computer has failed at every look for more than a day. ${renew}` });

  const status = save({
    ended,
    stored: r?.stored ?? 0,
    waiting: r ? r.waiting : asBefore.waiting,
    lastItemAt: r ? r.lastItemAt : asBefore.lastItemAt,
    lastStoredAt: r && r.stored > 0 ? at : before?.lastStoredAt,
    problems,
    toDo,
    ...(r?.notRead.length ? { notRead: true } : {}),
  });

  // The report: at least as often as the archive asks, and at once when what is wrong has changed. It is left out
  // only where it can't arrive: when no answer came from the archive at all, or the archive doesn't take the key.
  // The archive sends its problems on to the owner by e-mail. So it gets only what lasts: what passes by itself
  // within the day stands on the helper's own page.
  if (ended !== 'offline' && ended !== 'not-connected') {
    const told = [...new Set(owner)].slice(0, 10).map((p) => whole(p));
    const mark = createHash('sha256').update(JSON.stringify(told)).digest('hex').slice(0, 16);
    const last = h.state.get<{ at: number; mark: string }>('report');
    const every = Math.min(r?.settings?.reportHours ?? 12, 24) * 3_600_000;
    if (!last || h.now() - past(last.at, h.now()) >= every - 10 * 60_000 || last.mark !== mark) {
      try {
        // How many messages wait is not said when Apple's messages could not be read: the helper doesn't know it then.
        await archive.report({ version: VERSION, os: osName(), ...(status.notRead ? {} : { waiting: status.waiting }), lastItemAt: status.lastItemAt, problems: told });
        if (goesOn()) h.state.set('report', { at: h.now(), mark });
        h.log('reported', { problems: told.length });
      } catch (err) {
        h.log('report-failed', faultOf(err));
      }
    }
  }
  await remind(h, toDo);
  return status;
}
