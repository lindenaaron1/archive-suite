/**
 * A Slack workspace through an app of its own. It reads what the person who installs it can read: all public channels,
 * and the private channels, group chats and direct messages in which this person takes part. With the signing secret,
 * Slack also reports each message, edit and deletion at once.
 */
import { careful, isGeneral, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Attachment, type Bytes, type Captured, type Ctx, type Cursor, type Json, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { bodyJson, bodyText, checkHmac, checkTime } from '../../core/webhook.js';
import { walkMany, type Stream } from '../../core/many.js';
import { fromMark } from '../_shared/marks.js';
import { hookFile, withHookFiles } from '../_shared/hook-files.js';
import { askedOnce, refusedFile, type Right } from '../_shared/one-file.js';
import { chatName, nameOf, slackItem, timeOf, type Names, type SlackChannel, type SlackFile, type SlackMessage, type SlackUser } from '../_shared/slack.js';

const KINDS = ['channels', 'groups', 'im', 'mpim'];
const SCOPES = [...KINDS.map((k) => `${k}:history`), ...KINDS.map((k) => `${k}:read`), 'users:read', 'users:read.email', 'files:read'];
const DAY = 86_400_000;
/** So far back each look reads again, for edits; once a day further, for answers in old threads. */
const NEAR = 2 * DAY;
const FAR = 30 * DAY;

interface List {
  readonly messages?: readonly SlackMessage[];
  readonly response_metadata?: { readonly next_cursor?: string };
}
interface Place {
  from: string;
  /** The last time the look went 30 days back. */
  far: string;
  run?: { since: string; to: string; page?: string };
  old?: { page?: string; begun: true };
}

const WORDS: Record<string, readonly [Problem['kind'], string]> = {
  invalid_auth: ['key', 'Slack doesn\'t accept the token. Copy it again from "OAuth & Permissions".'],
  not_authed: ['key', 'The token is missing.'],
  account_inactive: ['key', 'The person who installed the app is no longer in the workspace. Install it again with another account.'],
  token_revoked: ['key', 'The app was removed from the workspace. Install it again.'],
  token_expired: ['key', 'The token has run out. Switch token rotation off for this app and install it again.'],
  missing_scope: ['permission', 'The app doesn\'t have all rights of step 2. Add them and install the app again.'],
  no_permission: ['permission', 'The app doesn\'t have the right to read this.'],
  access_denied: ['permission', 'The workspace doesn\'t allow this app. An owner has to approve it.'],
  team_access_not_granted: ['permission', 'The app isn\'t installed in this workspace.'],
  not_in_channel: ['permission', 'The app may not read this channel.'],
  channel_not_found: ['gone', 'This channel is gone.'],
  thread_not_found: ['gone', 'This thread is gone.'],
  ratelimited: ['limit', 'Slack asks for a pause.'],
  invalid_cursor: ['service', 'Slack doesn\'t know this page any more.'],
};

const slack = (ctx: Ctx): Http =>
  ctx.http.with({
    base: 'https://slack.com/api',
    auth: { bearer: ctx.field('token') },
    explain: ({ status, json }) => {
      if (!json || json.ok !== false) return undefined;
      const code = String(json.error ?? '').slice(0, 80);
      const [kind, text] = WORDS[code] ?? ['service', `Slack answered: ${code}`];
      return new Problem(kind, text, { status: status === 200 && code === 'invalid_cursor' ? 400 : status, code });
    },
  });

const token = (field: string, kinds: string) => (v: string) => (new RegExp(`^(${kinds})-`).test(v.trim()) ? undefined : `This is not the ${field}. It begins with ${kinds.split('|').map((k) => `${k}-`).join(' or ')}.`);

async function* pages<T>(http: Http, method: string, key: string, query: Record<string, string | number | boolean>): AsyncGenerator<readonly T[]> {
  for (let cursor: string | undefined = ''; cursor !== undefined; ) {
    const r: Record<string, any> = await http.json(`/${method}`, { query: { ...query, limit: 200, cursor: cursor || undefined } });
    yield (r[key] as T[]) ?? [];
    cursor = r.response_metadata?.next_cursor || undefined;
  }
}

/** The number of the workspace is the account: its name and its address can change. */
async function workspace(http: Http): Promise<{ account: string; name: string; user: string; scopes: string[] }> {
  const { body, headers } = await http.jsonWithHeaders<{ team_id: string; team: string; user_id: string }>('/auth.test', { method: 'POST' });
  if (!body.team_id) throw new Problem('format', 'Slack didn\'t say which workspace this is.');
  return { account: body.team_id, name: body.team, user: body.user_id, scopes: (headers.get('x-oauth-scopes') ?? '').split(',').map((s) => s.trim()).filter(Boolean) };
}

export default defineConnector({
  id: 'slack',
  name: 'Slack',
  group: 'chat',
  everyMinutes: 15,
  fields: [
    { id: 'token', label: 'User OAuth token', kind: 'secret', help: 'It begins with xoxp-. A bot token (xoxb-) works too, but reads only channels the app was added to.', check: token('token', 'xoxp|xoxb') },
    { id: 'signingSecret', label: 'Signing secret, for messages at once', kind: 'secret', optional: true, help: 'With it Slack also reports edits and deletions the moment they happen. See step 5.' },
    { id: 'leaveOut', label: 'Channels to leave out', kind: 'list', optional: true, help: 'One name a line.', example: 'random' },
  ],
  setup: [
    { text: 'Open Slack\'s page for apps, press Create New App, choose Pick features and press Continue. Name it Archive, choose your workspace, press Continue until you see Review your app, then press Create. If Slack says that the app can\'t do anything yet, press Create Anyway. An app you make for your own workspace needs no review and keeps the higher limits.', link: { label: 'Your apps', url: 'https://api.slack.com/apps' } },
    { text: `Open OAuth & Permissions. Under "User Token Scopes" add: ${SCOPES.join(', ')}. All of them only read.` },
    { text: 'Press "Install to Workspace" and Allow. Do this with the account whose private channels and direct messages belong into the archive: Slack gives all public channels, but private ones only where this person takes part.' },
    { text: 'Copy the "User OAuth Token" into the box below. Leave "token rotation" switched off.' },
    { text: 'For messages, edits and deletions at once: copy the "Signing Secret" from Basic Information into the box below and press Save here. Then open Event Subscriptions in Slack, switch it on, and paste the address below. Also switch on Delayed Events: then Slack tries again for 24 hours if the archive can\'t be reached. Under "Subscribe to events on behalf of users" add message.channels, message.groups, message.im and message.mpim, save, and install the app again.', copy: 'webhook-address' },
    { text: 'Press Test.' },
  ],

  async test(ctx) {
    const http = slack(ctx);
    const w = await workspace(http);
    const missing = SCOPES.filter((s) => !w.scopes.includes(s));
    if (w.scopes.length && missing.length) return { ok: false, message: `The app has no right for: ${missing.join(', ')}. Add them in step 2 and install the app again.` };
    const list = await http.json<{ channels: SlackChannel[]; response_metadata?: { next_cursor?: string } }>('/conversations.list', { query: { types: 'public_channel,private_channel,mpim,im', limit: 200 } });
    if (list.channels[0]) await http.json('/conversations.history', { query: { channel: (list.channels.find((c) => c.is_member) ?? list.channels[0]).id, limit: 200 } });
    return { ok: true, message: `Works for "${w.name}". ${list.channels.length}${list.response_metadata?.next_cursor ? ' or more' : ''} channels and chats can be read.`, found: list.channels.filter((c) => c.name && !c.is_mpim).slice(0, 50).map((c) => `#${c.name}`) };
  },

  async *pull(ctx, cursor) {
    const http = slack(ctx);
    const { account } = await workspace(http);
    const out = new Set(ctx.list('leaveOut').map((c) => c.replace(/^#/, '').toLowerCase()));
    const bot = ctx.field('token').startsWith('xoxb-');
    const channels: SlackChannel[] = [];
    for await (const page of pages<SlackChannel>(http, 'conversations.list', 'channels', { types: 'public_channel,private_channel,mpim,im' })) channels.push(...page.filter((c) => !out.has((c.name ?? '').toLowerCase()) && (!bot || c.is_member || c.is_im || c.is_mpim)));
    let names: Promise<Names> | undefined;
    const everybody = () => (names ??= users(http));
    yield* careful(ctx, cursor, {
      probe: () => workspace(http),
      walk: (care, at) => withHookFiles(ctx, care, 14, walkMany(ctx, at, channels.map((c) => channelStream(ctx, http, account, c, everybody, care)))),
      // A message whose files couldn't be fetched, from a look or from the webhook.
      again: async (id, care) => {
        const [channel, ts] = id.split('/');
        const found = channels.find((c) => c.id === channel);
        if (!found) throw new Problem('gone', 'This channel is no longer copied.');
        const r = await http.json<List>('/conversations.replies', { query: { channel, ts, oldest: ts, latest: ts, inclusive: 'true', limit: 200 } });
        const m = r.messages?.find((x) => x.ts === ts);
        if (!m) throw new Problem('gone', 'Slack doesn\'t have this message any more.');
        const item = await full(ctx, http, account, await withMembers(http, found), await everybody(), m, (f, open) => care.file(id, f.name, f.type, open));
        return item?.kind === 'deletion' ? item : item && { ...item, completes: true };
      },
    });
  },

  check(ctx, r) {
    const time = r.headers['x-slack-request-timestamp'];
    checkTime(time, ctx.now());
    checkHmac({ key: ctx.field('signingSecret'), signed: `v0:${time}:${bodyText(r)}`, signature: r.headers['x-slack-signature'], prefix: 'v0=' });
    const body = bodyJson<Event>(r);
    if (body?.type === 'url_verification') return { reply: { status: 200, headers: { 'content-type': 'text/plain' }, body: String(body.challenge ?? '') }, skip: true };
    return {};
  },

  async receive(ctx, request) {
    const e = bodyJson<Event>(request)?.event;
    if (e?.type !== 'message' || !e.channel) return [];
    const m = e.subtype === 'message_deleted' ? e.previous_message : e.subtype === 'message_changed' ? e.message : e;
    const ask = asked(ctx);
    const account = await ask.account();
    const channel = await ask.channel(e.channel);
    if (ctx.list('leaveOut').some((c) => c.replace(/^#/, '').toLowerCase() === channel.name?.toLowerCase())) return [];
    const out: Captured[] = [];
    const id = { account, sourceId: `${channel.id}/${e.deleted_ts}` };
    const store = async (one: SlackMessage) => {
      const names = await ask.names([one.user, channel.user, ...(channel.members ?? []), ...[...(one.text ?? '').matchAll(/<@(\w+)/g)].map((x) => x[1])]);
      const item = await full(ctx, ask.http, account, channel, names, one, (f, open) => hookFile(ctx, `${channel.id}/${one.ts}`, '', f, open));
      if (item) out.push(item);
    };
    // The first message of a thread is deleted, and only its place stays. Slack sends along what it said.
    if (e.subtype === 'message_changed' && m?.ts && m.subtype === 'tombstone') {
      const said = e.previous_message;
      if (said?.ts === m.ts && !(await ctx.known({ account, sourceId: `${channel.id}/${m.ts}` }))) await store(said);
      if (out.length || (await ctx.known({ account, sourceId: `${channel.id}/${m.ts}` }))) out.push(deletion(account, channel, m, timeOf(e.ts)));
      return out;
    }
    // A message that was deleted before it was ever seen: Slack sends along what it said.
    if (m?.ts && (e.subtype !== 'message_deleted' || (m.ts === e.deleted_ts && !(await ctx.known(id))))) await store(m);
    if (e.subtype === 'message_deleted' && e.deleted_ts && (out.length || (await ctx.known(id)))) {
      out.push({ ...id, version: 'deleted', versionAt: timeOf(e.ts), kind: 'deletion', sentAt: timeOf(e.ts), conversation: { id: channel.id }, original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify(e) } });
    }
    return out;
  },
});

interface Event {
  readonly type?: string;
  readonly challenge?: string;
  readonly event?: SlackMessage & { readonly channel?: string; readonly message?: SlackMessage; readonly deleted_ts?: string; readonly previous_message?: SlackMessage };
}

/** What the requests of one run have asked Slack for. Many of them come from the same chats and people. */
interface Asked {
  readonly http: Http;
  account(): Promise<string>;
  channel(id: string): Promise<SlackChannel>;
  names(ids: Iterable<string | undefined>): Promise<Names>;
}
const byRun = new WeakMap<Ctx, Asked>();
function asked(ctx: Ctx): Asked {
  const there = byRun.get(ctx);
  if (there) return there;
  const http = slack(ctx);
  let account: string | undefined;
  const channels = new Map<string, SlackChannel>();
  const names = new Map<string, Person>();
  const looked = new Set<string>();
  const made: Asked = {
    http,
    account: async () => (account ??= (await workspace(http)).account),
    async channel(id) {
      const c = channels.get(id) ?? (await withMembers(http, (await http.json<{ channel: SlackChannel }>('/conversations.info', { query: { channel: id } })).channel));
      channels.set(id, c);
      return c;
    },
    async names(ids) {
      for (const u of ids) {
        if (!u || looked.has(u)) continue;
        try {
          names.set(u, nameOf((await http.json<{ user: SlackUser }>('/users.info', { query: { user: u } })).user));
        } catch (err) {
          // Somebody of another workspace, or an app: the message then holds the number.
          if (!(err instanceof Problem) || ['limit', 'network', 'key'].includes(err.kind)) throw err;
        }
        looked.add(u);
      }
      return names;
    },
  };
  byRun.set(ctx, made);
  return made;
}

/** Slack names the people of a group chat only when it is asked for them. */
const withMembers = async (http: Http, c: SlackChannel): Promise<SlackChannel> =>
  c.is_mpim && !c.members ? { ...c, members: (await http.json<{ members?: string[] }>('/conversations.members', { query: { channel: c.id, limit: 200 } })).members } : c;

type GiveFile = (f: { readonly name: string; readonly type: string }, open: () => Promise<Bytes>) => Attachment;

const deletion = (account: string, channel: SlackChannel, m: SlackMessage, at: string): Captured => ({ account, sourceId: `${channel.id}/${m.ts}`, version: 'deleted', versionAt: at, kind: 'deletion', sentAt: at, conversation: { id: channel.id }, original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify(m) } });

/** A message with its files. `look`: from a list that is read again and again, so nothing is asked about one that is known. */
async function full(ctx: Ctx, http: Http, account: string, channel: SlackChannel, names: Names, m: SlackMessage, give: GiveFile, look = false): Promise<Captured | undefined> {
  // The first message of a thread leaves its place behind when it is deleted.
  if (m.subtype === 'tombstone' && m.ts) return (await ctx.known({ account, sourceId: `${channel.id}/${m.ts}` })) ? deletion(account, channel, m, ctx.now().toISOString()) : undefined;
  const item = slackItem(m, { account, channel, names });
  if (!item || (look && (await ctx.known(item as Captured & { version: string })))) return undefined;
  const files = (await Promise.all((m.files ?? []).map((f) => details(http, f)))).map((f, i) => ({ f, i, url: fileAddress(f) }));
  const elsewhere = files.filter((x) => !x.url && !x.f.later && x.f.mode !== 'tombstone').map((x) => x.f.name ?? x.f.title ?? 'file');
  return {
    ...(await asEdit(ctx, item, m)),
    attachments: files.filter((x) => x.url || x.f.later).map(({ f, i, url }) => give({ name: f.name || f.title || `file ${i + 1}`, type: f.mimetype || 'application/octet-stream' }, () => (url ? fileOf(http, url, f) : lateFile(http, f)))),
    extra: { ...item.extra, ...(elsewhere.length ? { filesElsewhere: elsewhere.join(', ').slice(0, 1000) } : {}) },
  };
}

const asEdit = async (ctx: Ctx, item: Captured, m: SlackMessage): Promise<Captured> => (m.edited && (await ctx.known({ account: item.account, sourceId: item.sourceId })) ? { ...item, kind: 'edit' } : item);

async function users(http: Http): Promise<Names> {
  const out = new Map<string, Person>();
  for await (const page of pages<SlackUser>(http, 'users.list', 'members', {})) for (const u of page) out.set(u.id, nameOf(u));
  return out;
}

/** The key of the workspace goes to Slack's own file server and nowhere else. */
function fileAddress(f: SlackFile): string | undefined {
  if (f.is_external || f.mode === 'external' || f.mode === 'tombstone' || f.mode === 'hidden_by_limit') return undefined;
  const url = f.url_private_download ?? f.url_private;
  try {
    const u = new URL(url ?? '');
    return u.protocol === 'https:' && u.hostname === 'files.slack.com' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

function channelStream(ctx: Ctx, http: Http, account: string, channel: SlackChannel, everybody: () => Promise<Names>, care: Care): Stream {
  let members: Promise<SlackChannel> | undefined;
  async function toItem(m: SlackMessage): Promise<Captured | undefined> {
    const item = await full(ctx, http, account, await (members ??= withMembers(http, channel)), await everybody(), m, (f, open) => care.file(`${channel.id}/${m.ts}`, f.name, f.type, open), true);
    return item && !(await ctx.known(item as Captured & { version: string })) ? item : undefined;
  }

  /**
   * The messages of a page, oldest first, each with its answers that are newer than `since`. After every 50 threads or
   * messages with files, the place at the beginning of the page is saved; what is stored isn't fetched again.
   */
  async function* items(list: readonly SlackMessage[], since: number, place: () => Cursor): AsyncGenerator<Captured | Cursor> {
    let n = 0;
    for (const m of [...list].reverse()) {
      const item = await toItem(m);
      if (item) yield item;
      if ((item?.attachments?.length || m.reply_count) && ++n % 50 === 0) yield place();
      if (!m.reply_count || Number(m.latest_reply ?? Infinity) * 1000 < since) continue;
      const query = { channel: channel.id, ts: m.ts, ...(since > 0 ? { oldest: String(Math.floor(since / 1000)) } : {}) };
      for await (const page of pages<SlackMessage>(http, 'conversations.replies', 'messages', query)) {
        for (const r of page) {
          if (r.ts === m.ts) continue;
          const answer = await toItem(r);
          if (answer) yield answer;
        }
      }
    }
  }

  const history = (query: Record<string, string | number>) => fromMark((cursor?: string) => http.json<List>('/conversations.history', { query: { channel: channel.id, limit: 200, ...query, cursor } }), (r) => r.response_metadata?.next_cursor || undefined, (err) => err instanceof Problem && err.more.code === 'invalid_cursor');

  return {
    key: channel.id,
    name: chatName(channel, new Map()),
    async *walk(cursor, older) {
      const now = ctx.now().toISOString();
      const s: Place = cursor ? (structuredClone(cursor) as unknown as Place) : { from: now, far: now, old: { begun: true } };
      const place = (): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(s.run || s.old ? {} : { done: true }) });
      const start = ctx.since ? Date.parse(ctx.since) : 0;
      if (cursor && !older) {
        if (!s.run) {
          const far = Date.parse(now) - Date.parse(s.far) > DAY;
          s.run = { since: new Date(Math.max(start, Date.parse(s.from) - (far ? FAR : NEAR))).toISOString(), to: now };
          if (far) s.far = now;
        }
        const { since, to } = s.run;
        const read = history({ oldest: String(Date.parse(since) / 1000), latest: String(Date.parse(to) / 1000), inclusive: 'true' });
        while (s.run) {
          const r = await read(s.run.page);
          yield* items(r.messages ?? [], Math.max(start, Date.parse(s.from) - NEAR), place);
          if (r.response_metadata?.next_cursor) s.run = { since, to, page: r.response_metadata.next_cursor };
          else {
            s.from = to;
            s.run = undefined;
          }
          yield place();
        }
      }
      const read = history(start ? { oldest: String(start / 1000) } : {});
      while (s.old) {
        const r = await read(s.old.page);
        yield* items(r.messages ?? [], start, place);
        s.old = r.response_metadata?.next_cursor ? { page: r.response_metadata.next_cursor, begun: true } : undefined;
        yield place();
      }
    },
  };
}

/** Slack's words for a file that this app never gets. Everything else it says about one may pass. */
const ELSEWHERE = ['file_not_found', 'file_deleted', 'not_visible', 'access_denied'];
const liesElsewhere = (err: unknown): boolean => err instanceof Problem && ELSEWHERE.includes(err.more.code ?? '');
const fileInfo = async (http: Http, f: SlackFile): Promise<SlackFile> => (await http.json<{ file: SlackFile }>('/files.info', { query: { file: f.id! } })).file;

/** A file of a channel that is shared with another workspace comes with its number only. `later`: Slack couldn't say now where it is. */
async function details(http: Http, f: SlackFile): Promise<SlackFile & { readonly later?: true }> {
  if (f.file_access !== 'check_file_info' || !f.id || fileAddress(f)) return f;
  try {
    return await fileInfo(http, f);
  } catch (err) {
    if (isGeneral(err)) throw err;
    // The message then names the file as one that lies elsewhere, or as one that is tried again.
    return liesElsewhere(err) ? f : { ...f, later: true };
  }
}

/** Asks for the place of the file and then for the file. */
async function lateFile(http: Http, f: SlackFile): Promise<AsyncIterable<Uint8Array>> {
  let found: SlackFile;
  try {
    found = await fileInfo(http, f);
  } catch (err) {
    if (liesElsewhere(err)) throw new Problem('gone', NOT_OURS, (err as Problem).more);
    throw await refusedFile(err, filesRight(http), { file: NOT_OURS, right: NO_FILES });
  }
  const url = fileAddress(found);
  if (!url) throw new Problem('gone', NOT_OURS);
  return fileOf(http, url, found);
}

const rights = new WeakMap<Http, () => Promise<Right>>();
/** Whether the app has the right for files at all. Slack's list of files needs the same one. */
function filesRight(http: Http): () => Promise<Right> {
  const right = rights.get(http) ?? askedOnce(async () => {
    try {
      await http.json('/files.list', { query: { count: 1 } });
      return 'there';
    } catch (err) {
      if (isGeneral(err)) throw err;
      return (err as Problem).kind === 'permission' ? 'missing' : 'unknown';
    }
  });
  rights.set(http, right);
  return right;
}

const NOT_OURS = 'Slack doesn\'t give this file to the app. It may belong to another workspace.';
const NO_FILES = 'Slack doesn\'t give out files. Add the right files:read in step 2 and install the app again.';

async function fileOf(http: Http, url: string, f: SlackFile): Promise<AsyncIterable<Uint8Array>> {
  try {
    return await file(http, url, f);
  } catch (err) {
    throw await refusedFile(err, filesRight(http), { file: NOT_OURS, right: NO_FILES });
  }
}

/** Slack answers with its sign-in page instead of a file it doesn't give out, and says nothing. */
async function file(http: Http, url: string, f: SlackFile): Promise<AsyncIterable<Uint8Array>> {
  const source = await http.stream(url);
  if (/html/i.test(f.mimetype ?? '')) return source;
  const pieces = source[Symbol.asyncIterator]();
  const first = await pieces.next();
  if (!first.done && /^\s*<!doctype html/i.test(Buffer.from(first.value.subarray(0, 64)).toString('latin1'))) {
    await pieces.return?.();
    throw new Problem('permission', 'Slack didn\'t give out this file.');
  }
  return (async function* () {
    if (!first.done) yield first.value;
    yield* { [Symbol.asyncIterator]: () => pieces };
  })();
}
