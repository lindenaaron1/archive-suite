/** Dubber: all recordings of an account, with their details and what Dubber's AI wrote down of them. */
import { defineConnector, Problem, type Captured, type Ctx, type Cursor, type Person } from '../../core/contract.js';
import type { Explained, Http } from '../../core/http.js';
import { isoDate } from '../../core/ids.js';
import { clientCredentials } from '../../core/oauth.js';
import { callTitle, earlier, notAPage, OVERLAP, phone, spoken, withCalls, withoutProof, type Calls, type Missing, type Part } from '../_shared/calls.js';
import { walkMany, type Stream } from '../../core/many.js';

interface Recording {
  readonly id: string | number;
  readonly to?: string;
  readonly from?: string;
  readonly call_type?: string;
  readonly channel?: string;
  readonly status?: string;
  readonly start_time?: string;
  readonly duration?: number;
  readonly date_created?: string;
}
interface Ai {
  readonly status?: string;
  readonly sentences?: ReadonlyArray<{ readonly speaker?: string; readonly content?: string }>;
}
interface Me {
  readonly account: string;
  readonly listener: string;
}

const PAGE = 100;
/** A new recording costs three requests, so the place is saved after so many of a page. */
const STEP = 25;
const DAY = 24;
/** Refusals that only mean "not so fast", with the time to wait in seconds: per second, per day, too busy. */
const FAST: Readonly<Record<number, number>> = { 1021: 2, 1022: 3600, 1024: 60 };

