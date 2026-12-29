/** Dialpad, a whole company: calls with recordings, voicemail and transcripts by asking, texts by a signed webhook. */
import { defineConnector, Problem, WrongSignature, type Attachment, type Captured, type Ctx, type HookRequest, type Person } from '../../core/contract.js';
import type { Http, CallOptions } from '../../core/http.js';
import { isoDate, sha256 } from '../../core/ids.js';
import type { TimeWalk } from '../../core/paging.js';
import { bodyText, checkHmac } from '../../core/webhook.js';
import { againStream, aPage, callTitle, endingOf, fileOfText, foundAt, notAPage, OVERLAP, spoken, withCalls, type Calls, type Missing, type Part } from '../_shared/calls.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';

/** Numbers of Dialpad have up to 19 digits. They are kept as text, because JavaScript would round them. */
type Id = string | number;
interface Listed<T> {
  readonly items?: readonly T[] | null;
  readonly cursor?: string | null;
}
interface Party {
  readonly id?: Id;
  readonly type?: string;
  readonly name?: string | null;
  readonly email?: string | null;
  readonly phone?: string | null;
  readonly phone_number?: string | null;
  readonly members?: readonly Party[];
}
interface Call {
  readonly call_id: Id;
  readonly master_call_id?: Id | null;
  readonly entry_point_call_id?: Id | null;
  readonly contact?: Party | null;
  readonly target?: Party | null;
  readonly direction?: string | null;
  readonly date_started?: Id | null;
  readonly date_connected?: Id | null;
  readonly date_ended?: Id | null;
  readonly duration?: number | null;
  readonly external_number?: string | null;
  readonly internal_number?: string | null;
  readonly state?: string | null;
  readonly is_transferred?: boolean | null;
  readonly transcription_text?: string | null;
  readonly voicemail_link?: string | null;
  readonly voicemail_recording_id?: Id | null;
  readonly recording_details?: ReadonlyArray<{ readonly id: Id; readonly recording_type?: string; readonly url?: string | null }> | null;
  readonly screen_recording_urls?: readonly string[] | null;
}
interface Hook {
  readonly id: Id;
  readonly hook_url?: string | null;
  readonly signature?: { readonly secret?: string | null } | null;
}
interface Subscription {
  readonly id: Id;
  readonly direction?: string | null;
  readonly enabled?: boolean | null;
  readonly include_internal?: boolean | null;
  readonly target_id?: Id | null;
  readonly webhook?: Hook | null;
}
interface Text {
  readonly id: Id;
  readonly created_date: Id;
  readonly direction: string;
  readonly target?: Party | null;
  readonly contact?: Party | null;
  readonly sender_id?: Id | null;
  readonly from_number?: string;
  readonly to_number?: readonly string[];
  readonly mms?: boolean;
  readonly is_internal?: boolean;
  readonly message_status?: string;
  readonly text?: string | null;
  readonly text_content?: string | null;
  readonly mms_url?: string | null;
}

const NO_WORDS = 'Dialpad sends the texts without their words, because the API key was made without "Message content export". Make a new key with this scope (step 2) and paste it here. Texts that came in before stay without words.';

function dialpad(ctx: Ctx): Http {
  return ctx.http.with({
    base: 'https://dialpad.com/api/v2',
    auth: { bearer: ctx.field('key') },
    explain: ({ status, json }) => {
      const said = String(json?.error?.message ?? json?.error?.errors?.[0]?.message ?? '');
      const more = { status, code: /^[\w.-]{1,60}$/.test(said) ? said : undefined };
      if (status === 400 && said === 'rate_limit_exceeded') return new Problem('limit', 'Dialpad asks for a pause.', more);
      if (status === 401) return new Problem('key', 'Dialpad refused the API key. It may have run out. Make a new one (step 1) and paste it here.', more);
      if (status === 403) return new Problem('permission', 'Dialpad doesn\'t allow this with the API key. It has to be a company key with the scopes calls:list, recordings_export, transcripts:read and message content export (step 2). Scopes can\'t be added later: make a new key.', more);
      return undefined;
    },
  });
}

