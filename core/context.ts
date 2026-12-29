/** Makes what a connector gets to work with. */
import { isSecret, Problem, type Captured, type Connector, type Ctx, type Json } from './contract.js';
import { isKnown, isStored } from './archive.js';
import { notTogether, readSecrets, withSecrets, writeSecrets, type Connection, type Entry, type KeptSecrets } from './connections.js';
import { createHttp } from './http.js';
import type { FeedParts, SeenFiles } from './feeds.js';
import { sha256 } from './ids.js';
import { getSettings } from './settings.js';
import { named, storedFile } from './stored-file.js';
import type { InFile } from './readers/_reader.js';
import type { Deps, Row } from './store/types.js';
import type { KeptTries } from './tries.js';

/** What is no fault, but good to know. */
export interface Remark {
  readonly part: string;
  readonly text: string;
}
/** Trouble with one part of a connection, as the connector told it with `ctx.problemWith`. */
export interface PartProblem {
  readonly part: string;
  readonly kind: Problem['kind'] | 'program';
  readonly message: string;
}

export interface MadeCtx {
  readonly ctx: Ctx;
  /** Values that must not get into an error or a log. */
  readonly secrets: ReadonlySet<string>;
  /** Fills while the connector works. */
  readonly parts: readonly PartProblem[];
  /** What the connector told with `ctx.remark`. Fills like `parts`. */
  readonly remarks: readonly Remark[];
  /** Files that were kept in this run without being read. Fills like `parts`. */
  readonly unread: readonly string[];
  /** The place the connector wants saved when storing an item broke the run off. */
  broken(): Json | undefined;
  /** Tells the connector that an item is in the archive. */
  kept(item: Captured, result: 'stored' | 'known'): void;
  /** Only with `orWithoutKeys`: the settings were changed outside the page, so the connector got no key. */
  readonly changed?: Problem;
  /** For the seal of the saved place. Empty: this connector needs no keys, so its place decides about none. */
  readonly placeKey: string;
}

/**
 * A connector that opens pages in a browser and has nothing secret: no secret field, no sign-in, no webhook. In AWS its
 * function has no right to the secret store at all, for the browser runs what strangers wrote. So nothing is asked there.
 */
export const needsNoKeys = (c: Connector): boolean => c.needs?.includes('browser') === true && !c.fields.some(isSecret) && !c.signIn && !c.receive;

/** Names inside a kept JSON text whose value opens something. Others may be names or numbers of people, which belong into the archive. */
const OPENS = /token|secret|pass|key|refresh|access|proof|cred/i;

