/** "Export your information" of Meta in the format JSON: chats, posts, stories and comments of a Facebook or Instagram profile. */
import { Problem, type Person } from '../../core/contract.js';
import { isoDate, sha256, versionOf } from '../../core/ids.js';
import { defineReader, type InFile, type ReadCtx } from '../../core/readers/_reader.js';
import { attach, finder, startOf } from '../_shared/export-files.js';
import { readExport, skipDamaged, type ExportItem, type Opened } from '../_shared/export-package.js';
import { pickJson } from '../_shared/json-pick.js';
import { inZip, isZip, lastOf, namesInZip } from '../_shared/packages.js';

interface Uri {
  readonly uri?: string;
}
interface Message {
  readonly sender_name?: string;
  readonly timestamp_ms?: number;
  readonly content?: string;
  readonly photos?: readonly Uri[];
  readonly videos?: readonly Uri[];
  readonly audio_files?: readonly Uri[];
  readonly files?: readonly Uri[];
  readonly gifs?: readonly Uri[];
  readonly sticker?: Uri;
  readonly share?: { readonly link?: string; readonly share_text?: string };
  readonly reactions?: ReadonlyArray<{ readonly reaction?: string; readonly actor?: string }>;
  readonly call_duration?: number;
  readonly is_unsent?: boolean;
  // Chats with end-to-end encryption are exported with other names.
  readonly senderName?: string;
  readonly timestamp?: number;
  readonly text?: string;
  readonly type?: string;
  readonly media?: readonly Uri[];
  readonly isUnsent?: boolean;
}
interface Chat {
  readonly participants?: ReadonlyArray<string | { readonly name?: string }>;
  readonly title?: string;
  readonly thread_path?: string;
  readonly threadName?: string;
}
interface Media extends Uri {
  readonly creation_timestamp?: number;
  readonly title?: string;
  readonly description?: string;
}
interface Post {
  readonly timestamp?: number;
  readonly creation_timestamp?: number;
  readonly title?: string;
  readonly data?: ReadonlyArray<{ readonly post?: string; readonly comment?: { readonly comment?: string; readonly author?: string; readonly group?: string } }>;
  readonly attachments?: ReadonlyArray<{ readonly data?: ReadonlyArray<{ readonly media?: Media; readonly external_context?: { readonly url?: string; readonly name?: string }; readonly place?: { readonly name?: string } }> }>;
  readonly media?: readonly Media[];
  readonly uri?: string;
  readonly string_map_data?: Readonly<Record<string, { readonly value?: string; readonly timestamp?: number }>>;
}

const CHAT = /(^|\/)(messages\/.+\/)?message_\d+\.json$/;
/** File names of posts and comments, in the folders of both services. */
const POSTS = /(^|\/)(your_posts[^/]*|your_uncategorized_photos|posts_\d+|stories|reels|igtv_videos|archived_posts|profile_photos|comments|post_comments(_\d+)?|reels_comments|group_posts_and_comments|your_comments_in_groups)\.json$/;
/** Folders that only an export of Meta has. */
const FOLDERS = /(^|\/)(your_(facebook|instagram)_activity|messages\/(inbox|archived_threads|filtered_threads|message_requests|e2ee_cutover|broadcast)|media\/(posts|stories|reels|igtv|profile|archived_posts|recently_deleted|other))\//;
/** Files of other kinds beside it: then the ZIP holds more than this export, and each file goes to whoever knows it. */
const OTHERS = /\.(eml|mbox|pst|zip|tar|gz|tgz)$/i;
const WHAT = 'the Meta export';

/** Meta writes each byte of an accent or an emoji as a letter of its own. This puts them together again. */
function repair<T>(v: T): T {
  if (typeof v === 'string') {
    if (!/[\u0080-\u00FF]/.test(v) || /[^\u0000-\u00FF]/.test(v)) return v;
    const s = Buffer.from(v, 'latin1').toString('utf8');
    return (s.includes('\uFFFD') ? v : s) as T;
  }
  if (Array.isArray(v)) return v.map(repair) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [repair(k), repair(x)])) as T;
  return v;
}

