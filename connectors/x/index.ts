/** X: own posts, mentions and direct messages. X charges for each thing it gives, so nothing is asked for twice without need. */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Attachment, type Captured, type Cursor, type Ctx, type Json, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { accessToken } from '../../core/oauth.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';
import { fromMark } from '../_shared/marks.js';

interface Media {
  readonly media_key: string;
  readonly type?: string;
  readonly url?: string;
  readonly preview_image_url?: string;
  readonly alt_text?: string;
  readonly variants?: ReadonlyArray<{ readonly bit_rate?: number; readonly content_type?: string; readonly url?: string }>;
}
interface User {
  readonly id: string;
  readonly name?: string;
  readonly username?: string;
  readonly public_metrics?: { readonly tweet_count?: number; readonly post_count?: number };
}
interface Ref {
  readonly type?: string;
  readonly id: string;
}
interface Post {
  readonly id: string;
  readonly text?: string;
  readonly author_id?: string;
  readonly created_at?: string;
  readonly conversation_id?: string;
  readonly attachments?: { readonly media_keys?: readonly string[] };
  // X writes the same names with "tweet" in its guides and with "post" in its list of fields.
  readonly edit_history_tweet_ids?: readonly string[];
  readonly edit_history_post_ids?: readonly string[];
  readonly note_tweet?: { readonly text?: string };
  readonly note_post?: { readonly text?: string };
  readonly referenced_tweets?: readonly Ref[];
  readonly referenced_posts?: readonly Ref[];
}
interface DmEvent {
  readonly id: string;
  readonly event_type?: string;
  readonly text?: string;
  readonly sender_id?: string;
  readonly participant_ids?: readonly string[];
  readonly dm_conversation_id?: string;
  readonly created_at?: string;
  readonly attachments?: { readonly media_keys?: readonly string[] };
}
interface List<T> {
  readonly data?: readonly T[];
  readonly includes?: { readonly media?: readonly Media[]; readonly users?: readonly User[] };
  readonly meta?: { readonly next_token?: string };
}
interface Me {
  readonly id: string;
  readonly username: string;
  readonly at: string;
}

const DAY = 86_400_000;
/** So long a file that X refused is tried again. X charges for each try, because the post has to be asked for again. */
const TRY_DAYS = 3;
/** X's oldest time for these questions. */
const BEGIN = '2010-11-06T00:00:00Z';
const MEDIA_FIELDS = 'media_key,type,url,preview_image_url,alt_text,variants';
const POST_FIELDS = 'created_at,author_id,conversation_id,attachments,entities,note_tweet,referenced_tweets,lang';
const DM_FIELDS = 'id,event_type,text,sender_id,participant_ids,dm_conversation_id,created_at,attachments,referenced_tweets,entities';
const wants = (ctx: Ctx, field: 'mentions' | 'messages'): boolean => ctx.field(field) !== 'no';

const api = (ctx: Ctx): Http =>
  ctx.http.with({
    base: 'https://api.x.com/2',
    auth: accessToken(ctx, connector),
    explain: ({ status }) => {
      if (status === 402) return new Problem('permission', 'The credit at X is used up, or your spending limit is reached. Add credit in X\'s Developer Console; the archive goes on by itself after that.', { status });
      if (status === 403) return new Problem('permission', 'X doesn\'t allow this. The app has to belong to a project with credit, and the sign-in has to allow reading posts and direct messages. Sign in again.', { status });
      return undefined;
    },
  });

/** X's guides and its list of fields use different names. The guides are asked first. */
const NEW_NAMES: ReadonlyArray<readonly [string, string]> = [['tweet.fields', 'post.fields'], ['note_tweet', 'note_post'], ['referenced_tweets', 'referenced_posts']];
type Query = Record<string, string | number | undefined>;
function postLists(http: Http): <T = List<Post>>(path: string, query: Query) => Promise<T> {
  const rename = (s: string) => NEW_NAMES.reduce((t, [a, b]) => t.replace(a, b), s);
  const ask = (path: string, query: Query, renamed: boolean) => http.json(path, { query: renamed ? Object.fromEntries(Object.entries(query).map(([k, v]) => [rename(k), typeof v === 'string' && k !== 'pagination_token' ? rename(v) : v])) : query });
  let renamed = false;
  return async (path, query) => {
    try {
      return await ask(path, query, renamed);
    } catch (err) {
      if (renamed || !(err instanceof Problem) || err.more.status !== 400) throw err;
      let answer: any;
      try {
        answer = await ask(path, query, true);
      } catch {
        throw err;
      }
      renamed = true;
      return answer;
    }
  };
}

