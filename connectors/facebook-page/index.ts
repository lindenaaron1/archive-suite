/** A Facebook Page: its posts and comments, and its chats in Messenger. By asking, and by webhook. */
import { careful, isGeneral, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Attachment, type Captured, type Ctx } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { sha256, versionOf } from '../../core/ids.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';
import { hookFile, withHookFiles } from '../_shared/hook-files.js';
import { chatAgain, chatEvent, chatPage, chatStream, type Chat, type ChatEvent } from '../_shared/meta-chat.js';
import { alone, digits, graph, metaCheck, metaEntries, metaFile, metaTime, nextMark, switchOn, type GiveFile, type Paging } from '../_shared/meta.js';

interface Media {
  readonly media_type?: string;
  readonly type?: string;
  readonly title?: string;
  readonly description?: string;
  readonly url?: string;
  readonly target?: { readonly id?: string };
  readonly media?: { readonly image?: { readonly src?: string }; readonly source?: string };
  readonly subattachments?: { readonly data?: readonly Media[] };
}
interface Written {
  readonly id: string;
  readonly message?: string;
  readonly created_time?: string;
  readonly from?: { readonly id?: string; readonly name?: string };
  readonly permalink_url?: string;
}
interface Comment extends Written {
  readonly parent?: { readonly id?: string };
  readonly attachment?: Media;
}
interface Post extends Written {
  readonly story?: string;
  readonly attachments?: { readonly data?: readonly Media[] };
  readonly comments?: { readonly data?: readonly Comment[]; readonly paging?: Paging };
}
type Found = { readonly post: Post; readonly comment?: Comment };

interface PageKey {
  readonly id: string;
  readonly name: string;
  readonly token: string;
}
interface Change {
  readonly field: string;
  readonly value?: { readonly item?: string; readonly verb?: string; readonly post_id?: string; readonly comment_id?: string; readonly parent_id?: string; readonly message?: string; readonly from?: { readonly id?: string; readonly name?: string }; readonly created_time?: number };
}
type News = { readonly messaging?: readonly ChatEvent[]; readonly standby?: readonly ChatEvent[]; readonly changes?: readonly Change[] };

const DENIED = 'Meta doesn\'t allow this. The token needs the rights of step 3, and you need full control of the Page.';
const COMMENT = 'id,message,created_time,from,permalink_url,parent{id},attachment';
const POST = 'id,message,story,created_time,from,permalink_url,attachments{media_type,type,title,description,url,target,media,subattachments}';
const FEED = `${POST},comments.filter(stream).limit(25){${COMMENT}}`;
/** What Meta is asked to send by itself. */
const NEWS = { posts: ['feed'], chats: ['messages', 'message_echoes', 'message_edits', 'messaging_postbacks', 'standby'] };
/** Posts are looked at again for so long after they were written: most comments and changes come then. */
const AGAIN_DAYS = 14;

/**
 * The tokens of the Pages. The token a person pastes lasts an hour or two; the app's secret makes a long one of it, and
 * that gives a token for each Page that has no end.
 */
