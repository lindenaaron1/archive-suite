/** Tickets of Zendesk with everything that was written in them: the list of changed tickets first, then the comments of each. */
import { defineConnector, Problem, type Captured, type Ctx, type Person } from '../../core/contract.js';
import type { Auth, Http } from '../../core/http.js';
import { isoDate, versionOf } from '../../core/ids.js';
import { atOnce } from '../../core/paging.js';
import { htmlToText } from '../../core/text.js';
import { checkHost, ownHost } from '../../core/careful/address.js';
import { careful, type Care } from '../../core/careful/care.js';
import { timeStream, walkMany } from '../../core/many.js';
import { oneFile, withoutProof } from '../_shared/calls.js';

/** What the archive asks for. Files have a right of their own. */
const SCOPES = ['tickets:read', 'users:read', 'ticket_attachments:read'];

interface User {
  readonly id: number;
  readonly name?: string;
  readonly email?: string | null;
  readonly phone?: string | null;
  readonly role?: string;
}
interface Ticket {
  readonly id: number;
  readonly subject?: string | null;
  readonly raw_subject?: string | null;
  readonly status: string;
  readonly priority?: string | null;
  readonly type?: string | null;
  readonly tags?: readonly string[];
  readonly requester_id?: number;
  readonly assignee_id?: number | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly generated_timestamp: number;
  readonly via?: Via;
}
interface Via {
  readonly channel?: string | number;
  readonly source?: { readonly from?: Party; readonly to?: Party };
}
interface Party {
  readonly address?: string;
  readonly name?: string;
  readonly phone?: string;
}
interface File {
  readonly id: number;
  readonly file_name?: string;
  readonly content_url: string;
  readonly content_type?: string;
  readonly size?: number;
  readonly malware_scan_result?: string;
  readonly malware_access_override?: boolean;
}
interface Comment {
  readonly id: number;
  readonly type?: string;
  readonly author_id?: number;
  readonly body?: string;
  readonly html_body?: string;
  readonly plain_body?: string;
  readonly public?: boolean;
  readonly created_at: string;
  readonly attachments?: readonly File[];
  readonly via?: Via;
  /** Of a call. */
  readonly data?: { readonly recording_url?: string; readonly transcription_text?: string; readonly call_duration?: number; readonly from?: string; readonly to?: string } | null;
}
interface TicketPage {
  readonly tickets?: readonly Ticket[];
  readonly users?: readonly User[];
  readonly after_cursor?: string | null;
  readonly end_of_stream?: boolean;
}

const address = { end: '.zendesk.com', example: 'https://garden.zendesk.com' };
/** Most replies of a ticket in one answer. */
const PAGE = 100;
/** Each ticket needs a request of its own for its replies, so a place is saved after fewer of them. */
const TICKETS = 50;
/** Changes of these alone are no change of the ticket. */
const NOISE = ['updated_at', 'generated_timestamp', 'url'];

function zendesk(ctx: Ctx): Http {
  const host = ownHost(ctx.field('address'), address);
  let token = '';
  // The token address takes JSON with a number in it. A token lives for half an hour: longer than a run, and not much more.
  const auth: Auth = async (fresh) => {
    if (!token || fresh) {
      const a = await ctx.http
        .with({ explain: ({ status, json }) => (json?.error === 'invalid_scope' ? new Problem('permission', `The OAuth client doesn't allow the rights the archive needs. Open it in Zendesk and choose under Scopes: ${SCOPES.join(', ')}.`, { status, code: 'invalid_scope' }) : status >= 400 && status < 500 && status !== 429 ? new Problem('key', 'Zendesk refused the sign-in of the app. Check the identifier and the secret, and that the OAuth client is of the kind "Confidential".', { status, code: String(json?.error ?? '').slice(0, 60) }) : undefined) })
        .json<{ access_token?: string }>(`https://${host}/oauth/tokens`, { json: { grant_type: 'client_credentials', client_id: ctx.field('clientId'), client_secret: ctx.field('clientSecret'), scope: SCOPES.join(' '), expires_in: 1800 } });
      if (!a?.access_token) throw new Problem('format', 'Zendesk answered the sign-in without a token.');
      token = a.access_token;
    }
    return `Bearer ${token}`;
  };
  return ctx.http.with({
    base: `https://${host}`,
    auth,
    explain: ({ status }) => (status === 403 ? new Problem('permission', 'Zendesk doesn\'t allow this. The person who made the OAuth client has to be an administrator (step 1).', { status }) : undefined),
  });
}

const ticketPage = (http: Http, range: { from: string; next?: string }) =>
  http.json<TicketPage>('/api/v2/incremental/tickets/cursor', {
    query: { ...(range.next ? { cursor: range.next } : { start_time: Math.floor(Date.parse(range.from) / 1000) }), per_page: TICKETS, support_type_scope: 'all', include: 'users' },
  });

