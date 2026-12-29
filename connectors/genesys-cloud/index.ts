/**
 * Genesys Cloud: every conversation of the organization with its recordings, by phone, e-mail, chat and message. The query
 * gives what ended just now. The jobs give everything before that, and each day once more, for what Genesys finished later.
 */
import { defineConnector, Problem, type Captured, type Ctx, type Person } from '../../core/contract.js';
import { TRIED_AGAIN, type Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import { clientCredentials } from '../../core/oauth.js';
import type { TimeRange, TimeWalk } from '../../core/paging.js';
import { htmlToText } from '../../core/text.js';
import { callTitle, DAYS_WORKING, earlier, OVERLAP, spoken, withCalls, withoutProof, type Calls, type Missing, type Part } from '../_shared/calls.js';
import { inPieces, timeStream, walkMany, type Stream } from '../../core/many.js';

interface Session {
  readonly mediaType?: string;
  readonly direction?: string;
  readonly ani?: string;
  readonly dnis?: string;
  readonly addressFrom?: string;
  readonly addressTo?: string;
  readonly remote?: string;
  readonly recording?: boolean;
  /** An agent recorded a part of the call by hand. */
  readonly snippetRecording?: boolean;
}
interface Participant {
  readonly participantName?: string;
  readonly purpose?: string;
  readonly userId?: string;
  readonly sessions?: readonly Session[];
}
interface Conversation {
  readonly conversationId: string;
  readonly conversationStart: string;
  readonly conversationEnd?: string;
  readonly originatingDirection?: string;
  readonly participants?: readonly Participant[];
}
interface EmailAddress {
  readonly email?: string;
  readonly name?: string;
}
interface Recording {
  readonly id: string;
  readonly media?: string;
  readonly fileState?: string;
  readonly recordingErrorStatus?: string;
  readonly mediaUris?: Readonly<Record<string, { readonly mediaUri?: string }>>;
  readonly transcript?: ReadonlyArray<{ readonly from?: string; readonly body?: string; readonly utc?: string; readonly bodyType?: string; readonly user?: { readonly name?: string } }>;
  readonly emailTranscript?: ReadonlyArray<{ readonly subject?: string; readonly textBody?: string; readonly htmlBody?: string; readonly from?: EmailAddress; readonly to?: readonly EmailAddress[]; readonly time?: string }>;
  readonly messagingTranscript?: ReadonlyArray<{ readonly from?: string; readonly fromUser?: { readonly name?: string }; readonly messageText?: string; readonly timestamp?: string; readonly purpose?: string }>;
}

const REGIONS: ReadonlyArray<readonly [string, string]> = [
  ['mypurecloud.com', 'Americas: US East (mypurecloud.com)'],
  ['usw2.pure.cloud', 'Americas: US West (usw2.pure.cloud)'],
  ['use2.us-gov-pure.cloud', 'Americas: US East 2, government (use2.us-gov-pure.cloud)'],
  ['cac1.pure.cloud', 'Americas: Canada (cac1.pure.cloud)'],
  ['sae1.pure.cloud', 'Americas: Sao Paulo (sae1.pure.cloud)'],
  ['mypurecloud.ie', 'Europe: Ireland (mypurecloud.ie)'],
  ['euw2.pure.cloud', 'Europe: London (euw2.pure.cloud)'],
  ['mypurecloud.de', 'Europe: Frankfurt (mypurecloud.de)'],
  ['euc2.pure.cloud', 'Europe: Zurich (euc2.pure.cloud)'],
  ['mec1.pure.cloud', 'Middle East: UAE (mec1.pure.cloud)'],
  ['aps1.pure.cloud', 'Asia Pacific: Mumbai (aps1.pure.cloud)'],
  ['mypurecloud.jp', 'Asia Pacific: Tokyo (mypurecloud.jp)'],
  ['apne2.pure.cloud', 'Asia Pacific: Seoul (apne2.pure.cloud)'],
  ['apne3.pure.cloud', 'Asia Pacific: Osaka (apne3.pure.cloud)'],
  ['mypurecloud.com.au', 'Asia Pacific: Sydney (mypurecloud.com.au)'],
];

/** A conversation costs several requests and sometimes a wait, and the place is saved after each page. */
const PAGE = 20;
const DAY = 86_400_000;
/** After so many jobs in a row that Genesys gave up, the next one is asked for only after so long. */
const JOBS = 3;
const PAUSE = 6 * 3_600_000;
/** Genesys fills the store for the jobs once a night. Only when it is behind for longer than this, the person is told. */
const LATE = 3 * DAY;
const JOB = '/analytics/conversations/details/jobs';
const RIGHTS = 'Analytics > Conversation Detail > View, Recording > Recording > View, Recording > Screen Recording > View and Recording > Snippet Recording > View';

function genesys(ctx: Ctx): Http {
  const region = REGIONS.some(([r]) => r === ctx.field('region')) ? ctx.field('region') : REGIONS[0][0];
  return ctx.http.with({
    base: `https://api.${region}/api/v2`,
    auth: clientCredentials(ctx, { tokenUrl: `https://login.${region}/oauth/token`, id: ctx.field('clientId'), secret: ctx.field('clientSecret'), clientAuth: 'basic' }),
    explain: ({ status, json, text }) => {
      const more = { status, code: typeof json?.code === 'string' ? json.code : undefined };
      if (status === 401) return new Problem('key', 'Genesys Cloud refused the sign-in. Check the client ID, the client secret and the region.', more);
      if (status === 403) return new Problem('permission', `Genesys Cloud doesn't allow this. The role of the OAuth client needs ${RIGHTS}, for all divisions.`, more);
      const wait = status === 429 ? /in \[(\d+)\] seconds/.exec(text) : null;
      if (wait) return new Problem('limit', 'Genesys Cloud asks for a pause.', { ...more, retryAt: new Date(ctx.now().getTime() + (Number(wait[1]) + 1) * 1000) });
      return undefined;
    },
  });
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * What ended in this time. Genesys lists by the day a conversation began, so days before are asked too; the ones that ended
 * last come first. A conversation that went on for longer is found by the daily job.
 */
const ended = (http: Http) =>
  inPieces<Conversation>(3, async (r) => {
    const pageNumber = Number(r.next ?? 1);
    const { conversations = [] } = await http.json<{ conversations?: readonly Conversation[] }>('/analytics/conversations/details/query', {
      json: { interval: `${iso(Date.parse(r.from) - 3 * DAY)}/${r.to}`, order: 'desc', orderBy: 'conversationEnd', paging: { pageSize: PAGE, pageNumber } },
    });
    const past = conversations.some((c) => c.conversationEnd && c.conversationEnd < r.from);
    return {
      items: conversations.filter((c) => c.conversationEnd && c.conversationEnd >= r.from && c.conversationEnd <= r.to),
      next: past || conversations.length < PAGE ? undefined : String(pageNumber + 1),
    };
  });

/**
 * Everything that went on in this time, from a job that Genesys works on for a while. `next`: "job" or "job mark". A job
 * that comes after one Genesys gave up has their number and its own time behind it: "job~1~1772442000000".
 */
const fromJob = (ctx: Ctx, http: Http) => async (r: TimeRange): Promise<{ items: readonly Conversation[]; next?: string }> => {
  const since = ctx.since ? new Date(ctx.since).toISOString() : '';
  // What Genesys gives to jobs is up to a day old.
  const [begin, to] = [earlier(r.from, 24, 24), earlier(r.to, 24, 24)];
  const from = begin < since ? since : begin;
  if (from >= to) return { items: [] };
  const [saved, mark] = r.next?.split(' ') ?? [];
  const [job, failed = '0', asked = '0'] = saved?.split('~') ?? [];
  const ask = async () => (await http.json<{ jobId: string }>(JOB, { json: { interval: `${from}/${to}`, order: 'asc', orderBy: 'conversationStart' } })).jobId;
  // The number of the job is saved at once, so that a run that ends while waiting doesn't ask everything again.
  if (!job) {
    // A job would leave out without a word what isn't in the store yet.
    const there = await filled(http);
    if (there < Date.parse(to)) throw late(there);
    return { items: [], next: await ask() };
  }
  if (!mark) {
    for (let n = 0; ; n++) {
      const { state, errorMessage } = await http.json<{ state: string; errorMessage?: string }>(`${JOB}/${encodeURIComponent(job)}`);
      if (state === 'FULFILLED') break;
      if (state === 'EXPIRED') throw new Problem('gone', 'The result of this question to Genesys Cloud has run out.', { status: 410 });
      if (state === 'FAILED' || state === 'CANCELLED') {
        const count = Number(failed) + 1;
        const now = ctx.now().getTime();
        if (count < JOBS || now - Number(asked) > PAUSE) return { items: [], next: `${await ask()}~${count}~${now}` };
        throw new Problem('gone', `Genesys Cloud gave up listing the conversations from ${from.slice(0, 10)} to ${to.slice(0, 10)}, ${count} times in a row (${state.toLowerCase()}${errorMessage ? `: ${errorMessage.slice(0, 200)}` : ''}). It is asked again every six hours. New conversations are copied.`);
      }
      if (n >= 5) return { items: [], next: saved };
      await ctx.wait(3000);
    }
  }
  const a = await http.json<{ conversations?: readonly Conversation[]; cursor?: string }>(`${JOB}/${encodeURIComponent(job)}/results`, { query: { pageSize: PAGE, cursor: mark && decodeURIComponent(mark) } });
  return { items: a.conversations ?? [], next: a.cursor ? `${saved} ${encodeURIComponent(a.cursor)}` : undefined };
};

/** Up to when Genesys has filled the store for the jobs. */
const filled = async (http: Http): Promise<number> => Date.parse((await http.json<{ dataAvailabilityDate?: string }>(`${JOB}/availability`)).dataAvailabilityDate ?? '') || Infinity;
const late = (there: number): Problem => new Problem('gone', `Genesys Cloud hasn't got its list of all conversations ready: it ends on ${iso(there).slice(0, 10)}. The rest is asked for by itself. New conversations are copied.`);

/** The walk through the jobs. It goes as far as the store is filled, and from there on once there is more. */
const byJobs = (ctx: Ctx, http: Http, each: TimeWalk<Conversation>['each']): Stream => ({
  key: 'all',
  name: 'Conversations',
  async *walk(cursor, older) {
    let now = ctx.now().getTime();
    const { newTo } = (cursor ?? {}) as { newTo?: string };
    // Within a day there is no new job to ask for.
    if (!newTo || earlier(newTo, 0, 24) < earlier(iso(now), 0, 24)) {
      const there = await filled(http);
      if (now - there > LATE) ctx.problemWith('Conversations', late(there));
      // The jobs stay a day behind.
      now = Math.min(now, there + DAY);
    }
    const until = Object.create(ctx, { now: { value: () => new Date(now) } }) as Ctx;
    yield* timeStream<Conversation>(until, 'all', 'Conversations', { overlapMinutes: 0, page: fromJob(ctx, http), each }).walk(cursor, older);
  },
});

export default defineConnector({
  id: 'genesys-cloud',
  name: 'Genesys Cloud',
  group: 'voice',
  fields: [
    { id: 'region', label: 'Region', kind: 'choice', start: REGIONS[0][0], choices: REGIONS.map(([value, label]) => ({ value, label })), help: 'The end of the address you use for Genesys Cloud, such as apps.mypurecloud.com.' },
    { id: 'clientId', label: 'Client ID', kind: 'text', example: '00000000-0000-0000-0000-000000000000' },
    { id: 'clientSecret', label: 'Client Secret', kind: 'secret' },
  ],
  setup: [
    { text: `Sign in to Genesys Cloud as an administrator. Open Menu, User Management, Roles and Permissions. Press "Add Role", name it archive, and tick these on the tab Permissions: ${RIGHTS}. If your organization hides sensitive data in recordings, add Recording > Recording > View Sensitive Data, or the hidden parts stay hidden in the archive too.`, link: { label: 'Genesys Cloud: add roles', url: 'https://help.genesys.cloud/articles/add-roles/' } },
    { text: 'Give this role to yourself too, for all divisions. Genesys Cloud lets you give an OAuth client only roles you have.' },
    { text: 'Open Menu, IT and Integrations, OAuth. Press "Add client", name it archive, choose "Client Credentials" and press Next.', link: { label: 'Genesys Cloud: create an OAuth client', url: 'https://help.genesys.cloud/articles/create-an-oauth-client/' } },
    { text: 'Choose the role archive, and all divisions for it: at first only the division Home is chosen. Leave the allowed IP addresses empty and press Next. Leave the token duration as it is, press Next, and then Save.' },
    { text: 'Copy the Client ID and the Client Secret into the fields. Genesys Cloud shows the secret only once. Choose your region and press Test.' },
  ],

  async test(ctx) {
    const http = genesys(ctx);
    const now = ctx.now().getTime();
    const a = await http.json<{ conversations?: readonly Conversation[]; totalHits?: number }>('/analytics/conversations/details/query', { json: { interval: `${iso(now - 6 * DAY)}/${iso(now)}`, order: 'desc', orderBy: 'conversationEnd', paging: { pageSize: 100, pageNumber: 1 } } });
    const list = a.conversations ?? [];
    const one = list.find((c) => c.conversationEnd && recorded(c));
    if (one) await recordings(ctx, http, one.conversationId, 1);
    const n = a.totalHits ?? list.length;
    return { ok: true, message: `Works. In the last 6 days there were ${n} ${n === 1 ? 'conversation' : 'conversations'}${one ? ', and recordings can be read' : '. None of the latest has a recording, so the right to read recordings couldn\'t be tried'}.` };
  },

  async *pull(ctx, cursor) {
    const http = genesys(ctx);
    const probe = () => http.json<{ id?: string }>('/organizations/me');
    const { id: account } = await probe();
    if (!account) throw new Problem('format', 'Genesys Cloud didn\'t say to which organization this client belongs.');
    const names = new Map<string, Promise<string | undefined>>();
    const since = ctx.since ? Date.parse(ctx.since) : 0;
    yield* withCalls(ctx, cursor, {
      probe,
      walk: (calls, at) => {
        const each = (c: Conversation) => conversation({ ctx, http, calls, names, account }, c);
        return walkMany(ctx, at, [
          timeStream<Conversation>(ctx, 'new', 'Conversations', { overlapMinutes: OVERLAP, days: 3, earliest: iso(Math.max(since, ctx.now().getTime() - 3 * DAY)), page: ended(http), each }),
          byJobs(ctx, http, each),
        ]);
      },
      again: async (id, calls) => conversation({ ctx, http, calls, names, account }, await http.json<Conversation>(`/analytics/conversations/${encodeURIComponent(id)}/details`)),
    });
  },
});

interface Work {
  readonly ctx: Ctx;
  readonly http: Http;
  readonly calls: Calls;
  readonly names: Map<string, Promise<string | undefined>>;
  /** The organization's own number. */
  readonly account: string;
}

/** Only these leave something behind besides the details. */
const WRITTEN = ['chat', 'email', 'message', 'internalmessage'];
const sessions = (c: Conversation): Session[] => (c.participants ?? []).flatMap((p) => p.sessions ?? []);
const recorded = (c: Conversation): boolean => sessions(c).some((s) => s.recording === true || s.snippetRecording === true || WRITTEN.includes(s.mediaType ?? ''));

/** The recordings of one conversation. Genesys may have to convert them first; undefined: it is still at work. */
async function recordings(ctx: Ctx, http: Http, id: string, tries = 3): Promise<readonly Recording[] | undefined> {
  for (let n = 0; n < tries; n++) {
    if (n) await ctx.wait(5000);
    const r = await http.jsonWithHeaders<readonly Recording[]>(`/conversations/${encodeURIComponent(id)}/recordings`, { query: { formatId: 'WEBM', maxWaitMs: 5000 } });
    if (r.status !== 202) return r.body ?? [];
  }
  return undefined;
}

/** A chat, message or e-mail as a file, with its attachments. */
async function written({ ctx, http }: Work, conversationId: string, id: string): Promise<AsyncIterable<Uint8Array>> {
  for (let n = 0; ; n++) {
    if (n) await ctx.wait(5000);
    const r = await http.jsonWithHeaders<Recording>(`/conversations/${encodeURIComponent(conversationId)}/recordings/${encodeURIComponent(id)}`, { query: { formatId: 'NONE', emailFormatId: 'EML', chatFormatId: 'ZIP', messageFormatId: 'ZIP', download: true } });
    const uri = Object.values(r.body?.mediaUris ?? {})[0]?.mediaUri;
    if (r.status !== 202 && uri) return ctx.http.stream(uri);
    if (r.status !== 202) throw new Problem('gone', 'Genesys Cloud didn\'t hand out this file.');
    if (n >= 2) throw new Problem('gone', 'Genesys Cloud was still preparing this file.', { code: TRIED_AGAIN });
  }
}

const STATES: Readonly<Record<string, string>> = {
  ARCHIVED: 'The recording is in the long-term archive of Genesys Cloud. Restore it there; a new copy is made if that is done within a day after the conversation.',
  DELETED: 'The recording was deleted at Genesys Cloud.',
  ERROR: 'Genesys Cloud has a fault with this recording.',
};

const bare = (address?: string): string | undefined => address?.replace(/^(tel|sips?):/i, '') || undefined;

async function conversation(work: Work, c: Conversation): Promise<Captured | undefined> {
  const { ctx, http, calls, names, account } = work;
  const all = sessions(c);
  const parts: Array<Part | Missing> = [];
  let list: readonly Recording[] = [];
  if (recorded(c)) {
    const r = await calls.attempt(async () => {
      try {
        return await recordings(ctx, http, c.conversationId);
      } catch (err) {
        if (err instanceof Problem && err.kind === 'gone') return [];
        throw err;
      }
    });
    if ('reason' in r) parts.push({ name: 'recordings', ...r });
    else if (!r.value) parts.push({ name: 'recordings', reason: 'Genesys Cloud was still preparing the recordings.', soon: true, again: DAYS_WORKING });
    else {
      list = r.value;
      if (!list.length) parts.push({ name: 'recordings', reason: 'Genesys Cloud has no recording for this conversation, or doesn\'t show it to this client.', soon: true });
    }
  }
  const count: Record<string, number> = {};
  for (const r of list) {
    const media = r.media === 'messaging' ? 'message' : (r.media ?? 'audio');
    const name = (ending: string) => {
      const base = media === 'audio' ? 'recording' : media;
      count[base] = (count[base] ?? 0) + 1;
      return `${base}${count[base] > 1 ? ` ${count[base]}` : ''}${ending}`;
    };
    const state = r.fileState ?? 'AVAILABLE';
    if (r.recordingErrorStatus) parts.push({ name: name('.eml'), reason: `Genesys Cloud can't hand out this recording (${r.recordingErrorStatus}).` });
    else if (state !== 'AVAILABLE' && state !== 'RESTORED') parts.push({ name: name(''), reason: STATES[state] ?? `Genesys Cloud was still working on this recording (${state.toLowerCase()}).`, ...(STATES[state] ? {} : { soon: true, again: DAYS_WORKING }) });
    else if (['chat', 'message', 'email'].includes(media)) {
      const words = r.transcript ?? r.emailTranscript ?? r.messagingTranscript;
      parts.push({ name: name(media === 'email' ? '.eml' : '.zip'), key: `${r.id} ${words ? versionOf({ words }) : ''}`, open: () => written(work, c.conversationId, r.id) });
    } else {
      const uris = Object.entries(r.mediaUris ?? {}).filter(([, m]) => m.mediaUri);
      if (!uris.length) parts.push({ name: name('.webm'), reason: 'Genesys Cloud has nothing to play for this recording.', soon: true });
      for (const [key, m] of uris) parts.push({ name: name('.webm'), type: media === 'screen' ? 'video/webm' : 'audio/webm', key: `${r.id} ${key}`, open: () => ctx.http.stream(m.mediaUri!) });
    }
  }

  const { text, subject } = wordsOf(list);
  const who = await people(http, calls, names, c);
  const written_ = all.map((s) => s.mediaType ?? '').find((t) => WRITTEN.includes(t));
  const seconds = c.conversationEnd ? Math.round((Date.parse(c.conversationEnd) - Date.parse(c.conversationStart)) / 1000) : 0;
  const media = [...new Set(all.map((s) => s.mediaType).filter((t): t is string => Boolean(t)))];
  return calls.item(
    {
      account,
      sourceId: c.conversationId,
      kind: written_ ? 'message' : 'call',
      ...who,
      sentAt: c.conversationStart,
      conversation: { id: c.conversationId },
      title: written_ ? (subject ?? (written_ === 'chat' ? 'Chat' : written_ === 'email' ? 'E-mail' : 'Message conversation')) : callTitle(who.direction, seconds),
      text: text || undefined,
      original: { name: 'conversation.json', type: 'application/json', data: withoutProof(list.length ? { ...c, recordings: list } : c, /^mediaUri$/) },
      extra: { media: media.join(', '), ...(c.conversationEnd ? { seconds } : { ended: false }) },
    },
    { ended: Boolean(c.conversationEnd) },
    parts,
    c.conversationEnd ?? c.conversationStart,
  );
}

function wordsOf(list: readonly Recording[]): { text: string; subject?: string } {
  const out: string[] = [];
  let subject: string | undefined;
  for (const r of list) {
    if (r.transcript?.length) out.push(spoken(r.transcript.filter((m) => !m.bodyType || m.bodyType === 'STANDARD').map((m) => ({ who: m.user?.name ?? m.from, text: m.body }))));
    if (r.messagingTranscript?.length) out.push(spoken(r.messagingTranscript.map((m) => ({ who: m.fromUser?.name ?? bare(m.from), text: m.messageText }))));
    for (const m of r.emailTranscript ?? []) {
      subject ??= m.subject;
      const to = (m.to ?? []).map((t) => t.email).filter(Boolean).join(', ');
      out.push([`From: ${m.from?.email ?? ''}${to ? `, to: ${to}` : ''}`, m.subject ?? '', m.textBody || (m.htmlBody ? htmlToText(m.htmlBody) : '')].filter(Boolean).join('\n'));
    }
  }
  return { text: out.filter(Boolean).join('\n\n'), subject };
}

/** The customer on one side, the line and the employees on the other. */
async function people(http: Http, calls: Calls, names: Map<string, Promise<string | undefined>>, c: Conversation): Promise<Pick<Captured, 'sender' | 'recipients' | 'direction'>> {
  const outer = (c.participants ?? []).find((p) => p.purpose === 'customer' || p.purpose === 'external');
  const s = outer?.sessions?.[0];
  const out = c.originatingDirection === 'outbound';
  const [caller, called] = [bare(s?.addressFrom ?? s?.ani), bare(s?.addressTo ?? s?.dnis)];
  const customer: Person | undefined = outer && { ...(outer.participantName ? { name: outer.participantName } : {}), address: (out ? called : caller) ?? bare(s?.remote) };
  const line = out ? caller : called;
  const staff: Person[] = [];
  for (const p of c.participants ?? []) {
    if ((p.purpose !== 'agent' && p.purpose !== 'user') || !p.userId || staff.some((x) => x.address === p.userId)) continue;
    if (!names.has(p.userId)) names.set(p.userId, nameOf(http, calls, p.userId));
    staff.push({ name: p.participantName ?? (await names.get(p.userId)), address: p.userId });
  }
  const own: Person[] = [...(line ? [{ address: line }] : []), ...staff];
  if (!customer) return { sender: staff[0], recipients: staff.slice(1), direction: 'internal' };
  return out ? { sender: staff[0] ?? own[0], recipients: [customer], direction: 'out' } : { sender: customer, recipients: own, direction: 'in' };
}

/** The name of an employee, if this client may read it. */
async function nameOf(http: Http, calls: Calls, id: string): Promise<string | undefined> {
  const r = await calls.attempt(async () => {
    try {
      return (await http.json<{ name?: string }>(`/users/${encodeURIComponent(id)}`)).name;
    } catch (err) {
      if (err instanceof Problem && (err.kind === 'permission' || err.kind === 'gone')) return undefined;
      throw err;
    }
  });
  return 'value' in r ? r.value : undefined;
}
