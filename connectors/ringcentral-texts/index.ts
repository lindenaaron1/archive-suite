/**
 * Texts, faxes and voicemail of a whole RingCentral account. New ones come from the message sync of each extension; older
 * ones from message store reports, which RingCentral puts together step by step back in time.
 */
import { defineConnector, Problem, type Attachment, type Captured, type Ctx, type Cursor, type Json, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import { jwtBearer, jwtClaims } from '../../core/oauth.js';
import { openZip } from '../../core/zip.js';

const SERVER = 'https://platform.ringcentral.com';
const MEDIA = 'https://media.ringcentral.com';
/** As many messages as one sync answer may hold. */
const AT_ONCE = 250;
const DAY = 86_400_000;
/** Kinds of extensions that never hold messages. */
const NO_MESSAGES = new Set(['IvrMenu', 'AnnouncementOnly', 'ParkLocation', 'PagingOnly', 'Site', 'Room', 'Limited']);

interface Party {
  phoneNumber?: string;
  extensionNumber?: string;
  name?: string;
}
interface Message {
  id: number | string;
  extensionId?: string;
  type?: 'SMS' | 'Fax' | 'VoiceMail' | 'Pager' | 'Text';
  direction?: 'Inbound' | 'Outbound';
  from?: Party;
  to?: Party[];
  subject?: string;
  creationTime?: string;
  messageStatus?: string;
  deliveryErrorCode?: string;
  availability?: 'Alive' | 'Deleted' | 'Purged';
  conversationId?: number | string;
  faxPageCount?: number;
  attachments?: Array<{ id: number | string; uri?: string; type?: string; contentType?: string; fileName?: string; vmDuration?: number }>;
}
interface Extension {
  id: number | string;
  extensionNumber?: string;
  name?: string;
  type?: string;
}
interface Report {
  id: string;
  status: 'Accepted' | 'Pending' | 'InProgress' | 'AttemptFailed' | 'Failed' | 'Completed' | 'Cancelled';
}

interface State {
  /** Time of the first run. Older messages come from reports, newer ones from the sync. */
  first: string;
  /** By the number of the extension: its name in the archive, its place in the sync, or since when it has no messages. */
  ext: Record<string, { name: string; token?: string; time?: string; none?: string }>;
  /** Older ones: copied back to `to`. `report` is being made or read, `at` counts its messages. Missing: finished. */
  old?: { to: string; days: number; from?: string; report?: string; at?: number; tries?: number };
}

function ringCentral(ctx: Ctx): Http {
  return ctx.http.with({
    base: `${SERVER}/restapi/v1.0/account/~`,
    auth: jwtBearer(ctx, { tokenUrl: `${SERVER}/restapi/oauth/token`, assertion: ctx.field('jwt'), basic: [ctx.field('clientId'), ctx.field('clientSecret')] }),
    explain: ({ status, headers, json }) => {
      const more = { status, code: String(json?.errorCode ?? '') };
      // Asking again too early starts the pause from the beginning.
      if (status === 429 && !headers.get('retry-after')) return new Problem('limit', 'RingCentral asks for a pause.', { ...more, retryAt: new Date(ctx.now().getTime() + 61_000) });
      if (status === 403) return new Problem('permission', 'RingCentral doesn\'t allow this. The app needs the permissions Read Accounts and Read Messages (step 2), and the JWT credential has to belong to an administrator (step 3).', more);
      return undefined;
    },
  });
}

async function extensions(http: Http): Promise<Extension[]> {
  const all: Extension[] = [];
  for (let page = 1; ; page++) {
    const r = await http.json<{ records?: Extension[]; navigation?: { nextPage?: unknown } }>('/extension', { query: { page, perPage: 100 } });
    all.push(...(r.records ?? []));
    if (!r.navigation?.nextPage) return all.filter((e) => !NO_MESSAGES.has(e.type ?? ''));
  }
}

const nameOf = (e: Extension): string => [e.name, e.extensionNumber && `(${e.extensionNumber})`].filter(Boolean).join(' ') || `Extension ${e.id}`;

const person = (p: Party): Person => ({ ...(p.name ? { name: p.name } : {}), ...(p.phoneNumber || p.extensionNumber ? { address: p.phoneNumber ?? `extension ${p.extensionNumber}` } : {}) });

const TITLES: Record<string, string> = { SMS: 'Text message', Text: 'Text message', Pager: 'Message between extensions', Fax: 'Fax', VoiceMail: 'Voicemail' };
const ENDINGS: Record<string, string> = { 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'text/plain': '.txt', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/tiff': '.tif', 'application/pdf': '.pdf', 'video/mp4': '.mp4' };

/** Only RingCentral itself ever gets the token. */
function ownAddress(uri: string): string {
  const u = new URL(uri);
  if (u.protocol !== 'https:' || !/(^|\.)ringcentral\.com$/.test(u.hostname)) throw new Problem('format', 'RingCentral gave a file address that isn\'t its own.');
  return uri;
}

function* toItems(http: Http, m: Message, extension: string, account: string): Generator<Captured> {
  const base = { sourceId: String(m.id), account, original: { name: 'message.json', type: 'application/json', data: JSON.stringify(m) } };
  const type = m.type ?? 'Text';
  const title = m.type ? (TITLES[m.type] ?? m.type) : 'Message';
  if (m.availability !== 'Purged') {
    const failed = /fail/i.test(m.messageStatus ?? '');
    const words = type === 'SMS' || type === 'Pager' || type === 'Text' ? m.subject : undefined;
    // The words of a text come a second time as a file; that one is only fetched when they are missing here.
    const files = (m.attachments ?? []).filter((a) => !(words && a.type === 'Text'));
    const seconds = files.find((a) => a.vmDuration !== undefined)?.vmDuration;
    yield {
      ...base,
      // Read marks and delivery times change all the time and don't make a new version; a failed delivery does.
      version: versionOf({ type, subject: m.subject, from: m.from?.phoneNumber, to: m.to?.map((t) => t.phoneNumber ?? t.extensionNumber), files: files.map((a) => String(a.id)), failed }),
      kind: type === 'VoiceMail' ? 'recording' : 'message',
      sender: m.from && person(m.from),
      recipients: (m.to ?? []).map(person),
      sentAt: m.creationTime,
      conversation: m.conversationId === undefined ? undefined : { id: `${extension} ${m.conversationId}` },
      direction: type === 'Pager' ? 'internal' : m.direction === 'Outbound' ? 'out' : 'in',
      title: type === 'Fax' && m.faxPageCount ? `Fax, ${m.faxPageCount} ${m.faxPageCount === 1 ? 'page' : 'pages'}` : title,
      text: words ?? (type === 'Fax' ? m.subject : undefined),
      attachments: files.map(
        (a): Attachment => ({
          name: a.fileName ?? `${a.type ?? 'file'} ${a.id}${ENDINGS[(a.contentType ?? '').split(';')[0]] ?? ''}`,
          type: a.contentType,
          data: () => http.bytes(ownAddress(a.uri ?? `${MEDIA}/restapi/v1.0/account/~/extension/${extension}/message-store/${m.id}/content/${a.id}`), { maxBytes: 300 * 1024 * 1024 }),
        }),
      ),
      extra: { type: title, ...(m.messageStatus ? { status: m.messageStatus } : {}), ...(m.deliveryErrorCode ? { error: m.deliveryErrorCode } : {}), ...(seconds !== undefined ? { seconds } : {}) },
    };
  }
  if (m.availability === 'Deleted' || m.availability === 'Purged') yield { ...base, kind: 'deletion', version: 'deleted', title: `${title} deleted at RingCentral` };
}

export default defineConnector({
  id: 'ringcentral-texts',
  name: 'RingCentral texts, faxes, voicemail',
  group: 'text',
  everyMinutes: 5,
  fields: [
    { id: 'clientId', label: 'Client ID', kind: 'text', help: 'From the page of your app, step 2.', example: 'mAdEuPcLiEnTiD123' },
    { id: 'clientSecret', label: 'Client secret', kind: 'secret', help: 'Right below the client ID.' },
    { id: 'jwt', label: 'JWT credential', kind: 'secret-file', help: 'The long text from step 3.', check: (v) => (v.trim().split('.').length === 3 ? undefined : 'This is not a whole JWT credential. It has three parts with dots between them.') },
  ],
  setup: [
    { text: 'Sign in to the RingCentral developer console with an administrator\'s account.', link: { label: 'Developer console', url: 'https://developers.ringcentral.com/console' } },
    { text: 'Open Apps, press Create App, choose REST API App and press Next. Under Authentication choose JWT auth flow. Under Security add the app permissions Read Accounts and Read Messages, and choose that only your own RingCentral account can use the app. Press Create. Copy the Client ID and the Client Secret into the boxes below.' },
    { text: 'Point at your name at the top right and choose Credentials, then Create JWT. Choose "Only specific apps of my choice", paste the client ID, press Add app, then Create. Copy the JWT into the box below. If you give it an end date, write the date down: the copy stops on that day until you make a new one.', link: { label: 'How to make it', url: 'https://developers.ringcentral.com/guide/getting-started/create-credential' } },
    { text: 'Press Test.' },
  ],

  async test(ctx) {
    const http = ringCentral(ctx);
    const all = await extensions(http);
    const first = all.find((e) => e.type === 'User') ?? all[0];
    if (!first) return { ok: false, message: 'The sign-in works, but no extension was found. Make the JWT credential with an administrator\'s account.' };
    await http.json(`/extension/${first.id}/message-store`, { query: { perPage: 1 }, also: [404] });
    const end = Number(jwtClaims(ctx.field('jwt')).exp);
    const until = Number.isFinite(end) ? ` The JWT credential ends on ${new Date(end * 1000).toISOString().slice(0, 10)}. Make a new one before that day.` : '';
    return { ok: true, message: `Works. Found ${all.length} ${all.length === 1 ? 'extension' : 'extensions'}.${until}`, found: all.map(nameOf) };
  },

  async *pull(ctx, cursor) {
    const http = ringCentral(ctx);
    const now = ctx.now().toISOString();
    const s: State = cursor ? (structuredClone(cursor) as unknown as State) : { first: now, ext: {}, old: { to: now, days: 90 } };
    const place = (done = false): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(done ? { done } : {}) });
    const back = (iso: string, ms: number) => new Date(Date.parse(iso) - ms).toISOString();
    /** The name stays as it was first seen, because it is part of what tells two messages apart. */
    const account = (id: string, e?: Extension) => (s.ext[id] ??= { name: e ? nameOf(e) : `Extension ${id}` }).name;

    for (const e of await extensions(http)) {
      const id = String(e.id);
      const name = account(id, e);
      const x = s.ext[id];
      if (x.none && Date.parse(now) - Date.parse(x.none) < 7 * DAY) continue;
      const from = back(x.time ?? s.first, x.time ? 3_600_000 : DAY);
      type Sync = { records?: Message[]; syncInfo?: { syncToken?: string; syncTime?: string; olderRecordsExist?: boolean } };
      const sync = (query: Record<string, string | number>) => http.json<Sync>(`/extension/${id}/message-sync`, { query: { ...query, recordCount: AT_ONCE } });
      let r: Sync;
      let gap = false;
      try {
        try {
          r = x.token ? await sync({ syncType: 'ISync', syncToken: x.token }) : await sync({ syncType: 'FSync', dateFrom: from });
        } catch (err) {
          if (!x.token || !(err instanceof Problem) || err.more.status !== 400) throw err;
          r = await sync({ syncType: 'FSync', dateFrom: from }); // the place is too old, or too much happened since
          gap = true;
        }
      } catch (err) {
        if (!(err instanceof Problem) || err.more.status !== 404 || x.token) throw err;
        x.none = now; // this extension holds no messages; asked again in a week
        continue;
      }
      delete x.none;
      const records = r.records ?? [];
      for (const m of records) yield* toItems(http, m, id, name);
      if (gap || r.syncInfo?.olderRecordsExist || records.length >= AT_ONCE) {
        for (let page = 1; ; page++) {
          const l = await http.json<{ records?: Message[]; navigation?: { nextPage?: unknown } }>(`/extension/${id}/message-store`, { query: { dateFrom: from, dateTo: r.syncInfo?.syncTime ?? now, availability: ['Alive', 'Deleted', 'Purged'], page, perPage: AT_ONCE } });
          for (const m of l.records ?? []) yield* toItems(http, m, id, name);
          if (!l.navigation?.nextPage) break;
        }
      }
      if (r.syncInfo?.syncToken) x.token = r.syncInfo.syncToken;
      x.time = r.syncInfo?.syncTime ?? now;
      if (records.length) yield place();
    }

    const earliest = ctx.since ?? '2000-01-01T00:00:00.000Z';
    while (s.old) {
      const o = s.old;
      o.from ??= [back(o.to, o.days * DAY), new Date(earliest).toISOString()].sort().at(-1)!;
      if (o.from >= o.to) {
        delete s.old;
        break;
      }
      if (!o.report) {
        const made = await http.json<Report>('/message-store-report', { json: { dateFrom: o.from, dateTo: o.to } });
        o.report = made.id;
        o.at = 0;
        yield place();
      }
      const messages = await readReport(ctx, http, o);
      if (!messages) {
        o.report = undefined;
        o.tries = (o.tries ?? 0) + 1;
        const enough = o.tries >= 3;
        if (enough) o.tries = 0;
        yield place();
        if (enough) {
          // New messages are copied all the same, and at the usual pace: this is a problem of one part only.
          ctx.problemWith('The older messages', new Problem('service', 'RingCentral couldn\'t put the older messages together, three times in a row. New messages are copied all the same. It is tried again by itself.'));
          yield place(true);
          return;
        }
        continue;
      }
      for (let at = o.at ?? 0; at < messages.length; ) {
        for (const { m, extension } of messages.slice(at, at + 100)) yield* toItems(http, m, extension, account(extension));
        at += 100;
        if (at < messages.length) {
          o.at = at;
          yield place();
        }
      }
      if (Date.parse(o.from) <= Date.parse(earliest)) delete s.old;
      else s.old = { to: o.from, days: messages.length ? 90 : Math.min(o.days * 2, 3650) };
      yield place();
    }
    yield place(true);
  },
});

