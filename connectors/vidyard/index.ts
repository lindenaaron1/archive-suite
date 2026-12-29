/** Videos of a Vidyard account with their files and the words of their captions. */
import { defineConnector, Problem, type Captured, type Ctx } from '../../core/contract.js';
import { sha256, versionOf } from '../../core/ids.js';
import { careful, isGeneral, type Care } from '../../core/careful/care.js';
import { sweep } from '../../core/careful/sweep.js';
import { spokenWords } from '../_shared/vtt.js';
import { oneFile } from '../_shared/calls.js';

/** Times are seconds since 1970. */
interface Video {
  readonly id: number;
  readonly uuid?: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly notes?: string | null;
  readonly status?: string;
  readonly created_at?: number;
  readonly updated_at?: number;
  /** Addresses that may hold a key. They aren't kept. */
  readonly upload_url?: string;
  readonly webhook_url?: string;
}
interface Caption {
  readonly id: number;
  readonly language?: string;
  readonly formatted_language_name?: string;
  readonly status?: string | null;
  readonly created_at?: number;
  readonly updated_at?: number;
}
interface Organization {
  readonly id: number;
  readonly account_id?: number | null;
  /** The folder above it. */
  readonly parent_id?: number | null;
  readonly name?: string;
}

const API = 'https://api.vidyard.com/dashboard/v1';
const PAGE = 100;
const DAY = 86_400_000;
/** What isn't there yet for a new video is looked for so long. */
const YOUNG = 7;

const time = (seconds: number | undefined): string | undefined => (seconds ? new Date(seconds * 1000).toISOString() : undefined);

function connect(ctx: Ctx) {
  const auth_token = ctx.field('token').trim();
  const http = ctx.http.with({
    base: API,
    explain: ({ status }) => (status === 403 ? new Problem('permission', 'Vidyard doesn\'t allow this. Make the API token as an administrator who can see all folders.', { status }) : undefined),
  });
  return <T>(path: string, query: Record<string, string | number | boolean> = {}): Promise<T> => http.json<T>(path, { query: { ...query, auth_token } });
}
type Get = ReturnType<typeof connect>;

const videoPage = (get: Get, page: number) => get<{ videos?: readonly Video[]; summary?: { count?: number; per_page?: number } }>('/videos', { order_by: 'updated_at', direction: 'desc', include_descendants: true, per_page: PAGE, page });

