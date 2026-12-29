/**
 * One run of the helper: finds what Apple's database holds that the archive doesn't have yet, sends it oldest first,
 * and notes only what the archive has confirmed. Whatever stops a run (no connection, the computer going to sleep, a
 * new backup, a database that is busy) loses nothing: the next run finds the same messages still without a note and
 * goes on there. One message that can't be read or that the archive can't take is set aside and tried again once a
 * day, so that the ones after it get their turn.
 */
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { FileGone, NoConnection, NotConnected, Refused, Stopped, Unwell, type Archive, type DeviceFile, type DeviceItem, type DeviceSettings, type FileAnswer, type ItemResult } from './archive.js';
import { faultOf, type Log } from './log.js';
import { isLeftOut, onlyDeletion, outWhenSent, Unreadable, type Draft, type FileRef, type Messages } from './messages.js';
import { isDamaged, past, type Flag, type Mark, type State } from './state.js';

export interface FileSource {
  readonly size: number;
  open(): Readable;
}
export interface OpenSource {
  readonly messages: Messages;
  /** A picture or file of a message. Undefined while the source doesn't hold it. */
  file(ref: FileRef): FileSource | undefined;
  /** True as soon as the source was replaced underneath, as by a new backup. */
  changed(): boolean;
  close(): void;
}
export interface Source {
  /** A short fixed name for the helper's notes. */
  readonly id: string;
  /** A fixed mark of the one phone the source is of. The archive so tells the phones of two people on one computer apart. */
  readonly phone?: string;
  /** Changes whenever the source may hold something new. */
  signature(): string;
  open(): Promise<OpenSource>;
  /**
   * What the person is told about this source: when its database turns out to be damaged, and when it could not be read
   * for a day, whatever kept it from being read. Each says what to do.
   */
  readonly says?: { readonly damaged: string; readonly notRead: string };
}
/** A source can't be read now. The sentence tells the person what to do, in plain words. */
export class SourceProblem extends Error {
  constructor(readonly code: string, sentence: string, readonly retry = true) {
    super(sentence);
  }
}
/** True if a fault says that the disk is full: the system's own word for it, or SQLite's number 13. */
export const noSpace = (err: unknown): boolean => (err as { code?: unknown } | undefined)?.code === 'ENOSPC' || (err as { errcode?: unknown } | undefined)?.errcode === 13;
export const NO_SPACE = 'The disk of this computer is full, so the helper can\'t read Apple\'s messages. Make some room on it.';
const DAMAGED = 'Apple\'s messages on this computer are damaged, so the helper can\'t read them. Restart this computer. If it stays so, install the newest Archive Suite Helper.';
const NOT_READ = 'The helper has not been able to read Apple\'s messages on this computer for more than a day. Restart this computer. If it stays so, install the newest Archive Suite Helper.';

export interface PassOptions {
  readonly state: State;
  readonly archive: Archive;
  readonly sources: readonly Source[];
  readonly log: Log;
  readonly now?: () => number;
  /** Milliseconds after which the run stops and leaves the rest for the next one. */
  readonly budget?: number;
  /** Messages looked at in one go. */
  readonly batch?: number;
  /** The version of the helper. A new one tries again what the one before could not read or send. */
  readonly version?: string;
  /** The most bytes of files in one request. */
  readonly mostFiles?: number;
  /**
   * False as soon as the helper is no longer connected as it was when the run began: the person pasted another line,
   * or disconnected. The run then ends before its next request and writes no further note.
   */
  readonly goesOn?: () => boolean;
}
export interface PassResult {
  /**
   * done: everything there was. offline: no answer came from the archive. trouble: the archive answered, but with a
   * fault. not-connected, paused, budget: why it stopped before the end. stopped: the helper was connected anew or
   * disconnected while the run went on.
   */
  readonly ended: 'done' | 'offline' | 'trouble' | 'not-connected' | 'paused' | 'budget' | 'stopped';
  readonly stored: number;
  readonly known: number;
  readonly leftOut: number;
  /** Messages the archive didn't take in this run. */
  readonly refused: number;
  /** Messages the helper could not read in this run. */
  readonly unread: number;
  /** Messages that still wait to be sent. */
  readonly waiting: number;
  /** Messages kept without one of their pictures, which wasn't on this computer. */
  readonly withoutFile: number;
  /** Messages that name nobody but the owner, and were not sent because a number is left out. */
  readonly lone: number;
  readonly lastItemAt?: string;
  readonly problems: readonly string[];
  /** Those of the problems that the person has to do something about. */
  readonly toDo: readonly string[];
  /** Those of the problems that say a message is not in the archive as it should be. They don't pass by themselves within a day. */
  readonly lasting: readonly string[];
  /** Why a source could not be read, as short fixed words. */
  readonly codes: readonly string[];
  /** What the person has to do about a source, by the source's name. One that is fine has no entry. */
  readonly wrong: Readonly<Record<string, string>>;
  /** The sources of which this run can't say how they are: it ended before it got to them, or they were busy. */
  readonly unknown: readonly string[];
  /** The sources this run tried to read and could not. How many of their messages wait is not known. */
  readonly notRead: readonly string[];
  readonly settings?: DeviceSettings;
}

