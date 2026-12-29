/** A business or creator account on Instagram: posts, reels, stories, comments and messages. By asking, and by webhook. */
import { careful, isGeneral, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Attachment, type Captured, type Ctx, type Person } from '../../core/contract.js';
import { ownPath, type Http } from '../../core/http.js';
import { sha256, versionOf } from '../../core/ids.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';
import { withHookFiles } from '../_shared/hook-files.js';
import { chatAgain, chatEvent, chatPage, chatStream, type Chat, type ChatEvent } from '../_shared/meta-chat.js';
import { alone, graph, metaCheck, metaEntries, metaFile, metaTime, nextMark, switchOn, type GiveFile, type Paging } from '../_shared/meta.js';

interface File {
  readonly id: string;
  readonly media_type?: string;
  readonly media_url?: string;
  readonly thumbnail_url?: string;
}
interface Media extends File {
  readonly caption?: string;
  readonly media_product_type?: string;
  readonly permalink?: string;
  readonly timestamp?: string;
  readonly children?: { readonly data?: readonly File[] };
  readonly comments?: { readonly data?: readonly Comment[]; readonly paging?: Paging };
}
interface Comment {
  readonly id: string;
  readonly text?: string;
  readonly timestamp?: string;
  readonly username?: string;
  readonly from?: { readonly id?: string; readonly username?: string };
  readonly parent_id?: string;
  readonly replies?: { readonly data?: readonly Comment[]; readonly paging?: Paging };
}
type Found = { readonly media: Media } | { readonly comment: Comment; readonly mediaId: string; readonly parent?: string };

interface Change {
  readonly field?: string;
  readonly value?: Comment & { readonly media?: { readonly id?: string } };
}
type News = Change & { readonly messaging?: readonly ChatEvent[]; readonly standby?: readonly ChatEvent[]; readonly changes?: readonly Change[] };

/** The token that is in use now, and whose it is. */
interface Kept {
  readonly proof: string;
  readonly token: string;
  readonly at: string;
  readonly ids: readonly string[];
  readonly id: string;
  readonly username: string;
}

const HOST = 'https://graph.instagram.com';
const BASE = `${HOST}/v27.0`;
const DENIED = 'Instagram doesn\'t allow this. The token needs the rights to read the profile, comments and messages (step 3), and in the Instagram app "Allow access to messages" has to be on.';
const DAY = 86_400_000;
/** The token holds 60 days, and each renewal gives 60 new ones. */
const RENEW = 7 * DAY;
/** Posts are looked at again for so long: most comments and changes of the words come then. */
const AGAIN_DAYS = 14;
const REPLY = 'id,text,timestamp,username,from,parent_id';
const COMMENT = `${REPLY},replies{${REPLY}}`;
const FILE = 'id,media_type,media_url,thumbnail_url';
/** What Meta is asked to send by itself. */
const NEWS = ['messages', 'message_echoes', 'messaging_postbacks', 'standby', 'comments', 'live_comments'];
const STEPS = 'Do steps 4 and 5 again.';
const MEDIA = `${FILE},caption,media_product_type,permalink,timestamp,children{${FILE}}`;

async function signedIn(ctx: Ctx): Promise<{ http: Http; me: Kept }> {
  const proof = sha256(ctx.field('token')).slice(0, 24);
  const now = ctx.now();
  const old = JSON.parse((await ctx.keep.get('account')) ?? 'null') as Kept | null;
  let me = old?.proof === proof ? old : undefined;
  if (!me) {
    const token = ctx.field('token');
    type Me = { id?: string; user_id?: string | number; username?: string };
    const r = await graph(ctx, { token, base: BASE, denied: DENIED }).json<Me & { data?: Me[] }>('/me', { query: { fields: 'id,user_id,username' } });
    const who = r.data?.[0] ?? r;
    const id = String(who.user_id ?? who.id ?? '');
    if (!id) throw new Problem('format', 'Instagram didn\'t say whose token this is.');
    const username = who.username ?? id;
    me = { proof, token, at: now.toISOString(), id, ids: [id, ...(who.id ? [who.id] : [])], username };
    await ctx.keep.set('account', JSON.stringify(me));
  } else if (now.getTime() - Date.parse(me.at) > RENEW) {
    const r = await graph(ctx, { base: HOST, denied: DENIED }).json<{ access_token?: string }>('/refresh_access_token', { query: { grant_type: 'ig_refresh_token', access_token: me.token } });
    if (r.access_token) {
      me = { ...me, token: r.access_token, at: now.toISOString() };
      await ctx.keep.set('account', JSON.stringify(me));
    }
  }
  return { me, http: graph(ctx, { token: me.token, base: BASE, denied: DENIED }) };
}