const isLink = (uri: string): boolean => /^https?:/i.test(uri);
type Find = (path: string) => InFile | undefined;
/** Files that an item names: those that are there, the names of the others, and links that never were files. */
function filesOf(uris: readonly string[], find: Find): { readonly have: readonly InFile[]; readonly missing: readonly string[]; readonly links: readonly string[] } {
  const files = uris.filter((u) => !isLink(u)).map((u) => ({ u, f: find(u.replace(/^\.\//, '')) }));
  return { have: files.flatMap(({ f }) => (f ? [f] : [])), missing: files.filter(({ f }) => !f).map(({ u }) => lastOf(u)), links: uris.filter(isLink) };
}
const namesOf = (uris: readonly string[]): string[] => uris.filter((u) => !isLink(u)).map(lastOf);
const time = (t?: number): string | undefined => (t ? isoDate(t) : undefined);
const json = (name: string, v: unknown) => ({ name, type: 'application/json', data: JSON.stringify(v) });

/**
 * The service gives no numbers in an export. One is made from what never changes: the chat, the writer and the time. So
 * a text that was changed between two exports is a new version of the same thing. The same number twice gets a counter,
 * in the order of the export: if one of two posts of the same second is gone in a later export, the other one counts as it.
 */
function numbers(): (...parts: unknown[]) => string {
  const seen = new Map<string, number>();
  return (...parts) => {
    const id = sha256(JSON.stringify(parts)).slice(0, 32);
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    return n === 1 ? id : `${id} ${n}`;
  };
}

/** An empty entry says nothing. Another one that is no object is a strange one. */
function objectOf<T>(v: unknown): T | undefined {
  if (v === null) return undefined;
  if (typeof v !== 'object') throw new TypeError('no object');
  return repair(v as T);
}

const nameOf = (f: InFile): string => `The file ${f.name.split('/').slice(-2).join('/')} of ${WHAT}`;

/** What a chat says of itself. Some of it stands behind the messages, so the file is gone through once for it. */
async function headOf(f: InFile): Promise<Chat | undefined> {
  const head: Record<string, unknown> = {};
  let messages = false;
  const wanted = (path: readonly string[], first: string, inList: boolean): boolean => {
    if (path.length !== 1 || inList) return false;
    if (path[0] === 'messages') messages ||= first === '[';
    return path[0] === 'participants' ? first === '[' : first === '"' && /^(title|thread_path|threadName)$/.test(path[0]);
  };
  for await (const { path, value } of pickJson(await f.stream(), nameOf(f), wanted)) head[path[0]] = value;
  return messages ? repair(head as unknown as Chat) : undefined;
}

async function* chatItems(ctx: ReadCtx, all: Opened, f: InFile, chat: Chat, own: ReadonlySet<string>, find: Find, number: (...parts: unknown[]) => string): AsyncGenerator<ExportItem> {
  const service = /instagram/i.test(f.name) ? 'Instagram' : 'Messenger';
  const people = (chat.participants ?? []).map((p) => (typeof p === 'string' ? p : (p?.name ?? ''))).filter(Boolean);
  const id = chat.thread_path ?? chat.threadName ?? f.name.split('/').slice(-2, -1)[0] ?? people.join(', ');
  const name = (chat.title ?? chat.threadName?.replace(/_\d+$/, '')) || people.join(', ');
  const itemOf = (m: Message | undefined): ExportItem | undefined => {
    if (!m) return undefined;
    const sender = m.sender_name ?? m.senderName ?? '';
    const at = m.timestamp_ms ?? m.timestamp;
    const uris = [...(m.photos ?? []), ...(m.videos ?? []), ...(m.audio_files ?? []), ...(m.files ?? []), ...(m.gifs ?? []), ...(m.sticker ? [m.sticker] : []), ...(m.media ?? [])].map((u) => u.uri).filter((u): u is string => Boolean(u));
    const { have, missing, links } = filesOf(uris, find);
    const text = [m.content ?? m.text, m.share?.share_text, m.share?.link, ...links].filter(Boolean).join('\n');
    const mine = own.has(sender.toLowerCase());
    const reactions = (m.reactions ?? []).map((r) => `${r.actor ?? ''} ${r.reaction ?? ''}`.trim()).join(', ');
    return {
      account: ctx.account,
      sourceId: at ? number(id, sender, at) : number(id, sender, text, uris),
      version: versionOf({ text, reactions, files: uris.map(lastOf), unsent: Boolean(m.is_unsent || m.isUnsent) }),
      ...(missing.length ? { lacks: missing.join(', '), names: namesOf(uris) } : {}),
      kind: 'message',
      sender: { name: sender || 'Unknown' },
      recipients: people.filter((p) => p !== sender).map((p): Person => ({ name: p })),
      ...(time(at) ? { sentAt: time(at) } : {}),
      ...(own.size ? { direction: mine ? ('out' as const) : ('in' as const) } : {}),
      conversation: { id, name },
      title: `${service} message`,
      text,
      original: json('message.json', m),
      attachments: have.map((x) => attach(x)),
      extra: {
        ...(reactions ? { reactions: reactions.slice(0, 500) } : {}),
        ...(m.call_duration !== undefined ? { 'length of call in seconds': m.call_duration } : {}),
        ...(m.is_unsent || m.isUnsent ? { note: 'Taken back by its writer' } : {}),
      },
    };
  };
  for await (const { value } of pickJson(await f.stream(), nameOf(f), (path, _first, inList) => inList && path.length === 1 && path[0] === 'messages')) {
    const item = all.entry(f, () => itemOf(objectOf<Message>(value)));
    if (item) yield item;
  }
}

/** The list lies in the file itself or under a name such as "comments_v2" or "ig_stories". */
async function* listIn(f: InFile): AsyncGenerator<unknown> {
  let list: string | undefined;
  const wanted = (path: readonly string[], first: string, inList: boolean): boolean => {
    if (path.length > 1) return false;
    if (first === '[' && !inList) list ??= path[0] ?? '';
    return inList && list === (path[0] ?? '');
  };
  for await (const { value } of pickJson(await f.stream(), nameOf(f), wanted)) yield value;
}

/** Two lists may have a post of the same second each. A post that went into the archive is still the same one. */
const listName = (f: InFile): string => lastOf(f.name).replace(/(_\d+)?\.json$/, '').replace(/^your_posts.*|^archived_posts$/, 'posts');

async function* postItems(ctx: ReadCtx, all: Opened, f: InFile, find: Find, number: (...parts: unknown[]) => string): AsyncGenerator<ExportItem> {
  const service = /instagram/i.test(f.name) || /(^|\/)(posts_\d+|stories|reels|post_comments|reels_comments)/.test(f.name) ? 'Instagram' : 'Facebook';
  const kind = /comments/.test(f.name.split('/').pop()!) ? 'Comment' : /stories/.test(f.name) ? 'Story' : /reels/.test(f.name) ? 'Reel' : /profile_photos/.test(f.name) ? 'Profile picture' : 'Post';
  const list = listName(f);
  const itemOf = (p: Post | undefined): ExportItem | undefined => {
    if (!p) return undefined;
    const parts = (p.attachments ?? []).flatMap((a) => a.data ?? []);
    const media: Media[] = [...(p.media ?? []), ...parts.flatMap((d) => (d.media ? [d.media] : [])), ...(p.uri ? [p as Media] : [])];
    const map = p.string_map_data ?? {};
    const said = p.data?.map((d) => d.post ?? d.comment?.comment).filter(Boolean).join('\n') || map.Comment?.value;
    const links = parts.map((d) => [d.external_context?.name, d.external_context?.url, d.place?.name].filter(Boolean).join('\n')).filter(Boolean);
    // On Instagram the title holds the words of the post; on Facebook it says what happened: "Pat Example wrote a post."
    const words = service === 'Instagram' ? (p.title ?? '') : '';
    const about = service === 'Facebook' ? p.title : undefined;
    const captions = media.map((m) => m.description ?? (m === (p as Media) ? undefined : service === 'Instagram' ? m.title : undefined)).filter((t): t is string => Boolean(t));
    const at = p.timestamp ?? p.creation_timestamp ?? map.Time?.timestamp ?? media[0]?.creation_timestamp;
    const uris = media.map((m) => m.uri).filter((u): u is string => Boolean(u));
    const { have, missing, links: elsewhere } = filesOf(uris, find);
    const text = [...new Set([said, words, ...captions, ...links, ...elsewhere].filter((t): t is string => Boolean(t)))].join('\n\n');
    if (!text && !uris.length && !about) return undefined;
    return {
      account: ctx.account,
      sourceId: at ? number(service, kind, list, at) : number(service, kind, list, text, uris),
      version: versionOf({ text, files: uris.map(lastOf) }),
      ...(missing.length ? { lacks: missing.join(', '), names: namesOf(uris) } : {}),
      kind: 'post',
      sender: { name: p.data?.find((d) => d.comment?.author)?.comment?.author ?? ctx.own[0] ?? ctx.account },
      ...(time(at) ? { sentAt: time(at) } : {}),
      direction: 'out',
      title: `${kind} on ${service}`,
      text,
      original: json('post.json', p),
      attachments: have.map((x) => attach(x)),
      extra: { ...(about ? { about: about.slice(0, 300) } : {}), ...(map['Media Owner']?.value ? { 'post of': map['Media Owner'].value } : {}) },
    };
  };
  for await (const value of listIn(f)) {
    const item = all.entry(f, () => itemOf(objectOf<Post>(value)));
    if (item) yield item;
  }
}

const isPart = (name: string): boolean => FOLDERS.test(name);
/** By name, and for encrypted chats by the beginning: each lies at the top, in a file named after the person. */
const isList = async (f: InFile): Promise<boolean> => /\.json$/i.test(f.name) && (POSTS.test(f.name) || CHAT.test(f.name) || /^\s*\{\s*"(participants|threadName)"/.test(await startOf(f)));

function lookAt(name: string, start: string): { readonly sure: number; readonly what?: string } {
  if (/"participants"\s*:/.test(start) && (CHAT.test(name) || /"(threadName|thread_path|sender_name|senderName)"\s*:/.test(start))) return { sure: 95, what: 'A chat of Messenger or Instagram' };
  if (POSTS.test(name) && /"(timestamp|creation_timestamp|string_map_data)"\s*:/.test(start)) return { sure: 90, what: 'Posts or comments of Facebook or Instagram' };
  return { sure: 0 };
}

/** The same place in two exports is the same thing, not two of them. So each package, or each folder, counts for itself. */
const rootOf = (name: string): string => name.slice(0, FOLDERS.exec(name)?.index ?? 0);

export default defineReader({
  id: 'meta-export',
  name: 'Facebook, Messenger or Instagram export (ZIP, format JSON)',
  endings: ['.zip', '.json'],
  together: true,
  parts: true,
  whole: (f) => !isZip(f) && !/\.json$/i.test(f.name),
  beside: (f) => !/\.(json|html?|zip)$/i.test(f.name),
  async look(file, start) {
    if (!isZip(file)) {
      const known = lookAt(file.name, Buffer.from(start).toString('utf8'));
      return known.sure || !isPart(file.name) || /\.(json|html?)$/i.test(file.name) ? known : { sure: 55, what: 'A file of a Facebook or Instagram export' };
    }
    const names = await namesInZip(file);
    if (names.some((n) => OTHERS.test(n) && !isPart(n))) return { sure: 0 };
    if (names.some(isPart)) return { sure: 92, what: 'An export of Facebook or Instagram, or a part of it' };
    // Encrypted chats of Messenger come without these folders. The first of them says it.
    const some = names.length ? (await inZip(file)).filter((f) => /\.json$/i.test(f.name)).slice(0, 5) : [];
    for (const f of some) if (lookAt(f.name, await startOf(f, 65_536)).sure) return { sure: 92, what: 'An export of Messenger' };
    return { sure: 0 };
  },
  read: (ctx, files) =>
    readExport(ctx, files, {
      isList,
      nothing: (all, name) => new Problem('format', all.some((f) => /\.html$/i.test(f.name)) ? 'This export has the format HTML. Ask Meta for it again and choose the format JSON.' : all.some((f) => isPart(f.name)) ? `"${lastOf(name)}" holds only pictures and files of an export. Bring all ZIP files of the export together, because the messages are in another one. If you enter an account by Upload, enter the same one for all of them.` : 'This is not an export of Facebook, Messenger or Instagram in the format JSON.'),
      async *items(ctx, all, lists) {
        const find = finder(all.files, all.from);
        const own = new Set(ctx.own.map((o) => o.toLowerCase()));
        const numbersOf = new Map<InFile | string, ReturnType<typeof numbers>>();
        for (const f of [...lists].sort((a, b) => (a.name < b.name ? -1 : 1))) {
          const from = all.from(f);
          const place = from === f ? rootOf(f.name) : from;
          const number = numbersOf.get(place) ?? numbers();
          numbersOf.set(place, number);
          const have: Find = (path) => find(path, f);
          yield* skipDamaged(ctx, all, f, async function* () {
            if (POSTS.test(f.name)) return yield* postItems(ctx, all, f, have, number);
            const chat = await headOf(f);
            if (!chat) throw new Problem('format', `${nameOf(f)} holds no messages.`);
            yield* chatItems(ctx, all, f, chat, own, have, number);
          });
        }
      },
    }),
});
