/** What the connections to Zoom share: an app of the account itself (Server-to-Server OAuth). */
import type { Care } from '../../core/careful/care.js';
import { Problem, type Captured, type Ctx, type Field, type Person, type Step } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { clientCredentials } from '../../core/oauth.js';
import { markRanOut } from '../../core/paging.js';
import { typeOfName } from '../../core/text.js';
import { spokenWords } from './vtt.js';
import { wordsOfZoomJson } from './zoom-words.js';

export const zoomFields: readonly Field[] = [
  { id: 'accountId', label: 'Account ID', kind: 'text', help: 'From the page "App Credentials" of the app.' },
  { id: 'clientId', label: 'Client ID', kind: 'text' },
  { id: 'clientSecret', label: 'Client secret', kind: 'secret' },
];

export const zoomSteps = (scopes: readonly string[]): Step[] => [
  { text: 'Open the Zoom App Marketplace as an administrator. Press Developers, Created Apps, the plus sign, Build an app. Choose Server-to-Server OAuth app and press Create. Name it Archive. If you can\'t choose it, the owner of the Zoom account has to allow it first, in the Zoom web portal: User Management, Roles, Role Settings, Advanced features, View and Edit for "Server-to-Server OAuth app".', link: { label: 'Zoom App Marketplace', url: 'https://marketplace.zoom.us/develop/create' } },
  { text: 'Copy the account ID, the client ID and the client secret into the boxes below.' },
  { text: 'Fill in a short description, your company, and a name and e-mail address on the page Information. Zoom asks for them, but the app stays in your account.' },
  { text: `Open Scopes, Add Scopes, and tick: ${scopes.join(', ')}. All of them only read.` },
  { text: 'Open Activation and press "Activate your app". The person who made the app has to stay an administrator: otherwise Zoom takes its rights away.' },
  { text: 'Fill in the boxes below and press Test.' },
];

export const zoom = (ctx: Ctx): Http =>
  ctx.http.with({
    base: 'https://api.zoom.us/v2',
    auth: clientCredentials(ctx, { tokenUrl: 'https://zoom.us/oauth/token', id: ctx.field('clientId'), secret: ctx.field('clientSecret'), clientAuth: 'basic', extra: { grant_type: 'account_credentials', account_id: ctx.field('accountId') } }),
    explain: ({ status, json }) => {
      // "The next page token is invalid or expired": it holds for 15 minutes only.
      if (String(json?.code ?? '') === '300' && /page token/i.test(json?.message ?? '')) return new Problem('format', 'Zoom doesn\'t know this page any more.', { status, code: PAGE_GONE });
      if (status < 400 || status === 429 || status >= 500) return undefined;
      const code = String(json?.code ?? '');
      const more = { status, code };
      if (code === '4711' || /does not contain scopes/i.test(json?.message ?? '')) return new Problem('permission', 'The app is missing a scope. Compare the scopes of the app with the setup step that begins with "Open Scopes", then press Activate again.', more);
      if (code === '124') return new Problem('key', 'Zoom doesn\'t accept the sign-in of the app. Check that the app is activated.', more);
      if (status === 403) return new Problem('permission', 'Zoom doesn\'t allow this. The plan or a setting of the account is missing, or the person who made the app isn\'t an administrator any more.', more);
      return undefined;
    },
  });

const PAGE_GONE = 'page-gone';
/** For a time walk: this saved page mark has run out. */
export const zoomMarkRanOut = (err: Problem): boolean => err.more.code === PAGE_GONE || markRanOut(err);

/** Zoom's own addresses are the only ones that get the token. */
export function zoomAddress(url: string): string {
  let u: URL | undefined;
  try {
    u = new URL(url);
  } catch {
    u = undefined;
  }
  if (u?.protocol !== 'https:' || !/(^|\.)(zoom\.us|zoom\.com|zoomgov\.com)$/.test(u.hostname)) throw new Problem('gone', 'Zoom gave an address that isn\'t its own, so this file wasn\'t fetched.');
  return u.toString();
}

