/**
 * Gmail of a Google Workspace. A service account reads the named mailboxes (domain-wide delegation, read only). New mail
 * comes from the mailbox history; older mail from the list, page by page, the mailboxes in turn.
 */
import { defineConnector, Problem, type Captured, type Ctx, type Cursor, type Json } from '../../core/contract.js';
import { emailItem } from '../../core/email.js';
import { TIME_UP, type Http } from '../../core/http.js';
import { googleKey, googleServiceAccount } from '../../core/oauth.js';
import { atOnce } from '../../core/paging.js';

const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
/** One raw e-mail costs 60 of the 6,000 units a mailbox has in a minute. A few are left for lists. */
const PER_MINUTE = 95;

interface Box {
  /** Everything after this place in the history is still to be copied. */
  history: string;
  /** The page of the history after which a run ended. */
  page?: string;
  /** Older mail: the next page of the list. Missing: finished. */
  old?: { page?: string };
}
type State = Record<string, Box>;

interface Mail {
  id: string;
  threadId: string;
  labelIds?: string[];
  internalDate?: string;
  raw?: string;
}
interface HistoryPage {
  history?: Array<{
    messagesAdded?: Array<{ message: Mail }>;
    messagesDeleted?: Array<{ message: Mail }>;
    labelsRemoved?: Array<{ message: Mail; labelIds?: string[] }>;
  }>;
  nextPageToken?: string;
  historyId: string;
}

const mailboxes = (ctx: Ctx): string[] => [...new Set(ctx.list('mailboxes').map((m) => m.toLowerCase()))];
const domains = (ctx: Ctx): string[] => [...new Set(mailboxes(ctx).map((m) => m.split('@')[1]))];

function gmail(ctx: Ctx, mailbox: string): Http {
  return ctx.http.with({
    base: `https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(mailbox)}`,
    auth: googleServiceAccount(ctx, { key: googleKey(ctx.field('key')), scopes: [SCOPE], subject: mailbox }),
    explain: ({ status, json }) => {
      const reason = String(json?.error?.errors?.[0]?.reason ?? '');
      const more = { status, code: reason };
      if (status === 403 && /rateLimitExceeded|quotaExceeded|limitExceeded/i.test(reason)) return new Problem('limit', 'Google asks for a pause.', more);
      if (status === 403 && reason === 'accessNotConfigured') return new Problem('permission', 'The Gmail API is not switched on in the Google Cloud project of this key. Do step 2 again.', more);
      if (status === 400 && reason === 'failedPrecondition') return new Problem('permission', 'This address has no Gmail mailbox.', more);
      return undefined;
    },
  });
}

/** Says what to do about the usual refusals. */
function explained(err: Problem): Problem {
  const code = err.more.code;
  let text = err.message;
  if (code === 'unauthorized_client' || code === 'access_denied') text = 'Google doesn\'t let this key read the mailbox. Check steps 5 and 6: the number of the service account and the scope. It can take a day until Google knows a new entry.';
  if (code === 'invalid_grant') text = 'Google doesn\'t know this mailbox, or the key was deleted. Check the address, then make a new key in step 4.';
  return new Problem(err.kind, text, err.more);
}

/** The same, with the mailbox in front. */
function named(mailbox: string, err: unknown): unknown {
  if (!(err instanceof Problem)) return err;
  const e = explained(err);
  return new Problem(e.kind, `${mailbox}: ${e.message}`, e.more);
}

/** Problems of a single mailbox, which don't have to stop the others. */
const onlyThisOne = (err: unknown): boolean => err instanceof Problem && ['key', 'permission', 'gone', 'setup'].includes(err.kind);

function pacer(ctx: Ctx): () => Promise<void> {
  const times: number[] = [];
  return async () => {
    const before = times.at(-PER_MINUTE);
    const wait = before === undefined ? 0 : before + 60_000 - ctx.now().getTime();
    // A wait that would leave no time to store what was fetched ends this look instead: the next one goes on from the place that is kept.
    if (wait > 0 && wait > ctx.timeLeft() - 20_000) throw new Problem('limit', 'The time of this run is over. It goes on by itself.', { code: TIME_UP, retryAt: ctx.now() });
    times.push(ctx.now().getTime() + Math.max(0, wait));
    if (wait > 0) await ctx.wait(wait);
  };
}

