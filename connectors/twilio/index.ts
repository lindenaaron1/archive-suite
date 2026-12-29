/** The person's own Twilio account: messages with their files, calls, and recordings. */
import { defineConnector, Problem, type Captured, type Ctx, type Person } from '../../core/contract.js';
import { ownPath, type Http } from '../../core/http.js';
import { isoDate } from '../../core/ids.js';
import type { TimeRange, TimeWalk } from '../../core/paging.js';
import { againStream, callTitle, endingOf, OVERLAP, withCalls, type Calls, type Lacking, type Missing, type Part } from '../_shared/calls.js';
import { timeStream, walkMany } from '../../core/many.js';

type Listed<K extends string, T> = { readonly [k in K]: readonly T[] } & { readonly next_page_uri: string | null };
interface Message {
  readonly sid: string;
  readonly body: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly direction: string;
  readonly status: string;
  readonly date_sent: string | null;
  readonly date_created: string;
  readonly num_media: string;
  readonly error_message?: string | null;
}
interface Media {
  readonly sid: string;
  readonly content_type: string;
}
interface Call {
  readonly sid: string;
  readonly parent_call_sid: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly caller_name?: string | null;
  readonly forwarded_from?: string | null;
  readonly direction: string;
  readonly status: string;
  readonly start_time: string | null;
  readonly date_created: string;
  readonly duration: string | null;
}
interface Recording {
  readonly sid: string;
  readonly call_sid: string | null;
  readonly conference_sid: string | null;
  readonly start_time: string | null;
  readonly date_created: string;
  readonly duration: string | null;
  readonly status: string;
  readonly channels: number | null;
  readonly source?: string;
  readonly encryption_details?: unknown;
}

type Answer = { readonly value: Call } | Lacking;

const RIGHTS = 'For messages: list and read of messages and of their media. For voice: list and read of calls, recordings and transcriptions.';
const REGIONS: Readonly<Record<string, string>> = { us1: 'https://api.twilio.com', ie1: 'https://api.dublin.ie1.twilio.com', au1: 'https://api.sydney.au1.twilio.com' };
const WORKING = ['queued', 'ringing', 'in-progress', 'initiated'];

function twilio(ctx: Ctx): Http {
  return ctx.http.with({
    base: `${REGIONS[ctx.field('region')] ?? REGIONS.us1}/2010-04-01/Accounts/${encodeURIComponent(ctx.field('accountSid'))}`,
    auth: { basic: [ctx.field('keySid'), ctx.field('keySecret')] },
    explain: ({ status, json }) => {
      const more = { status, code: json?.code === undefined ? undefined : String(json.code) };
      if (json?.code === 70051 || status === 403) return new Problem('permission', `Twilio says this API key may not read that. Give the restricted key these permissions. ${RIGHTS}`, more);
      if (status === 401) return new Problem('key', 'Twilio refused the API key. Check that the Account SID, the SID of the key and its secret belong together, and that the region is right.', more);
      return undefined;
    },
  });
}

/** Twilio offers no messages in Australia, only calls. */
const hasMessages = (ctx: Ctx): boolean => ctx.field('region') !== 'au1';

/** Lists by time. Twilio writes the comparison into the name: "DateSent>=2026-03-01T00:00:00Z". */
const page = <K extends string, T>(http: Http, path: string, key: K, time: string, size: number) => async (r: TimeRange) => {
  const list = await http.json<Listed<K, T>>(ownPath(r.next ?? path), r.next ? {} : { query: { [`${time}>`]: `${r.from.slice(0, 19)}Z`, [`${time}<`]: roundUp(r.to), PageSize: size } });
  return { items: list[key], next: next(list.next_page_uri, path) };
};
/** Twilio knows seconds only. */
const roundUp = (t: string): string => `${new Date(Math.ceil(Date.parse(t) / 1000) * 1000).toISOString().slice(0, 19)}Z`;
/** "/2010-04-01/Accounts/AC.../Messages.json?..." without what stands in the base address already. */
function next(uri: string | null | undefined, path: string): string | undefined {
  if (!uri) return undefined;
  const at = uri.indexOf(path);
  if (at < 0) throw new Problem('format', 'Twilio gave a next page that isn\'t understood.');
  return uri.slice(at);
}

