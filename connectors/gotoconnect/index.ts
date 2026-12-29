/** Texts, calls with recordings and transcripts, voicemail and faxes of GoTo Connect, for all numbers of the account. */
import { defineConnector, isCursor, Problem, type Attachment, type Bytes, type Captured, type Ctx, type Cursor, type Json, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { sha256, versionOf } from '../../core/ids.js';
import { accessToken } from '../../core/oauth.js';
import { sameAddress } from '../../core/readers/_mapping.js';
import { careful, isGeneral, type Care } from '../../core/careful/care.js';
import { lookAgain, newestFirst } from '../../core/careful/lists.js';
import { inPieces, walkMany, type Stream } from '../../core/many.js';
import { markRanOut } from '../../core/paging.js';
import { oneFile } from '../_shared/calls.js';
import { partOf } from '../_shared/part.js';

interface List<T> {
  readonly items?: readonly T[];
  readonly nextPageMarker?: string | null;
}
interface PhoneNumber {
  readonly id: string;
  readonly number: string;
  readonly name?: string;
  readonly status?: string;
}
/** A number that can send texts, and one person who may read them. */
interface TextNumber {
  readonly account: string;
  readonly number: string;
  readonly name?: string;
  readonly user: string;
}
/** As it stands in the saved place, short: number, person, name, and the round in which it was last seen. */
type KeptNumber = readonly [number: string, user: string, name: string, round: 'a' | 'b'];
interface Numbers {
  /** When the last reading of the list was through. */
  at?: string;
  round: 'a' | 'b';
  /** The box "Only the texts of these numbers" as it was at the last reading. */
  only?: string;
  list: Record<string, KeptNumber[]>;
  /** A reading that isn't through: the account it is at, and the page. */
  reading?: { account: number; next?: string; nobody?: number[] };
  /** For so many numbers nobody had the texting right at the last reading. More of them are told once. */
  nobody?: number;
}
interface Text {
  readonly id: string;
  readonly ownerPhoneNumber: string;
  readonly contactPhoneNumbers?: readonly string[];
  readonly authorPhoneNumber?: string;
  readonly authorExternalUserKey?: string | null;
  readonly timestamp: string;
  readonly direction: 'IN' | 'OUT';
  readonly deletedTimestamp?: string;
  readonly body?: string;
  readonly media?: ReadonlyArray<{ readonly id: string; readonly filename?: string; readonly contentType?: string; readonly size?: number }>;
}
interface Side {
  readonly name?: string;
  readonly number?: string;
  readonly recordingId?: string;
  readonly transcriptIds?: readonly string[];
  readonly type?: { readonly value?: string; readonly userEmailAddress?: string; readonly userFirstName?: string; readonly userLastName?: string };
}
interface Call {
  readonly conversationSpaceId: string;
  readonly accountKey: string;
  readonly callCreated: string;
  readonly callAnswered?: string;
  readonly callEnded: string;
  readonly direction?: string;
  readonly caller: Side;
  readonly callerOutcome?: string;
  readonly participants?: readonly Side[];
  readonly aiAnalysis?: { readonly summary?: string; readonly sentiment?: string };
}
interface Voicemail {
  readonly voicemailId: string;
  readonly voicemailboxId: string;
  readonly accountKey: string;
  readonly extensionName?: string;
  readonly extensionNumber?: string;
  readonly calledNumber?: string;
  readonly callerName?: string;
  readonly callerNumber?: string;
  readonly durationMs?: number;
  readonly timestamp: string;
  readonly status?: string;
  readonly transcriptionStatus?: string;
  readonly forwardFrom?: ReadonlyArray<{ readonly extensionName?: string; readonly notes?: string }>;
}
interface Fax {
  readonly faxId: string;
  readonly callerIdName?: string;
  readonly callerIdNumber?: string;
  readonly receivedNumber?: string;
  readonly dialedNumber?: string;
  readonly receivedTime?: string;
  readonly creationTime?: string;
  readonly pageCount?: number;
  readonly fileSize?: number;
  readonly status?: string;
  readonly content?: { readonly url?: string };
}

const API = 'https://api.goto.com';
const SIGN_IN = 'https://authentication.logmeininc.com/oauth';
const PAGE = 100;
/** Each conversation and each call needs requests of its own, so a place is saved after fewer of them. */
const CONVERSATIONS = 40;
const CALLS = 40;
const DAY = 86_400_000;
/** Milliseconds that the test keeps for its other questions. */
const LEAVE = 12_000;

const PARTS = [
  { id: 'texts', label: 'Copy texts', scopes: ['messaging.v1.read', 'voice-admin.v1.read'] },
  { id: 'calls', label: 'Copy calls, recordings and transcripts', scopes: ['cr.v1.read', 'recording.v1.read'] },
  { id: 'voicemail', label: 'Copy voicemail', scopes: ['voicemail.v1.voicemails.read'] },
  { id: 'faxes', label: 'Copy faxes', scopes: ['fax.v1.read'] },
] as const;
const SCOPES = ['users.v1.read', ...PARTS.flatMap((p) => p.scopes)];

const connect = (ctx: Ctx): Http =>
  ctx.http.with({
    base: API,
    auth: accessToken(ctx, { signIn, name: 'GoTo Connect' }),
    explain: ({ status, json }) =>
      status === 403
        ? new Problem('permission', 'GoTo Connect doesn\'t allow this. The person who signed in has to be a super administrator, and the app needs all the scopes of step 2. Recordings can need a right of their own (step 4). If you don\'t have this part of GoTo Connect, set it to No.', { status, code: String(json?.errorCode ?? '').slice(0, 60) })
        : undefined,
  });

const signIn = { authorizeUrl: `${SIGN_IN}/authorize`, tokenUrl: `${SIGN_IN}/token`, scopes: SCOPES, clientId: 'clientId', clientSecret: 'clientSecret', clientAuth: 'basic', proofKey: false } as const;

async function* pages<T>(http: Http, path: string, query: Record<string, string | number | undefined>): AsyncGenerator<readonly T[]> {
  let next: string | undefined;
  do {
    const r = await http.json<List<T>>(path, { query: { ...query, pageMarker: next } });
    yield r.items ?? [];
    next = r.nextPageMarker || undefined;
  } while (next);
}

async function accounts(http: Http): Promise<string[]> {
  const me = await http.json<List<{ accountKey: string }>>('/users/v1/me');
  const keys = [...new Set((me.items ?? []).map((a) => a.accountKey))];
  if (!keys.length) throw new Problem('setup', 'The person who signed in belongs to no account of GoTo Connect.');
  return keys;
}

const phoneNumbers = (http: Http, accountKey: string, next?: string) => http.json<List<PhoneNumber>>('/voice-admin/v1/phone-numbers', { query: { accountKey, pageSize: PAGE, pageMarker: next } });

const NOBODY = 'That is usual for numbers that send no texts, such as those for faxes, and for the numbers of a shared inbox. If texts of such a number are missing, give one person this right. If nobody texts with GoTo Connect, set "Copy texts" to No.';

/** A short mark of the numbers that the person named. */
const named = (ctx: Ctx): string | undefined => (ctx.list('numbers').length ? sha256(ctx.list('numbers').join('\n')).slice(0, 8) : undefined);

const texter = async (http: Http, n: PhoneNumber): Promise<string | undefined> =>
  (await http.json<List<{ userKey: string; permissions?: readonly string[] }>>(`/voice-admin/v1/phone-numbers/${encodeURIComponent(n.id)}/permissions`)).items?.find((x) => x.permissions?.includes('TEXTING'))?.userKey;

/** For the test: how many numbers there are, how many of the active ones were looked at, and how many of these have a texter. */
async function countTexters(ctx: Ctx, http: Http, accountKey: string): Promise<{ all: number; more: boolean; active: number; looked: number; able: number }> {
  const n = { all: 0, more: false, active: 0, looked: 0, able: 0 };
  // Each number is a request of its own. Where a limit ends that, the numbers are still counted, as long as there is time.
  let going = true;
  for await (const page of pages<PhoneNumber>(http, '/voice-admin/v1/phone-numbers', { accountKey, pageSize: PAGE })) {
    if (n.all && ctx.timeLeft() < LEAVE) { n.more = true; break; }
    n.all += page.length;
    const active = page.filter((x) => x.status !== 'DEACTIVATED');
    n.active += active.length;
    for (let i = 0; going && i < active.length; i += 10) {
      const some = active.slice(i, i + 10);
      try {
        n.able += (await Promise.all(some.map((x) => texter(http, x)))).filter(Boolean).length;
        n.looked += some.length;
      } catch (err) {
        if (!n.looked || !(err instanceof Problem) || err.kind !== 'limit') throw err;
        going = false;
      }
      if (ctx.timeLeft() < LEAVE) going = false;
    }
  }
  return n;
}

/**
 * The numbers that can send texts, page by page. Each number needs a request of its own, so a place is saved after every
 * page, and what is known of a number stays in use until the list was read to its end once more.
 */
async function* readNumbers(ctx: Ctx, http: Http, accounts: readonly string[], s: Numbers): AsyncGenerator<'place'> {
  const only = ctx.list('numbers');
  let saved = s.reading?.next !== undefined;
  if (!s.reading) {
    s.reading = { account: 0 };
    s.only = named(ctx);
    s.round = s.round === 'a' ? 'b' : 'a';
  }
  while (s.reading.account < accounts.length) {
    const account = accounts[s.reading.account];
    /** One count for each account. It begins again when the list of the account does. */
    const nobody: number[] = [...(s.reading.nobody ?? [])];
    let r: List<PhoneNumber>;
    try {
      r = await phoneNumbers(http, account, s.reading.next);
    } catch (err) {
      if (!saved || !markRanOut(err)) throw err;
      nobody[s.reading.account] = 0;
      r = await phoneNumbers(http, account);
    }
    nobody[s.reading.account] ??= 0;
    saved = false;
    const list = new Map((s.list[account] ?? []).map((n) => [n[0], n]));
    for (const n of r.items ?? []) {
      if (n.status === 'DEACTIVATED' || (only.length && !only.some((o) => sameAddress(o, n.number)))) continue;
      const user = await texter(http, n);
      if (user) list.set(n.number, [n.number, user, (n.name ?? '').slice(0, 40), s.round]);
      else nobody[s.reading.account] += 1;
    }
    s.list[account] = [...list.values()];
    s.reading = r.nextPageMarker ? { account: s.reading.account, next: r.nextPageMarker, nobody } : { account: s.reading.account + 1, nobody };
    yield 'place';
  }
  // What wasn't in the list this time is no number of the account any more.
  s.list = Object.fromEntries(accounts.map((a) => [a, (s.list[a] ?? []).filter((n) => n[3] === s.round)]));
  s.at = ctx.now().toISOString();
  // Usual for many numbers, so it is no fault. With numbers that the person named, the ones without a person are told by name.
  const nobody = only.length ? 0 : (s.reading.nobody ?? []).reduce((sum, n) => sum + n, 0);
  if (nobody > (s.nobody ?? 0)) ctx.remark('Texts', `${nobody === 1 ? 'Of one number' : `Of ${nobody} numbers`} no texts are copied, because no person has the texting right for ${nobody === 1 ? 'it' : 'them'}. ${NOBODY}`);
  s.nobody = nobody;
  delete s.reading;
  yield 'place';
}

const callPage = (http: Http, account: string, from: string, to: string, next?: string) =>
  http.json<List<Call>>('/call-events-report/v1/report-summaries', { query: { accountKey: account, startTime: from, endTime: to, pageSize: CALLS, pageMarker: next } });

const sideOf = (s: Side): Person => {
  const name = [s.type?.userFirstName, s.type?.userLastName].filter(Boolean).join(' ') || s.name;
  const address = s.type?.userEmailAddress ?? s.number;
  return { ...(name ? { name } : {}), ...(address ? { address } : {}) };
};

/**
 * Lines of a transcript, format 1: channel 0 is the person whose recording it is, channel 1 what this person heard. A
 * recording in mono has everything in channel 0. Then nobody knows who said what, and no name is put in front.
 */
export function transcriptText(json: { results?: ReadonlyArray<{ transcript?: string; startTimeMs?: number; channel?: number }> } | undefined, name: string): string {
  const two = json?.results?.some((r) => r.channel);
  return [...(json?.results ?? [])]
    .filter((r) => r.transcript?.trim())
    .sort((a, b) => (a.startTimeMs ?? 0) - (b.startTimeMs ?? 0))
    .map((r) => `${two ? `${r.channel ? 'Other side' : name}: ` : ''}${r.transcript!.trim()}`)
    .join('\n');
}

export default defineConnector({
  id: 'gotoconnect',
  name: 'GoTo Connect',
  group: 'voice',
  signIn,
  fields: [
    { id: 'clientId', label: 'Client ID', kind: 'text', help: 'Of the app from step 1.' },
    { id: 'clientSecret', label: 'Client secret', kind: 'secret', help: 'Shown once, when the app is made.' },
    ...PARTS.map((p) => ({ id: p.id, label: p.label, kind: 'yes-no' as const, start: 'yes', optional: true })),
    { id: 'numbers', label: 'Only the texts of these numbers', kind: 'list', optional: true, help: 'One a line. Leave it empty for all numbers. One connection has room for about 1,000 numbers with texts. With more, add a second connection, name half of the numbers in each, and set calls, voicemail and faxes to No in the second one.' },
  ],
  setup: [
    { text: 'Open the page for OAuth clients of GoTo, sign in as a super administrator of GoTo Connect, and press Create a client. Name: Archive. As the redirect URI enter this address, and press Next:', link: { label: 'OAuth clients', url: 'https://developer.logmeininc.com/clients' }, copy: 'return-address' },
    { text: `Choose these scopes: ${SCOPES.join(', ')}. All of them only read. Save.` },
    { text: 'Copy the client ID and the client secret into the boxes below. The secret is shown only once. Then tick "I have stored the client secret" there and press Done.' },
    { text: 'Press "Sign in with GoTo Connect", and sign in as a super administrator, so that the numbers, calls and voicemail of everybody can be read. Then press Test. If recordings are refused later, give yourself the right for them in GoTo Connect: PBX Administration, Permissions, General, General Permissions, "View reports" and "Access Call Recordings". Then sign in here again.', link: { label: 'GoTo Connect: rights for reports and recordings', url: 'https://support.goto.com/connect/help/how-do-i-give-a-user-and-user-group-reporting-permissions' } },
  ],

  async test(ctx) {
    const http = connect(ctx);
    const keys = await accounts(http);
    const on = (id: string) => ctx.field(id) !== 'no';
    const now = ctx.now();
    const from = new Date(now.getTime() - 30 * DAY).toISOString();
    const found: string[] = [];
    for (const accountKey of keys) {
      if (on('texts')) {
        const { all, more, active, looked, able } = await countTexters(ctx, http, accountKey);
        found.push(`${more ? 'More than ' : ''}${all} phone numbers`);
        if (able < looked) found.push(`Of ${looked < active ? `the first ${looked}` : `all ${looked}`} active numbers, ${able} with a person who has the texting right. Texts of the others aren't copied`, `If texts of such a number are missing, give one person this right${able ? '' : '. If nobody texts with GoTo Connect, set "Copy texts" to No'}`);
      }
      if (on('calls')) {
        const r = await callPage(http, accountKey, from, now.toISOString());
        found.push(`${r.nextPageMarker ? 'More than ' : ''}${r.items?.length ?? 0} calls in the last 30 days`);
      }
      if (on('voicemail')) {
        const r = await http.json<List<unknown>>('/voicemail/v1/voicemailboxes', { query: { accountKey, pageSize: PAGE } });
        found.push(`${r.nextPageMarker ? 'More than ' : ''}${r.items?.length ?? 0} voicemail boxes`);
      }
      if (on('faxes')) {
        const r = await http.json<List<unknown>>('/fax/v1/faxes', { query: { accountKey, type: 'INCOMING', pageSize: PAGE } });
        found.push(`${r.nextPageMarker ? 'More than ' : ''}${r.items?.length ?? 0} incoming faxes`);
      }
    }
    return { ok: true, message: 'Works. The account can be read.', found };
  },

  async *pull(ctx, cursor) {
    const http = connect(ctx);
    const on = (id: string) => ctx.field(id) !== 'no';
    const probe = () => accounts(http);
    const alone = oneFile(ctx, probe);
    const keys = await probe();

    /** One part of several. A fault is its own only while GoTo still answers. */
    const part = (care: Care, s: Stream): Stream => partOf(care, s, probe);

    /** The address of a recording has its key in the path. It must not get into an error, and with it into a log or an e-mail. */
    async function openRecording(id: string, token: string): Promise<Bytes> {
      const without = (err: unknown) => (err instanceof Problem ? new Problem(err.kind, [token, encodeURIComponent(token)].reduce((m, t) => m.split(t).join('(hidden)'), err.message), err.more) : err);
      const get = () => http.stream(`/recording/v1/recordings/${encodeURIComponent(id)}/content/${encodeURIComponent(token)}`);
      let source: AsyncIterable<Uint8Array>;
      try {
        source = await get();
      } catch (err) {
        throw without(err);
      }
      return (async function* () {
        try {
          yield* source;
        } catch (err) {
          throw without(err);
        }
      })();
    }

    function toText(n: Pick<TextNumber, 'account' | 'name' | 'user'>, m: Text, care: Care): Captured {
      const others = m.contactPhoneNumbers ?? [];
      const own: Person = { ...(n.name ? { name: n.name } : {}), address: m.ownerPhoneNumber };
      const people = [own, ...others.map((address) => ({ address }))];
      const author = m.authorPhoneNumber ?? (m.direction === 'OUT' ? m.ownerPhoneNumber : others[0]);
      const base = {
        sourceId: `text ${m.ownerPhoneNumber} ${m.id}`,
        account: n.account,
        sender: people.find((p) => p.address === author) ?? { address: author },
        recipients: people.filter((p) => p.address !== author),
        conversation: { id: `${m.ownerPhoneNumber} ${[...others].sort().join(' ')}`, name: others.join(', ') },
        direction: m.direction === 'OUT' ? ('out' as const) : ('in' as const),
        original: { name: 'message.json', type: 'application/json', data: JSON.stringify(m) },
      };
      if (m.deletedTimestamp) return { ...base, kind: 'deletion', version: 'deleted', sentAt: m.deletedTimestamp };
      const id = `text ${n.account} ${n.user} ${m.id}`;
      return {
        ...base,
        kind: 'message',
        version: versionOf({ body: m.body ?? '', media: (m.media ?? []).map((x) => x.id) }),
        sentAt: m.timestamp,
        text: m.body ?? '',
        attachments: (m.media ?? []).map((x) => care.file(id, x.filename || 'picture', x.contentType, () => alone(() => http.stream(`/messaging/v1/media/${encodeURIComponent(x.id)}`, { query: { userKey: n.user } })), x.size)),
      };
    }

    const texts = (n: TextNumber, care: Care): Stream =>
      part(
        care,
        lookAgain<{ contacts: readonly string[]; from: string; to: string }>(
          ctx,
          n.number,
          `Texts of ${n.number}`,
          {
            earliest: ctx.since ?? '2012-01-01T00:00:00Z',
            overlapMinutes: 180,
            async page({ from, to, next }) {
              const r = await http.json<List<{ contactPhoneNumbers: readonly string[] }>>('/messaging/v1/conversations', { query: { ownerPhoneNumber: n.number, userKey: n.user, oldestTimestamp: from, newestTimestamp: to, pageSize: CONVERSATIONS, pageMarker: next } });
              return { items: (r.items ?? []).map((c) => ({ contacts: c.contactPhoneNumbers, from, to })), next: r.nextPageMarker || undefined };
            },
            async each(c) {
              const out: Captured[] = [];
              let next: string | undefined;
              do {
                const r = await http.json<List<Text>>('/messaging/v1/messages', { query: { ownerPhoneNumber: n.number, contactPhoneNumber: c.contacts, userKey: n.user, oldestTimestamp: c.from, newestTimestamp: c.to, pageSize: PAGE, pageMarker: next } });
                for (const m of r.items ?? []) {
                  const item = toText(n, m, care);
                  if (item.kind !== 'deletion' || (await ctx.known({ account: item.account, sourceId: item.sourceId }))) out.push(item);
                }
                next = r.nextPageMarker || undefined;
              } while (next);
              return out;
            },
          },
          { days: 7, everyHours: 24 },
        ),
      );

    async function toCall(c: Call, care: Care, again = false): Promise<Captured | undefined> {
      const sides = [c.caller, ...(c.participants ?? [])];
      const recordings = [...new Map(sides.filter((s) => s.recordingId).map((s) => [s.recordingId!, s])).entries()];
      const transcripts = [...new Map(sides.flatMap((s) => (s.transcriptIds ?? []).map((t) => [t, s] as const))).entries()];
      const base = { sourceId: `call ${c.conversationSpaceId}`, account: c.accountKey };
      const version = versionOf({ ended: c.callEnded, recordings: recordings.map(([id]) => id), transcripts: transcripts.map(([id]) => id), summary: c.aiAnalysis?.summary });
      if (!again && (await ctx.known({ ...base, version }))) return undefined;
      const id = `call ${c.accountKey} ${c.callCreated} ${c.conversationSpaceId}`;
      const young = ctx.now().getTime() - Date.parse(c.callEnded) < 2 * DAY;
      const late = (err: unknown) => young && err instanceof Problem && err.kind === 'gone';
      /** Right after a call its recording isn't there yet: the call is kept, and looked at again. */
      const soon = async <T>(get: () => Promise<T>): Promise<T> => {
        try {
          return await get();
        } catch (err) {
          if (late(err)) care.later(id, 3);
          throw err;
        }
      };
      let words = '';
      const attachments: Attachment[] = [];
      for (const [i, [r]] of recordings.entries()) {
        const open = () => alone(async () => openRecording(r, (await http.json<{ token: string }>(`/recording/v1/recordings/${encodeURIComponent(r)}/content`)).token));
        let have: Bytes | undefined;
        if (again) {
          try {
            have = await open();
          } catch (err) {
            if (late(err)) return undefined; // still not there
            if (isGeneral(err)) throw err;
          }
        }
        attachments.push(
          care.file(id, `recording-${i + 1}.mp3`, 'audio/mpeg', async () => {
            const first = have;
            have = undefined;
            return first ?? soon(open);
          }),
        );
      }
      for (const [i, [t, side]] of transcripts.entries()) {
        const get = () => alone(() => http.bytes(`/recording/v1/transcriptions/${encodeURIComponent(t)}`));
        let have: Uint8Array | undefined;
        try {
          have = await get();
          words ||= transcriptText(JSON.parse(Buffer.from(have).toString('utf8')), sideOf(side).name ?? 'This side');
        } catch (err) {
          if (again && late(err)) return undefined;
          // What can't be fetched is judged below, when it is stored.
          if (err instanceof Problem && isGeneral(err)) throw err;
        }
        attachments.push(care.file(id, `transcript-${i + 1}.json`, 'application/json', async () => have ?? soon(get)));
      }
      return {
        ...base,
        version,
        ...(again ? { completes: true } : {}),
        kind: 'call',
        sender: sideOf(c.caller),
        recipients: (c.participants ?? []).map(sideOf),
        sentAt: c.callCreated,
        direction: c.direction === 'OUTBOUND' ? 'out' : c.direction === 'INBOUND' ? 'in' : undefined,
        title: `Call with ${(c.participants ?? []).map((p) => sideOf(p).name ?? p.number).filter(Boolean).join(', ') || 'nobody'}`,
        text: [c.aiAnalysis?.summary, words].filter(Boolean).join('\n\n'),
        original: { name: 'call.json', type: 'application/json', data: JSON.stringify(c) },
        attachments,
        extra: { answered: Boolean(c.callAnswered), seconds: Math.max(0, Math.round((Date.parse(c.callEnded) - Date.parse(c.callAnswered ?? c.callEnded)) / 1000)), ...(c.callerOutcome ? { outcome: c.callerOutcome } : {}) },
      };
    }

    const calls = (account: string, care: Care): Stream =>
      part(
        care,
        lookAgain<Call>(
          ctx,
          `calls ${account}`,
          'Calls',
          {
            earliest: ctx.since ?? '2012-01-01T00:00:00Z',
            overlapMinutes: 360,
            atOnce: 4,
            page: inPieces(31, async ({ from, to, next }) => {
              const r = await callPage(http, account, from, to, next);
              return { items: r.items ?? [], next: r.nextPageMarker || undefined };
            }),
            each: (c) => toCall(c, care),
          },
          { days: 5, everyHours: 24 },
        ),
      );

    async function toVoicemail(v: Voicemail, care: Care, again = false): Promise<Captured | undefined> {
      const spoken = v.transcriptionStatus === 'SUCCESS';
      const base = { sourceId: `voicemail ${v.voicemailId}`, account: v.accountKey };
      if (v.status === 'DELETED') {
        if (!(await ctx.known(base))) return undefined;
        return { ...base, kind: 'deletion', version: 'deleted', sentAt: ctx.now().toISOString(), original: { name: 'voicemail.json', type: 'application/json', data: JSON.stringify(v) } };
      }
      const version = (withWords: boolean) => versionOf({ time: v.timestamp, length: v.durationMs, spoken: withWords });
      if (!again && (await ctx.known({ ...base, version: version(spoken) }))) return undefined;
      const id = `voicemail ${v.voicemailId}`;
      const path = `/voicemail/v1/voicemails/${encodeURIComponent(v.voicemailId)}`;
      let words = '';
      /** Its words are there, and couldn't be fetched now. With them it is another version. */
      let missed = false;
      if (spoken) {
        try {
          words = (await alone(() => http.json<{ text?: string }>(`${path}/transcription`))).text ?? '';
        } catch (err) {
          if (isGeneral(err)) throw err;
          if ((err as Problem).kind !== 'gone') {
            await care.miss(id, 'Words of a voicemail', err);
            missed = true;
          }
        }
      } else if (v.transcriptionStatus === 'IN_PROGRESS') care.later(id, 2);
      return {
        ...base,
        version: version(spoken && !missed),
        kind: 'recording',
        sender: { ...(v.callerName ? { name: v.callerName } : {}), address: v.callerNumber },
        recipients: [{ ...(v.extensionName ? { name: v.extensionName } : {}), address: v.calledNumber ?? v.extensionNumber }],
        sentAt: v.timestamp,
        direction: 'in',
        title: `Voicemail for ${v.extensionName ?? v.extensionNumber ?? 'somebody'}`,
        text: [words, ...(v.forwardFrom ?? []).filter((f) => f.notes).map((f) => `Note of ${f.extensionName ?? 'the person who forwarded it'}: ${f.notes}`)].filter(Boolean).join('\n\n'),
        original: { name: 'voicemail.json', type: 'application/json', data: JSON.stringify(v) },
        attachments: [care.file(id, 'voicemail.mp3', 'audio/mpeg', () => alone(() => http.stream(`${path}/mediacontent`, { headers: { accept: 'audio/mpeg' } })))],
        extra: { type: 'Voicemail', ...(v.durationMs ? { seconds: Math.round(v.durationMs / 1000) } : {}) },
      };
    }

    /** Each box says when it was changed last. Only such boxes are read, whole. */
    const voicemail = (account: string, care: Care): Stream =>
      part(care, {
        key: `voicemail ${account}`,
        name: 'Voicemail',
        async *walk(at, older) {
          const s = (at ? structuredClone(at) : { boxes: {}, old: { begun: true } }) as { boxes: Record<string, string>; old?: { begun: true }; run?: true };
          delete s.run;
          if (older && at && !s.old) return;
          for await (const list of pages<{ voicemailboxId: string; lastUpdatedTimestamp?: string }>(http, '/voicemail/v1/voicemailboxes', { accountKey: account, pageSize: PAGE })) {
            for (const box of list) {
              const key = sha256(box.voicemailboxId).slice(0, 10);
              const mark = sha256(box.lastUpdatedTimestamp ?? ctx.now().toISOString()).slice(0, 6);
              if (s.boxes[key] === mark) continue;
              for (let page = 0; ; page++) {
                const r = await http.json<{ items?: readonly Voicemail[]; matchesTotal?: number; pageSize?: number }>(`/voicemail/v1/voicemailboxes/${encodeURIComponent(box.voicemailboxId)}/voicemails`, { query: { page, pageSize: PAGE, sort: '-timestamp' } });
                for (const v of r.items ?? []) {
                  if (ctx.since && v.timestamp < ctx.since) continue;
                  const item = await toVoicemail(v, care);
                  if (item) yield item;
                }
                if (!r.items?.length || (page + 1) * (r.pageSize ?? PAGE) >= (r.matchesTotal ?? 0)) break;
              }
              s.boxes[key] = mark;
              yield { cursor: { ...structuredClone(s), ...(s.old ? {} : { run: true }) } as unknown as Json };
            }
          }
          delete s.old;
          yield { cursor: structuredClone(s) as unknown as Json, done: true };
        },
      });

    function toFax(account: string, f: Fax, incoming: boolean, care: Care): Captured {
      const id = `fax ${account} ${incoming ? 'in' : 'out'} ${f.faxId}`;
      const own: Person = { address: incoming ? f.receivedNumber : f.callerIdNumber };
      const caller: Person = { ...(f.callerIdName ? { name: f.callerIdName } : {}), address: f.callerIdNumber };
      const { content: _link, ...record } = f;
      return {
        sourceId: `fax ${f.faxId}`,
        account,
        kind: 'message',
        version: versionOf({ pages: f.pageCount, status: f.status }),
        sender: incoming ? caller : { ...caller, ...own },
        recipients: incoming ? (own.address ? [own] : []) : f.dialedNumber ? [{ address: f.dialedNumber }] : [],
        sentAt: f.receivedTime ?? f.creationTime,
        direction: incoming ? 'in' : 'out',
        title: incoming ? `Fax from ${f.callerIdName ?? f.callerIdNumber ?? 'an unknown number'}` : 'Fax sent',
        text: '',
        original: { name: 'fax.json', type: 'application/json', data: JSON.stringify(record) },
        attachments: [
          care.file(id, 'fax.pdf', 'application/pdf', () =>
            alone(async () => {
              const url = (await http.json<Fax>(`/fax/v1/faxes/${encodeURIComponent(f.faxId)}`, { query: { fileType: 'PDF' } })).content?.url;
              if (!url) throw new Problem('gone', 'GoTo Connect has no file for this fax.');
              // The address itself is the key; the sign-in stays here.
              return ctx.http.stream(/^https:/.test(url) ? url : `https://${url}`);
            }),
          ),
        ],
        extra: { type: 'Fax', ...(f.pageCount ? { pages: f.pageCount } : {}), ...(f.status ? { status: f.status } : {}) },
      };
    }

    const faxes = (account: string, type: 'INCOMING' | 'OUTGOING', care: Care): Stream =>
      part(
        care,
        newestFirst<Fax>(ctx, `fax ${type} ${account}`, type === 'INCOMING' ? 'Incoming faxes' : 'Sent faxes', {
          async page(next) {
            const r = await http.json<List<Fax>>('/fax/v1/faxes', { query: { accountKey: account, type, pageSize: PAGE, pageMarker: next } });
            return { items: r.items ?? [], next: r.nextPageMarker || undefined };
          },
          time: (f) => f.receivedTime ?? f.creationTime,
          // One that is on its way comes when it was sent or failed.
          each: (f) => (f.status === 'PENDING' || f.status === 'SENDING' ? undefined : toFax(account, f, type === 'INCOMING', care)),
          overlapMinutes: 24 * 60,
        }),
      );

    yield* careful(ctx, cursor, {
      probe,
      async *walk(care, at) {
        const s = (at ? structuredClone(at) : {}) as { numbers?: Numbers; many?: Json };
        const numbers: Numbers = (s.numbers ??= { round: 'b', list: {} });
        const place = (done = false): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(done ? { done } : {}) });
        async function* read(): AsyncGenerator<Cursor> {
          try {
            for await (const _page of readNumbers(ctx, http, keys, numbers)) yield place();
            care.works('numbers');
          } catch (err) {
            if (err instanceof Problem && err.kind === 'service') await probe();
            await care.only('numbers', 'Texts', err);
          }
        }
        // The first time the numbers have to be there before their texts. Later they are read again behind everything new.
        const first = on('texts') && !numbers.at;
        const due = on('texts') && !first && (numbers.reading !== undefined || numbers.only !== named(ctx) || ctx.now().getTime() - Date.parse(numbers.at!) > DAY);
        if (first) yield* read();
        const list = numbers.at ? Object.entries(numbers.list).flatMap(([account, l]) => l.map(([number, user, name]): TextNumber => ({ account, number, user, ...(name ? { name } : {}) }))) : [];
        const without = on('texts') && numbers.at && !numbers.reading && numbers.only === named(ctx) ? ctx.list('numbers').filter((o) => !list.some((n) => sameAddress(o, n.number))) : [];
        if (without.length) ctx.problemWith('Texts', new Problem('setup', `No texts can be copied of ${without.slice(0, 10).join(', ')}${without.length > 10 ? ` and ${without.length - 10} more` : ''}. Either GoTo Connect doesn't have this number, or no person has the texting right for it, as with the numbers of a shared inbox. Give one person this right, or take the number out of the list.`));
        const streams = [
          ...(on('texts') ? list.map((n) => texts(n, care)) : []),
          ...keys.flatMap((a) => [...(on('calls') ? [calls(a, care)] : []), ...(on('voicemail') ? [voicemail(a, care)] : []), ...(on('faxes') ? [faxes(a, 'INCOMING', care), faxes(a, 'OUTGOING', care)] : [])]),
        ];
        for await (const x of walkMany(ctx, s.many ?? null, streams)) {
          if (!isCursor(x)) {
            yield x;
            continue;
          }
          s.many = x.cursor;
          yield place(Boolean(x.done) && !due);
        }
        if (due) {
          yield* read();
          yield place(true);
        }
      },
      async again(id, care) {
        const [what, ...rest] = id.split(' ');
        if (what === 'text') {
          const [account, user, message] = rest;
          return toText({ account, user }, await http.json<Text>(`/messaging/v1/messages/${encodeURIComponent(message)}`, { query: { userKey: user } }), care);
        }
        if (what === 'call') {
          const [account, created, space] = rest;
          const r = await callPage(http, account, new Date(Date.parse(created) - 1000).toISOString(), new Date(Date.parse(created) + 1000).toISOString());
          const c = r.items?.find((x) => x.conversationSpaceId === space);
          if (!c) throw new Problem('gone', 'This call is no longer in the list.');
          return toCall(c, care, true);
        }
        if (what === 'voicemail') {
          const v = await http.json<Voicemail>(`/voicemail/v1/voicemails/${encodeURIComponent(rest[0])}`);
          return v.transcriptionStatus === 'IN_PROGRESS' ? undefined : toVoicemail(v, care, true);
        }
        const [account, way, fax] = rest;
        return toFax(account, await http.json<Fax>(`/fax/v1/faxes/${encodeURIComponent(fax)}`), way === 'in', care);
      },
    });
  },
});
