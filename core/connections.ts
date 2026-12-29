/** The connections a person has set up: rows in the table, keys in the secret store. */
import { createHmac } from 'node:crypto';
import { isSecret, Problem, type About, type Connector, type Field, type Json, type ProblemKind } from './contract.js';
import { randomId, sameSecret, sha256, stableJson } from './ids.js';
import { PLACE_BYTES } from './place.js';
import type { Mapping } from './readers/_reader.js';
import { answered, confirmedIn, REPORTS_FROM, REPORTS_OPEN, REPORTS_SIGNED, type ReportsState } from './reports.js';
import type { Deps, Row } from './store/types.js';

export interface Entry {
  readonly about: About;
  /** Missing for a service that isn't possible. Feeds and files get one from core/feeds.ts. */
  readonly connector?: Connector;
}

/** All services the program knows. core/services.ts builds it from the generated list. */
export interface Services {
  readonly all: readonly Entry[];
  get(id: string): Entry | undefined;
}

export interface LastError {
  readonly at: string;
  readonly kind: ProblemKind | 'program';
  readonly message: string;
}

export interface Connection extends ReportsState {
  readonly pk: 'CONNECTIONS';
  readonly sk: string;
  readonly id: string;
  /** The id in the list of services: a connector's or a row's. */
  readonly service: string;
  readonly name: string;
  /** The fields that aren't secret. */
  readonly values: Readonly<Record<string, string>>;
  /** Which secret fields are filled in. Never the values. */
  readonly filled: readonly string[];
  readonly state: 'on' | 'paused';
  /** How far back to copy. */
  readonly since?: string;
  /** Set by the person; else the connector's own numbers. */
  readonly everyMinutes?: number;
  readonly quietDays?: number;
  readonly createdAt: string;
  readonly nextRunAt: string;
  readonly runningUntil?: string;
  readonly runBy?: string;
  readonly lastRunAt?: string;
  readonly lastGoodAt?: string;
  /** Times of the copies. */
  readonly firstCopyAt?: string;
  readonly lastCopyAt?: string;
  readonly count?: number;
  /** True: older items are all copied too. */
  readonly complete?: boolean;
  /** The service asked for a pause until then. */
  readonly waitUntil?: string;
  readonly failures?: number;
  readonly lastError?: LastError;
  /**
   * Everything else is copied, but one part has a problem. `runs`: so many runs in a row said so. `hooks`: it was found
   * while only webhook requests were worked off.
   */
  readonly partError?: LastError & { readonly part: string; readonly runs: number; readonly hooks?: boolean };
  /** Files that were kept without being read since the last e-mail about this connection: how many, and the first names. */
  readonly unread?: { readonly n: number; readonly names: readonly string[] };
  /** Runs in a row that were cut by their own end without getting anywhere. */
  readonly stuck?: number;
  /** What the owner was told last: it fails, it is silent, or one part has a problem. */
  readonly told?: 'failing' | 'quiet' | 'part';
  /** Webhook requests wait since then to be worked on. */
  readonly hooksAt?: string;
  /** When the person last finished the sign-in on the service's own page. */
  readonly signedInAt?: string;
  /** When the last file or message came through a door (feeds). */
  readonly lastFeedAt?: string;
  /** Which column is which, for files. */
  readonly mapping?: Mapping;
  /** The phone, computer or browser that brings the messages. */
  readonly device?: string;
  /** Part of the journal address in front of the @. */
  readonly mailbox: string;
}

export interface KeptSecrets {
  readonly fields: Record<string, string>;
  /** What the connector itself keeps, such as a renewed sign-in. */
  readonly keep: Record<string, string>;
  /** For signed webhooks. */
  readonly webhookKey: string;
  /** The settings these keys were given for (`bindingOf`). */
  readonly boundTo: string;
  /** Seals the saved place (`saveCursor`). No connector ever sees it. */
  readonly placeKey: string;
}

const secretName = (id: string) => `connection/${id}`;

export async function readSecrets(deps: Pick<Deps, 'secrets'>, id: string): Promise<KeptSecrets> {
  const s = (await deps.secrets.get(secretName(id))) ?? {};
  const part = (p: string) => Object.fromEntries(Object.entries(s).filter(([k]) => k.startsWith(p)).map(([k, v]) => [k.slice(p.length), v]));
  return { fields: part('field.'), keep: part('keep.'), webhookKey: s.webhookKey ?? '', boundTo: s.boundTo ?? '', placeKey: s.placeKey ?? '' };
}

