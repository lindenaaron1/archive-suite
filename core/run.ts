/**
 * One look at one connection. Items are stored first, then the cursor moves: a run that breaks off anywhere is repeated
 * from the last saved place, and items that are there already aren't stored twice. So nothing is skipped. Webhook
 * requests that wait are worked off at the start of a run, in the order in which they came.
 */
import { keep, type Kept, type Origin } from './archive.js';
import { getConnection, PLACE_CHANGED, readCursor, saveCursor, signInOpen, type Connection, type Entry, type LastError, type Services } from './connections.js';
import { LATER, WITHOUT_IT } from './careful/sturdy.js';
import { isCursor, Problem, type Captured, type Connector, type Ctx, type Json, type TestResult } from './contract.js';
import { logError, makeCtx, plainError, triesOf, type PartProblem, type Remark } from './context.js';
import { dropHook, HOOK_TRIES, hookTried, hookWaits, readHook, unreadRequest, waitingHooks } from './hooks.js';
import { redact, TIME_UP } from './http.js';
import { randomId } from './ids.js';
import type { Way } from './item.js';
import { getSettings } from './settings.js';
import type { Change, Deps, Row } from './store/types.js';

/** Kept free at the end for storing what is on its way. */
const RESERVE = 45_000;
/** Items stored side by side. */
const SIDE_BY_SIDE = 4;
/** The owner is told after this many failures in a row. */
export const FAILURES_UNTIL_TOLD = 3;
/** So many webhook requests one after the other that the service has trouble with, then the rest waits for the next run. */
const HOOKS_IN_TROUBLE = 5;
/** So many runs in a row may end as "more" without getting anywhere, then it is a failure. */
const STUCK_UNTIL_FAILED = 3;

export interface RunResult {
  /** done: up to date. more: goes on at once. pause: the service asked for one. busy: another run is at work. */
  readonly state: 'done' | 'more' | 'pause' | 'failed' | 'busy' | 'off';
  readonly stored: number;
  readonly known: number;
  /** Items the service no longer had when they were to be copied. */
  readonly gone: number;
  /** Parts with a problem of their own, while the rest was copied. */
  readonly parts: number;
  /** The service itself was asked (`pull`), not only webhook requests worked off. */
  readonly asked: boolean;
}

export interface RunOptions {
  /** Started for webhook requests that wait. The service itself is asked only if that is due anyway, or a request asks for it. */
  readonly hooksOnly?: boolean;
}

const plus = (now: Date, ms: number) => new Date(now.getTime() + ms).toISOString();

export function originOf(entry: Entry, c: Pick<Connection, 'id' | 'name'>, way: Way): Origin {
  return { connector: entry.about.id, service: entry.about.service, connection: { id: c.id, name: c.name }, way };
}

/** What a run finds at a door. By e-mail it is what came with a journal report that is opened later. */
const WAYS: Readonly<Record<string, Way>> = { sftp: 'sftp', email: 'mail' };

/** Stores items side by side, versions of the same message one after the other. */
class Keeper {
  stored = 0;
  known = 0;
  gone = 0;
  private readonly running = new Set<Promise<void>>();
  private readonly bySource = new Map<string, Promise<void>>();
  private failed: unknown;

  /** Told each item that is in the archive. */
  onKept: (item: Captured, result: 'stored' | 'known') => void = () => undefined;
  /** Told the files that never came and were given up, so that the item could be kept. */
  onLost: (names: readonly string[]) => void = () => undefined;
  /** The connector looks after files in trouble itself, with a list in its saved place. */
  hasList: () => boolean = () => false;

  constructor(private readonly deps: Deps) {}

  async add(item: Captured, origin: Origin): Promise<void> {
    if (this.failed) throw this.failed;
    while (this.running.size >= SIDE_BY_SIDE) await Promise.race(this.running);
    if (this.failed) throw this.failed;
    const source = `${item.account}\u0000${item.sourceId}`;
    const before = this.bySource.get(source);
    const p = (before ?? Promise.resolve())
      .then(async () => {
        if (this.failed) return;
        const r = await this.keepOne(item, origin);
        if (r.result === 'stored') this.stored += 1;
        else if (r.result === 'gone') this.gone += 1;
        else if (r.result === 'known') this.known += 1;
        if (r.lost) this.onLost(r.lost);
        if (r.result === 'stored' || r.result === 'known') this.onKept(item, r.result);
      })
      .catch((err) => {
        this.failed ??= err;
      })
      .finally(() => {
        this.running.delete(p);
        if (this.bySource.get(source) === p) this.bySource.delete(source);
      });
    this.running.add(p);
    this.bySource.set(source, p);
  }