/** JSON whose long numbers become text before they are read. */
export const readBig = <T>(text: string): T => JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|-?\d{16,}(?![\d.eE])/g, (m) => (m[0] === '"' ? m : `"${m}"`))) as T;

async function ask<T>(ctx: Ctx, http: Http, path: string, options: CallOptions = {}): Promise<T> {
  for (let n = 0; ; n++) {
    const text = await http.text(path, { ...options, headers: { accept: 'application/json', ...options.headers } });
    try {
      return readBig<T>(text || '{}');
    } catch {
      if (n >= 2) throw new Problem('format', 'Dialpad sent an answer that can\'t be read.');
      await ctx.wait(1000 * (n + 1));
    }
  }
}

async function everything<T>(ctx: Ctx, http: Http, path: string): Promise<T[]> {
  const out: T[] = [];
  for (let cursor: string | undefined; ; ) {
    const r: Listed<T> = await ask(ctx, http, path, { query: { cursor } });
    out.push(...(r.items ?? []));
    if (!r.cursor) return out;
    cursor = r.cursor;
  }
}

/** Without `include_anonymized` Dialpad leaves out the calls of users that were deleted. */
const calls = (ctx: Ctx, http: Http, from: string, to: string, cursor?: string): Promise<Listed<Call>> =>
  ask(ctx, http, '/call', { query: { started_after: Date.parse(from) - 1, started_before: Date.parse(to) + 1, include_anonymized: true, cursor } });

export default defineConnector({
  id: 'dialpad',
  name: 'Dialpad',
  group: 'text',
  fields: [{ id: 'key', label: 'API key', kind: 'secret' }],
  setup: [
    { text: 'Sign in to Dialpad as a company administrator. Open Admin Settings, My Company, Authentication, API Keys, and press "Add Key". Name it archive and choose when it runs out: after that day nothing is copied until you make a new one.', link: { label: 'Dialpad: make an API key', url: 'https://developers.dialpad.com/docs/api-key-generation' } },
    { text: 'Under Additional Scopes tick the ones for the list of calls (calls:list), recordings (recordings_export), transcripts (transcripts:read) and "Message content export". Scopes can\'t be changed later. If "Message content export" isn\'t offered, ask Dialpad Customer Care to open it for your company: without it the words of texts are missing.' },
    { text: 'Press Save, copy the key at once and paste it into the field. Dialpad doesn\'t show it again.' },
    { text: 'Press Test, then Save. The archive then tells Dialpad by itself to send every new text here. You don\'t have to set up a webhook.' },
  ],

  async test(ctx) {
    const http = dialpad(ctx);
    const now = ctx.now().getTime();
    const list = await calls(ctx, http, new Date(now - 7 * 86_400_000).toISOString(), new Date(now).toISOString());
    const items = list.items ?? [];
    await everything<Subscription>(ctx, http, '/subscriptions/sms');
    // Recordings that only administrators may hear need a link that Dialpad makes for it. A test changes nothing there.
    const one = items.flatMap((c) => c.recording_details ?? []).find((r) => r.recording_type !== 'admincallrecording');
    if (one) await (await openRecording(ctx, http, one))[Symbol.asyncIterator]().return?.();
    const talked = items.find((c) => c.date_connected);
    if (talked) await transcript(ctx, http, talked);
    return { ok: true, message: `Works. In the last 7 days there were ${items.length}${list.cursor ? ' or more' : ''} calls. Texts are copied from the first look on; Dialpad doesn't hand out older ones.` };
  },

  async *pull(ctx, cursor) {
    const http = dialpad(ctx);
    const page: TimeWalk<Call>['page'] = async (r) => {
      const l = await calls(ctx, http, r.from, r.to, r.next);
      return { items: l.items ?? [], next: l.cursor ?? undefined };
    };
    yield* withCalls(ctx, cursor, {
      probe: () => ask(ctx, http, '/webhooks'),
      walk: (kit, at) => {
        const walk: TimeWalk<Call> = { overlapMinutes: OVERLAP, page, each: (c) => callItem(ctx, http, kit, c) };
        return walkMany(ctx, at, [webhook(ctx, http), timeStream(ctx, 'calls', 'Calls', walk), againStream(ctx, 'again', 'Calls', walk)]);
      },
      async again(key, kit) {
        const [time, id] = key.split(' ');
        return callItem(ctx, http, kit, await foundAt(page, time, (c) => String(c.call_id) === id));
      },
    });
  },

  // The body is a signed token (JWT, HS256) with the text in it. A text Dialpad sends twice is known by its number.
  check(ctx, request) {
    prove(ctx.webhookKey, request);
  },

  async receive(ctx, request) {
    const t = textOf(request);
    if (!t.id || !t.created_date) throw new Problem('format', 'Dialpad sent a text without its number or its time.');
    if (!('text' in t || 'text_content' in t) && !(await ctx.keep.get('without words'))) await ctx.keep.set('without words', 'yes');
    return [await textItem(ctx, t, request.receivedAt)];
  },
});

