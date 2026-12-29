/** A chat out of WhatsApp ("Export chat"): a text file, alone or in a ZIP with its pictures, films, voice messages and documents. */
import { Problem, type Attachment, type Person } from '../../core/contract.js';
import { nothingLost, textOf, textPieces } from '../../core/encoding.js';
import { sameAddress } from '../../core/readers/_mapping.js';
import { short } from '../../core/readers/_records.js';
import { defineReader, type InFile, type ReadCtx } from '../../core/readers/_reader.js';
import { sha256, versionOf } from '../../core/ids.js';
import { attach, startOf } from '../_shared/export-files.js';
import { readExport, skipDamaged, type ExportItem, type Opened } from '../_shared/export-package.js';
import { linesOf } from '../_shared/lines.js';
import { folderOf, inZip, isZip, lastOf, namesInZip } from '../_shared/packages.js';
import { headOf, OrderFinder, momentOf, shownTime, startsWithMark, unmarked, type Head, type Order } from './lines.js';
import { isDeleted, looksLikeWhatsApp, mediaOf, withoutEdited } from './words.js';

/** A longer message is no message. */
const LONGEST = 5 * 1024 * 1024;
/** WhatsApp itself exports far fewer. With more the time of one run isn't enough to read them. */
const MOST_MESSAGES = 1_000_000;
const isText = (name: string): boolean => /\.txt$/i.test(name);
/** "_chat.txt" is the name on the iPhone; on Android it is that of the chat: "WhatsApp Chat with Kim.txt". */
const isChat = (name: string): boolean => /(^|\/)(_chat|[^/]*(WhatsApp|واتساب|واتساپ)[^/]*)\.txt$/i.test(name);

/** The texts in a ZIP that are chats, if there is nothing beside them that belongs to no chat. */
function chatsIn(names: readonly string[]): string[] {
  const texts = names.filter(isChat);
  const folders = new Set(texts.map(folderOf));
  return names.every((n) => folders.has(folderOf(n))) ? texts : [];
}

/** "WhatsApp Chat - Kim Example (1).zip" gives "Kim Example". Undefined where the name says nothing. */
export function chatNameOf(name: string): string | undefined {
  const s = unmarked(lastOf(name)).replace(/\.(zip|txt)$/i, '').replace(/ ?\(\d{1,3}\)$/, '').trim();
  if (!/whatsapp/i.test(s)) return undefined;
  const dash = /^WhatsApp[ -]\p{L}{1,20} - (.+)$/iu.exec(s);
  if (dash) return dash[1].trim();
  // "WhatsApp Chat with Kim", "Chat de WhatsApp con Kim", "Conversa do WhatsApp com Kim", "WhatsApp-chat met Kim"
  const word = /^(?:\p{L}{1,20} (?:\p{L}{1,6} )?WhatsApp|WhatsApp[ -]\p{L}{1,20}) (?:with|mit|con|avec|com|met|med|z|ze|s|se|cu|с|із|з|dengan|với|kanssa) (.+)$/iu.exec(s);
  return word?.[1].trim();
}

/**
 * In a language whose way of naming a chat isn't known, the whole name of the file still says which chat it is. It has
 * the word WhatsApp in it, in Latin or Arabic letters, or else somebody chose it: "_chat.txt" and "chat 2.txt" say nothing.
 */
function plainNameOf(name: string): string | undefined {
  const s = unmarked(lastOf(name)).replace(/\.(zip|txt)$/i, '').replace(/ ?\(\d{1,3}\)$/, '').trim();
  return /whatsapp|واتساب|واتساپ/i.test(s) && /\p{L}/u.test(s.replace(/whatsapp|واتساب|واتساپ|\bchat\b/gi, '')) ? s : undefined;
}

interface Message {
  readonly head: Head;
  readonly body: string;
}

