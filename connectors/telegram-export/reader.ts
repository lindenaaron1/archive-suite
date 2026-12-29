/**
 * The export of Telegram Desktop in the format JSON: one chat, or the whole account. "result.json" holds the messages and
 * names the pictures, films and files, which lie in folders beside it. Fields: https://core.telegram.org/import-export
 */
import { Problem, type Attachment, type Person } from '../../core/contract.js';
import { nothingLost } from '../../core/encoding.js';
import { short } from '../../core/readers/_records.js';
import { defineReader, type InFile, type ReadCtx } from '../../core/readers/_reader.js';
import { readTime } from '../../core/time.js';
import { typeOfName } from '../../core/text.js';
import { callTitle } from '../_shared/calls.js';
import { attach } from '../_shared/export-files.js';
import { readExport, skipDamaged, type ExportItem, type Opened } from '../_shared/export-package.js';
import { pickJson } from '../_shared/json-pick.js';
import { brief, folderOf, isZip, lastOf, namesInZip } from '../_shared/packages.js';

interface Chat {
  id?: number | string;
  name?: string;
  type?: string;
}
interface Message {
  readonly id?: number;
  readonly type?: string;
  readonly date?: string;
  readonly date_unixtime?: string;
  readonly edited?: string;
  readonly edited_unixtime?: string;
  readonly from?: string | null;
  readonly from_id?: string;
  readonly actor?: string | null;
  readonly actor_id?: string;
  readonly action?: string;
  readonly title?: string;
  readonly members?: ReadonlyArray<string | null>;
  readonly duration_seconds?: number;
  readonly discard_reason?: string;
  readonly text?: string | ReadonlyArray<string | { readonly text?: string; readonly href?: string }>;
  readonly photo?: string;
  readonly file?: string;
  readonly file_name?: string;
  readonly contact_vcard?: string;
  readonly media_type?: string;
  readonly sticker_emoji?: string;
  readonly mime_type?: string;
  readonly reply_to_message_id?: number;
  readonly forwarded_from?: string | null;
  readonly saved_from?: string | null;
  readonly via_bot?: string;
  readonly author?: string;
  readonly contact_information?: { readonly first_name?: string; readonly last_name?: string; readonly phone_number?: string };
  readonly location_information?: { readonly latitude?: number; readonly longitude?: number };
  readonly place_name?: string;
  readonly address?: string;
  readonly poll?: { readonly question?: unknown; readonly answers?: ReadonlyArray<{ readonly text?: unknown; readonly voters?: number }> };
}

const isResult = (name: string): boolean => /(^|\/)result\.json$/i.test(name);
const isPage = (name: string): boolean => /(^|\/)(messages\d*|export_results)\.html$/i.test(name);
/** The folder has this name unless the person chose another one. */
const FOLDER = /(^|\/)(ChatExport|DataExport)_\d{2,4}[-_]\d{2}[-_]\d{2,4}[^/]*\//;
const WRONG_FORMAT = 'This export of Telegram has the format HTML. Export it again in Telegram Desktop, and choose "Machine-readable JSON" as the format.';

const said = (v: unknown): string =>
  typeof v === 'string' ? v : Array.isArray(v) ? v.map((p: unknown) => (p && typeof p === 'object' ? withLink(p as { text?: unknown; href?: unknown }) : typeof p === 'string' ? p : '')).join('') : v && typeof v === 'object' ? said((v as { text?: unknown }).text) : '';
/** A word that leads to an address which isn't the word itself: the address stands behind it. */
const withLink = (p: { text?: unknown; href?: unknown }): string => {
  const text = said(p.text);
  return typeof p.href === 'string' && p.href && p.href !== text ? `${text} (${p.href})` : text;
};

/** Numbers of people, groups and channels are counted each for themselves. So the kind stands before the number. */
const kindOf = (type = ''): string => (/channel|supergroup/.test(type) ? 'channel' : /group/.test(type) ? 'group' : 'user');
/** Instead of a path stands a sentence in brackets: "(File not included. Change data exporting settings to download.)" */
const isSentence = (path: string): boolean => path.startsWith('(') && path.endsWith(')');

/** Exact times stand there since 2021. Before, it was the time of the computer without its zone. */
const timeOf = (exact: string | undefined, shown: string | undefined, zone: string): string | undefined => (exact && Number(exact) > 0 ? readTime(exact, 'UTC') : shown ? readTime(shown.replace('T', ' '), zone) : undefined);

/** True if one of the files the message names could still come: only for some the export says itself that it left them out. */
const mayCome = (m: Message, find: (path: string) => InFile | undefined): boolean => [m.photo, m.file, m.contact_vcard].some((p) => typeof p === 'string' && p !== '' && !isSentence(p) && !find(p));

