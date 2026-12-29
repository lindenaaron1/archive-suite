/**
 * The person's own YouTube channel. Videos come with the person's sign-in, so unlisted and private ones are there too.
 * Comments come with an API key: a sign-in for comments would need the right to write, and this program only reads.
 */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Captured, type Ctx, type Cursor, type Json } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import { accessToken } from '../../core/oauth.js';
import { googleProblem } from '../_shared/google.js';
import { fromMark } from '../_shared/marks.js';
import { walkMany, type Stream } from '../../core/many.js';

const DAY = 86_400_000;
/** Answers to old comments don't move them up in the list, so all of it is read again from time to time. */
const ALL_AGAIN = 7 * DAY;

interface Page<T> {
  readonly items?: readonly T[];
  readonly nextPageToken?: string;
}
interface Channel {
  readonly id: string;
  readonly snippet: { readonly title: string };
  readonly contentDetails: { readonly relatedPlaylists: { readonly uploads: string } };
}
interface Video {
  readonly id: string;
  readonly snippet: { readonly title: string; readonly description?: string; readonly publishedAt: string; readonly tags?: readonly string[]; readonly thumbnails?: Readonly<Record<string, { readonly url: string; readonly width?: number }>> };
  readonly status?: { readonly privacyStatus?: string; readonly publishAt?: string };
  readonly contentDetails?: { readonly duration?: string };
}
interface Comment {
  readonly id: string;
  readonly snippet: { readonly videoId?: string; readonly textDisplay?: string; readonly textOriginal?: string; readonly parentId?: string; readonly authorDisplayName?: string; readonly authorChannelId?: { readonly value?: string }; readonly publishedAt: string; readonly updatedAt?: string; readonly imageUrl?: string };
}
interface Thread {
  readonly id: string;
  readonly snippet: { readonly videoId?: string; readonly topLevelComment: Comment; readonly totalReplyCount?: number };
  readonly replies?: { readonly comments?: readonly Comment[] };
}

const base = 'https://youtube.googleapis.com/youtube/v3';
const explain = ({ status, json }: { status: number; json: any }): Problem | undefined => {
  const reason = String(json?.error?.details?.[0]?.reason ?? json?.error?.errors?.[0]?.reason ?? '');
  if (/API_KEY_INVALID|keyInvalid|badRequest/.test(reason) && /API key/i.test(json?.error?.message ?? '')) return new Problem('key', 'Google doesn\'t know the API key. Make a new one in step 5.', { status, code: reason });
  return googleProblem(status, json, 'YouTube Data API v3');
};
const signedIn = (ctx: Ctx): Http => ctx.http.with({ base, auth: accessToken(ctx, connector), explain });
const withKey = (ctx: Ctx): Http => ctx.http.with({ base, headers: { 'x-goog-api-key': ctx.field('apiKey') }, explain });

async function channels(ctx: Ctx): Promise<Channel[]> {
  const r = await signedIn(ctx).json<Page<Channel>>('/channels', { query: { part: 'snippet,contentDetails', mine: true, maxResults: 50 } });
  if (!r.items?.length) throw new Problem('setup', 'This Google account has no YouTube channel. Sign in again and choose the channel itself, if Google asks for it.');
  return [...r.items];
}

/** The pages of a list. */
const pagesOf = <T>(http: Http, path: string, query: Record<string, string | number>) => fromMark((pageToken?: string) => http.json<Page<T>>(path, { query: { ...query, pageToken } }), (r) => r.nextPageToken);
const fullVideos = async (http: Http, ids: readonly string[]): Promise<readonly Video[]> => (ids.length ? ((await http.json<Page<Video>>('/videos', { query: { part: 'snippet,status,contentDetails,liveStreamingDetails', id: ids.join(',') } })).items ?? []) : []);

