/** X's data archive (ZIP): posts and direct messages with their pictures. Each list is a JavaScript file with JSON in it. */
import { Problem, type Attachment, type Person } from '../../core/contract.js';
import { defineReader, type InFile, type ReadCtx } from '../../core/readers/_reader.js';
import { attach, rowsOf, startOf } from '../_shared/export-files.js';
import { readExport, skipDamaged, type ExportItem, type Opened } from '../_shared/export-package.js';
import { pickJson } from '../_shared/json-pick.js';
import { folderOf, inZip, isZip, lastOf, namesInZip } from '../_shared/packages.js';

interface Media {
  /** There if the picture belongs to a post of somebody else. The archive doesn't have those. */
  readonly source_status_id_str?: string;
}
interface Tweet {
  readonly id?: string;
  readonly id_str?: string;
  readonly full_text?: string;
  readonly created_at?: string;
  readonly in_reply_to_status_id_str?: string;
  readonly in_reply_to_screen_name?: string;
  readonly edit_info?: { readonly initial?: { readonly editTweetIds?: readonly string[] }; readonly edit?: { readonly initialTweetId?: string } };
  readonly entities?: { readonly urls?: ReadonlyArray<{ readonly url?: string; readonly expanded_url?: string }>; readonly media?: readonly Media[] };
  /** All pictures of the post. In `entities` stands only the first one. */
  readonly extended_entities?: { readonly media?: readonly Media[] };
}
interface Dm {
  readonly messageCreate?: { readonly id: string; readonly senderId?: string; readonly recipientId?: string; readonly text?: string; readonly createdAt?: string; readonly mediaUrls?: readonly string[] };
}
interface Account {
  readonly account?: { readonly accountId?: string; readonly username?: string; readonly accountDisplayName?: string };
}

const LIST = /(^|\/)(tweets?|deleted-tweets|community-tweet|direct-messages|direct-messages-group|account)(-part\d+)?\.js$/;
/** Folders that only an archive of X has. */
const FOLDERS = /(^|\/)(tweets?|deleted_tweets?|community_tweet|direct_messages(_group)?|profile|moments_tweets|twitter_article)_media\//;
/** window.YTD.tweets.part0 = [ ... */
const HEAD = /^\uFEFF?\s*window\.YTD\.[\w.]+\s*=\s*/;
/** The head is a line of plain letters, and much shorter. */
const HEAD_ENDS = 1000;
async function* withoutHead(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let first: Buffer | undefined = Buffer.alloc(0);
  const cut = (b: Buffer): Buffer => b.subarray(Buffer.byteLength(HEAD.exec(b.subarray(0, HEAD_ENDS).toString('utf8'))?.[0] ?? ''));
  for await (const part of source) {
    if (!first) {
      yield part;
      continue;
    }
    first = Buffer.concat([first, part]);
    if (first.length < HEAD_ENDS) continue;
    yield cut(first);
    first = undefined;
  }
  if (first) yield cut(first);
}
const time = (t?: string): string | undefined => (t && !Number.isNaN(Date.parse(t)) ? new Date(t).toISOString() : undefined);

/** Pictures lie in a folder and are named after the post or message: "503-rose.jpg". One that came alone has lost its folder. */
const PICTURE = /(?:(?:^|\/)[a-z_]*media\/|^(?=\d{8}))(\d+)-[^/]+$/;
function pictures(files: readonly InFile[]): Map<string, InFile[]> {
  const out = new Map<string, InFile[]>();
  for (const f of files) {
    const id = PICTURE.exec(f.name)?.[1];
    if (!id) continue;
    const of = out.get(id);
    if (of) of.push(f);
    else out.set(id, [f]);
  }
  return out;
}

