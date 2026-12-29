/**
 * Webhooks. A request is answered within seconds: the connector's `check` proves that it is genuine, the request is kept
 * exactly as it came, and the service gets its 200. The work on it happens afterwards in a run of the connection
 * (core/run.ts), with the time of a normal run, and again after a failure. So no service waits for the archive, and
 * what arrives while a connection is paused is worked off when it is switched on again.
 */
import { getConnection, signInOpen, type Connection, type Services } from './connections.js';
import { logError, makeCtx, type MadeCtx } from './context.js';
import { Problem, type Captured, type HookReply, type HookRequest } from './contract.js';
import { redact, redactBytes } from './http.js';
import { sha256 } from './ids.js';
import { FAILURES_UNTIL_TOLD, recordFailure } from './run.js';
import type { Deps, Row } from './store/types.js';

/** All requests that wait, of all connections: HOOKQ / <connection>#<time>#<number>. */
const QUEUE = 'HOOKQ';
/** Time for `check`. A service waits a few seconds at most. */
const CHECK_MS = 8000;
/** A request that makes the program itself stumble this often is set aside, so that the ones behind it get their turn. */
export const HOOK_TRIES = 5;

export interface WaitingHook extends Row {
  readonly connection: string;
  /** Where the request lies in the intake bucket. */
  readonly key: string;
  readonly receivedAt: string;
  readonly bytes: number;
  readonly tries?: number;
  /** Something it needs couldn't be had so often. Not before this time is it worked on again, and why. */
  readonly waits?: number;
  readonly nextAt?: string;
  readonly why?: string;
}

interface StoredRequest {
  readonly format: 1;
  readonly receivedAt: string;
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  /** base64 */
  readonly body: string;
}

const LEFT_OUT = 'left out';
/** Headers and fields of an address that say what a request is about, and never hold a key. */
const HARMLESS = /^(accept(-(charset|encoding|language))?|content-(type|length|encoding|language|disposition)|date|host|user-agent|via|x-forwarded-(for|host|port|proto)|x-archive-(file|time))$/;
const TELLS = /(^|[-_.])(event|events|topic|type|kind|action|time|timestamp|date|delivery|attempt|retry|version|format|lang|language|page|count)$/;
const KEYLIKE = /key|token|secret|pass|auth|cookie|session|cred|sign/;

/**
 * Services send fixed keys in many places: "Authorization", a header of their own, "?key=" in the address. Only values
 * that are known to hold none are written down; of all others the name stays. The connection's own keys are taken out
 * of what is left, too.
 */
function withoutKeys(values: Readonly<Record<string, string>>, secrets: Iterable<string>): Record<string, string> {
  const known = [...secrets];
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => {
      const n = name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
      if (HARMLESS.test(n) || (TELLS.test(n) && !KEYLIKE.test(n))) return [name, redact(value, known)];
      // "?abc123": here the name itself may be the key.
      return value === '' ? [LEFT_OUT, ''] : [redact(name, known), LEFT_OUT];
    }),
  );
}

const json = (status: number, body: unknown): HookReply => ({ status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(body) });

/** While a connection keeps failing, its webhooks are tried less and less often: after 2, 4, 8 ... minutes, at most an hour. */
export function hooksDue(c: Pick<Connection, 'state' | 'hooksAt' | 'failures' | 'lastRunAt' | 'waitUntil' | 'runningUntil'>, now: Date): boolean {
  const t = now.toISOString();
  // A time still to come: what waits had trouble with the service, and gets a break.
  if (c.state !== 'on' || !c.hooksAt || c.hooksAt > t || (c.runningUntil && c.runningUntil > t) || (c.waitUntil && c.waitUntil > t)) return false;
  if (!c.failures || !c.lastRunAt) return true;
  return Date.parse(c.lastRunAt) + Math.min(2 ** c.failures, 60) * 60_000 <= now.getTime();
}

/**
 * A request to a connection's own address. Proves it, keeps it, answers. Nothing of a request with a wrong signature is
 * kept, and an address nobody has is refused before any key is read.
 */