const connector = defineConnector({
  id: 'youtube',
  name: 'YouTube',
  group: 'social',
  everyMinutes: 360,
  quietDays: 60,
  fields: [
    { id: 'clientId', label: 'Client ID', kind: 'text', example: '123456789-made-up.apps.googleusercontent.com' },
    { id: 'clientSecret', label: 'Client secret', kind: 'secret' },
    { id: 'apiKey', label: 'API key, for the comments', kind: 'secret', optional: true, help: 'Without it, videos are copied but no comments. With it, those on public videos come too.' },
  ],
  signIn: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['https://www.googleapis.com/auth/youtube.readonly'],
    clientId: 'clientId',
    clientSecret: 'clientSecret',
    extra: { access_type: 'offline', prompt: 'consent' },
  },
  setup: [
    { text: 'Open the Google Cloud console and make a new project. Any name will do.', link: { label: 'New project', url: 'https://console.cloud.google.com/projectcreate' } },
    { text: 'Switch on the YouTube Data API v3 for this project: press Enable.', link: { label: 'YouTube Data API v3', url: 'https://console.cloud.google.com/apis/library/youtube.googleapis.com' } },
    { text: 'Open the Google Auth Platform and press Get started. Name the app Archive. Under Audience choose Internal if the channel belongs to your Google Workspace, else External. For External, press "Publish app" afterwards: otherwise Google ends the sign-in after 7 days. If the Google account you are using now also has the channel, you can choose Personal instead: then there is nothing to publish and no warning.', link: { label: 'Google Auth Platform', url: 'https://console.cloud.google.com/auth/overview' } },
    { text: 'Open Clients, Create client, Web application. Under "Authorized redirect URIs" add the address below. Copy the client ID and the client secret into the boxes.', link: { label: 'Clients', url: 'https://console.cloud.google.com/auth/clients' }, copy: 'return-address' },
    { text: 'For the comments: open Credentials, Create credentials, API key. Restrict it to the YouTube Data API v3, and copy it into the box.', link: { label: 'Credentials', url: 'https://console.cloud.google.com/apis/credentials' } },
    { text: 'Press Save, then "Sign in with YouTube", and choose the channel. For an app of your own Google shows a warning that it isn\'t verified: press Advanced and go on.' },
    { text: 'The video files themselves come from Google Takeout: the row "Google Takeout" shows how.' },
  ],

  async test(ctx) {
    const found = await channels(ctx);
    if (ctx.field('apiKey')) await withKey(ctx).json('/commentThreads', { query: { part: 'id', allThreadsRelatedToChannelId: found[0].id, maxResults: 1 } });
    return { ok: true, message: `Works. Found ${found.map((c) => `"${c.snippet.title}"`).join(', ')}.${ctx.field('apiKey') ? ' Comments are copied from public videos only: Google gives those on unlisted and private ones to no API key.' : ' Comments aren\'t copied, because there is no API key.'}`, found: found.map((c) => c.snippet.title) };
  },

  async *pull(ctx, cursor) {
    const all = await channels(ctx);
    yield* careful(ctx, cursor, {
      probe: () => channels(ctx),
      walk: (care, at) => walkMany(ctx, at, all.flatMap((c) => [videos(ctx, c, care), ...(ctx.field('apiKey') ? [comments(ctx, c, care)] : [])])),
      // A video whose preview picture, or a comment whose picture couldn't be had.
      again: async (id, care) => {
        const [channel, video, comment] = id.split(' ');
        if (comment) {
          const owner = all.find((x) => x.id === channel);
          const found = owner && ctx.field('apiKey') ? (await withKey(ctx).json<Page<Comment>>('/comments', { query: { part: 'snippet', id: comment, textFormat: 'plainText' } })).items?.[0] : undefined;
          if (!owner || !found) throw new Problem('gone', 'YouTube doesn\'t have this comment any more.');
          return commentItem(ctx, owner, found, video, care);
        }
        const c = all.find((x) => x.id === channel);
        const v = c && (await fullVideos(signedIn(ctx), [video]))[0];
        if (!v) throw new Problem('gone', 'YouTube doesn\'t have this video any more.');
        return videoItem(ctx, c, v, care);
      },
    });
  },
});
export default connector;