async function pageKeys(ctx: Ctx): Promise<PageKey[]> {
  const proof = sha256(['appId', 'appSecret', 'token'].map((f) => ctx.field(f)).join('\n')).slice(0, 24);
  const kept = JSON.parse((await ctx.keep.get('pages')) ?? 'null') as { proof: string; pages: PageKey[] } | null;
  let pages = kept?.pages ?? [];
  if (kept?.proof !== proof) {
    let long: string;
    try {
      const r = await graph(ctx, { denied: DENIED }).json<{ access_token: string }>('/oauth/access_token', { query: { grant_type: 'fb_exchange_token', client_id: ctx.field('appId'), client_secret: ctx.field('appSecret'), fb_exchange_token: ctx.field('token') } });
      long = r.access_token;
    } catch (err) {
      if (!(err instanceof Problem) || err.kind === 'limit' || ![400, 401, 403].includes(err.more.status ?? 0)) throw err;
      throw new Problem('key', 'Meta doesn\'t accept the app ID, the app secret or the token. The token of the Graph API Explorer ends after an hour or two: make a new one in step 3, paste it and save at once.', err.more);
    }
    const http = graph(ctx, { token: long, denied: DENIED });
    const found: Array<{ id: string; name?: string; access_token?: string }> = [];
    for (let after: string | undefined, first = true; first || after; first = false) {
      const r: { data?: typeof found; paging?: Paging } = await http.json('/me/accounts', { query: { fields: 'id,name,access_token', limit: 100, after } });
      found.push(...(r.data ?? []));
      after = nextMark(r.paging);
    }
    pages = found.filter((p) => p.access_token).map((p) => ({ id: p.id, name: p.name ?? p.id, token: p.access_token! }));
    if (pages.length) await ctx.keep.set('pages', JSON.stringify({ proof, pages }));
  }
  const wanted = ctx.list('pages');
  const mine = wanted.length ? pages.filter((p) => wanted.includes(p.id)) : pages;
  if (!mine.length) throw new Problem('permission', wanted.length ? 'The token doesn\'t reach this Page. In step 3, tick the Page when Facebook asks which ones the app may use.' : 'The token reaches no Page. In step 3, tick the Page when Facebook asks which ones the app may use.');
  return mine;
}

const wants = (ctx: Ctx, field: 'posts' | 'chats'): boolean => ctx.field(field) !== 'no';
const api = (ctx: Ctx, p: PageKey): Http => graph(ctx, { token: p.token, denied: DENIED });

const chatOf = (ctx: Ctx, p: PageKey): Chat => ({ http: api(ctx, p), platform: 'messenger', own: { id: p.id, name: p.name } });

const STEPS = 'Do steps 4 and 5 again.';
/** Meta stops sending when nobody answered for an hour. */
const sending = (ctx: Ctx, p: PageKey): Promise<void> => switchOn(api(ctx, p), p.id, STEPS, [...(wants(ctx, 'posts') ? NEWS.posts : []), ...(wants(ctx, 'chats') ? NEWS.chats : [])]);

const flat = (list: readonly Media[]): Media[] => list.flatMap((m) => (m.subattachments?.data?.length ? flat(m.subattachments.data) : [m]));

function files(ctx: Ctx, list: readonly Media[], give: GiveFile): Attachment[] {
  return flat(list).flatMap((m, i) => (m.media?.source ? metaFile(ctx, give, `video ${i + 1}.mp4`, m.media.source, 'video/mp4') : metaFile(ctx, give, `picture ${i + 1}.jpg`, m.media?.image?.src, 'image/jpeg')));
}

type Give = (key: string) => GiveFile;
/** A post or comment on the list of things to look at again. */
const keyOf = (p: PageKey, f: Found): string => (f.comment ? `c|${p.id}|${f.comment.id}|${f.post.id}` : `p|${p.id}|${f.post.id}`);

/** A post or comment as Meta has it now. */
async function readAgain(ctx: Ctx, p: PageKey, id: string, post?: string): Promise<Found> {
  const full = await api(ctx, p).json<Post & Comment>(`/${encodeURIComponent(id)}`, { query: { fields: post === undefined ? POST : COMMENT } });
  return post === undefined ? { post: full } : { post: { id: post }, comment: full };
}