const FEED = `${MEDIA},comments.limit(25){${COMMENT}}`;

function filesOf(ctx: Ctx, m: Media, give: GiveFile): Attachment[] {
  const list = m.children?.data?.length ? m.children.data : [m];
  return list.flatMap((f, i) => {
    const n = i + 1;
    if (f.media_type === 'VIDEO' && f.media_url) return metaFile(ctx, give, `video ${n}.mp4`, f.media_url, 'video/mp4');
    return metaFile(ctx, give, f.media_type === 'VIDEO' ? `preview ${n}.jpg` : `picture ${n}.jpg`, f.media_url ?? f.thumbnail_url, 'image/jpeg');
  });
}

const KINDS: Record<string, string> = { STORY: 'Story', REELS: 'Reel', AD: 'Ad', FEED: 'Post' };

/** A post or story on the list of things to look at again. */
const fileOf = (care: Care, m: Media): GiveFile => (name, type, open) => care.file(`${m.media_product_type === 'STORY' ? 's' : 'p'}|${m.id}`, name, type, open);

/** `give`: for the files of a post; comments have none. */
async function toItem(ctx: Ctx, me: Kept, f: Found, give?: GiveFile, again = false): Promise<Captured | undefined> {
  const isMedia = 'media' in f;
  const x = isMedia ? f.media : f.comment;
  const sentAt = metaTime(x.timestamp);
  if (ctx.since && sentAt && sentAt < ctx.since) return undefined;
  const text = (isMedia ? f.media.caption : f.comment.text) ?? '';
  const id = { account: me.id, sourceId: x.id };
  // Pictures of a post can't be changed on Instagram, and their addresses differ in every answer.
  const version = versionOf({ text });
  if (!again && (await ctx.known({ ...id, version }))) return undefined;
  const kind = (await ctx.known(id)) ? 'edit' : 'post';
  const own: Person = { name: `@${me.username}`, address: me.id };
  if (isMedia) {
    const m = f.media;
    const { comments: _, ...alone } = m;
    return {
      ...id,
      version,
      kind,
      sender: own,
      ...(sentAt ? { sentAt } : {}),
      direction: 'out',
      conversation: { id: m.id },
      title: `${KINDS[m.media_product_type ?? ''] ?? 'Post'} on Instagram`,
      text,
      original: { name: 'post.json', type: 'application/json', data: JSON.stringify(alone) },
      attachments: give ? filesOf(ctx, m, give) : [],
      extra: { ...(m.permalink ? { address: m.permalink } : {}), ...(m.media_type === 'VIDEO' && !m.media_url ? { note: 'Meta doesn\'t give this video, for example because of its music. The picture is kept.' } : {}) },
    };
  }
  const c = f.comment;
  const name = c.from?.username ?? c.username;
  const mine = name === me.username || (c.from?.id !== undefined && me.ids.includes(c.from.id));
  return {
    ...id,
    version,
    kind,
    sender: mine ? own : { ...(name ? { name: `@${name}` } : {}), ...(c.from?.id ? { address: c.from.id } : {}) },
    recipients: mine ? [] : [own],
    ...(sentAt ? { sentAt } : {}),
    direction: mine ? 'out' : 'in',
    conversation: { id: f.mediaId },
    title: 'Comment on Instagram',
    text,
    original: { name: 'comment.json', type: 'application/json', data: JSON.stringify({ ...c, replies: undefined }) },
    extra: { ...((c.parent_id ?? f.parent) ? { 'answer to': (c.parent_id ?? f.parent)! } : {}) },
  };
}

/** Lists that go on: the comments of a post, or the answers to a comment. */
interface Open {
  readonly path: string;
  readonly mediaId: string;
  readonly parent?: string;
  readonly after: string;
}

const chatOf = (http: Http, me: Kept): Chat => ({ http, platform: 'instagram', own: { id: me.id, name: me.username } });