function itemOf(ctx: ReadCtx, o: { readonly account: string; readonly me?: string }, chat: Chat, m: Message, find: (path: string) => InFile | undefined): ExportItem | undefined {
  if (m.id === undefined) return undefined;
  const isUser = kindOf(chat.type) === 'user';
  const service = m.type === 'service';
  const senderId = (service ? m.actor_id : m.from_id) ?? '';
  const senderName = (service ? m.actor : m.from) ?? '';
  const saved = chat.type === 'saved_messages';
  // In a chat of two everything that isn't from the other one is the person's own.
  const other = `user${chat.id}`;
  const named = ctx.own.some((x) => x.toLowerCase() === senderName.toLowerCase() || x === senderId);
  const mine = Boolean(senderId || senderName) && (saved || (o.me ? senderId === o.me : named || (/^(personal|bot)_chat$/.test(chat.type ?? '') && senderId !== '' && senderId !== other)));
  const known = Boolean(o.me) || mine || (isUser && senderId === other);
  const sender: Person = { name: senderName || (senderId ? 'Deleted account' : 'Telegram'), ...(senderId ? { address: senderId } : {}) };
  const partner: Person = { name: chat.name || 'Deleted account', address: isUser ? other : `${kindOf(chat.type)}${chat.id}` };
  const me: Person = { name: ctx.own[0] ?? ctx.account, ...(o.me ? { address: o.me } : {}) };

  const attachments: Attachment[] = [];
  const missing: string[] = [];
  for (const [path, name] of [[m.photo, undefined], [m.file, m.file_name], [m.contact_vcard, undefined]] as const) {
    if (typeof path !== 'string' || !path) continue;
    const f = isSentence(path) ? undefined : find(path);
    if (f) attachments.push({ ...attach(f, name ? lastOf(name) : undefined), type: m.mime_type && path === m.file ? m.mime_type : typeOfName(f.name) });
    else missing.push(isSentence(path) ? [name, path.slice(1, -1).replace(/\. Change data exporting.*$/, '')].filter(Boolean).join(': ') : lastOf(path));
  }
  const contact = m.contact_information;
  const place = m.location_information;
  const call = m.action === 'phone_call';
  const seconds = Math.max(0, Number(m.duration_seconds) || 0);
  const text = [
    service && !call ? [m.action?.replace(/_/g, ' '), m.title, m.members?.filter(Boolean).join(', ')].filter(Boolean).join(': ') : '',
    said(m.text),
    contact ? [contact.first_name, contact.last_name, contact.phone_number].filter(Boolean).join(' ') : '',
    m.place_name ?? '', m.address ?? '',
    place ? `${place.latitude}, ${place.longitude}` : '',
    m.poll ? [said(m.poll.question), ...(m.poll.answers ?? []).map((a) => `- ${said(a.text)}: ${a.voters ?? 0}`)].join('\n') : '',
    m.sticker_emoji ?? '',
  ].filter(Boolean).join('\n');
  const edited = timeOf(m.edited_unixtime, m.edited, ctx.timeZone);
  const sentAt = timeOf(m.date_unixtime, m.date, ctx.timeZone);
  return {
    account: o.account,
    sourceId: `${kindOf(chat.type)}${chat.id}/${m.id}`,
    version: edited ?? 'first',
    ...((edited ?? sentAt) ? { versionAt: edited ?? sentAt } : {}),
    kind: call ? 'call' : 'message',
    sender,
    recipients: [isUser && !mine ? me : partner],
    ...(sentAt ? { sentAt } : {}),
    ...(service && !call ? {} : known ? { direction: mine ? ('out' as const) : ('in' as const) } : {}),
    conversation: { id: `${kindOf(chat.type)}${chat.id}`, name: chat.name || (saved ? 'Saved messages' : 'Deleted account') },
    title: call ? callTitle(mine ? 'out' : 'in', seconds, m.discard_reason === 'missed' || m.discard_reason === 'busy' ? m.discard_reason : undefined) : 'Telegram message',
    text,
    original: { name: 'message.json', type: 'application/json', data: JSON.stringify(m) },
    attachments,
    extra: {
      ...(call ? { seconds } : {}),
      ...(m.reply_to_message_id !== undefined ? { 'answer to': `${kindOf(chat.type)}${chat.id}/${m.reply_to_message_id}` } : {}),
      ...(m.forwarded_from !== undefined ? { 'forwarded from': brief(m.forwarded_from ?? 'Deleted account', 300) } : {}),
      ...(m.saved_from ? { 'saved from': brief(m.saved_from, 300) } : {}),
      ...(m.via_bot ? { 'sent with': brief(m.via_bot, 300) } : {}),
      ...(m.author ? { signed: brief(m.author, 300) } : {}),
      ...(edited ? { edited } : {}),
    },
    ...(missing.length ? { lacks: missing.join(', '), never: !mayCome(m, find) } : {}),
  };
}

type Part = { readonly me: string } | { readonly chat: Chat; readonly message: Message };