async function toItem(ctx: Ctx, p: PageKey, f: Found, give: Give, again = false): Promise<Captured | undefined> {
  const x: Written = f.comment ?? f.post;
  const media = f.comment ? (f.comment.attachment ? [f.comment.attachment] : []) : (f.post.attachments?.data ?? []);
  const id = { account: p.id, sourceId: x.id };
  const sentAt = metaTime(x.created_time);
  if (ctx.since && sentAt && sentAt < ctx.since) return undefined;
  // The addresses of pictures change with every answer, so only what stands still counts as a change.
  const version = versionOf({ message: x.message ?? '', story: f.comment ? '' : (f.post.story ?? ''), media: flat(media).map((m) => m.target?.id ?? m.media_type ?? m.type ?? '') });
  if (!again && (await ctx.known({ ...id, version }))) return undefined;
  const own = x.from?.id === p.id;
  const { comments: _, ...alone } = f.post;
  const links = flat(media).map((m) => [m.title, m.description, m.media_type === 'link' || m.type === 'share' ? m.url : undefined].filter(Boolean).join('\n'));
  return {
    ...id,
    version,
    kind: (await ctx.known(id)) ? 'edit' : 'post',
    sender: { ...(x.from?.name ? { name: x.from.name } : {}), ...(x.from?.id ? { address: x.from.id } : {}) },
    recipients: own ? [] : [{ name: p.name, address: p.id }],
    ...(sentAt ? { sentAt } : {}),
    direction: own ? 'out' : 'in',
    conversation: { id: f.post.id },
    title: f.comment ? 'Comment on Facebook' : 'Facebook post',
    text: [x.message, f.comment ? undefined : f.post.story, ...links].filter(Boolean).join('\n\n'),
    original: { name: f.comment ? 'comment.json' : 'post.json', type: 'application/json', data: JSON.stringify(f.comment ?? alone) },
    attachments: files(ctx, media, give(keyOf(p, f))),
    extra: { ...(x.permalink_url ? { address: x.permalink_url } : {}), ...(f.comment?.parent?.id ? { 'answer to': f.comment.parent.id } : {}) },
  };
}

/** Posts with their comments. A place holds the page of posts, and the posts of it whose comments go on. */
function posts(ctx: Ctx, p: PageKey, care: Care): Stream {
  const http = api(ctx, p);
  type Place = { after?: string; more: Array<{ id: string; after: string }> };
  return timeStream<Found>(ctx, `${p.id} posts`, `Posts of ${p.name}`, {
    days: 180,
    overlapMinutes: AGAIN_DAYS * 1440,
    earliest: ctx.since ?? '2007-11-01T00:00:00Z',
    page: async ({ from, to, next }) => {
      const place: Place = next ? (JSON.parse(next) as Place) : { more: [] };
      const [open, ...rest] = place.more;
      if (open) {
        let r: { data?: Comment[]; paging?: Paging } = {};
        try {
          r = await http.json(`/${open.id}/comments`, { query: { filter: 'stream', fields: COMMENT, limit: 100, after: open.after } });
        } catch (err) {
          // The post was deleted a moment ago. The others go on.
          if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
        }
        const after = nextMark(r.paging);
        const left: Place = { ...(place.after ? { after: place.after } : {}), more: after ? [{ id: open.id, after }, ...rest] : rest };
        return { items: (r.data ?? []).map((comment) => ({ post: { id: open.id }, comment })), next: left.after || left.more.length ? JSON.stringify(left) : undefined };
      }
      const r = await http.json<{ data?: Post[]; paging?: Paging }>(`/${p.id}/feed`, {
        query: { fields: FEED, limit: 10, since: Math.floor(Date.parse(from) / 1000), until: Math.ceil(Date.parse(to) / 1000), after: place.after },
      });
      const list = (r.data ?? []).filter((x) => {
        const at = metaTime(x.created_time);
        return !at || (at >= from && at <= to);
      });
      const after = nextMark(r.paging);
      const more = list.flatMap((x) => {
        const mark = nextMark(x.comments?.paging);
        return mark ? [{ id: x.id, after: mark }] : [];
      });
      return {
        items: list.flatMap((post): Found[] => [{ post }, ...(post.comments?.data ?? []).map((comment) => ({ post, comment }))]),
        next: after || more.length ? JSON.stringify({ ...(after ? { after } : {}), more } satisfies Place) : undefined,
      };
    },
    each: (f) => toItem(ctx, p, f, (key) => (name, type, open) => care.file(key, name, type, open)),
  });
}