const DAY = 86_400_000;
/** Files up to this size travel inside the request. */
const SMALL = 32 * 1024;
const LARGEST_FILE = 2 * 1024 ** 3;
/** A request stays well below what the archive's functions take. */
const MOST_REQUEST = 2_500_000;
/** The archive reads every file of a request before it answers, in a time that is limited. So the files of one request are limited too; a larger file goes alone. */
const MOST_FILES = 100 * 1024 ** 2;
/** After this long a message is no longer looked at again for a picture that never came. */
const GIVE_UP_FILE = 14 * DAY;
const AGAIN_FOR_FILES = 3_600_000;
/** So many looks have to fail, beside the day that has to pass, before the person hears that a source can't be read: the computer may have been off in between. */
const BAD_LOOKS = 3;
/** What could not be read or was not taken is tried again this often. */
const AGAIN_FLAGS: readonly Flag[] = ['refused', 'unread'];
/** A message without a conversation waits this long for one before it is sent as it is. */
const HOLD = 10 * 60_000;
/** After so many runs that the same message stopped, it is set aside. */
const STUCK = 5;
/** After so many runs in which the archive kept asking for a file of a message, or could not take it, the message is set aside. */
const FILE_TRIES = 3;
/** A message the archive is still at work on after this long is set aside too. */
const SLOW = DAY;
/** If the archive takes nothing in a run and fails on this many single messages, the fault is the archive's: the run ends. */
const MOST_ALONE = 3;

interface Todo {
  readonly rowid: number;
  readonly stamp: string;
  readonly prev?: Mark;
  /** The message waits for a picture, and nothing in the database changed: it is only worth sending if a file came. */
  readonly look?: boolean;
}
interface Ready {
  readonly todo: Todo;
  readonly items: DeviceItem[];
  readonly missing: number;
  readonly chat: boolean;
  readonly blank: boolean;
  /** The present state of the message is its deletion. */
  readonly gone: boolean;
}
/** What a run asks of the archive. */
type Door = Pick<Archive, 'settings' | 'items' | 'askForFiles' | 'upload'> & { readonly clockOff: number };

async function fingerprint(src: FileSource): Promise<{ sha256: string; size: number; data?: Buffer } | undefined> {
  const hash = createHash('sha256');
  const keep: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of src.open() as AsyncIterable<Buffer>) {
      hash.update(part);
      size += part.length;
      if (src.size <= SMALL) keep.push(part);
    }
  } catch {
    return undefined;
  }
  return { sha256: hash.digest('hex'), size, ...(size <= SMALL ? { data: Buffer.concat(keep) } : {}) };
}

/**
 * True if a fault while reading comes from the database or the disk and not from the message: "busy", "locked", an
 * input or output error. Such a fault says nothing about the message, so nothing is noted for it. SQLite's "damaged"
 * (11) for one row is a fault of that row: the rows around it can still be read.
 */
function storeFault(err: unknown): boolean {
  if (err instanceof Unreadable) return false;
  const e = err as { code?: unknown; errcode?: unknown; errno?: unknown; syscall?: unknown } | undefined;
  if (e?.errcode === 11) return false;
  if (typeof e?.errcode === 'number' || e?.code === 'ERR_SQLITE_ERROR' || e?.code === 'ERR_INVALID_STATE') return true;
  return typeof e?.code === 'string' && /^E[A-Z0-9]+$/.test(e.code) && (typeof e.errno === 'number' || typeof e.syscall === 'string');
}

/** Why a run ends when the archive doesn't do its part. Undefined for a fault that isn't the archive's. */
function endOf(err: unknown): 'not-connected' | 'offline' | 'trouble' | 'stopped' | undefined {
  if (err instanceof Stopped) return 'stopped';
  if (err instanceof NotConnected) return 'not-connected';
  if (err instanceof NoConnection) return 'offline';
  if (err instanceof Unwell || err instanceof Refused) return 'trouble';
  return undefined;
}
const whyOf = (err: unknown) => ({ ...faultOf(err), ...(err instanceof NoConnection ? { why: err.why } : {}) });

/**
 * The name of a state that came about by an edit. The archive tells the states of one message apart by such a name.
 * Its own name for a state is made from the words alone, so words that are edited back to what they were would be
 * taken for a state it has already. This one holds the time of the edit as well.
 */
const editVersion = (editAt: string, item: Pick<DeviceItem, 'text' | 'title'>, hashes: readonly string[]): string =>
  `edit-${createHash('sha256').update(JSON.stringify([editAt, item.text ?? null, item.title ?? null, hashes])).digest('hex').slice(0, 32)}`;

