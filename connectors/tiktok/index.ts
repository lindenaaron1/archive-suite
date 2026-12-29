/** The public videos of a person's own TikTok profile: words, preview picture and address (Display API). */
import { defineConnector, Problem, type Captured, type Ctx, type SignIn } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import { accessToken } from '../../core/oauth.js';
import { careful, type Care } from '../../core/careful/care.js';
import { sweep } from '../../core/careful/sweep.js';
import { oneFile } from '../_shared/calls.js';

interface Video {
  readonly id: string;
  /** Seconds since 1970. */
  readonly create_time?: number;
  readonly title?: string;
  readonly video_description?: string;
  readonly duration?: number;
  readonly cover_image_url?: string;
  readonly share_url?: string;
  readonly is_aigc?: boolean;
}
interface User {
  readonly open_id: string;
  readonly display_name?: string;
}

const API = 'https://open.tiktokapis.com/v2';
const PAGE = 20;
const FIELDS = 'id,create_time,title,video_description,duration,height,width,cover_image_url,share_url,embed_link,is_aigc';

/** TikTok calls the number of the app "client_key", at the sign-in page and at the token address. */
const signIn: SignIn = {
  authorizeUrl: 'https://www.tiktok.com/v2/auth/authorize/',
  tokenUrl: `${API}/oauth/token/`,
  scopes: ['user.info.basic', 'video.list'],
  scopeSeparator: ',',
  clientId: 'clientKey',
  clientSecret: 'clientSecret',
  clientIdName: 'client_key',
  proofKey: false,
};

const connect = (ctx: Ctx): Http =>
  ctx.http.with({
    base: API,
    auth: accessToken(ctx, { signIn, name: 'TikTok' }),
    explain: ({ status, json }) => {
      const code = String((json?.error as { code?: string } | undefined)?.code ?? 'ok');
      if (code === 'ok') return undefined;
      const more = { status, code: code.slice(0, 60) };
      if (code === 'access_token_invalid') return new Problem('key', 'The sign-in at TikTok has ended. Sign in again on this connection.', more);
      if (/^scope_/.test(code)) return new Problem('permission', 'The app at TikTok is missing a right. It needs user.info.basic and video.list, and the person who signs in has to allow both.', more);
      if (code === 'rate_limit_exceeded') return new Problem('limit', 'TikTok asks for a pause.', { ...more, retryAt: new Date(ctx.now().getTime() + 60_000) });
      return status < 400 ? new Problem('service', `TikTok answered with a fault (${code.slice(0, 60)}).`, more) : undefined;
    },
  });

async function profile(http: Http): Promise<User> {
  const user = (await http.json<{ data?: { user?: User } }>('/user/info/', { query: { fields: 'open_id,display_name' } })).data?.user;
  if (!user?.open_id) throw new Problem('format', 'TikTok didn\'t name the profile.');
  return user;
}

const videoPage = async (http: Http, cursor?: string) => (await http.json<{ data?: { videos?: readonly Video[]; cursor?: number; has_more?: boolean } }>('/video/list/', { query: { fields: FIELDS }, json: { max_count: PAGE, ...(cursor ? { cursor: Number(cursor) } : {}) } })).data ?? {};

export default defineConnector({
  id: 'tiktok',
  name: 'TikTok',
  group: 'social',
  everyMinutes: 60,
  quietDays: 0,
  signIn,
  fields: [
    { id: 'clientKey', label: 'Client key', kind: 'text', help: 'From step 4.' },
    { id: 'clientSecret', label: 'Client secret', kind: 'secret', help: 'From step 4.' },
  ],
  setup: [
    { text: 'Sign in to TikTok for Developers with your TikTok account and open Manage apps.', link: { label: 'Your apps', url: 'https://developers.tiktok.com/apps/' } },
    { text: 'Press Connect an app and name it Archive. TikTok looks at an app before it may be used by everybody. Its test mode, the sandbox, needs no such look and is enough for your own videos: switch the app to Sandbox and press Create Sandbox. Add the products Login Kit and Display API, and the scopes user.info.basic and video.list. Under Login Kit, Web, enter the address below as the redirect URI. Press Apply changes.', copy: 'return-address' },
    { text: 'Open Sandbox settings, Target users, Add account, and sign in with the TikTok account whose videos are to be copied. It can take an hour until TikTok shows it.' },
    { text: 'Copy the client key and the client secret of the sandbox into the boxes below.' },
    { text: 'Press "Sign in with TikTok" and allow both rights. Then press Test.' },
  ],

  async test(ctx) {
    const http = connect(ctx);
    const me = await profile(http);
    const r = await videoPage(http);
    return { ok: true, message: `Works with the profile ${me.display_name ?? 'of this person'}.`, found: [`${r.has_more ? 'More than ' : ''}${r.videos?.length ?? 0} public videos`] };
  },

  async *pull(ctx, cursor) {
    const http = connect(ctx);
    const me = await profile(http);
    const alone = oneFile(ctx, () => profile(http));
    const account = me.open_id;
    const byNumber = async (id: string): Promise<Video | undefined> =>
      (await http.json<{ data?: { videos?: readonly Video[] } }>('/video/query/', { query: { fields: FIELDS }, json: { filters: { video_ids: [id] } } })).data?.videos?.find((v) => v.id === id);

    const toItem = (v: Video, care: Care): Captured => {
      const { cover_image_url: cover, ...record } = v;
      return {
        account,
        sourceId: `video ${v.id}`,
        kind: 'post',
        version: versionOf({ title: v.title ?? '', words: v.video_description ?? '' }),
        sender: { ...(me.display_name ? { name: me.display_name } : {}), address: account },
        sentAt: v.create_time ? new Date(v.create_time * 1000).toISOString() : undefined,
        direction: 'out',
        title: v.title || undefined,
        text: v.video_description || v.title || '',
        original: { name: 'video.json', type: 'application/json', data: JSON.stringify(record) },
        // The address of the picture is good for six hours. The sign-in stays here.
        attachments: cover ? [care.file(v.id, 'preview.jpg', 'image/jpeg', () => alone(() => ctx.http.stream(cover)))] : [],
        extra: { ...(v.share_url ? { address: v.share_url.split('?')[0] } : {}), ...(v.duration ? { seconds: v.duration } : {}), ...(v.is_aigc ? { madeWithAi: true } : {}) },
      };
    };

    yield* careful(ctx, cursor, {
      probe: () => profile(http),
      walk: (care, at) =>
        sweep<Video>(ctx, care, at, {
          one: 'A video',
          async page(next) {
            const r = await videoPage(http, next);
            return { items: r.videos ?? [], next: r.has_more && r.cursor && String(r.cursor) !== next ? String(r.cursor) : undefined };
          },
          id: (v) => v.id,
          mark: (v) => [v.title, v.video_description],
          each: async (v) => (ctx.since && (v.create_time ?? 0) * 1000 < Date.parse(ctx.since) ? [] : [toItem(v, care)]),
          async left(id) {
            const base = { account, sourceId: `video ${id}` };
            if (await byNumber(id)) return undefined;
            return (await ctx.known(base))
              ? { ...base, kind: 'deletion', version: `deleted ${ctx.now().toISOString().slice(0, 10)}`, sentAt: ctx.now().toISOString(), text: 'Deleted, or no longer public.', original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify({ id, deletedOrNoLongerPublic: true }) } }
              : undefined;
          },
        }),
      async again(id, care) {
        const v = await byNumber(id);
        if (!v) throw new Problem('gone', 'This video is no longer public.');
        return toItem(v, care);
      },
    });
  },
});