/** Whose account this is. Asked once a week and at every Test, because X charges for it. */
async function whoAmI(ctx: Ctx, http: Http, fresh = false): Promise<Me & { readonly posts?: number }> {
  const old = JSON.parse((await ctx.keep.get('me')) ?? 'null') as Me | null;
  if (old && !fresh && ctx.now().getTime() - Date.parse(old.at) < 7 * DAY) return old;
  const { data } = await http.json<{ data: User }>('/users/me', { query: { 'user.fields': 'public_metrics' } });
  const username = data.username ?? data.id;
  const me: Me = { id: data.id, username, at: ctx.now().toISOString() };
  await ctx.keep.set('me', JSON.stringify(me));
  return { ...me, posts: data.public_metrics?.tweet_count ?? data.public_metrics?.post_count };
}

const nameOf = (u?: User): string | undefined => (u?.username ? (u.name ? `${u.name} (@${u.username})` : `@${u.username}`) : u?.name);
const person = (id: string, name?: string): Person => ({ ...(name ? { name } : {}), address: id });

/** Pictures and videos. Those of direct messages are only given to the person's own sign-in. */
function files(ctx: Ctx, care: Care, id: string, keys: readonly string[] | undefined, media: readonly Media[] | undefined, signedIn: boolean): Attachment[] {
  return (keys ?? []).flatMap((key, i): Attachment[] => {
    const m = media?.find((x) => x.media_key === key);
    const video = [...(m?.variants ?? [])].filter((v) => v.content_type === 'video/mp4' && v.url).sort((a, b) => (b.bit_rate ?? 0) - (a.bit_rate ?? 0))[0]?.url;
    const url = video ?? m?.url ?? m?.preview_image_url;
    if (!url || !URL.canParse(url)) return [];
    const { protocol, hostname, pathname } = new URL(url);
    if (protocol !== 'https:' || !/(^|\.)(twimg\.com|x\.com|twitter\.com)$/.test(hostname)) return [];
    const ending = /\.\w{2,4}$/.exec(pathname)?.[0] ?? (video ? '.mp4' : '.jpg');
    const http = ctx.http.with({
      ...(signedIn && !hostname.endsWith('twimg.com') ? { auth: accessToken(ctx, connector) } : {}),
      explain: ({ status }) => {
        if (status === 404 || status === 410) return new Problem('gone', 'X doesn\'t have this file any more.', { status });
        return status === 401 || status === 403 ? new Problem('format', 'X refused to give this file.', { status }) : undefined;
      },
    });
    return [care.file(id, `${video ? 'video' : 'picture'} ${i + 1}${ending}`, undefined, () => http.stream(url))];
  });
}

const TITLES: Record<string, string> = { retweeted: 'Repost on X', reposted: 'Repost on X', quoted: 'Post on X with a quote', replied_to: 'Reply on X' };

