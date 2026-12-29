/**
 * The export of Skype that a person still has: "8_name_export.tar" with messages.json and, if it was chosen, the files
 * that were sent. Microsoft never described the fields; they are read as the exports have them.
 */
import { Problem, type Attachment, type Person } from '../../core/contract.js';
import { nothingLost } from '../../core/encoding.js';
import { short } from '../../core/readers/_records.js';
import { defineReader, type InFile, type ReadCtx } from '../../core/readers/_reader.js';
import { htmlToText, typeOfName } from '../../core/text.js';
import { readTime } from '../../core/time.js';
import { callTitle } from '../_shared/calls.js';
import { attach } from '../_shared/export-files.js';
import { isPackage, readExport, skipDamaged, type ExportItem, type Opened } from '../_shared/export-package.js';
import { pickJson } from '../_shared/json-pick.js';
import { isZip, lastOf, namesInZip } from '../_shared/packages.js';

interface Message {
  readonly id?: string;
  readonly displayName?: string | null;
  readonly originalarrivaltime?: string;
  readonly messagetype?: string;
  readonly content?: string | null;
  readonly conversationid?: string;
  readonly from?: string;
  readonly properties?: { readonly edittime?: string | number; readonly deletetime?: string | number } | null;
  readonly amsreferences?: readonly string[] | null;
}
interface Chat {
  readonly id?: string;
  readonly displayName?: string | null;
  readonly threadProperties?: { readonly topic?: string; readonly members?: string } | null;
}

