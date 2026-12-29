/** The list of services, the connections, and the sign-in at a service. */
import { addConnection, bindingOf, changeConnection, checkFields, FieldsWrong, getConnection, keysGone, listConnections, needsSaving, readSecrets, removeConnection, withSecrets, writeSecrets, type Connection, type ConnectionInput, type Entry, type Services } from '../connections.js';
import { intakeFolder, isRealFile, makeCtx, plainError, removeFolder } from '../context.js';
import { GROUPS, isSecret, MARKS, Problem, type Field, type Json, type TestResult } from '../contract.js';
import type { Add, ApiError, ConnectionDetail, ConnectionList, ConnectionStatus, ConnectionView, ServiceCard, ServiceDetail, ServiceList } from '../client/types.js';
import { getDevice, removeDevice, SILENT_AFTER } from '../devices.js';
import { DEVICE_DOORS, doorsOf } from '../feeds.js';
import { removeHooks, waitingHooks } from '../hooks.js';
import { randomId } from '../ids.js';
import { mailAddress } from '../mail-door.js';
import { finishSignIn, signInOf, startSignIn } from '../oauth.js';
import { refusedNote, reportsQuestion } from '../reports.js';
import { testConnection } from '../run.js';
import { getSettings, type Settings } from '../settings.js';
import type { Deps, Row, Secrets } from '../store/types.js';
import { Status, type ApiReply, type Call, type Routes } from './router.js';

const plainField = ({ check: _check, ...f }: Field): Omit<Field, 'check'> => f;
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/**
 * What waits for a connection and goes unread when it is removed. The service was told that its messages were taken, so
 * it never sends them again.
 */
async function waitingFor(deps: Pick<Deps, 'table' | 'intake'>, row: Connection): Promise<ApiError | undefined> {
  const most = 1000;
  const messages = (await waitingHooks(deps, row.id, most)).length;
  const files = (await deps.intake.list(intakeFolder(row.id), { limit: most })).files.filter(isRealFile).length;
  if (!messages && !files) return undefined;
  const many = (n: number, one: string, more: string) => (n ? [`${n >= most ? `${most} or more` : n} ${plural(n, one, more)}`] : []);
  const what = [...many(messages, 'message that the service sent by itself', 'messages that the service sent by itself'), ...many(files, 'file in the folder of this connection', 'files in the folder of this connection')].join(' and ');
  const wait = row.state === 'paused' ? 'Press Go on, and remove it when they are read.' : 'Wait until they are read, then remove it.';
  const never = 'If they can\'t be read any more, for example because the service took its key back, remove it now and lose them.';
  return { error: `Not in the archive yet: ${what}. If the connection is removed now, they are deleted unread${messages ? ', and the service doesn\'t send them again' : ''}. ${wait} ${never}`, waiting: { messages, files } };
}

export function cardOf(e: Entry): ServiceCard {
  const device = e.about.doors?.map((d) => DEVICE_DOORS[d]).find(Boolean);
  const add: Add = e.about.type === 'not-possible' ? 'not-possible' : e.about.type && !doorsOf(e.about).length ? (device ? 'device' : 'upload') : e.connector ? 'connection' : 'upload';
  return { ...e.about, add, ...(add === 'device' ? { device } : {}), signIn: e.connector?.signIn !== undefined, ...(e.connector?.signIn ? { signInName: e.connector.name } : {}) };
}

export function statusOf(c: Connection, entry: Entry | undefined, now: Date, signedIn: boolean): { status: ConnectionStatus; text: string } {
  const n = c.count ?? 0;
  if (!entry) return { status: 'failing', text: 'This program no longer knows this service.' };
  if (c.state === 'paused') return { status: 'paused', text: 'Paused. Nothing is copied until you press Go on.' };
  if (entry.connector?.signIn && !signedIn) return { status: 'sign-in', text: `Press "Sign in with ${entry.connector.name}" to finish.` };
  if (c.lastError) return { status: 'failing', text: c.lastError.message };
  if (c.partError) return { status: 'part', text: `Copied, but one part has a problem. ${c.partError.message}` };
  if (c.reportsAsked) return { status: 'part', text: reportsQuestion(c.reportsAsked) };
  if (c.waitUntil && c.waitUntil > now.toISOString()) return { status: 'waiting', text: 'The service asked for a pause. The copy goes on by itself.' };
  if (c.told === 'quiet') return { status: 'quiet', text: 'Nothing new has come for a long time. If that is not normal, press Test.' };
  if (!c.lastGoodAt) return { status: 'new', text: entry.connector?.pull ? 'The first copy starts within a minute.' : 'Ready. Waiting for the first message.' };
  if (entry.connector?.pull && !c.complete) return { status: 'copying', text: `Copying older messages. ${n} so far.` };
  return { status: 'works', text: n ? `Works. ${n} ${plural(n, 'item', 'items')} copied.` : 'Works. There was nothing to copy yet.' };
}

