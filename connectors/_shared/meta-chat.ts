/** Chats of a Facebook Page (Messenger) and of an Instagram account: the same requests and the same webhook at both. */
import { isGeneral, type Care } from '../../core/careful/care.js';
import { Problem, type Attachment, type Captured, type Ctx, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { timeStream, type Stream } from '../../core/many.js';
import { hookFile } from './hook-files.js';
import { endingOf, metaFile, metaTime, nextMark, type GiveFile, type Paging } from './meta.js';

export interface Chat {
  readonly http: Http;
  readonly platform: 'messenger' | 'instagram';
  /** The Page or the professional account itself. Its number is the account in the archive. */
  readonly own: { readonly id: string; readonly name: string };
}

interface Who {
  readonly id?: string;
  readonly name?: string;
  readonly username?: string;
}
interface MetaFile {
  readonly name?: string;
  readonly mime_type?: string;
  readonly file_url?: string;
  readonly image_data?: { readonly url?: string; readonly animated_gif_url?: string };
  readonly video_data?: { readonly url?: string };
}
interface Message {
  readonly id: string;
  readonly created_time?: string;
  readonly from?: Who;
  readonly to?: { readonly data?: readonly Who[] };
  readonly message?: string;
  readonly attachments?: { readonly data?: readonly MetaFile[] };
  readonly shares?: { readonly data?: ReadonlyArray<{ readonly name?: string; readonly description?: string; readonly url?: string; readonly link?: string }> };
  readonly is_unsupported?: boolean;
}
interface Conversation {
  readonly id: string;
  readonly updated_time?: string;
}
interface MessageList {
  readonly data?: readonly Message[];
  readonly paging?: Paging;
}
/** One entry of `messaging` or `standby` in a webhook. */
export interface ChatEvent {
  readonly sender?: { readonly id?: string };
  readonly recipient?: { readonly id?: string };
  readonly timestamp?: number;
  readonly message?: {
    readonly mid?: string;
    readonly text?: string;
    readonly is_echo?: boolean;
    readonly is_deleted?: boolean;
    readonly is_unsupported?: boolean;
    readonly reply_to?: { readonly mid?: string };
    readonly attachments?: ReadonlyArray<{ readonly type?: string; readonly payload?: { readonly url?: string; readonly title?: string } }>;
  };
  readonly message_edit?: { readonly mid: string; readonly text?: string; readonly num_edit?: number };
  readonly postback?: { readonly mid?: string; readonly title?: string };
}

/** Meta gives the words of the newest 20 messages of a chat, and only the number and the time of all others. */
const NEWEST = 20;
const TOO_LATE = 'Meta gives the words of a message only as long as it is one of the newest 20 of its chat, and didn\'t send this one by itself.';
const DAY = 86_400_000;
const FIELDS = 'id,created_time,from,to,message,attachments,shares{name,description,url},is_unsupported';
const NAMES = { messenger: 'Messenger', instagram: 'Instagram' };
const UNSUPPORTED = 'Meta doesn\'t pass on what this message holds.';

const person = (w?: Who): Person => ({ ...(w?.name || w?.username ? { name: w.name ?? `@${w.username}` } : {}), ...(w?.id ? { address: w.id } : {}) });
const json = (data: unknown) => ({ name: 'message.json', type: 'application/json', data: JSON.stringify(data) });

/** Who wrote to whom. A chat is named by the other person, because a webhook doesn't say its number. */
function sides(c: Chat, out: boolean, other: Person): Pick<Captured, 'account' | 'sender' | 'recipients' | 'direction' | 'conversation'> {
  const own: Person = { name: c.own.name, address: c.own.id };
  const id = other.address ?? other.name;
  return { account: c.own.id, sender: out ? own : other, recipients: [out ? other : own], direction: out ? 'out' : 'in', ...(id ? { conversation: { id, ...(other.name ? { name: other.name } : {}) } } : {}) };
}

/** A message on the list of things to look at again. */
const messageKey = (c: Chat, id: string): string => `m|${c.own.id}|${id}`;
const chatKey = (c: Chat, id: string): string => `t|${c.own.id}|${id}`;

function toItem(ctx: Ctx, c: Chat, m: Message, give: GiveFile): Captured {
  const out = m.from?.id === c.own.id || (m.from?.username !== undefined && m.from.username === c.own.name);
  const shares = (m.shares?.data ?? []).map((s) => [s.name, s.description, s.url ?? s.link].filter(Boolean).join('\n'));
  const files = (m.attachments?.data ?? []).flatMap((f, i): Attachment[] => {
    const kind = f.image_data ? 'picture' : f.video_data ? 'video' : 'file';
    const type = f.mime_type ?? (f.image_data ? 'image/jpeg' : f.video_data ? 'video/mp4' : undefined);
    return metaFile(ctx, give, f.name || `${kind} ${i + 1}${endingOf(type)}`, f.file_url ?? f.image_data?.animated_gif_url ?? f.image_data?.url ?? f.video_data?.url, type);
  });
  return {
    ...sides(c, out, person(out ? m.to?.data?.[0] : m.from)),
    sourceId: m.id,
    kind: 'message',
    version: 'first',
    sentAt: metaTime(m.created_time),
    versionAt: metaTime(m.created_time),
    title: `${NAMES[c.platform]} message`,
    text: [m.message, ...shares].filter(Boolean).join('\n\n'),
    original: json(m),
    attachments: files,
    extra: m.is_unsupported ? { note: UNSUPPORTED } : {},
  };
}

/** The newest chats, first the one that changed last. Test asks the same. */
export const chatPage = (c: Chat, after?: string) => c.http.json<{ data?: Conversation[]; paging?: Paging }>(`/${c.own.id}/conversations`, { query: { platform: c.platform, fields: 'id,updated_time', limit: 10, after } });

/**
 * What is new in one chat. `from`: the last look. When more was written since then than Meta still gives, the archive
 * keeps a note for each message whose words are lost, so that nobody takes the chat for complete.
 */
async function* newIn(ctx: Ctx, c: Chat, chat: string, from: string, care: Care): AsyncGenerator<Captured> {
  const give = (id: string): GiveFile => (name, type, open) => care.file(messageKey(c, id), name, type, open);
  const list = async (fields: string) => (await c.http.json<{ messages?: MessageList }>(`/${encodeURIComponent(chat)}`, { query: { fields: `messages${fields}` } })).messages ?? {};
  const known = async (m: Message) => (await ctx.known({ account: c.own.id, sourceId: m.id, version: 'first' })) || ctx.known({ account: c.own.id, sourceId: m.id, version: 'lost' });
  const wanted = (m: Message) => !(ctx.since && (metaTime(m.created_time) ?? '') < ctx.since);
  const newest = await list(`.limit(${NEWEST}){${FIELDS}}`);
  const fresh: Message[] = [];
  let met = false;
  for (const m of newest.data ?? []) {
    met = await known(m);
    if (!met && m.from && wanted(m)) fresh.push(m);
  }
  const between: Message[] = [];
  // At the first look at all chats there is no gap to find: how far Meta goes back is said on the page of the connection.
  if (!met && Date.parse(from) > Date.parse(ctx.since ?? '2000-01-01')) {
    try {
      for (let after = nextMark(newest.paging); after && !met; ) {
        const more = await list(`.limit(100).after(${after}){id,created_time}`);
        for (const m of more.data ?? []) {
          met = (metaTime(m.created_time) ?? '') < from || (await known(m));
          if (met) break;
          if (wanted(m)) between.push(m);
        }
        after = nextMark(more.paging);
      }
    } catch (err) {
      // The words that Meta still gives are copied in any case.
      if (isGeneral(err)) throw err;
      ctx.problemWith(`Older messages of ${NAMES[c.platform]}`, err);
    }
  }
  const other = person((newest.data ?? []).flatMap((m) => [m.from, ...(m.to?.data ?? [])]).find((w) => w && w.id !== c.own.id && w.username !== c.own.name));
  for (const m of between.reverse()) {
    const { sender: _, recipients: __, direction: ___, ...rest } = sides(c, false, other);
    yield { ...rest, sourceId: m.id, kind: 'message', version: 'lost', sentAt: metaTime(m.created_time), title: `${NAMES[c.platform]} message without its words`, text: TOO_LATE, original: json(m), extra: { incomplete: true } };
  }
  for (const m of fresh.reverse()) yield toItem(ctx, c, m, give(m.id));
}

const all = async (list: AsyncIterable<Captured>): Promise<Captured[]> => {
  const out: Captured[] = [];
  for await (const x of list) out.push(x);
  return out;
};

/** The chats that changed since the last look. A chat that is refused doesn't stop the others. */
export function chatStream(ctx: Ctx, key: string, c: Chat, care: Care, probe: () => Promise<unknown>): Stream {
  const name = `${NAMES[c.platform]} of ${c.own.name}`;
  return timeStream<{ readonly chat: Conversation; readonly from: string }>(ctx, key, name, {
    // The list can't be asked by time. It begins with the newest chat, so one step reaches back to the first one.
    days: 40_000,
    overlapMinutes: 60,
    page: async ({ from, to, next }) => {
      const r = await chatPage(c, next);
      const list = (r.data ?? []).map((chat) => ({ chat, from, at: metaTime(chat.updated_time) }));
      const oldest = list.at(-1)?.at;
      return { items: list.filter(({ at }) => !at || (at >= from && at <= to)), next: oldest !== undefined && oldest < from ? undefined : nextMark(r.paging) };
    },
    each: async ({ chat, from }) => {
      try {
        return await all(newIn(ctx, c, chat.id, from, care));
      } catch (err) {
        if ((await care.own(err)).kind === 'gone') return undefined;
        // Is it this chat, or Meta as a whole?
        await probe();
        await care.miss(chatKey(c, chat.id), `A chat of ${name}`, err);
        return undefined;
      }
    },
  });
}

/** What waits on the list: a chat that was refused, or a message without one of its files. */
export async function chatAgain(ctx: Ctx, c: Chat, key: string, care: Care): Promise<Captured | Captured[] | undefined> {
  const [kind, , id] = key.split('|');
  if (kind === 't') return all(newIn(ctx, c, id, new Date(ctx.now().getTime() - 15 * DAY).toISOString(), care));
  const m = await c.http.json<Message>(`/${encodeURIComponent(id)}`, { query: { fields: FIELDS } });
  if (!m.from) throw new Problem('gone', TOO_LATE);
  return { ...toItem(ctx, c, m, (name, type, open) => care.file(key, name, type, open)), completes: true };
}

const EVENT_FILES: Record<string, readonly [string, string?]> = {
  image: ['picture.jpg', 'image/jpeg'], sticker: ['sticker.png', 'image/png'], video: ['video.mp4', 'video/mp4'], reel: ['reel.mp4', 'video/mp4'], ig_reel: ['reel.mp4', 'video/mp4'], audio: ['sound.mp4', 'audio/mp4'], story_mention: ['story'],
};
const lastPart = (url?: string): string | undefined => (url && URL.canParse(url) ? decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '') || undefined : undefined);

