/** Webex messages of a whole organization, read as compliance events: written, changed and deleted, also in meetings, and texts. */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Attachment, type Captured, type Ctx, type Person } from '../../core/contract.js';
import { versionOf } from '../../core/ids.js';
import { htmlToText } from '../../core/text.js';
import { timeStream, walkMany } from '../../core/many.js';
import { ACCOUNT, olderMayBeClosed, webex, webexFields, webexSignIn, webexSteps, type Webex } from '../_shared/webex.js';

const SCOPES = ['spark-compliance:events_read', 'spark-compliance:messages_read', 'spark-compliance:rooms_read', 'spark-compliance:memberships_read'];
const DENIED = 'Webex doesn\'t allow this. The person who signed in has to be a compliance officer (step 1), and the integration needs all the scopes of step 3.';

interface Message {
  readonly id?: string;
  readonly roomId?: string;
  readonly roomType?: string;
  readonly meetingId?: string;
  readonly text?: string;
  readonly html?: string;
  readonly markdown?: string;
  readonly files?: readonly string[];
  readonly attachments?: readonly unknown[];
  readonly personId?: string;
  readonly personEmail?: string;
  readonly created?: string;
  readonly updated?: string;
  readonly parentId?: string;
  readonly recipients?: ReadonlyArray<{ readonly personEmail?: string; readonly guestDisplayName?: string; readonly guestEmail?: string }>;
}
interface Event {
  readonly id: string;
  readonly resource: string;
  readonly type: string;
  readonly actorId?: string;
  readonly created: string;
  readonly data: Message;
}

/** Each message may bring a room, and two requests for each file, before the place is saved. */
const PAGE = 50;
const RESOURCES = [
  { key: 'messages', name: 'messages', title: 'Message' },
  { key: 'meetingMessages', name: 'messages in meetings', title: 'Message in a meeting' },
  { key: 'businessTexts', name: 'texts', title: 'Text message' },
] as const;

/** Rooms and their people, looked up once in a run. */
class Rooms {
  private readonly known = new Map<string, Promise<{ name?: string; people: Person[] }>>();
  constructor(private readonly w: Webex) {}

  of(m: Message): Promise<{ name?: string; people: Person[] }> {
    if (!m.roomId) return Promise.resolve({ people: [] });
    let r = this.known.get(m.roomId);
    if (!r) this.known.set(m.roomId, (r = this.ask(m.roomId, m.roomType === 'direct')));
    return r;
  }
  private async ask(id: string, direct: boolean) {
    const quiet = <T>(p: Promise<T>): Promise<T | undefined> =>
      p.catch((err: unknown) => {
        // A space of another organization may be closed to the compliance officer.
        if (err instanceof Problem && (err.kind === 'gone' || err.kind === 'permission')) return undefined;
        throw err;
      });
    const room = await quiet(this.w.http.json<{ title?: string }>(`/rooms/${encodeURIComponent(id)}`));
    // A room with many people is told by its name; only in a chat of two the other one is the reader for sure.
    const members = direct ? await quiet(this.w.list<{ personEmail?: string; personDisplayName?: string }>('/memberships', { roomId: id, max: 100 })) : undefined;
    return { ...(room?.title ? { name: room.title } : {}), people: (members?.items ?? []).map((p) => ({ ...(p.personDisplayName ? { name: p.personDisplayName } : {}), ...(p.personEmail ? { address: p.personEmail } : {}) })) };
  }
}

async function fileOf(w: Webex, care: Care, wait: string, address: string, n: number): Promise<Attachment> {
  let about: Awaited<ReturnType<Webex['about']>> = {};
  try {
    about = await w.about(address);
  } catch (err) {
    // The file itself is asked for later, and says then what is wrong.
    await care.own(err);
  }
  return care.file(wait, about.name ?? `file ${n + 1}`, about.type, () => w.file(address));
}