const notGone = (err: unknown): void => {
  if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
};

const need = (start: string, name: string) => (v: string) => (new RegExp(`^${start}[0-9a-fA-F]{32}$`).test(v) ? undefined : `${name} starts with ${start} and has 34 characters.`);

export default defineConnector({
  id: 'twilio',
  name: 'Twilio',
  group: 'text',
  fields: [
    { id: 'accountSid', label: 'Account SID', kind: 'text', example: 'AC00000000000000000000000000000000', help: 'On the first page of the Twilio Console. For a subaccount: the SID of the subaccount, and a key made in it.', check: need('AC', 'An Account SID') },
    { id: 'keySid', label: 'SID of the key', kind: 'text', example: 'SK00000000000000000000000000000000', check: need('SK', 'The SID of an API key') },
    { id: 'keySecret', label: 'API key secret', kind: 'secret', help: 'Shown once, when the key is made.' },
    { id: 'region', label: 'Region of the key', kind: 'choice', start: 'us1', help: 'Each region is separate. If you use two, make a connection for each, with a key made in that region.', choices: [{ value: 'us1', label: 'United States (US1), the usual one' }, { value: 'ie1', label: 'Ireland (IE1): calls and SMS' }, { value: 'au1', label: 'Australia (AU1): calls only' }] },
  ],
  setup: [
    { text: 'Sign in to the Twilio Console. Copy the Account SID into its field.', link: { label: 'Twilio Console', url: 'https://1console.twilio.com/' } },
    { text: 'Open Settings, Account settings, API keys & auth tokens. If you use another region than the United States, choose it in the list of regions first. Press "Create API key".', link: { label: 'Twilio: create an API key', url: 'https://www.twilio.com/docs/iam/api-keys/keys-in-console' } },
    { text: `Choose the type "Restricted" and tick only what reads. ${RIGHTS} Outside the United States there are no restricted keys; take "Standard" there. Then press Next.` },
    { text: 'Copy the SID and the secret of the key into the fields. Twilio shows the secret only once. Then tick "Got it!" and press Finish.' },
    { text: 'Press Test.' },
  ],

  async test(ctx) {
    const http = twilio(ctx);
    const to = ctx.now().toISOString();
    const from = new Date(ctx.now().getTime() - 7 * 86_400_000).toISOString();
    const m = hasMessages(ctx) ? await page<'messages', Message>(http, '/Messages.json', 'messages', 'DateSent', 200)({ from, to }) : undefined;
    const c = await page<'calls', Call>(http, '/Calls.json', 'calls', 'StartTime', 200)({ from, to });
    const r = await page<'recordings', Recording>(http, '/Recordings.json', 'recordings', 'DateCreated', 50)({ from, to });
    const media = m?.items.find((x) => Number(x.num_media) > 0);
    if (media) await http.json(`/Messages/${media.sid}/Media.json`);
    if (r.items[0]?.call_sid) await callOf(http, r.items[0].call_sid).catch(notGone);
    const some = (l: { items: readonly unknown[]; next?: string }) => `${l.items.length}${l.next ? ' or more' : ''}`;
    return { ok: true, message: `Works. In the last 7 days there were ${m ? `${some(m)} messages, ` : ''}${some(c)} calls and ${some(r)} recordings.` };
  },

  async *pull(ctx, cursor) {
    const http = twilio(ctx);
    yield* withCalls(ctx, cursor, {
      probe: () => http.json(hasMessages(ctx) ? '/Messages.json' : '/Calls.json', { query: { PageSize: 1 } }),
      walk: (calls, at) => {
        const callWalk: TimeWalk<Call> = {
          overlapMinutes: OVERLAP,
          page: page<'calls', Call>(http, '/Calls.json', 'calls', 'StartTime', 200),
          each: (c) => callItem(ctx, calls, c),
        };
        const seen = new Map<string, Answer>();
        const recordingWalk: TimeWalk<Recording> = {
          overlapMinutes: OVERLAP,
          // A recording costs three requests, and the place is saved after each page.
          page: page<'recordings', Recording>(http, '/Recordings.json', 'recordings', 'DateCreated', 25),
          each: (r) => recording(ctx, http, calls, seen, r),
        };
        return walkMany(ctx, at, [
          ...(hasMessages(ctx) ? [timeStream<Message>(ctx, 'messages', 'Messages', { overlapMinutes: OVERLAP, page: page<'messages', Message>(http, '/Messages.json', 'messages', 'DateSent', 200), each: (m) => message(ctx, http, calls, m) })] : []),
          timeStream(ctx, 'calls', 'Calls', callWalk),
          timeStream(ctx, 'recordings', 'Recordings', recordingWalk),
          againStream(ctx, 'calls again', 'Calls', callWalk),
          againStream(ctx, 'recordings again', 'Recordings', recordingWalk),
        ]);
      },
      // The numbers of recordings begin with RE, those of messages with SM or MM.
      async again(sid, calls) {
        return sid.startsWith('RE') ? recording(ctx, http, calls, new Map(), await http.json<Recording>(`/Recordings/${sid}.json`)) : message(ctx, http, calls, await http.json<Message>(`/Messages/${sid}.json`));
      },
    });
  },
});