const isTar = (f: Pick<InFile, 'name'>): boolean => /\.tar$/i.test(f.name);
const isMessages = (name: string): boolean => /(^|\/)messages\.json$/i.test(name);
const isExport = (s: string): boolean => /"conversations"\s*:\s*\[/.test(s) && /"(userId|exportDate|MessageList)"\s*:/.test(s);
const isTarName = (name: string): boolean => /(^|\/)8_[^/]*_export( ?\(\d+\))?\.tar$/i.test(name);

/** "8:live:pat" is an account of Skype, "4:+15555550101" a phone number, "19:...@thread.skype" a group. */
const bare = (id: string): string => id.replace(/^.*\/contacts\//, '').replace(/^\d{1,2}:/, '');
/** One value of an element, such as v="photo.jpg". */
const valueIn = (xml: string, name: string): string => unescaped(new RegExp(`\\b${name}\\s*=\\s*"([^"]{1,500})"`, 'i').exec(xml)?.[1] ?? '');
const inside = (xml: string, tag: string): string[] => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^<>]{0,500})?>([^<]{0,1000})</${tag}>`, 'gi'))].map((m) => unescaped(m[1]));
const unescaped = (s: string): string => (s.includes('&') ? htmlToText(s) : s).trim();

/** What happened in a group, in words. */
const EVENTS: Readonly<Record<string, string>> = { AddMember: 'Added to the group', DeleteMember: 'Removed from the group, or left it', TopicUpdate: 'New name of the group', PictureUpdate: 'New picture of the group', RoleUpdate: 'New role in the group', HistoryDisclosedUpdate: 'Setting changed: older messages for new members', JoiningEnabledUpdate: 'Setting changed: joining with a link' };

const NUMBERED = /^(\d-[a-z0-9]+-d\d{1,3}-[0-9a-f]+)\b/i;
/** The files of the export by the number that Skype gave them. "0-weu-d1-abc.1.jpg" has the number "0-weu-d1-abc". */
function filesByNumber(files: readonly InFile[]): Map<string, InFile> {
  const out = new Map<string, InFile>();
  for (const f of files) {
    const name = lastOf(f.name);
    const id = NUMBERED.exec(name)?.[1].toLowerCase();
    // Beside a file stands a small one that only describes it.
    if (id && !/\.json$/i.test(name) && (!out.has(id) || out.get(id)!.size < f.size)) out.set(id, f);
  }
  return out;
}

/** Skype writes its times in UTC, also where no zone stands beside them. */
const timeOf = (t: unknown): string | undefined => (typeof t === 'string' || typeof t === 'number' ? readTime(String(t), 'UTC') : undefined);

interface Whose {
  readonly user: string;
  readonly names: ReadonlyMap<string, string>;
  readonly files: ReadonlyMap<string, InFile>;
}

function itemOf(ctx: ReadCtx, w: Whose, chat: Chat, m: Message): ExportItem | undefined {
  const chatId = chat.id ?? m.conversationid;
  if (!chatId || !m.id) return undefined;
  const type = m.messagetype ?? '';
  const content = m.content ?? '';
  const from = m.from ?? '';
  const deleted = timeOf(m.properties?.deletetime);
  const edited = timeOf(m.properties?.edittime);
  const mine = from !== '' && bare(from) === bare(w.user);
  const person = (id: string, name?: string | null): Person => {
    const n = name || w.names.get(bare(id));
    return { ...(n ? { name: n } : {}), address: bare(id) };
  };
  const isGroup = /^19:/.test(chatId);
  const chatName = chat.threadProperties?.topic || chat.displayName || (isGroup ? 'Group chat' : bare(chatId));
  const missing: string[] = [];
  const attachments: Attachment[] = [];
  let text: string;
  let seconds: number | undefined;
  const call = type === 'Event/Call';
  if (call) {
    seconds = Math.round(Math.max(0, ...inside(content, 'duration').slice(0, 1000).map(Number).filter(Number.isFinite)));
    text = '';
  } else if (/^ThreadActivity\//.test(type)) {
    const what = EVENTS[type.slice(15)] ?? type.slice(15);
    text = [what, [...inside(content, 'target').map((t) => w.names.get(bare(t)) ?? bare(t)), ...(/Topic|Role/.test(type) ? inside(content, 'value') : [])].filter(Boolean).join(', ')].filter(Boolean).join(': ');
  } else if (/<URIObject\b/i.test(content)) {
    const uri = valueIn(content, 'uri') || valueIn(content, 'doc_id');
    const id = /(\d-[a-z0-9]+-d\d{1,3}-[0-9a-f]+)/i.exec(uri)?.[1].toLowerCase();
    const mark = /<OriginalName\b[^<>]{0,600}>/i.exec(content)?.[0] ?? '';
    const name = lastOf((valueIn(mark, 'v') || valueIn(content, 'originalName')).replace(/\\/g, '/'));
    const f = id ? w.files.get(id) : undefined;
    if (f) attachments.push({ ...attach(f, name || undefined), type: name ? typeOfName(name) : (f.type ?? typeOfName(f.name)) });
    else missing.push(name || 'a file without a name');
    text = name;
  } else {
    // An answer repeats the words before it. The marks around them are for the program alone.
    text = type === 'Text' ? content : htmlToText(content.replace(/<legacyquote>[^<]{0,500}<\/legacyquote>/gi, '\n').replace(/<e_m\b[^<>]{0,500}>(?:<\/e_m>)?/gi, ''));
  }
  const sentAt = timeOf(m.originalarrivaltime) ?? (/^\d{13}$/.test(m.id) ? timeOf(m.id) : undefined);
  const changed = deleted ?? edited;
  return {
    account: w.user || ctx.account,
    sourceId: `${chatId}/${m.id}`,
    version: changed ?? 'first',
    ...((changed ?? sentAt) ? { versionAt: changed ?? sentAt } : {}),
    kind: call ? 'call' : 'message',
    sender: from ? person(from, m.displayName) : { name: 'Skype' },
    recipients: [isGroup ? { name: chatName, address: chatId } : mine ? person(chatId, chat.displayName) : person(w.user || ctx.account)],
    ...(sentAt ? { sentAt } : {}),
    ...(/^ThreadActivity\//.test(type) || !from || !w.user ? {} : { direction: mine ? ('out' as const) : ('in' as const) }),
    conversation: { id: chatId, name: chatName },
    title: call ? callTitle(mine ? 'out' : 'in', seconds, /type="missed"/.test(content) ? 'missed' : undefined) : 'Skype message',
    text,
    original: { name: 'message.json', type: 'application/json', data: JSON.stringify(m) },
    attachments,
    extra: {
      ...(seconds !== undefined ? { seconds } : {}),
      ...(deleted ? { note: 'Deleted in Skype by its writer', deleted } : edited ? { edited } : {}),
    },
    ...(missing.length ? { lacks: missing.join(', ') } : {}),
  };
}

async function* chats(ctx: ReadCtx, all: Opened, f: InFile, byNumber: ReadonlyMap<string, InFile>): AsyncGenerator<ExportItem> {
  const signs = { lost: 0 };
  const names = new Map<string, string>();
  let user = '';
  let chat: Chat = {};
  const wanted = (path: readonly string[], first: string): boolean => {
    if (path.length === 1) {
      if (path[0] === 'conversations' && first === '{') chat = {};
      return path[0] === 'userId' && first === '"';
    }
    if (path.length !== 2 || path[0] !== 'conversations') return false;
    return path[1] === 'MessageList' ? first === '{' : (path[1] === 'id' || path[1] === 'displayName') ? first === '"' : path[1] === 'threadProperties' && first === '{';
  };
  let known = false;
  for await (const { path, value } of pickJson(await f.stream(), `"${short(f.name)}"`, wanted, signs)) {
    if (path[0] === 'userId') {
      user = value as string;
      known = true;
    } else if (path[1] !== 'MessageList') {
      known = true;
      chat = { ...chat, [path[1]]: value };
      if (chat.id && chat.displayName && !/^19:/.test(chat.id)) names.set(bare(chat.id), chat.displayName);
    } else {
      const item = all.entry(f, () => itemOf(ctx, { user, names, files: byNumber }, chat, value as Message));
      if (item) yield item;
    }
  }
  if (!known) throw new Problem('format', `"${short(f.name)}" is not an export of Skype.`);
  nothingLost(short(f.name), signs);
}

export default defineReader({
  id: 'skype-export',
  name: 'Skype export (.tar, ZIP or messages.json)',
  endings: ['.tar', '.zip', '.json'],
  together: true,
  // The messages and the files can be exported apart from each other.
  parts: true,
  whole: (f) => !isPackage(f) && !/\.json$/i.test(f.name),
  beside: (f) => NUMBERED.test(lastOf(f.name)) && !/\.json$/i.test(f.name),
  async look(file, start) {
    const s = Buffer.from(start).toString('utf8');
    if (isTar(file)) return isTarName(file.name) || isExport(s) ? { sure: 95, what: 'An export of Skype' } : { sure: 0 };
    if (isZip(file)) {
      const names = await namesInZip(file);
      return names.every((n) => isMessages(n) || /(^|\/)(endpoints\.json$|media\/)/i.test(n)) && names.some((n) => NUMBERED.test(lastOf(n)) || (isMessages(n) && names.length > 1)) ? { sure: 92, what: 'An export of Skype' } : { sure: 0 };
    }
    return /\.json$/i.test(file.name) && isExport(s) ? { sure: 95, what: 'An export of Skype' } : { sure: 0 };
  },
  read: (ctx, files) =>
    readExport(ctx, files, {
      isList: (f) => isMessages(f.name) || (/\.json$/i.test(f.name) && files.includes(f)),
      nothing: (all, name) => new Problem('format', filesByNumber(all).size ? `"${short(name)}" holds only the files of Skype, without the messages. Bring it together with the export of the conversations. If you enter an account by Upload, enter the same one for both.` : `"${short(name)}" is not an export of Skype.`),
      async *items(ctx, all, lists) {
        const byNumber = filesByNumber(all.files);
        for (const f of lists) yield* skipDamaged(ctx, all, f, () => chats(ctx, all, f, byNumber));
      },
    }),
});
