/**
 * E-mail of Microsoft 365 through Microsoft Graph with an app permission. Every mail folder has its own list of changes
 * (delta); the mail itself is fetched as it was sent (MIME). Numbers of mails stay the same when a mail is moved.
 */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Captured, type Ctx, type Cursor, type Json, type Person } from '../../core/contract.js';
import { emailItem } from '../../core/email.js';
import { TOO_LARGE, type Http } from '../../core/http.js';
import { sha256 } from '../../core/ids.js';
import { atOnce } from '../../core/paging.js';
import { walkMany, type Stream } from '../../core/many.js';
import { addressOf, appFields, appSteps, graph, graphLink, graphPages, people, peopleField, wordsOf, type GraphPage, type GraphUser } from '../_shared/microsoft.js';

const SELECT = 'id,receivedDateTime,isDraft,conversationId,parentFolderId';
/** Four mails are read side by side. A larger one is kept piece by piece, and its attachments stay inside it. */
const LARGEST = 40 * 1024 * 1024;
/** Each mail folder takes about 300 bytes of the saved place, which holds about 1,000 folders. More people may not fit. */
const MANY = 50;

interface Mail {
  readonly id: string;
  readonly receivedDateTime?: string;
  readonly isDraft?: boolean;
  readonly conversationId?: string;
  readonly parentFolderId?: string;
  readonly '@removed'?: { readonly reason: string };
}

/** Folders stand under a short fingerprint, because their numbers are long. */
interface Box {
  run?: boolean;
  /** Finished folders: where their list of changes goes on. */
  at: Record<string, string>;
  /** Folders whose older mail is still being copied: the next page, "" for the first. */
  old: Record<string, string>;
  /** While older mail is being copied, new mail is asked for by time from here on. */
  fresh?: string;
}

const short = (folder: string): string => sha256(folder).slice(0, 10);
/** What stands after the question mark: all of the place that Microsoft gives. */
const placeIn = (link: string): string => new URL(graphLink(link)).search.slice(1);

/** Microsoft can't write down where a list of changes ends, because the mailbox has no room left. */
const FULL = 'ErrorQuotaExceeded';

const noMailbox = (err: Problem): boolean => err.more.code === 'MailboxNotEnabledForRESTAPI' || err.more.code === 'MailboxNotSupportedForRESTAPI';

const api = (ctx: Ctx): Http =>
  graph(ctx, {
    prefer: ['IdType="ImmutableId"', 'odata.maxpagesize=100'],
    explain: (code, status) => {
      if (/^MailboxNot(Enabled|Supported)ForRESTAPI$/.test(code)) return new Problem('permission', 'This address has no mailbox in Microsoft 365.', { status, code });
      if (code === 'ApplicationThrottled' || code === 'MailboxConcurrency') return new Problem('limit', 'Microsoft asks for a pause.', { status, code });
      if (code === FULL) return new Problem('setup', 'This mailbox is full, so Microsoft doesn\'t give its changes. Make room in it or give it more. Then it goes on by itself.', { status, code });
      if (status === 403) return new Problem('permission', 'Microsoft doesn\'t allow this. Check the permissions of step 2, and that step 4, "Grant admin consent", is done. If you limited the app to some mailboxes in step 5, this one isn\'t among them. It can take up to 2 hours until a change works.', { status, code });
      return undefined;
    },
  });

/** The numbers of all mail folders. A full mailbox refuses the list of their changes, but not the ordinary lists. */
async function* foldersOf(http: Http, root: string): AsyncGenerator<string> {
  try {
    for await (const page of graphPages<{ id: string; '@removed'?: unknown }>(http, `${root}/mailFolders/delta`, { $select: 'displayName' })) for (const f of page) if (!f['@removed']) yield f.id;
    return;
  } catch (err) {
    if (!(err instanceof Problem) || err.more.code !== FULL) throw err;
  }
  const open = [`${root}/mailFolders`];
  for (let list = open.pop(); list !== undefined; list = open.pop()) {
    for await (const page of graphPages<{ id: string; childFolderCount?: number; '@odata.type'?: string }>(http, list, { $select: 'id,childFolderCount', includeHiddenFolders: 'true', $top: 100 })) {
      for (const f of page) {
        if (/mailSearchFolder$/i.test(f['@odata.type'] ?? '')) continue; // shows mail of other folders
        yield f.id;
        if (f.childFolderCount) open.push(`${root}/mailFolders/${encodeURIComponent(f.id)}/childFolders`);
      }
    }
  }
}