function postItem(ctx: Ctx, care: Care, me: Me, p: Post, more: List<Post>['includes'], mine: boolean): Captured {
  const history = p.edit_history_tweet_ids ?? p.edit_history_post_ids ?? [];
  const refs = p.referenced_tweets ?? p.referenced_posts ?? [];
  const author = p.author_id ?? (mine ? me.id : undefined);
  const own = author === me.id;
  const writer = more?.users?.find((u) => u.id === author);
  const media = (more?.media ?? []).filter((m) => p.attachments?.media_keys?.includes(m.media_key));
  const handle = own ? me.username : (writer?.username ?? 'i');
  const first = refs[0];
  return {
    account: me.id,
    // Each change of a post gets a number of its own at X; the first one names the post.
    sourceId: history[0] ?? p.id,
    version: p.id,
    kind: history.length > 1 ? 'edit' : 'post',
    ...(author ? { sender: person(author, own ? `@${me.username}` : nameOf(writer)) } : {}),
    recipients: own ? [] : [person(me.id, `@${me.username}`)],
    sentAt: p.created_at,
    direction: own ? 'out' : 'in',
    ...(p.conversation_id ? { conversation: { id: p.conversation_id } } : {}),
    title: own ? (TITLES[first?.type ?? ''] ?? 'Post on X') : 'Mention on X',
    text: p.note_tweet?.text ?? p.note_post?.text ?? p.text ?? '',
    original: { name: 'post.json', type: 'application/json', data: JSON.stringify({ ...p, ...(media.length ? { media } : {}), ...(writer ? { author: writer } : {}) }) },
    attachments: files(ctx, care, `p|${p.id}`, p.attachments?.media_keys, media, false),
    extra: { address: `https://x.com/${handle}/status/${p.id}`, ...(first ? { 'refers to': `https://x.com/i/status/${first.id}` } : {}) },
  };
}

const second = (iso: string, up = 0): string => new Date(Math.floor(Date.parse(iso) / 1000 + up) * 1000).toISOString().replace('.000Z', 'Z');

/** One post, as X has it now. */
async function onePost(ctx: Ctx, http: Http, me: Me, care: Care, id: string): Promise<Captured> {
  const r = await postLists(http)<{ data?: Post; includes?: List<Post>['includes'] }>(`/tweets/${id}`, { 'tweet.fields': POST_FIELDS, expansions: 'attachments.media_keys,author_id', 'media.fields': MEDIA_FIELDS });
  if (!r.data) throw new Problem('gone', 'X doesn\'t have this post any more.');
  return postItem(ctx, care, me, r.data, r.includes, r.data.author_id === me.id);
}

function posts(ctx: Ctx, http: Http, me: Me, care: Care, kind: 'tweets' | 'mentions'): Stream {
  const mine = kind === 'tweets';
  const list = postLists(http);
  type Row = { readonly post: Post; readonly more: List<Post>['includes'] };
  return timeStream<Row>(ctx, kind, mine ? 'Posts' : 'Mentions', {
    days: 365,
    earliest: ctx.since && ctx.since > BEGIN ? ctx.since : BEGIN,
    page: async ({ from, to, next }) => {
      const r = await list(`/users/${me.id}/${kind}`, {
        // Up to four pictures belong to a post, and the place is saved after each page. X charges by the post, not by the page.
        max_results: 25,
        start_time: second(from),
        // A time that is only just over is refused.
        end_time: ctx.now().getTime() - Date.parse(to) > 60_000 ? second(to, 1) : undefined,
        'tweet.fields': POST_FIELDS,
        // Names cost extra, so they are only asked for where other people write.
        expansions: mine ? 'attachments.media_keys' : 'attachments.media_keys,author_id',
        'media.fields': MEDIA_FIELDS,
        pagination_token: next,
      });
      return { items: (r.data ?? []).map((post) => ({ post, more: r.includes })), next: r.meta?.next_token };
    },
    each: ({ post, more }) => postItem(ctx, care, me, post, more, mine),
  });
}

type Place = {
  /** The newest event that is in the archive. */
  seen?: string;
  run?: { after?: string; top?: string; n: number };
  old?: { after?: string; begun: true };
  names: Record<string, string>;
};
/** X charges for each event it shows again on another day, so a look starts with a few. */
const SIZES = [5, 20, 50];
const newer = (a: string, b?: string): boolean => b === undefined || BigInt(a) > BigInt(b);

