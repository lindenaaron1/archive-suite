/**
 * Chats and channels of Microsoft Teams through the export interfaces of Microsoft Graph: one list for each person's
 * chats and one for each team's channels, asked by the time of the last change.
 */
import { careful, isGeneral, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Attachment, type Captured, type Ctx, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';
import { askedOnce, onlyThisFile, refusedFile, type Right } from '../_shared/one-file.js';
import { addressOf, appFields, appSteps, deletedPeople, graph, graphLink, graphPages, people, peopleField, personOf, wordsOf, type GraphPage, type GraphUser, type IdentitySet } from '../_shared/microsoft.js';

interface Message {
  readonly id: string;
  readonly replyToId?: string | null;
  readonly messageType?: string;
  readonly createdDateTime: string;
  readonly lastModifiedDateTime?: string;
  readonly deletedDateTime?: string | null;
  readonly subject?: string | null;
  readonly chatId?: string | null;
  readonly webUrl?: string | null;
  readonly channelIdentity?: { readonly teamId: string; readonly channelId: string } | null;
  readonly eventDetail?: { readonly '@odata.type'?: string } | null;
  readonly from?: IdentitySet | null;
  readonly body?: { readonly contentType?: string; readonly content?: string | null } | null;
  readonly attachments?: ReadonlyArray<{ readonly id?: string; readonly contentType?: string; readonly contentUrl?: string | null; readonly name?: string | null; readonly content?: string | null }>;
  readonly reactions?: ReadonlyArray<{ readonly reactionType?: string; readonly displayName?: string; readonly user?: IdentitySet | null }>;
}
interface Place {
  readonly name?: string;
  readonly members?: readonly Person[];
}

const HOSTED = /https:\/\/graph\.microsoft\.com\/[^"'\s<>]+\/hostedContents\/[^"'\s<>]+\/\$value/g;

/** Text of a card: every "text" in it, in its order. */
function cardWords(content: string | null | undefined): string {
  const out: string[] = [];
  const look = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(look);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (k === 'text' || k === 'title') && typeof x === 'string' ? out.push(x) : look(x);
  };
  try {
    look(JSON.parse(content ?? 'null'));
  } catch {
    return '';
  }
  return out.join('\n');
}

const FILES = 'The app may not read the files that lie in messages. Add the permission Files.Read.All in step 2 and grant the consent of step 4 again, or switch the files off in the connection.';
const ELSEWHERE = 'This file lies where the app may not read it, for example with another organization.';
const LOCKED = 'Microsoft doesn\'t give this file to the app, although it lies in your own organization. Its place may be locked.';
/** The people whose drives are asked for at most, to see whether the right is there. */
const DRIVES = 300;
/** Files that Test tries at most when Microsoft doesn't list a drive. */
const FILES_IN_TEST = 5;
const PAGES_IN_TEST = 3;

/** What the connection was set up for, and what it needs for every message. */
interface Kit {
  readonly http: Http;
  readonly account: string;
  readonly known: ReadonlyMap<string, GraphUser>;
  readonly withFiles: boolean;
  readonly care: Care;
  readonly files: FilesRight;
}

/** A file or folder by its address in the browser. The files of messages come this way. */
const shared = (address: string): string => `/shares/u!${Buffer.from(address).toString('base64url')}/driveItem`;

/** The organization's own server of files. Those of people have "-my" behind the name. */
const serverOf = (address: string): string => (URL.canParse(address) ? new URL(address).hostname.toLowerCase().replace(/-my\./, '.') : '');
/** As a sign-in address stands in the address of this person's drive: pat_example_com. */
const inAddress = (signIn: string): string => signIn.toLowerCase().replace(/[^a-z0-9]/g, '_');

/**
 * Whether the app may read the files of messages. For the list of a person's drives Microsoft's page names the same
 * rights as for the files themselves (Files.Read.All or Sites.Read.All), so a list that comes says that the right is
 * there. A list that is refused proves nothing alone. The right is missing for sure only when a file of the own
 * organization is refused too, and no other file came.
 */
class FilesRight {
  private came = false;
  private readonly servers: Set<string>;
  private readonly personal: ReadonlySet<string>;

  constructor(private readonly ctx: Ctx, private readonly http: Http, private readonly of: readonly GraphUser[]) {
    this.personal = new Set(of.map((u) => inAddress(u.userPrincipalName)));
    // The first name of an organization is also the name of its server.
    this.servers = new Set(of.flatMap((u) => /@([a-z0-9-]+)\.onmicrosoft\.com$/i.exec(u.userPrincipalName)?.[1].toLowerCase() ?? []).map((name) => `${name}.sharepoint.com`));
  }

  /** 'refused': no list of drives came, and at least one was refused. */
  readonly lists = askedOnce<'there' | 'refused' | 'unknown'>(async () => {
    let refused = 0;
    // Half of the time that is left stays for the messages: a slow service would otherwise use up each run here.
    const stay = this.ctx.timeLeft() / 2;
    // Somebody may have no drive, or one that is locked.
    for (const u of this.of.slice(0, DRIVES)) {
      if (refused >= 10 || this.ctx.timeLeft() < stay) break;
      try {
        const drives = await this.http.json<GraphPage<{ webUrl?: string }>>(`/users/${u.id}/drives`, { query: { $select: 'id,webUrl' } });
        if (!drives.value?.length) continue;
        for (const d of drives.value) if (d.webUrl) this.servers.add(serverOf(d.webUrl));
        return 'there';
      } catch (err) {
        if (isGeneral(err)) throw err;
        if ((err as Problem).kind === 'permission') refused += 1;
      }
    }
    return refused ? 'refused' : 'unknown';
  });

  /** The file surely lies with the own organization: on its server, or in the drive of one of its people. */
  inside(address: string): boolean {
    const server = serverOf(address);
    if (this.servers.has(server)) return true;
    const person = /^\/personal\/([^/]+)\//i.exec(URL.canParse(address) ? new URL(address).pathname : '')?.[1];
    if (!person || !this.personal.has(person.toLowerCase())) return false;
    this.servers.add(server);
    return true;
  }

  async open(address: string): Promise<AsyncIterable<Uint8Array>> {
    const file = await this.http.stream(`${shared(address)}/content`);
    this.came = true;
    return file;
  }

  /** What the refusal of the file at this address says about the right. */
  async afterRefused(address: string): Promise<Right> {
    if (this.came) return 'there';
    const lists = await this.lists();
    if (lists === 'there') return 'there';
    return lists === 'refused' && this.inside(address) && !this.came ? 'missing' : 'unknown';
  }
}

const filesIn = (m: Message): string[] => (m.attachments ?? []).flatMap((a) => (a.contentType === 'reference' && a.contentUrl ? [a.contentUrl] : []));

/** Where a message is asked for again: a chat, or a team with the channel and the post it replies to. */
const placeOf = (m: Message): string => (m.chatId ? `/chats/${m.chatId}/messages/${m.id}` : `/teams/${m.channelIdentity?.teamId}/channels/${m.channelIdentity?.channelId}/messages/${m.replyToId ? `${m.replyToId}/replies/` : ''}${m.id}`);

function filesOf({ http, care, withFiles, files: right }: Kit, m: Message): Attachment[] {
  // Pictures need the right for messages, and that one is there: the message came.
  const pictures = [...new Set(m.body?.content?.match(HOSTED) ?? [])].map((url, i) =>
    care.file(placeOf(m), `picture ${i + 1}.png`, 'image/png', () => onlyThisFile('Microsoft didn\'t give this picture to the app.', () => http.stream(graphLink(url)))),
  );
  const id = placeOf(m);
  // One that is refused while the right is there mostly lies with another organization. It is tried for some days all
  // the same, and after them the message says it for good. Where there is no room to wait, it says it at once. One of the
  // own organization is never passed over so quietly: when its days are over, the connection says that it was given up.
  const waits = () => care.hasRoom(id) && !care.lastTry(id);
  const files = (m.attachments ?? []).filter((a) => withFiles && a.contentType === 'reference' && a.contentUrl).map((a) =>
    care.file(id, a.name ?? 'file', undefined, async () => {
      try {
        return await right.open(a.contentUrl!);
      } catch (err) {
        throw await refusedFile(err, () => right.afterRefused(a.contentUrl!), {
          file: () => (right.inside(a.contentUrl!) ? LOCKED : ELSEWHERE),
          right: FILES,
          waits: () => waits() || right.inside(a.contentUrl!),
        });
      }
    }),
  );
  return [...pictures, ...files];
}

function* toItems(kit: Kit, m: Message, place: Place | undefined): Generator<Captured> {
  const { account, known } = kit;
  const where = m.chatId ?? m.channelIdentity?.channelId ?? '';
  const base = {
    account,
    // A message's number is the only one of its kind only inside its chat, or inside the post it replies to.
    sourceId: `${where} ${m.replyToId && !m.chatId ? `${m.replyToId}/` : ''}${m.id}`,
    // The earlier versions that a retention policy keeps may arrive behind the newest one.
    versionAt: m.deletedDateTime ?? m.lastModifiedDateTime ?? m.createdDateTime,
    conversation: { id: where, ...(place?.name ? { name: place.name } : {}) },
    original: { name: 'message.json', type: 'application/json', data: JSON.stringify(m) },
  };
  const event = m.messageType === 'systemEventMessage' ? (m.eventDetail?.['@odata.type'] ?? '').replace(/^#microsoft\.graph\.|EventMessageDetail$/g, '') : '';
  const sender = personOf(m.from, known);
  const words = [wordsOf(m.body), ...(m.attachments ?? []).map((a) => (/card/i.test(a.contentType ?? '') ? cardWords(a.content) : ''))].filter(Boolean).join('\n');
  if (!m.deletedDateTime || m.body?.content) {
    yield {
      ...base,
      version: versionOf({
        body: m.body?.content ?? '',
        subject: m.subject ?? '',
        files: (m.attachments ?? []).map((a) => [a.id, a.contentUrl ?? '', a.content ?? '']),
        reactions: (m.reactions ?? []).map((r) => `${r.reactionType} ${r.user?.user?.id ?? r.user?.application?.id ?? ''}`).sort(),
      }),
      kind: 'message',
      sender,
      recipients: place?.members?.filter((p) => p.address !== sender?.address),
      sentAt: m.createdDateTime,
      direction: m.from?.user?.id ? (known.has(m.from.user.id) ? 'out' : 'in') : undefined,
      title: m.subject || (event ? `Event: ${event}` : undefined),
      text: event ? undefined : words,
      attachments: filesOf(kit, m),
      extra: { ...(m.webUrl ? { address: m.webUrl } : {}), ...(m.reactions?.length ? { reactions: m.reactions.map((r) => r.displayName ?? r.reactionType).join(', ').slice(0, 300) } : {}) },
    };
  }
  if (m.deletedDateTime) yield { ...base, kind: 'deletion', version: 'deleted', sender, sentAt: m.deletedDateTime, title: 'Message deleted in Teams' };
}

const limits = (from: string, to: string): string => `lastModifiedDateTime gt ${new Date(Date.parse(from) - 1).toISOString()} and lastModifiedDateTime lt ${to}`;
const PAGE = 100;

/** Shared mailboxes and people without a Teams licence have no chats. */
const noTeams = (err: Problem): boolean => err.kind === 'gone' || (err.kind === 'permission' && /licen[sc]e|not.?(enabled|provisioned)/i.test(err.more.code ?? ''));

export default defineConnector({
  id: 'microsoft-teams',
  name: 'Microsoft Teams chats and channels',
  group: 'chat',
  fields: [
    ...appFields,
    peopleField('Whose chats to copy.'),
    { id: 'channels', label: 'Copy the channels of all teams too', kind: 'yes-no', start: 'yes', optional: true },
    { id: 'files', label: 'Copy the files in messages too', kind: 'yes-no', start: 'yes', optional: true, help: 'They lie in SharePoint and OneDrive, so the app needs the permission Files.Read.All for them. Pictures inside a message are always copied.' },
    { id: 'history', label: 'Copy earlier versions of edited messages too', kind: 'yes-no', start: 'no', optional: true, help: 'Only if the organization has a retention policy for Teams. Without this, an edit made between two looks is still kept, but not every step of several quick edits.' },
  ],
  setup: [
    ...appSteps(['Chat.Read.All', 'ChannelMessage.Read.All', 'Channel.ReadBasic.All', 'Team.ReadBasic.All', 'User.Read.All', 'Files.Read.All (only for files that lie in messages)']),
    { text: 'Check that the people whose chats you copy have a Microsoft Teams licence. If Microsoft later answers that it wants a payment, the connection says so.', link: { label: 'What Microsoft says about licences', url: 'https://learn.microsoft.com/en-us/microsoftteams/export-teams-content' } },
    { text: 'Fill in the boxes below and press Test.' },
  ],

  async test(ctx) {
    const http = graph(ctx);
    const all = await people(ctx, http);
    if (!all.length) return { ok: false, message: 'The sign-in works, but no people were found.' };
    const now = ctx.now().toISOString();
    const query = { $top: PAGE, $filter: limits(new Date(ctx.now().getTime() - 3_600_000).toISOString(), now) };
    const named = ctx.list('people').length > 0;
    let works: GraphUser | undefined;
    for (const u of all.slice(0, 10)) {
      try {
        await http.json(`/users/${u.id}/chats/getAllMessages`, { query });
        works ??= u;
      } catch (err) {
        if (!(err instanceof Problem) || !noTeams(err)) throw err;
        if (named) return { ok: false, message: `${addressOf(u)} has no chats in Teams. Check the licence of this person, or take the address out.` };
      }
      if (works && !named) break;
    }
    if (!works) return { ok: false, message: 'The sign-in works, but none of the first ten people has chats in Teams. Name the people who use Teams in the box People.' };
    let hint = '';
    if (ctx.field('files') !== 'no') {
      const right = await testFiles(ctx, http, [works, ...all.filter((u) => u !== works)]);
      if (right === 'missing') return { ok: false, message: FILES };
      if (right === 'unknown') hint = ' Whether the app may read the files in messages can\'t be told yet. If files are missing later, check the permission Files.Read.All in step 2 and the consent of step 4.';
    }
    const found = all.slice(0, 20).map(addressOf);
    if (ctx.field('channels') === 'no') return { ok: true, message: `Works. The chats of ${all.length} ${all.length === 1 ? 'person' : 'people'} are copied.${hint}`, found };
    const teams = await http.json<GraphPage<{ id: string; displayName: string }>>('/teams', { query: { $top: 20 } });
    if (teams.value?.length) await http.json(`/teams/${teams.value[0].id}/channels/getAllMessages`, { query });
    return { ok: true, message: `Works. The chats of ${all.length} ${all.length === 1 ? 'person' : 'people'} and the channels of all teams are copied.${hint}`, found: [...found, ...(teams.value ?? []).map((t) => `Team ${t.displayName}`)] };
  },

  async *pull(ctx, cursor) {
    const http = graph(ctx, { prefer: ['include-unknown-enum-members'] });
    /** A list that only helps to find more. Without it the rest is copied, and the connection says what is missing. */
    const extra = async <T>(name: string, get: () => Promise<T[]>): Promise<T[]> => {
      try {
        return await get();
      } catch (err) {
        if (!(err instanceof Problem) || !['permission', 'gone'].includes(err.kind)) throw err;
        ctx.problemWith(name, err);
        return [];
      }
    };
    const left = await extra('Chats of deleted people', () => deletedPeople(ctx, http));
    // Somebody who was named and then deleted is among the deleted ones for 30 days, and unknown afterwards.
    const all = await people(ctx, http, true).catch((err: unknown) => {
      if (left.length && err instanceof Problem && err.kind === 'setup') return [];
      throw err;
    });
    const known = new Map([...all, ...left].map((u) => [u.id, u]));
    const chats = new Map<string, Promise<Place | undefined>>();
    const chat = (id: string) => {
      if (!chats.has(id)) chats.set(id, chatPlace(http, id));
      return chats.get(id)!;
    };
    const history = ctx.field('history') === 'yes';
    const channels = ctx.field('channels') !== 'no';
    const everybody = ctx.list('people').length === 0;
    interface Team {
      readonly id: string;
      readonly name: string;
      readonly path: string;
      names?: Promise<Map<string, string>>;
    }
    const teams: Team[] = [];
    if (channels) {
      for await (const page of graphPages<{ id: string; displayName: string }>(http, '/teams', { $top: 100 })) teams.push(...page.map((t) => ({ id: t.id, name: t.displayName, path: `/teams/${t.id}` })));
      const gone = await extra('Deleted teams', async () => {
        const out: Team[] = [];
        for await (const page of graphPages<{ id: string }>(http, '/teamwork/deletedTeams')) out.push(...page.map((t) => ({ id: t.id, name: '', path: `/teamwork/deletedTeams/${t.id}` })));
        return out;
      });
      teams.push(...gone.filter((t) => !teams.some((x) => x.id === t.id)));
    }

    const files = new FilesRight(ctx, http, all);
    const start = (care: Care) => {
      const kit: Kit = { http, account: ctx.field('tenant').toLowerCase(), known, withFiles: ctx.field('files') !== 'no', care, files };
      return {
        inChat: async (m: Message) => (m.chatId ? [...toItems(kit, m, await chat(m.chatId))] : []), // else a saved copy of a channel message
        inTeam: (t: Team) => async (m: Message) => {
          if (!t.name) return [...toItems(kit, m, undefined)];
          t.names ??= channelNames(http, t.id);
          const name = (await t.names).get(m.channelIdentity?.channelId ?? '');
          return [...toItems(kit, m, { name: name ? `${t.name} / ${name}` : t.name })];
        },
      };
    };

    yield* careful(ctx, cursor, {
      probe: () => http.json('/users', { query: { $select: 'id', $top: 1 } }),
      walk: (care, at) => {
        const { inChat, inTeam } = start(care);
        /** `quiet`: nothing there is no trouble. */
        const messages = (key: string, name: string, path: string, each: (m: Message) => Promise<Captured[]>, quiet: boolean): Stream => {
          const s = timeStream<Message>(ctx, key, name, {
            page: async ({ from, to, next }) => {
              const r = await http.json<GraphPage<Message>>(next ? graphLink(next) : path, next ? {} : { query: { $top: PAGE, $filter: limits(from, to) } });
              return { items: r.value ?? [], next: r['@odata.nextLink'] };
            },
            each,
            atOnce: 4,
            earliest: ctx.since ?? '2016-11-01T00:00:00Z',
          });
          return {
            ...s,
            async *walk(cursor, older) {
              try {
                yield* s.walk(cursor, older);
              } catch (err) {
                if (!quiet || !(err instanceof Problem) || !noTeams(err)) throw err;
              }
            },
          };
        };
        const streams: Stream[] = [];
        for (const [list, quiet] of [[all, everybody], [left, true]] as const) {
          for (const u of list) {
            streams.push(messages(`c ${u.id}`, addressOf(u), `/users/${u.id}/chats/getAllMessages`, inChat, quiet));
            if (history) streams.push(messages(`ch ${u.id}`, addressOf(u), `/users/${u.id}/chats/getAllRetainedMessages`, inChat, quiet));
          }
        }
        for (const t of teams) {
          const name = t.name ? `Team ${t.name}` : 'A deleted team';
          // A team may be deleted between the list and the question.
          streams.push(messages(`t ${t.id}`, name, `${t.path}/channels/getAllMessages`, inTeam(t), true));
          if (history && t.name) streams.push(messages(`th ${t.id}`, name, `${t.path}/channels/getAllRetainedMessages`, inTeam(t), true));
        }
        return walkMany(ctx, at, streams);
      },
      again: async (place, care) => {
        const { inChat, inTeam } = start(care);
        const m = await http.json<Message>(place.split('/').map(encodeURIComponent).join('/'));
        const team = teams.find((t) => t.id === m.channelIdentity?.teamId);
        return (m.chatId ? await inChat(m) : await inTeam(team ?? { id: '', name: '', path: '' })(m)).filter((i) => i.kind !== 'deletion');
      },
    });
  },
});

/**
 * For Test. If no drive is listed, some files from the chats of the last 30 days of the first person show whether the
 * right is there: they are asked for just as the copy asks for them.
 */
async function testFiles(ctx: Ctx, http: Http, all: readonly GraphUser[]): Promise<Right> {
  const right = new FilesRight(ctx, http, all);
  const lists = await right.lists();
  if (lists === 'there') return 'there';
  const now = ctx.now();
  const query = { $top: PAGE, $filter: limits(new Date(now.getTime() - 30 * 86_400_000).toISOString(), now.toISOString()) };
  const files: string[] = [];
  let pages = 0;
  for await (const page of graphPages<Message>(http, `/users/${all[0].id}/chats/getAllMessages`, query)) {
    files.push(...page.flatMap(filesIn).filter((f) => !files.includes(f)));
    if (files.length >= FILES_IN_TEST || ++pages >= PAGES_IN_TEST) break;
  }
  // Those of the own organization first: only they can say that the right is missing.
  files.sort((a, b) => Number(right.inside(b)) - Number(right.inside(a)));
  let missing = false;
  for (const f of files.slice(0, FILES_IN_TEST)) {
    try {
      const pieces = (await right.open(f))[Symbol.asyncIterator]();
      await pieces.next();
      await pieces.return?.();
      return 'there';
    } catch (err) {
      if (isGeneral(err)) throw err;
      if ((err as Problem).kind === 'permission' && (await right.afterRefused(f)) === 'missing') missing = true;
    }
  }
  return missing ? 'missing' : 'unknown';
}

/** Topic and members of a chat, as they are now. */
async function chatPlace(http: Http, id: string): Promise<Place | undefined> {
  try {
    const c = await http.json<{ topic?: string | null; members?: Array<{ displayName?: string | null; email?: string | null; userId?: string }> }>(`/chats/${encodeURIComponent(id)}`, { query: { $expand: 'members' } });
    const members = (c.members ?? []).map((m): Person => ({ ...(m.displayName ? { name: m.displayName } : {}), ...(m.email || m.userId ? { address: (m.email ?? m.userId)!.toLowerCase() } : {}) }));
    return { name: c.topic || members.slice(0, 4).map((p) => p.name ?? p.address).join(', ') || undefined, members };
  } catch (err) {
    if (err instanceof Problem && ['gone', 'permission'].includes(err.kind)) return undefined;
    throw err;
  }
}

async function channelNames(http: Http, team: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    for await (const page of graphPages<{ id: string; displayName: string }>(http, `/teams/${team}/channels`, { $select: 'id,displayName' })) for (const c of page) out.set(c.id, c.displayName);
  } catch (err) {
    if (!(err instanceof Problem) || !['gone', 'permission'].includes(err.kind)) throw err;
  }
  return out;
}