/** The messages of a result.json, one by one, each with its chat. */
async function* partsOf(f: InFile, signs: { lost: number }): AsyncGenerator<Part> {
  let chat: Chat = {};
  const wanted = (path: readonly string[], first: string): boolean => {
    const last = path[path.length - 1];
    const inList = path.length === 0 || ((path[0] === 'chats' || path[0] === 'left_chats') && path[1] === 'list');
    if (first === '{') {
      // The next chat of the list begins. What was known of the last one doesn't count for it.
      if (path.length === 2 && inList) chat = {};
      return (path.length === 1 && last === 'messages') || (path.length === 3 && path[1] === 'list' && last === 'messages' && (path[0] === 'chats' || path[0] === 'left_chats'));
    }
    if (path.length === 2 && path[0] === 'personal_information' && last === 'user_id') return true;
    const ofChat = path.length === 1 || (path.length === 3 && path[1] === 'list' && (path[0] === 'chats' || path[0] === 'left_chats'));
    return first !== '[' && ofChat && (last === 'id' || last === 'name' || last === 'type');
  };
  for await (const { path, value } of pickJson(await f.stream(), `"${short(f.name)}"`, wanted, signs)) {
    const last = path[path.length - 1];
    if (path[0] === 'personal_information') yield { me: `user${value as number}` };
    else if (last === 'messages') yield { chat, message: value as Message };
    else if (value !== null) chat = { ...chat, [last]: value };
  }
}

async function* result(ctx: ReadCtx, all: Opened, f: InFile, find: (path: string) => InFile | undefined): AsyncGenerator<ExportItem> {
  const signs = { lost: 0 };
  let me: string | undefined;
  let known = false;
  let nobodys = 0;
  for await (const p of partsOf(f, signs)) {
    if ('me' in p) {
      me = p.me;
      continue;
    }
    if (p.chat.id === undefined) {
      nobodys += 1;
      continue;
    }
    known = true;
    const item = all.entry(f, () => itemOf(ctx, { account: me ?? ctx.account, me }, p.chat, p.message, find));
    if (item) yield item;
  }
  if (nobodys && !known) throw new Problem('format', `"${short(f.name)}" is not an export of Telegram: it has messages without a chat.`);
  for (; nobodys; nobodys--) all.entry(f, () => { throw new TypeError('no chat'); });
  nothingLost(short(f.name), signs);
}

/**
 * The files beside a result.json, by the path that stands in it. A path that leads outside of its folder finds nothing.
 * A picture that came alone has lost its folder, but its name has the time in it.
 */
function finder(all: Opened, f: InFile): (path: string) => InFile | undefined {
  const folder = folderOf(f.name);
  const near = all.files.filter((x) => x !== f && (all.from(f) === f ? all.from(x) === x : all.from(x) === all.from(f)));
  const byPath = new Map(near.filter((x) => x.name.startsWith(folder)).map((x) => [x.name.slice(folder.length), x]));
  const alone = new Map(near.filter((x) => all.from(x) === x && /@\d\d-\d\d-\d{4}_/.test(x.name) && !x.name.includes('/')).map((x) => [x.name, x]));
  return (path) => {
    const clean = path.replace(/\\/g, '/');
    return byPath.get(clean) ?? alone.get(lastOf(clean));
  };
}

export default defineReader({
  id: 'telegram-export',
  name: 'Telegram export (ZIP or JSON)',
  endings: ['.zip', '.json'],
  together: true,
  whole: (f) => !isZip(f) && !/\.json$/i.test(f.name),
  beside: (f) => !/\.(json|zip|html?)$/i.test(f.name),
  async look(file, start) {
    if (isZip(file)) {
      const names = await namesInZip(file);
      const folders = [...new Set(names.filter(isResult).map(folderOf))];
      // Everything has to belong to an export, or else the ZIP is opened and each file is looked at by itself.
      if (folders.length && names.every((n) => folders.some((d) => n.startsWith(d))) && names.length > folders.length) return { sure: 95, what: 'An export of Telegram' };
      return names.some(isPage) && names.some((n) => /(^|\/)css\/style\.css$/.test(n)) && names.some((n) => /(^|\/)js\/script\.js$/.test(n)) ? { sure: 90, what: 'An export of Telegram' } : { sure: 0 };
    }
    if (/\.json$/i.test(file.name)) {
      const s = Buffer.from(start).toString('utf8');
      const one = /"messages"\s*:\s*\[/.test(s) && /"type"\s*:\s*"(saved_messages|replies|personal_chat|bot_chat|(private|public)_(group|supergroup|channel))"/.test(s);
      const all = isResult(file.name) && /^\s*\{\s*"about"\s*:/.test(s) && /"(personal_information|chats|left_chats|contacts|sessions)"\s*:\s*\{/.test(s);
      return one || all ? { sure: 95, what: 'An export of Telegram' } : { sure: 0 };
    }
    return FOLDER.test(file.name) ? { sure: 60, what: 'A file of a Telegram export' } : { sure: 0 };
  },
  read: (ctx, files) =>
    readExport(ctx, files, {
      // By itself the file may have another name.
      isList: (f) => isResult(f.name) || (/\.json$/i.test(f.name) && files.includes(f)),
      nothing: (all, name) => new Problem('format', all.some((x) => isPage(x.name)) ? WRONG_FORMAT : `"${short(name)}" is not an export of Telegram.`),
      async *items(ctx, all, lists) {
        for (const f of lists) yield* skipDamaged(ctx, all, f, () => result(ctx, all, f, finder(all, f)));
      },
    }),
});