function posts(ctx: Ctx, http: Http, me: Kept, care: Care): Stream {
  type Place = { after?: string; more: Open[] };
  const comments = (mediaId: string, list: readonly Comment[], parent?: string): { items: Found[]; more: Open[] } => {
    const items: Found[] = [];
    const more: Open[] = [];
    for (const comment of list) {
      items.push({ comment, mediaId, ...(parent ? { parent } : {}) });
      const inner = comments(mediaId, comment.replies?.data ?? [], comment.id);
      items.push(...inner.items);
      const after = nextMark(comment.replies?.paging);
      if (after) more.push({ path: `/${comment.id}/replies`, mediaId, parent: comment.id, after });
    }
    return { items, more };
  };
  return timeStream<Found>(ctx, 'posts', `Posts of ${me.username}`, {
    days: 365,
    overlapMinutes: AGAIN_DAYS * 1440,
    earliest: ctx.since ?? '2010-10-01T00:00:00Z',
    page: async ({ from, to, next }) => {
      const place: Place = next ? (JSON.parse(next) as Place) : { more: [] };
      const [open, ...rest] = place.more;
      const items: Found[] = [];
      const left: Place = { more: [] };
      if (open) {
        const path = ownPath(open.path);
        let r: { data?: Comment[]; paging?: Paging } = {};
        try {
          r = await http.json(path, { query: { fields: open.parent ? REPLY : COMMENT, limit: 50, after: open.after } });
        } catch (err) {
          // The post or comment was deleted a moment ago. The others go on.
          if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
        }
        const got = comments(open.mediaId, r.data ?? [], open.parent);
        items.push(...got.items);
        const after = nextMark(r.paging);
        left.after = place.after;
        left.more.push(...(after ? [{ ...open, after }] : []), ...got.more, ...rest);
      } else {
        const r = await http.json<{ data?: Media[]; paging?: Paging }>(`/${me.id}/media`, {
          query: { fields: FEED, limit: 10, since: Math.floor(Date.parse(from) / 1000), until: Math.ceil(Date.parse(to) / 1000), after: place.after },
        });
        for (const media of r.data ?? []) {
          const at = metaTime(media.timestamp);
          if (at && (at < from || at > to)) continue;
          const got = comments(media.id, media.comments?.data ?? []);
          items.push({ media }, ...got.items);
          const after = nextMark(media.comments?.paging);
          if (after) left.more.push({ path: `/${media.id}/comments`, mediaId: media.id, after });
          left.more.push(...got.more);
        }
        left.after = nextMark(r.paging);
      }
      return { items, next: left.after || left.more.length ? JSON.stringify(left) : undefined };
    },
    each: (f) => toItem(ctx, me, f, 'media' in f ? fileOf(care, f.media) : undefined),
  });
}

/** Stories are there for a day only, so each look reads all of them. */
const stories = (ctx: Ctx, http: Http, me: Kept, care: Care): Stream => ({
  key: 'stories',
  name: `Stories of ${me.username}`,
  async *walk() {
    for (let after: string | undefined, first = true; first || after; first = false) {
      const r: { data?: Media[]; paging?: Paging } = await http.json(`/${me.id}/stories`, { query: { fields: MEDIA, limit: 50, after } });
      for (const m of r.data ?? []) {
        const media: Media = { ...m, media_product_type: 'STORY' };
        const item = await toItem(ctx, me, { media }, fileOf(care, media));
        if (item) yield item;
      }
      after = nextMark(r.paging);
    }
    yield { cursor: { at: ctx.now().toISOString() }, done: true };
  },
});

