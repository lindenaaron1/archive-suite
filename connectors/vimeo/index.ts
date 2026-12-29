/** Videos of a Vimeo account with their files, comments with answers, and the words of captions. */
import { defineConnector, Problem, type Captured, type Ctx } from '../../core/contract.js';
import { TOO_LARGE, type Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import { careful, isGeneral, type Care } from '../../core/careful/care.js';
import { sweep } from '../../core/careful/sweep.js';
import { spokenWords } from '../_shared/vtt.js';
import { oneFile } from '../_shared/calls.js';

interface User {
  readonly uri?: string;
  readonly name?: string;
  readonly link?: string;
}
interface Total {
  readonly total?: number;
}
interface Download {
  readonly quality?: string;
  readonly rendition?: string;
  readonly type?: string;
  readonly size?: number;
  readonly link?: string;
}
interface Video {
  readonly uri: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly link?: string;
  readonly created_time?: string;
  readonly modified_time?: string;
  readonly release_time?: string;
  readonly duration?: number;
  readonly status?: string;
  readonly type?: string;
  readonly is_cold_storage?: boolean;
  readonly privacy?: { readonly view?: string };
  readonly user?: User;
  readonly uploader?: User;
  readonly download?: readonly Download[];
  readonly metadata?: { readonly connections?: { readonly comments?: Total | null; readonly texttracks?: Total | null; readonly versions?: { readonly current_uri?: string } | null } };
}
interface Comment {
  readonly uri: string;
  readonly text?: string;
  readonly link?: string;
  readonly created_on: string;
  readonly last_edited_on?: string | null;
  readonly deleted_on?: string | null;
  readonly user?: User;
  readonly metadata?: { readonly connections?: { readonly user?: User | null; readonly guest_user?: User | null; readonly replies?: Total | null } };
}
interface TextTrack {
  readonly id?: string | number;
  readonly uri: string;
  readonly name?: string;
  readonly language?: string;
  readonly display_language?: string;
  readonly type?: string;
  readonly created_on?: string;
  readonly modified_on?: string;
  readonly link?: string;
  readonly download_links?: { readonly vtt?: string } | null;
}
interface List<T> {
  readonly total?: number;
  readonly data?: readonly T[];
  readonly paging?: { readonly next?: string | null };
}

const PAGE = 50;
const DAY = 86_400_000;
/** Without this Vimeo sends much more, also the password of a protected video. */
const FIELDS = [
  'uri,name,description,link,created_time,modified_time,release_time,duration,status,type,is_cold_storage,privacy.view',
  'user.uri,user.name,user.link,uploader.uri,uploader.name,uploader.link,download',
  'metadata.connections.comments.total,metadata.connections.texttracks.total,metadata.connections.versions.current_uri',
].join(',');

const number = (uri: string): string => uri.replace(/\/+$/, '').split('/').at(-1)!.split(':')[0];
const videoId = (v: Video): string => /\/videos\/(\d+)/.exec(v.uri)?.[1] ?? number(v.uri);

const connect = (ctx: Ctx): Http =>
  ctx.http.with({
    base: 'https://api.vimeo.com',
    auth: { bearer: ctx.field('token').trim() },
    headers: { accept: 'application/vnd.vimeo.*+json;version=3.4' },
    explain: ({ status, headers }) => {
      if (status === 403) return new Problem('permission', 'Vimeo doesn\'t allow this. The access token needs the scopes Private and Video Files.', { status });
      const reset = Date.parse(headers.get('x-ratelimit-reset') ?? '');
      return status === 429 && !headers.has('retry-after') && reset > ctx.now().getTime() ? new Problem('limit', 'Vimeo asks for a pause.', { status, retryAt: new Date(reset + 1000) }) : undefined;
    },
  });

const videoPage = (http: Http, page: number) => http.json<List<Video>>('/me/videos', { query: { sort: 'modified_time', direction: 'desc', per_page: PAGE, page, fields: FIELDS } });

/** The file as it was uploaded, or else the largest. */
const bestFile = (v: Video): Download | undefined => [...(v.download ?? [])].filter((d) => d.link).sort((a, b) => Number(b.quality === 'source') - Number(a.quality === 'source') || (b.size ?? 0) - (a.size ?? 0))[0];

async function all<T>(http: Http, path: string, query: Record<string, string | number> = {}): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; page++) {
    const r = await http.json<List<T>>(path, { query: { ...query, per_page: 100, page } });
    out.push(...(r.data ?? []));
    if (!r.paging?.next || !r.data?.length) return out;
  }
}