interface ZoomPage {
  readonly next_page_token?: string;
}
/**
 * One page of a list. Zoom gives an empty mark on the last page. 30 entries are Zoom's own default: every address takes
 * them, and a meeting or a chat brings several requests of its own before the place is saved.
 */
export async function zoomPage<T>(http: Http, path: string, key: string, query: Record<string, string | number>, next?: string): Promise<{ items: readonly T[]; next?: string }> {
  const r = await http.json<ZoomPage & Record<string, unknown>>(path, { query: { page_size: 30, ...query, next_page_token: next } });
  return { items: (r[key] as T[] | undefined) ?? [], next: r.next_page_token || undefined };
}

const ENDINGS: Record<string, string> = { TRANSCRIPT: 'vtt', CC: 'vtt', CHAT: 'txt', CHAT_MESSAGE: 'json', TIMELINE: 'json', SUMMARY: 'json' };

/** So long after a meeting its transcript and its chat may still come. */
export const LATE_DAYS = 4;

/**
 * One file of a meeting. Transcripts and chats are read, so that their words can be found. One that can't be had now is
 * noted, and looked at again under the number `wait`. `again`: this is such a look; undefined, if it still isn't there.
 */
export async function meetingFile(http: Http, care: Care, o: { readonly wait: string; readonly young: boolean; readonly again?: boolean; readonly account: string; readonly id: string; readonly url: string; readonly type: string; readonly ending?: string; /** The name the file already has. */ readonly fileName?: string; /** Zoom says that it couldn't make this file. */ readonly failed?: boolean; readonly what?: string; readonly meeting: { readonly uuid: string; readonly topic?: string; readonly host?: Person; readonly start: string }; readonly at?: string; readonly record: unknown; readonly people?: readonly Person[]; readonly extra?: Captured['extra'] }): Promise<Captured | undefined> {
  const ending = (o.ending || ENDINGS[o.type] || 'bin').toLowerCase();
  const name = o.fileName || `${(o.what || o.type).toLowerCase().replaceAll('_', ' ').replace(/[^\w ()-]/g, '')}.${ending}`;
  let words: string | undefined;
  let trouble: Problem | undefined = o.failed ? new Problem('gone', 'Zoom couldn\'t archive this file.') : undefined;
  const json = ending === 'json' && ['TRANSCRIPT', 'CHAT_MESSAGE'].includes(o.type);
  if (!trouble && !o.fileName && (json || ['vtt', 'txt'].includes(ending))) {
    try {
      words = await http.text(zoomAddress(o.url));
    } catch (err) {
      trouble = await care.own(err);
      if (trouble.kind === 'gone' && o.again) return undefined;
      if (trouble.kind === 'gone' && o.young) care.later(o.wait, LATE_DAYS);
    }
  }
  const open = async () => {
    if (trouble) throw trouble;
    return words !== undefined ? Buffer.from(words) : http.stream(zoomAddress(o.url));
  };
  return {
    account: o.account,
    sourceId: o.id,
    version: o.failed ? 'failed' : 'file',
    ...(o.again ? { completes: true } : {}),
    kind: o.fileName ? 'file' : o.type.startsWith('CHAT') ? 'message' : 'recording',
    sender: o.meeting.host,
    recipients: o.people,
    sentAt: o.at ?? o.meeting.start,
    conversation: { id: o.meeting.uuid, ...(o.meeting.topic ? { name: o.meeting.topic } : {}) },
    title: `${o.meeting.topic || 'Meeting'} (${name.replace(/\.\w+$/, '')})`,
    text: words && (json ? wordsOfZoomJson(words) : ending === 'vtt' ? spokenWords(words) : words),
    original: { name: 'file.json', type: 'application/json', data: JSON.stringify(o.record) },
    attachments: [care.file(o.wait, name, ending === 'vtt' ? 'text/vtt' : typeOfName(name), open)],
    extra: { meetingStart: o.meeting.start, ...o.extra },
  };
}