export async function takeHook(deps: Deps, services: Services, id: string, request: HookRequest): Promise<HookReply> {
  const c = await getConnection(deps, id);
  const entry = c && services.get(c.service);
  const connector = entry?.connector;
  if (!c || !entry || !connector?.receive) return json(404, { error: 'There is nothing at this address.' });
  const about = { connection: c.id, service: entry.about.id, bytes: request.body.length };
  if (!connector.check) {
    deps.log({ event: 'hook-without-check', ...about });
    return json(500, { error: 'This connection can\'t take messages yet.' });
  }
  const receivedAt = deps.now().toISOString();
  // The service sends it again.
  const later = () => json(500, { error: 'This could not be taken. Please send it again.' });
  let made: MadeCtx;
  try {
    made = await makeCtx(deps, { ...entry, connector }, c, deps.now().getTime() + CHECK_MS);
  } catch (err) {
    if (!(err instanceof Problem)) throw err;
    deps.log({ event: 'hook-error', ...about, ...logError(err) });
    // A connection that only gets webhooks has no run that would tell the owner. Nobody is proven to have sent this
    // request, so it is written down only until the owner is told.
    if ((c.failures ?? 0) < FAILURES_UNTIL_TOLD) await recordFailure(deps, entry, c, err);
    return later();
  }
  const { ctx, secrets } = made;
  let checked;
  try {
    checked = (await connector.check(ctx, { ...request, receivedAt })) ?? {};
  } catch (err) {
    if (err instanceof Problem && err.kind === 'signature') {
      deps.log({ event: 'hook-refused', ...about });
      return json(401, { error: err.message, now: receivedAt });
    }
    deps.log({ event: 'hook-error', ...about, ...logError(err) });
    if (err instanceof Problem && err.kind === 'format') return json(400, { error: redact(err.message, secrets) });
    return later();
  }
  if (checked.skip) {
    deps.log({ event: 'hook', ...about, kept: 0 });
    return checked.reply ?? json(200, { ok: true });
  }

  const where = { method: request.method, path: redact(request.path, secrets), query: withoutKeys(request.query, secrets) };
  const stored: StoredRequest = { format: 1, receivedAt, ...where, headers: withoutKeys(request.headers, secrets), body: Buffer.from(request.body).toString('base64') };
  // The same content under another name is another file.
  const file = stored.headers['x-archive-file'];
  const number = sha256(JSON.stringify([where.method, where.path, where.query, sha256(request.body), ...(file === undefined ? [] : [file])]));
  const key = `hooks/${c.id}/${number}.json`;
  // The same request sent twice waits only once.
  await deps.intake.put(key, Buffer.from(JSON.stringify(stored)), { type: 'application/json', onlyNew: true });
  await deps.table.put({ pk: QUEUE, sk: `${c.id}#${receivedAt}#${number.slice(0, 16)}`, connection: c.id, key, receivedAt, bytes: request.body.length } satisfies WaitingHook);
  await deps.table.change('CONNECTIONS', c.id, { set: { hooksAt: receivedAt }, mustExist: true });
  deps.log({ event: 'hook', ...about, kept: 1 });
  if (!signInOpen(connector, c) && hooksDue({ ...c, hooksAt: receivedAt }, deps.now())) {
    try {
      await deps.starter.start({ do: 'capture', connection: c.id, hooksOnly: true }, { browser: connector.needs?.includes('browser') });
    } catch (err) {
      // The clock starts it within a minute.
      deps.log({ event: 'hook-start-error', ...about, ...logError(err) });
    }
  }
  return checked.reply ?? json(200, { ok: true, kept: true });
}

/** The requests of one connection that wait, oldest first. */
export async function waitingHooks(deps: Pick<Deps, 'table'>, id: string, limit = 25): Promise<WaitingHook[]> {
  return [...(await deps.table.query<WaitingHook>(QUEUE, { begins: `${id}#`, limit })).rows];
}

/**
 * The row lies in the table, where the function with the browser may write, and a connector reads a request with its
 * key in the hand. So a row only ever counts for a request that came to this connection and was proven to be genuine.
 */