export async function pass(o: PassOptions): Promise<PassResult> {
  const { state, log } = o;
  const now = o.now ?? Date.now;
  const started = now();
  const budget = o.budget ?? 20 * 60_000;
  const count = { stored: 0, known: 0, leftOut: 0, refused: 0, unread: 0, waiting: 0, withoutFile: 0, lone: 0 };
  const problems: string[] = [];
  const toDo: string[] = [];
  const lasting: string[] = [];
  const codes: string[] = [];
  const notRead: string[] = [];
  let lastItemAt = state.get<string>('lastItemAt');
  let settings: DeviceSettings | undefined;

  // The helper can be connected anew, or disconnected, while a run goes on: by the person on the page, which is another
  // program. From then on the notes belong to another archive, or to none. So every note of a run is written through
  // `write`, which looks first whether the connection is still the one the run began with, and every request to the
  // archive goes through `archive`, which looks too.
  let gone = false;
  const mine = (): boolean => {
    if (!gone && o.goesOn && !o.goesOn()) gone = true;
    return !gone;
  };
  const write = (work: () => void): void => {
    if (!gone) state.together(() => (mine() ? work() : undefined));
  };
  const asking = <T>(request: () => Promise<T>): Promise<T> => (mine() ? request() : Promise.reject(new Stopped()));
  const archive: Door = {
    settings: () => asking(() => o.archive.settings()),
    items: (items) => asking(() => o.archive.items(items)),
    askForFiles: (files) => asking(() => o.archive.askForFiles(files)),
    upload: (to, size, data) => (mine() ? o.archive.upload(to, size, data) : (data.destroy(), Promise.reject(new Stopped()))),
    get clockOff() {
      return o.archive.clockOff;
    },
  };

  /** What waited at the end of the run before, for a run that doesn't get as far as counting. */
  const stillWaiting = (): number => o.sources.reduce((n, s) => n + (state.get<number>(`left:${s.id}`) ?? 0), 0);
  /** The sources of which this run knows how they are, and what is wrong with them. */
  const looked = new Set<string>();
  const wrong: Record<string, string> = {};
  /** Something is wrong with a source that the person has to do something about. */
  const say = (source: Source, text: string): void => {
    problems.push(text);
    toDo.push(text);
    looked.add(source.id);
    wrong[source.id] = text;
  };
  /**
   * A source could not be read at this look, and nothing was said to the person about it: Messages is busy, Apple's
   * program is writing the backup, the disk gave a fault. Each passes by itself, as a rule. Whatever it is, when no look
   * has got through for a day, and several have failed, the person is told. `quiet`: what stands on the helper's page until then.
   */
  const notReadNow = (source: Source, quiet?: string): void => {
    const before = state.get<{ since: number; looks: number }>(`bad:${source.id}`);
    const began = past(before?.since, now());
    const bad = began ? { since: began, looks: before!.looks + 1 } : { since: now(), looks: 1 };
    write(() => state.set(`bad:${source.id}`, bad));
    if (now() - bad.since >= DAY && bad.looks >= BAD_LOOKS) say(source, source.says?.notRead ?? NOT_READ);
    else if (quiet) problems.push(quiet);
  };
  const readAgain = (source: Source): void => {
    if (state.get(`bad:${source.id}`) !== undefined) write(() => state.set(`bad:${source.id}`, undefined));
  };
  const end = (how: PassResult['ended']): PassResult => {
    const ended = gone ? 'stopped' : how;
    // What is noted against single messages is true whether this run got to them or not. The person reads how many
    // they are. The owner of the archive gets a sentence without the number: it is sent on by e-mail whenever it
    // changes, and should not change with every message.
    const all = (flag: Flag) => o.sources.reduce((n, s) => n + state.count(s.id, flag), 0);
    const some = (n: number) => `${n} ${n === 1 ? 'message was' : 'messages were'}`;
    const lasts = (text: string, forOwner: string): void => {
      problems.push(text);
      lasting.push(forOwner);
    };
    const unread = all('unread');
    if (unread) lasts(`${some(unread)} in a state the helper could not read. It tries again once a day, and after each update of the helper.`, 'There are messages in a state the helper could not read. It tries again once a day, and after each update of the helper.');
    const refused = all('refused');
    if (refused) lasts(`${some(refused)} not taken by the archive. The helper sends ${refused === 1 ? 'it' : 'them'} again once a day.`, 'There are messages that the archive did not take. The helper sends them again once a day.');
    const blank = all('blank');
    if (blank)
      lasts(
        `${some(blank)} kept without ${blank === 1 ? 'its' : 'their'} words in plain form: this helper doesn't know the form they are written in. The record of each is in the archive as Apple wrote it. A newer helper reads ${blank === 1 ? 'it' : 'them'} again.`,
        'There are messages that were kept without their words in plain form: this helper doesn\'t know the form they are written in. The record of each is in the archive as Apple wrote it. A newer helper reads them again.',
      );
    const lone = all('lone');
    if (lone)
      lasts(
        `${some(lone)} not kept, because the helper can't tell who the other person is. Apple's messages name nobody for ${lone === 1 ? 'it' : 'them'}, and a number is or was left out of the archive.`,
        'There are messages that were not kept, because the helper can\'t tell who the other person is. Apple\'s messages name nobody for them, and a number is or was left out of the archive.',
      );
    const without = all('wait');
    if (without) problems.push(`${some(without)} kept without a picture or file that is not on this computer yet. The helper looks for it again.`);
    write(() => state.set('lastItemAt', lastItemAt));
    log('run-ended', { ended, ...count, seconds: Math.round((now() - started) / 1000) });
    return { ended, ...count, lastItemAt, problems: [...new Set(problems)], toDo: [...new Set(toDo)], lasting, codes, wrong, unknown: o.sources.map((s) => s.id).filter((id) => !looked.has(id)), notRead, settings };
  };

  // A newer helper may read what an older one could not, and may send what the archive didn't take from the older one.
  if (o.version !== undefined && state.get<string>('version') !== o.version) {
    write(() => {
      for (const s of new Set([...state.sources(), ...o.sources.map((x) => x.id)])) {
        if (state.forget(s, 'refused') + state.forget(s, 'unread') + state.forget(s, 'blank') > 0) state.set(`done:${s}`, undefined);
        state.set(`stuck:${s}`, undefined);
      }
      state.set('version', o.version);
    });
  }

  try {
    settings = await archive.settings();
  } catch (err) {
    log('archive-not-reached', whyOf(err));
    const why = endOf(err);
    if (!why) throw err;
    count.waiting = stillWaiting();
    return end(why);
  }
  if (Math.abs(archive.clockOff) > 300) {
    problems.push('The clock of this computer is wrong by more than five minutes. Set it right.');
    toDo.push(problems[0]);
  }

  // A number that is left out now, or no longer: the messages that were skipped for it are looked at again.
  const listMark = (s: DeviceSettings) => createHash('sha256').update(JSON.stringify([...s.leftOut.map((l) => l.number), ...s.archivedAgain.map((l) => `${l.number} from ${l.from}`)].sort())).digest('hex').slice(0, 16);
  let leftMark = listMark(settings);
  const newList = (): boolean => {
    if (state.get<string>('leftOut') === leftMark) return false;
    write(() => {
      for (const s of o.sources) {
        state.forget(s.id, 'left');
        state.forget(s.id, 'lone');
        state.set(`done:${s.id}`, undefined);
      }
      state.set('leftOut', leftMark);
    });
    return true;
  };
  newList();
  if (settings.paused) {
    count.waiting = stillWaiting();
    return end('paused');
  }

  let ended: PassResult['ended'] = 'done';
  /** Whether the archive took anything in this run. */
  let took = false;
  /** The archive took nothing from a source and failed on message after message. */
  let trouble = false;
  for (const source of o.sources) {
    if (!mine()) break;
    const signature = source.signature();
    const lookForFiles = state.count(source.id, 'wait') > 0 && now() - past(state.get<number>(`files:${source.id}`), now()) >= AGAIN_FOR_FILES;
    const again = state.due(source.id, AGAIN_FLAGS, now() - DAY, now()) > 0;
    if (state.get<string>(`done:${source.id}`) === signature && !lookForFiles && !again) {
      looked.add(source.id);
      continue;
    }

    let open: OpenSource;
    try {
      open = await source.open();
    } catch (err) {
      log('source-not-read', { source: source.id, ...(err instanceof SourceProblem ? { code: err.code } : faultOf(err)) });
      count.waiting += state.get<number>(`left:${source.id}`) ?? 0;
      notRead.push(source.id);
      if (err instanceof SourceProblem) codes.push(err.code);
      if (err instanceof SourceProblem && err.message) {
        say(source, err.message);
        readAgain(source);
      } else if (isDamaged(err)) {
        codes.push('damaged');
        say(source, source.says?.damaged ?? DAMAGED);
        readAgain(source);
      } else if (noSpace(err)) {
        codes.push('no-space');
        say(source, NO_SPACE);
        readAgain(source);
      }
      // A problem without a sentence is one that passes by itself, as a rule: how the source is stays unknown this time.
      else notReadNow(source, err instanceof SourceProblem ? undefined : 'Something went wrong while Apple\'s messages were read. The helper tries again by itself.');
      continue;
    }
    looked.add(source.id);

    let total = 0;
    let handled = 0;
    let whole = true;
    let settled = false;
    /** The list of what is to send was made: only then is it known how many messages wait. */
    let listed = false;
    /** What kept the source from being read to its end, if the database or the disk did. */
    let fault: 'none' | 'passing' | 'told' = 'none';
    const settle = (): void => {
      if (settled) return;
      settled = true;
      if (!listed) {
        count.waiting += state.get<number>(`left:${source.id}`) ?? 0;
        return;
      }
      const left = Math.max(0, total - handled);
      count.waiting += left;
      write(() => state.set(`left:${source.id}`, left));
    };
    /** Messages of this source on which the archive failed even when they were sent alone. */
    let alone = 0;
    try {
      const todo: Todo[] = [];
      {
        const at = now();
        const marks = state.marks(source.id);
        // Marks that say something is still open. Those of a message that is no longer in the database are taken away.
        const open_ = new Set<number>();
        for (const [rowid, m] of marks) if (m.flag !== 'ok' && m.flag !== 'left' && m.flag !== 'again') open_.add(rowid);
        const daily: Todo[] = [];
        for (const [rowid, stamp] of open.messages.stamps()) {
          const prev = marks.get(rowid);
          open_.delete(rowid);
          if (!prev || prev.stamp !== stamp || prev.flag === 'hold') todo.push({ rowid, stamp, prev });
          else if (prev.flag === 'wait' && lookForFiles) todo.push({ rowid, stamp, prev, look: true });
          else if (AGAIN_FLAGS.includes(prev.flag) && (prev.at > at || at - prev.at >= DAY)) daily.push({ rowid, stamp, prev });
        }
        // What is tried again once a day comes after what is new, so that it never holds a new message up.
        todo.push(...daily);
        if (open_.size) write(() => open_.forEach((rowid) => state.unmark(source.id, rowid)));
      }
      total = todo.length;
      listed = true;
      log('source-read', { source: source.id, toSend: todo.length });
      open.messages.fallback = state.get<string>(`own:${source.id}`);
      let stuck = state.get<{ rowid: number; times: number }>(`stuck:${source.id}`);
      const tries = state.get<Record<string, number>>(`tries:${source.id}`) ?? {};
      /** Since when the archive has not taken a message that it was asked for: it answered "later", or it took nothing at all. */
      const slow = state.get<Record<string, number>>(`slow:${source.id}`) ?? {};
      // Only a message that still has to be sent can be counted on: what was settled another way is forgotten here.
      const toSend = new Set(todo.map((t) => String(t.rowid)));
      for (const list of [tries, slow]) for (const key of Object.keys(list)) if (!toSend.has(key)) delete list[key];
      const batch = o.batch ?? 25;
      /** Notes what became of a message. Only inside `write`. What the archive had of it before stays noted if nothing new is said. */
      const note = (t: Todo, flag: Flag, more: { files?: number; chat?: boolean; gone?: boolean; at?: number } = {}): void => {
        state.mark(source.id, t.rowid, t.stamp, flag, more.at ?? now(), { files: more.files, chat: more.chat ?? t.prev?.chat, gone: more.gone ?? t.prev?.gone });
        handled += 1;
      };
      /** Since when a message has been waiting for a picture. */
      const waitingSince = (t: Todo): number => (t.prev?.flag === 'wait' && t.prev.at <= now() ? t.prev.at : now());

      for (let at = 0; at < todo.length; at += batch) {
        if (!mine()) {
          whole = false;
          break;
        }
        if (now() - started > budget) {
          ended = 'budget';
          whole = false;
          break;
        }
        if (open.changed()) {
          log('source-changed', { source: source.id });
          whole = false;
          break;
        }
        const ready: Ready[] = [];
        const places = new Map<string, FileSource>();
        let failed = false;

        for (const t of todo.slice(at, at + batch)) {
          let drafts: Draft[];
          try {
            drafts = open.messages.read(t.rowid);
            if (stuck?.rowid === t.rowid) {
              stuck = undefined;
              write(() => state.set(`stuck:${source.id}`, undefined));
            }
          } catch (err) {
            // A message that was set aside before is set aside again at its first fault: only a message that is new
            // can stand for the database as a whole, and stop the reading.
            const times = storeFault(err) && t.prev?.flag !== 'unread' ? (stuck?.rowid === t.rowid ? stuck.times + 1 : 1) : 0;
            log('message-not-read', { source: source.id, ...faultOf(err), ...(err instanceof Unreadable ? { why: err.code } : {}), ...(times ? { times } : {}) });
            if (times > 0 && times < STUCK) {
              // The database or the disk failed, not this message. Nothing is noted, and the reading stops here for
              // this run. Only if the same message stops several runs in a row is it set aside like one that can't be read.
              const next = (stuck = { rowid: t.rowid, times });
              write(() => state.set(`stuck:${source.id}`, next));
              failed = true;
              break;
            }
            if (times) stuck = undefined;
            write(() => {
              if (times) state.set(`stuck:${source.id}`, undefined);
              note(t, 'unread');
            });
            count.unread += 1;
            continue;
          }
          let present = drafts[drafts.length - 1];
          if (!present) {
            // The row went away since the list was made. There is nothing to keep and nothing to note.
            handled += 1;
            continue;
          }
          // A number that is archived again counts from that moment on. What the archive had before goes on all the same.
          const had = t.prev !== undefined && (['ok', 'wait', 'blank'].includes(t.prev.flag) || t.prev.chat === true || t.prev.gone === true);
          const numbers = outWhenSent(present.item, settings.leftOut.map((l) => l.number), had ? [] : settings.archivedAgain);
          if (t.prev?.flag === 'left') {
            // Once left out, a message stays left out, whatever becomes of its conversation. A conversation that was
            // deleted takes with it the only word on whom an own message went to: read by the rule, such a message
            // would look like one for nobody, and be sent. Only a change in the list of numbers has it read afresh.
            write(() => note(t, 'left'));
            count.leftOut += 1;
            continue;
          }
          /** The archive has the message: from a conversation it stood in, or as deleted. */
          const before = t.prev?.chat === true || t.prev?.gone === true;
          if (present.loose) {
            // A conversation can be written a moment after its message. Without it a message of a group looks like one
            // between two people, and an own message has nobody it went to: so it waits a little.
            const since = t.prev?.flag === 'hold' && t.prev.stamp === t.stamp && t.prev.at <= now() ? t.prev.at : now();
            if (now() - since < HOLD) {
              write(() => state.mark(source.id, t.rowid, t.stamp, 'hold', since, { chat: t.prev?.chat, gone: t.prev?.gone }));
              whole = false;
              continue;
            }
            // It stood in a conversation when the archive got it, and stands in none now.
            if (before) {
              drafts = open.messages.read(t.rowid, { unlinkedAt: new Date(since).toISOString() });
              present = drafts[drafts.length - 1];
              if (!present) {
                handled += 1;
                continue;
              }
            }
          }
          if (numbers.length && present.nobody) {
            // Nothing says who the other person is, so it could be one who is left out. While any number is left out,
            // no word of such a message is sent, and the person is told how many these are. Of one that the archive has
            // already, only the deletion is sent: its words may have been changed since.
            if (!before || present.item.kind !== 'deletion') {
              write(() => note(t, 'lone'));
              count.lone += 1;
              continue;
            }
            present = onlyDeletion(present);
            drafts = [present];
          }
          if (isLeftOut(present.item, numbers)) {
            write(() => note(t, 'left'));
            count.leftOut += 1;
            continue;
          }
          const chat = !present.loose;
          const kept = present;
          /** Nothing came for a message that waits for a picture: it stays as it is, until the helper gives up waiting. */
          const noFileCame = (): void => {
            if (now() - waitingSince(t) >= GIVE_UP_FILE) write(() => note(t, kept.blank ? 'blank' : 'ok', { chat }));
            else handled += 1;
          };
          // A note of an earlier helper doesn't say how many files were missing: then the message is sent once more.
          const missingBefore = t.prev?.files || Number.POSITIVE_INFINITY;
          if (t.look && present.files.filter((ref) => !open.file(ref)).length >= missingBefore) {
            noFileCame();
            continue;
          }
          // Only these notes can say that a message is there again: they had it as deleted.
          const back = t.prev?.gone === true && present.item.kind !== 'deletion';
          const items: DeviceItem[] = [];
          const found = new Map<string, FileSource>();
          let missing = 0;
          for (const d of drafts) {
            const files: DeviceFile[] = [];
            let without = 0;
            for (const ref of d.files) {
              const src = open.file(ref);
              const print = src && src.size <= LARGEST_FILE ? await fingerprint(src) : undefined;
              if (!src || !print) {
                without += 1;
                continue;
              }
              files.push({ name: ref.name, ...(ref.type ? { type: ref.type } : {}), sha256: print.sha256, size: print.size, ...(print.data ? { data: print.data.toString('base64') } : {}) });
              if (!print.data) found.set(print.sha256, { size: print.size, open: () => src.open() });
            }
            missing += without;
            const version = d.editAt ? editVersion(d.editAt, d.item, files.map((f) => f.sha256 ?? '')) : undefined;
            items.push({ ...d.item, ...(source.phone ? { phone: source.phone } : {}), ...(version ? { version } : {}), ...(back ? { backAgain: true } : {}), ...(files.length ? { files } : {}), ...(without ? { extra: { ...d.item.extra, filesNotThere: without } } : {}) });
          }
          if (t.look && missing >= missingBefore) {
            noFileCame();
            continue;
          }
          if (t.prev?.flag === 'wait' && missing < missingBefore && Number.isFinite(missingBefore)) {
            // The archive will see a new state of this message. It should say why: a file came, nobody edited anything.
            const last = items[items.length - 1];
            items[items.length - 1] = { ...last, extra: { ...last.extra, fileCameLater: true } };
          }
          for (const [hash, src] of found) places.set(hash, src);
          ready.push({ todo: t, items, missing, chat, blank: present.blank === true, gone: present.item.kind === 'deletion' });
        }

        let sent: Sent | undefined;
        try {
          sent = await send(archive, ready, places, log, { mostFiles: o.mostFiles ?? MOST_FILES, mayFail: took ? Number.POSITIVE_INFINITY : MOST_ALONE - alone });
        } catch (err) {
          log('not-sent', { source: source.id, ...whyOf(err) });
          const why = endOf(err);
          if (!why) throw err;
          ended = why;
          whole = false;
          break;
        }
        if (sent.settings) {
          settings = sent.settings;
          leftMark = listMark(settings);
        }
        const answers = sent;
        /** Messages of this request that the archive was asked for and that got no note. */
        let unsettled = 0;
        write(() => {
          for (const r of ready) {
            const t = r.todo;
            const key = String(t.rowid);
            const aside = (): void => {
              delete tries[key];
              delete slow[key];
              note(t, 'refused');
              count.refused += 1;
            };
            if (answers.alone.has(t.rowid)) {
              aside();
              continue;
            }
            // The states of a message go one after the other, so the answers may end before the states do.
            const given = answers.results.get(t.rowid) ?? [];
            const results = r.items.map((_, n) => given[n]).filter((x): x is ItemResult => x !== undefined);
            if (results.some((x) => x.result === 'refused')) {
              took = true;
              aside();
              continue;
            }
            if (results.some((x) => x.result === 'files-missing' || x.result === 'failed')) {
              // The archive asks for a file that it was just given, or could not take this one message now.
              if (t.prev?.flag === 'refused') {
                // It was set aside before, and this was its daily try: it is set aside again at once.
                aside();
              } else if (!answers.stopped) {
                // The next run tries again. After some runs the message is set aside, so that it is not sent for ever.
                tries[key] = (tries[key] ?? 0) + 1;
                if (tries[key] >= FILE_TRIES) aside();
                else {
                  whole = false;
                  unsettled += 1;
                }
              } else {
                // The archive took nothing at all, so its answer says nothing about this message. But a message that
                // gets this answer for a day is set aside too: else a few such messages would hold up every later look.
                const since = past(slow[key], now()) || now();
                if (now() - since >= SLOW) aside();
                else {
                  slow[key] = since;
                  whole = false;
                  unsettled += 1;
                }
              }
              continue;
            }
            if (results.some((x) => x.result === 'later')) {
              // The archive is at work on it, as on a long film. Nothing is wrong: the next run asks again.
              delete tries[key];
              took = true;
              const since = past(slow[key], now()) || now();
              if (now() - since >= SLOW) aside();
              else {
                slow[key] = since;
                whole = false;
              }
              continue;
            }
            // No answer for it, or not for all of its states: it gets no note and is sent again at the next run.
            if (results.length !== r.items.length) {
              whole = false;
              unsettled += 1;
              continue;
            }
            delete tries[key];
            delete slow[key];
            took = true;
            const out = results.every((x) => x.result === 'left-out');
            if (out) {
              note(t, 'left');
              count.leftOut += 1;
              continue;
            }
            // A deletion waits for no picture: the archive has the picture from the time before, or it never came.
            const lacks = r.missing > 0 && !r.gone;
            const since = waitingSince(t);
            if (lacks && now() - since < GIVE_UP_FILE) note(t, 'wait', { files: r.missing, chat: r.chat, gone: r.gone, at: since });
            else note(t, r.blank ? 'blank' : 'ok', { chat: r.chat, gone: r.gone });
            if (results.some((x) => x.result === 'stored')) count.stored += 1;
            else count.known += 1;
            if (lacks) count.withoutFile += 1;
            const sentAt = r.items[r.items.length - 1].sentAt;
            if (sentAt && (!lastItemAt || sentAt > lastItemAt) && Date.parse(sentAt) <= now() + DAY) lastItemAt = sentAt;
          }
          state.set(`tries:${source.id}`, Object.keys(tries).length ? tries : undefined);
          state.set(`slow:${source.id}`, Object.keys(slow).length ? slow : undefined);
        });
        if (gone) {
          whole = false;
          break;
        }
        if (failed) {
          whole = false;
          fault = 'passing';
          break;
        }
        alone += answers.alone.size;
        // The archive took nothing, and not one of several messages even alone: the fault is not in the messages. This
        // source is left for the next look. The sources after it are still read, each with tries of its own.
        if (answers.stopped && unsettled > 0) {
          trouble = true;
          whole = false;
          break;
        }
        // The list of numbers changed in the middle: this source is looked through once more next time.
        if (newList()) whole = false;
        if (settings.paused) {
          ended = 'paused';
          whole = false;
          break;
        }
      }
      settle();
      const own = open.messages.fallback;
      const done = whole && !open.changed();
      write(() => {
        if (own !== undefined) state.set(`own:${source.id}`, own);
        // A message that waits for a picture is looked at again an hour later, not at every run.
        if (lookForFiles || (state.count(source.id, 'wait') > 0 && state.get<number>(`files:${source.id}`) === undefined)) state.set(`files:${source.id}`, now());
        if (state.count(source.id, 'wait') === 0) state.set(`files:${source.id}`, undefined);
        // Only a source that was read to its end, and that nobody changed meanwhile, is done until it changes again.
        if (done) state.set(`done:${source.id}`, signature);
      });
    } catch (err) {
      // Apple's database is busy or changed its form: nothing was noted that isn't true, and the next run tries again.
      log('source-failed', { source: source.id, ...faultOf(err) });
      settle();
      if (isDamaged(err)) {
        // SQLite itself says that the file is damaged. That doesn't pass by itself: the person is told at once.
        codes.push('damaged');
        say(source, source.says?.damaged ?? DAMAGED);
        fault = 'told';
      } else if (noSpace(err)) {
        codes.push('no-space');
        say(source, NO_SPACE);
        fault = 'told';
      } else fault = 'passing';
    } finally {
      open.close();
    }
    if (fault !== 'none') notRead.push(source.id);
    if (fault === 'passing') notReadNow(source, 'Apple\'s messages could not be read to the end this time. The helper tries again by itself.');
    else readAgain(source);
    if (ended !== 'done') break;
  }
  // A source that the archive took nothing from is no fault of the archive if it took something from another one.
  return end(ended === 'done' && trouble && !took ? 'trouble' : ended);
}