interface MailAddress {
  readonly emailAddress?: { readonly name?: string; readonly address?: string } | null;
}
const personIn = (a: MailAddress | null | undefined): Person => ({ ...(a?.emailAddress?.name ? { name: a.emailAddress.name } : {}), ...(a?.emailAddress?.address ? { address: a.emailAddress.address.toLowerCase() } : {}) });

/** One mail as it was sent. `gone`: it is no longer there. */
async function mailOf(http: Http, user: GraphUser, m: Mail, own: readonly string[]): Promise<Captured> {
  const at = `/users/${user.id}/messages/${encodeURIComponent(m.id)}`;
  const base = { account: user.id, sourceId: m.id, sentAt: m.receivedDateTime, conversation: m.conversationId ? { id: m.conversationId } : undefined };
  const extra = { mailbox: addressOf(user) };
  try {
    return await emailItem(await http.bytes(`${at}/$value`, { maxBytes: LARGEST }), { ...base, own, extra });
  } catch (err) {
    if (!(err instanceof Problem) || err.more.code !== TOO_LARGE) throw err;
  }
  type Details = { subject?: string | null; from?: MailAddress | null; toRecipients?: readonly MailAddress[]; ccRecipients?: readonly MailAddress[]; bccRecipients?: readonly MailAddress[]; body?: { contentType?: string; content?: string | null } | null };
  const d = await http.json<Details>(at, { query: { $select: 'subject,from,toRecipients,ccRecipients,bccRecipients,body' } });
  const sender = personIn(d.from);
  const recipients = [...(d.toRecipients ?? []), ...(d.ccRecipients ?? []), ...(d.bccRecipients ?? [])].map(personIn);
  const ours = (p: Person) => own.includes(p.address?.split('@')[1] ?? '');
  return {
    ...base,
    version: 'mail',
    kind: 'message',
    sender,
    recipients,
    direction: ours(sender) ? (recipients.length && recipients.every(ours) ? 'internal' : 'out') : 'in',
    title: d.subject ?? '',
    text: wordsOf(d.body),
    original: { name: 'message.eml', type: 'message/rfc822', data: () => http.stream(`${at}/$value`) },
    extra: { ...extra, attachmentsInOriginal: true },
  };
}

const probe = (http: Http) => () => http.json('/users', { query: { $select: 'id', $top: 1 } });