export async function viewConnection(deps: Deps, services: Services, c: Connection, settings: Settings): Promise<ConnectionView> {
  const entry = services.get(c.service);
  const about = entry?.about;
  const doors = about ? doorsOf(about) : [];
  const door = doors.length > 1 ? c.values.door : doors[0];
  const connector = entry?.connector;
  const hasSignIn = connector?.signIn !== undefined;
  const signedIn = hasSignIn && c.signedInAt !== undefined;
  const address = await deps.address();
  const { status, text } = statusOf(c, entry, deps.now(), signedIn);
  const inFeed = about?.type !== undefined;
  return {
    id: c.id,
    service: c.service,
    serviceName: about?.service ?? c.service,
    way: about?.way ?? '',
    group: about?.group ?? 'web',
    mark: about?.mark ?? 'automatic',
    name: c.name,
    status,
    statusText: text,
    values: c.values,
    filled: keysGone(c.lastError) ? [] : c.filled,
    since: c.since,
    everyMinutes: c.everyMinutes ?? connector?.everyMinutes ?? settings.everyMinutes,
    quietDays: c.quietDays ?? connector?.quietDays ?? settings.quietDays,
    createdAt: c.createdAt,
    firstCopyAt: c.firstCopyAt,
    lastCopyAt: c.lastCopyAt,
    lastRunAt: c.lastRunAt,
    lastGoodAt: c.lastGoodAt,
    nextRunAt: connector?.pull && c.state === 'on' ? c.nextRunAt : undefined,
    running: c.runningUntil !== undefined && c.runningUntil > deps.now().toISOString(),
    count: c.count ?? 0,
    complete: c.complete === true || !connector?.pull,
    failures: c.failures ?? 0,
    lastError: c.lastError,
    ...(needsSaving(c.lastError) ? { changedOutside: true as const } : {}),
    partError: c.partError ? { at: c.partError.at, kind: c.partError.kind, message: c.partError.message, part: c.partError.part } : c.reportsAsked && { at: c.reportsAsked.at, kind: 'setup', message: reportsQuestion(c.reportsAsked), part: 'Journal reports' },
    ...(refusedNote(c.reportsRefused) ? { reportsRefused: refusedNote(c.reportsRefused) } : {}),
    // Only while the page shows the question: nobody answers one that stands behind another problem.
    ...(c.reportsAsked && status === 'part' && !c.partError ? { reportsTurn: c.reportsTurn } : {}),
    mapping: c.mapping,
    addresses: {
      ...(connector?.receive && (!inFeed || door === 'webhook') ? { webhook: `${address}/hook/${c.id}` } : {}),
      ...(door === 'email' && mailAddress(deps, c) ? { mail: mailAddress(deps, c) } : {}),
      ...(door === 's3' ? { folder: deps.mode === 'aws' ? `s3://${deps.intakePlace}/${intakeFolder(c.id)}` : `${deps.intakePlace}/${intakeFolder(c.id)}` } : {}),
      ...(hasSignIn ? { signInReturn: `${address}/signin/return` } : {}),
    },
    hasSignIn,
    signedIn,
    ...(connector?.signIn ? { signInName: connector.name } : {}),
    // A feed through e-mail or a webhook, and a device, bring their messages by themselves.
    pulls: connector?.pull !== undefined && c.device === undefined && !(inFeed && (door === 'email' || door === 'webhook')),
    device: c.device,
  };
}

/** Holds the keys of a connection that is only being tried out. */
class TriedSecrets implements Secrets {
  constructor(private s: Readonly<Record<string, string>>) {}
  get = async () => this.s;
  set = async (_n: string, v: Readonly<Record<string, string>>) => {
    this.s = v;
    return true;
  };
  remove = async () => undefined;
}