interface Sent {
  /** The archive's last answer for each item of a message, in the order of its items. A place without an answer is empty. */
  readonly results: Map<number, Array<ItemResult | undefined>>;
  /** Messages on which the archive failed even when they were sent alone. */
  readonly alone: Set<number>;
  /** True if the sending was given up, because the archive took nothing and failed on message after message. */
  readonly stopped: boolean;
  readonly settings?: DeviceSettings;
}

/**
 * Sends the items of some messages. The archive is asked first: it names the files it wants, and only those are sent.
 * What it has already costs no upload.
 */
async function send(archive: Door, ready: readonly Ready[], places: ReadonlyMap<string, FileSource>, log: Log, limits: { readonly mostFiles: number; readonly mayFail: number }): Promise<Sent> {
  const results = new Map<number, Array<ItemResult | undefined>>();
  const alone = new Set<number>();
  let settings: DeviceSettings | undefined;
  let asked = false;
  let taken = false;
  /** Items for which the archive said that it could not take them now. */
  let failed = 0;
  const stopped = (): boolean => !taken && alone.size + failed >= limits.mayFail;
  /** After a fault: is it in what was just sent, or is the archive as a whole not well? One small question tells. It throws if the archive is not well. */
  const well = async (): Promise<void> => {
    asked = true;
    settings = await archive.settings();
  };

  const upload = async (hashes: readonly string[]): Promise<void> => {
    const wanted = [...new Set(hashes)].filter((h) => places.has(h));
    for (let at = 0; at < wanted.length; at += 100) {
      const answers: FileAnswer[] = await archive.askForFiles(wanted.slice(at, at + 100).map((sha256) => ({ sha256, size: places.get(sha256)!.size })));
      for (const a of answers) {
        const src = places.get(a.sha256);
        if (a.have || !a.url || !src) continue;
        try {
          await archive.upload(a, src.size, src.open());
        } catch (err) {
          // The file was changed or taken away since it was measured, or it didn't get through although the archive
          // is there. Its message is asked for again by the archive and waits; the other messages go on.
          if (!(err instanceof FileGone)) {
            if (!endOf(err) || err instanceof NotConnected || err instanceof Stopped) throw err;
            await well();
          }
          log(err instanceof FileGone ? 'file-gone' : 'file-not-sent', err instanceof FileGone ? {} : whyOf(err));
        }
      }
    }
  };

  // One message can have several states: as it was written, as it was edited, that it was deleted. The archive keeps
  // them in the order in which they reach it. So the states of a message go one after the other, each in a request of
  // its own, and the next one only when the archive has the one before it.
  type Entry = { rowid: number; place: number; item: DeviceItem; size: number; files: number };
  const states = new Map<number, Entry[]>();
  for (const r of ready) {
    states.set(
      r.todo.rowid,
      r.items.map((whole, place) => {
        let item = whole;
        let size = Buffer.byteLength(JSON.stringify(item));
        if (size > MOST_REQUEST && item.original !== undefined) {
          // Too large with the whole record: the archive then makes the record from the fields.
          const { original: _original, ...rest } = item;
          item = rest;
          size = Buffer.byteLength(JSON.stringify(item));
        }
        return { rowid: r.todo.rowid, place, item, size, files: (item.files ?? []).reduce((n, f) => n + (f.size ?? 0), 0) };
      }),
    );
  }
  const answered = (e: Entry, result: ItemResult): void => {
    const list = results.get(e.rowid) ?? [];
    list[e.place] = result;
    results.set(e.rowid, list);
  };
  /** True if the archive has this state, or leaves it out as it will the ones after it. */
  const settled = (e: Entry): boolean => {
    const result = results.get(e.rowid)?.[e.place]?.result;
    return result === 'stored' || result === 'known' || result === 'left-out';
  };
  /** Items the archive is at work on, or had no time left for. They are asked again with the next request. */
  let later: Entry[] = [];
  const ask = async (all: readonly Entry[], uploads: number): Promise<void> => {
    const list = all.filter((e) => !alone.has(e.rowid));
    if (!list.length || stopped()) return;
    if (list.length === 1 && list[0].size > MOST_REQUEST) {
      alone.add(list[0].rowid);
      return;
    }
    let answer: { results: ItemResult[]; settings: DeviceSettings };
    try {
      answer = await archive.items(list.map((e) => e.item));
    } catch (err) {
      // The archive refused the request, failed on it, or took too long over it. Something in it may be more than the
      // archive can take: the request is halved until the one message is found, and the others get through.
      const here = err instanceof Refused || (err instanceof Unwell && !err.later) || (err instanceof NoConnection && err.timedOut);
      if (!here) throw err;
      log('items-not-taken', { items: list.length, ...whyOf(err) });
      if (!(err instanceof Refused) && (!asked || list.length === 1)) await well();
      if (list.length === 1) {
        alone.add(list[0].rowid);
        return;
      }
      const cut = list.length >> 1;
      await ask(list.slice(0, cut), uploads);
      await ask(list.slice(cut), uploads);
      return;
    }
    settings = answer.settings ?? settings;
    const lacking: Entry[] = [];
    const missing: string[] = [];
    list.forEach((e, n) => {
      const result = answer.results[n];
      // Without an answer of its own a message gets no note.
      if (!result) return;
      answered(e, result);
      if (result.result === 'files-missing') {
        lacking.push(e);
        missing.push(...(result.missing ?? []));
      } else if (result.result === 'failed') failed += 1;
      else {
        taken = true;
        if (result.result === 'later') later.push(e);
      }
    });
    if (!lacking.length) return;
    // The archive has named the files it wants. They are sent and their messages asked again, as long as each round
    // gets some of them through. A file that didn't arrive whole is sent a second time, and then left for the next run.
    if (uploads < 2 || lacking.length < list.length) {
      await upload(missing);
      await ask(lacking, uploads + 1);
    }
  };
  /** Requests of a size the archive takes. */
  const inGroups = async (list: readonly Entry[]): Promise<void> => {
    let group: Entry[] = [];
    let size = 0;
    let files = 0;
    for (const e of list) {
      if (group.length && (group.length >= 100 || size + e.size > MOST_REQUEST || files + e.files > limits.mostFiles)) {
        await ask(group, 0);
        group = [];
        size = 0;
        files = 0;
      }
      group.push(e);
      size += e.size;
      files += e.files;
    }
    await ask(group, 0);
  };
  let round = [...states.values()].map((list) => list[0]);
  while (round.length && !stopped()) {
    await inGroups(round);
    // "Later" is asked again at once, as long as that gets some of them through: the archive may only have had no
    // time left in the request before. What it is still at work on then is asked again by the next run.
    while (later.length && !stopped()) {
      const again = later;
      later = [];
      await inGroups(again);
      if (later.length >= again.length) break;
    }
    later = [];
    round = round.flatMap((e) => {
      const next = settled(e) && !alone.has(e.rowid) ? states.get(e.rowid)![e.place + 1] : undefined;
      return next ? [next] : [];
    });
  }
  return { results, alone, stopped: stopped(), settings };
}