function mailbox(ctx: Ctx, http: Http, user: GraphUser, own: readonly string[], care: Care): Stream {
  const account = user.id;
  const root = `/users/${user.id}`;
  const spam = ctx.field('spam') === 'yes';

  async function fetchMail(m: Mail): Promise<Captured | undefined> {
    if (m.isDraft) return undefined;
    if (m['@removed']) {
      if (!(await ctx.known({ account, sourceId: m.id, version: 'mail' }))) return undefined;
      try {
        await http.json(`${root}/messages/${encodeURIComponent(m.id)}`, { query: { $select: 'id' } });
        return undefined; // only moved to another folder
      } catch (err) {
        if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
      }
      return { kind: 'deletion', account, sourceId: m.id, version: 'deleted', sentAt: ctx.now().toISOString(), title: 'E-mail deleted at Microsoft', original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify(m) } };
    }
    if (await ctx.known({ account, sourceId: m.id, version: 'mail' })) return undefined;
    try {
      return await mailOf(http, user, m, own);
    } catch (err) {
      const p = await care.own(err);
      if (noMailbox(p) || p.kind === 'permission') throw err;
      if (p.kind === 'gone') return undefined;
      // One mail that can't be read doesn't stop the ones behind it, as long as Microsoft itself answers.
      await probe(http)();
      await care.miss(`${user.id} ${m.id}`, `An e-mail of ${addressOf(user)}`, err);
      return undefined;
    }
  }

  async function* mails(list: readonly Mail[]): AsyncGenerator<Captured> {
    const each = [...new Map(list.map((m) => [m.id, m])).values()];
    for await (const c of atOnce(4, each, fetchMail)) if (c) yield c;
  }

  return {
    key: user.id,
    name: addressOf(user),
    async *walk(cursor, older) {
      const now = ctx.now().toISOString();
      const s: Box = cursor ? (structuredClone(cursor) as unknown as Box) : { at: {}, old: {}, fresh: now };
      const place = (): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(Object.keys(s.old).length ? {} : { done: true }) });

      const junk = spam ? '' : (await http.json<{ id: string }>(`${root}/mailFolders/junkemail`, { query: { $select: 'id' } })).id;
      const folders = new Map<string, string>();
      for await (const id of foldersOf(http, root)) if (id !== junk) folders.set(short(id), id);
      for (const list of [s.at, s.old]) for (const k of Object.keys(list)) if (!folders.has(k)) delete list[k];
      for (const k of folders.keys()) if (s.at[k] === undefined) s.old[k] ??= '';

      /** One page of the changes in a folder. */
      async function* page(k: string, at: string): AsyncGenerator<Captured> {
        const path = `${root}/mailFolders/${encodeURIComponent(folders.get(k)!)}/messages/delta`;
        let r: GraphPage<Mail>;
        try {
          r = await http.json<GraphPage<Mail>>(at ? `${path}?${at}` : path, at ? {} : { query: { $select: SELECT } });
        } catch (err) {
          // The place is too old: the folder is compared once more from its start. Known mail isn't fetched again.
          if (!at || !(err instanceof Problem) || !(err.more.status === 410 || /^syncState/i.test(err.more.code ?? ''))) throw err;
          delete s.at[k];
          s.old[k] = '';
          s.fresh ??= now;
          return;
        }
        // Asked for by time, this list would end after 5,000 mails without a word, so older mail is left out here.
        yield* mails((r.value ?? []).filter((m) => m['@removed'] || !ctx.since || !m.receivedDateTime || Date.parse(m.receivedDateTime) >= Date.parse(ctx.since)));
        const next = r['@odata.nextLink'];
        const end = r['@odata.deltaLink'];
        if (next) (s.at[k] === undefined ? s.old : s.at)[k] = placeIn(next);
        else if (end) {
          s.at[k] = placeIn(end);
          delete s.old[k];
        } else throw new Problem('format', 'Microsoft sent a list without its next place.');
      }

      if (cursor && !(older && !s.run && Object.keys(s.old).length)) {
        s.run = true;
        if (Object.keys(s.old).length) {
          const from = new Date(Date.parse(s.fresh ?? now) - 10 * 60_000).toISOString();
          for await (const list of graphPages<Mail>(http, `${root}/messages`, { $select: SELECT, $filter: `receivedDateTime ge ${from}`, $orderby: 'receivedDateTime', $top: 100 })) {
            yield* mails(list.filter((m) => m.parentFolderId !== junk));
            const last = list.at(-1)?.receivedDateTime;
            if (last && last > (s.fresh ?? '')) s.fresh = last;
            yield place();
          }
          s.fresh = now;
        }
        for (const k of Object.keys(s.at)) {
          for (;;) {
            yield* page(k, s.at[k]);
            if (s.at[k] === undefined || !/skiptoken/i.test(s.at[k])) break;
            yield place();
          }
        }
        delete s.run;
        if (!Object.keys(s.old).length) delete s.fresh;
        yield place();
      }
      while (Object.keys(s.old).length) {
        for (const k of Object.keys(s.old)) {
          yield* page(k, s.old[k]);
          if (!Object.keys(s.old).length) delete s.fresh;
          yield place();
        }
      }
      if (!folders.size) yield place();
    },
  };
}