export default defineReader({
  id: 'x',
  name: 'X data archive (ZIP)',
  endings: ['.zip', '.js'],
  together: true,
  parts: true,
  whole: (f) => !isZip(f) && !/\.js$/i.test(f.name),
  beside: (f) => PICTURE.test(f.name),
  async look(file, start) {
    if (!isZip(file)) {
      if (LIST.test(file.name) && HEAD.test(Buffer.from(start).toString('utf8'))) return { sure: 97, what: 'A data archive of X' };
      return FOLDERS.test(file.name) && PICTURE.test(file.name) ? { sure: 55, what: 'A picture of a data archive of X' } : { sure: 0 };
    }
    const names = await namesInZip(file);
    if (names.some((n) => FOLDERS.test(n) && PICTURE.test(n))) return { sure: 95, what: 'A data archive of X, or a part of it' };
    const first = names.some((n) => LIST.test(n)) ? (await inZip(file)).find((f) => LIST.test(f.name)) : undefined;
    return first && HEAD.test(await startOf(first)) ? { sure: 97, what: 'A data archive of X' } : { sure: 0 };
  },
  read: (ctx, files) =>
    readExport(ctx, files, {
      isList: (f) => LIST.test(f.name),
      nothing: (all, name) => new Problem('format', all.some((f) => PICTURE.test(f.name)) ? `"${lastOf(name)}" holds only pictures of an archive of X. Bring all of its ZIP files together, because the posts are in another one. If you enter an account by Upload, enter the same one for all of them.` : 'This is not a data archive of X. Upload the whole ZIP file as X gave it.'),
      items: archive,
    }),
});

/** The entries of a list, one by one. In a list of chats each message comes by itself, with the number of its chat. */
async function* entriesOf(f: InFile, chats: boolean): AsyncGenerator<{ readonly value: unknown; readonly chat?: string }> {
  const what = `The file ${lastOf(f.name)} of X's data archive`;
  let chat: string | undefined;
  let isList = true;
  const wanted = (path: readonly string[], first: string, inList: boolean): boolean => {
    if (!path.length) {
      if (!inList) isList &&= first === '[';
      else chat = undefined;
      return inList && !chats;
    }
    return path[0] === 'dmConversation' && path.length === 2 && ((path[1] === 'conversationId' && !inList && first !== '{' && first !== '[') || (path[1] === 'messages' && inList));
  };
  for await (const { path, value } of pickJson(withoutHead(await f.stream()), what, wanted)) {
    if (chats && path[1] === 'conversationId') chat = String(value);
    // An empty entry says nothing.
    else if (value !== null) yield { value, ...(chat === undefined ? {} : { chat }) };
  }
  if (!isList) throw new Problem('format', `${what} is damaged.`);
}