/** Sees to it in every run that Dialpad sends the texts here, and says so if it does it without the words. */
function webhook(ctx: Ctx, http: Http): Stream {
  return {
    key: 'texts',
    name: 'Texts',
    async *walk() {
      const url = ctx.addresses.webhook;
      let hook = (await everything<Hook>(ctx, http, '/webhooks')).find((h) => h.hook_url === url);
      const write = { hook_url: url, secret: ctx.webhookKey };
      if (!hook) hook = await ask<Hook>(ctx, http, '/webhooks', { json: write, once: true });
      // Without a secret Dialpad signs nothing, and every text would be refused here.
      else if (hook.signature?.secret !== ctx.webhookKey) await ask(ctx, http, `/webhooks/${hook.id}`, { method: 'PATCH', json: write });

      const mine = (await everything<Subscription>(ctx, http, '/subscriptions/sms')).find((s) => String(s.webhook?.id) === String(hook.id) && !s.target_id);
      // Whether Dialpad sends the words depends on the key that saved the subscription last.
      const by = sha256(ctx.field('key')).slice(0, 16);
      const good = mine && mine.enabled !== false && mine.direction === 'all' && mine.include_internal !== false && (await ctx.keep.get('subscribed with')) === by;
      if (!good) {
        const settings = { direction: 'all', enabled: true, status: false, include_internal: true };
        // The number of the webhook goes back as the number it is, not as text.
        const body = JSON.stringify(mine ? settings : { ...settings, endpoint_id: '#' }).replace('"#"', String(hook.id));
        await ask(ctx, http, mine ? `/subscriptions/sms/${mine.id}` : '/subscriptions/sms', { method: mine ? 'PATCH' : 'POST', body, headers: { 'content-type': 'application/json' }, once: !mine });
        await ctx.keep.set('subscribed with', by);
        if (await ctx.keep.get('without words')) await ctx.keep.set('without words', '');
      }
      if (await ctx.keep.get('without words')) throw new Problem('permission', NO_WORDS);
      yield { cursor: {}, done: true };
    },
  };
}

const pieces = (request: Pick<HookRequest, 'body'>): string[] => bodyText(request).split('.');
const inside = <T>(part: string | undefined): T => readBig<T>(Buffer.from(part ?? '', 'base64url').toString('utf8'));

function prove(key: string, request: Pick<HookRequest, 'body'>): void {
  const [head, payload, signature, ...more] = pieces(request);
  if (!head || !payload || !signature || more.length) throw new WrongSignature();
  checkHmac({ key, signed: `${head}.${payload}`, signature, encoding: 'base64url' });
  if (inside<{ alg?: string }>(head).alg !== 'HS256') throw new WrongSignature();
}

function textOf(request: Pick<HookRequest, 'body'>): Text {
  try {
    const t = inside<Text | null>(pieces(request)[1]);
    if (t && typeof t === 'object') return t;
  } catch {
    // Told below.
  }
  throw new Problem('format', 'This message of Dialpad can\'t be read.');
}