function messages(ctx: Ctx, http: Http, me: Me, care: Care): Stream & { one(id: string): Promise<Captured> } {
  const toItem = (e: DmEvent, more: List<DmEvent>['includes'], names: Record<string, string>): Captured => {
    const chat = e.dm_conversation_id ?? '';
    const pair = /^(\d+)-(\d+)$/.exec(chat);
    const other = pair ? (pair[1] === me.id ? pair[2] : pair[1]) : undefined;
    const own: Person = person(me.id, `@${me.username}`);
    const out = e.sender_id === me.id;
    const group = person(chat, 'Group chat');
    const who = (e.participant_ids ?? []).map((id) => person(id, names[id]));
    const media = more?.media?.filter((m) => e.attachments?.media_keys?.includes(m.media_key)) ?? [];
    const title = e.event_type === 'ParticipantsJoin' ? 'Joined a chat on X' : e.event_type === 'ParticipantsLeave' ? 'Left a chat on X' : 'Direct message on X';
    return {
      account: me.id,
      sourceId: `dm ${e.id}`,
      version: 'first',
      kind: 'message',
      ...(e.sender_id ? { sender: out ? own : person(e.sender_id, names[e.sender_id]) } : {}),
      recipients: who.length ? who : other ? [out ? person(other, names[other]) : own] : [group],
      sentAt: e.created_at,
      direction: out ? 'out' : 'in',
      ...(chat ? { conversation: { id: chat, name: other ? (names[other] ?? other) : 'Group chat' } } : {}),
      title,
      text: e.text ?? '',
      original: { name: 'message.json', type: 'application/json', data: JSON.stringify({ ...e, ...(media.length ? { media } : {}) }) },
      attachments: files(ctx, care, `d|${e.id}`, e.attachments?.media_keys, media, true),
      extra: {},
    };
  };
  const learn = async (list: readonly DmEvent[], names: Record<string, string>): Promise<void> => {
    const ids = [...new Set(list.flatMap((e) => [e.sender_id, ...(e.participant_ids ?? []), ...(/^\d+-\d+$/.test(e.dm_conversation_id ?? '') ? e.dm_conversation_id!.split('-') : [])]))].filter((id): id is string => id !== undefined && id !== me.id && !(id in names));
    for (let i = 0; i < ids.length; i += 100) {
      const part = ids.slice(i, i + 100);
      const r = await http.json<{ data?: User[] }>('/users', { query: { ids: part.join(',') } });
      for (const id of part) names[id] = nameOf(r.data?.find((u) => u.id === id)) ?? id;
    }
  };
  return {
    key: 'messages',
    name: 'Direct messages',
    async one(id) {
      const r = await http.json<{ data?: DmEvent; includes?: List<DmEvent>['includes'] }>(`/dm_events/${id}`, { query: { 'dm_event.fields': DM_FIELDS, expansions: 'attachments.media_keys', 'media.fields': MEDIA_FIELDS } });
      if (!r.data) throw new Problem('gone', 'X doesn\'t have this message any more.');
      const names: Record<string, string> = {};
      await learn([r.data], names);
      return toItem(r.data, r.includes, names);
    },
    async *walk(cursor, older) {
      const s: Place = cursor ? (structuredClone(cursor) as unknown as Place) : { old: { begun: true }, names: {} };
      if (cursor && !(older && s.old)) s.run ??= { n: 0 };
      const read = fromMark((after) => http.json<List<DmEvent>>('/dm_events', {
        query: { max_results: s.run ? SIZES[Math.min(s.run.n, SIZES.length - 1)] : 50, pagination_token: after, 'dm_event.fields': DM_FIELDS, expansions: 'attachments.media_keys', 'media.fields': MEDIA_FIELDS },
      }), (p) => p.meta?.next_token);
      for (let at = s.run ?? s.old; at; at = s.run ?? s.old) {
        const r = await read(at.after);
        const page = r.data ?? [];
        const fresh = page.filter((e) => (!s.run || newer(e.id, s.seen)) && !(ctx.since && e.created_at && e.created_at < ctx.since));
        if (fresh.length) await learn(fresh, s.names);
        for (const e of fresh) yield toItem(e, r.includes, s.names);
        const next = fresh.length < page.length ? undefined : r.meta?.next_token;
        const top = page[0]?.id;
        if (s.run) {
          s.run = { n: s.run.n + 1, after: next, top: s.run.top ?? top };
          if (!next) {
            if (s.run.top && newer(s.run.top, s.seen)) s.seen = s.run.top;
            s.run = undefined;
          }
        } else {
          if (top && s.seen === undefined) s.seen = top;
          s.old = next ? { after: next, begun: true } : undefined;
        }
        const names = Object.entries(s.names);
        if (names.length > 2000) s.names = Object.fromEntries(names.slice(-1000));
        yield { cursor: JSON.parse(JSON.stringify(s)) as Json, ...(s.run || s.old ? {} : { done: true }) } satisfies Cursor;
      }
    },
  };
}