/** The messages of a file. A line without a beginning of its own goes on with the message before it. */
async function* messagesOf(f: InFile, signs: { lost: number }): AsyncGenerator<Message> {
  let form: string | undefined;
  let head: Head | undefined;
  let lines: string[] = [];
  let length = 0;
  let before = 0;
  for await (const line of linesOf(textPieces(await f.stream(), signs))) {
    const h = headOf(line);
    if (h && (form === undefined || h.form === form)) {
      if (head) yield { head, body: lines.join('\n') };
      form ??= h.form;
      head = h;
      lines = [h.rest];
      length = h.rest.length;
      continue;
    }
    if (!head) {
      if (line.trim() && (before += 1) > 5) throw notOne(f);
      continue;
    }
    if ((length += line.length) > LONGEST) throw new Problem('format', `"${short(f.name)}" holds a message of more than 5 MB. It is damaged, or no chat of WhatsApp.`);
    lines.push(line);
  }
  if (!head) throw notOne(f);
  yield { head, body: lines.join('\n') };
}
const notOne = (f: InFile): Problem => new Problem('format', `"${short(f.name)}" is not a chat that WhatsApp exported, or its beginning is missing.`);

/** "Kim: Hello". A line without a sender is a note of WhatsApp itself. */
function partsOf(body: string): { readonly sender?: string; readonly words: string } {
  const m = /^([^:\n]{1,80}?) ?: ?/.exec(body);
  if (!m) return { words: body };
  const sender = unmarked(m[1]).replace(/^~\s?/, '').trim();
  // A note such as: Kim changed the subject to "Garden: spring"
  if (!sender || /["“”„«»]/.test(sender)) return { words: body };
  return { sender, words: body.slice(m[0].length) };
}

interface Survey {
  readonly order: Order;
  readonly senders: ReadonlySet<string>;
  /** On the iPhone the notes of WhatsApp stand under the name of the chat, and the first one is always there. */
  readonly named?: string;
}

/** Reads all of it once: which number is the day can be known only from the whole file. */
async function survey(ctx: ReadCtx, f: InFile): Promise<Survey> {
  const latest = ctx.now().getTime();
  const finder = new OrderFinder(latest);
  const senders = new Set<string>();
  let named: string | undefined;
  let count = 0;
  let latestHour = 0;
  let unknown: string | undefined;
  for await (const { head, body } of messagesOf(f, { lost: 0 })) {
    finder.add(head);
    const p = partsOf(body);
    if (!count && p.sender && startsWithMark(p.words)) named = p.sender;
    // Behind the mark stand the notes of WhatsApp under the name of the chat, but also the files that a person sent.
    const media = p.sender && startsWithMark(p.words) ? mediaOf(p.words, () => false) : undefined;
    if (p.sender && (!media || p.sender !== named || media.names.length || media.omitted) && senders.size < 5000) senders.add(p.sender);
    latestHour = Math.max(latestHour, head.hour);
    unknown ??= head.unknown;
    if ((count += 1) > MOST_MESSAGES) throw new Problem('format', `"${short(f.name)}" holds more than ${MOST_MESSAGES.toLocaleString('en-US')} messages. That is too much to be read at once, and far more than WhatsApp exports of one chat.`);
  }
  if (unknown && latestHour <= 12) throw new Problem('format', `In "${short(f.name)}" the word "${unknown.slice(0, 20)}" stands beside the times, and this program doesn't know whether it means the morning or the afternoon. Set the phone to 24 hours, and export the chat again.`);
  const chosen = ctx.mapping?.options?.dateOrder;
  const order = finder.order() ?? (chosen === 'dmy' || chosen === 'mdy' ? chosen : undefined);
  if (order === 'both') throw new Problem('format', `The dates in "${short(f.name)}" contradict each other: some have the day first, others the month. It is damaged, or it was put together from two exports.`);
  if (!order) throw new Problem('format', `In "${short(f.name)}" it can't be told which number is the day and which is the month, for example ${await example(f)}. Put this file in on the page Upload, and say there which of them comes first. Or export the chat again once it has a message from after the 12th of a month.`);
  return { order, senders, ...(named ? { named } : {}) };
}

async function example(f: InFile): Promise<string> {
  for await (const { head: h } of messagesOf(f, { lost: 0 })) if (h.a !== h.b) return `${h.a}/${h.b}/${h.year}`;
  return 'in the first line';
}

/** Enough of a chat to ask a person about its dates. */
const LOOKED_AT = 10 * 1024 * 1024;

/** A date of this chat as it stands there, if nothing in it shows which number is the day. */
async function unclearDate(f: InFile): Promise<string | undefined> {
  const finder = new OrderFinder(Date.now());
  let first: string | undefined;
  let read = 0;
  for await (const { head, body } of messagesOf(f, { lost: 0 })) {
    finder.add(head);
    if (!head.yearFirst && head.a !== head.b) first ??= `${head.a}/${head.b}/${head.year}`;
    if ((read += body.length + 20) > LOOKED_AT) break;
  }
  return finder.order() === undefined ? first : undefined;
}

async function* chat(ctx: ReadCtx, f: InFile, all: Opened, packed?: string): AsyncGenerator<ExportItem> {
  const found = await survey(ctx, f);
  const files = new Map(all.files.filter((x) => x !== f && all.from(x) === (all.from(f) === f ? x : all.from(f)) && folderOf(x.name) === folderOf(f.name)).map((x) => [lastOf(x.name).normalize('NFC'), x]));
  const fileOf = (name: string): InFile | undefined => files.get(name.normalize('NFC'));
  const there = (name: string): boolean => fileOf(name) !== undefined;
  const folder = folderOf(f.name).slice(0, -1);
  const people = [...found.senders].sort();
  const name = chatNameOf(f.name) ?? (folder ? chatNameOf(folder) : packed ? chatNameOf(packed) : undefined) ?? found.named;
  const isOwn = (who: string): boolean => ctx.own.some((o) => sameAddress(o, who));
  // In a chat of two the other one has the name of the chat. So each message that isn't from there is the person's own.
  const two = name !== undefined && people.length <= 2 && people.some((p) => p.toLowerCase() === name.toLowerCase());
  const me = people.find(isOwn) ?? (two && people.length === 2 ? people.find((p) => p.toLowerCase() !== name.toLowerCase()) : undefined);
  const conversation = { id: name ?? plainNameOf(f.name) ?? (packed ? plainNameOf(packed) : undefined) ?? `chat of ${people.join(', ')}`.slice(0, 300), name: name ?? (people.filter((p) => p !== me).join(', ').slice(0, 300) || 'WhatsApp chat') };
  const group = people.filter((p) => p !== me).length > 1 || (name !== undefined && !two && people.length > 0);
  const mine: Person = { name: me ?? ctx.own[0] ?? ctx.account };

  const seen = new Map<string, number>();
  const signs = { lost: 0 };
  let nth = 0;
  let strange = 0;
  let last = '';
  let latest: string | undefined;
  for await (const { head, body } of messagesOf(f, signs)) {
    const shown = shownTime(head, found.order);
    if (!shown) {
      strange += 1;
      continue;
    }
    nth = shown === last ? nth + 1 : 0;
    last = shown;
    const { sender, words } = partsOf(body);
    const { text: said, edited } = withoutEdited(words);
    const media = mediaOf(said, there);
    const own = sender !== undefined && (sender === me || isOwn(sender));
    const direction = sender === undefined ? undefined : own ? 'out' : me !== undefined || two ? 'in' : undefined;
    const have: Attachment[] = [];
    const missing: string[] = [];
    for (const n of media.names) {
      const file = fileOf(n);
      if (file) have.push(attach(file));
      else missing.push(lastOf(n));
    }
    // Made from what the phone showed, not from the moment: another time zone in the settings must not make all of it new.
    const key = sha256(JSON.stringify([conversation.id, shown, sender ?? '', unmarked(said).trim()])).slice(0, 32);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    latest = momentOf(shown, ctx.timeZone, nth, latest);
    yield {
      account: ctx.account,
      sourceId: n === 1 ? key : `${key} ${n}`,
      version: versionOf({ files: media.names.length, edited }),
      kind: 'message',
      sender: sender === undefined ? { name: 'WhatsApp' } : own ? { ...mine, name: sender } : { name: sender },
      recipients: sender === undefined ? [] : group ? [{ name: conversation.name }] : [own ? { name: conversation.name } : mine],
      sentAt: latest,
      ...(direction ? { direction } : {}),
      conversation,
      title: 'WhatsApp message',
      text: missing.length ? [media.text, ...missing].filter(Boolean).join('\n') : media.text,
      original: { name: 'message.txt', type: 'text/plain', data: `${shown} (as the phone showed it)\n${body}` },
      attachments: have,
      extra: {
        ...(edited ? { note: 'Edited in WhatsApp' } : sender !== undefined && isDeleted(said) ? { note: 'Deleted in WhatsApp by its writer' } : sender === undefined || (startsWithMark(words) && !media.names.length && !media.omitted) ? { note: 'Written by WhatsApp itself' } : {}),
        ...(!missing.length && media.omitted ? { filesNotInExport: 'The chat was exported without its media.' } : {}),
      },
      // WhatsApp packs a chat and its files in one go, so what isn't in the ZIP file will not come later.
      ...(missing.length ? { lacks: missing.join(', '), never: all.from(f) !== f } : {}),
    };
  }
  if (!latest) throw new Problem('format', `"${short(f.name)}" has dates that don't exist. It is damaged, or no chat of WhatsApp.`);
  for (; strange; strange--) all.entry(f, () => { throw new TypeError('no such day'); });
  nothingLost(short(f.name), signs);
}

/** A text that came by itself. Its name may be another one. */
function lookAt(name: string, start: Uint8Array | string): { readonly sure: number; readonly what?: string } {
  if (!isText(name)) return { sure: 0 };
  const s = typeof start === 'string' ? start : textOf(start);
  if (!s.split('\n', 40).some((l) => headOf(l.replace(/\r$/, '')))) return { sure: 0 };
  if (isChat(name)) return { sure: 96, what: 'A WhatsApp chat' };
  return looksLikeWhatsApp(s) ? { sure: 80, what: 'A WhatsApp chat' } : { sure: 20, what: 'A text with times' };
}

export default defineReader({
  id: 'whatsapp-export',
  name: 'WhatsApp chat (ZIP or .txt)',
  endings: ['.zip', '.txt'],
  together: true,
  whole: (f) => !isZip(f) && !isText(f.name),
  beside: (f) => !isZip(f),
  look: async (file, start) => (isZip(file) ? (chatsIn(await namesInZip(file)).length ? { sure: 96, what: 'A WhatsApp chat' } : { sure: 0 }) : lookAt(file.name, start)),
  async unclearDate(file) {
    if (!isZip(file) && !isText(file.name)) return undefined;
    for (const f of isZip(file) ? (await inZip(file)).filter((x) => isChat(x.name)) : [file]) {
      const date = await unclearDate(f);
      if (date) return date;
    }
    return undefined;
  },
  read: (ctx, files) => {
    const alone = new Set(files);
    // A text beside others may be a document that was sent. One that came with nothing else is meant to be the chat.
    const only = files.filter((f) => isText(f.name)).length === 1;
    return readExport(ctx, files, {
      isList: async (f) => isChat(f.name) || (alone.has(f) && isText(f.name) && (only || lookAt(f.name, await startOf(f, 65_536)).sure >= 20)),
      nothing: (_all, name) => new Problem('format', `"${short(name)}" holds no chat of WhatsApp.`),
      async *items(ctx, all, lists) {
        for (const f of lists) {
          const from = all.from(f);
          const single = from !== f && lists.filter((x) => all.from(x) === from).length === 1;
          yield* skipDamaged(ctx, all, f, () => chat(ctx, f, all, single ? from.name : undefined));
        }
      },
    });
  },
});