/** What the webhook says about a post or comment. It is read again at Meta, so that it looks the same as in the list. */
async function changed(ctx: Ctx, p: PageKey, c: Change, eventTime?: number): Promise<Captured[]> {
  const v = c.value;
  if (c.field !== 'feed' || !v || !['post', 'status', 'photo', 'video', 'share', 'comment', 'album', 'note'].includes(v.item ?? '')) return [];
  const isComment = v.item === 'comment';
  const id = isComment ? v.comment_id : v.post_id;
  if (!id) return [];
  if (v.verb === 'remove') {
    const at = eventTime ?? v.created_time;
    return [{
      account: p.id,
      sourceId: id,
      kind: 'deletion',
      version: 'deleted',
      sentAt: metaTime(at),
      versionAt: metaTime(at),
      sender: { ...(v.from?.name ? { name: v.from.name } : {}), ...(v.from?.id ? { address: v.from.id } : {}) },
      ...(v.post_id ? { conversation: { id: v.post_id } } : {}),
      title: isComment ? 'Comment on Facebook deleted' : 'Facebook post deleted',
      original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify(c) },
    }];
  }
  if (!['add', 'edit', 'edited'].includes(v.verb ?? '')) return [];
  let found: Found;
  try {
    found = await readAgain(ctx, p, id, isComment ? (v.post_id ?? id) : undefined);
  } catch (err) {
    if (!(err instanceof Problem) || !['gone', 'permission'].includes(err.kind)) throw err;
    const told: Written = { id, message: v.message, created_time: metaTime(v.created_time), from: v.from };
    found = isComment ? { post: { id: v.post_id ?? id }, comment: { ...told, ...(v.parent_id ? { parent: { id: v.parent_id } } : {}) } } : { post: told };
  }
  const item = await toItem(ctx, p, found, (key) => (name, type, open) => hookFile(ctx, key, '', { name, type }, open));
  return item ? [item] : [];
}