/** One event of a webhook. Looks the message up for the names; if that doesn't work, keeps it as the webhook told it. */
export async function chatEvent(ctx: Ctx, c: Chat, e: ChatEvent): Promise<Captured[]> {
  const out = e.sender?.id === c.own.id || e.message?.is_echo === true;
  const other: Person = { ...((out ? e.recipient : e.sender)?.id ? { address: (out ? e.recipient : e.sender)!.id } : {}) };
  const base = { ...sides(c, out, other), sentAt: metaTime(e.timestamp), versionAt: metaTime(e.timestamp), original: json(e) };
  const give = (id: string): GiveFile => (name, type, open) => hookFile(ctx, messageKey(c, id), '', { name, type }, open);
  if (e.message_edit) {
    const { mid, text, num_edit } = e.message_edit;
    return [{ ...base, sourceId: mid, kind: 'edit', version: `edit ${num_edit ?? e.timestamp}`, title: `${NAMES[c.platform]} message`, text: text ?? '' }];
  }
  const m = e.message;
  const id = m?.mid ?? e.postback?.mid;
  if (!id) return [];
  if (m?.is_deleted) return [{ ...base, sourceId: id, kind: 'deletion', version: 'deleted', title: `${NAMES[c.platform]} message taken back by its writer` }];
  if (await ctx.known({ account: c.own.id, sourceId: id, version: 'first' })) return [];
  if (m) {
    try {
      const full = await c.http.json<Message>(`/${encodeURIComponent(id)}`, { query: { fields: FIELDS } });
      if (full.from && full.id === id) return [toItem(ctx, c, full, give(id))];
    } catch (err) {
      if (isGeneral(err)) throw err;
    }
  }
  return [
    {
      ...base,
      sourceId: id,
      kind: 'message',
      version: 'first',
      title: `${NAMES[c.platform]} message`,
      text: m?.text ?? e.postback?.title ?? '',
      attachments: (m?.attachments ?? []).flatMap((a, i) => {
        const [name, type] = EVENT_FILES[a.type ?? ''] ?? [lastPart(a.payload?.url) ?? 'file'];
        return ['share', 'template', 'fallback'].includes(a.type ?? '') ? [] : metaFile(ctx, give(id), i ? `${i + 1} ${name}` : name, a.payload?.url, type);
      }),
      extra: { ...(m?.reply_to?.mid ? { 'answer to': m.reply_to.mid } : {}), ...(m?.is_unsupported ? { note: UNSUPPORTED } : {}) },
    },
  ];
}