/** The picture of a text, by its large address or else by the one Dialpad gave. */
async function pictureOf(ctx: Ctx, url: string, since: string | undefined): Promise<Attachment> {
  const get = async (address: string) => {
    const r = await ctx.http.send(address);
    if (aPage(r.data)) throw new Problem('permission', 'Dialpad sent a web page instead of the picture.');
    return r;
  };
  try {
    // "=s0" asks for the picture in its full size; without it Dialpad gives a small one.
    const r = await fileOfText(ctx, since, () => get(/=[swh]\d+$/.test(url) ? url : `${url}=s0`)).catch((err: unknown) => {
      if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
      return fileOfText(ctx, since, () => get(url));
    });
    const type = r.headers.get('content-type')?.split(';')[0].trim() || undefined;
    return { name: `picture.${endingOf(type, 'jpg')}`, type, data: r.data };
  } catch (err) {
    if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
    return { name: 'picture', data: () => Promise.reject(err) };
  }
}

const some = (p: Person | undefined): Person[] => (p ? [p] : []);
const party = (p: Party | null | undefined, number?: string | null): Person | undefined => {
  const address = number || p?.phone || p?.phone_number || p?.email || undefined;
  return address || p?.name ? { ...(p?.name ? { name: p.name } : {}), ...(address ? { address } : {}) } : undefined;
};
/** Whose copy it is: the employee, department or office at Dialpad. */
const accountOf = (target?: Party | null): string => (target?.id === undefined || target.id === null ? 'company' : String(target.id));

async function textItem(ctx: Ctx, t: Text, since: string | undefined): Promise<Captured> {
  const out = t.direction === 'outbound';
  const to = t.to_number ?? [];
  const members = t.contact?.members ?? [];
  const nameFor = (number: string): Person => {
    const known = [t.target, t.contact, ...members].find((p) => p && (p.phone === number || p.phone_number === number));
    return { address: number, ...(known?.name ? { name: known.name } : {}) };
  };
  const missing = !('text' in t || 'text_content' in t);
  // The address of the picture can stand in the place of the words.
  const picture = t.mms_url ?? (t.mms && /^https:\/\/\S+$/.test(t.text ?? '') ? t.text : undefined);
  const words = t.text_content ?? (t.text === picture ? '' : t.text) ?? '';
  const attachments: Attachment[] = [];
  if (picture) attachments.push(await pictureOf(ctx, picture, since));
  if (missing) attachments.push({ name: 'words of the text', data: () => Promise.reject(new Problem('gone', NO_WORDS)) });
  return {
    account: accountOf(t.target),
    sourceId: String(t.id),
    version: 'text',
    kind: 'message',
    sender: t.from_number ? nameFor(t.from_number) : party(out ? t.target : t.contact),
    recipients: to.length ? to.map(nameFor) : some(party(out ? t.contact : t.target)),
    sentAt: isoDate(t.created_date),
    direction: t.is_internal ? 'internal' : out ? 'out' : 'in',
    conversation: t.contact?.id !== undefined ? { id: `${accountOf(t.target)} ${t.contact.id}`, name: t.contact.name || t.contact.phone || undefined } : undefined,
    text: words,
    original: { name: 'text.json', type: 'application/json', data: JSON.stringify(t) },
    attachments,
    extra: { ...(t.sender_id ? { sentBy: String(t.sender_id) } : {}), ...(t.message_status ? { status: t.message_status } : {}) },
  };
}

/** The key goes only to Dialpad's own addresses. */
function own(url: string): string {
  const u = new URL(url);
  if (u.protocol !== 'https:' || !/(^|\.)dialpad\.com$/.test(u.hostname)) throw new Problem('gone', 'Dialpad gave an address outside of dialpad.com for this recording.');
  return url;
}