/** "whatsapp:+15555550100" stays as it is: it says over which channel the message went. */
const party = (address: string | null | undefined, name?: string | null): Person | undefined => (address ? { address, ...(name ? { name } : {}) } : undefined);
const some = (p: Person | undefined): Person[] => (p ? [p] : []);

async function message(ctx: Ctx, http: Http, calls: Calls, m: Message): Promise<Captured | undefined> {
  const parts: Array<Part | Missing> = [];
  const files = Number(m.num_media);
  let media: readonly Media[] | undefined;
  if (files > 0) {
    const r = await calls.attempt(async () => (await http.json<Listed<'media_list', Media>>(`/Messages/${m.sid}/Media.json`, { query: { PageSize: 100 } })).media_list);
    if ('reason' in r) parts.push({ name: `${files} attached ${files === 1 ? 'file' : 'files'}`, ...r });
    else {
      media = r.value;
      media.forEach((f, i) => parts.push({ name: `attachment ${i + 1}.${endingOf(f.content_type)}`, type: f.content_type, key: f.sid, open: () => http.stream(`/Messages/${m.sid}/Media/${f.sid}`) }));
      if (media.length < files) parts.push({ name: `${files - media.length} attached ${files - media.length === 1 ? 'file' : 'files'}`, reason: 'No longer at Twilio.' });
    }
  }
  const out = m.direction !== 'inbound';
  return calls.item(
    {
      account: ctx.field('accountSid'),
      sourceId: m.sid,
      kind: 'message',
      sender: party(m.from),
      recipients: some(party(m.to)),
      sentAt: isoDate(m.date_sent ?? m.date_created),
      direction: out ? 'out' : 'in',
      conversation: m.from && m.to ? { id: [m.from, m.to].sort().join(' '), name: (out ? m.to : m.from).replace(/^\w+:/, '') } : undefined,
      text: m.body ?? '',
      original: { name: 'message.json', type: 'application/json', data: JSON.stringify(media ? { ...m, media_list: media } : m) },
      extra: { status: m.status, ...(m.error_message ? { error: m.error_message } : {}) },
    },
    {},
    parts,
  );
}

async function callItem(ctx: Ctx, calls: Calls, c: Call): Promise<Captured | undefined> {
  const out = c.direction !== 'inbound';
  const seconds = Number(c.duration ?? 0);
  return calls.item(
    {
      account: ctx.field('accountSid'),
      sourceId: c.sid,
      kind: 'call',
      sender: party(c.from, out ? undefined : c.caller_name),
      recipients: some(party(c.to)),
      sentAt: isoDate(c.start_time ?? c.date_created),
      direction: out ? 'out' : 'in',
      conversation: { id: c.parent_call_sid ?? c.sid },
      title: callTitle(out ? 'out' : 'in', seconds, c.status),
      original: { name: 'call.json', type: 'application/json', data: JSON.stringify(c) },
      extra: { status: c.status, seconds, ...(c.forwarded_from ? { forwardedFrom: c.forwarded_from } : {}) },
    },
    { status: c.status, seconds },
    WORKING.includes(c.status) ? [{ name: 'end of the call', reason: 'The call was still going on.', soon: true }] : [],
  );
}