/** The number of the channel is the account: its title can change. */
async function videoItem(ctx: Ctx, channel: Channel, v: Video, care: Care): Promise<Captured> {
  const id = { account: channel.id, sourceId: v.id };
  const picture = Object.values(v.snippet.thumbnails ?? {}).sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
  return {
    ...id,
    version: videoVersion(v),
    kind: (await ctx.known(id)) ? 'edit' : 'post',
    sender: { name: channel.snippet.title, address: channel.id },
    sentAt: v.snippet.publishedAt,
    direction: 'out',
    conversation: { id: v.id, name: v.snippet.title },
    title: v.snippet.title,
    text: v.snippet.description ?? '',
    original: { name: 'video.json', type: 'application/json', data: JSON.stringify(v) },
    attachments: picture ? [care.file(`${channel.id} ${v.id}`, 'preview.jpg', 'image/jpeg', () => ctx.http.stream(picture.url))] : [],
    extra: { address: `https://www.youtube.com/watch?v=${v.id}`, ...(v.status?.privacyStatus ? { shown: v.status.privacyStatus } : {}), ...(v.contentDetails?.duration ? { length: v.contentDetails.duration } : {}) },
  };
}
const videoVersion = (v: Video): string => versionOf({ title: v.snippet.title, description: v.snippet.description ?? '', tags: v.snippet.tags ?? [], shown: v.status?.privacyStatus });

/** The whole list each time: there is no other way to see a changed title, and 50 videos cost one of 10,000 units a day. */
function videos(ctx: Ctx, channel: Channel, care: Care): Stream {
  const http = signedIn(ctx);
  return {
    key: `v ${channel.id}`,
    name: channel.snippet.title,
    async *walk(cursor, older) {
      type Place = { run?: { page?: string }; old?: { page?: string; begun: true } };
      const s: Place = cursor ? (structuredClone(cursor) as unknown as Place) : { old: { begun: true } };
      if (cursor && !older && !s.old) s.run ??= {};
      const page = pagesOf<{ contentDetails: { videoId: string } }>(http, '/playlistItems', { part: 'contentDetails', playlistId: channel.contentDetails.relatedPlaylists.uploads, maxResults: 50 });
      for (let at = s.run ?? s.old; at; at = s.run ?? s.old) {
        const list = await page(at.page);
        for (const v of await fullVideos(http, (list.items ?? []).map((i) => i.contentDetails.videoId))) {
          if (ctx.since && Date.parse(v.snippet.publishedAt) < Date.parse(ctx.since)) continue;
          if (!(await ctx.known({ account: channel.id, sourceId: v.id, version: videoVersion(v) }))) yield await videoItem(ctx, channel, v, care);
        }
        const next = list.nextPageToken ? { page: list.nextPageToken } : undefined;
        if (s.run) s.run = next;
        else s.old = next && { ...next, begun: true };
        yield { cursor: structuredClone(s) as unknown as Json, ...(next ? {} : { done: true }) } satisfies Cursor;
      }
    },
  };
}

const commentWords = (c: Comment): string => c.snippet.textOriginal ?? c.snippet.textDisplay ?? '';
/** The address of a picture is another one at each look, so only that there is one counts. */
const commentVersion = (c: Comment): string => versionOf({ text: commentWords(c), ...(c.snippet.imageUrl ? { picture: true } : {}) });