/** `mustExist`: only for a connection whose keys are there. False if they are gone, as after its removal. */
export async function writeSecrets(deps: Pick<Deps, 'secrets'>, id: string, s: KeptSecrets, only: { readonly mustExist?: boolean } = {}): Promise<boolean> {
  const flat: Record<string, string> = { webhookKey: s.webhookKey, boundTo: s.boundTo, placeKey: s.placeKey };
  for (const [k, v] of Object.entries(s.fields)) flat[`field.${k}`] = v;
  for (const [k, v] of Object.entries(s.keep)) flat[`keep.${k}`] = v;
  return deps.secrets.set(secretName(id), flat, only);
}

/**
 * The fingerprint of what decides where the keys of a connection go: its service, and every setting that isn't secret,
 * such as an address. It is kept beside the keys, in a store that the function with the browser can't open. The row
 * itself lies in the table, and that function may write there.
 */
export const bindingOf = (c: Pick<Connection, 'service' | 'values'>): string => sha256(stableJson([c.service, c.values]));

/** What the person reads when a row no longer says what its keys were given for. */
export const CHANGED_OUTSIDE = 'The settings of this connection were changed outside this page. Open it, check the address, and save it again.';
/** The store of the keys holds nothing for a row, for example because somebody deleted it there. */
const KEYS_GONE = 'The keys of this connection are gone.';
export const keysGone = (e: Pick<LastError, 'message'> | undefined): boolean => e?.message.startsWith(KEYS_GONE) === true;
/** The person has to look at all settings and save them again before a key leaves. */
export const needsSaving = (e: Pick<LastError, 'message'> | undefined): boolean => e?.message === CHANGED_OUTSIDE || keysGone(e);

export function notTogether(kept: Pick<KeptSecrets, 'boundTo'>, c: Connection, connector?: Pick<Connector, 'setup'>): Problem {
  if (kept.boundTo) return new Problem('setup', CHANGED_OUTSIDE);
  const webhook = connector?.setup.some((s) => s.copy === 'webhook-key') ? ' Then copy the new webhook key from its page to the service.' : '';
  return new Problem('setup', `${KEYS_GONE} ${c.filled.length ? 'Type them in again.' : 'Open it and save it again.'}${webhook}`);
}

/** Somebody may be saving the connection just now, and the store of the keys may answer with the old ones for a moment. */
const LOOK_AGAIN = [0, 1000, 2000];

/** A connection with its keys, read anew if they don't belong together. `changed`: they still don't, so no key may leave. */
export async function withSecrets(deps: Pick<Deps, 'table' | 'secrets' | 'wait'>, c: Connection, connector?: Pick<Connector, 'setup'>): Promise<{ readonly c: Connection; readonly kept: KeptSecrets; readonly changed?: Problem }> {
  let row = c;
  let kept = await readSecrets(deps, row.id);
  for (const ms of LOOK_AGAIN) {
    if (kept.boundTo === bindingOf(row)) return { c: row, kept };
    if (ms) await (deps.wait ?? ((n: number) => new Promise<void>((r) => setTimeout(r, n))))(ms);
    row = (await getConnection(deps, c.id)) ?? row;
    kept = await readSecrets(deps, row.id);
  }
  return kept.boundTo === bindingOf(row) ? { c: row, kept } : { c: row, kept, changed: notTogether(kept, row, connector) };
}

/** What is wrong with the values, by field. {} if nothing is. */
export function checkFields(fields: readonly Field[], values: Readonly<Record<string, string>>): Record<string, string> {
  const wrong: Record<string, string> = {};
  for (const f of fields) {
    const v = (values[f.id] ?? '').trim();
    if (f.when && !f.when.is.includes(values[f.when.field] ?? '')) continue;
    if (v === '') {
      if (!f.optional) wrong[f.id] = 'Fill this in.';
      continue;
    }
    if (f.kind === 'choice' && !f.choices?.some((c) => c.value === v)) wrong[f.id] = 'Choose one of the list.';
    else if (f.kind === 'yes-no' && v !== 'yes' && v !== 'no') wrong[f.id] = 'Choose yes or no.';
    else if (f.kind === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) wrong[f.id] = 'Enter a date.';
    else if (f.kind === 'number' && !/^\d+(\.\d+)?$/.test(v)) wrong[f.id] = 'Enter a number.';
    else {
      const own = f.check?.(v, values);
      if (own) wrong[f.id] = own;
    }
  }
  return wrong;
}