export default defineConnector({
  id: 'instagram',
  name: 'Instagram',
  group: 'social',
  everyMinutes: 60,
  quietDays: 30,
  fields: [
    { id: 'token', label: 'Access token', kind: 'secret', help: 'From step 3. The archive renews it by itself, once a week. If it was paused for 60 days or longer, make a new one in step 3.' },
    { id: 'appSecret', label: 'App secret', kind: 'secret', help: 'In the app\'s dashboard under App settings, Basic. It proves that a message really comes from Meta.' },
    { id: 'instagramSecret', label: 'Instagram app secret', kind: 'secret', optional: true, help: 'On the page of step 3, below the Instagram app ID.' },
  ],
  setup: [
    { text: 'The account has to be a business or creator account and public. In the Instagram app open Settings, Messages and story replies, Message controls, and switch on "Allow access to messages".' },
    { text: 'Open Meta for Developers, make an app with the use case Other and the type Business, and add the product Instagram. Copy the app secret from App settings, Basic into the box.', link: { label: 'My apps', url: 'https://developers.facebook.com/apps/' } },
    { text: 'In the app\'s dashboard open Instagram, "API setup with Instagram login". Copy the Instagram app secret into its box. Press Add account and sign in to your Instagram account, then press Generate token beside it. Copy the token into the box and press Save. Meta\'s token holds for 60 days and the archive renews it every week; after a pause of 60 days make a new one here.', link: { label: 'How Meta describes it', url: 'https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/get-started' } },
    { text: 'On the same page under Configure webhooks, copy this address into Callback URL.', copy: 'webhook-address' },
    { text: 'Copy this key into Verify token and save. Subscribe to the fields messages, message_echoes, messaging_postbacks, standby, comments and live_comments. Press Test here: with it the archive tells Meta to send what happens on your account.', copy: 'webhook-key' },
    { text: 'Connect the app to a business that Meta has checked (Business Verification), then publish it at the top of its dashboard; before that, Meta sends no webhooks. Without such a business the archive still asks every hour, and gets the newest 20 messages of each chat. New comments come by webhook only after App Review with Advanced Access. Without it the archive asks for them every hour.', link: { label: 'About access levels', url: 'https://developers.facebook.com/documentation/instagram-platform/overview' } },
  ],

  async test(ctx) {
    const { http, me } = await signedIn(ctx);
    await http.json(`/${me.id}/media`, { query: { fields: FEED, limit: 10 } });
    await chatPage(chatOf(http, me));
    let silent = '';
    try {
      await switchOn(http, me.id, STEPS, NEWS);
    } catch (err) {
      if (isGeneral(err)) throw err;
      silent = ` Meta doesn't send new things by itself yet. ${STEPS} Without them, new comments on old posts and long chats are copied with gaps.`;
    }
    return { ok: true, message: `Works. This is @${me.username}.${silent}`, found: [`@${me.username}`] };
  },

  async *pull(ctx, cursor) {
    const { http, me } = await signedIn(ctx);
    const chat = chatOf(http, me);
    try {
      await switchOn(http, me.id, STEPS, NEWS);
    } catch (err) {
      if (isGeneral(err)) throw err;
      ctx.problemWith('News by webhook', err);
    }
    const probe = () => http.json('/me', { query: { fields: 'id' } });
    yield* careful(ctx, cursor, {
      probe,
      walk: (care, at) => withHookFiles(ctx, care, 14, walkMany(ctx, at, [stories(ctx, http, me, care), chatStream(ctx, 'chats', chat, care, probe), posts(ctx, http, me, care)].map((s) => alone(care, probe, s)))),
      again: async (key, care) => {
        const [kind, id] = key.split('|');
        if (kind === 'm' || kind === 't') return chatAgain(ctx, chat, key, care);
        const m = await http.json<Media>(`/${encodeURIComponent(id)}`, { query: { fields: MEDIA } });
        const media: Media = kind === 's' ? { ...m, media_product_type: 'STORY' } : m;
        const item = await toItem(ctx, me, { media }, fileOf(care, media), true);
        return item && { ...item, completes: true };
      },
    });
  },

  check: (ctx, request) => metaCheck(ctx, request, ctx.field('instagramSecret'), ctx.field('appSecret')),

  async receive(ctx, request) {
    const entries = metaEntries<News>(request, 'instagram');
    if (!entries.length) return [];
    const { http, me } = await signedIn(ctx);
    const items: Captured[] = [];
    for (const e of entries) {
      if (!me.ids.includes(e.id)) continue;
      for (const m of [...(e.messaging ?? []), ...(e.standby ?? [])]) items.push(...(await chatEvent(ctx, chatOf(http, me), m)));
      // Depending on the kind of sign-in, a comment stands in `changes` or in the entry itself.
      for (const c of [...(e.changes ?? []), ...(e.field ? [e] : [])]) {
        if (!['comments', 'live_comments'].includes(c.field ?? '') || !c.value?.id) continue;
        const { media, ...comment } = c.value;
        const item = await toItem(ctx, me, { comment: { ...comment, timestamp: comment.timestamp ?? String(e.time ?? '') }, mediaId: media?.id ?? c.value.id });
        if (item) items.push(item);
      }
    }
    return items;
  },
});