export default defineConnector({
  id: 'gmail',
  name: 'Gmail (Google Workspace)',
  group: 'email',
  everyMinutes: 5,
  fields: [
    {
      id: 'key',
      label: 'Key file of the service account',
      kind: 'secret-file',
      help: 'The JSON file from step 4. Choose the file, or paste all of it.',
      check: (v) => {
        try {
          googleKey(v);
          return undefined;
        } catch (err) {
          return (err as Error).message;
        }
      },
    },
    {
      id: 'mailboxes',
      label: 'Mailboxes',
      kind: 'list',
      help: 'One address a line. Use the main address of each person, not an alias.',
      example: 'pat@example.com',
      check: (v) => {
        const wrong = v.split(/[\n,;]+/).map((m) => m.trim()).find((m) => m && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m));
        return wrong ? `"${wrong.slice(0, 80)}" is not an e-mail address.` : undefined;
      },
    },
    { id: 'spam', label: 'Copy spam too', kind: 'yes-no', start: 'no', optional: true },
  ],
  setup: [
    { text: 'Open the Google Cloud console with your administrator account and make a new project. Any name will do.', link: { label: 'New project', url: 'https://console.cloud.google.com/projectcreate' } },
    { text: 'Switch on the Gmail API for this project: press Enable.', link: { label: 'Gmail API', url: 'https://console.cloud.google.com/apis/library/gmail.googleapis.com' } },
    { text: 'Open Service accounts and press Create service account. Give it a name and press Done. It needs no role.', link: { label: 'Service accounts', url: 'https://console.cloud.google.com/iam-admin/serviceaccounts' } },
    { text: 'Open the new service account, choose Keys, Add key, Create new key, JSON. Your browser saves a file. Give this file to nobody. If Google says that keys are switched off, an administrator has to allow them for this project under Organization policies.' },
    { text: 'On the Details tab of the service account, copy the Unique ID. It is a long number.' },
    { text: `Open the Admin console: Security, Access and data control, API controls, Manage domain wide delegation. Press Add new. Paste the number as Client ID, put ${SCOPE} into the box for scopes, and press Authorize. This allows reading only. If your organization asks for multi-party approval, another super administrator has to agree.`, link: { label: 'Domain-wide delegation', url: 'https://admin.google.com/ac/owl/domainwidedelegation' } },
    { text: 'Add the key file and the addresses of the mailboxes below, then press Test. Google can need up to a day until the entry of step 6 works.' },
  ],

  async test(ctx) {
    const found: string[] = [];
    const wrong: string[] = [];
    for (const m of mailboxes(ctx)) {
      try {
        const p = await gmail(ctx, m).json<{ messagesTotal: number }>('/profile');
        found.push(`${m}: ${p.messagesTotal} e-mails`);
      } catch (err) {
        if (!onlyThisOne(err)) throw err;
        wrong.push((named(m, err) as Problem).message);
      }
    }
    if (wrong.length) return { ok: false, message: wrong.join(' '), found };
    return { ok: true, message: `Works. Found ${found.length} ${found.length === 1 ? 'mailbox' : 'mailboxes'}.`, found };
  },

  async *pull(ctx, cursor) {
    const list = mailboxes(ctx);
    const own = domains(ctx);
    const saved = (cursor ?? {}) as unknown as State;
    // A mailbox that was taken off the list is forgotten; when it comes back, known mail isn't copied again.
    const state: State = Object.fromEntries(list.filter((m) => saved[m]).map((m) => [m, structuredClone(saved[m])]));
    const place = (done = false): Cursor => ({ cursor: structuredClone(state) as unknown as Json, ...(done ? { done } : {}) });
    const withSpam = ctx.field('spam') === 'yes';
    const http = new Map(list.map((m) => [m, gmail(ctx, m)]));
    const pace = new Map(list.map((m) => [m, pacer(ctx)]));
    let trouble: unknown;
    const broken = new Set<string>();

    async function fetchMail(mailbox: string, m: Mail): Promise<Captured | undefined> {
      if (await ctx.known({ account: mailbox, sourceId: m.id, version: 'mail' })) return undefined;
      await pace.get(mailbox)!();
      let full: Mail;
      try {
        full = await http.get(mailbox)!.json<Mail>(`/messages/${m.id}`, { query: { format: 'raw' } });
      } catch (err) {
        if (err instanceof Problem && err.kind === 'gone') return undefined;
        throw err;
      }
      const labels = full.labelIds ?? [];
      if (labels.includes('DRAFT') || (labels.includes('SPAM') && !withSpam)) return undefined;
      if (!full.raw) throw new Problem('format', 'Google sent an e-mail without its content.');
      return emailItem(Buffer.from(full.raw, 'base64url'), {
        account: mailbox,
        sourceId: full.id,
        own,
        sentAt: full.internalDate ? new Date(Number(full.internalDate)).toISOString() : undefined,
        conversation: { id: full.threadId },
      });
    }

    async function* mails(mailbox: string, wanted: readonly Mail[]): AsyncGenerator<Captured> {
      const each = [...new Map(wanted.map((m) => [m.id, m])).values()];
      for await (const c of atOnce(4, each, (m) => fetchMail(mailbox, m))) if (c) yield c;
    }

    async function* news(mailbox: string): AsyncGenerator<Captured | Cursor> {
      const box = state[mailbox];
      for (;;) {
        let page: HistoryPage;
        try {
          page = await http.get(mailbox)!.json<HistoryPage>('/history', { query: { startHistoryId: box.history, pageToken: box.page, maxResults: 100, historyTypes: ['messageAdded', 'messageDeleted', 'labelRemoved'] } });
        } catch (err) {
          if (!(err instanceof Problem) || !(err.more.status === 404 || (box.page && err.more.status === 400))) throw err;
          // Google keeps the history for about a week. After a longer pause the whole list is compared once more.
          if (err.more.status === 404) state[mailbox] = await begin(mailbox);
          else delete box.page;
          yield place();
          if (err.more.status === 404) return;
          continue;
        }
        const records = page.history ?? [];
        const added = records.flatMap((h) => [...(h.messagesAdded ?? []), ...(h.labelsRemoved ?? []).filter((l) => l.labelIds?.includes('SPAM'))].map((x) => x.message));
        yield* mails(mailbox, added);
        for (const { message } of records.flatMap((h) => h.messagesDeleted ?? [])) {
          // Drafts and spam that were never copied need no note.
          if (!(await ctx.known({ account: mailbox, sourceId: message.id, version: 'mail' }))) continue;
          yield {
            kind: 'deletion',
            account: mailbox,
            sourceId: message.id,
            version: 'deleted',
            conversation: { id: message.threadId },
            title: 'E-mail deleted at Google',
            original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify({ messagesDeleted: [{ message }] }) },
          };
        }
        const quiet = !records.length && !box.page && !page.nextPageToken; // no place to save: older mail gets its turn
        if (page.nextPageToken) box.page = page.nextPageToken;
        else {
          delete box.page;
          box.history = page.historyId;
        }
        if (!quiet) yield place();
        if (!page.nextPageToken) return;
      }
    }

    async function begin(mailbox: string): Promise<Box> {
      const p = await http.get(mailbox)!.json<{ historyId: string }>('/profile');
      return { history: p.historyId, old: {} };
    }

    async function* older(mailbox: string): AsyncGenerator<Captured | Cursor> {
      const box = state[mailbox];
      const words = ['-in:drafts', ...(withSpam ? [] : ['-in:spam']), ...(ctx.since ? [`after:${Math.floor(Date.parse(ctx.since) / 1000)}`] : [])];
      const ask = (pageToken?: string) => http.get(mailbox)!.json<{ messages?: Mail[]; nextPageToken?: string }>('/messages', { query: { maxResults: 100, includeSpamTrash: true, q: words.join(' '), pageToken } });
      let page: Awaited<ReturnType<typeof ask>>;
      try {
        page = await ask(box.old!.page);
      } catch (err) {
        if (!box.old!.page || !(err instanceof Problem) || err.more.status !== 400) throw err;
        page = await ask(); // an old page mark; known mail is passed over quickly
      }
      yield* mails(mailbox, page.messages ?? []);
      if (page.nextPageToken) box.old = { page: page.nextPageToken };
      else delete box.old;
      yield place();
    }

    /** One mailbox that is refused doesn't stop the others. The connection then shows the problem of this one part. */
    async function* guarded(mailbox: string, work: () => AsyncGenerator<Captured | Cursor>): AsyncGenerator<Captured | Cursor> {
      if (broken.has(mailbox)) return;
      try {
        yield* work();
      } catch (err) {
        if (!onlyThisOne(err)) throw named(mailbox, err);
        broken.add(mailbox);
        trouble ??= named(mailbox, err);
        ctx.problemWith(mailbox, explained(err as Problem));
      }
    }

    for (const m of list) {
      yield* guarded(m, async function* () {
        if (state[m]) yield* news(m);
        else {
          state[m] = await begin(m);
          yield place();
        }
      });
    }
    for (;;) {
      const open = list.filter((m) => state[m]?.old && !broken.has(m));
      if (!open.length) break;
      for (const m of open) yield* guarded(m, () => older(m));
    }
    // Not one mailbox could be read: then the connection as a whole doesn't work.
    if (trouble && broken.size === list.length) throw trouble;
    yield place(true);
  },
});