async function comments(http: Http, ticket: number): Promise<{ comments: Comment[]; users: Map<number, User> }> {
  const out: Comment[] = [];
  const users = new Map<number, User>();
  let after: string | undefined;
  do {
    const r = await http.json<{ comments?: Comment[]; users?: User[]; meta?: { has_more?: boolean; after_cursor?: string } }>(`/api/v2/tickets/${ticket}/comments`, { query: { 'page[size]': PAGE, 'page[after]': after, include: 'users', include_inline_images: true } });
    out.push(...(r.comments ?? []));
    for (const u of r.users ?? []) users.set(u.id, u);
    after = r.meta?.has_more ? r.meta.after_cursor : undefined;
  } while (after);
  return { comments: out, users };
}

/** With this part of its address anybody can open a file of Zendesk, without a sign-in. It has no place in the archive. */
const withoutToken = (text: string): string => text.replace(/(\/attachments\/token\/)[^/?"'\\\s)<>]+/g, '$1...');

const personOf = (u: User | undefined, id?: number): Person | undefined => (u ? { ...(u.name ? { name: u.name } : {}), address: u.email || u.phone || String(u.id) } : id ? { address: String(id) } : undefined);
const partyOf = (p: Party | undefined): Person | undefined => (p?.address || p?.phone || p?.name ? { ...(p.name ? { name: p.name } : {}), ...(p.address || p.phone ? { address: p.address ?? p.phone } : {}) } : undefined);
const subjectOf = (t: Pick<Ticket, 'id' | 'subject' | 'raw_subject'>) => t.subject || t.raw_subject || `Ticket ${t.id}`;

export default defineConnector({
  id: 'zendesk',
  name: 'Zendesk',
  group: 'chat',
  fields: [
    { id: 'address', label: 'Address of your Zendesk', kind: 'text', help: 'Copy it from the browser when Zendesk is open.', example: address.example, check: checkHost(address) },
    { id: 'clientId', label: 'Identifier', kind: 'text', help: 'Of the OAuth client, step 1.', example: 'archive' },
    { id: 'clientSecret', label: 'Secret', kind: 'secret', help: 'Of the same OAuth client.' },
  ],
  setup: [
    { text: `Sign in to Zendesk as an administrator and open the Admin Center: Apps and integrations, APIs, OAuth clients, Add OAuth client. Name: Archive. Client kind: Confidential. Redirect URLs may stay empty. Under Scopes choose only these: ${SCOPES.join(', ')}. Press Save. Use an administrator's account that stays: if this person leaves or loses the role, the connection stops.`, link: { label: 'About OAuth clients', url: 'https://support.zendesk.com/hc/en-us/articles/4408845965210' } },
    { text: 'Copy the identifier and the secret into the boxes below. The secret appears further down after you saved, and is shown completely only one time. Then press Save in Zendesk once more.' },
    { text: 'Press Test. The archive asks only for the rights to read tickets, their files and people.' },
  ],

  async test(ctx) {
    const http = zendesk(ctx);
    const r = await ticketPage(http, { from: new Date(ctx.now().getTime() - 30 * 86_400_000).toISOString() });
    const t = r.tickets?.find((x) => x.status !== 'deleted');
    if (t) await comments(http, t.id);
    const n = r.tickets?.length ?? 0;
    return { ok: true, message: n ? `Works. ${r.end_of_stream ? n : `More than ${n}`} tickets changed in the last 30 days.` : 'Works. No ticket changed in the last 30 days.' };
  },

  async *pull(ctx, cursor) {
    const http = zendesk(ctx);
    const host = ownHost(ctx.field('address'), address);
    // Zendesk names no number for the account. Its name can be changed, so the first one stays.
    let account = await ctx.keep.get('account');
    if (!account) await ctx.keep.set('account', (account = host.split('.')[0]));
    const mine = account;

    /** Files may lie elsewhere, for example with a telephone company. The key goes to Zendesk only, and trouble there is no trouble of Zendesk. */
    const elsewhere = ctx.http.with({
      explain: ({ status }) => ([401, 403].includes(status) ? new Problem('gone', 'This file is on another server that asks for a sign-in of its own. Zendesk can\'t hand it over.', { status }) : undefined),
    });
    const probe = () => http.json('/api/v2/users/me');
    const alone = oneFile(ctx, probe);
    const open = (url: string) => async () => {
      const at = new URL(url);
      if (at.host === host && at.protocol === 'https:') return alone(() => http.stream(url));
      try {
        return await elsewhere.stream(url);
      } catch (err) {
        if (err instanceof Problem && err.kind === 'network') throw new Problem('service', `The server that has this file can't be reached (${at.host}).`, { status: 502 });
        throw err;
      }
    };

    function ofTicket(t: Ticket, users: ReadonlyMap<number, User>): Captured {
      return {
        sourceId: `ticket ${t.id}`,
        account: mine,
        version: versionOf(t, NOISE),
        kind: 'message',
        sender: personOf(users.get(t.requester_id!), t.requester_id),
        sentAt: t.created_at,
        conversation: { id: String(t.id), name: subjectOf(t) },
        direction: 'in',
        title: subjectOf(t),
        text: [`Ticket ${t.id}`, `Status: ${t.status}`, t.priority && `Priority: ${t.priority}`, t.type && `Type: ${t.type}`, t.tags?.length && `Tags: ${t.tags.join(', ')}`].filter(Boolean).join('\n'),
        original: { name: 'ticket.json', type: 'application/json', data: withoutToken(JSON.stringify(t)) },
        extra: { status: t.status, ...(t.via?.channel ? { channel: String(t.via.channel) } : {}) },
      };
    }

    function ofComment(t: Pick<Ticket, 'id' | 'subject' | 'raw_subject'>, c: Comment, users: ReadonlyMap<number, User>, care: Care): Captured {
      const id = `comment ${t.id} ${c.id}`;
      const author = users.get(c.author_id!);
      const call = c.type === 'VoiceComment' || Boolean(c.data?.recording_url);
      const customer = author ? author.role === 'end-user' : undefined;
      const to = partyOf(c.via?.source?.to) ?? (c.data?.to ? { address: c.data.to } : undefined);
      const seconds = c.data?.call_duration;
      const recording = c.data?.recording_url;
      const words = c.plain_body ?? (c.html_body ? htmlToText(c.html_body) : c.body);
      return {
        sourceId: `comment ${c.id}`,
        account: mine,
        version: versionOf({ body: c.html_body ?? c.body, public: c.public, files: (c.attachments ?? []).map((f) => `${f.id} ${f.file_name} ${f.size}`), data: c.data ?? undefined }),
        kind: call ? 'call' : 'message',
        sender: personOf(author, c.author_id) ?? partyOf(c.via?.source?.from),
        recipients: to ? [to] : [],
        sentAt: c.created_at,
        conversation: { id: String(t.id), name: subjectOf(t) },
        direction: c.public === false ? 'internal' : customer === undefined ? undefined : customer ? 'in' : 'out',
        title: subjectOf(t),
        text: withoutToken([words, c.data?.transcription_text].filter(Boolean).join('\n\n')),
        original: { name: 'comment.json', type: 'application/json', data: withoutToken(withoutProof(c, /^(content_url|mapped_content_url|recording_url)$/)) },
        attachments: [
          ...(c.attachments ?? []).map((f) => {
            const blocked = f.malware_scan_result === 'malware_found' && !f.malware_access_override;
            return care.file(id, f.file_name || 'file', f.content_type, blocked ? async () => { throw new Problem('gone', 'Zendesk found malware in this file and gives it to nobody.'); } : open(f.content_url), f.size);
          }),
          ...(recording ? [care.file(id, 'recording.mp3', 'audio/mpeg', open(recording))] : []),
        ],
        extra: { ticket: t.id, public: c.public !== false, ...(c.via?.channel ? { channel: String(c.via.channel) } : {}), ...(seconds ? { seconds } : {}) },
      };
    }

    async function all(t: Ticket, users: ReadonlyMap<number, User>, care: Care): Promise<Captured[]> {
      const ticket = ofTicket(t, users);
      if (t.status === 'deleted') {
        const { account: a, sourceId } = ticket;
        return (await ctx.known({ account: a, sourceId })) ? [{ ...ticket, kind: 'deletion', version: `deleted ${t.updated_at}`, sentAt: isoDate(t.updated_at) }] : [];
      }
      try {
        const c = await comments(http, t.id);
        return [ticket, ...c.comments.map((x) => ofComment(t, x, c.users, care))];
      } catch (err) {
        if ((await care.own(err)).kind !== 'gone') await care.miss(`ticket ${t.id}`, `Ticket ${t.id}`, err);
        return [ticket];
      }
    }

    yield* careful(ctx, cursor, {
      probe,
      walk: (care, at) =>
        walkMany(ctx, at, [
          timeStream<{ t: Ticket; users: ReadonlyMap<number, User> }>(ctx, 'tickets', 'Tickets', {
            atOnce: 4,
            async page({ from, to, next }) {
              const r = await ticketPage(http, { from, next });
              const users = new Map((r.users ?? []).map((u) => [u.id, u]));
              const inside = (t: Ticket) => t.generated_timestamp * 1000 < Date.parse(to);
              const list = r.tickets ?? [];
              // The list goes from old to new and has no end of its own.
              const more = !r.end_of_stream && list.every(inside) && r.after_cursor ? r.after_cursor : undefined;
              return { items: list.filter(inside).map((t) => ({ t, users })), next: more };
            },
            each: ({ t, users }) => all(t, users, care),
          }),
        ]),
      async again(id, care) {
        const [what, ticket, comment] = id.split(' ');
        const t = (await http.json<{ ticket: Ticket }>(`/api/v2/tickets/${ticket}`)).ticket;
        const c = await comments(http, t.id);
        if (what === 'ticket') return c.comments.map((x) => ofComment(t, x, c.users, care));
        const one = c.comments.find((x) => String(x.id) === comment);
        if (!one) throw new Problem('gone', 'This comment no longer exists.');
        return ofComment(t, one, c.users, care);
      },
    });
  },
});