export default defineConnector({
  id: 'facebook-page',
  name: 'Facebook Page and Messenger',
  group: 'social',
  everyMinutes: 60,
  quietDays: 30,
  fields: [
    { id: 'appId', label: 'App ID', kind: 'text', help: 'In the app\'s dashboard under App settings, Basic.', example: '1234567890', check: digits },
    { id: 'appSecret', label: 'App secret', kind: 'secret', help: 'On the same page, behind Show.' },
    { id: 'token', label: 'Access token', kind: 'secret', help: 'From step 3. Paste it and save within an hour; the archive makes a lasting one of it.' },
    { id: 'pages', label: 'Only these Pages', kind: 'list', optional: true, help: 'The Page IDs, one a line. Empty: all Pages you ticked in step 3.', example: '102290129340398' },
    { id: 'posts', label: 'Copy posts and comments', kind: 'yes-no', start: 'yes', optional: true },
    { id: 'chats', label: 'Copy chats of Messenger', kind: 'yes-no', start: 'yes', optional: true },
  ],
  setup: [
    { text: 'Open Meta for Developers and make an app with the use cases "Manage everything on your Page" and "Engage with customers on Messenger from Meta". You need full control of the Page.', link: { label: 'My apps', url: 'https://developers.facebook.com/apps/' } },
    { text: 'Open App settings, Basic. Copy the App ID and the App secret into the boxes.' },
    { text: 'Open the Graph API Explorer. Choose your app on the right, then "Get User Access Token". Add the permissions pages_show_list, pages_read_engagement, pages_read_user_content, pages_manage_metadata and pages_messaging, and business_management if the Page belongs to a business portfolio. Press Generate Access Token, tick your Page, copy the token into the box and press Save.', link: { label: 'Graph API Explorer', url: 'https://developers.facebook.com/tools/explorer/' } },
    { text: 'In the app\'s dashboard open Webhooks, choose the object Page and press Subscribe. Copy this address into Callback URL.', copy: 'webhook-address' },
    { text: 'Copy this key into Verify token and save. Then subscribe to the fields feed, messages, message_echoes, message_edits, messaging_postbacks and standby. Press Test here: with it the archive tells Meta to send what happens on your Page.', copy: 'webhook-key' },
    { text: 'Publish the app at the top of its dashboard. For chats with the public, ask for Advanced Access to pages_messaging under App Review. Until Meta agrees, only chats with people who have a role in the app come in; use the screenshots shown beside this for the rest.', link: { label: 'About App Review', url: 'https://developers.facebook.com/docs/resp-plat-initiatives/individual-processes/app-review' } },
  ],

  async test(ctx) {
    const pages = await pageKeys(ctx);
    const silent: string[] = [];
    for (const p of pages) {
      const http = api(ctx, p);
      if (wants(ctx, 'posts')) await http.json(`/${p.id}/feed`, { query: { fields: FEED, limit: 10 } });
      if (wants(ctx, 'chats')) await chatPage(chatOf(ctx, p));
      try {
        await sending(ctx, p);
      } catch (err) {
        if (isGeneral(err)) throw err;
        silent.push(p.name);
      }
    }
    const found = pages.map((p) => p.name);
    return { ok: true, message: `Works. ${found.length} ${found.length === 1 ? 'Page' : 'Pages'} found.${silent.length ? ` Meta doesn't send new things by itself yet. ${STEPS} Without them, changes, new comments on old posts and long chats are copied with gaps.` : ''}`, found };
  },

  async *pull(ctx, cursor) {
    const pages = await pageKeys(ctx);
    const page = (id: string): PageKey => {
      const p = pages.find((x) => x.id === id);
      if (!p) throw new Problem('gone', 'This Page is no longer copied.');
      return p;
    };
    for (const p of pages) {
      try {
        await sending(ctx, p);
      } catch (err) {
        if (isGeneral(err)) throw err;
        ctx.problemWith(`News of ${p.name}`, err);
      }
    }
    const probe = () => api(ctx, pages[0]).json(`/${pages[0].id}`, { query: { fields: 'id' } });
    yield* careful(ctx, cursor, {
      probe,
      walk: (care, at) => {
        const streams = pages.flatMap((p) => [...(wants(ctx, 'posts') ? [posts(ctx, p, care)] : []), ...(wants(ctx, 'chats') ? [chatStream(ctx, `${p.id} chats`, chatOf(ctx, p), care, probe)] : [])]);
        return withHookFiles(ctx, care, 14, walkMany(ctx, at, streams.map((s) => alone(care, probe, s))));
      },
      again: async (key, care) => {
        const [kind, pageId, id, post] = key.split('|');
        const p = page(pageId);
        if (kind === 'm' || kind === 't') return chatAgain(ctx, chatOf(ctx, p), key, care);
        const item = await toItem(ctx, p, await readAgain(ctx, p, id, kind === 'c' ? post : undefined), () => (name, type, open) => care.file(key, name, type, open), true);
        return item && { ...item, completes: true };
      },
    });
  },

  check: (ctx, request) => metaCheck(ctx, request, ctx.field('appSecret')),

  async receive(ctx, request) {
    const entries = metaEntries<News>(request, 'page');
    if (!entries.length) return [];
    const pages = await pageKeys(ctx);
    const items: Captured[] = [];
    for (const e of entries) {
      const p = pages.find((x) => x.id === e.id);
      if (!p) continue;
      if (wants(ctx, 'posts')) for (const c of e.changes ?? []) items.push(...(await changed(ctx, p, c, e.time)));
      if (wants(ctx, 'chats')) for (const m of [...(e.messaging ?? []), ...(e.standby ?? [])]) items.push(...(await chatEvent(ctx, chatOf(ctx, p), m)));
    }
    return items;
  },
});
