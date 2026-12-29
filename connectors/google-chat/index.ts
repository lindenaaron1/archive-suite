/**
 * Google Chat of an organization. A service account reads for each named person (domain-wide delegation). A space with
 * several of them is copied once. New messages, edits and deletions come from the events of a space, older ones from its list.
 */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Captured, type Ctx, type Cursor, type Json, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import { Directory, forPerson, google, googleSteps, keyField, wrongAddress } from '../_shared/google.js';
import { fromMark } from '../_shared/marks.js';
import { walkMany, type Stream } from '../../core/many.js';

export const SCOPES = ['spaces', 'messages', 'memberships'].map((s) => `https://www.googleapis.com/auth/chat.${s}.readonly`).concat('https://www.googleapis.com/auth/directory.readonly');
const EVENT = 'google.workspace.chat.message.v1.';
/** Google keeps events for 28 days. After a longer pause the whole list is compared again. */
const EVENTS_KEPT = 27 * 86_400_000;
const OVERLAP = 10 * 60_000;

interface User {
  readonly name?: string;
  readonly displayName?: string;
  readonly type?: string;
}
interface Space {
  readonly name: string;
  readonly displayName?: string;
  readonly spaceType?: 'SPACE' | 'GROUP_CHAT' | 'DIRECT_MESSAGE';
}
interface Message {
  readonly name: string;
  readonly sender?: User;
  readonly createTime: string;
  readonly lastUpdateTime?: string;
  readonly deleteTime?: string;
  readonly deletionMetadata?: unknown;
  readonly text?: string;
  readonly fallbackText?: string;
  readonly thread?: { readonly name?: string };
  readonly cardsV2?: readonly unknown[];
  readonly attachment?: ReadonlyArray<{ readonly contentName?: string; readonly contentType?: string; readonly source?: string; readonly attachmentDataRef?: { readonly resourceName?: string }; readonly driveDataRef?: { readonly driveFileId?: string } }>;
}
interface EventPage {
  readonly spaceEvents?: ReadonlyArray<Record<string, unknown>>;
  readonly nextPageToken?: string;
}
interface Place {
  /** Events up to here are copied. */
  from: string;
  run?: { to: string; page?: string };
  /** `asGiven`: Google didn't take the order asked for, so the list comes as it is, the oldest first. */
  old?: { open: true; page?: string; asGiven?: boolean };
}

const chat = (ctx: Ctx, person: string): Http => google(ctx, { base: 'https://chat.googleapis.com/v1', person, scopes: SCOPES, api: 'Google Chat API' });
const persons = (ctx: Ctx): string[] => [...new Set(ctx.list('people').map((p) => p.toLowerCase()))];

async function* pages<T>(http: Http, path: string, key: string, query: Record<string, string | number> = {}): AsyncGenerator<T[]> {
  let pageToken: string | undefined;
  do {
    const r = await http.json<Record<string, unknown>>(path, { query: { pageSize: 1000, ...query, pageToken } });
    yield (r[key] as T[] | undefined) ?? [];
    pageToken = (r.nextPageToken as string | undefined) || undefined;
  } while (pageToken);
}

/** A message, and when it was deleted if an event says so. */
type Told = readonly [message: Message, deletedAt?: string];

/** The messages in one event; an event can hold one or many. */
function messagesOf(event: Record<string, unknown>): Told[] {
  const out: Told[] = [];
  for (const [k, v] of Object.entries(event)) {
    if (!/^message.*EventData$/.test(k) || !v || typeof v !== 'object') continue;
    const d = v as { message?: Message; messages?: ReadonlyArray<{ message?: Message }> };
    // Of a deleted message an event gives only its name, the time it was written, and who deleted it.
    const deletedAt = /deleted/i.test(k) ? String(event.eventTime) : undefined;
    for (const { message } of [d, ...(d.messages ?? [])]) {
      if (!message) continue;
      if (deletedAt) out.push([message, message.deleteTime ?? deletedAt]);
      // An older event about a message that is deleted by now has no words either. The deletion has its own event.
      else if (message.deleteTime || !message.deletionMetadata) out.push([message]);
    }
  }
  return out;
}

