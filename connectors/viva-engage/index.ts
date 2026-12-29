/** Everything said in Viva Engage (Yammer), from the network data export: one ZIP of CSV files for each stretch of time. */
import { defineConnector, Problem, type Captured, type Ctx, type Person } from '../../core/contract.js';
import { csvRecords } from '../../core/csv.js';
import { TOO_LARGE, type Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import { accessToken } from '../../core/oauth.js';
import { walkTime } from '../../core/paging.js';
import { htmlToText, typeOfName } from '../../core/text.js';
import type { ZipEntry } from '../../core/zip.js';
import { appFields } from '../_shared/microsoft.js';
import { tempZip, type TempZip } from '../_shared/temp-zip.js';

type Row = Readonly<Record<string, string>>;
type Found = { readonly table: 'message' | 'file'; readonly row: Row; readonly entry?: ZipEntry; /** Left out of the export, because it was too large with its files. */ readonly without?: boolean };

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** The first exports hold at most so much time. Small ones are followed by longer ones, up to a year. */
const FIRST = 30 * DAY;
const LONGEST = 366 * DAY;
/** The largest export, packed, and its tables, unpacked. A larger one is asked for again in halves. Tests make it smaller. */
export const most = { zip: 500 * 1024 * 1024, tables: 120 * 1024 * 1024 };
const yes = (v?: string): boolean => /^(true|t|1)$/i.test(v ?? '');
const time = (v?: string): string | undefined => (v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : undefined);

const api = (ctx: Ctx): Http =>
  ctx.http.with({
    base: 'https://www.yammer.com/api/v1',
    auth: accessToken(ctx, connector),
    explain: ({ status }) => (status === 403 ? new Problem('permission', 'Viva Engage only gives this to a verified administrator of the network. Make the person who signed in one, and sign in again.', { status }) : undefined),
  });

const TABLE = /(^|\/)(MessageVersions?|Messages?|Files?)(-\d+)?\.csv$/i;

interface Exports {
  /** What was written, changed or deleted between two times. Older versions of a message come before the newest one. */
  look(since: string, until: string, files?: boolean): Promise<{ readonly found: Found[]; readonly size: number }>;
  /** Frees the last export. Its files can't be read any more afterwards. */
  close(): Promise<void>;
}

/** One export at a time stands in the temporary folder. The next one takes its place. */
function exportsOf(http: Http): Exports {
  let zip: TempZip | undefined;
  /** Networks in native mode don't know "include". */
  let knows = true;
  const close = async () => {
    await zip?.close();
    zip = undefined;
  };
  const get = (since: string, until: string, files: boolean) => http.stream('/export', { query: { since, until, ...(knows ? { include: files ? 'all' : 'csv' } : {}), model: ['Message', 'MessageVersion', 'File'] }, timeout: 600_000 });
  return {
    close,
    async look(since, until, files = true) {
      await close();
      let from: AsyncIterable<Uint8Array>;
      try {
        from = await get(since, until, files);
      } catch (err) {
        if (!(err instanceof Problem) || err.more.status !== 400 || !knows) throw err;
        knows = false;
        from = await get(since, until, files);
      }
      let size = 0;
      const counted = async function* () {
        for await (const piece of from) {
          size += piece.length;
          yield piece;
        }
      };
      zip = await tempZip(counted(), files ? most.zip : undefined);
      return { found: await read(zip.entries, files), size };
    },
  };
}

async function read(entries: readonly ZipEntry[], withFiles: boolean): Promise<Found[]> {
  const tables = entries.filter((e) => TABLE.test(e.name)).reduce((n, e) => n + e.size, 0);
  if (withFiles && tables > most.tables) throw new Problem('format', 'The export of Viva Engage is too large to be read at once.', { code: TOO_LARGE });
  const table = async (name: RegExp): Promise<Row[]> => {
    const out: Row[] = [];
    for (const e of entries) if (name.test(e.name)) out.push(...csvRecords(Buffer.from(await e.bytes()).toString('utf8')).map((r) => r.record));
    return out;
  };
  const written = [...(await table(/(^|\/)MessageVersions?(-\d+)?\.csv$/i)), ...(await table(/(^|\/)Messages?(-\d+)?\.csv$/i))].filter((m) => m.id && !yes(m.is_draft));
  written.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  const files = (await table(/(^|\/)Files?(-\d+)?\.csv$/i)).filter((f) => f.id);
  const inZip = (f: Row): ZipEntry | undefined => entries.find((e) => /(^|\/)files\//i.test(e.name) && (e.name === f.path || (f.path && e.name.endsWith(`/${f.path.replace(/^\/+/, '')}`)) || e.name.split('/').pop()!.startsWith(f.id)));
  return [...written.map((row) => ({ table: 'message' as const, row })), ...files.map((row) => ({ table: 'file' as const, row, entry: inZip(row), without: !withFiles && row.storage_type !== 'SHAREPOINT' }))];
}

function content(f: Found): AsyncIterable<Uint8Array> {
  if (f.entry) return f.entry.stream();
  throw new Problem('gone', 'The files of this hour are too large for one export of Viva Engage. Download this one there.');
}

async function toItems(ctx: Ctx, f: Found): Promise<Captured[]> {
  const { row } = f;
  const account = ctx.field('tenant').toLowerCase();
  const isFile = f.table === 'file';
  const sourceId = isFile ? `file ${row.id}` : row.id;
  const base = { account, sourceId };
  const record = { name: `${f.table}.json`, type: 'application/json', data: JSON.stringify(row) };
  const out: Captured[] = [];
  const version = isFile ? `file ${row.id}` : versionOf({ title: row.title, body: row.body, html: row.html_body, attachments: row.attachments });
  const knownBefore = await ctx.known(base);
  if (isFile ? (f.entry || f.without) && !(await ctx.known({ ...base, version })) : !(row.deleted_at && !row.body && !row.html_body && !row.title)) {
    const sender: Person = { ...(row.sender_name ? { name: row.sender_name } : {}), ...(row.sender_email ? { address: row.sender_email.toLowerCase() } : {}) };
    const group = row.group_name || (yes(row.in_private_conversation) ? 'Private message' : 'All company');
    const thread = isFile ? undefined : row.thread_id || row.conversation_id;
    out.push({
      ...base,
      version,
      kind: isFile ? 'file' : knownBefore ? 'edit' : 'message',
      sender: isFile ? undefined : sender,
      recipients: isFile ? undefined : row.participants && yes(row.in_private_conversation) ? row.participants.split(/[;,|]/).map((p) => p.trim()).filter(Boolean).map((p) => (p.includes('@') ? { address: p.toLowerCase() } : { name: p })) : [{ name: group }],
      sentAt: time(isFile ? row.uploaded_at : row.created_at),
      direction: 'internal',
      conversation: thread ? { id: thread, name: group } : { id: group, name: group },
      title: isFile ? row.name : row.title || group,
      text: isFile ? row.description : row.body || htmlToText(row.html_body ?? ''),
      original: record,
      attachments: isFile ? [{ name: row.name || f.entry?.name.split('/').pop() || `file ${row.id}`, type: typeOfName(row.name ?? ''), data: async () => content(f) }] : [],
      extra: { ...(row.message_type && row.message_type !== 'normal' ? { type: row.message_type } : {}), ...(!isFile && row.attachments ? { attachments: row.attachments.slice(0, 500) } : {}), ...(row.uploader_id ? { uploader: row.uploader_id } : {}) },
    });
  }
  const gone = time(row.deleted_at);
  if (gone && (out.length || knownBefore)) out.push({ ...base, version: 'deleted', kind: 'deletion', sentAt: gone, title: isFile ? row.name : row.title || undefined, conversation: row.thread_id ? { id: row.thread_id } : undefined, original: { ...record, name: 'deletion.json' } });
  return out;
}

const connector = defineConnector({
  id: 'viva-engage',
  name: 'Viva Engage',
  group: 'social',
  // The export is made for a daily look, and only 10 requests in 30 seconds are allowed.
  everyMinutes: 1440,
  quietDays: 14,
  fields: [...appFields],
  signIn: (field) => ({
    authorizeUrl: `https://login.microsoftonline.com/${encodeURIComponent(field('tenant'))}/oauth2/v2.0/authorize`,
    tokenUrl: `https://login.microsoftonline.com/${encodeURIComponent(field('tenant'))}/oauth2/v2.0/token`,
    scopes: ['https://api.yammer.com/access_as_user', 'offline_access'],
    clientId: 'clientId',
    clientSecret: 'clientSecret',
  }),
  setup: [
    { text: 'Open the Microsoft Entra admin center: Entra ID, App registrations, New registration. Name it Archive, choose "Single tenant only" under Supported account types, choose "Web" under Redirect URI, and paste the address below. Press Register. Copy the Directory (tenant) ID and the Application (client) ID into the boxes.', link: { label: 'App registrations', url: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade' }, copy: 'return-address' },
    { text: 'Open API permissions, Add a permission, Yammer, Delegated permissions. Tick access_as_user and press Add permissions, then "Grant admin consent".', link: { label: 'How Viva Engage describes it', url: 'https://learn.microsoft.com/en-us/rest/api/yammer/app-registration' } },
    { text: 'Open Certificates & secrets, New client secret. Copy the text in the column "Value" at once; it is shown only one time. Write down the day on which it ends: the copy stops then until you make a new one.' },
    { text: 'Fill in the boxes below, press Save, and then "Sign in with Viva Engage". The person who signs in has to be a verified administrator of the network, because only they can export private messages.' },
  ],

  async test(ctx) {
    const now = ctx.now().getTime();
    const all = exportsOf(api(ctx));
    try {
      const { found } = await all.look(new Date(now - HOUR).toISOString(), new Date(now).toISOString(), false);
      return { ok: true, message: `Works. ${found.length ? `The last hour holds ${found.length} messages and files.` : 'Nothing was written in the last hour.'}` };
    } finally {
      await all.close();
    }
  },

  async *pull(ctx, cursor) {
    const all = exportsOf(api(ctx));
    /** The length that fitted last time. */
    let fits = FIRST;
    try {
      yield* walkTime<Found>(ctx, cursor, {
        earliest: ctx.since ?? '2008-01-01T00:00:00Z',
        days: 30,
        overlapMinutes: 60,
        // The place in between is kept as "time length". A length that was too long is so not tried again by the next run.
        page: async ({ from, to, next }) => {
          const [start, length] = next?.split(' ') ?? [from, String(fits)];
          const span = Math.min(Number(length), Date.parse(to) - Date.parse(start));
          const end = Date.parse(start) + span;
          const until = new Date(end).toISOString();
          let answer: Awaited<ReturnType<Exports['look']>>;
          try {
            answer = await all.look(start, until);
          } catch (err) {
            if (!(err instanceof Problem) || err.more.code !== TOO_LARGE) throw err;
            if (span > HOUR) {
              fits = Math.max(HOUR, Math.floor(span / 2));
              return { items: [], next: `${start} ${fits}` };
            }
            // An hour with very large files: at least what was said.
            answer = await all.look(start, until, false);
          }
          fits = answer.size < most.zip / 10 ? Math.min(Number(length) * 2, LONGEST) : Number(length);
          return { items: answer.found, next: end < Date.parse(to) ? `${until} ${fits}` : undefined };
        },
        each: (f) => toItems(ctx, f),
      });
    } finally {
      await all.close();
    }
  },
});
export default connector;