async function commentItem(ctx: Ctx, channel: Channel, c: Comment, videoId: string, care: Care): Promise<Captured> {
  const id = { account: channel.id, sourceId: `comment ${c.id}` };
  const picture = c.snippet.imageUrl;
  const own = c.snippet.authorChannelId?.value === channel.id;
  // YouTube doesn't say if it is a photo or an animated GIF. A viewer shows both, whatever the type says.
  const [ending, type] = picture && /\.gif(\?|$)/i.test(picture) ? ['gif', 'image/gif'] : ['jpg', 'image/jpeg'];
  return {
    ...id,
    version: commentVersion(c),
    kind: (await ctx.known(id)) ? 'edit' : 'post',
    sender: { ...(c.snippet.authorDisplayName ? { name: c.snippet.authorDisplayName } : {}), ...(c.snippet.authorChannelId?.value ? { address: c.snippet.authorChannelId.value } : {}) },
    recipients: own ? [] : [{ name: channel.snippet.title, address: channel.id }],
    sentAt: c.snippet.publishedAt,
    direction: own ? 'out' : 'in',
    conversation: { id: videoId },
    title: 'Comment',
    text: commentWords(c),
    original: { name: 'comment.json', type: 'application/json', data: JSON.stringify(c) },
    ...(picture ? { attachments: [care.file(`${channel.id} ${videoId} ${c.id}`, `picture.${ending}`, type, () => ctx.http.stream(picture))] } : {}),
    extra: { address: `https://www.youtube.com/watch?v=${videoId}&lc=${c.id}`, ...(c.snippet.parentId ? { answerTo: c.snippet.parentId } : {}) },
  };
}

function comments(ctx: Ctx, channel: Channel, care: Care): Stream {
  const http = withKey(ctx);
  const toItem = async (c: Comment, videoId: string): Promise<Captured | undefined> => {
    if (ctx.since && Date.parse(c.snippet.publishedAt) < Date.parse(ctx.since)) return undefined;
    if (await ctx.known({ account: channel.id, sourceId: `comment ${c.id}`, version: commentVersion(c) })) return undefined;
    return commentItem(ctx, channel, c, videoId, care);
  };
  async function* thread(t: Thread): AsyncGenerator<Captured> {
    const videoId = t.snippet.videoId ?? t.snippet.topLevelComment.snippet.videoId ?? '';
    let answers = t.replies?.comments ?? [];
    if ((t.snippet.totalReplyCount ?? 0) > answers.length) {
      const all: Comment[] = [];
      try {
        for (let next: string | undefined = ''; next !== undefined; ) {
          const r: Page<Comment> = await http.json<Page<Comment>>('/comments', { query: { part: 'snippet', parentId: t.id, textFormat: 'plainText', maxResults: 100, pageToken: next || undefined } });
          all.push(...(r.items ?? []));
          next = r.nextPageToken;
        }
        answers = all;
      } catch (err) {
        // The comment was deleted since the list was read. What the list gave is kept.
        if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
      }
    }
    for (const c of [t.snippet.topLevelComment, ...answers]) {
      const item = await toItem(c, videoId);
      if (item) yield item;
    }
  }
  return {
    key: `c ${channel.id}`,
    name: `Comments on ${channel.snippet.title}`,
    async *walk(cursor, older) {
      type Place = { from: string; full: string; run?: { to: string; page?: string }; old?: { page?: string; begun: true } };
      const now = ctx.now().toISOString();
      const s: Place = cursor ? (structuredClone(cursor) as unknown as Place) : { from: now, full: now, old: { begun: true } };
      const place = (): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(s.run || s.old ? {} : { done: true }) });
      const get = pagesOf<Thread>(http, '/commentThreads', { part: 'snippet,replies', allThreadsRelatedToChannelId: channel.id, order: 'time', textFormat: 'plainText', maxResults: 100 });
      if (cursor && !older) {
        if (!s.old && Date.parse(now) - Date.parse(s.full) > ALL_AGAIN) {
          s.old = { begun: true };
          s.full = now;
        }
        for (s.run ??= { to: now }; s.run; ) {
          const r: Page<Thread> = await get(s.run.page);
          for (const t of r.items ?? []) yield* thread(t);
          const oldest = r.items?.at(-1)?.snippet.topLevelComment.snippet.publishedAt;
          if (r.nextPageToken && oldest && Date.parse(oldest) > Date.parse(s.from) - 2 * DAY) s.run.page = r.nextPageToken;
          else {
            s.from = s.run.to;
            s.run = undefined;
          }
          yield place();
        }
      }
      while (s.old) {
        const r = await get(s.old.page);
        for (const t of r.items ?? []) yield* thread(t);
        s.old = r.nextPageToken ? { page: r.nextPageToken, begun: true } : undefined;
        yield place();
      }
    },
  };
}
