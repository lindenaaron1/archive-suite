/** Every call of a whole RingCentral account with its recording. New and changed ones come from the call log's sync, older ones from its list. */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Captured, type Ctx, type Cursor, type Json, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import { lateFiles, nowComplete, type LateFile } from '../_shared/late.js';
import { credentialEnd, ownAddress, partyOf, ringCentral, ringCentralFields, ringCentralSteps, type Party } from '../_shared/ringcentral.js';

/** As many calls as one answer may hold. */
const AT_ONCE = 250;
/** After so many calls the place is saved, also in the middle of an answer. */
const GROUP = 50;
const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** RingCentral deletes a recording after 90 days as a rule. */
const KEPT = 13 * WEEK;
/** A recording can come later than its call. So long it is looked for again. */
const LATE = 2 * DAY;

interface Leg {
  legType?: string;
  type?: string;
  direction?: string;
  action?: string;
  result?: string;
  startTime?: string;
  duration?: number;
  from?: Party;
  to?: Party;
  recording?: { id: string | number; type?: string; contentUri?: string };
}
interface Call extends Leg {
  id: string;
  sessionId?: string;
  telephonySessionId?: string;
  deleted?: boolean;
  legs?: Leg[];
}
interface Listed {
  records?: Call[];
  navigation?: { nextPage?: unknown };
}

/** A stretch of time that is read from the list, the newest first: copied back to `to`. */
interface Range {
  from: string;
  to: string;
  /** Only when more calls than fit in one answer began at the same moment. */
  page?: number;
}
interface State {
  /** Time of the first run. Older calls come from the list, newer ones from the sync. */
  first: string;
  token?: string;
  time?: string;
  /** Stretches the sync couldn't give, and at first the weeks whose recordings end soon. The last one is read first. */
  gaps?: Range[];
  /** Older ones: copied back to `to`. Missing: finished. */
  old?: { to: string; days: number; now?: Range; any?: boolean };
}

const DENIED = 'RingCentral doesn\'t allow this. The app needs the permissions Read Call Log and Read Call Recording (step 2), and the JWT credential has to belong to an administrator (step 3).';
const DELETED = 'Call deleted at RingCentral';
const LOG = '/restapi/v1.0/account/~/call-log';

const clock = (s: number): string => {
  const [h, m] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60)];
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

const legOf = (l: Leg) => ({ legType: l.legType, result: l.result, action: l.action, startTime: l.startTime, duration: l.duration, from: numbers(l.from), to: numbers(l.to), recording: l.recording && String(l.recording.id) });
const numbers = (p?: Party) => p?.phoneNumber ?? p?.extensionNumber ?? p?.name;

interface Read {
  readonly item: Captured;
  readonly recordings: readonly LateFile[];
}

function readCall(http: Http, c: Call): Read | undefined {
  // Faxes stand in the call log too. They are copied, with their pages, by the connection for texts, faxes and voicemail.
  if (c.type === 'Fax') return undefined;
  const base = { sourceId: c.id, account: 'Company call log', original: { name: 'call.json', type: 'application/json', data: JSON.stringify(c) } };
  if (c.deleted) return { item: { ...base, kind: 'deletion', version: 'deleted', title: DELETED }, recordings: [] };
  const recordings = new Map<string, NonNullable<Leg['recording']>>();
  for (const l of [c, ...(c.legs ?? [])]) if (l.recording) recordings.set(String(l.recording.id), l.recording);
  const people = new Map<string, Person>();
  for (const l of [c, ...(c.legs ?? [])]) if (l.to && numbers(l.to) && !people.has(numbers(l.to)!)) people.set(numbers(l.to)!, partyOf(l.to));
  const inside = !c.from?.phoneNumber && !c.to?.phoneNumber && Boolean(c.from?.extensionNumber && c.to?.extensionNumber);
  const way = inside ? 'Internal call' : c.direction === 'Outbound' ? 'Outgoing call' : 'Incoming call';
  const item: Captured = {
    ...base,
    // The sync and the list give the same call with other extras; only what the call was makes a version.
    version: versionOf({ ...legOf(c), legs: (c.legs ?? []).map(legOf) }),
    kind: 'call',
    sender: c.from && partyOf(c.from),
    recipients: [...people.values()],
    sentAt: c.startTime,
    ...(c.telephonySessionId || c.sessionId ? { conversation: { id: (c.telephonySessionId ?? c.sessionId)! } } : {}),
    direction: inside ? 'internal' : c.direction === 'Outbound' ? 'out' : 'in',
    title: `${way}${c.duration ? `, ${clock(c.duration)}` : ''}${c.result ? `, ${c.result}` : ''}`,
    extra: { ...(c.result ? { result: c.result } : {}), ...(c.duration !== undefined ? { seconds: c.duration } : {}), ...(recordings.size ? { recordings: recordings.size } : {}) },
  };
  return {
    item,
    recordings: [...recordings].map(([id, r]) => ({
      name: `recording ${id}.mp3`,
      type: 'audio/mpeg',
      open: () => http.stream(ownAddress(r.contentUri ?? `https://media.ringcentral.com/restapi/v1.0/account/~/recording/${id}/content`)),
    })),
  };
}