/** "au" out of "au", "https://au.dubber.net/accounts/firm" or "api.dubber.net/au/v1". */
export function regionOf(text: string): string | undefined {
  const t = text.trim().toLowerCase().replace(/^https?:\/\//, '');
  const m = /^api\.dubber\.net\/([a-z0-9-]+)/.exec(t) ?? /^([a-z0-9-]+)\.dubber\.net/.exec(t) ?? /^([a-z][a-z0-9-]{1,11})$/.exec(t);
  return m?.[1] === 'www' || m?.[1] === 'api' ? undefined : m?.[1];
}

/** Dubber says "too fast" with 403 and a number of its own. */
function pause(ctx: Ctx, { status, json, text, headers }: Explained): Problem | undefined {
  const code = Number((json as { code?: number } | undefined)?.code);
  const said = `${headers.get('x-mashery-error-code') ?? ''} ${text.slice(0, 300)}`;
  const seconds = FAST[code] ?? (status !== 403 ? undefined : /OVER_QPS|per second/i.test(said) ? FAST[1021] : /OVER_RATE|rate limit/i.test(said) ? FAST[1022] : undefined);
  return seconds ? new Problem('limit', 'Dubber asks for a pause.', { status, ...(headers.get('retry-after') ? {} : { retryAt: new Date(ctx.now().getTime() + seconds * 1000) }) }) : undefined;
}

function dubber(ctx: Ctx): Http {
  const base = `https://api.dubber.net/${regionOf(ctx.field('region'))}/v1`;
  const ask = clientCredentials(ctx, { tokenUrl: `${base}/token`, id: ctx.field('clientId'), secret: ctx.field('clientSecret'), extra: { grant_type: 'password', username: ctx.field('authId'), password: ctx.field('authToken') } });
  let token = '';
  let until = 0;
  return ctx.http.with({
    base,
    // A token is good for four minutes only.
    auth: async (fresh) => {
      if (fresh || ctx.now().getTime() >= until) {
        token = await ask(true);
        until = ctx.now().getTime() + 180_000;
      }
      return token;
    },
    explain: (a) => {
      const { status } = a;
      const code = Number((a.json as { code?: number } | undefined)?.code);
      const slow = pause(ctx, a);
      if (slow) return slow;
      if ([1003, 1019, 1020, 1023, 1038, 1039].includes(code)) return new Problem('key', 'Dubber refused the key or the Auth ID. Check all four values, and that the key from the developer portal is approved for this region.', { status });
      if (status === 403) return new Problem('permission', 'Dubber refused this. The Auth ID has to belong to an Administrator, and the plan has to include the API (Premium).', { status, code: String(code || '') });
      return undefined;
    },
  });
}

/** One recording, with an address for its file that is good for a short time. */
const one = (http: Http, me: Me, id: Recording['id']) => http.json<Recording & { readonly recording_url?: string }>(`/recordings/${encodeURIComponent(id)}`, { query: { listener: me.listener } });

const last = (address: string | undefined): string | undefined => address?.split('/').filter(Boolean).at(-1);

async function whoAmI(http: Http): Promise<Me & { readonly role?: string }> {
  const p = await http.json<{ account?: string; username?: string; role?: string }>('/profile');
  const account = last(p.account);
  if (!account || !p.username) throw new Problem('format', 'Dubber didn\'t say to which account this Auth ID belongs.');
  return { account: decodeURIComponent(account), listener: p.username, role: p.role };
}

/** The newest ones, or the ones before one of these marks. A recording that was deleted is no longer good as a mark. */
async function list(http: Http, me: Me, marks: readonly string[]): Promise<readonly Recording[]> {
  for (const before_id of [...marks, undefined]) {
    try {
      const r = await http.json<{ recordings?: readonly Recording[] }>(`/accounts/${encodeURIComponent(me.account)}/recordings`, { query: { count: PAGE, before_id } });
      return r.recordings ?? [];
    } catch (err) {
      if (before_id === undefined || !(err instanceof Problem) || ![400, 404].includes(err.more.status ?? 0)) throw err;
    }
  }
  return [];
}
const marksOf = (page: readonly Recording[]): string[] => [1, 2, 5, 25, 100].flatMap((n) => page.at(-n)?.id ?? []).map(String);

const timeOf = (t: string | undefined): string => {
  const n = Date.parse(t ?? '');
  return Number.isNaN(n) ? '' : new Date(n).toISOString();
};
const made = (r: Recording): string => timeOf(r.date_created ?? r.start_time);
const newest = (page: readonly Recording[], other: string): string => page.map(made).reduce((a, b) => (a > b ? a : b), other);
const before = (t: string, minutes: number): string => (t ? new Date(Date.parse(t) - minutes * 60_000).toISOString() : '');

export default defineConnector({
  id: 'dubber',
  name: 'Dubber',
  group: 'voice',
  fields: [
    { id: 'region', label: 'Region', kind: 'text', example: 'au', help: 'The first word of the address you see when you are signed in to Dubber, such as "au" in au.dubber.net.', check: (v) => (regionOf(v) ? undefined : 'Only the first word of the address, such as au.') },
    { id: 'clientId', label: 'Key of the developer portal', kind: 'secret' },
    { id: 'clientSecret', label: 'Secret of the developer portal', kind: 'secret' },
    { id: 'authId', label: 'Auth ID', kind: 'text' },
    { id: 'authToken', label: 'Auth Token', kind: 'secret' },
  ],
  setup: [
    { text: 'Ask your contact at Dubber if your plan includes the API (Premium). Then register at Dubber\'s developer portal, and create an application there for your region. When Dubber has approved it, copy its Key and its Secret into the fields.', link: { label: 'Dubber developer portal', url: 'https://developer.dubber.net/' } },
    { text: 'Sign in to Dubber as an Administrator of the account. Open the settings, and there the tab API. Copy the Auth ID and the Auth Token into the fields.', link: { label: 'Dubber: getting started', url: 'https://support.dubber.net/hc/en-us/articles/6848053489551-Dubber-API-Getting-Started-Guide' } },
    { text: 'Fill in the region, press Test, then Save. The Auth Token has all rights of this Administrator; the archive only reads.' },
  ],

  async test(ctx) {
    const http = dubber(ctx);
    const me = await whoAmI(http);
    if (!/admin/i.test(me.role ?? '')) return { ok: false, message: `This Auth ID belongs to a ${me.role ?? 'person'}, who doesn't see all recordings. Use the one of an Administrator.` };
    const page = await list(http, me, []);
    if (page[0]) await http.json(`/recordings/${page[0].id}`, { query: { listener: me.listener } });
    return { ok: true, message: `Works for the account ${me.account}. ${page.length ? `It has ${page.length === PAGE ? `${PAGE} or more` : page.length} recordings.` : 'It has no recordings yet.'}` };
  },

  async *pull(ctx, cursor) {
    const http = dubber(ctx);
    const me = await whoAmI(http);
    const plan = { words: true };
    yield* withCalls(ctx, cursor, {
      probe: () => whoAmI(http),
      walk: (kit, at) => walkMany(ctx, at, [recordings(ctx, http, kit, plan, me), again(ctx, http, kit, plan, me)]),
      again: async (id, kit) => item(ctx, http, kit, plan, me, await one(http, me, id)),
    });
  },
});

type Place = {
  /** When the newest recording was made that is copied. */
  seen: string;
  run?: { until: string; top: string; marks: string[] };
  old?: { marks: string[]; open: true };
};

/** One page in steps. Its marks move on with each step in which something was copied. */
async function* inSteps(page: readonly Recording[], s: { marks: string[] }, one: (r: Recording) => Promise<Captured | undefined>, place: () => Cursor): AsyncGenerator<Captured | Cursor> {
  for (let i = 0; i < page.length; i += STEP) {
    let some = false;
    for (const r of page.slice(i, i + STEP)) {
      const x = await one(r);
      if (!x) continue;
      some = true;
      yield x;
    }
    if (!some || i + STEP >= page.length) continue;
    s.marks = marksOf(page.slice(0, i + STEP));
    yield place();
  }
}

/** Dubber lists the newest first and can't be asked by time. New ones: from the top down to what is known. Older ones: on from the last place. */
function recordings(ctx: Ctx, http: Http, kit: Calls, plan: { words: boolean }, me: Me): Stream {
  const since = ctx.since ? new Date(ctx.since).toISOString() : '';
  let unknown = false;
  const one = async (r: Recording): Promise<Captured | undefined> => {
    if (since && timeOf(r.start_time ?? r.date_created) < since) return undefined;
    // What was missing is looked for once more a day later, all together.
    if (await ctx.known({ account: me.account, sourceId: String(r.id) })) return undefined;
    unknown = true;
    return item(ctx, http, kit, plan, me, r);
  };
  return {
    key: 'recordings',
    name: 'Recordings',
    async *walk(cursor, older) {
      const s = (cursor ? structuredClone(cursor) : { seen: '', old: { marks: [], open: true } }) as Place;
      const place = () => ({ cursor: structuredClone(s), ...(s.run || s.old ? {} : { done: true }) });
      if (cursor && (s.run || !older)) {
        s.run ??= { until: before(s.seen, OVERLAP), top: s.seen, marks: [] };
        while (s.run) {
          const page = await list(http, me, s.run.marks);
          s.run.top = newest(page, s.run.top);
          unknown = false;
          yield* inSteps(page, s.run, one, place);
          // A recording can be listed late with an old time, so the time alone doesn't end the search.
          if (page.length < PAGE || (!unknown && made(page.at(-1)!) < s.run.until)) {
            s.seen = s.run.top;
            s.run = undefined;
          } else s.run.marks = marksOf(page);
          yield place();
        }
      }
      while (s.old) {
        const page = await list(http, me, s.old.marks);
        if (!s.old.marks.length) s.seen = newest(page, s.seen);
        yield* inSteps(page, s.old, one, place);
        if (page.length < PAGE || made(page.at(-1)!) < since) s.old = undefined;
        else s.old.marks = marksOf(page);
        yield place();
      }
    },
  };
}

/** Every six hours: recordings that are a day old, once more. Files and transcripts come later than the recording. */
function again(ctx: Ctx, http: Http, kit: Calls, plan: { words: boolean }, me: Me): Stream {
  return {
    key: 'again',
    name: 'Recordings',
    async *walk(cursor) {
      const now = ctx.now().toISOString();
      const s = (cursor ? structuredClone(cursor) : { to: earlier(now, 0, 6) }) as { to: string; run?: { from: string; to: string; marks: string[] } };
      if (!s.run && earlier(now, 0, 6) > s.to) s.run = { from: earlier(s.to, DAY, 6), to: earlier(now, DAY, 6), marks: [] };
      while (s.run) {
        const run = s.run;
        const page = await list(http, me, run.marks);
        yield* inSteps(page, run, async (r) => (made(r) >= run.from && made(r) < run.to ? item(ctx, http, kit, plan, me, r) : undefined), () => ({ cursor: structuredClone(s) }));
        if (page.length < PAGE || made(page.at(-1)!) < s.run.from) {
          s.to = new Date(Date.parse(s.run.to) + DAY * 3_600_000).toISOString();
          s.run = undefined;
        } else s.run.marks = marksOf(page);
        yield { cursor: structuredClone(s), ...(s.run ? {} : { done: true }) };
      }
      if (!cursor) yield { cursor: structuredClone(s), done: true };
    },
  };
}

/** A side of the call is a number or a name. */
const side = (t: string | undefined): Person | undefined => (!t ? undefined : /^\+?[\d\s().-]{3,}$/.test(t) ? { address: phone(t) } : t.includes('@') ? { address: t.toLowerCase() } : { name: t });

async function item(ctx: Ctx, http: Http, kit: Calls, plan: { words: boolean }, me: Me, r: Recording): Promise<Captured | undefined> {
  const said = await kit.attempt(() => ai(http, plan, me, r));
  const heard = 'value' in said ? said.value : undefined;
  const words = spoken((heard?.sentences ?? []).map((s) => ({ who: s.speaker, text: s.content })));
  const parts: Array<Part | Missing> = [];
  if (r.status && !/^active$/i.test(r.status)) parts.push({ name: 'recording.mp3', reason: `Dubber has no file for this recording (${r.status}).`, soon: true });
  else {
    parts.push({
      name: 'recording.mp3',
      type: 'audio/mpeg',
      key: 'recording',
      open: async () => {
        const { recording_url } = await one(http, me, r.id);
        if (!recording_url) throw new Problem('gone', 'Dubber gave no file for this recording.');
        // The address is its own key and good for a short time. A refusal says nothing about the rights of the Auth ID.
        const files = ctx.http.with({ explain: (a) => pause(ctx, a) ?? ([401, 403].includes(a.status) ? new Problem('service', 'The address Dubber gave for this file doesn\'t open.', { status: a.status }) : undefined) });
        return notAPage(await files.stream(recording_url));
      },
    });
  }
  if ('reason' in said) parts.push({ name: 'transcript', ...said });
  const direction = /^in/i.test(r.call_type ?? '') ? 'in' : /^out/i.test(r.call_type ?? '') ? 'out' : /^intern/i.test(r.call_type ?? '') ? 'internal' : undefined;
  const to = side(r.to);
  return kit.item(
    {
      account: me.account,
      sourceId: String(r.id),
      kind: 'recording',
      sender: side(r.from),
      recipients: to ? [to] : [],
      sentAt: isoDate(timeOf(r.start_time ?? r.date_created) || undefined),
      direction,
      title: `Recording: ${callTitle(direction, r.duration)}`,
      text: words || undefined,
      original: { name: 'recording.json', type: 'application/json', data: withoutProof(heard ? { ...r, ai: heard } : r, /^recording_url$/) },
      extra: { seconds: r.duration ?? 0, ...(r.channel ? { channel: r.channel } : {}) },
    },
    { words },
    parts,
    made(r),
  );
}

/** Not found: nothing was written down (yet). Not in the plan: nobody asks again in this run. */
async function ai(http: Http, plan: { words: boolean }, me: Me, r: Recording): Promise<Ai | undefined> {
  if (!plan.words) return undefined;
  try {
    return await http.json<Ai>(`/accounts/${encodeURIComponent(me.account)}/recordings/${r.id}/ai`);
  } catch (err) {
    if (!(err instanceof Problem) || (err.kind !== 'gone' && err.kind !== 'permission')) throw err;
    if (err.kind === 'permission') plan.words = false;
    return undefined;
  }
}