/** What must not get into an error or a log of a kept value: the whole text, and what opens something inside it if it is JSON, such as a finished sign-in. */
export function secretsIn(value: string): string[] {
  const out = [value];
  const look = (v: unknown, name = ''): void => {
    if (typeof v === 'string') {
      if (OPENS.test(name) && !/^https?:\/\//.test(v)) out.push(v);
    } else if (Array.isArray(v)) for (const x of v) look(x, name);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) look(x, k);
  };
  if (/^\s*[[{]/.test(value)) {
    try {
      look(JSON.parse(value));
    } catch {
      // No JSON after all.
    }
  }
  return out.filter((s) => s.length >= 6);
}

const NO_KEYS: KeptSecrets = { fields: {}, keep: {}, webhookKey: '', boundTo: '', placeKey: '' };

/**
 * Throws if the settings of the connection aren't the ones its keys were given for: no key leaves then. `orWithoutKeys`:
 * go on all the same, without any key. That is for a mail, which somebody else brings and nobody sends twice.
 */
export async function makeCtx(deps: Deps, entry: Entry & { readonly connector: Connector }, row: Connection, deadline: number, o: { readonly orWithoutKeys?: boolean } = {}): Promise<MadeCtx> {
  const open = needsNoKeys(entry.connector);
  const { c, kept: own, changed } = open ? { c: row, kept: NO_KEYS, changed: undefined } : await withSecrets(deps, row, entry.connector);
  if (changed && !o.orWithoutKeys) throw changed;
  const keyless = open || changed !== undefined;
  const kept = changed ? NO_KEYS : own;
  const values: Record<string, string> = { ...c.values, ...kept.fields };
  const secrets = new Set([...Object.values(kept.fields), ...Object.values(kept.keep), kept.webhookKey].flatMap(secretsIn));
  const hide = (value: string): void => {
    for (const s of secretsIn(value)) secrets.add(s);
  };
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeLeft = () => deadline - deps.now().getTime();
  const address = await deps.address();
  const known = new Set(entry.connector.fields.map((f) => f.id));
  const field = (id: string): string => {
    if (!known.has(id)) throw new Error(`The connector ${entry.connector.id} asks for a field it doesn't have: ${id}`);
    return (values[id] ?? '').trim();
  };
  const keep: Record<string, string> = { ...kept.keep };
  const parts: PartProblem[] = [];
  const remarks: Remark[] = [];
  const unread: string[] = [];
  let broken: (() => Json) | undefined;
  let onKept: ((item: Captured, result: 'stored' | 'known') => void) | undefined;
  const ctx: Ctx = {
    connection: { id: c.id, name: c.name },
    field,
    list: (id) => field(id).split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean),
    http: createHttp({ fetch: deps.fetch, wait, now: () => deps.now().getTime(), timeLeft, reserve: timeLeft() > 5 * 60_000 ? 20_000 : 2000, secrets, allowLocal: deps.allowLocal === true && entry.about.demo === true }),
    now: deps.now,
    wait,
    timeLeft,
    since: c.since,
    keep: {
      get: async (name) => keep[name],
      latest: async (name) => {
        if (keyless) return undefined;
        const value = (await readSecrets(deps, c.id)).keep?.[name];
        if (value === undefined) return keep[name];
        keep[name] = value;
        hide(value);
        return value;
      },
      set: async (name, value) => {
        if (keyless) throw new Error(`The connector ${entry.connector.id} runs beside a browser and can't keep anything secret.`);
        // Read again first: a field may have been changed on the page since this run began.
        const now = await readSecrets(deps, c.id);
        keep[name] = value;
        hide(value);
        // Only beside the keys that are there. A run that is still at work when its connection is removed would else make
        // them anew: a sign-in that is good, for a connection that no page shows any more.
        if (!now.boundTo || !(await writeSecrets(deps, c.id, { ...now, keep: { ...now.keep, [name]: value } }, { mustExist: true }))) throw notTogether({ boundTo: '' }, c, entry.connector);
      },
    },
    known: (item) => isKnown(deps, entry.about.id, item),
    addresses: { webhook: `${address}/hook/${c.id}`, signInReturn: `${address}/signin/return` },
    webhookKey: kept.webhookKey,
    log: (event, numbers = {}) => deps.log({ event: `${entry.about.id}: ${event}`.slice(0, 100), connection: c.id, ...Object.fromEntries(Object.entries(numbers).filter(([, v]) => typeof v === 'number')) }),
    problemWith: (part, problem) => {
      const p = plainError(problem);
      if (!(problem instanceof Problem)) deps.log({ event: 'part-error', connection: c.id, service: entry.about.id, ...logError(problem) });
      const name = String(part).slice(0, 200);
      // The same part is told once in a run. So many are enough to see what is going on, and to say how many there are.
      if (parts.length < 1000 && !parts.some((x) => x.part === name)) parts.push({ part: name, kind: p.kind, message: p.message });
    },
    remark: (part, text) => {
      if (remarks.length < 20 && !remarks.some((x) => x.part === part && x.text === text)) remarks.push({ part, text });
    },
    onBreak: (place, stored) => {
      broken = place;
      onKept = stored;
    },
    browser: deps.browser,
  };
  if (entry.about.type) Object.assign(ctx, { feed: await feedParts(deps, c, unread) });
  return { ctx, secrets, parts, remarks, unread, broken: () => broken?.(), kept: (item, result) => onKept?.(item, result), placeKey: kept.placeKey, ...(changed ? { changed } : {}) };
}

/** The folder of a connection in the intake bucket. */
export const intakeFolder = (id: string): string => `intake/${id}/`;
/** A folder made by hand is an empty file with a slash at its end. It holds nothing anybody has to read. */
export const isRealFile = (f: { readonly key: string; readonly size: number }): boolean => f.size > 0 && !f.key.endsWith('/');

/**
 * Deletes the folder of a connection that is taken away: nobody reads it again. `lose`: also the files that weren't read
 * yet. Without it a file that came just now stays. False: the time was over before everything was gone.
 */
export async function removeFolder(deps: Pick<Deps, 'intake' | 'now'>, id: string, lose: boolean, budgetMs = 15_000): Promise<boolean> {
  const end = deps.now().getTime() + budgetMs;
  let after: string | undefined;
  do {
    const page = await deps.intake.list(intakeFolder(id), { after, limit: 1000 });
    const gone = page.files.filter((f) => lose || !isRealFile(f));
    for (let i = 0; i < gone.length; i += 25) {
      if (deps.now().getTime() > end) return false;
      await Promise.all(gone.slice(i, i + 25).map((f) => deps.intake.remove(f.key)));
    }
    after = page.next;
  } while (after);
  return true;
}

async function feedParts(deps: Deps, c: Connection, unread: string[]): Promise<FeedParts> {
  const prefix = intakeFolder(c.id);
  const etags = new WeakMap<InFile, string | undefined>();
  let refused: InFile | undefined;
  return {
    mapping: c.mapping,
    timeZone: (await getSettings(deps)).timeZone,
    allReaders: async () => (await import('./services.js')).allReaders,
    folder: {
      list: async () => {
        const files: InFile[] = [];
        let after: string | undefined;
        do {
          const page = await deps.intake.list(prefix, { after, limit: 1000 });
          for (const f of page.files) if (isRealFile(f)) {
            files.push(named(storedFile(deps.intake, f, f.key.slice(prefix.length)), (x) => void (refused = x)));
            etags.set(files.at(-1)!, f.etag);
          }
          after = page.next;
        } while (after && files.length < MOST_IN_FOLDER);
        return { files, more: after !== undefined };
      },
      // A service may have put a newer file under the same name meanwhile. It is nowhere else, so it stays for the next run.
      remove: async (f) => void (await deps.intake.remove(prefix + f.name, { etag: etags.get(f) })),
      refused: () => refused,
    },
    seen: () => seenFiles(deps, c.id),
    stored: (item) => isStored(deps, c.service, item),
    tries: {
      get: () => triesOf(deps, c.id),
      set: async (kept) => (Object.keys(kept.of).length || kept.at ? deps.table.put({ pk: `CONN#${c.id}`, sk: 'TRIES', ...kept }) : deps.table.remove(`CONN#${c.id}`, 'TRIES')),
    },
    reports: async function* (o, confirmed) {
      yield* (await import('./mail-door.js')).storedReports(deps, c, o, confirmed);
    },
    unread: (name) => void unread.push(name),
  };
}

/** What is written down of the files that no run got through, and of the one that is being read. */
export async function triesOf(deps: Pick<Deps, 'table'>, id: string): Promise<KeptTries> {
  const r = await deps.table.get<Row & KeptTries>(`CONN#${id}`, 'TRIES');
  return { of: r?.of ?? {}, ...(r?.at ? { at: r.at } : {}) };
}

/** Most files of a folder that are looked at in one go. */
export const MOST_IN_FOLDER = 20_000;

/** One row for each file on somebody else's server that was read or that waits. */
async function seenFiles(deps: Pick<Deps, 'table' | 'now'>, id: string): Promise<SeenFiles> {
  const pk = `CONN#${id}`;
  const rowOf = (key: string) => `SEEN#${sha256(key)}`;
  const rows = new Map<string, { readonly waits?: string }>();
  let after: string | undefined;
  do {
    const page = await deps.table.query<Row & { readonly waits?: string }>(pk, { begins: 'SEEN#', after });
    for (const r of page.rows) rows.set(r.sk, { waits: r.waits });
    after = page.next;
  } while (after);
  const write = async (sk: string, waits?: string) => {
    await deps.table.put({ pk, sk, ...(waits ? { waits } : {}) });
    rows.set(sk, { waits });
  };
  return {
    has: (key) => rows.has(rowOf(key)) && rows.get(rowOf(key))!.waits === undefined,
    since: (key) => rows.get(rowOf(key))?.waits,
    add: (key) => write(rowOf(key)),
    waits: async (key) => {
      if (!rows.has(rowOf(key))) await write(rowOf(key), deps.now().toISOString());
    },
    only: async (keys) => {
      const there = new Set([...keys].map(rowOf));
      // All of them at once: so there are never more rows than one listing of the server has files, and that has a limit.
      const gone = [...rows.keys()].filter((sk) => !there.has(sk));
      for (let i = 0; i < gone.length; i += 25) await Promise.all(gone.slice(i, i + 25).map((sk) => deps.table.remove(pk, sk)));
      for (const sk of gone) rows.delete(sk);
    },
  };
}

/** A sentence for the person out of whatever went wrong. */
export function plainError(err: unknown): { kind: Problem['kind'] | 'program'; message: string } {
  if (err instanceof Problem) return { kind: err.kind, message: err.message.slice(0, 500) };
  return { kind: 'program', message: 'Something went wrong inside the program. It is tried again by itself.' };
}

/** For the log: the kind of error and where it happened, never its text, which may hold words of a message. */
export function logError(err: unknown): { error: string; at: string } {
  const e = err as Error;
  const frames = String(e?.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 4).map((l) => l.trim().replace(/\(.*[/\\]/, '(').slice(0, 120));
  return { error: String((err as { name?: unknown })?.name ?? 'Error').slice(0, 60), at: frames.join(' < ') };
}