export default defineConnector({
  id: 'vidyard',
  name: 'Vidyard',
  group: 'social',
  everyMinutes: 60,
  quietDays: 0,
  fields: [
    { id: 'token', label: 'API token', kind: 'secret', help: 'From step 2.' },
    { id: 'files', label: 'Copy the video files too', kind: 'yes-no', start: 'yes', optional: true },
  ],
  setup: [
    { text: 'Sign in to Vidyard as an administrator who can see all folders. Open Admin, then API Tokens.', link: { label: 'Vidyard', url: 'https://secure.vidyard.com/' } },
    { text: 'Press Change Folder and choose the top folder of the account: a token reaches only its own folder and those below it. Copy the token of the role that may see everything, such as Administrator, into the box below. This token can also change things, so give it to nobody else. The archive only reads.' },
    { text: 'Press Test.' },
  ],

  async test(ctx) {
    const get = connect(ctx);
    const { organizations = [] } = await get<{ organizations?: readonly Organization[] }>('/organizations');
    const r = await videoPage(get, 1);
    const below = organizations.length > 0 && !organizations.some((o) => o.parent_id == null);
    return { ok: true, message: below ? 'Works, but this token may belong to a folder below the top one. Then videos of other folders are missing. To copy them too, take the token of the top folder (step 2).' : 'Works. The videos can be read.', found: [...organizations.slice(0, 5).map((o) => o.name ?? 'A folder'), `${r.summary?.count ?? r.videos?.length ?? 0} videos`] };
  },

  async *pull(ctx, cursor) {
    const get = connect(ctx);
    const owner = async (): Promise<string> => {
      const { organizations = [] } = await get<{ organizations?: readonly Organization[] }>('/organizations');
      if (!organizations.length) throw new Problem('permission', 'This API token belongs to no account of Vidyard.');
      return String(Math.min(...organizations.map((o) => o.account_id ?? o.id)));
    };
    /** Is all of Vidyard down, or only this part? If all of it is, the run stops here and goes on later. */
    const up = () =>
      owner().catch((err: unknown) => {
        throw isGeneral(err) ? err : new Problem('network', 'Vidyard doesn\'t answer.', (err as Problem).more);
      });
    const alone = oneFile(ctx, owner);
    const account = await owner();
    const now = ctx.now().getTime();
    const early = (seconds: number | undefined) => Boolean(ctx.since && (seconds ?? 0) * 1000 < Date.parse(ctx.since));
    const young = (v: Video) => now - (v.created_at ?? 0) * 1000 < YOUNG * DAY;
    const place = (v: Video) => ({ id: String(v.id), ...(v.name ? { name: v.name } : {}) });

    const toPost = ({ upload_url: _from, webhook_url: _to, ...v }: Video): Captured => ({
      account,
      sourceId: `video ${v.id}`,
      kind: 'post',
      version: versionOf({ name: v.name, description: v.description ?? '', notes: v.notes ?? '' }),
      sentAt: time(v.created_at),
      conversation: place(v),
      direction: 'out',
      title: v.name,
      text: [v.description, v.notes && `Notes: ${v.notes}`].filter(Boolean).join('\n\n'),
      original: { name: 'video.json', type: 'application/json', data: JSON.stringify(v) },
      extra: { ...(v.uuid ? { uuid: v.uuid } : {}) },
    });

    /** The file is an item of its own, so that a new title doesn't fetch it again. */
    async function toFile(v: Video, care: Care, again = false): Promise<Captured | undefined> {
      const id = `file ${v.id}`;
      const { urls } = await get<{ urls?: { hd?: string; sd?: string } }>(`/videos/${v.id}/files`);
      const link = (urls?.hd || urls?.sd)?.replace(/^\/\//, 'https://');
      if (!link) {
        if (young(v)) care.later(id, YOUNG);
        return undefined;
      }
      const base = { account, sourceId: `video file ${v.id}`, version: sha256(new URL(link).pathname).slice(0, 16) };
      if (!again && (await ctx.known(base))) return undefined;
      return {
        ...base,
        kind: 'recording',
        sentAt: time(v.created_at),
        conversation: place(v),
        direction: 'out',
        title: v.name,
        text: '',
        original: { name: 'file.json', type: 'application/json', data: JSON.stringify({ id: v.id, uuid: v.uuid, quality: urls?.hd ? 'hd' : 'sd' }) },
        // The link itself is the key; the token stays here.
        attachments: [care.file(id, 'video.mp4', 'video/mp4', () => alone(() => ctx.http.stream(link)))],
        extra: { type: 'Video file' },
      };
    }

    /** One that can't be had doesn't hold up the others: its trouble is thrown at the end. */
    async function* captions(v: Video, care: Care): AsyncGenerator<Captured> {
      let open = 0;
      let trouble: unknown;
      const list = await get<readonly Caption[] | undefined>(`/videos/${v.id}/captions`);
      for (const c of list ?? []) {
        if (c.status === 'error') continue;
        if (!['complete', 'published', undefined, null].includes(c.status)) {
          open += 1;
          continue;
        }
        if (early(c.updated_at ?? c.created_at)) continue;
        const base = { account, sourceId: `captions ${c.id} ${c.language ?? ''}`.trim(), version: String(c.updated_at ?? c.created_at ?? 'first') };
        if (await ctx.known(base)) continue;
        let words: string | undefined;
        try {
          words = (await alone(() => get<{ content?: string }>(`/captions/${c.id}/content`))).content;
        } catch (err) {
          if (!(err instanceof Problem) || isGeneral(err)) throw err;
          if (err.kind !== 'gone') {
            trouble ??= err;
            continue;
          }
        }
        if (words === undefined) {
          open += 1;
          continue;
        }
        const { id, language, status, created_at, updated_at } = c;
        yield {
          ...base,
          kind: 'file',
          sentAt: time(c.updated_at ?? c.created_at),
          conversation: place(v),
          direction: 'out',
          title: `Words of ${v.name ?? 'a video'}${c.formatted_language_name ? `, ${c.formatted_language_name}` : ''}`,
          text: spokenWords(words),
          original: { name: 'captions.json', type: 'application/json', data: JSON.stringify({ id, video: v.id, language, status, created_at, updated_at }) },
          attachments: [{ name: 'captions.vtt', type: 'text/vtt', data: Buffer.from(words) }],
          extra: { type: 'Captions' },
        };
      }
      // Captions are often made some time after the video.
      if (open || (!list?.length && young(v))) care.later(`captions ${v.id}`, YOUNG);
      // Others that came in this try don't take it off the list.
      if (open) care.notYet(`captions ${v.id}`, new Problem('gone', 'Vidyard is still working on these captions.'));
      if (trouble) throw trouble;
    }

    async function* one(item: Promise<Captured | undefined>): AsyncGenerator<Captured> {
      const x = await item;
      if (x) yield x;
    }

    async function* video(v: Video, care: Care): AsyncGenerator<Captured> {
      const old = early(v.updated_at ?? v.created_at);
      if (!old) yield toPost(v);
      const parts = [
        ...(old || ctx.field('files') === 'no' ? [] : [{ id: `file ${v.id}`, name: `File of the video ${v.name || v.id}`, get: () => one(toFile(v, care)) }]),
        { id: `captions ${v.id}`, name: `Captions of the video ${v.name || v.id}`, get: () => captions(v, care) },
      ];
      for (const part of parts) {
        try {
          yield* part.get();
          care.works(part.id);
        } catch (err) {
          const p = await care.own(err);
          if (p.kind === 'service') await up();
          if (p.kind !== 'gone') await care.miss(part.id, part.name, err);
          else if (young(v)) care.later(part.id, YOUNG);
        }
      }
    }

    yield* careful(ctx, cursor, {
      probe: up,
      walk: (care, at) =>
        sweep<Video>(ctx, care, at, {
          one: 'A video',
          async page(next) {
            const page = Number(next ?? 1);
            const r = await videoPage(get, page);
            const more = Boolean(r.videos?.length) && page * (r.summary?.per_page ?? PAGE) < (r.summary?.count ?? Infinity);
            return { items: r.videos ?? [], next: more ? String(page + 1) : undefined };
          },
          id: (v) => String(v.id),
          // Vidyard doesn't say if new captions change the time of the video, so each one is also looked at every week.
          mark: (v) => [v.updated_at, v.status, Math.floor(now / (7 * DAY))],
          each: (v) => video(v, care),
          async left(id) {
            try {
              await get(`/videos/${id}`);
              return undefined;
            } catch (err) {
              if (!(err instanceof Problem) || err.kind !== 'gone') {
                if (err instanceof Problem && err.kind === 'service') await up();
                await care.only(id, 'A video', err);
                return undefined;
              }
            }
            const base = { account, sourceId: `video ${id}` };
            return (await ctx.known(base)) ? { ...base, kind: 'deletion', version: `deleted ${ctx.now().toISOString().slice(0, 10)}`, sentAt: ctx.now().toISOString(), original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify({ id: Number(id), deleted: true }) } } : undefined;
          },
        }),
      async *again(id, care) {
        const [what, video] = id.split(' ');
        const r = await get<Video & { video?: Video }>(`/videos/${video}`);
        const v = r.video ?? r;
        if (what === 'file') {
          const item = await toFile(v, care, true);
          if (item) yield item;
        } else yield* captions(v, care);
      },
    });
  },
});