async function openRecording(ctx: Ctx, http: Http, r: { readonly id: Id; readonly recording_type?: string; readonly url?: string | null }): Promise<AsyncIterable<Uint8Array>> {
  let url = r.url ?? `https://dialpad.com/${r.recording_type === 'voicemail' ? 'v' : 'r'}/${r.id}`;
  if (r.recording_type === 'admincallrecording') {
    // Dialpad hands these out only through a link; this one opens for administrators only.
    const share = await ask<{ access_link?: string }>(ctx, http, '/recordingsharelink', { json: { recording_id: String(r.id), recording_type: r.recording_type, privacy: 'admin' } });
    if (!share.access_link) throw new Problem('gone', 'Dialpad gave no link for this recording.');
    url = share.access_link;
  }
  return notAPage(await http.stream(own(url)));
}

/** Calls without a transcript, and plans without it, are no fault. */
async function transcript(ctx: Ctx, http: Http, c: Call): Promise<{ raw?: unknown; text: string }> {
  try {
    const t = await ask<{ lines?: ReadonlyArray<{ type?: string; name?: string | null; content?: string | null }> | null }>(ctx, http, `/transcripts/${c.call_id}`);
    const lines = (t.lines ?? []).filter((l) => l.type === 'transcript');
    return { ...(lines.length ? { raw: t } : {}), text: spoken(lines.map((l) => ({ who: l.name ?? undefined, text: l.content ?? '' }))) };
  } catch (err) {
    if (err instanceof Problem && (err.kind === 'gone' || err.kind === 'permission')) return { text: '' };
    throw err;
  }
}

async function callItem(ctx: Ctx, http: Http, kit: Calls, c: Call): Promise<Captured | undefined> {
  const parts: Array<Part | Missing> = [];
  const list = [...(c.recording_details ?? [])];
  if (c.voicemail_link && !list.some((r) => r.recording_type === 'voicemail')) list.push({ id: c.voicemail_recording_id ?? 'voicemail', recording_type: 'voicemail', url: c.voicemail_link });
  const count: Record<string, number> = {};
  for (const r of list) {
    const base = r.recording_type === 'voicemail' ? 'voicemail' : 'recording';
    count[base] = (count[base] ?? 0) + 1;
    parts.push({ name: `${base}${count[base] > 1 ? ` ${count[base]}` : ''}.mp3`, type: 'audio/mpeg', key: String(r.id), open: () => openRecording(ctx, http, r) });
  }
  if (c.screen_recording_urls?.length) parts.push({ name: 'screen recording', reason: 'Dialpad has no documented way to download screen recordings.' });

  const said = c.date_connected || list.length ? await kit.attempt(() => transcript(ctx, http, c)) : { value: { text: '' } as { raw?: unknown; text: string } };
  if ('reason' in said) parts.push({ name: 'transcript', ...said });
  const text = ('value' in said && said.value.text) || c.transcription_text || '';

  const inside = c.contact?.type === 'user' && !c.external_number;
  const out = c.direction === 'outbound';
  const direction = inside ? 'internal' : out ? 'out' : 'in';
  const [us, them] = [party(c.target, c.internal_number), party(c.contact, c.external_number)];
  const seconds = Math.round(Number(c.duration ?? 0) / 1000);
  const main = c.entry_point_call_id ?? c.master_call_id ?? c.call_id;
  const at = isoDate(c.date_started ?? c.date_connected ?? c.date_ended);
  return kit.item(
    {
      account: accountOf(c.target),
      sourceId: String(c.call_id),
      kind: 'call',
      sender: out ? us : them,
      recipients: some(out ? them : us),
      sentAt: at,
      direction,
      conversation: { id: String(main) },
      title: callTitle(direction, seconds, c.date_connected ? undefined : list.some((r) => r.recording_type === 'voicemail') ? 'voicemail' : 'not answered'),
      text: text || undefined,
      original: { name: 'call.json', type: 'application/json', data: JSON.stringify('value' in said && said.value.raw ? { ...c, transcript: said.value.raw } : c) },
      extra: { seconds, ...(c.state ? { state: c.state } : {}), ...(c.is_transferred ? { transferred: true } : {}) },
    },
    { text, seconds },
    parts,
    at,
    `${at} ${c.call_id}`,
  );
}