export default defineConnector({
  id: 'ringcentral-calls',
  name: 'RingCentral calls and recordings',
  group: 'voice',
  everyMinutes: 10,
  fields: ringCentralFields,
  setup: [...ringCentralSteps('Read Call Log and Read Call Recording'), { text: 'Press Test.' }],

  async test(ctx) {
    const http = ringCentral(ctx, DENIED);
    const r = await http.json<Listed>(LOG, { query: { view: 'Detailed', perPage: AT_ONCE } });
    const n = r.records?.length ?? 0;
    return { ok: true, message: `Works. Found ${n}${r.navigation?.nextPage ? ' or more' : ''} ${n === 1 ? 'call' : 'calls'} in the last 24 hours.${credentialEnd(ctx)}` };
  },

  async *pull(ctx, cursor) {
    const http = ringCentral(ctx, DENIED);
    yield* careful(ctx, cursor, {
      probe: () => http.json(LOG, { query: { view: 'Simple', perPage: 1 } }),
      walk: (care, at) => calls(ctx, http, at, care),
      again: async (id, care) => {
        const read = readCall(http, await http.json<Call>(`${LOG}/${encodeURIComponent(id)}`, { query: { view: 'Detailed' } }));
        return read && nowComplete(care, id, read.item, read.recordings);
      },
    });
  },
});

async function* calls(ctx: Ctx, http: Http, cursor: Json, care: Care): AsyncGenerator<Captured | Cursor> {
  const now = ctx.now().toISOString();
  const place = (done = false): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(done ? { done } : {}) });
  const back = (iso: string, ms: number) => new Date(Date.parse(iso) - ms).toISOString();
  const earliest = new Date(ctx.since ?? '2000-01-01T00:00:00.000Z').toISOString();
  /** The first time: the weeks whose recordings are still there, the oldest first, because that one is deleted next. Then what is older. */
  const firstTime = (): State => {
    const weeks = Array.from({ length: KEPT / WEEK }, (_x, i) => ({ from: [back(now, (i + 1) * WEEK), earliest].sort().at(-1)!, to: back(now, i * WEEK) }));
    return { first: now, gaps: weeks.filter((w) => w.from < w.to), old: { to: back(now, KEPT), days: 30 } };
  };
  const s: State = cursor ? (structuredClone(cursor) as unknown as State) : firstTime();

  async function* items(list: readonly Call[] | undefined): AsyncGenerator<Captured | Cursor> {
    let given = 0;
    for (const c of list ?? []) {
      const read = readCall(http, c);
      if (!read) continue;
      // Noted before the item is given, so that a run that ends right after it doesn't forget the recording.
      const young = Boolean(c.startTime) && Date.parse(now) - Date.parse(c.startTime!) < LATE && !(await ctx.known(read.item));
      yield { ...read.item, attachments: lateFiles(care, c.id, read.recordings, young, { days: LATE / DAY }) };
      if (++given % GROUP === 0) yield place();
    }
  }

  /** One answer of the list. It goes on from the time of the last call instead of counting pages, so a call that is deleted in the meantime hides no other one. */
  async function* step(r: Range): AsyncGenerator<Captured | Cursor, { more: boolean; any: boolean }> {
    const l = await http.json<Listed>(LOG, { query: { view: 'Detailed', dateFrom: r.from, dateTo: r.to, page: r.page ?? 1, perPage: AT_ONCE } });
    yield* items(l.records);
    const last = l.records?.map((c) => c.startTime ?? '').filter(Boolean).sort()[0];
    const more = Boolean(l.navigation?.nextPage) && last !== undefined;
    if (more && new Date(last).toISOString() < r.to) {
      r.to = new Date(last).toISOString();
      delete r.page;
    } else if (more) r.page = (r.page ?? 1) + 1;
    return { more, any: Boolean(l.records?.length) };
  }

  type Sync = { records?: Call[]; syncInfo?: { syncToken?: string; syncTime?: string } };
  const sync = (query: Record<string, string | number | boolean>) => http.json<Sync>(`${LOG}-sync`, { query: { ...query, view: 'Detailed' } });
  const from = back(s.time ?? s.first, DAY);
  const full = () => sync({ syncType: 'FSync', dateFrom: from, recordCount: AT_ONCE });
  let r: Sync;
  let gap = false;
  try {
    r = s.token ? await sync({ syncType: 'ISync', syncToken: s.token, showDeleted: true }) : await full();
  } catch (err) {
    if (!s.token || !(err instanceof Problem) || err.more.status !== 400) throw err;
    r = await full(); // the place is too old, or more than 250 calls changed since
    gap = true;
  }
  yield* items(r.records);
  if (gap || (r.records?.length ?? 0) >= AT_ONCE) (s.gaps ??= []).push({ from, to: r.syncInfo?.syncTime ?? now });
  if (r.syncInfo?.syncToken) s.token = r.syncInfo.syncToken;
  s.time = r.syncInfo?.syncTime ?? now;
  yield place();

  while (s.gaps?.length) {
    if (!(yield* step(s.gaps.at(-1)!)).more) s.gaps.pop();
    yield place();
  }
  delete s.gaps;

  while (s.old) {
    const o = s.old;
    o.now ??= { from: [back(o.to, o.days * DAY), earliest].sort().at(-1)!, to: o.to };
    if (o.now.from >= o.to) {
      delete s.old;
      break;
    }
    const start = o.now.from;
    const { more, any } = yield* step(o.now);
    o.any ||= any;
    if (!more) {
      if (start <= earliest) delete s.old;
      else s.old = { to: start, days: o.any ? 30 : Math.min(o.days * 2, 3650) };
    }
    yield place();
  }
  yield place(true);
}
