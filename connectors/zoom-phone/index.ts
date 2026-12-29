/** Zoom Phone of a whole account: texts with pictures, call recordings with their transcript, and voicemail. */
import { careful, isGeneral, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Captured, type Ctx, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { typeOfName } from '../../core/text.js';
import { inPieces, timeStream, walkMany, type Stream } from '../../core/many.js';
import { givenUp } from '../_shared/one-file.js';
import { zoom, zoomAddress, zoomFields, zoomMarkRanOut, zoomPage, zoomSteps } from '../_shared/zoom.js';

interface Party {
  readonly phone_number?: string;
  readonly display_name?: string;
  readonly is_session_owner?: boolean;
  readonly owner?: { readonly id?: string };
}
interface Session {
  readonly session_id: string;
  readonly session_type?: string;
  readonly participants?: readonly Party[];
}
interface Sms {
  readonly message_id: string;
  readonly date_time: string;
  readonly direction: string;
  readonly message?: string;
  readonly sender?: Party;
  readonly to_members?: readonly Party[];
  readonly delivery_status?: string;
  readonly attachments?: ReadonlyArray<{ readonly id?: string; readonly name?: string; readonly type?: string; readonly download_url?: string }>;
}
interface Call {
  readonly id: string;
  readonly call_id?: string;
  readonly date_time: string;
  readonly direction?: string;
  readonly duration?: number;
  readonly caller_name?: string;
  readonly caller_number?: string;
  readonly callee_name?: string;
  readonly callee_number?: string;
  readonly download_url?: string;
  readonly owner?: { readonly id?: string; readonly name?: string; readonly extension_number?: number | string };
}

/** "+15555550100". Zoom leaves the plus sign out now and then; short numbers are extensions and stay as they are. */
const number = (n?: string): string | undefined => (n ? (/^\d{11,15}$/.test(n) ? `+${n}` : n) : undefined);
const person = (name?: string, tel?: string): Person | undefined => (name || tel ? { ...(name ? { name } : {}), ...(number(tel) ? { address: number(tel) } : {}) } : undefined);
const people = (list: ReadonlyArray<Person | undefined>): Person[] => list.filter((p): p is Person => p !== undefined);
const seconds = (t: string): string => t.replace(/\.\d+Z$/, 'Z');
const MONTH = 29;
/** So long after a call its transcript may still come. */
const LATE_DAYS = 2;
const range = (r: { from: string; to: string }) => ({ from: seconds(r.from), to: seconds(r.to) });

export default defineConnector({
  id: 'zoom-phone',
  name: 'Zoom Phone',
  group: 'text',
  everyMinutes: 15,
  fields: [...zoomFields, { id: 'voicemail', label: 'Copy voicemail too', kind: 'yes-no', start: 'yes', optional: true, help: 'Zoom gives voicemail only to Business and Enterprise accounts. On a smaller plan choose No.' }],
  setup: zoomSteps(['phone:read:list_sms_sessions:admin', 'phone:read:sms_session:admin', 'phone:read:list_call_recordings:admin', 'phone:read:call_recording:admin', 'phone:read:recording_transcript:admin', 'phone:read:list_voicemails:admin', 'phone:read:voicemail:admin']),

  async test(ctx) {
    const http = zoom(ctx);
    const now = ctx.now().getTime();
    const week = { ...range({ from: new Date(now - 7 * 86_400_000).toISOString(), to: new Date(now).toISOString() }) };
    const texts = await zoomPage(http, '/phone/sms/sessions', 'sms_sessions', { ...week, session_type: 'all', filter_type: 'sent_received_message_time' });
    const calls = await zoomPage(http, '/phone/recordings', 'recordings', week);
    if (ctx.field('voicemail') !== 'no') {
      try {
        await zoomPage(http, '/phone/voice_mails', 'voice_mails', week);
      } catch (err) {
        // A missing scope says itself what to do.
        if (isGeneral(err) || /missing a scope/.test((err as Problem).message)) throw err;
        return { ok: false, message: `Texts and recorded calls work, but Zoom refuses voicemail. It gives that only to Business and Enterprise accounts. On a smaller plan choose No at "Copy voicemail too". ${(err as Problem).message}` };
      }
    }
    return { ok: true, message: `Works. In the last 7 days there were ${texts.items.length}${texts.next ? ' or more' : ''} conversations by text and ${calls.items.length}${calls.next ? ' or more' : ''} recorded calls.` };
  },

  async *pull(ctx, cursor) {
    const http = zoom(ctx);
    // Zoom gives voicemail of the last six months.
    const half = new Date(ctx.now().getTime() - 179 * 86_400_000).toISOString();
    type Look = { from: string; to: string; next?: string };
    const sessions = (r: Look) => zoomPage<Session>(http, '/phone/sms/sessions', 'sms_sessions', { ...range(r), session_type: 'all', filter_type: 'sent_received_message_time' }, r.next);
    const recordings = (r: Look) => zoomPage<Call>(http, '/phone/recordings', 'recordings', range(r), r.next);
    const voicemail = (r: Look) => zoomPage<Call>(http, '/phone/voice_mails', 'voice_mails', range(r), r.next);
    const streams = (care: Care): Stream[] => [
      timeStream<{ session: Session; from: string; to: string }>(ctx, 'texts', 'Texts', {
        earliest: ctx.since ?? '2019-01-01T00:00:00Z',
        markRanOut: zoomMarkRanOut,
        page: inPieces(MONTH, async (r) => {
          const p = await sessions(r);
          return { items: p.items.map((session) => ({ session, from: r.from, to: r.to })), next: p.next };
        }),
        each: ({ session, from, to }) => texts(ctx, http, care, session, { from, to }),
      }),
      timeStream<Call>(ctx, 'calls', 'Recorded calls', {
        earliest: ctx.since ?? '2019-01-01T00:00:00Z',
        overlapMinutes: 1440,
        markRanOut: zoomMarkRanOut,
        page: inPieces(MONTH, recordings),
        each: (c) => call(ctx, http, care, c, 'recording'),
      }),
      timeStream<Call>(ctx, 'voicemail', 'Voicemail', {
        earliest: ctx.since && ctx.since > half ? ctx.since : half,
        overlapMinutes: 1440,
        markRanOut: zoomMarkRanOut,
        page: inPieces(MONTH, async (r) => (r.to < half ? { items: [] } : voicemail({ ...r, from: r.from < half ? half : r.from }))),
        each: (c) => call(ctx, http, care, c, 'voicemail'),
      }),
    ].filter((s) => s.key !== 'voicemail' || ctx.field('voicemail') !== 'no');
    yield* careful(ctx, cursor, {
      probe: () => recordings({ from: new Date(ctx.now().getTime() - 86_400_000).toISOString(), to: ctx.now().toISOString() }),
      walk: (care, at) => walkMany(ctx, at, streams(care)),
      // Zoom gives nothing by its number, so the list of that moment is asked for.
      again: async (id, care) => {
        const [what, time, number, session] = id.split(' ');
        const second = Date.parse(time);
        const moment = { from: new Date(second - 1000).toISOString(), to: new Date(second + 1000).toISOString() };
        if (what !== 'text') {
          const c = (await (what === 'recording' ? recordings : voicemail)(moment)).items.find((x) => x.id === number);
          return c && call(ctx, http, care, c, what as 'recording' | 'voicemail', true);
        }
        const s = (await sessions(moment)).items.find((x) => x.session_id === session);
        return s && (await texts(ctx, http, care, s, moment, number))[0];
      },
    });
  },
});

/** The texts of one conversation in a stretch of time. `again`: only the one with this number, also if it is known. */
async function texts(ctx: Ctx, http: Http, care: Care, s: Session, r: { from: string; to: string }, again?: string): Promise<Captured[]> {
  const out: Captured[] = [];
  const owner = s.participants?.find((p) => p.is_session_owner);
  for (let next: string | undefined, first = true; first || next; first = false) {
    const p: { items: readonly Sms[]; next?: string } = await zoomPage<Sms>(http, `/phone/sms/sessions/${encodeURIComponent(s.session_id)}`, 'sms_histories', { ...range(r), page_size: 100, sort: 1 }, next);
    next = p.next;
    for (const m of p.items) {
      if (again && m.message_id !== again) continue;
      const sent = /^out/i.test(m.direction);
      const account = number(owner?.phone_number ?? (sent ? m.sender?.phone_number : m.to_members?.find((t) => t.owner)?.phone_number ?? m.to_members?.[0]?.phone_number)) ?? ctx.field('accountId');
      if (!again && (await ctx.known({ account, sourceId: m.message_id, version: 'text' }))) continue;
      const others = (s.participants ?? []).filter((x) => x !== owner);
      out.push({
        account,
        sourceId: m.message_id,
        version: 'text',
        kind: 'message',
        sender: person(m.sender?.display_name, m.sender?.phone_number),
        recipients: people((m.to_members ?? []).map((t) => person(t.display_name, t.phone_number))),
        sentAt: m.date_time,
        direction: sent ? 'out' : 'in',
        conversation: { id: s.session_id, name: others.map((x) => x.display_name || number(x.phone_number)).filter(Boolean).join(', ') || undefined },
        text: m.message ?? '',
        original: { name: 'text.json', type: 'application/json', data: JSON.stringify({ ...m, session: s }) },
        attachments: (m.attachments ?? []).filter((a) => a.download_url).map((a, i) => care.file(`text ${m.date_time} ${m.message_id} ${s.session_id}`, a.name || `attachment ${i + 1}${/^(PNG|GIF|JPG)$/.test(a.type ?? '') ? `.${a.type!.toLowerCase()}` : ''}`, typeOfName(a.name || `x.${(a.type ?? 'bin').toLowerCase()}`), async () => http.stream(zoomAddress(a.download_url!)))),
        extra: { ...(m.delivery_status ? { status: m.delivery_status } : {}), ...(s.session_type ? { line: s.session_type } : {}) },
      });
    }
  }
  return out;
}

async function call(ctx: Ctx, http: Http, care: Care, c: Call, what: 'recording' | 'voicemail', again = false): Promise<Captured | undefined> {
  const out = c.direction === 'outbound';
  const [caller, callee] = [person(c.caller_name, c.caller_number), person(c.callee_name, c.callee_number)];
  // The number of the person or the line: names can change.
  const account = c.owner?.id ?? ctx.field('accountId');
  const sourceId = `${what} ${c.id}`;
  if (!again && (await ctx.known({ account, sourceId, version: what }))) return undefined;
  const wait = `${what} ${c.date_time} ${c.id}`;
  // Null: there will be none.
  let words: Words | null | undefined;
  let trouble: unknown;
  const wordsOf = { recording: transcript, voicemail: said }[what];
  if (wordsOf) {
    try {
      words = await wordsOf(http, c.id);
    } catch (err) {
      trouble = await care.own(err);
    }
    // Zoom writes it some time after the call.
    if (words === undefined && !trouble && ctx.now().getTime() - Date.parse(c.date_time) < LATE_DAYS * 86_400_000) {
      // Sounds that couldn't be had before are tried at every look; they don't wait for the transcript.
      if (again && !care.lacksFile(wait)) return undefined;
      if (!again) care.later(wait, LATE_DAYS);
      // At a later look "service" says that something is still to come: the sounds are kept, and the call stays open.
      trouble = new Problem(again ? 'service' : 'gone', `Zoom had no transcript of this ${what === 'voicemail' ? 'voicemail' : 'call'} yet. It is looked for again for 2 days; many never get one.`, { status: 404 });
    }
  }
  const last = again && !!words && care.lastTry(wait);
  const sounds = c.download_url ? [care.file(wait, `${what}.mp3`, 'audio/mpeg', async () => http.stream(zoomAddress(c.download_url!)))] : [];
  return {
    account,
    sourceId,
    version: what,
    // Without a transcript a later look brings nothing new, except sounds that were refused at first; the core knows that.
    ...(again && words ? { completes: true } : {}),
    kind: 'recording',
    sender: caller,
    recipients: people([callee]),
    sentAt: c.date_time,
    direction: out ? 'out' : 'in',
    conversation: c.call_id ? { id: c.call_id } : undefined,
    title: what === 'voicemail' ? 'Voicemail' : 'Recorded call',
    text: words?.text,
    original: { name: `${what}.json`, type: 'application/json', data: JSON.stringify(c) },
    attachments: [
      ...(last ? sounds.map(givenUp) : sounds),
      ...(words ? [{ name: `transcript.${words.ending}`, type: words.ending === 'json' ? 'application/json' : 'text/plain', data: Buffer.from(words.raw) }] : []),
      ...(trouble ? [care.file(wait, 'transcript.json', 'application/json', () => Promise.reject(trouble))] : []),
    ],
    extra: { ...(c.owner?.name ? { owner: c.owner.name } : {}), ...(c.duration !== undefined ? { seconds: c.duration } : {}) },
  };
}

interface Words {
  readonly raw: string;
  readonly text: string;
  readonly ending: 'json' | 'txt';
}
/** What Zoom wrote down of a voicemail. The states of it: 0 none yet, 1 at work, 2 done, 5 switched on; all others: none will come. */
async function said(http: Http, id: string): Promise<Words | null | undefined> {
  let t: { content?: string; status?: number } | undefined;
  try {
    t = (await http.json<{ transcription?: { content?: string; status?: number } }>(`/phone/voice_mails/${encodeURIComponent(id)}`)).transcription;
  } catch (err) {
    // 300: this voicemail is gone.
    if (err instanceof Problem && (err.kind === 'gone' || (err.more.status === 400 && err.kind !== 'permission'))) return null;
    throw err;
  }
  if (t?.content?.trim()) return { raw: t.content, ending: 'txt', text: t.content };
  return [0, 1, 5].includes(t?.status ?? 0) ? undefined : null;
}
/** Many recordings have no transcript; that is no fault. A missing right is one. */
async function transcript(http: Http, id: string): Promise<Words | undefined> {
  let raw: string;
  try {
    raw = await http.text(`/phone/recording_transcript/download/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err instanceof Problem && (err.kind === 'gone' || (err.more.status === 400 && err.kind !== 'permission'))) return undefined;
    throw err;
  }
  try {
    const t = JSON.parse(raw) as { timeline?: Array<{ text?: string; userId?: string; users?: Array<{ username?: string }> }> };
    return { raw, ending: 'json', text: (t.timeline ?? []).map((l) => [l.users?.[0]?.username || l.userId, l.text ?? ''].filter(Boolean).join(': ')).join('\n') };
  } catch {
    return raw.trim() ? { raw, ending: 'txt', text: raw } : undefined;
  }
}