const isOwn = (w: WaitingHook): boolean => String(w.key).startsWith(`hooks/${w.sk.split('#')[0]}/`);

/** The request as it came. Undefined: it is worked off already (the same request had been sent twice). */
export async function readHook(deps: Pick<Deps, 'intake'>, w: WaitingHook): Promise<HookRequest | undefined> {
  const file = isOwn(w) ? await deps.intake.read(w.key) : undefined;
  if (!file) return undefined;
  const s = JSON.parse(Buffer.from(file).toString('utf8')) as StoredRequest;
  return { method: s.method, path: s.path, query: s.query, headers: s.headers, body: Buffer.from(s.body, 'base64'), receivedAt: s.receivedAt };
}

/** Everything of it is stored: it waits no longer. */
export async function dropHook(deps: Pick<Deps, 'intake' | 'table'>, w: WaitingHook): Promise<void> {
  if (isOwn(w)) await deps.intake.remove(w.key);
  await deps.table.remove(w.pk, w.sk);
}

/** Counts a try that ended in a fault of the program. Gives the number of tries so far. */
export async function hookTried(deps: Pick<Deps, 'table'>, w: WaitingHook): Promise<number> {
  await deps.table.change(w.pk, w.sk, { add: { tries: 1 }, mustExist: true });
  return (w.tries ?? 0) + 1;
}

/**
 * Something this request needs can't be had now, such as a picture whose server is down. It waits, longer each time, and
 * the ones behind it get their turn. Gives the time of its next try.
 */
export async function hookWaits(deps: Pick<Deps, 'table' | 'now'>, w: WaitingHook, why: string): Promise<string> {
  const waits = (w.waits ?? 0) + 1;
  const nextAt = new Date(deps.now().getTime() + Math.min(2 ** waits, 60) * 60_000).toISOString();
  await deps.table.change(w.pk, w.sk, { set: { waits, nextAt, why: why.slice(0, 500) }, mustExist: true });
  return nextAt;
}

/** Takes the connection's requests away with it. */
export async function removeHooks(deps: Pick<Deps, 'intake' | 'table'>, id: string): Promise<void> {
  for (;;) {
    const rows = await waitingHooks(deps, id, 100);
    if (!rows.length) return;
    for (const w of rows) await dropHook(deps, w);
  }
}

const ENDINGS: Readonly<Record<string, string>> = { 'application/json': '.json', 'application/xml': '.xml', 'text/xml': '.xml', 'text/plain': '.txt', 'text/csv': '.csv', 'application/x-www-form-urlencoded': '.txt' };

/**
 * A request that the connector can't turn into items is kept whole, as an item of its own, so that nothing a service
 * sent is thrown away. Only keys are left out: an archive is kept for years, and is opened by people who don't need them.
 */
export function unreadRequest(c: Pick<Connection, 'name'>, w: WaitingHook, r: HookRequest, problem: string, secrets: Iterable<string>): Captured {
  const known = [...secrets];
  const type = (r.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const reason = redact(problem, known);
  const body = redactBytes(r.body, known);
  const about = {
    receivedAt: w.receivedAt, method: r.method, path: redact(r.path, known), query: withoutKeys(r.query, known), headers: withoutKeys(r.headers, known), bytes: r.body.length, reason,
    ...(body === r.body ? {} : { changed: 'A key of the connection stood in the body. "(hidden)" is in its place.' }),
  };
  return {
    sourceId: `request ${w.key.split('/').pop()!.replace(/\.json$/, '')}`,
    version: 'unread',
    kind: 'file',
    account: c.name,
    sentAt: w.receivedAt,
    direction: 'in',
    title: 'A message to the webhook that could not be read',
    original: { name: 'request.json', type: 'application/json', data: JSON.stringify(about, null, 1) },
    attachments: r.body.length ? [{ name: `body${ENDINGS[type] ?? '.bin'}`, type: /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type) ? type : 'application/octet-stream', data: body }] : [],
    extra: { unread: true, reason: reason.slice(0, 300) },
  };
}