export default defineConnector({
  id: 'vimeo',
  name: 'Vimeo',
  group: 'social',
  everyMinutes: 60,
  quietDays: 0,
  fields: [
    { id: 'token', label: 'Access token', kind: 'secret', help: 'From step 3. Vimeo shows it only once.' },
    { id: 'files', label: 'Copy the video files too', kind: 'yes-no', start: 'yes', optional: true, help: 'The file as it was uploaded, if Vimeo still has it, or else the best one Vimeo made. Vimeo deletes the uploaded file unless "Keep source video files" is ticked in your Account Settings, under Videos. Tick it for the videos to come.' },
    { id: 'largest', label: 'Largest video file in MB', kind: 'number', start: '2000', optional: true, help: 'Larger ones are only noted.' },
  ],
  setup: [
    { text: 'Sign in to Vimeo as the owner of the account and open your apps.', link: { label: 'Vimeo apps', url: 'https://developer.vimeo.com/apps' } },
    { text: 'Press Create an app. Name: Archive. Say that nobody but you will use it, and open the app.' },
    { text: 'Under Generate an access token choose "Authenticated (you)", and tick the scopes Private and Video Files. Public is ticked already. Leave all others off. Press Generate, and copy the token into the box below.' },
    { text: 'Press Test.' },
  ],

  async test(ctx) {
    const http = connect(ctx);
    const me = await http.json<User>('/me', { query: { fields: 'uri,name' } });
    const r = await videoPage(http, 1);
    const without = Boolean(r.data?.length) && ctx.field('files') !== 'no' && !r.data!.some((v) => v.download?.length);
    return { ok: true, message: `Works with the account of ${me.name ?? 'this person'}.`, found: [`${r.total ?? r.data?.length ?? 0} videos`, ...(without ? ['Vimeo gives no video files. Either the token has no scope Video Files, or the plan is a smaller one than Professional. Everything else is copied.'] : [])] };
  },

  async *pull(ctx, cursor) {
    const http = connect(ctx);
    const me = () => http.json<User>('/me', { query: { fields: 'uri,name' } });
    /** Is all of Vimeo down, or only this part? If all of it is, the run stops here and goes on later. */
    const up = () =>
      me().catch((err: unknown) => {
        throw isGeneral(err) ? err : new Problem('network', 'Vimeo doesn\'t answer.', (err as Problem).more);
      });
    const alone = oneFile(ctx, me);
    const own = (await me()).uri ?? '';
    const account = number(own);
    const largest = (Number(ctx.field('largest')) || 2000) * 1024 * 1024;
    const files = ctx.field('files') !== 'no';
    const early = (time: string | undefined | null) => Boolean(ctx.since && time && Date.parse(time) < Date.parse(ctx.since));
    const person = (u?: User | null) => ({ ...(u?.name ? { name: u.name } : {}), ...(u?.link ? { address: u.link } : {}) });
    const place = (v: Video) => ({ id: videoId(v), ...(v.name ? { name: v.name } : {}) });
    const one = (id: string) => http.json<Video>(`/videos/${encodeURIComponent(id)}`, { query: { fields: FIELDS } });

    const toPost = (v: Video): Captured => {
      const { download: _links, ...record } = v;
      return {
        account,
        sourceId: `video ${videoId(v)}`,
        kind: 'post',
        version: versionOf({ name: v.name, description: v.description ?? '', view: v.privacy?.view }),
        sender: person(v.uploader ?? v.user),
        sentAt: v.release_time ?? v.created_time,
        conversation: place(v),
        direction: 'out',
        title: v.name,
        text: v.description ?? '',
        original: { name: 'video.json', type: 'application/json', data: JSON.stringify(record) },
        extra: { ...(v.link ? { address: v.link } : {}), ...(v.duration ? { seconds: v.duration } : {}), ...(v.privacy?.view ? { visibleFor: v.privacy.view } : {}) },
      };
    };

    /** The video file is an item of its own, so that a new title doesn't fetch it again. */
    async function toFile(v: Video, care: Care, again = false): Promise<Captured | undefined> {
      const id = videoId(v);
      const base = { account, sourceId: `video file ${id}`, version: v.metadata?.connections?.versions?.current_uri ?? 'first' };
      if (!again && (await ctx.known(base))) return undefined;
      if (v.status && v.status !== 'available') {
        if (!/failed|error|quota/.test(v.status)) care.later(`file ${id}`, 7);
        return undefined;
      }
      const d = bestFile(v);
      if (!d && !v.is_cold_storage) return undefined;
      const open = async () => {
        if ((d!.size ?? 0) > largest) throw new Problem('format', `This file is larger than the limit of ${Math.round(largest / 1024 / 1024)} MB of this connection.`, { code: TOO_LARGE });
        // The link itself is the key; the token stays here.
        return alone(() => ctx.http.stream(d!.link!));
      };

      const ending = d?.type === 'video/quicktime' ? 'mov' : (/^video\/(mp4|webm|ogg)/.exec(d?.type ?? '')?.[1] ?? 'mp4');
      return {
        ...base,
        kind: 'recording',
        sender: person(v.uploader ?? v.user),
        sentAt: v.created_time,
        conversation: place(v),
        direction: 'out',
        title: v.name,
        text: '',
        original: { name: 'file.json', type: 'application/json', data: JSON.stringify({ uri: v.uri, quality: d?.quality, rendition: d?.rendition, size: d?.size }) },
        attachments: d ? [care.file(`file ${id}`, `video.${ending}`, d.type, open, d.size)] : [],
        extra: { type: 'Video file', ...(d ? {} : { withoutFile: 'Vimeo has put this video into cold storage, and gives no file.' }) },
      };
    }

    async function toTrack(v: Pick<Video, 'uri' | 'name'>, t: TextTrack, care: Care): Promise<Captured> {
      const id = `track ${videoId(v as Video)} ${number(t.uri)}`;
      const link = t.download_links?.vtt ?? t.link;
      const get = async () => {
        if (!link) throw new Problem('gone', 'Vimeo gives no file for these captions.');
        return alone(() => ctx.http.bytes(link));
      };
      let have: Uint8Array | undefined;
      try {
        have = await get();
      } catch (err) {
        if (isGeneral(err)) throw err;
      }
      return {
        account,
        sourceId: id,
        kind: 'file',
        version: versionOf({ name: t.name, language: t.language, changed: t.modified_on ?? t.created_on }),
        sentAt: t.modified_on ?? t.created_on,
        conversation: place(v as Video),
        direction: 'out',
        title: `Words of ${v.name ?? 'a video'}${t.display_language ?? t.language ? ` (${t.display_language ?? t.language})` : ''}`,
        text: have ? spokenWords(Buffer.from(have).toString('utf8')) : '',
        original: { name: 'captions.json', type: 'application/json', data: JSON.stringify({ uri: t.uri, name: t.name, language: t.language, type: t.type, created_on: t.created_on, modified_on: t.modified_on }) },
        attachments: [care.file(id, 'captions.vtt', 'text/vtt', async () => have ?? get())],
        extra: { type: 'Captions' },
      };
    }

    async function tracks(v: Pick<Video, 'uri' | 'name'>, care: Care): Promise<Captured[]> {
      const out: Captured[] = [];
      for (const t of await all<TextTrack>(http, `/videos/${encodeURIComponent(videoId(v as Video))}/texttracks`)) {
        if (early(t.modified_on ?? t.created_on)) continue;
        const known = { account, sourceId: `track ${videoId(v as Video)} ${number(t.uri)}`, version: versionOf({ name: t.name, language: t.language, changed: t.modified_on ?? t.created_on }) };
        if (!(await ctx.known(known))) out.push(await toTrack(v, t, care));
      }
      return out;
    }

    async function comments(v: Pick<Video, 'uri' | 'name'>): Promise<Captured[]> {
      const out: Captured[] = [];
      const add = async (c: Comment, answers?: string) => {
        const { user: _old, ...record } = c;
        const by = c.metadata?.connections?.user ?? c.metadata?.connections?.guest_user ?? c.user;
        const base = { account, sourceId: `comment ${number(c.uri)}`, conversation: place(v as Video), sender: person(by), direction: by?.uri === own ? ('out' as const) : ('in' as const), original: { name: 'comment.json', type: 'application/json', data: JSON.stringify(record) } };
        if (c.deleted_on) {
          if (await ctx.known({ account, sourceId: base.sourceId })) out.push({ ...base, kind: 'deletion', version: 'deleted', sentAt: c.deleted_on });
        } else if (!early(c.created_on)) {
          out.push({ ...base, kind: 'message', version: versionOf({ text: c.text }), sentAt: c.created_on, title: `Comment on ${v.name ?? 'a video'}`, text: c.text ?? '', extra: { ...(answers ? { answerTo: answers } : {}), ...(c.last_edited_on ? { editedAt: c.last_edited_on } : {}) } });
        }
      };
      const path = `/videos/${encodeURIComponent(videoId(v as Video))}/comments`;
      for (const c of await all<Comment>(http, path, { direction: 'asc' })) {
        await add(c);
        if (c.metadata?.connections?.replies?.total) for (const r of await all<Comment>(http, `${path}/${encodeURIComponent(number(c.uri))}/replies`)) await add(r, `comment ${number(c.uri)}`);
      }
      return out;
    }

    async function* video(v: Video, care: Care): AsyncGenerator<Captured> {
      const id = videoId(v);
      if (!early(v.modified_time ?? v.created_time)) {
        yield toPost(v);
        const file = files ? await toFile(v, care) : undefined;
        if (file) yield file;
      }
      const c = v.metadata?.connections;
      for (const part of [{ id: `tracks ${id}`, name: 'Captions of a video', any: c?.texttracks?.total, get: () => tracks(v, care) }, { id: `comments ${id}`, name: 'Comments of a video', any: c?.comments?.total, get: () => comments(v) }]) {
        if (part.any === 0) continue;
        let items: Captured[] = [];
        try {
          items = await part.get();
          care.works(part.id);
        } catch (err) {
          const p = await care.own(err);
          if (p.kind === 'service') await up();
          if (p.kind !== 'gone') await care.miss(part.id, part.name, err);
        }
        yield* items;
      }
    }

    yield* careful(ctx, cursor, {
      probe: up,
      walk: (care, at) =>
        sweep<Video>(ctx, care, at, {
          one: 'A video',
          async page(next) {
            const page = Number(next ?? 1);
            let r: List<Video>;
            try {
              r = await videoPage(http, page);
            } catch (err) {
              // The list became shorter while it was read, and this page isn't there any more.
              if (page > 1 && err instanceof Problem && [400, 404].includes(err.more.status ?? 0)) return { items: [] };
              throw err;
            }
            return { items: r.data ?? [], next: r.paging?.next && r.data?.length ? String(page + 1) : undefined };
          },
          id: videoId,
          mark(v) {
            const c = v.metadata?.connections;
            const now = ctx.now().getTime();
            // The number of comments doesn't tell of an edit or an answer. Those of a new video are read each day, of others each week.
            const every = now - Date.parse(v.modified_time ?? v.created_time ?? '') < 30 * DAY ? DAY : 7 * DAY;
            return [v.modified_time, v.status, c?.texttracks?.total, c?.comments?.total, ...(c?.comments?.total === 0 ? [] : [Math.floor(now / every)])];
          },
          each: (v) => video(v, care),
          async left(id) {
            try {
              await one(id);
              return undefined;
            } catch (err) {
              if (!(err instanceof Problem) || err.kind !== 'gone') {
                if (err instanceof Problem && err.kind === 'service') await up();
                await care.only(id, 'A video', err);
                return undefined;
              }
            }
            const base = { account, sourceId: `video ${id}` };
            return (await ctx.known(base)) ? { ...base, kind: 'deletion', version: `deleted ${ctx.now().toISOString().slice(0, 10)}`, sentAt: ctx.now().toISOString(), original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify({ uri: `/videos/${id}`, deleted: true }) } } : undefined;
          },
        }),
      async again(id, care) {
        const [what, video, track] = id.split(' ');
        const v = await one(video);
        if (what === 'file') return toFile(v, care, true);
        if (what === 'comments') return comments(v);
        if (what === 'tracks') return tracks(v, care);
        const t = (await all<TextTrack>(http, `/videos/${encodeURIComponent(video)}/texttracks`)).find((x) => number(x.uri) === track);
        if (!t) throw new Problem('gone', 'These captions are gone.');
        return toTrack(v, t, care);
      },
    });
  },
});