/** Runs Test on fields that aren't saved yet. Nothing of it stays. */
async function tryFields(deps: Deps, entry: Entry, input: ConnectionInput) {
  const fields = entry.connector!.fields;
  const values = { ...Object.fromEntries(fields.flatMap((f) => (f.start !== undefined ? [[f.id, f.start]] : []))), ...input.fields };
  const wrong = checkFields(fields, values);
  if (Object.keys(wrong).length) throw new FieldsWrong(wrong);
  const secret = new Set(fields.filter(isSecret).map((f) => f.id));
  const s: Record<string, string> = { webhookKey: randomId(40) };
  for (const f of fields) if (secret.has(f.id) && values[f.id]?.trim()) s[`field.${f.id}`] = values[f.id].trim();
  const now = deps.now().toISOString();
  const c: Connection = { pk: 'CONNECTIONS', sk: 'try', id: 'try', service: entry.about.id, name: input.name ?? entry.about.service, values: Object.fromEntries(Object.entries(values).filter(([k]) => !secret.has(k))), filled: [], state: 'on', createdAt: now, nextRunAt: now, mailbox: 'try' };
  return testConnection({ ...deps, secrets: new TriedSecrets({ ...s, boundTo: bindingOf(c) }) }, entry, c);
}

/** Test, where the keys may be held back because the settings were changed outside the page. That is an answer like others. */
async function testSaved(deps: Deps, entry: Entry, c: Connection): Promise<TestResult> {
  try {
    return await testConnection(deps, entry, c);
  } catch (err) {
    if (!(err instanceof Problem)) throw err;
    return { ok: false, message: err.message };
  }
}

const SIGN_IN_MINUTES = 15;
type SignInRow = Row & { connection: string; verifier?: string; until: string };