  /**
   * A file that broke off in the middle is noted by now as one that is tried again. The item is begun once more, and kept
   * without it. What was stored of it before is there already. An item that is nothing without the file is left for later.
   */
  private async keepOne(item: Captured, origin: Origin): Promise<Kept> {
    for (let files = item.attachments?.length ?? 0; ; files--) {
      try {
        return await keep(this.deps, origin, item, { givesUp: () => origin.way === 'connection' && !this.hasList() });
      } catch (err) {
        if (err instanceof Problem && err.more.code === LATER) return { result: 'incomplete', id: '', versionNumber: 0 };
        if (!(err instanceof Problem) || err.more.code !== WITHOUT_IT || files <= 0) throw err;
      }
    }
  }

  /** Storing an item failed. */
  get broke(): boolean {
    return this.failed !== undefined;
  }

  async all(): Promise<void> {
    while (this.running.size) await Promise.all(this.running);
    if (this.failed) throw this.failed;
  }

  /** What failed belongs to one webhook request that is set aside. The others go on. */
  async forget(): Promise<void> {
    while (this.running.size) await Promise.all(this.running);
    this.failed = undefined;
  }
}

const died = (file: string | undefined): string => `The last run stopped before it was finished and could not say why. Mostly it ran out of time or memory on something very large.${file ? ` The file it had begun last was "${file}".` : ''} It is tried again by itself.`;
/** So many names stand in a sentence, then only how many more there are. */
const NAMES = 10;
/** '"a.zip", "b.zip" and 3 more'. `n`: how many there are in all. */
const listed = (names: readonly string[], n = names.length): string => {
  const some = names.slice(0, NAMES).map((x) => `"${x.slice(0, 80)}"`);
  if (n > some.length) return `${some.join(', ')} and ${(n - some.length).toLocaleString('en-US')} more`;
  return some.length > 1 ? `${some.slice(0, -1).join(', ')} and ${some.at(-1)}` : some.join('');
};

type Unread = NonNullable<Connection['unread']>;
/** The files that were kept without being read since the last e-mail, with those of this run. */
function unreadNow(c: Connection, names: readonly string[]): Unread | undefined {
  const before = c.unread ?? { n: 0, names: [] };
  const more = [...new Set(names)].filter((x) => !before.names.includes(x));
  return before.n + more.length ? { n: before.n + more.length, names: [...before.names, ...more].slice(0, NAMES) } : undefined;
}
const unreadText = (u: Unread | undefined): string =>
  u ? `\n\nSince the last e-mail ${u.n === 1 ? 'one file was' : `${u.n.toLocaleString('en-US')} files were`} kept without being read into single messages: ${listed(u.names, u.n)}. In the archive ${u.n === 1 ? 'it stands as a file' : 'they stand as files'}. If you need the messages in ${u.n === 1 ? 'it' : 'them'}, bring ${u.n === 1 ? 'it' : 'them'} again smaller, repaired or unlocked.` : '';

/** Trouble that belongs to one request and not to the service: the request is set aside, the others go on. */
const ofTheRequest = (err: unknown): err is Problem => err instanceof Problem && (err.kind === 'format' || err.kind === 'signature');

const HOOK_PART = 'A message to the webhook';

interface HooksDone {
  readonly worked: number;
  readonly more: boolean;
  /** The service itself is asked right after: a request says so, or nothing but trouble came of all of them. */
  readonly lookSoon: boolean;
  readonly empty: boolean;
  /** Requests are left, and the first of them is worked on at this time. */
  readonly next?: string;
}

/**
 * Works off the webhook requests that wait. Each one is taken off the list only when its items are stored. One that the
 * service has trouble with stays and is tried again after a break, and the ones behind it go on: it may be a single
 * picture whose server is down. If nothing works at all, `pull` finds out whether it is the whole service; a connector
 * without `pull` fails as a whole then.
 */