async function toItem(w: Webex, care: Care, rooms: Rooms, e: Event): Promise<Captured> {
  const m = e.data;
  const title = RESOURCES.find((r) => r.key === e.resource)?.title ?? 'Message';
  const room = await rooms.of(m);
  const place = m.roomId ?? m.meetingId;
  const base = {
    sourceId: m.id ?? e.id,
    account: ACCOUNT,
    // The older ones come after the newer ones: each version says when it was made.
    versionAt: e.created,
    ...(m.personEmail ? { sender: { ...room.people.find((p) => p.address === m.personEmail), address: m.personEmail } } : {}),
    ...(place ? { conversation: { id: place, ...(room.name ? { name: room.name } : {}) } } : {}),
    original: { name: 'event.json', type: 'application/json', data: JSON.stringify(e) },
  };
  if (e.type === 'deleted') return { ...base, kind: 'deletion', version: 'deleted', sentAt: e.created, title: `${title} deleted in Webex` };
  const text = m.text ?? (m.html ? htmlToText(m.html) : m.markdown);
  const readers: Person[] = m.recipients
    ? m.recipients.map((r) => ({ ...(r.guestDisplayName ? { name: r.guestDisplayName } : {}), ...((r.personEmail ?? r.guestEmail) ? { address: r.personEmail ?? r.guestEmail } : {}) }))
    : room.people.filter((p) => p.address !== m.personEmail);
  return {
    ...base,
    kind: e.type === 'updated' ? 'edit' : 'message',
    version: versionOf({ text: m.text, html: m.html, files: m.files?.length ?? 0 }),
    ...(readers.length ? { recipients: readers } : {}),
    sentAt: m.created ?? e.created,
    title: room.name && m.roomType !== 'direct' ? `${title} in ${room.name}` : title,
    ...(text ? { text } : {}),
    attachments: await Promise.all((m.files ?? []).map((f, n) => fileOf(w, care, `${e.resource} ${e.created} ${e.id}`, f, n))),
    extra: { ...(m.updated ? { changed: m.updated } : {}), ...(m.parentId ? { 'answer to': m.parentId } : {}), ...(m.attachments?.length ? { cards: m.attachments.length } : {}) },
  };
}

const connector = defineConnector({
  id: 'webex-messages',
  name: 'Webex messages',
  group: 'chat',
  everyMinutes: 15,
  fields: webexFields,
  signIn: webexSignIn(SCOPES),
  setup: webexSteps(SCOPES),

  async test(ctx) {
    const w = webex(ctx, connector, DENIED);
    const r = await w.list<Event>('/events', { resource: 'messages', from: new Date(ctx.now().getTime() - 7 * 86_400_000).toISOString(), max: PAGE });
    return { ok: true, message: r.items.length ? 'Works. The messages of the organization can be read.' : 'Works. The events can be read, but nobody wrote a message in the last 7 days.' };
  },

  async *pull(ctx, cursor) {
    const w = webex(ctx, connector, DENIED);
    const rooms = new Rooms(w);
    const page = (resource: string) => (range: { from: string; to: string; next?: string }) =>
      olderMayBeClosed(ctx, range, ({ from, to, next }) => w.list<Event>('/events', { resource, from, to, max: PAGE }, next));
    yield* careful(ctx, cursor, {
      probe: () => page('messages')({ from: new Date(ctx.now().getTime() - 3_600_000).toISOString(), to: ctx.now().toISOString() }),
      walk: (care, at) =>
        walkMany(
          ctx,
          at,
          RESOURCES.map((r) => timeStream<Event>(ctx, r.key, r.name, { days: 30, overlapMinutes: 15, page: page(r.key), each: (e) => toItem(w, care, rooms, e) })),
        ),
      // A message whose file couldn't be fetched, or was still being checked. Its event has the new addresses.
      again: async (id, care) => {
        const [resource, time, event] = id.split(' ');
        const at = Date.parse(time);
        for (let next: string | undefined, first = true; first || next; first = false) {
          const r: { items: Event[]; next?: string } = await page(resource)({ from: new Date(at - 1000).toISOString(), to: new Date(at + 1000).toISOString(), next });
          const e = r.items.find((x) => x.id === event);
          if (e) return toItem(w, care, rooms, e);
          next = r.next;
        }
        throw new Problem('gone', 'Webex doesn\'t have this message any more.');
      },
    });
  },
});

export default connector;