export function connectionRoutes(deps: Deps, services: Services): Routes {
  const one = async (c: Call): Promise<{ row: Connection; entry: Entry }> => {
    const row = await getConnection(deps, c.params.id);
    const entry = row && services.get(row.service);
    if (!row || !entry) throw new Problem('gone', 'There is no such connection.');
    return { row, entry };
  };
  const view = async (row: Connection) => viewConnection(deps, services, row, await getSettings(deps));
  const detail = async (row: Connection, entry: Entry): Promise<ConnectionDetail> => ({ ...(await view(row)), fields: (entry.connector?.fields ?? []).map(plainField), setup: entry.connector?.setup ?? [], about: entry.about });
  const again = async (id: string) => (await getConnection(deps, id))!;
  const startNow = (row: Connection, entry: Entry) => deps.starter.start({ do: 'capture', connection: row.id }, { browser: entry.connector?.needs?.includes('browser') });

  return {
    'GET /api/services': async (): Promise<ServiceList> => ({
      groups: GROUPS,
      marks: MARKS,
      services: services.all.map(cardOf).sort((a, b) => a.service.localeCompare(b.service, 'en', { sensitivity: 'base' }) || a.order - b.order),
    }),
    'GET /api/services/:id': async (c): Promise<ServiceDetail> => {
      const e = services.get(c.params.id);
      if (!e) throw new Problem('gone', 'There is no such service.');
      return { ...cardOf(e), fields: (e.connector?.fields ?? []).map(plainField), setup: e.connector?.setup ?? e.about.steps ?? [], returnAddress: `${await deps.address()}/signin/return` };
    },

    'GET /api/connections': async (): Promise<ConnectionList> => {
      const settings = await getSettings(deps);
      const list = await Promise.all((await listConnections(deps)).map((c) => viewConnection(deps, services, c, settings)));
      const automatic = list.filter((c) => c.mark === 'automatic').length;
      const all = list.length;
      return {
        connections: list,
        counts: { all, automatic, oneClick: list.filter((c) => c.mark === 'one-click').length, byHand: list.filter((c) => c.mark === 'by-hand').length, failing: list.filter((c) => c.status === 'failing').length, paused: list.filter((c) => c.status === 'paused').length },
        sentence: all === 0 ? 'Nothing is connected yet.' : `${automatic} of ${all} ${plural(all, 'connection', 'connections')} ${automatic === 1 || all === 1 ? 'is' : 'are'} automatic.`,
      };
    },
    'POST /api/connections': async ({ input }) => {
      const entry = services.get(String(input.service ?? ''));
      if (!entry) throw new Problem('gone', 'There is no such service.');
      if (cardOf(entry).add !== 'connection') throw new Problem('setup', entry.about.reason ?? 'This service is not added with fields.');
      if (input.allowed !== true) throw new Problem('setup', 'Say first that the account is yours or that you may archive it.');
      const row = await addConnection(deps, entry, asInput(input));
      if (!entry.connector!.signIn && entry.connector!.pull) await startNow(row, entry);
      return new Status(201, await detail(row, entry));
    },
    'POST /api/connections/try': async ({ input }) => {
      const entry = services.get(String(input.service ?? ''));
      if (!entry?.connector || cardOf(entry).add !== 'connection') throw new Problem('gone', 'There is no such service.');
      if (entry.connector.signIn) throw new Problem('setup', 'Save the connection first, then sign in and press Test.');
      return tryFields(deps, entry, asInput(input));
    },
    'GET /api/connections/:id': async (c) => {
      const { row, entry } = await one(c);
      return detail(row, entry);
    },
    'PATCH /api/connections/:id': async (c) => {
      const { row, entry } = await one(c);
      const changed = await changeConnection(deps, entry, row, asInput(c.input));
      return detail(changed, entry);
    },
    'DELETE /api/connections/:id': async (c) => {
      const { row } = await one(c);
      const lose = c.query.get('lose') === 'waiting';
      const waiting = lose ? undefined : await waitingFor(deps, row);
      if (waiting) return new Status(409, waiting);
      const device = row.device && (await getDevice(deps, row.device));
      await removeHooks(deps, row.id);
      if (!(await removeFolder(deps, row.id, lose))) throw new Problem('limit', 'The folder of this connection holds very many files. Some are deleted. Press Remove again.');
      if (device) await removeDevice(deps, device);
      else await removeConnection(deps, row.id);
      return undefined;
    },
    'POST /api/connections/:id/test': async (c) => {
      const { row, entry } = await one(c);
      if (row.device) {
        const d = await getDevice(deps, row.device);
        const day = (at: string, timeZone: string) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone }).format(new Date(at));
        const silent = !d?.seenAt || (d.type !== 'browser' && deps.now().getTime() - Date.parse(d.seenAt) > SILENT_AFTER);
        return !d?.seenAt ? { ok: false, message: 'It hasn\'t reported yet. Scan the code, or paste the line.' } : { ok: !silent, message: silent ? `The last sign of life was on ${day(d.seenAt, (await getSettings(deps)).timeZone)}. Is it switched on and online?` : 'Works. It reported within the last day.' };
      }
      return testSaved(deps, entry, row);
    },
    'POST /api/connections/:id/pause': async (c) => {
      const { row } = await one(c);
      await deps.table.change('CONNECTIONS', row.id, { set: { state: 'paused' }, mustExist: true });
      return view(await again(row.id));
    },
    'POST /api/connections/:id/resume': async (c) => {
      const { row } = await one(c);
      // The silence counts from now on, not from before the pause.
      // The clock starts it within a minute. What came to its webhook during the pause is worked off then.
      await deps.table.change('CONNECTIONS', row.id, { set: { state: 'on', nextRunAt: deps.now().toISOString(), failures: 0 }, remove: ['told', 'lastError', 'waitUntil'], mustExist: true });
      return view(await again(row.id));
    },
    'POST /api/connections/:id/run': async (c) => {
      const { row, entry } = await one(c);
      if (row.state !== 'on') throw new Problem('setup', 'This connection is paused.');
      if (!entry.connector?.pull) throw new Problem('setup', 'The messages of this connection come by themselves. There is nothing to fetch.');
      await deps.table.change('CONNECTIONS', row.id, { set: { nextRunAt: deps.now().toISOString() }, remove: ['waitUntil'], mustExist: true });
      await startNow(row, entry);
      return new Status(202, await view(await again(row.id)));
    },
    'GET /api/connections/:id/errors': async (c) => {
      await one(c);
      const { rows } = await deps.table.query<Row & { at: string; kind: string; message: string }>(`ERR#${c.params.id}`, { newestFirst: true, limit: 200 });
      // Every failed look writes a row. A note is told once, so the newest one is shown also when many failures came after it.
      const note = rows.slice(50).find((r) => r.kind === 'remark');
      return { errors: [...rows.slice(0, 50), ...(note ? [note] : [])].map(({ at, kind, message }) => ({ at, kind, message })) };
    },
    /** The key for signed webhooks. Asked for by its own call, so that it isn't in every list. */
    'POST /api/connections/:id/webhook-key': async (c) => {
      const { row, entry } = await one(c);
      if (!entry.connector?.receive) throw new Problem('gone', 'This connection has no webhook.');
      const s = await readSecrets(deps, row.id);
      if (c.input.renew !== true) return { key: s.webhookKey };
      const key = randomId(40);
      await writeSecrets(deps, row.id, { ...s, webhookKey: key });
      return { key };
    },

    'POST /api/connections/:id/signin': async (c) => {
      const { row, entry } = await one(c);
      if (!entry.connector?.signIn) throw new Problem('setup', 'This service has no sign-in page.');
      // The address of the sign-in page comes from the settings. Nobody is sent to one that somebody else wrote there.
      const { c: now, kept, changed } = await withSecrets(deps, row, entry.connector);
      if (changed) throw changed;
      const field = (id: string) => ({ ...now.values, ...kept.fields })[id] ?? '';
      const state = randomId(40);
      const { url, verifier } = startSignIn(signInOf(entry.connector, field), { field, state, returnAddress: `${await deps.address()}/signin/return` });
      const until = deps.now().getTime() + SIGN_IN_MINUTES * 60_000;
      await deps.table.put({ pk: 'SIGNIN', sk: state, connection: row.id, ...(verifier ? { verifier } : {}), until: new Date(until).toISOString(), expires: Math.floor(until / 1000) + 3600 });
      return { url };
    },
  };
}