async function workHooks(deps: Deps, entry: Entry, c: Connection, connector: Connector, ctx: Ctx, keeper: Keeper, secrets: ReadonlySet<string>): Promise<HooksDone> {
  const origin = originOf(entry, c, 'webhook');
  const out = { worked: 0, more: false, lookSoon: false, empty: false };
  const left = new Set<string>();
  const now = deps.now().toISOString();
  let next: string | undefined;
  const waitsUntil = (at: string) => (next = next === undefined || at < next ? at : next);
  let trouble: Problem | undefined;
  let inRow = 0;
  const tell = (w: string) => ctx.problemWith(HOOK_PART, new Problem('service', `It can't be copied at the moment, waits, and is tried again. ${w}`));
  rounds: for (;;) {
    const waiting = (await waitingHooks(deps, c.id, 25 + left.size)).filter((w) => !left.has(w.sk));
    if (!waiting.length) break;
    for (const w of waiting) {
      if (w.nextAt && w.nextAt > now) {
        left.add(w.sk);
        waitsUntil(w.nextAt);
        tell(w.why ?? '');
        continue;
      }
      if (inRow >= HOOKS_IN_TROUBLE) {
        waitsUntil(now);
        left.add(w.sk);
        break rounds;
      }
      if (ctx.timeLeft() < RESERVE) return { ...out, more: true };
      const request = await readHook(deps, w);
      if (request) {
        try {
          const r = await connector.receive!(ctx, request);
          const received = 'items' in r ? r : { items: r, lookSoon: false };
          for (const item of received.items) await keeper.add(item, origin);
          await keeper.all();
          if (received.lookSoon) out.lookSoon = true;
          inRow = 0;
        } catch (err) {
          await keeper.forget();
          if (err instanceof Problem && err.kind === 'gone') {
            // What the request spoke of no longer exists at the service.
            ctx.log('hook gone');
          } else if (ofTheRequest(err) || (!(err instanceof Problem) && (await hookTried(deps, w)) >= HOOK_TRIES)) {
            if (!(err instanceof Problem)) deps.log({ event: 'hook-error', connection: c.id, service: entry.about.id, ...logError(err) });
            const reason = err instanceof Problem ? err.message : 'The program stumbled over this message again and again.';
            await keeper.add(unreadRequest(c, w, request, reason, secrets), origin);
            await keeper.all();
            ctx.problemWith(HOOK_PART, new Problem('format', `It could not be read and is kept as it came. ${reason}`));
          } else if (err instanceof Problem && err.kind === 'limit') throw err;
          else if (err instanceof Problem) {
            const why = redact(err.message, secrets);
            waitsUntil(await hookWaits(deps, w, why));
            tell(why);
            trouble ??= err;
            inRow += 1;
            left.add(w.sk);
            continue;
          } else {
            // Written into the log there, with the place in the program.
            ctx.problemWith(HOOK_PART, err);
            waitsUntil(now);
            left.add(w.sk);
            continue;
          }
        }
      }
      await dropHook(deps, w);
      out.worked += 1;
    }
  }
  if (trouble && !out.worked) {
    if (!connector.pull) throw trouble;
    out.lookSoon = true;
  }
  return { ...out, empty: left.size === 0, ...(next ? { next } : {}) };
}