const callOf = (http: Http, sid: string): Promise<Call> => http.json<Call>(`/Calls/${sid}.json`);

/** With both sides apart where Twilio can. For some recordings it answers 400 to that, and gives them in one channel only. */
async function sound(http: Http, r: Recording) {
  const get = (channels?: number) => http.stream(`/Recordings/${r.sid}.mp3`, { query: { RequestedChannels: channels } });
  if (r.channels !== 2) return get();
  try {
    return await get(2);
  } catch (err) {
    if (!(err instanceof Problem) || err.more.status !== 400) throw err;
    return get(1);
  }
}

async function recording(ctx: Ctx, http: Http, calls: Calls, seen: Map<string, Answer>, r: Recording): Promise<Captured | undefined> {
  const sid = r.call_sid;
  let answer = sid ? seen.get(sid) : undefined;
  if (sid && !answer) seen.set(sid, (answer = await calls.attempt(() => callOf(http, sid))));
  const call = answer && 'value' in answer ? answer.value : undefined;
  const secret = Boolean(r.encryption_details);
  const name = secret ? 'recording (encrypted).mp3' : 'recording.mp3';
  const words: string[] = [];
  const parts: Array<Part | Missing> = [];
  // Twilio keeps calls for 13 months, recordings for longer.
  if (answer && 'reason' in answer) parts.push({ name: 'caller and called number', ...(answer.again ? answer : { reason: 'Twilio no longer has the call of this recording.' }) });
  if (r.status === 'completed') {
    parts.push({ name, type: 'audio/mpeg', key: r.sid, open: () => sound(http, r) });
    const t = await calls.attempt(async () => {
      try {
        return (await http.json<Listed<'transcriptions', { status: string; transcription_text: string | null }>>(`/Recordings/${r.sid}/Transcriptions.json`)).transcriptions;
      } catch (err) {
        // Not every key may read them, and most recordings have none.
        if (err instanceof Problem && (err.kind === 'permission' || err.kind === 'gone')) return [];
        throw err;
      }
    });
    if ('value' in t) words.push(...t.value.map((x) => x.transcription_text ?? '').filter(Boolean));
    else parts.push({ name: 'transcript', ...t });
  } else if (r.status === 'absent') parts.push({ name, reason: 'Twilio has no audio for this recording.' });
  else if (r.status === 'deleted') parts.push({ name, reason: 'The recording was deleted at Twilio.' });
  else parts.push({ name, reason: 'Twilio was still working on the recording.', soon: true });

  const out = call && call.direction !== 'inbound';
  const seconds = Number(r.duration ?? 0);
  return calls.item(
    {
      account: ctx.field('accountSid'),
      sourceId: r.sid,
      kind: 'recording',
      sender: party(call?.from, out ? undefined : call?.caller_name),
      recipients: some(party(call?.to)),
      sentAt: isoDate(r.start_time ?? r.date_created),
      direction: call ? (out ? 'out' : 'in') : undefined,
      conversation: sid ? { id: call?.parent_call_sid ?? sid! } : r.conference_sid ? { id: r.conference_sid } : undefined,
      title: `Recording${seconds ? callTitle(undefined, seconds).slice(4) : ''}`,
      text: words.join('\n') || undefined,
      original: { name: 'recording.json', type: 'application/json', data: JSON.stringify(call ? { ...r, call } : r) },
      extra: { seconds, status: r.status, ...(secret ? { encrypted: true } : {}), ...(r.conference_sid ? { conference: true } : {}) },
    },
    { status: r.status, seconds, words },
    parts,
  );
}