export class FieldsWrong extends Problem {
  constructor(readonly fields: Readonly<Record<string, string>>) {
    super('setup', 'Some fields need another look.');
  }
}

export interface ConnectionInput {
  readonly name?: string;
  readonly fields?: Readonly<Record<string, string>>;
  readonly since?: string | null;
  readonly everyMinutes?: number | null;
  readonly quietDays?: number | null;
  readonly mapping?: Mapping | null;
  /** The question about journal reports that stood on the page when the person saved (`reportsTurn`). */
  readonly reportsTurn?: number;
}

/** The fields in which the person answers the question about journal reports. */
const REPORT_FIELDS: readonly string[] = [REPORTS_FROM, REPORTS_SIGNED, REPORTS_OPEN];

const EVERY_MIN = 5;
const EVERY_MAX = 7 * 24 * 60;

function schedule(input: ConnectionInput): { set: Record<string, unknown>; remove: string[] } {
  const set: Record<string, unknown> = {};
  const remove: string[] = [];
  const put = (k: 'since' | 'everyMinutes' | 'quietDays' | 'mapping', v: unknown) => (v === null ? remove.push(k) : v !== undefined && (set[k] = v));
  if (typeof input.since === 'string' && (Number.isNaN(Date.parse(input.since)) || !/^\d{4}-\d{2}-\d{2}/.test(input.since))) throw new FieldsWrong({ since: 'Enter a date.' });
  if (typeof input.everyMinutes === 'number' && !(input.everyMinutes >= EVERY_MIN && input.everyMinutes <= EVERY_MAX)) throw new FieldsWrong({ everyMinutes: 'Between 5 minutes and 7 days.' });
  if (typeof input.quietDays === 'number' && !(input.quietDays >= 0 && input.quietDays <= 365)) throw new FieldsWrong({ quietDays: 'Between 0 and 365 days.' });
  put('since', typeof input.since === 'string' ? new Date(input.since).toISOString() : input.since);
  put('everyMinutes', input.everyMinutes);
  put('quietDays', input.quietDays);
  put('mapping', input.mapping);
  return { set, remove };
}

export async function addConnection(deps: Pick<Deps, 'table' | 'secrets' | 'now'>, entry: Entry, input: ConnectionInput): Promise<Connection> {
  if (!entry.connector) throw new Problem('setup', entry.about.reason ?? 'This service can\'t be connected.');
  const fields = { ...Object.fromEntries(entry.connector.fields.flatMap((f) => (f.start !== undefined ? [[f.id, f.start]] : []))), ...input.fields };
  const wrong = checkFields(entry.connector.fields, fields);
  if (Object.keys(wrong).length) throw new FieldsWrong(wrong);
  const id = randomId(10);
  const now = deps.now().toISOString();
  const secret = new Set(entry.connector.fields.filter(isSecret).map((f) => f.id));
  const known = new Set(entry.connector.fields.map((f) => f.id));
  const filled = Object.entries(fields).filter(([k, v]) => known.has(k) && v.trim() !== '').map(([k, v]) => [k, v.trim()] as const);
  const row: Connection = {
    pk: 'CONNECTIONS',
    sk: id,
    id,
    service: entry.about.id,
    name: (input.name ?? '').trim().slice(0, 100) || entry.about.service,
    values: Object.fromEntries(filled.filter(([k]) => !secret.has(k))),
    filled: filled.filter(([k]) => secret.has(k)).map(([k]) => k),
    state: 'on',
    createdAt: now,
    nextRunAt: now,
    count: 0,
    mailbox: `${id}-${randomId(12)}`,
    ...schedule(input).set,
  };
  await writeSecrets(deps, id, { fields: Object.fromEntries(filled.filter(([k]) => secret.has(k))), keep: {}, webhookKey: randomId(40), boundTo: bindingOf(row), placeKey: randomId(40) });
  await deps.table.put(row as unknown as Row);
  return row;
}

/** What a connection keeps: "<host> <key>" of its SFTP server from the first visit, and of one that was refused since. */
export const SERVER_KEY = 'server-key';
export const OTHER_SERVER = 'server-key-refused';