export async function runConnection(deps: Deps, services: Services, id: string, budgetMs: number, o: RunOptions = {}): Promise<RunResult> {
  const nothing = { stored: 0, known: 0, gone: 0, parts: 0, asked: false };
  let c = await getConnection(deps, id);
  const entry = c && services.get(c.service);
  if (!c || !entry?.connector || c.state !== 'on') return { state: 'off', ...nothing };
  const connector = entry.connector;
  const now = deps.now();
  const deadline = now.getTime() + budgetMs;

  // A turn that was taken and never given back: the last run died, out of time or memory, before it could write
  // anything down. It counts as a failure like any other, so the owner hears of it and the waits grow.
  if (c.runningUntil && c.runningUntil <= now.toISOString()) {
    if (!(await deps.table.change('CONNECTIONS', c.id, { remove: ['runningUntil', 'runBy'], when: { runningUntil: c.runningUntil }, mustExist: true }))) return { state: 'busy', ...nothing };
    deps.log({ event: 'capture-died', connection: c.id, service: entry.about.id });
    await recordFailure(deps, entry, c, new Problem('service', died(entry.about.type ? (await triesOf(deps, c.id)).at : undefined)), { scheduled: now.toISOString() });
    c = await getConnection(deps, id);
    if (!c || c.state !== 'on') return { state: 'off', ...nothing };
    if (c.nextRunAt > now.toISOString()) return { state: 'failed', ...nothing };
  }

  const turn = await takeTurn(deps, c, now, budgetMs);
  if (!turn) return { state: 'busy', ...nothing };

  // Started for webhooks only, and the usual look isn't due yet: then its time stays as it is.
  const wasDue = !o.hooksOnly || (!signInOpen(connector, c) && c.nextRunAt <= now.toISOString());
  const keeper = new Keeper(deps);
  let state: RunResult['state'] = 'done';
  let complete = c.complete === true;
  let every = 15 * 60_000;
  let waitUntil: string | undefined;
  let error: unknown;
  let secrets: ReadonlySet<string> = new Set();
  let parts: readonly PartProblem[] = [];
  let remarks: readonly Remark[] = [];
  let unread: readonly string[] = [];
  let pulled = false;
  let moved = false;
  let placed = false;
  let broken: () => Json | undefined = () => undefined;
  let placeKey = '';
  let hooks: HooksDone = { worked: 0, more: false, lookSoon: false, empty: !connector.receive };

  try {
    every = (c.everyMinutes ?? connector.everyMinutes ?? (await getSettings(deps)).everyMinutes) * 60_000;
    const made = await makeCtx(deps, { ...entry, connector }, c, deadline);
    const { ctx } = made;
    ({ secrets, parts, remarks, unread, broken, placeKey } = made);
    keeper.onKept = made.kept;
    keeper.hasList = () => made.broken() !== undefined;
    keeper.onLost = (names) => ctx.problemWith('Files that were given up', new Problem('gone', `Not asked for any more, because it couldn't be fetched for days: ${names.join(', ')}. The message it belongs to is in the archive, and says what is missing.`));
    if (connector.receive) {
      hooks = await workHooks(deps, entry, c, connector, ctx, keeper, secrets);
      if (hooks.more) state = 'more';
    }
    if (connector.pull && state === 'done' && (wasDue || hooks.lookSoon)) {
      pulled = true;
      const origin = originOf(entry, c, entry.about.type ? WAYS[c.values.door ?? entry.about.doors?.[0] ?? ''] ?? 'folder' : 'connection');
      const saved = await readCursor(deps, c.id, placeKey);
      if (saved?.changed) {
        deps.log({ event: 'place-changed', connection: c.id, service: entry.about.id });
        ctx.problemWith('The saved place', new Problem('setup', PLACE_CHANGED));
      }
      const before = JSON.stringify(saved?.cursor ?? null);
      let last: { done?: boolean } | undefined;
      for await (const x of connector.pull(ctx, saved?.cursor ?? null)) {
        if (!isCursor(x)) {
          await keeper.add(x, origin);
          continue;
        }
        // The items first, then the place: `cursor` is read only now.
        await keeper.all();
        if ((await saveCursor(deps, c.id, x.cursor, x.done === true, placeKey)) !== before) moved = true;
        placed = true;
        last = { done: x.done };
        if (!x.done && ctx.timeLeft() < RESERVE) {
          state = 'more';
          break;
        }
      }
      await keeper.all();
      if (state === 'done' && last && !last.done) state = 'more';
      if (state === 'done') complete = true;
    }
  } catch (err) {
    // What was on its way is finished first, so that it isn't fetched again.
    await keeper.all().catch(() => undefined);
    // Items beside it may be stored without a file by now. The list says so, or nobody would ask for the file again.
    if (pulled && keeper.broke) {
      try {
        const place = broken();
        if (place !== undefined) await saveCursor(deps, c.id, place, false, placeKey);
      } catch (e) {
        deps.log({ event: 'place-error', connection: c.id, service: entry.about.id, ...logError(e) });
      }
    }
    if (err instanceof Problem && err.kind === 'limit') {
      state = err.more.code === TIME_UP ? 'more' : 'pause';
      if (state === 'pause') waitUntil = (err.more.retryAt ?? new Date(deps.now().getTime() + every)).toISOString();
    } else {
      state = 'failed';
      error = err;
    }
  }

  // A run that isn't finished goes on at once. If it stored nothing and stands where it began, again and again, that
  // leads nowhere: it is a failure that is told, and the waits grow.
  const cutShort = state === 'more' && !moved && keeper.stored === 0 && hooks.worked === 0;
  const stuck = cutShort ? (c.stuck ?? 0) + 1 : 0;
  if (stuck >= STUCK_UNTIL_FAILED) {
    state = 'failed';
    error = placed
      ? new Problem('service', 'Several runs in a row copied nothing and ended where they began, so the copy doesn\'t get on. Mostly this is something at the service that fails each time. It is tried again by itself.')
      : new Problem('service', 'One step takes longer than a whole run, so the copy doesn\'t get on. Mostly this is one very large file, or a service that answers very slowly. It is tried again by itself.');
  }

  const looked = wasDue || pulled;
  let nextRunAt = looked ? plus(now, every) : c.nextRunAt;
  if (state === 'more' && looked) nextRunAt = deps.now().toISOString();
  if (waitUntil && waitUntil > nextRunAt) nextRunAt = waitUntil;

  const result: RunResult = { state, stored: keeper.stored, known: keeper.known, gone: keeper.gone, parts: state === 'failed' ? 0 : parts.length, asked: pulled };
  deps.log({ event: 'capture', connection: c.id, service: entry.about.id, ...result, hooks: hooks.worked, ms: deps.now().getTime() - now.getTime() });
  await finish(deps, entry, c, { turn, result, pulled, looked, complete, nextRunAt, waitUntil, error, secrets, parts, remarks, unread, stuck, fromHooks: hooks.worked > 0, hooksEmpty: hooks.empty && !hooks.more, hooksNext: hooks.next });
  if (keeper.stored > 0) await deps.starter.start({ do: 'index' });
  return result;
}