export default defineConnector({
  id: 'google-chat',
  name: 'Google Chat',
  group: 'chat',
  everyMinutes: 10,
  fields: [
    keyField,
    { id: 'people', label: 'People', kind: 'list', help: 'One address a line. Every space, group chat and direct message in which one of them takes part is copied.', example: 'pat@example.com', check: wrongAddress },
    { id: 'files', label: 'Copy files sent in chats too', kind: 'yes-no', start: 'yes', optional: true, help: 'Files from Google Drive are only named: the connection for Google Drive copies them.' },
  ],
  setup: [
    ...googleSteps([{ name: 'Google Chat API', id: 'chat.googleapis.com' }, { name: 'People API', id: 'people.googleapis.com' }], SCOPES),
    { text: 'Open the Google Chat API in the console, choose Configuration, enter a name such as Archive, a picture address and a description, switch "Interactive features" off, and press Save. Google answers only to projects where this is filled in.', link: { label: 'Configuration of the Chat API', url: 'https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat' } },
    { text: 'Open the Admin console: Apps, Google Workspace, Google Chat, History for chats. Choose On, and take away the tick at "Allow users to change their history setting". Then open Space history there and keep the history of spaces on too. With history off, Google deletes a message after 24 hours and never gives it to this archive. Leave the tick if your people work in several data regions of Google: with history always on, people in different regions can\'t chat with each other.', link: { label: 'Google: chat history on or off', url: 'https://knowledge.workspace.google.com/admin/chat/turn-chat-history-on-or-off-for-an-organization' } },
    { text: 'Add the key file and the people below, then press Test. Google can need up to a day until the entry in the Admin console works.' },
  ],

  async test(ctx) {
    const found: string[] = [];
    const wrong: string[] = [];
    for (const p of persons(ctx)) {
      try {
        const http = chat(ctx, p);
        const r = await http.json<{ spaces?: Space[]; nextPageToken?: string }>('/spaces', { query: { pageSize: 1000 } });
        if (r.spaces?.length) await http.json(`/${r.spaces[0].name}/messages`, { query: { pageSize: 1 } });
        found.push(`${p}: ${r.spaces?.length ?? 0}${r.nextPageToken ? ' or more' : ''} chats`);
      } catch (err) {
        if (!(err instanceof Problem) || !['key', 'permission', 'setup', 'gone'].includes(err.kind)) throw err;
        wrong.push((forPerson(p, err) as Problem).message);
      }
    }
    return wrong.length ? { ok: false, message: wrong.join(' '), found } : { ok: true, message: `Works for ${found.length} ${found.length === 1 ? 'person' : 'people'}.`, found };
  },

  async *pull(ctx, cursor) {
    const spaces = new Map<string, { space: Space; people: string[] }>();
    let trouble: Problem | undefined;
    for (const p of persons(ctx)) {
      try {
        for await (const page of pages<Space>(chat(ctx, p), '/spaces', 'spaces')) {
          for (const s of page) {
            const known = spaces.get(s.name);
            if (known) known.people.push(p);
            else spaces.set(s.name, { space: s, people: [p] });
          }
        }
      } catch (err) {
        if (!(err instanceof Problem) || !['key', 'permission', 'setup', 'gone'].includes(err.kind)) throw err;
        trouble ??= forPerson(p, err) as Problem;
        ctx.problemWith(p, forPerson('', err) as Problem);
      }
    }
    if (trouble && !spaces.size) throw trouble;
    let directory: Directory | undefined;
    const all = new Map([...spaces.values()].map(({ space, people }) => {
      directory ??= new Directory(chat(ctx, people[0]));
      return [space.name.replace(/^spaces\//, ''), spaceOf(ctx, space, people, directory)] as const;
    }));
    const first = [...spaces.values()][0]?.people[0];
    yield* careful(ctx, cursor, {
      ...(first ? { probe: () => chat(ctx, first).json('/spaces', { query: { pageSize: 1 } }) } : {}),
      walk: (care, at) => walkMany(ctx, at, [...all.values()].map((s) => s.stream(care))),
      again: (id, care) => {
        const s = all.get(id.split('/')[0]);
        if (!s) throw new Problem('gone', 'None of the people is in this chat any more.');
        return s.one(id, care);
      },
    });
  },
});

interface OneSpace {
  stream(care: Care): Stream;
  /** One message again, with its files. */
  one(id: string, care: Care): AsyncIterable<Captured>;
}

function spaceOf(ctx: Ctx, space: Space, people: readonly string[], directory: Directory): OneSpace {
  const id = space.name.replace(/^spaces\//, '');
  let who = 0;
  let members: Promise<Person[]> | undefined;

  /** The first of the people who may read this space; the others are tried when one was removed from it. */
  async function ask<T>(fn: (http: Http) => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await fn(chat(ctx, people[who]));
      } catch (err) {
        if (!(err instanceof Problem) || !['permission', 'gone', 'key'].includes(err.kind) || who + 1 >= people.length) throw err;
        who += 1;
      }
    }
  }

  /** A file that nobody may have says nothing about who may read the space. */
  async function file(name: string) {
    const was = who;
    try {
      return await ask((http) => http.stream(`/media/${name}`, { query: { alt: 'media' } }));
    } catch (err) {
      who = was;
      // The right for messages is the one for their files too, and the message came.
      throw err instanceof Problem && err.kind === 'permission' ? new Problem('gone', 'Google doesn\'t give this file to any of the people of this connection.', err.more) : err;
    }
  }

  const everybody = (): Promise<Person[]> =>
    (members ??= (async () => {
      if (space.spaceType === 'SPACE') return [];
      const list = await ask((http) => http.json<{ memberships?: Array<{ member?: User }> }>(`/${space.name}/members`, { query: { pageSize: 100 } }));
      const users = (list.memberships ?? []).map((m) => m.member);
      await directory.learn(users.map((u) => u?.name));
      return users.map((u) => directory.person(u)).filter((p): p is Person => p !== undefined);
    })());

  async function* items(messages: readonly Told[], care: Care): AsyncGenerator<Captured> {
    if (!messages.length) return;
    await directory.learn(messages.map(([m]) => m.sender?.name));
    const all = await everybody();
    for (const [m, deletedAt = m.deleteTime] of messages) {
      // The number of the chat is the account: names of chats and of the company's domain can change.
      const base = { account: id, sourceId: m.name.replace(/^spaces\//, '') };
      const sender = directory.person(m.sender);
      const recipients = all.filter((p) => p.address !== sender?.address);
      const name = space.displayName || (space.spaceType === 'SPACE' ? 'Space' : all.map((p) => p.name ?? p.address).join(', ')) || undefined;
      const common = { ...base, sender, recipients, conversation: { id, ...(name ? { name } : {}) }, title: name };
      const original = { name: 'message.json', type: 'application/json', data: JSON.stringify(m) };
      if (deletedAt) {
        if (await ctx.known(base)) yield { ...common, version: 'deleted', kind: 'deletion', sentAt: deletedAt, original };
        continue;
      }
      const files = m.attachment ?? [];
      const own = files.filter((a) => a.attachmentDataRef?.resourceName);
      const drive = files.filter((a) => a.driveDataRef?.driveFileId);
      const copy = ctx.field('files') !== 'no';
      yield {
        ...common,
        version: versionOf({ text: m.text ?? '', cards: m.cardsV2 ?? [], files: files.map((a) => a.contentName ?? a.driveDataRef?.driveFileId ?? '') }),
        kind: m.lastUpdateTime && (await ctx.known(base)) ? 'edit' : 'message',
        sentAt: m.createTime,
        versionAt: m.lastUpdateTime ?? m.createTime,
        text: m.text || m.fallbackText || '',
        original,
        attachments: copy ? own.map((a, i) => care.file(base.sourceId, a.contentName || `attachment ${i + 1}`, a.contentType ?? 'application/octet-stream', () => file(a.attachmentDataRef!.resourceName!))) : [],
        extra: {
          ...(m.thread?.name ? { thread: m.thread.name.split('/').pop()! } : {}),
          ...(m.lastUpdateTime ? { changedAt: m.lastUpdateTime } : {}),
          ...(drive.length ? { filesInDrive: drive.map((a) => a.contentName ?? a.driveDataRef!.driveFileId).join(', ').slice(0, 1000) } : {}),
          ...(own.length && !copy ? { filesNotCopied: own.length } : {}),
        },
      };
    }
  }

  const one = async function* (sourceId: string, care: Care) {
    yield* items([[await ask((http) => http.json<Message>(`/spaces/${sourceId}`))]], care);
  };
  const stream = (care: Care): Stream => ({
    key: id,
    name: space.displayName || `A chat of ${people[0]}`,
    async *walk(cursor, older) {
      const now = ctx.now().toISOString();
      const s: Place = cursor ? (structuredClone(cursor) as unknown as Place) : { from: now, old: { open: true } };
      const place = (): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(s.run || s.old ? {} : { done: true }) });
      if (cursor && !older) {
        if (Date.parse(now) - Date.parse(s.from) > EVENTS_KEPT) {
          s.old = { open: true };
          s.from = now;
          s.run = undefined;
        } else {
          s.run ??= { to: now };
          const { to } = s.run;
          const start = new Date(Date.parse(s.from) - OVERLAP).toISOString();
          const events = fromMark((pageToken?: string) => ask((http) => http.json<EventPage>(`/${space.name}/spaceEvents`, { query: { pageSize: 100, pageToken, filter: `startTime="${start}" AND endTime="${to}" AND (${['created', 'updated', 'deleted'].map((k) => `eventTypes:"${EVENT}${k}"`).join(' OR ')})` } })), (r) => r.nextPageToken);
          while (s.run) {
            const r = await events(s.run.page);
            yield* items((r.spaceEvents ?? []).flatMap(messagesOf), care);
            if (r.nextPageToken) s.run = { to, page: r.nextPageToken };
            else {
              s.from = to;
              s.run = undefined;
            }
            yield place();
          }
        }
      }
      const from = ctx.since ? new Date(ctx.since).toISOString() : undefined;
      const list = async (pageToken?: string) => {
        const asked = () => ask((http) => http.json<{ messages?: Message[]; nextPageToken?: string }>(`/${space.name}/messages`, { query: { pageSize: 500, orderBy: s.old?.asGiven ? undefined : 'createTime DESC', showDeleted: true, filter: from ? `createTime > "${from}"` : undefined, pageToken } }));
        try {
          return await asked();
        } catch (err) {
          // Google's page names the values of the order, and not how they are joined with the name of the field.
          if (pageToken || !s.old || s.old.asGiven || !(err instanceof Problem) || err.more.status !== 400) throw err;
          s.old = { open: true, asGiven: true };
          return asked();
        }
      };
      const olderPage = fromMark(list, (r) => r.nextPageToken);
      while (s.old) {
        const r = await olderPage(s.old.page);
        let n = 0;
        for await (const item of items((r.messages ?? []).map((m) => [m] as const), care)) {
          yield item;
          // Files take their time. The place stays at the beginning of the page; what is stored isn't fetched again.
          if (item.attachments?.length && ++n % 50 === 0) yield place();
        }
        s.old = r.nextPageToken ? { open: true, page: r.nextPageToken, ...(s.old.asGiven ? { asGiven: true } : {}) } : undefined;
        yield place();
      }
    },
  });
  return { stream, one };
}