/** Who types the password or the SSH key in again after the refusal says yes to the server that was refused. */
function afterTyping(keep: Readonly<Record<string, string>>): Record<string, string> {
  const { [OTHER_SERVER]: other, ...rest } = keep;
  return other ? { ...rest, [SERVER_KEY]: other } : rest;
}

/**
 * Changes a connection. A secret that isn't sent stays as it is; "" empties an optional one. The keys are bound to the
 * new settings. If the old ones were changed outside the page, the request has to name every setting that isn't secret,
 * as the person sees it. Else an address that somebody else wrote would be confirmed unseen, together with what the
 * person really changes.
 */
export async function changeConnection(deps: Pick<Deps, 'table' | 'secrets' | 'now' | 'wait'>, entry: Entry, c: Connection, input: ConnectionInput): Promise<Connection> {
  const all = entry.connector?.fields ?? [];
  const { set, remove } = schedule(input);
  /** Something was changed that says nothing about journal reports. */
  let other = Object.entries(set).some(([k, v]) => stableJson(v) !== stableJson((c as unknown as Record<string, unknown>)[k])) || remove.some((k) => (c as unknown as Record<string, unknown>)[k] !== undefined);
  if (input.name !== undefined) set.name = input.name.trim().slice(0, 100) || entry.about.service;
  if (set.name !== undefined && set.name !== c.name) other = true;
  if (input.fields) {
    const { c: row, kept: s, changed } = await withSecrets(deps, c, entry.connector);
    if (changed && !all.every((f) => isSecret(f) || input.fields![f.id] !== undefined)) {
      await deps.table.change('CONNECTIONS', c.id, { set: { lastError: { at: deps.now().toISOString(), kind: changed.kind, message: changed.message } satisfies LastError }, mustExist: true });
      throw changed;
    }
    const next: Record<string, string> = { ...row.values, ...s.fields };
    for (const f of all) if (input.fields[f.id] !== undefined) next[f.id] = input.fields[f.id].trim();
    const wrong = checkFields(all, next);
    if (Object.keys(wrong).length) throw new FieldsWrong(wrong);
    const secret = Object.fromEntries(all.filter((f) => isSecret(f) && next[f.id]).map((f) => [f.id, next[f.id]]));
    const typed = all.some((f) => isSecret(f) && input.fields![f.id]?.trim());
    const values = Object.fromEntries(all.filter((f) => !isSecret(f) && next[f.id]).map((f) => [f.id, next[f.id]]));
    // A switch that is off is the same as one that nothing was said about.
    const said = (v: Readonly<Record<string, string>>, f: Field): string => (f.kind === 'yes-no' && v[f.id] !== 'yes' ? '' : (v[f.id] ?? ''));
    if (all.some((f) => !REPORT_FIELDS.includes(f.id) && (isSecret(f) ? input.fields![f.id] !== undefined && input.fields![f.id].trim() !== (s.fields[f.id] ?? '') : said(values, f) !== said(row.values, f)))) other = true;
    await writeSecrets(deps, c.id, {
      ...s,
      fields: secret,
      keep: typed ? afterTyping(s.keep) : s.keep,
      boundTo: bindingOf({ service: c.service, values }),
      webhookKey: s.webhookKey || randomId(40),
      placeKey: s.placeKey || randomId(40),
    });
    set.values = values;
    set.filled = Object.keys(secret);
    // A new key is tried at once.
    set.nextRunAt = deps.now().toISOString();
    remove.push('waitUntil');
    if (changed || needsSaving(row.lastError)) {
      set.failures = 0;
      remove.push('lastError');
    }
  }
  await deps.table.change('CONNECTIONS', c.id, { set, remove, mustExist: true });
  if (input.fields) await answerReports(deps, c, input.reportsTurn, other);
  return (await getConnection(deps, c.id))!;
}