/** The number of the turn. Undefined: another run has it. */
async function takeTurn(deps: Deps, c: Connection, now: Date, budgetMs: number): Promise<string | undefined> {
  if (c.runningUntil && c.runningUntil > now.toISOString()) return undefined;
  const turn = randomId(8);
  const mine = await deps.table.change('CONNECTIONS', c.id, {
    set: { runningUntil: plus(now, budgetMs + 60_000), runBy: turn, lastRunAt: now.toISOString() },
    when: { runningUntil: c.runningUntil },
    mustExist: true,
  });
  return mine ? turn : undefined;
}

/**
 * Writes down how a run ended and gives its turn back. A run that took longer than it was given may have lost the turn
 * to another one. Then it only adds what it stored: how the connection is, the other one will say. False in that case.
 */
async function endTurn(deps: Deps, id: string, turn: string, change: Change): Promise<boolean> {
  if (await deps.table.change('CONNECTIONS', id, { ...change, remove: ['runningUntil', 'runBy', ...(change.remove ?? [])], when: { runBy: turn }, mustExist: true })) return true;
  if (change.add?.count) await deps.table.change('CONNECTIONS', id, { add: change.add, mustExist: true });
  deps.log({ event: 'capture-late', connection: id });
  return false;
}

interface Finish {
  readonly turn: string;
  readonly result: RunResult;
  /** The service itself was asked, not only webhooks worked off. */
  readonly pulled: boolean;
  /** The usual look was due or done, so the time of the next one is set. */
  readonly looked: boolean;
  readonly complete: boolean;
  readonly nextRunAt: string;
  readonly waitUntil?: string;
  readonly error?: unknown;
  readonly secrets: ReadonlySet<string>;
  readonly parts: readonly PartProblem[];
  readonly remarks: readonly Remark[];
  /** Files that were kept without being read. */
  readonly unread: readonly string[];
  readonly stuck: number;
  readonly fromHooks: boolean;
  /** No webhook request waits any more. */
  readonly hooksEmpty: boolean;
  /** Some wait, and nothing is to be done for them before this time. */
  readonly hooksNext?: string;
}

