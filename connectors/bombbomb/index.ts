/**
 * Videos, e-mail templates and the list of e-mails of a BombBomb account. The description of the interface names every request and the parts of a
 * video, but doesn't show whole answers. So lists and times are looked for under several names, and an answer without a
 * list stops the run instead of passing for an empty one.
 */
import { defineConnector, Problem, type Captured, type Ctx, type Json } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { isoDate, sha256, versionOf } from '../../core/ids.js';
import { htmlToText, typeOfName } from '../../core/text.js';
import { careful, isGeneral, type Care } from '../../core/careful/care.js';
import { sweep } from '../../core/careful/sweep.js';
import { walkMany, type Stream } from '../../core/many.js';
import { spokenWords } from '../_shared/vtt.js';
import { oneFile } from '../_shared/calls.js';
import { partOf } from '../_shared/part.js';

type Row = Readonly<Record<string, unknown>>;

const DAY = 86_400_000;
/** What isn't there yet for a new video is looked for so long. */
const YOUNG = 7;

const isRow = (x: unknown): x is Row => typeof x === 'object' && x !== null && !Array.isArray(x);
const textOf = (x: unknown): string => (typeof x === 'string' ? x.trim() : typeof x === 'number' ? String(x) : '');
const idOf = (x: Row): string => textOf(x.id) || textOf(x.videoId) || textOf(x.emailId);

/** The list in an answer: the answer itself, or under its own name, or one step deeper. */
export function listIn(answer: unknown, name: string, depth = 0): readonly Row[] | undefined {
  if (Array.isArray(answer)) return answer.every(isRow) ? answer : undefined;
  if (!isRow(answer) || depth > 2) return undefined;
  for (const key of [name, 'items', 'data', 'results', 'rows', 'info']) {
    const list = answer[key] === undefined ? undefined : listIn(answer[key], name, depth + 1);
    if (list) return list;
  }
  return undefined;
}

const DATES = /^(uploadDate|uploadedDate|createdDate|dateCreated|createDate|createdAt|created|date)$/i;
const CHANGED = /^(name|subject|description|status|.*(modif|updated|edited).*)$/i;

/** When it was made. A time without a zone is taken as UTC. */
function madeAt(x: Row): string | undefined {
  for (const [k, v] of Object.entries(x)) {
    if (!DATES.test(k)) continue;
    const time = isoDate(typeof v === 'string' && /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(v) ? `${v.replace(' ', 'T')}Z` : v);
    if (time) return time;
  }
  return undefined;
}