/** Settles the question about journal reports by what was saved. More of them may come at the same moment. */
async function answerReports(deps: Pick<Deps, 'table' | 'now'>, before: Connection, turn: number | undefined, other: boolean): Promise<void> {
  for (;;) {
    const row = await getConnection(deps, before.id);
    if (!row?.reportsAsked && !row?.reportsRefused) return;
    const { asked, refused } = answered(row, confirmedIn((id) => before.values[id]), confirmedIn((id) => row.values[id]), turn, deps.now(), other);
    if (!row.reportsAsked && !refused) return;
    const set = { reportsTurn: (row.reportsTurn ?? 0) + 1, ...(asked ? { reportsAsked: asked } : {}), ...(refused ? { reportsRefused: refused } : {}) };
    if (await deps.table.change('CONNECTIONS', row.id, { set, ...(asked ? {} : { remove: ['reportsAsked'] }), when: { reportsTurn: row.reportsTurn }, mustExist: true })) return;
  }
}

export const getConnection = (deps: Pick<Deps, 'table'>, id: string): Promise<Connection | undefined> => deps.table.get<Connection>('CONNECTIONS', id);

/** The connection waits for its first sign-in at the service: there is nothing to ask the service with yet. */
export const signInOpen = (connector: Pick<Connector, 'signIn'> | undefined, c: Pick<Connection, 'signedInAt'>): boolean => connector?.signIn !== undefined && c.signedInAt === undefined;

export async function listConnections(deps: Pick<Deps, 'table'>): Promise<Connection[]> {
  const out: Connection[] = [];
  let after: string | undefined;
  do {
    const r = await deps.table.query<Connection>('CONNECTIONS', { after });
    out.push(...r.rows);
    after = r.next;
  } while (after);
  return out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

/** Takes the connection and its keys away. What it copied stays in the archive. */
export async function removeConnection(deps: Pick<Deps, 'table' | 'secrets'>, id: string): Promise<void> {
  await deps.secrets.remove(secretName(id));
  for (;;) {
    const { rows } = await deps.table.query(`CONN#${id}`, { limit: 100 });
    if (!rows.length) break;
    for (const r of rows) await deps.table.remove(r.pk, r.sk);
  }
  await deps.table.remove('CONNECTIONS', id);
}

export interface SavedCursor {
  readonly cursor: Json;
  readonly done?: boolean;
  readonly at: string;
  /** True: the program didn't write this place. `cursor` is null then, so the connection starts at the beginning. */
  readonly changed?: boolean;
}

/** What the person reads when a saved place isn't used, because the program didn't write it. */
export const PLACE_CHANGED = 'It was changed outside the program, so it isn\'t used. This connection looks at everything once more from the beginning. Nothing is kept twice.';

/**
 * The seal of a saved place. The place lies in the table, where the function with the browser may write, and it holds
 * addresses and pages that a connector asks for with its key. The seal needs a key out of the store that this function
 * can't open. So nobody but the program decides where a connection goes on.
 */
const sealOf = (placeKey: string, id: string, json: string): string => createHmac('sha256', placeKey).update(`${id}\n${json}`).digest('hex');

/** With `placeKey` only a place with the right seal counts. A connection that needs no keys has none, and no seal either. */
export const readCursor = async (deps: Pick<Deps, 'table'>, id: string, placeKey = ''): Promise<SavedCursor | undefined> => {
  const r = await deps.table.get<{ json: string; done?: boolean; at: string; seal?: string }>(`CONN#${id}`, 'CURSOR');
  if (!r) return undefined;
  if (placeKey && r.json !== 'null' && !sameSecret(String(r.seal), sealOf(placeKey, id, String(r.json)))) return { cursor: null, at: r.at, changed: true };
  return { cursor: JSON.parse(r.json) as Json, done: r.done, at: r.at };
};

/** Answers the place as it was written. */
export async function saveCursor(deps: Pick<Deps, 'table' | 'now'>, id: string, cursor: Json, done: boolean, placeKey = ''): Promise<string> {
  const json = JSON.stringify(cursor);
  if (Buffer.byteLength(json) > PLACE_BYTES) throw new Problem('format', 'The saved place of this connection has become too large.');
  await deps.table.put({ pk: `CONN#${id}`, sk: 'CURSOR', json, done, at: deps.now().toISOString(), ...(placeKey ? { seal: sealOf(placeKey, id, json) } : {}) });
  return json;
}

/** A list of services; made-up ones only where they are asked for. */
export function makeServices(list: readonly Entry[], options: { readonly demo?: boolean } = {}): Services {
  const all = list.filter((e) => options.demo || !e.about.demo);
  const byId = new Map(all.map((e) => [e.about.id, e]));
  return { all, get: (id) => byId.get(id) };
}