async function* archive(ctx: ReadCtx, all: Opened, unsorted: readonly InFile[]): AsyncGenerator<ExportItem> {
  const lists = [...unsorted].sort((a, b) => (a.name < b.name ? -1 : 1));
  const kind = (f: InFile) => LIST.exec(f.name)![2];
  /** Two archives may have come together: each has its own account. */
  const placeOf = (f: InFile): InFile | string => (all.from(f) === f ? folderOf(f.name) : all.from(f));
  const accounts = new Map<InFile | string, NonNullable<Account['account']>>();
  for (const f of lists.filter((x) => kind(x) === 'account')) {
    for await (const { value } of entriesOf(f, false)) {
      const a = (value as Account).account;
      if (a && !accounts.has(placeOf(f))) accounts.set(placeOf(f), a);
    }
  }
  const found = pictures(all.files);
  const filesFor = (id: string, near: InFile): Attachment[] => {
    const byName = new Map<string, InFile>();
    for (const f of found.get(id) ?? []) if (!byName.has(lastOf(f.name)) || all.from(f) === all.from(near)) byName.set(lastOf(f.name), f);
    return [...byName].map(([name, f]) => attach(f, name.slice(id.length + 1)));
  };

  const items = async function* (f: InFile, what: string): AsyncGenerator<ExportItem> {
    const a = accounts.get(placeOf(f)) ?? (accounts.size === 1 ? [...accounts.values()][0] : undefined);
    const myId = a?.accountId;
    const handle = a?.username ?? 'i';
    const me: Person = a ? { ...(a.username ? { name: `@${a.username}` } : {}), ...(myId ? { address: myId } : {}) } : { name: ctx.account };
    // The number, because the name can change.
    const account = myId ?? ctx.account;
    const post = (row: { readonly tweet?: Tweet } & Tweet): ExportItem | undefined => {
      const t = row.tweet ?? row;
      const id = t.id_str ?? t.id;
      if (!id) return undefined;
      const first = t.edit_info?.edit?.initialTweetId ?? t.edit_info?.initial?.editTweetIds?.[0] ?? id;
      // The short addresses of X stop working one day, so the real ones stand in the text.
      const real = new Map(rowsOf(t.entities?.urls ?? []).map((u) => [u.url, u.expanded_url]));
      const text = (t.full_text ?? '').replace(/https?:\/\/[\w.-]+\/\w+/g, (link) => real.get(link) || link);
      const repost = /^RT @\w+: /.test(text);
      const files = filesFor(id, f);
      // A film has a picture of itself beside it, so there may be more files than the post names.
      const missing = repost ? 0 : Math.max(0, (t.extended_entities?.media ?? t.entities?.media ?? []).filter((m) => !m.source_status_id_str || m.source_status_id_str === id).length - files.length);
      return {
        account,
        sourceId: first,
        version: id,
        ...lacksOf(missing),
        kind: first === id ? 'post' : 'edit',
        sender: me,
        ...(time(t.created_at) ? { sentAt: time(t.created_at) } : {}),
        direction: 'out',
        conversation: { id: t.in_reply_to_status_id_str ?? first },
        title: repost ? 'Repost on X' : t.in_reply_to_status_id_str ? 'Reply on X' : 'Post on X',
        text,
        original: { name: 'post.json', type: 'application/json', data: JSON.stringify(t) },
        attachments: files,
        extra: { address: `https://x.com/${handle}/status/${id}`, ...(t.in_reply_to_screen_name ? { 'answer to': `@${t.in_reply_to_screen_name}` } : {}), ...(what === 'deleted-tweets' ? { note: 'Deleted at X' } : {}) },
      };
    };
    const group = what === 'direct-messages-group';
    const message = ({ messageCreate: m }: Dm, chat?: string): ExportItem | undefined => {
      // Somebody came or went, or the message has no number.
      if (!m?.id) return undefined;
      const other = chat?.split('-').find((x) => x !== myId);
      const out = m.senderId !== undefined && m.senderId === myId;
      const own = filesFor(m.id, f);
      const missing = Math.max(0, (m.mediaUrls ?? []).length - own.length);
      return {
        account,
        sourceId: `dm ${m.id}`,
        version: 'first',
        ...lacksOf(missing),
        kind: 'message',
        sender: out ? me : { address: m.senderId ?? 'unknown' },
        recipients: [group ? { name: 'Group chat', address: chat } : out ? { address: m.recipientId ?? other } : me],
        ...(time(m.createdAt) ? { sentAt: time(m.createdAt) } : {}),
        direction: out ? 'out' : 'in',
        conversation: { id: chat ?? 'unknown', name: group ? 'Group chat' : (other ?? 'Direct messages') },
        title: 'Direct message on X',
        text: m.text ?? '',
        original: { name: 'message.json', type: 'application/json', data: JSON.stringify(m) },
        attachments: own,
      };
    };
    for await (const { value, chat } of entriesOf(f, what.startsWith('direct'))) {
      const item = all.entry(f, () => {
        if (typeof value !== 'object') throw new TypeError('no object');
        return what.startsWith('direct') ? message(value as Dm, chat) : post(value as Tweet);
      });
      if (item) yield item;
    }
  };
  for (const f of lists) if (kind(f) !== 'account') yield* skipDamaged(ctx, all, f, () => items(f, kind(f)));
}

/** X gives them no names. */
const lacksOf = (n: number): { readonly lacks?: string } => (n ? { lacks: n === 1 ? 'one file' : `${n} files` } : {});