async function finish(deps: Deps, entry: Entry, c: Connection, f: Finish): Promise<void> {
  const now = deps.now().toISOString();
  const good = f.result.state !== 'failed';
  const fresh = f.result.stored > 0;
  // Only if no new request came in the meantime.
  if (f.hooksEmpty && c.hooksAt) await deps.table.change('CONNECTIONS', c.id, { remove: ['hooksAt'], when: { hooksAt: c.hooksAt }, mustExist: true });
  else if (f.hooksNext && c.hooksAt) await deps.table.change('CONNECTIONS', c.id, { set: { hooksAt: f.hooksNext }, when: { hooksAt: c.hooksAt }, mustExist: true });
  // Also when the run failed in the end: the saved place may say already that this was told.
  for (const [i, r] of f.remarks.entries()) {
    await deps.table.put({ pk: `ERR#${c.id}`, sk: `${now} ${i}`, at: now, kind: 'remark', message: redact(`${r.part}: ${r.text}`.slice(0, 700), f.secrets), expires: Math.floor(Date.parse(now) / 1000) + 90 * 86_400 } as Row);
  }
  let unread = unreadNow(c, f.unread);
  if (!good) {
    if (!(f.error instanceof Problem)) deps.log({ event: 'capture-error', connection: c.id, service: entry.about.id, ...logError(f.error) });
    await recordFailure(deps, entry, c, f.error, { turn: f.turn, secrets: f.secrets, stored: f.result.stored, scheduled: f.looked ? f.nextRunAt : undefined, stuck: f.stuck, unread });
    return;
  }

  // A run that only worked off webhooks says nothing about the parts that `pull` copies: what is written down about
  // them stays as it is.
  const stays = !f.pulled && c.partError && !c.partError.hooks ? c.partError : undefined;
  const part = f.parts.length && !stays ? partError(c, f, now) : undefined;
  const tellPart = part !== undefined && part.runs >= FAILURES_UNTIL_TOLD && c.told !== 'part' && c.told !== 'failing';
  const worksAgain = c.told === 'failing' || (c.told === 'quiet' && fresh) || (c.told === 'part' && !part && !stays);
  const mine = await endTurn(deps, c.id, f.turn, {
    set: {
      failures: 0,
      ...(f.pulled ? { complete: f.complete } : {}),
      ...(f.result.state === 'pause' ? {} : { lastGoodAt: now }),
      ...(f.waitUntil ? { waitUntil: f.waitUntil } : {}),
      ...(fresh ? { lastCopyAt: now } : {}),
      ...(fresh && !c.firstCopyAt ? { firstCopyAt: now } : {}),
      ...(f.fromHooks ? { lastFeedAt: now } : {}),
      ...(part ? { partError: part } : {}),
      ...(unread ? { unread } : {}),
      ...(f.stuck ? { stuck: f.stuck } : {}),
      ...(tellPart ? { told: 'part' } : {}),
    },
    add: { count: f.result.stored },
    remove: ['lastError', ...(f.waitUntil ? [] : ['waitUntil']), ...(f.stuck ? [] : ['stuck']), ...(part || stays ? [] : ['partError']), ...(worksAgain && !tellPart ? ['told'] : [])],
  });
  if (!mine) return;
  if (f.looked) await setNextRun(deps, c, f.nextRunAt);
  if (part && part.message !== c.partError?.message) {
    await deps.table.put({ pk: `ERR#${c.id}`, sk: now, at: now, kind: part.kind, message: part.message, expires: Math.floor(Date.parse(now) / 1000) + 90 * 86_400 } as Row);
  }
  if (worksAgain && (await tellWorksAgain(deps, entry, c, part ?? stays, unread))) unread = undefined;
  if (tellPart) {
    const sent = await tellOwner(deps, c, 'part', {
      subject: `Archive Suite: ${c.name} has a problem with one part`,
      text: `The connection "${c.name}" (${entry.about.service}) copies, but one part of it has had a problem for ${part.runs} looks in a row.\n\n${part.message}${unreadText(unread)}\n\nEverything else of this connection is copied as usual.\n\nOpen the connection: ${await deps.address()}/connections/${c.id}\n\nYou get one more e-mail when it works again.`,
    });
    if (sent) await toldUnread(deps, c, unread);
  }
}

/** An e-mail has named them. */
async function toldUnread(deps: Deps, c: Connection, unread: Unread | undefined): Promise<void> {
  if (unread) await deps.table.change('CONNECTIONS', c.id, { remove: ['unread'], mustExist: true });
}

/**
 * The time of the next look, unless somebody set one while the run was at work: a new key, "look now", or going on after
 * a pause. That one stays, so the next look comes at once and sees the change.
 */