/** All web addresses somewhere in the answer, with the names under which they stand. */
function addresses(x: unknown, name = '', depth = 0): Array<{ name: string; url: string }> {
  if (typeof x === 'string') return /^(https:)?\/\/\S+$/.test(x) ? [{ name, url: x.replace(/^\/\//, 'https://') }] : [];
  if (typeof x !== 'object' || x === null || depth > 4) return [];
  return Object.entries(x).flatMap(([k, v]) => addresses(v, Array.isArray(x) ? name : k, depth + 1));
}
const path = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
};
const captionsOf = (v: Row): string | undefined => addresses(v).find((a) => /\.vtt$/i.test(path(a.url)) || /transcri/i.test(a.name))?.url;
const filesOf = (v: Row): string[] => addresses(v.videoUrls ?? v.videoUrl, 'videoUrls').map((a) => a.url);
/** One file; lists of small pieces for a player are none. */
const bestFile = (v: Row): string | undefined => filesOf(v).find((u) => /\.(mp4|mov|m4v|webm)$/i.test(path(u))) ?? filesOf(v).find((u) => !/\.(m3u8|mpd|ts)$/i.test(path(u)));

const connect = (ctx: Ctx): Http =>
  ctx.http.with({
    base: 'https://api.bombbomb.com/v2',
    auth: { bearer: ctx.field('key').trim() },
    explain: ({ status }) => (status === 403 ? new Problem('permission', 'BombBomb doesn\'t allow this with your key. Your plan has to include the interface for integrations.', { status }) : undefined),
  });

async function owner(http: Http): Promise<{ id: string; name?: string; address?: string }> {
  const answer = await http.json<unknown>('/user');
  const u = isRow(answer) ? ([answer.user, answer.info, answer.data].find(isRow) ?? answer) : {};
  const id = textOf(u.id) || textOf(u.userId) || textOf(u.clientId);
  if (!id) throw new Problem('format', 'BombBomb didn\'t say to whom this key belongs.');
  const name = textOf(u.name) || [textOf(u.firstName), textOf(u.lastName)].filter(Boolean).join(' ');
  const address = textOf(u.email) || textOf(u.emailAddress);
  return { id, ...(name ? { name } : {}), ...(address ? { address: address.toLowerCase() } : {}) };
}

const LISTS = { videos: 'videos', templates: 'e-mail templates', emails: 'e-mails' } as const;
type List = keyof typeof LISTS;

/** Pages of 100, counted from 1. The end is an empty page, or the same one again. The templates come all at once. */
function pages(http: Http, what: List, query: Record<string, string | boolean>) {
  let before = '';
  return async (next: string | undefined): Promise<{ items: readonly Row[]; next?: string }> => {
    const page = Number(next ?? 1);
    const items = listIn(await http.json<unknown>(`/${what}`, { query: what === 'templates' ? query : { ...query, pageNumber: page } }), what);
    if (!items) throw new Problem('format', `BombBomb sent its list of ${LISTS[what]} in a form that the archive doesn't know.`);
    const good = items.filter((x) => idOf(x));
    if (items.length && !good.length) throw new Problem('format', 'BombBomb sent entries without a number.');
    const mark = good.map(idOf).join(' ');
    if (!good.length || mark === before) return { items: [] };
    before = mark;
    return { items: good, ...(what === 'templates' ? {} : { next: String(page + 1) }) };
  };
}
const VIDEOS = { detailed: true, includeTranscriptionLinks: true };

export default defineConnector({
  id: 'bombbomb',
  name: 'BombBomb',
  group: 'social',
  everyMinutes: 60,
  quietDays: 0,
  fields: [
    { id: 'key', label: 'API key', kind: 'secret', help: 'From step 1.' },
    { id: 'files', label: 'Copy the video files too', kind: 'yes-no', start: 'yes', optional: true },
    { id: 'emails', label: 'Copy the e-mail templates and the list of e-mails too', kind: 'yes-no', start: 'yes', optional: true },
  ],
  setup: [
    { text: 'Sign in to BombBomb and open Profile behind your name at the bottom left. At the end of that page, under "API Key for Integrations", press Copy API Key and put the key into the box below. An administrator has to allow it for others. This key can also change things and send in your name, so give it to nobody else. The archive only reads.', link: { label: 'BombBomb', url: 'https://app.bombbomb.com/' } },
    { text: 'The key opens your own videos. For a colleague, add another connection with the key of this person.' },
    { text: 'Press Test.' },
  ],

  async test(ctx) {
    const http = connect(ctx);
    const me = await owner(http);
    const videos = await pages(http, 'videos', VIDEOS)(undefined);
    const templates = ctx.field('emails') === 'no' ? undefined : await pages(http, 'templates', {})(undefined);
    return { ok: true, message: `Works with the account of ${me.name ?? me.address ?? 'this person'}.`, found: [`${videos.items.length} videos on the first page`, ...(templates ? [`${templates.items.length} e-mail templates`] : [])] };
  },

  async *pull(ctx, cursor) {
    const http = connect(ctx);
    const me = await owner(http);
    /** Is all of BombBomb down, or only this part? If all of it is, the run stops here and goes on later. */
    const up = () =>
      owner(http).catch((err: unknown) => {
        throw isGeneral(err) ? err : new Problem('network', 'BombBomb doesn\'t answer.', (err as Problem).more);
      });
    const alone = oneFile(ctx, () => owner(http));
    const account = me.id;
    const sender = { ...(me.name ? { name: me.name } : {}), ...(me.address ? { address: me.address } : {}) };
    const now = ctx.now().getTime();
    const young = (v: Row) => now - Date.parse(madeAt(v) ?? '') < YOUNG * DAY;
    const place = (v: Row) => ({ id: idOf(v), ...(textOf(v.name) ? { name: textOf(v.name) } : {}) });
    const early = (x: Row) => Boolean(ctx.since && Date.parse(madeAt(x) ?? '') < Date.parse(ctx.since));
    const mark = (x: Row) => [...Object.entries(x).filter(([k]) => CHANGED.test(k)), Math.floor(now / (7 * DAY))];

    /** What stays the same when nobody changes the video. Numbers of views and links that run out don't. */
    const lasting = (x: Row): Row => Object.fromEntries(Object.entries(x).filter(([k, v]) => !/view|play|open|click|like|watch|count|transcri/i.test(k) && !addresses(v).some((a) => new URL(a.url).search)));

    async function* video(v: Row, care: Care): AsyncGenerator<Captured> {
      const id = idOf(v);
      const base = { account, sender, sentAt: madeAt(v), conversation: place(v), direction: 'out' as const };
      if (!early(v)) {
        yield {
          ...base,
          sourceId: `video ${id}`,
          kind: 'post',
          version: versionOf({ name: textOf(v.name), description: textOf(v.description) }),
          title: textOf(v.name) || undefined,
          text: textOf(v.description),
          original: { name: 'video.json', type: 'application/json', data: JSON.stringify(lasting(v)) },
          extra: { ...(textOf(v.shortUrl) ? { address: textOf(v.shortUrl) } : {}) },
        };
      }
      for (const [name, make] of [['File', toFile], ['Words', toWords]] as const) {
        const part = `${make === toFile ? 'file' : 'words'} ${id}`;
        try {
          const item = await make(v, care);
          if (item) yield item;
          care.works(part);
        } catch (err) {
          if (err instanceof Problem && err.kind === 'service') await up();
          await care.miss(part, `${name} of the video ${textOf(v.name) || id}`, err);
        }
      }
    }

    /** The file is an item of its own, so that a new title doesn't fetch it again. */
    async function toFile(v: Row, care: Care, again = false): Promise<Captured | undefined> {
      if (ctx.field('files') === 'no' || early(v)) return undefined;
      const id = idOf(v);
      const link = bestFile(v);
      if (!link) {
        if (young(v)) care.later(`file ${id}`, YOUNG);
        return undefined;
      }
      const base = { account, sourceId: `video file ${id}`, version: sha256(path(link)).slice(0, 16) };
      if (!again && (await ctx.known(base))) return undefined;
      const ending = /\.(mp4|mov|m4v|webm)$/i.exec(path(link))?.[1].toLowerCase() ?? 'mp4';
      return {
        ...base,
        kind: 'recording',
        sender,
        sentAt: madeAt(v),
        conversation: place(v),
        direction: 'out',
        title: textOf(v.name) || undefined,
        text: '',
        original: { name: 'file.json', type: 'application/json', data: JSON.stringify({ id, name: v.name, file: path(link).split('/').at(-1) }) },
        // The link itself is the key; the other one stays here.
        attachments: [care.file(`file ${id}`, `video.${ending}`, typeOfName(`video.${ending}`), () => alone(() => ctx.http.stream(link)))],
        extra: { type: 'Video file' },
      };
    }

    async function toWords(v: Row, care: Care): Promise<Captured | undefined> {
      const id = idOf(v);
      const link = captionsOf(v);
      let vtt: string | undefined;
      try {
        vtt = link && (await alone(() => ctx.http.text(link)));
      } catch (err) {
        if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
      }
      if (!vtt || !/^\uFEFF?WEBVTT/.test(vtt)) {
        // They are made some time after the video.
        if (young(v)) care.later(`words ${id}`, YOUNG);
        return undefined;
      }
      return {
        account,
        sourceId: `words ${id}`,
        version: sha256(vtt).slice(0, 16),
        kind: 'file',
        sender,
        sentAt: madeAt(v),
        conversation: place(v),
        direction: 'out',
        title: `Words of ${textOf(v.name) || 'a video'}`,
        text: spokenWords(vtt),
        original: { name: 'words.vtt', type: 'text/vtt', data: Buffer.from(vtt) },
        extra: { type: 'Captions' },
      };
    }

    const page = (html: string) => (html ? [{ name: 'email.html', type: 'text/html', data: Buffer.from(html) }] : []);

    /** BombBomb describes a request for the content of a template, and none for that of an e-mail. */
    async function template(x: Row, care: Care): Promise<Captured[]> {
      if (early(x)) return [];
      const id = idOf(x);
      let all = x;
      let without: string | undefined;
      try {
        const answer = await http.json<unknown>(`/templates/${encodeURIComponent(id)}`);
        const found = isRow(answer) ? ([answer.template, answer.info, answer.data].find(isRow) ?? answer) : undefined;
        // The number says that it is the right one.
        if (found && (!idOf(found) || idOf(found) === id)) all = { ...x, ...found };
        if (!textOf(all.html)) without = 'BombBomb sent this template without its content.';
      } catch (err) {
        const p = await care.own(err);
        // After a fault the whole of it comes later.
        if (p.kind === 'service' || isGeneral(p)) {
          await up();
          await care.miss(`template ${id}`, 'An e-mail template', err);
          return [];
        }
        without = `Its content couldn't be fetched. ${(err as Problem).message}`;
        if ((err as Problem).kind === 'gone') await care.only(`template ${id}`, 'An e-mail template', new Problem('service', 'BombBomb has it in its list, but doesn\'t find it by its number.'));
        else await care.miss(`template ${id}`, 'An e-mail template', err);
      }
      const html = textOf(all.html);
      const { html: _html, ...rest } = all;
      const title = textOf(all.title) || textOf(all.name);
      return [
        {
          account,
          sourceId: `template ${id}`,
          kind: 'post',
          version: versionOf({ title, html }),
          sender,
          sentAt: madeAt(all) ?? ctx.now().toISOString(),
          direction: 'out',
          title: title || 'E-mail template',
          text: htmlToText(html),
          original: { name: 'template.json', type: 'application/json', data: JSON.stringify(lasting(rest)) },
          attachments: page(html),
          extra: { type: 'E-mail template', ...(madeAt(all) ? {} : { time: 'BombBomb gives no time for templates. This is when it was copied.' }), ...(without ? { withoutContent: without } : {}) },
        },
      ];
    }

    async function email(x: Row): Promise<Captured[]> {
      if (early(x)) return [];
      const html = textOf(x.html);
      const { html: _html, ...rest } = x;
      const subject = textOf(x.subject);
      return [
        {
          account,
          sourceId: `email ${idOf(x)}`,
          kind: 'post',
          version: versionOf({ name: textOf(x.name), subject, html }),
          sender,
          sentAt: madeAt(x),
          direction: 'out',
          title: subject || textOf(x.name) || 'E-mail',
          text: htmlToText(html),
          original: { name: 'email.json', type: 'application/json', data: JSON.stringify(lasting(rest)) },
          attachments: page(html),
          extra: { type: 'E-mail', ...(textOf(x.name) ? { name: textOf(x.name) } : {}), ...(html ? {} : { withoutContent: 'BombBomb gives the name and the subject of an e-mail, not its content.' }) },
        },
      ];
    }

    const oneVideo = async (id: string): Promise<Row> => {
      const answer = await http.json<unknown>(`/videos/${encodeURIComponent(id)}`, { query: { detailed: true } });
      const v = isRow(answer) ? ([answer.video, answer.info, answer.data].find(isRow) ?? answer) : undefined;
      if (!v || !idOf(v)) throw new Problem('gone', 'BombBomb doesn\'t have this video any more.');
      return v;
    };

    const part = (key: List, name: string, care: Care): Stream => ({
      key,
      name,
      async *walk(at) {
        const saved = at as { sweep?: Json } | null;
        const walk = sweep<Row>(ctx, care, saved?.sweep ?? null, {
          one: key === 'videos' ? 'A video' : key === 'templates' ? 'An e-mail template' : 'An e-mail',
          page: pages(http, key, key === 'videos' ? VIDEOS : {}),
          id: idOf,
          mark,
          each: (x) => (key === 'videos' ? video(x, care) : key === 'templates' ? template(x, care) : email(x)),
          left:
            key !== 'videos'
              ? undefined
              : async (id) => {
                  try {
                    const v = await oneVideo(id);
                    if (!/delet|trash/i.test(textOf(v.status))) return undefined;
                  } catch (err) {
                    if (!(err instanceof Problem) || err.kind !== 'gone') {
                      if (err instanceof Problem && err.kind === 'service') await up();
                      await care.only(id, 'A video', err);
                      return undefined;
                    }
                  }
                  const base = { account, sourceId: `video ${id}` };
                  return (await ctx.known(base)) ? { ...base, kind: 'deletion', version: `deleted ${ctx.now().toISOString().slice(0, 10)}`, sentAt: ctx.now().toISOString(), original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify({ id, deleted: true }) } } : undefined;
                },
        });
        for await (const x of walk) {
          if ('cursor' in x) yield { cursor: { sweep: x.cursor, ...(x.done ? {} : { old: { open: true } }) }, ...(x.done ? { done: true } : {}) };
          else yield x;
        }
      },
    });

    /** Trouble here doesn't stop the videos. */
    const beside = (key: List, name: string, care: Care): Stream => partOf(care, part(key, name, care), up);

    yield* careful(ctx, cursor, {
      probe: up,
      walk: (care, at) => walkMany(ctx, at, [part('videos', 'Videos', care), ...(ctx.field('emails') === 'no' ? [] : [beside('templates', 'E-mail templates', care), beside('emails', 'E-mails', care)])]),
      async again(id, care) {
        const [what, x] = id.split(' ');
        if (what === 'file') return toFile(await oneVideo(x), care, true);
        if (what === 'template') {
          const row = (await pages(http, 'templates', {})(undefined)).items.find((y) => idOf(y) === x);
          return row && (await template(row, care)).find((i) => i.attachments?.length);
        }
        // The words come only with the list.
        const row = await find(x);
        return row && toWords(row, care);
      },
    });

    async function find(id: string): Promise<Row | undefined> {
      const page = pages(http, 'videos', VIDEOS);
      let next: string | undefined;
      for (let i = 0; i < 20; i++) {
        const r = await page(next);
        const x = r.items.find((y) => idOf(y) === id);
        if (x || r.next === undefined) return x;
        next = r.next;
      }
      return undefined;
    }
  },
});