/** The messages of a report. Waits a little while it is being made; undefined if it has to be asked for again. */
async function readReport(ctx: Ctx, http: Http, o: NonNullable<State['old']>): Promise<Array<{ m: Message; extension: string }> | undefined> {
  const at = `/message-store-report/${o.report}`;
  for (let looks = 1; ; looks++) {
    let r: Report;
    try {
      r = await http.json<Report>(at);
    } catch (err) {
      if (err instanceof Problem && err.kind === 'gone') return undefined;
      throw err;
    }
    if (r.status === 'Completed') break;
    if (r.status === 'Failed' || r.status === 'Cancelled' || r.status === 'AttemptFailed') return undefined;
    if (looks >= 4) throw new Problem('limit', 'RingCentral is still putting the older messages together. It goes on by itself.', { code: 'report', retryAt: new Date(ctx.now().getTime() + 2 * 60_000) });
    await ctx.wait(15_000);
  }
  // The first file holds the messages as JSON. The others hold the pictures and recordings, which are fetched one by one.
  const files = (await http.json<{ records?: Array<{ uri: string }> }>(`${at}/archive`)).records ?? [];
  if (!files.length) return [];
  const zip = await openZip(await http.bytes(ownAddress(files[0].uri), { maxBytes: 500 * 1024 * 1024 }));
  const out: Array<{ m: Message; extension: string }> = [];
  for (const f of zip.filter((x) => /message-store\.json$/i.test(x.name)).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    let list: unknown;
    try {
      list = JSON.parse(Buffer.from(await f.bytes()).toString('utf8'));
    } catch (err) {
      if (err instanceof Problem) throw err;
      throw new Problem('format', 'The report of RingCentral can\'t be read.');
    }
    const messages = (Array.isArray(list) ? list : ((list as { records?: Message[] } | null)?.records ?? [])) as Message[];
    const folder = /extension\/([^/]+)\//.exec(f.name)?.[1];
    for (const m of messages) if (m?.id !== undefined) out.push({ m, extension: String(m.extensionId ?? folder ?? 'unknown') });
  }
  return out;
}
