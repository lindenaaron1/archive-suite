/** Vonage Business Communications: the list of all calls, company recordings with transcripts, and recordings that employees start themselves. */
import { defineConnector, Problem, type Captured, type Ctx, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { isoDate } from '../../core/ids.js';
import { accessToken } from '../../core/oauth.js';
import type { TimeWalk } from '../../core/paging.js';
import { againStream, callTitle, earlier, foundAt, fromLast, notAPage, OVERLAP, phone, spoken, withCalls, type Calls, type Missing, type Part } from '../_shared/calls.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';

interface Paged {
  readonly page?: number;
  readonly total_pages?: number;
}
interface Log {
  readonly id: string;
  readonly from?: string | number;
  readonly to?: string | number;
  readonly direction?: string;
  readonly length?: number;
  readonly start: string;
  readonly source_user?: string;
  readonly source_user_full_name?: string;
  readonly source_extension?: string | number;
  readonly destination_user?: string;
  readonly destination_user_full_name?: string;
  readonly destination_extension?: string | number;
  readonly custom_tag?: string;
  readonly result?: string;
  readonly recorded?: boolean;
}
interface Recording {
  readonly id: number | string;
  readonly call_id?: string;
  readonly call_direction?: string;
  readonly caller_id?: string | number;
  readonly cnam?: string;
  readonly dnis?: string | number;
  readonly download_url?: string;
  readonly duration?: number;
  readonly start: string;
  readonly extensions?: readonly (string | number)[];
  readonly file_name?: string;
  readonly file_size_in_bytes?: number;
}
interface Transcription {
  readonly recording_id: number | string;
  readonly transcription_ready?: boolean;
  readonly transcription_url?: string;
  readonly transcription_error?: string;
}
interface User {
  readonly id: number | string;
  readonly first_name?: string;
  readonly last_name?: string;
  readonly email?: string;
}

const API = 'https://api.vonage.com/t/vbc.prod';
const PAGE = 100;
/** A company recording costs two requests, and the place is saved after each page. */
const COMPANY = 50;

function vonage(ctx: Ctx, denied = 'Vonage refused this. Subscribe the application to the three APIs of step 3, and sign in as an Account Administrator.'): Http {
  return ctx.http.with({
    base: API,
    auth: accessToken(ctx, connector),
    explain: ({ status, headers }) => {
      if (status === 403) return new Problem('permission', denied, { status });
      // Vonage counts the questions of each minute and doesn't say how long to wait.
      if (status === 429 && !headers.get('retry-after')) return new Problem('limit', 'Vonage asks for a pause.', { status, retryAt: new Date(ctx.now().getTime() + 60_000) });
      return undefined;
    },
  });
}

const account = (ctx: Ctx): string => encodeURIComponent(ctx.field('account'));
const recordings = (ctx: Ctx, who = 'company_call_recordings'): string => `/call_recording/api/accounts/${account(ctx)}/${who}`;
/** Times come without a zone and are UTC. */
export const utc = (t: string): string | undefined => isoDate(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(\.\d+)?$/.test(t) ? `${t.replace(' ', 'T')}Z` : t);
const forLogs = (iso: string): string => iso.slice(0, 19).replace('T', ' ');
/** "2026-01-01T00:00:00+0000". Seconds are rounded so that nothing at the edge is lost. */
const forRecordings = (iso: string, up = false): string => `${new Date((up ? Math.ceil : Math.floor)(Date.parse(iso) / 1000) * 1000).toISOString().slice(0, 19)}+0000`;
const more = (r: Paged): boolean => (r.page ?? 1) < (r.total_pages ?? 1);

async function logs(ctx: Ctx, http: Http, r: { readonly from: string; readonly to: string; readonly page: number; readonly size?: number }): Promise<{ items: readonly Log[]; more: boolean; total?: number }> {
  const a = await http.json<Paged & { total_items?: number; _embedded?: { call_logs?: readonly Log[] } }>(`/reports/accounts/${account(ctx)}/call-logs`, { query: { 'start:gte': forLogs(r.from), 'start:lte': forLogs(r.to), page: r.page, page_size: PAGE } });
  return { items: a._embedded?.call_logs ?? [], more: more(a), total: a.total_items };
}
async function recorded(http: Http, path: string, r: { readonly from: string; readonly to: string; readonly page: number }, size = PAGE): Promise<{ items: readonly Recording[]; more: boolean; total?: number }> {
  const a = await http.json<Paged & { total_items?: number; _embedded?: { recordings?: readonly Recording[] } }>(path, { query: { 'start:gte': forRecordings(r.from), 'start:lte': forRecordings(r.to, true), order: 'start:DESC', page: r.page, page_size: size } });
  return { items: a._embedded?.recordings ?? [], more: more(a), total: a.total_items };
}
async function users(ctx: Ctx, http: Http): Promise<User[]> {
  const all: User[] = [];
  for (let page = 1; ; page++) {
    const a = await http.json<Paged & { _embedded?: { data?: readonly User[] } }>(`/provisioning/api/accounts/${account(ctx)}/users`, { query: { page, page_size: PAGE } });
    all.push(...(a._embedded?.data ?? []));
    if (!more(a)) return all.sort((x, y) => Number(x.id) - Number(y.id));
  }
}

/** So many hours a recording that an employee starts may be long. */
const DAY = 26;
/** Marks a fault with one person's recordings. */
const ONE = 'one person';
const ALLOWED = 'Vonage refuses the recordings that employees start themselves. Sign in as an Account Administrator, or choose "No" for them in this connection.';

const connector = defineConnector({
  id: 'vonage-business',
  name: 'Vonage Business Communications',
  group: 'voice',
  fields: [
    { id: 'account', label: 'VBC account number', kind: 'text', example: '913874', check: (v) => (/^\d+$/.test(v.trim()) ? undefined : 'The account number has only digits. It stands at the top of the Admin Portal.') },
    { id: 'clientId', label: 'Consumer Key', kind: 'text' },
    { id: 'clientSecret', label: 'Consumer Secret', kind: 'secret' },
    { id: 'onDemand', label: 'Copy recordings that employees start themselves', kind: 'yes-no', start: 'yes', optional: true, help: 'They are asked for person by person, once an hour. Recordings made by the rules of the company are always copied.' },
  ],
  signIn: {
    authorizeUrl: 'https://api.vonage.com/authorize',
    tokenUrl: 'https://api.vonage.com/token',
    scopes: ['openid'],
    clientId: 'clientId',
    clientSecret: 'clientSecret',
    clientAuth: 'basic',
    proofKey: false,
  },
  setup: [
    { text: 'Ask your contact at Vonage for a developer account for Vonage Business Communications. It is free, and only for the Developer Portal; it isn\'t the sign-in you use every day.', link: { label: 'Vonage: developer account', url: 'https://developer.vonage.com/en/vonage-business-cloud/getting-started/create-a-developer-account' } },
    { text: 'In the Admin Portal open Phone System, Users, Add New. Make a user only for the archive, with the User Type "Account Administrator" and "User does not need an extension", and give it a password. If your company uses single sign-on, turn it off for this user: Vonage doesn\'t allow it here.', link: { label: 'Admin Portal', url: 'https://admin.vonage.com' } },
    { text: 'Sign in to the Developer Portal with the developer account. Open Applications, Add New Application, name it Archive, and choose the highest number under "Per Token Quota"; with the usual 10 requests a minute the first copy takes days. Then open APIs, and subscribe this application to the Reports API, the CallRecording API and the Provisioning API.', link: { label: 'Developer Portal', url: 'https://apimanager.uc.vonage.com/' } },
    { text: 'Open the application, Production Keys. Tick the grant types Code and Refresh Token, paste the address below as Callback URL, and press Generate Keys. Copy the Consumer Key and the Consumer Secret into the fields.', copy: 'return-address' },
    { text: 'Press Save, and then "Sign in". Sign in as the user of step 2. The sign-in ends if the archive is switched off for more than seven days; then sign in again.' },
  ],

  async test(ctx) {
    const http = vonage(ctx);
    const now = ctx.now().getTime();
    const week = { from: new Date(now - 7 * 86_400_000).toISOString(), to: new Date(now).toISOString(), page: 1 };
    const l = await logs(ctx, http, week);
    const r = await recorded(http, recordings(ctx), week);
    let own = '';
    if (ctx.field('onDemand') !== 'no') {
      const [first] = await users(ctx, http);
      if (first) await recorded(vonage(ctx, ALLOWED), recordings(ctx, `users/${first.id}/call_recordings`), week);
      own = ' The recordings of single employees can be read, too.';
    }
    return { ok: true, message: `Works. In the last 7 days: ${l.total ?? l.items.length} calls and ${r.total ?? r.items.length} company recordings.${own}` };
  },

  async *pull(ctx, cursor) {
    const http = vonage(ctx);
    const now = ctx.now().getTime();
    const small = () => logs(ctx, http, { from: new Date(now - 60_000).toISOString(), to: new Date(now).toISOString(), page: 1 });
    const talks = (kit: Calls): TimeWalk<Log> => ({
      overlapMinutes: OVERLAP,
      page: async ({ from, to, next }) => {
        const page = Number(next ?? 1);
        const r = await logs(ctx, http, { from, to, page });
        return { items: r.items, next: r.more ? String(page + 1) : undefined };
      },
      each: (l) => logItem(ctx, kit, l),
    });
    type Heard = { readonly r: Recording; readonly words?: Transcription; readonly user?: User };
    const plan = { transcripts: true };
    const ofCompany = fromLast<Heard>((h) => utc(h.r.start), async (range) => {
      const a = await recorded(http, recordings(ctx), range, COMPANY);
      const words = await transcriptions(ctx, http, plan, a.items);
      return { items: a.items.map((r) => ({ r, words: words.get(String(r.id)) })), more: a.more };
    }, 'newest');
    const company = (kit: Calls): TimeWalk<Heard> => ({ overlapMinutes: OVERLAP, page: ofCompany, each: (h) => recordingItem(ctx, http, kit, h.r, h.words) });
    let people: User[] = [];
    let noList: Problem | undefined;
    try {
      if (ctx.field('onDemand') !== 'no') people = await users(ctx, http);
    } catch (err) {
      if (!(err instanceof Problem) || err.kind !== 'permission') throw err;
      noList = err;
    }
    const since = ctx.since ? new Date(ctx.since).toISOString() : '';
    const ownHttp = vonage(ctx, ALLOWED);
    let refused: Problem | undefined;
    let inARow = 0;
    const refusedList: Stream = {
      key: 'people',
      name: 'List of users',
      async *walk() {
        throw noList;
      },
    };
    const ofUser = (id: User['id']) => fromLast<Recording>((r) => utc(r.start), (r) => recorded(ownHttp, recordings(ctx, `users/${id}/call_recordings`), r), 'newest');
    // Each person has a place of their own, so that one in trouble doesn't hold up the others and is made up for later.
    const own = (kit: Calls, user: User): Stream => {
      const page = ofUser(user.id);
      return timeStream<Heard>(ctx, `own ${user.id}`, `Recordings of ${nameOf(user) ?? user.id}`, {
        days: 90,
        overlapMinutes: 0,
        // New ones only once an hour: every person is a question of its own. Every six hours the last day is looked at once
        // more, because a recording is listed when it ends, with the time it began.
        page: async (range) => {
          const back = earlier(range.from, 0, 6) < earlier(range.to, 0, 6) ? DAY : 2;
          const [from, to] = [[earlier(range.from, back, 1), since].sort()[1], earlier(range.to, 0, 1)];
          if (earlier(range.from, 0, 1) >= to || from >= to) return { items: [] };
          if (refused && inARow >= 3) throw refused;
          try {
            const a = await page({ from, to, next: range.next });
            inARow = 0;
            return { items: a.items.map((r) => ({ r, user })), next: a.next };
          } catch (err) {
            if (err instanceof Problem && err.kind === 'permission') [refused, inARow] = [err, inARow + 1];
            if (!(err instanceof Problem) || err.kind !== 'service') throw err;
            // Does Vonage answer at all? Then the fault is only with this person.
            await small();
            throw new Problem('service', err.message, { ...err.more, code: ONE });
          }
        },
        each: (h) => recordingItem(ctx, http, kit, h.r, undefined, h.user),
      });
    };
    yield* withCalls(ctx, cursor, {
      probe: small,
      walk: (kit, at) =>
        walkMany(
          ctx,
          at,
          [timeStream(ctx, 'calls', 'Calls', talks(kit)), timeStream(ctx, 'company', 'Company recordings', company(kit)), againStream(ctx, 'calls again', 'Calls', talks(kit)), againStream(ctx, 'company again', 'Company recordings', company(kit)), ...people.map((user) => own(kit, user)), ...(noList ? [refusedList] : [])],
          { onlyThisOne: (err) => err.kind === 'permission' || err.kind === 'gone' || err.more.code === ONE },
        ),
      async again(key, kit) {
        const [start, id, person] = key.split(' ');
        if (person) return recordingItem(ctx, http, kit, await foundAt(ofUser(person), start, (r) => String(r.id) === id), undefined, people.find((u) => String(u.id) === person) ?? { id: person });
        const { r, words } = await foundAt(ofCompany, start, (h) => String(h.r.id) === id);
        return recordingItem(ctx, http, kit, r, words);
      },
    });
  },
});
export default connector;

const nameOf = (u: User): string | undefined => [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email;
const some = (address: string | undefined, name?: string): Person[] => (address || name ? [{ ...(name ? { name } : {}), ...(address ? { address } : {}) }] : []);
const way = (d: string | undefined): 'in' | 'out' | 'internal' | undefined => (/^in(bound)?$/i.test(d ?? '') ? 'in' : /^out/i.test(d ?? '') ? 'out' : /^intra|internal/i.test(d ?? '') ? 'internal' : undefined);

function logItem(ctx: Ctx, kit: Calls, l: Log): Promise<Captured | undefined> {
  const direction = l.source_user && l.destination_user ? 'internal' : way(l.direction);
  const from = some(phone(l.from) ?? phone(l.source_extension), l.source_user_full_name || l.source_user);
  const to = some(phone(l.to) ?? phone(l.destination_extension), l.destination_user_full_name || l.destination_user);
  const seconds = l.length ?? 0;
  const result = l.result && !/^answered$/i.test(l.result) ? l.result.toLowerCase() : undefined;
  return kit.item(
    {
      account: ctx.field('account'),
      sourceId: l.id,
      kind: 'call',
      sender: from[0],
      recipients: to,
      sentAt: utc(l.start),
      direction,
      conversation: { id: l.id },
      title: callTitle(direction, seconds, result),
      original: { name: 'call.json', type: 'application/json', data: JSON.stringify(l) },
      extra: { seconds, ...(l.result ? { result: l.result } : {}), ...(l.recorded ? { recorded: 'yes' } : {}), ...(l.custom_tag ? { tag: l.custom_tag } : {}) },
    },
    { result: l.result, seconds, tag: l.custom_tag, recorded: l.recorded },
    [],
  );
}

/** The list of transcripts for one page of recordings. Companies without transcripts are refused; then nobody asks again in this run. */
async function transcriptions(ctx: Ctx, http: Http, plan: { transcripts: boolean }, page: readonly Recording[]): Promise<Map<string, Transcription>> {
  const found = new Map<string, Transcription>();
  const times = page.map((r) => utc(r.start)).filter((t): t is string => Boolean(t)).sort();
  if (!plan.transcripts || !times.length) return found;
  try {
    for (let n = 1; ; n++) {
      const a = await http.json<Paged & { _embedded?: { transcriptions?: readonly Transcription[] } }>(`${recordings(ctx)}/transcriptions`, { query: { 'start:gte': forRecordings(times[0]), 'start:lte': forRecordings(times.at(-1)!, true), page: n, page_size: PAGE } });
      for (const t of a._embedded?.transcriptions ?? []) found.set(String(t.recording_id), t);
      if (!more(a)) return found;
    }
  } catch (err) {
    if (!(err instanceof Problem) || (err.kind !== 'permission' && err.kind !== 'gone')) throw err;
    plan.transcripts = false;
    return found;
  }
}

/** The sign-in goes to Vonage only, wherever an address in an answer points. */
const ours = (url: string | undefined, other: string): string => {
  const u = url && URL.canParse(url) ? new URL(url) : undefined;
  return u?.protocol === 'https:' && u.host === 'api.vonage.com' ? u.href : `${API}${other}`;
};

async function recordingItem(ctx: Ctx, http: Http, kit: Calls, r: Recording, t?: Transcription, user?: User): Promise<Captured | undefined> {
  const parts: Array<Part | Missing> = [];
  const ending = /\.([a-z0-9]{2,4})$/i.exec(r.file_name ?? '')?.[1].toLowerCase() ?? 'mp3';
  parts.push({ name: `recording.${ending}`, type: ending === 'mp3' ? 'audio/mpeg' : ending === 'wav' ? 'audio/wav' : undefined, key: 'recording', open: async () => notAPage(await http.stream(ours(r.download_url, `/call_recording/v1/api/audio/recording/${r.id}`))) });
  let words = '';
  if (t?.transcription_ready) {
    parts.push({
      name: 'transcript.json',
      type: 'application/json',
      key: 'transcript',
      open: async () => {
        const raw = await http.text(ours(t.transcription_url, `/call_recording/v1/api/transcription/${r.id}`));
        words = said(raw);
        return Buffer.from(raw);
      },
    });
  } else if (t) parts.push({ name: 'transcript', reason: t.transcription_error ? `Vonage made no transcript: ${t.transcription_error}` : 'Vonage is still writing the transcript.', soon: !t.transcription_error });

  const direction = way(r.call_direction);
  const seconds = Math.round((r.duration ?? 0) / 1000);
  const name = user && nameOf(user);
  const item = await kit.item(
    {
      account: ctx.field('account'),
      // Vonage doesn't say that the two kinds of recordings share their numbers, so each has its own.
      sourceId: `${user ? 'own recording' : 'recording'} ${r.id}`,
      kind: 'recording',
      sender: some(phone(r.caller_id), r.cnam || (direction === 'in' ? undefined : name))[0],
      recipients: some(phone(r.dnis), direction === 'in' ? name : undefined),
      sentAt: utc(r.start),
      direction,
      conversation: r.call_id ? { id: r.call_id } : undefined,
      title: `Recording: ${callTitle(direction, seconds)}`,
      original: { name: 'recording.json', type: 'application/json', data: JSON.stringify(user ? { ...r, user } : r) },
      extra: { seconds, ...(r.extensions?.length ? { extensions: r.extensions.join(', ') } : {}), ...(name ? { 'recorded by': name } : {}) },
    },
    { seconds },
    parts,
    utc(r.start),
    `${utc(r.start)} ${r.id}${user ? ` ${user.id}` : ''}`,
  );
  // The item stays the same thing: its version follows what became of its files.
  return item && words ? Object.assign(item, { text: words }) : item;
}

/** Vonage doesn't describe the form of a transcript. The file is kept as it came; the words are taken out where they are found. */
export function said(raw: string): string {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return raw.trim();
  }
  const lines: Array<{ who?: string; text: string }> = [];
  const look = (x: unknown): void => {
    if (Array.isArray(x)) return x.forEach(look);
    if (!x || typeof x !== 'object') return;
    const row = x as Record<string, unknown>;
    const text = ['text', 'transcript', 'transcription', 'content', 'sentence'].map((k) => row[k]).find((v): v is string => typeof v === 'string' && Boolean(v.trim()));
    if (text === undefined) return Object.values(row).forEach(look);
    const who = ['speaker', 'speaker_name', 'speakerName', 'participant', 'channel'].map((k) => row[k]).find((v) => typeof v === 'string' || typeof v === 'number');
    lines.push({ who: who === undefined ? undefined : /^\d+$/.test(String(who)) ? `Speaker ${who}` : String(who), text });
  };
  if (typeof o === 'string') return o.trim();
  look(o);
  return spoken(lines);
}