const connector = defineConnector({
  id: 'x',
  name: 'X',
  group: 'social',
  everyMinutes: 60,
  quietDays: 30,
  fields: [
    { id: 'clientId', label: 'Client ID', kind: 'text', help: 'From step 3.', example: 'M1M5R3BMVy13QmpScXkzTUt5OE46MTpjaQ' },
    { id: 'clientSecret', label: 'Client Secret', kind: 'secret', help: 'From step 3. It is shown only once.' },
    { id: 'mentions', label: 'Copy posts that mention you', kind: 'yes-no', start: 'yes', optional: true, help: '$0.001 for each mention, $0.005 for each picture or video in it, and up to $0.010 a day for each person who wrote one.' },
    { id: 'messages', label: 'Copy direct messages', kind: 'yes-no', start: 'yes', optional: true, help: '$0.010 for each message, $0.005 for each picture or video in it, and about 5 cents a day for looking.' },
  ],
  signIn: {
    authorizeUrl: 'https://x.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    scopes: ['tweet.read', 'users.read', 'dm.read', 'offline.access'],
    clientId: 'clientId',
    clientSecret: 'clientSecret',
    clientAuth: 'basic',
  },
  setup: [
    { text: 'X charges for reading: $0.001 for each of your posts and each mention, $0.005 for each picture or video in them, $0.010 for each direct message and each name. Without many pictures that is $2 to $5 a month for most people. Look at the prices first. If you don\'t want to pay, use X\'s data archive instead: it is free, and you ask for it by hand.', link: { label: 'Prices of X', url: 'https://docs.x.com/x-api/getting-started/pricing' } },
    { text: 'Open X\'s Developer Console and sign in with the account you want to copy. Buy a little credit, for example $5, and set a spending limit for each month.', link: { label: 'Developer Console', url: 'https://console.x.com' } },
    { text: 'Press Create App. Open the app\'s user authentication settings, choose the type "Web App", and paste this address as the callback address. Save, and copy the Client ID and the Client Secret into the boxes.', copy: 'return-address' },
    { text: 'Choose below what to copy, press Save, then "Sign in with X", and Test.' },
  ],

  async test(ctx) {
    const http = api(ctx);
    const me = await whoAmI(ctx, http, true);
    // One message is enough to prove the right, and X charges for each.
    if (wants(ctx, 'messages')) await http.json('/dm_events', { query: { max_results: 1 } });
    const count = Math.min(me.posts ?? 0, 3200);
    return { ok: true, message: `Works. This is @${me.username}.${count ? ` The first copy of your ${count.toLocaleString('en-US')} newest posts costs about $${Math.max(0.01, count / 1000).toFixed(2)} at X, and half a cent more for each picture or video in them.` : ''}`, found: [`@${me.username}`] };
  },

  async *pull(ctx, cursor) {
    const http = api(ctx);
    const me = await whoAmI(ctx, http);
    yield* careful(ctx, cursor, {
      days: TRY_DAYS,
      rightDays: TRY_DAYS,
      probe: () => http.json('/users/me'),
      walk: (care, at) => walkMany(ctx, at, [posts(ctx, http, me, care, 'tweets'), ...(wants(ctx, 'mentions') ? [posts(ctx, http, me, care, 'mentions')] : []), ...(wants(ctx, 'messages') ? [messages(ctx, http, me, care)] : [])]),
      again: async (key, care) => {
        const [kind, id] = key.split('|');
        return { ...(kind === 'p' ? await onePost(ctx, http, me, care, id) : await messages(ctx, http, me, care).one(id)), completes: true };
      },
    });
  },
});
export default connector;
