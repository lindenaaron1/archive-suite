/** Aircall, a whole company: calls with recordings, voicemail and transcripts by asking, texts and WhatsApp by a webhook. */
import { defineConnector, Problem, WrongSignature, type Captured, type Ctx, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { isoDate, sameSecret, versionOf } from '../../core/ids.js';
import type { TimeWalk } from '../../core/paging.js';
import { bodyJson } from '../../core/webhook.js';
import { againStream, callTitle, endingOf, streamOfText, fromLast, notAPage, OVERLAP, phone, spoken, withCalls, withoutProof, type Calls, type Missing, type Part } from '../_shared/calls.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';

interface Meta {
  readonly next_page_link?: string | null;
}
interface User {
  readonly id?: number | string;
  readonly name?: string;
  readonly email?: string;
}
interface Line {
  readonly id?: number | string;
  readonly name?: string;
  readonly digits?: string;
}
interface Contact {
  readonly first_name?: string | null;
  readonly last_name?: string | null;
  readonly company_name?: string | null;
}
interface Call {
  readonly id: number | string;
  readonly direction: string;
  readonly status: string;
  readonly missed_call_reason?: string | null;
  readonly started_at: number;
  readonly answered_at?: number | null;
  readonly ended_at?: number | null;
  readonly duration?: number;
  readonly voicemail?: string | null;
  readonly recording?: string | null;
  readonly raw_digits?: string | null;
  readonly user?: User | null;
  readonly number?: Line | null;
  readonly contact?: Contact | null;
  readonly comments?: ReadonlyArray<{ readonly id?: number; readonly content?: string; readonly posted_at?: number; readonly posted_by?: User | null }>;
  readonly tags?: ReadonlyArray<{ readonly id?: number; readonly name?: string }>;
}
interface Hook {
  readonly webhook_id: string;
  readonly url: string;
  readonly active: boolean;
  readonly token: string;
  readonly events: readonly string[];
}
interface Message {
  readonly id: string | number;
  readonly direction?: string;
  readonly external_number?: string | null;
  readonly external_user_id?: string;
  readonly external_user_display_name?: string;
  readonly raw_digits?: string | null;
  readonly body?: string | null;
  readonly template_content?: unknown;
  readonly status?: string;
  readonly channel?: string | null;
  readonly created_at?: string;
  readonly sent_at?: string | null;
  readonly media_details?: ReadonlyArray<{ readonly file_name?: string; readonly file_type?: string; readonly presigned_url?: string }> | null;
  readonly group_conversation_id?: string;
  readonly participants?: readonly string[];
  readonly number?: Line | null;
  readonly contact?: Contact | null;
  readonly user?: User | null;
}

interface Event {
  readonly event?: string;
  readonly token?: unknown;
  readonly data?: Message;
}

const PAGE = 50;
/** What a change of delivery brings has no words, so only these are asked for. */
const EVENTS = ['message.sent', 'message.received', 'whatsapp_username_message.sent', 'whatsapp_username_message.received', 'group_message.sent', 'group_message.received'];
const HISTORY = 185 * 86_400_000;

function aircall(ctx: Ctx): Http {
  return ctx.http.with({
    base: 'https://api.aircall.io/v1',
    auth: { basic: [ctx.field('apiId'), ctx.field('apiToken')] },
    explain: ({ status, headers }) => {
      const more = { status };
      if (status === 401 || status === 403) return new Problem('key', 'Aircall refused the API ID or the API token. Make a new API key (step 1) and paste both here.', more);
      const reset = Number(headers.get('x-aircallapi-reset'));
      if (status === 429 && reset > 1e9 && !headers.get('retry-after')) return new Problem('limit', 'Aircall asks for a pause.', { ...more, retryAt: new Date((reset > 1e12 ? reset : reset * 1000) + 1000) });
      return undefined;
    },
  });
}

const seconds = (iso: string, up = false): number => (up ? Math.ceil : Math.floor)(Date.parse(iso) / 1000);
const time = (s: number | null | undefined): string | undefined => isoDate(s ?? undefined);

const list = (http: Http, r: { readonly from: string; readonly to: string; readonly page: number }) =>
  http.json<{ meta: Meta; calls: readonly Call[] }>('/calls', { query: { from: seconds(r.from), to: seconds(r.to, true), order: 'asc', per_page: PAGE, page: r.page, fetch_contact: true } });

export default defineConnector({
  id: 'aircall',
  name: 'Aircall',
  group: 'voice',
  fields: [
    { id: 'apiId', label: 'API ID', kind: 'text' },
    { id: 'apiToken', label: 'API token', kind: 'secret', help: 'Aircall shows it once, when the key is made.' },
  ],
  setup: [
    { text: 'Sign in to the Aircall Dashboard as an administrator. Open Integrations & API, API keys, and press "Add a new API key". Name it archive.', link: { label: 'Aircall Dashboard', url: 'https://dashboard.aircall.io' } },
    { text: 'Copy the API ID and the API token into the fields. Aircall has no keys with fewer rights; the archive only reads calls and has new texts sent to it.', link: { label: 'Aircall: authentication', url: 'https://developers.aircall.io/api-references' } },
    { text: 'Press Test, then Save. The archive then tells Aircall by itself to send every new text and WhatsApp message here. You see it in the Dashboard as a webhook named "Archive"; leave it there.' },
  ],

  async test(ctx) {
    const http = aircall(ctx);
    const now = ctx.now().toISOString();
    const r = await list(http, { from: new Date(ctx.now().getTime() - 7 * 86_400_000).toISOString(), to: now, page: 1 });
    await hooks(http);
    return { ok: true, message: `Works. In the last 7 days there were ${r.calls.length}${r.meta.next_page_link ? ' or more' : ''} calls. Texts are copied from the first look on; Aircall doesn't hand out older ones.` };
  },

  async *pull(ctx, cursor) {
    const http = aircall(ctx);
    const plan = { transcripts: true };
    yield* withCalls(ctx, cursor, {
      probe: () => http.json('/ping'),
      walk: (kit, at) => {
        const walk: TimeWalk<Call> = {
          overlapMinutes: OVERLAP,
          page: fromLast<Call>((c) => time(c.started_at), async (r) => {
            const { calls, meta } = await list(http, r);
            return { items: calls, more: Boolean(meta.next_page_link) };
          }),
          each: (c) => callItem(ctx, http, kit, plan, c),
          // Aircall has six months of calls. Asking for older ones gives nothing.
          earliest: new Date(Math.max(ctx.now().getTime() - HISTORY, ctx.since ? Date.parse(ctx.since) : 0)).toISOString(),
        };
        return walkMany(ctx, at, [webhook(ctx, http), timeStream(ctx, 'calls', 'Calls', walk), againStream(ctx, 'again', 'Calls', walk)]);
      },
      again: async (id, kit) => callItem(ctx, http, kit, plan, await callOf(http, id)),
    });
  },

  // Aircall doesn't sign. It puts the token of the webhook into every message; only Aircall and this archive know it.
  async check(ctx, request) {
    const token = await ctx.keep.get('webhook token');
    const sent = bodyJson<Event>(request)?.token;
    if (!token || typeof sent !== 'string' || !sameSecret(sent, token)) throw new WrongSignature('The token of this message is missing or wrong.');
  },

  async receive(ctx, request) {
    const e = bodyJson<Event>(request);
    if (typeof e?.event !== 'string') throw new Problem('format', 'This message of Aircall can\'t be read.');
    if (!EVENTS.includes(e.event)) return [];
    if (!e.data?.id) throw new Problem('format', 'Aircall sent a text without its number.');
    return [messageItem(ctx, e.event, e.data, request.receivedAt)];
  },
});

async function hooks(http: Http): Promise<Hook[]> {
  const out: Hook[] = [];
  for (let page = 1; ; page++) {
    const r = await http.json<{ meta: Meta; webhooks: readonly Hook[] }>('/webhooks', { query: { per_page: PAGE, page } });
    out.push(...r.webhooks);
    if (!r.meta.next_page_link) return out;
  }
}

/** Aircall switches a webhook off after many failures. Looked at in every run. */
function webhook(ctx: Ctx, http: Http): Stream {
  return {
    key: 'texts',
    name: 'Texts',
    async *walk() {
      const url = ctx.addresses.webhook;
      const settings = { custom_name: 'Archive', url, events: EVENTS, active: true };
      let hook = (await hooks(http)).find((h) => h.url === url);
      if (!hook) hook = (await http.json<{ webhook: Hook }>('/webhooks', { json: settings, once: true })).webhook;
      else if (!hook.active || EVENTS.some((e) => !hook!.events.includes(e))) hook = (await http.json<{ webhook: Hook }>(`/webhooks/${encodeURIComponent(hook.webhook_id)}`, { method: 'PUT', json: settings })).webhook;
      if (hook.token && (await ctx.keep.get('webhook token')) !== hook.token) await ctx.keep.set('webhook token', hook.token);
      yield { cursor: {}, done: true };
    },
  };
}

const nameOf = (c: Contact | null | undefined): string | undefined => [c?.first_name, c?.last_name].filter(Boolean).join(' ') || c?.company_name || undefined;
const person = (address: string | undefined, name?: string): Person | undefined => (address || name ? { ...(name ? { name } : {}), ...(address ? { address } : {}) } : undefined);
const some = (p: Person | undefined): Person[] => (p ? [p] : []);
const accountOf = (n: Line | null | undefined): string => (n?.id === undefined ? 'company' : String(n.id));

const callOf = async (http: Http, id: Call['id'] | string): Promise<Call> => (await http.json<{ call: Call }>(`/calls/${id}`, { query: { fetch_contact: true } })).call;

const REFUSED = 403;
/** The address of a file is its own key and runs out after a while. A refusal says nothing about the API key or its rights. */
async function file(ctx: Ctx, url: string): Promise<AsyncIterable<Uint8Array>> {
  try {
    return await notAPage(await ctx.http.stream(url));
  } catch (err) {
    if (err instanceof Problem && (err.kind === 'key' || err.kind === 'permission')) throw new Problem('service', 'The address Aircall gave for this file no longer opens.', { status: REFUSED });
    throw err;
  }
}

/** Addresses of recordings are good for an hour. If one has run out, the call is asked for again. */
async function sound(ctx: Ctx, http: Http, c: Call, which: 'recording' | 'voicemail'): Promise<AsyncIterable<Uint8Array>> {
  try {
    return await file(ctx, c[which]!);
  } catch (err) {
    if (!(err instanceof Problem) || (err.kind !== 'gone' && err.more.status !== REFUSED)) throw err;
    const call = await callOf(http, c.id);
    if (!call[which]) throw new Problem('gone', `Aircall no longer has this ${which}.`);
    return file(ctx, call[which]);
  }
}

interface Transcription {
  readonly transcription?: { readonly content?: { readonly utterances?: ReadonlyArray<{ readonly text?: string; readonly participant_type?: string; readonly phone_number?: string | null; readonly user_id?: number | null }> } };
}

/** 404: this call has none. 403: the plan has none, so the others aren't asked for either. */
async function transcript(http: Http, plan: { transcripts: boolean }, c: Call): Promise<Transcription | undefined> {
  if (!plan.transcripts) return undefined;
  try {
    return await http.json<Transcription>(`/calls/${c.id}/transcription`);
  } catch (err) {
    if (err instanceof Problem && err.more.status === 403) plan.transcripts = false;
    else if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
    return undefined;
  }
}

async function callItem(ctx: Ctx, http: Http, kit: Calls, plan: { transcripts: boolean }, c: Call): Promise<Captured | undefined> {
  const parts: Array<Part | Missing> = [];
  if (c.status !== 'done') parts.push({ name: 'end of the call', reason: 'The call was still going on.', soon: true });
  if (c.recording) parts.push({ name: 'recording.mp3', type: 'audio/mpeg', key: 'recording', open: () => sound(ctx, http, c, 'recording') });
  if (c.voicemail) parts.push({ name: 'voicemail.mp3', type: 'audio/mpeg', key: 'voicemail', open: () => sound(ctx, http, c, 'voicemail') });

  const them = phone(c.raw_digits);
  const contact = nameOf(c.contact);
  const said = c.recording || c.voicemail ? await kit.attempt(() => transcript(http, plan, c)) : { value: undefined };
  if ('reason' in said) parts.push({ name: 'transcript', ...said });
  const raw = 'value' in said ? said.value : undefined;
  const words = spoken((raw?.transcription?.content?.utterances ?? []).map((u) => ({ who: u.participant_type === 'internal' ? (c.user?.name ?? 'Aircall') : (contact ?? phone(u.phone_number) ?? them), text: u.text })));
  const notes = (c.comments ?? []).map((n) => `Note${n.posted_by?.name ? ` by ${n.posted_by.name}` : ''}: ${n.content ?? ''}`);
  const tags = (c.tags ?? []).map((t) => t.name ?? '').filter(Boolean);

  const direction = c.direction === 'outbound' ? 'out' : c.direction === 'internal' ? 'internal' : 'in';
  const us = person(phone(c.number?.digits), c.user?.name ?? c.number?.name);
  const other = person(them, contact);
  const talk = c.answered_at && c.ended_at ? c.ended_at - c.answered_at : 0;
  return kit.item(
    {
      account: accountOf(c.number),
      sourceId: String(c.id),
      kind: 'call',
      sender: direction === 'in' ? other : us,
      recipients: some(direction === 'in' ? us : other),
      sentAt: time(c.started_at),
      direction,
      conversation: them ? { id: `${accountOf(c.number)} ${them}`, name: contact ?? them } : undefined,
      title: callTitle(direction, talk, c.voicemail ? 'voicemail' : c.answered_at ? undefined : 'not answered'),
      text: [words, ...notes].filter(Boolean).join('\n\n') || undefined,
      original: { name: 'call.json', type: 'application/json', data: withoutProof(raw ? { ...c, ...raw } : c, /^(recording|voicemail)$/) },
      extra: { seconds: talk, status: c.status, ...(c.missed_call_reason ? { missed: c.missed_call_reason } : {}), ...(tags.length ? { tags: tags.join(', ') } : {}) },
    },
    { status: c.status, seconds: talk, words, notes, tags },
    parts,
  );
}

function messageItem(ctx: Ctx, event: string, m: Message, since: string | undefined): Captured {
  const out = event.endsWith('.sent');
  const line = phone(m.number?.digits);
  const us = person(line, m.user?.name ?? m.number?.name);
  const from = phone(m.external_number ?? m.raw_digits) ?? m.external_user_id;
  const contact = nameOf(m.contact) ?? m.external_user_display_name;
  const others = (m.participants ?? []).map((p) => phone(p)!).filter((p) => p !== line);
  const them: Person[] = others.length ? others.map((address) => ({ address, ...(address === from && contact ? { name: contact } : {}) })) : some(person(from, contact));
  const sender = out ? us : (them.find((p) => p.address === from) ?? them[0]);
  const id = m.group_conversation_id ?? `${accountOf(m.number)} ${m.external_user_id ?? from ?? ''}`;
  const files = m.media_details ?? [];
  const template = m.template_content && !m.body ? JSON.stringify(m.template_content) : '';
  return {
    account: accountOf(m.number),
    sourceId: String(m.id),
    version: versionOf({ body: m.body ?? template, files: files.map((f) => f.file_name) }),
    kind: 'message',
    sender,
    recipients: out ? them : [...some(us), ...them.filter((p) => p !== sender)],
    sentAt: isoDate(m.sent_at ?? m.created_at),
    direction: out ? 'out' : 'in',
    conversation: { id, name: contact ?? (others.join(', ') || from) },
    text: m.body || template,
    original: { name: 'message.json', type: 'application/json', data: withoutProof(m, /^presigned_url$/) },
    attachments: files.filter((f) => f.presigned_url).map((f, i) => ({ name: f.file_name || `attachment ${i + 1}.${endingOf(f.file_type)}`, type: f.file_type?.includes('/') ? f.file_type : undefined, data: streamOfText(ctx, since, () => file(ctx, f.presigned_url!)) })),
    extra: { channel: event.startsWith('whatsapp') || m.channel === 'whatsapp' ? 'WhatsApp' : event.startsWith('group') ? 'group text' : 'text', ...(m.status ? { status: m.status } : {}) },
  };
}