function asInput(i: Record<string, any>): ConnectionInput {
  if (i.fields !== undefined && (typeof i.fields !== 'object' || i.fields === null || Object.values(i.fields).some((v) => typeof v !== 'string'))) throw new Problem('format', 'The fields have to be texts.');
  const number = (v: unknown) => (v === undefined || v === null ? v : Number(v));
  return { name: i.name === undefined ? undefined : String(i.name), fields: i.fields as Record<string, string> | undefined, since: i.since, everyMinutes: number(i.everyMinutes) as number | null | undefined, quietDays: number(i.quietDays) as number | null | undefined, mapping: i.mapping as ConnectionInput['mapping'], ...(typeof i.reportsTurn === 'number' ? { reportsTurn: i.reportsTurn } : {}) };
}

/** The person comes back from the service's sign-in page. Always ends on the page of the connection. */
export async function signInReturn(deps: Deps, services: Services, query: URLSearchParams): Promise<ApiReply> {
  const address = await deps.address();
  const go = (path: string): ApiReply => ({ status: 302, headers: { location: `${address}${path}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  const state = query.get('state') ?? '';
  const row = /^[a-z0-9]{40}$/.test(state) ? await deps.table.get<SignInRow>('SIGNIN', state) : undefined;
  if (row) await deps.table.remove('SIGNIN', state); // works once
  if (!row || row.until < deps.now().toISOString()) return go('/connections?signin=too-late');
  const c = await getConnection(deps, row.connection);
  const entry = c && services.get(c.service);
  if (!c || !entry?.connector?.signIn) return go('/connections?signin=too-late');
  const code = query.get('code');
  if (!code) return go(`/connections/${c.id}?signin=refused`);
  try {
    const { ctx } = await makeCtx(deps, { ...entry, connector: entry.connector }, c, deps.now().getTime() + 25_000);
    await finishSignIn(ctx, signInOf(entry.connector, ctx.field.bind(ctx)), code, row.verifier);
  } catch (err) {
    const p = plainError(err);
    deps.log({ event: 'signin-failed', connection: c.id, kind: p.kind });
    await deps.table.change('CONNECTIONS', c.id, { set: { lastError: { at: deps.now().toISOString(), kind: p.kind, message: p.message } as unknown as Json }, mustExist: true });
    return go(`/connections/${c.id}?signin=failed`);
  }
  await deps.table.change('CONNECTIONS', c.id, { set: { signedInAt: deps.now().toISOString(), nextRunAt: deps.now().toISOString(), failures: 0 }, remove: ['lastError', 'waitUntil'], mustExist: true });
  await deps.starter.start({ do: 'capture', connection: c.id }, { browser: entry.connector.needs?.includes('browser') });
  return go(`/connections/${c.id}?signin=done`);
}