export default defineConnector({
  id: 'microsoft365-mail',
  name: 'Microsoft 365 mail (Outlook, Exchange Online)',
  group: 'email',
  everyMinutes: 10,
  fields: [
    ...appFields,
    peopleField('Whose mailboxes to copy, also shared mailboxes.'),
    { id: 'spam', label: 'Copy junk mail too', kind: 'yes-no', start: 'no', optional: true },
  ],
  setup: [
    ...appSteps(['Mail.Read', 'User.Read.All']).map((s, i) => (i === 1 ? { ...s, text: `${s.text} If the app should see only some mailboxes, leave Mail.Read out and do step 5.` } : s)),
    { text: 'Only if the app should see just some mailboxes: an Exchange administrator gives it the role "Application Mail.Read" for these mailboxes, as the linked page shows ("Role Based Access Control for Applications"). Mail.Read must not be granted in Entra at the same time, because the app could then read every mailbox. If it is granted already, open Enterprise apps, your app, Permissions, and choose Revoke permission on its line. A change can take up to 2 hours. Then write exactly these mailboxes into the box People, one a line; otherwise every other mailbox is told as a problem.', link: { label: 'Limit an app to some mailboxes', url: 'https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac' } },
    { text: 'Fill in the boxes below and press Test.' },
  ],

  async test(ctx) {
    const http = api(ctx);
    const found: string[] = [];
    const wrong: string[] = [];
    const all = await people(ctx, http);
    const named = ctx.list('people').length > 0;
    for (const u of all.slice(0, named ? 50 : 20)) {
      try {
        const inbox = await http.json<{ totalItemCount?: number }>(`/users/${u.id}/mailFolders/inbox`, { query: { $select: 'totalItemCount' } });
        found.push(`${addressOf(u)}: ${inbox.totalItemCount ?? 0} e-mails in the inbox`);
      } catch (err) {
        if (!(err instanceof Problem) || !['permission', 'gone'].includes(err.kind)) throw err;
        if (noMailbox(err) && !named) continue;
        wrong.push(`${addressOf(u)}: ${err.message}`);
      }
    }
    if (wrong.length) return { ok: false, message: wrong.slice(0, 3).join(' '), found };
    if (!found.length) return { ok: false, message: 'The sign-in works, but none of the people has a mailbox. Check the addresses.' };
    const many = all.length > MANY ? ` That is much for one connection, which holds roughly 30 to 60 mailboxes. Better make several, each with ${MANY} people at most in the box People.` : '';
    return { ok: true, message: `Works. ${named ? `Found ${found.length} ${found.length === 1 ? 'mailbox' : 'mailboxes'}${all.length > found.length ? `; the first ${found.length} of ${all.length} were looked at` : ''}.` : `All mailboxes of ${all.length} people are copied.`}${many}`, found };
  },

  async *pull(ctx, cursor) {
    const http = api(ctx);
    const all = await people(ctx, http, true);
    const own = [...new Set(all.map((u) => addressOf(u).split('@')[1]))];
    const everybody = ctx.list('people').length === 0;
    yield* careful(ctx, cursor, {
      probe: probe(http),
      walk: (care, at) => walkMany(ctx, at, all.map((u) => mailbox(ctx, http, u, own, care)), { nothing: (err) => everybody && noMailbox(err) }),
      again: async (id) => {
        const [user, mail] = id.split(' ');
        const u = all.find((x) => x.id === user);
        if (!u) throw new Problem('gone', 'This mailbox is no longer copied.');
        const m = await http.json<Mail>(`/users/${u.id}/messages/${encodeURIComponent(mail)}`, { query: { $select: SELECT } });
        return mailOf(http, u, m, own);
      },
    });
  },
});