async function setNextRun(deps: Deps, c: Connection, nextRunAt: string): Promise<void> {
  await deps.table.change('CONNECTIONS', c.id, { set: { nextRunAt }, when: { nextRunAt: c.nextRunAt }, mustExist: true });
}

/** What to write down about the parts in trouble after a run that copied the rest. */
function partError(c: Connection, f: Finish, at: string): NonNullable<Connection['partError']> {
  const first = f.parts[0];
  const others = f.parts.slice(1).map((p) => p.part);
  const message = redact(`${`${first.part}: ${first.message}`.slice(0, 700)}${others.length ? ` Also: ${listed(others)}.` : ''}`, f.secrets);
  return { at, kind: first.kind, message, part: first.part, runs: (c.partError?.runs ?? 0) + 1, ...(f.pulled ? {} : { hooks: true }) };
}

/** Writes down a failure and tells the owner after the third in a row. Also used by the doors, which have no turn: a run that is at work keeps its own. */
export async function recordFailure(deps: Deps, entry: Entry, c: Connection, err: unknown, o: { readonly turn?: string; readonly secrets?: ReadonlySet<string>; readonly stored?: number; readonly scheduled?: string; readonly stuck?: number; readonly unread?: Unread } = {}): Promise<void> {
  const at = deps.now().toISOString();
  const plain = plainError(err);
  const lastError: LastError = { at, kind: plain.kind, message: redact(plain.message, o.secrets ?? []) };
  const failures = (c.failures ?? 0) + 1;
  const change: Change = {
    set: {
      failures,
      lastError,
      ...(o.stored ? { lastCopyAt: at, ...(c.firstCopyAt ? {} : { firstCopyAt: at }) } : {}),
      ...(failures >= FAILURES_UNTIL_TOLD ? { told: 'failing' } : {}),
      ...(o.stuck ? { stuck: o.stuck } : {}),
      ...(o.unread ? { unread: o.unread } : {}),
    },
    add: { count: o.stored ?? 0 },
    remove: ['waitUntil', ...(o.stuck ? [] : ['stuck'])],
  };
  if (o.turn) {
    if (!(await endTurn(deps, c.id, o.turn, change))) return;
  } else await deps.table.change('CONNECTIONS', c.id, { ...change, mustExist: true });
  if (o.scheduled) await setNextRun(deps, c, later(o.scheduled, failures));
  await deps.table.put({ pk: `ERR#${c.id}`, sk: at, ...lastError, expires: Math.floor(Date.parse(at) / 1000) + 90 * 86_400 } as Row);
  if (failures >= FAILURES_UNTIL_TOLD && c.told !== 'failing') {
    await tellOwner(deps, c, 'failing', {
      subject: `Archive Suite: ${c.name} doesn't work`,
      text: `The connection "${c.name}" (${entry.about.service}) has failed ${failures} times in a row.\n\n${lastError.message}\n\nNothing is lost as long as the service still has the messages: when it works again, the archive goes on where it stopped.\n\nOpen the connection: ${await deps.address()}/connections/${c.id}\n\nYou get one more e-mail when it works again.`,
    });
  }
}

/**
 * Sends a notice that was written down as told. If it can't be sent, that is taken back, so the next look tells again:
 * one notice that got lost must not mean that the owner never hears of it. Gives true if it was sent.
 */
async function tellOwner(deps: Deps, c: Connection, told: NonNullable<Connection['told']>, message: { readonly subject: string; readonly text: string }): Promise<boolean> {
  try {
    await deps.notifier.tell(message);
    return true;
  } catch (err) {
    deps.log({ event: 'notice-not-sent', connection: c.id, ...logError(err) });
    await deps.table.change('CONNECTIONS', c.id, { remove: ['told'], when: { told }, mustExist: true }).catch(() => undefined);
    return false;
  }
}

/** The usual time, but later and later for a connection that keeps failing: at most six hours more. */
function later(scheduled: string, failures: number): string {
  const extra = failures <= FAILURES_UNTIL_TOLD ? 0 : Math.min(2 ** (failures - FAILURES_UNTIL_TOLD) * 15 * 60_000, 6 * 3_600_000);
  return new Date(Date.parse(scheduled) + extra).toISOString();
}

/** Gives true if it was sent. */
async function tellWorksAgain(deps: Deps, entry: Entry, c: Connection, part?: Connection['partError'], unread = c.unread): Promise<boolean> {
  // Good news that can't be sent holds nothing up: the page shows it. The files that weren't read stand in the next one.
  try {
    await deps.notifier.tell({
      subject: `Archive Suite: ${c.name} works again`,
      text: `The connection "${c.name}" (${entry.about.service}) works again. It went on where it had stopped.${part ? `\n\nOne part still has a problem. ${part.message}` : ''}${unreadText(unread)}\n\n${await deps.address()}/connections/${c.id}`,
    });
    await toldUnread(deps, c, unread);
    return true;
  } catch (err) {
    deps.log({ event: 'notice-not-sent', connection: c.id, ...logError(err) });
    return false;
  }
}

/** Items that came through a webhook, by mail or from a device: counts them and says "works again" where due. */
export async function countArrivals(deps: Deps, entry: Entry, c: Connection, stored: number): Promise<void> {
  const now = deps.now().toISOString();
  const again = c.told !== undefined && stored > 0;
  await deps.table.change('CONNECTIONS', c.id, {
    mustExist: true,
    set: { failures: 0, lastFeedAt: now, lastGoodAt: now, ...(stored ? { lastCopyAt: now, ...(c.firstCopyAt ? {} : { firstCopyAt: now }) } : {}) },
    add: { count: stored },
    remove: ['lastError', ...(again ? ['told'] : [])],
  });
  if (again) await tellWorksAgain(deps, entry, c);
}

/** Runs the connector's own test and turns whatever happens into a plain answer. */
export async function testConnection(deps: Deps, entry: Entry, c: Connection, budgetMs = 25_000): Promise<TestResult> {
  if (!entry.connector) return { ok: false, message: entry.about.reason ?? 'This service can\'t be connected.' };
  const { ctx, secrets } = await makeCtx(deps, { ...entry, connector: entry.connector }, c, deps.now().getTime() + budgetMs);
  try {
    const r = await entry.connector.test(ctx);
    return { ...r, message: redact(r.message, secrets), found: r.found?.slice(0, 50).map((s) => redact(s, secrets).slice(0, 200)) };
  } catch (err) {
    if (!(err instanceof Problem)) deps.log({ event: 'test-error', connection: c.id, ...logError(err) });
    const p = plainError(err);
    return { ok: false, message: err instanceof Problem && err.kind === 'limit' ? 'The service is busy at the moment. Try again in a few minutes.' : redact(p.message, secrets) };
  }
}

/** Tells the owner about a connection that brought nothing for the time set. Returns true if it did. */
export async function checkQuiet(deps: Deps, entry: Entry, c: Connection): Promise<boolean> {
  const connector: Connector | undefined = entry.connector;
  const days = c.quietDays ?? connector?.quietDays ?? (await getSettings(deps)).quietDays;
  if (c.state !== 'on' || c.told || days <= 0) return false;
  const since = Date.parse(c.lastCopyAt ?? c.createdAt);
  if (deps.now().getTime() - since < days * 86_400_000) return false;
  if (!(await deps.table.change('CONNECTIONS', c.id, { set: { told: 'quiet' }, when: { told: undefined }, mustExist: true }))) return false;
  return tellOwner(deps, c, 'quiet', {
    subject: `Archive Suite: nothing new from ${c.name} for ${days} days`,
    text: `The connection "${c.name}" (${entry.about.service}) hasn't brought anything new for ${days} days. If that is normal, you can set a longer time or switch this notice off. If not, press Test on the connection.\n\n${await deps.address()}/connections/${c.id}`,
  });
}

/** The connections that are due for a look now, longest waiting first. */
export function dueConnections(all: readonly Connection[], services: Services, now: Date): Array<{ connection: Connection; browser: boolean }> {
  const t = now.toISOString();
  // One that waits for its first sign-in has nothing to ask with.
  const ready = (c: Connection) => !signInOpen(services.get(c.service)?.connector, c);
  return all
    .filter((c) => c.state === 'on' && ready(c) && c.nextRunAt <= t && !(c.runningUntil && c.runningUntil > t) && services.get(c.service)?.connector?.pull)
    .sort((a, b) => (a.nextRunAt < b.nextRunAt ? -1 : 1))
    .map((c) => ({ connection: c, browser: services.get(c.service)!.connector!.needs?.includes('browser') === true }));
}
