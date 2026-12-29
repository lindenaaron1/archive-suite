/** Chats, sessions and projects of a Claude Enterprise organization, read with the Compliance API. */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Attachment, type Captured, type Ctx, type Json, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import { typeOfName } from '../../core/text.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';
import type { TimeRange, TimeWalk } from '../../core/paging.js';

interface User {
  readonly id: string;
  readonly email_address?: string | null;
}
interface Block {
  readonly type: string;
  readonly text?: string;
  readonly name?: string;
  readonly input?: string;
  readonly content?: ReadonlyArray<{ readonly text?: string }>;
}
interface FileInfo {
  readonly id: string;
  readonly filename: string;
  readonly mime_type?: string | null;
}
interface Message {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly created_at: string;
  readonly content?: readonly Block[] | null;
  readonly files?: readonly FileInfo[] | null;
  readonly generated_files?: readonly FileInfo[] | null;
  readonly artifacts?: ReadonlyArray<{ readonly id: string; readonly version_id: string; readonly title?: string | null; readonly artifact_type?: string | null }> | null;
  /** Only in sessions. */
  readonly model?: string | null;
  readonly provenance?: { readonly type: string; readonly reason?: string } | null;
  readonly content_unavailable?: boolean;
  readonly sent_by_user_id?: string | null;
}
interface Chat {
  readonly id: string;
  readonly name?: string;
  readonly updated_at: string;
  readonly deleted_at?: string | null;
  readonly href?: string;
  readonly model?: string | null;
  readonly project_id?: string | null;
  readonly user?: User | null;
}
interface Session {
  readonly id: string;
  readonly user?: User | null;
  readonly agent_id?: string | null;
  readonly started_by_user?: User | null;
  readonly product_surface?: string | null;
  readonly claude_project_id?: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}
interface Project {
  readonly id: string;
  readonly name: string;
  readonly created_at: string;
  readonly deleted_at?: string | null;
  readonly is_coordinated?: boolean;
  readonly user?: User | null;
  readonly description?: string;
  readonly instructions?: string;
}
interface ProjectPart extends FileInfo {
  readonly type: 'project_file' | 'project_doc';
  readonly created_at: string;
}
interface Pages<T> {
  readonly data?: readonly T[];
  readonly has_more?: boolean;
  readonly next_page?: string | null;
}
interface ChatPages<T> {
  readonly data?: readonly T[];
  readonly has_more?: boolean;
  readonly last_id?: string | null;
}

const CLAUDE: Person = { name: 'Claude' };
/** How many chats or sessions are read side by side, and how many of their messages at a time. */
const AT_ONCE = 3;
const MESSAGES = 50;
const TOO_LONG = 'transcript_page_read_limit_exceeded';
/** Tool texts are cut after this many characters. The service's own limit would be 10,000. */
const TOOL_TEXT = 100_000;
const DAY = 86_400_000;
const PRODUCTS: Readonly<Record<string, string>> = {
  cowork: 'Cowork',
  cowork_remote: 'Cowork in the cloud',
  claude_code: 'Claude Code',
  claude_science: 'Claude Science',
  claude_in_chrome: 'Claude in Chrome',
  claude_tag: 'Claude Tag',
  claude_projects: 'Claude project',
  claude_duet: 'Claude Duet',
  office_agents: 'Claude add-in',
  'office_agents/excel': 'Claude in Excel',
  'office_agents/powerpoint': 'Claude in PowerPoint',
  'office_agents/word': 'Claude in Word',
  'office_agents/outlook': 'Claude in Outlook',
  'office_agents/google_docs': 'Claude in Google Docs',
  'office_agents/google_sheets': 'Claude in Google Sheets',
  'office_agents/google_slides': 'Claude in Google Slides',
};
const ENDINGS: Readonly<Record<string, string>> = {
  'text/markdown': '.md',
  'text/html': '.html',
  'image/svg+xml': '.svg',
  'application/vnd.ant.react': '.jsx',
  'application/vnd.ant.mermaid': '.mmd',
};

const api = (ctx: Ctx): Http =>
  ctx.http.with({
    base: 'https://api.anthropic.com/v1/compliance',
    headers: { 'x-api-key': ctx.field('key').trim(), 'anthropic-version': '2026-10-21' },
    explain: ({ status, json }) => {
      const error = json?.error as { message?: string; details?: { error_code?: string } } | undefined;
      const says = error?.message ?? '';
      const code = error?.details?.error_code;
      if (status === 400 && /not enabled/i.test(says)) return new Problem('setup', 'The Compliance API is switched off. The primary owner switches it on in claude.ai under Organization settings, API.', { status });
      if (status === 400 && code === TOO_LONG) return new Problem('format', 'This session is too long for the service to read out.', { status, code });
      if (status === 403) return new Problem('permission', 'This key may not read chats. Make a new key with the right read:compliance_user_data; the rights of a key can\'t be changed later.', { status });
      if (status === 404 && /local sessions are not available/i.test(says)) return new Problem('gone', 'Sessions on people\'s computers are not available for this organization.', { status, code: 'no-local' });
      if (status === 404 && says.trim() === 'Not found') return new Problem('key', 'Claude doesn\'t accept this kind of key. It has to be a Compliance Access Key made in claude.ai, not a key of the Claude Console.', { status });
      return undefined;
    },
  });

/** Addresses by user id. The service leaves the address out once a person is gone. */
class People {
  private constructor(
    private readonly ctx: Ctx,
    private readonly known: Record<string, string>,
    private readonly wanted: ReadonlySet<string>,
  ) {}
  private dirty = false;

  static async open(ctx: Ctx): Promise<People> {
    const saved = await ctx.keep.get('people');
    return new People(ctx, saved ? (JSON.parse(saved) as Record<string, string>) : {}, new Set(ctx.list('people').map((p) => p.toLowerCase())));
  }
  address(u: User): string {
    if (this.known[u.id] === undefined && u.email_address) {
      this.known[u.id] = u.email_address.toLowerCase();
      this.dirty = true;
    }
    return this.known[u.id] ?? u.id;
  }
  person(id: string): Person {
    return { address: this.known[id] ?? id };
  }
  wants(u: User | null | undefined): boolean {
    if (!this.wanted.size) return true;
    return Boolean(u && (this.wanted.has(this.address(u)) || this.wanted.has((u.email_address ?? '').toLowerCase())));
  }
  async save(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    await this.ctx.keep.set('people', JSON.stringify(this.known));
  }
}

/** The words of a message. Work with tools stands in square brackets. */
function wordsOf(blocks: readonly Block[], tools: boolean): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type === 'text') out.push(b.text ?? '');
    else if (!tools) continue;
    else if (b.type === 'tool_use') out.push(`[${b.name ?? 'Tool'}] ${b.input ?? ''}`);
    else if (b.type === 'tool_result') out.push(`[Result${b.name ? ` of ${b.name}` : ''}] ${(b.content ?? []).map((c) => c.text ?? '').join('\n')}`);
  }
  return out.map((t) => t.trim()).filter(Boolean).join('\n\n');
}

const filePath = (id: string): string => `/apps/chats/${id.startsWith('claude_gen_file_') ? 'generated-files' : 'files'}/${encodeURIComponent(id)}/content`;

/**
 * Claude keeps some documents only as text, but under the old name. Such a file gets .txt at the end, so that it opens.
 * Only the first bytes are read here.
 */
async function realName(http: Http, care: Care, f: FileInfo): Promise<{ name: string; type: string; trouble?: Problem }> {
  const as = { name: f.filename, type: f.mime_type || typeOfName(f.filename) };
  const ending = /\.(docx|pptx|pdf)$/i.exec(f.filename)?.[1]?.toLowerCase();
  if (!ending) return as;
  try {
    let head = Buffer.alloc(0);
    for await (const part of await http.stream(filePath(f.id))) {
      head = Buffer.concat([head, part.subarray(0, 1024)]);
      if (head.length >= 5) break;
    }
    const real = ending === 'pdf' ? head.includes('%PDF') : head[0] === 0x50 && head[1] === 0x4b;
    return real || !head.length ? as : { name: `${f.filename}.txt`, type: 'text/plain' };
  } catch (err) {
    // Its bytes would lie under a wrong name. It waits like every file in trouble, and is looked at again then.
    return { ...as, trouble: await care.own(err) };
  }
}

async function attachmentsOf(http: Http, care: Care, key: string, m: Message, look: boolean): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const f of [...(m.files ?? []), ...(m.generated_files ?? [])]) {
    const { name, type, trouble } = look ? await realName(http, care, f) : { name: f.filename, type: f.mime_type || typeOfName(f.filename), trouble: undefined };
    out.push(care.file(key, name, type, () => (trouble ? Promise.reject(trouble) : http.stream(filePath(f.id)))));
  }
  for (const a of m.artifacts ?? []) {
    out.push(
      care.file(
        key,
        `${(a.title || 'artifact').replace(/[\\/:*?"<>|\s]+/g, ' ').trim()}${ENDINGS[a.artifact_type ?? ''] ?? '.txt'}`,
        a.artifact_type === 'text/html' || a.artifact_type === 'text/markdown' || a.artifact_type === 'image/svg+xml' ? a.artifact_type : 'text/plain',
        async () => Buffer.from((await http.json<{ content?: string }>(`/apps/artifacts/${encodeURIComponent(a.version_id)}/content`)).content ?? '', 'utf8'),
      ),
    );
  }
  return out;
}

interface Part {
  readonly messages: readonly Message[];
  readonly next?: string;
  /** The service doesn't give out the rest. */
  readonly cut?: boolean;
}
type Ask = (at?: string) => Promise<Part>;

/** A page of messages. The mark of a page runs out after a day; then the chat or session is read from its start. */
function parts(): (ask: Ask, at?: string) => Promise<Part> {
  const made = new Set<string>();
  return async (ask, at) => {
    const get = async (mark?: string): Promise<Part> => {
      try {
        const r = await ask(mark);
        if (r.next) made.add(r.next);
        return r.next === mark ? { messages: r.messages } : r;
      } catch (err) {
        if (!(err instanceof Problem)) throw err;
        if (err.more.code === TOO_LONG) return { messages: [], cut: true };
        if (err.kind === 'gone' && err.more.code !== 'no-local') return { messages: [] }; // not started yet, or deleted since the list was made
        if (mark !== undefined && !made.has(mark) && err.more.status === 400 && err.kind !== 'setup') return get();
        throw err;
      }
    };
    return get(at);
  };
}

/**
 * Chats and sessions have pages of their own. A place holds the page of the list and what of it is still open, so a run
 * can end in the middle of a very long session, and never more than a few pages are in memory.
 */
function inside<X>(list: (range: TimeRange) => Promise<{ items: readonly X[]; next?: string }>, read: (x: X, at?: string) => Promise<Part>): TimeWalk<{ readonly x: X } & Part>['page'] {
  type Place = { list?: string; open: ReadonlyArray<{ readonly x: X; readonly at?: string }> };
  const mark = (p: Place) => (p.list || p.open.length ? JSON.stringify(p) : undefined);
  return async (range) => {
    const place = range.next ? (JSON.parse(range.next) as Place) : { open: [] };
    if (!place.open.length) {
      const r = await list({ ...range, next: place.list });
      return { items: [], next: mark({ list: r.next, open: r.items.map((x) => ({ x })) }) };
    }
    const now = place.open.slice(0, AT_ONCE);
    const got = await Promise.all(now.map(({ x, at }) => read(x, at)));
    const open = [...got.flatMap((r, i) => (r.next ? [{ x: now[i].x, at: r.next }] : [])), ...place.open.slice(AT_ONCE)];
    return { items: got.map((r, i) => ({ x: now[i].x, ...r })), next: mark({ list: place.list, open }) };
  };
}

const chatPart = (http: Http, id: string): Ask => async (at) => {
  const r = await http.json<{ chat_messages?: readonly Message[]; has_more?: boolean; last_id?: string | null }>(`/apps/chats/${encodeURIComponent(id)}/messages`, {
    query: { limit: MESSAGES, after_id: at, tool_result_max_chars: TOOL_TEXT, tool_use_input_max_chars: TOOL_TEXT },
  });
  return { messages: r.chat_messages ?? [], ...(r.has_more && r.last_id ? { next: r.last_id } : {}) };
};

/** `again`: only this message, although its words are in the archive. */
async function chatItems(ctx: Ctx, http: Http, people: People, care: Care, c: Chat, messages: readonly Message[], again?: string): Promise<Captured[]> {
  const account = c.user?.id ?? 'people who left';
  const me: Person = c.user ? { address: people.address(c.user) } : { name: 'Somebody who left' };
  await people.save();
  const tools = ctx.field('tools') !== 'no';
  const items: Captured[] = [];
  for (const m of messages) {
    if (again !== undefined && m.id !== again) continue;
    const base = { account, sourceId: m.id };
    if (c.deleted_at) {
      if (await ctx.known(base)) {
        items.push({ ...base, version: 'deleted', kind: 'deletion', sentAt: c.deleted_at, conversation: { id: c.id }, title: 'Chat deleted in Claude', original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify({ ...m, chat: c }) } });
      }
      continue;
    }
    const text = wordsOf(m.content ?? [], tools);
    const files = [...(m.files ?? []), ...(m.generated_files ?? [])];
    if (!text && !files.length && !m.artifacts?.length) continue;
    const version = versionOf({ content: m.content ?? [], files: files.map((f) => f.id), artifacts: (m.artifacts ?? []).map((a) => a.version_id) });
    const asked = m.role === 'user';
    items.push({
      ...base,
      version,
      kind: 'message',
      sender: asked ? me : CLAUDE,
      recipients: [asked ? CLAUDE : me],
      sentAt: m.created_at,
      direction: asked ? 'out' : 'in',
      conversation: { id: c.id, ...(c.name ? { name: c.name } : {}) },
      title: c.name || 'Chat with Claude',
      text,
      original: { name: 'message.json', type: 'application/json', data: JSON.stringify(m) },
      attachments: await attachmentsOf(http, care, `c|${c.id}|${m.id}`, m, files.length > 0 && (again !== undefined || !(await ctx.known({ ...base, version })))),
      extra: { ...(c.model ? { model: c.model } : {}), ...(c.href ? { link: c.href } : {}), ...(c.project_id ? { project: c.project_id } : {}) },
    });
  }
  return items;
}

type Where = 'local' | 'remote';

const sessionPart = (http: Http, where: Where, id: string, order?: 'desc'): Ask => async (at) => {
  const r = await http.json<Pages<Message>>(`/apps/sessions/${where}/${encodeURIComponent(id)}/messages`, {
    query: { limit: MESSAGES, page: at, order, tool_result_max_bytes: TOOL_TEXT, tool_use_input_max_bytes: TOOL_TEXT },
    timeout: 5 * 60_000,
  });
  return { messages: r.data ?? [], ...(r.next_page ? { next: r.next_page } : {}) };
};

const ownerOf = (s: Session): User | null | undefined => s.user ?? s.started_by_user;

async function sessionItems(ctx: Ctx, people: People, s: Session, part: Part): Promise<Captured[]> {
  const owner = ownerOf(s);
  const product = PRODUCTS[s.product_surface ?? ''] ?? 'Claude';
  const account = s.user?.id ?? product;
  if (s.started_by_user) people.address(s.started_by_user);
  const me: Person = owner ? { address: people.address(owner) } : { name: 'Somebody in the organization' };
  await people.save();
  const tools = ctx.field('tools') !== 'no';
  const conversation = { id: s.id, name: `${product}, ${s.created_at.slice(0, 10)}` };
  const items: Captured[] = [];
  for (const m of part.messages) {
    const kind = m.provenance?.type;
    if (kind === 'synthetic_marker') continue;
    const missing = m.content_unavailable || kind === 'content_unavailable';
    const base = { account, sourceId: m.id };
    // What was copied before stays the newest version when the service gives it out no longer.
    if (missing && (m.provenance?.reason === 'retention_elapsed' || (await ctx.known(base)))) continue;
    const text = missing ? `(Claude doesn't give out this message${m.provenance?.reason ? `: ${m.provenance.reason}` : ''}.)` : wordsOf(m.content ?? [], tools);
    if (!text) continue;
    const asked = m.role === 'user';
    // Answers of tools come under the name of the user, but nobody wrote them.
    const byTool = asked && !missing && (m.content ?? []).every((b) => b.type === 'tool_result');
    const who = m.sent_by_user_id ? people.person(m.sent_by_user_id) : me;
    items.push({
      ...base,
      version: versionOf({ content: m.content ?? [], missing }),
      kind: 'message',
      sender: byTool ? { name: 'Tool' } : asked ? who : CLAUDE,
      recipients: [asked ? CLAUDE : me],
      sentAt: m.created_at,
      direction: asked ? 'out' : 'in',
      conversation,
      title: product,
      text,
      original: { name: 'message.json', type: 'application/json', data: JSON.stringify(m) },
      extra: { product, ...(m.model ? { model: m.model } : {}), ...(s.claude_project_id ? { project: s.claude_project_id } : {}), ...(kind ? { note: kind } : {}) },
    });
  }
  // Said in the conversation itself, so that nobody takes it for complete.
  if (part.cut) {
    items.push({
      account,
      sourceId: `${s.id} rest`,
      version: 'first',
      kind: 'message',
      sender: CLAUDE,
      recipients: [me],
      sentAt: s.updated_at,
      conversation,
      title: `${product}: this session is incomplete`,
      text: '(This session is too long for Claude to give it out. Only its beginning is in the archive.)',
      original: { name: 'session.json', type: 'application/json', data: JSON.stringify(s) },
      extra: { product, incomplete: true },
    });
  }
  return items;
}

/** Sessions by the time they began (that finds all of them once), and by the time of their last message. */
function sessionStreams(ctx: Ctx, http: Http, people: People, where: Where, name: string): Stream[] {
  const read = new Map<string, string>();
  const part = parts();
  const each = ({ x, ...r }: { readonly x: Session } & Part) => sessionItems(ctx, people, x, r);
  const list = async (query: Record<string, string | undefined>, next?: string) => {
    const r = await http.json<Pages<Session>>(`/apps/sessions/${where}`, { query: { ...query, limit: 10, page: next } });
    return { items: (r.data ?? []).filter((s) => people.wants(ownerOf(s)) && read.get(s.id) !== s.updated_at), next: r.next_page ?? undefined };
  };
  const messages = async (s: Session, at?: string): Promise<Part> => {
    const r = await part(sessionPart(http, where, s.id), at);
    if (!r.next) read.set(s.id, s.updated_at);
    return r;
  };
  return [
    timeStream<{ readonly x: Session } & Part>(ctx, where, name, { page: inside(({ from, to, next }) => list({ 'created_at.gte': from, 'created_at.lt': to }, next), messages), each }),
    timeStream<{ readonly x: Session } & Part>(ctx, `${where} more`, name, {
      // Only from now on; the other list brings the older ones.
      earliest: ctx.now().toISOString(),
      // The service says the time of the last message can be up to 2 hours late.
      overlapMinutes: where === 'remote' ? 120 : 15,
      page: inside(({ from, to, next }) => {
        if (where === 'local') return list({ 'updated_at.gte': from }, next);
        // It answers this question only for the last 30 days. After a longer break all sessions are looked at once.
        if (Date.parse(to) - Date.parse(from) > 29 * DAY) return list({}, next);
        return list({ order_by: 'updated_at', 'updated_at.gte': from }, next);
      }, messages),
      each,
    }),
  ];
}

/**
 * Now and then the time of a session's last message is noted late or never, and then no question by time finds the message.
 * So once a week all sessions in the cloud are looked at. One whose newest messages are all here is left at that.
 */
function sessionsAgain(ctx: Ctx, http: Http, people: People, name: string): Stream {
  const part = parts();
  const hasNews = async (s: Session): Promise<boolean> => {
    for (let at: string | undefined; ; ) {
      const r = await part(sessionPart(http, 'remote', s.id, 'desc'), at);
      // Too large from its end. From its start it can be read, and what is new is seen there.
      if (r.cut) return true;
      const newest = await sessionItems(ctx, people, s, { messages: r.messages });
      for (const i of newest) if (!(await ctx.known(i))) return true;
      if (newest.length || !r.next) return false;
      at = r.next; // only markers and the like so far
    }
  };
  const page = inside<Session>(
    async ({ next }) => {
      const r = await http.json<Pages<Session>>('/apps/sessions/remote', { query: { limit: 10, page: next } });
      const items: Session[] = [];
      for (const s of r.data ?? []) if (people.wants(ownerOf(s)) && (await hasNews(s))) items.push(s);
      return { items, next: r.next_page && r.next_page !== next ? r.next_page : undefined };
    },
    (s, at) => part(sessionPart(http, 'remote', s.id), at),
  );
  return {
    key: 'remote again',
    name,
    async *walk(cursor: Json) {
      const saved = cursor as { at: string; old?: { next: string } } | null;
      // The other two lists read everything the first time.
      if (!saved) return void (yield { cursor: { at: ctx.now().toISOString() }, done: true });
      if (!saved.old && ctx.now().getTime() - Date.parse(saved.at) < 7 * DAY) return void (yield { cursor: saved as unknown as Json, done: true });
      const at = saved.old ? saved.at : ctx.now().toISOString();
      let next = saved.old?.next;
      for (let first = true; ; first = false) {
        let r: Awaited<ReturnType<typeof page>>;
        try {
          r = await page({ from: at, to: at, next });
        } catch (err) {
          // The place of an earlier run has run out: from the start.
          if (!first || !next || !(err instanceof Problem) || err.more.status !== 400 || err.kind === 'setup') throw err;
          next = undefined;
          continue;
        }
        for (const { x, ...messages } of r.items) yield* await sessionItems(ctx, people, x, messages);
        next = r.next;
        if (!next) return void (yield { cursor: { at }, done: true });
        yield { cursor: { at, old: { next } } };
      }
    },
  };
}

/** `again`: only this file, although it is in the archive. */
async function projectItems(ctx: Ctx, http: Http, people: People, care: Care, listed: Project, again?: string): Promise<Captured[]> {
  if (!people.wants(listed.user)) return [];
  const account = listed.user?.id ?? 'people who left';
  await people.save();
  const base = { account, sourceId: listed.id };
  if (listed.deleted_at) {
    if (!(await ctx.known(base))) return [];
    return [{ ...base, version: 'deleted', kind: 'deletion', sentAt: listed.deleted_at, title: 'Project deleted in Claude', original: { name: 'deletion.json', type: 'application/json', data: JSON.stringify(listed) } }];
  }
  const items: Captured[] = [];
  const path = `/apps/projects/${encodeURIComponent(listed.id)}`;
  const sender: Person = listed.user ? { address: people.address(listed.user) } : { name: 'Somebody who left' };
  try {
    const p = await http.json<Project>(path);
    const conversation = { id: p.id, name: p.name };
    items.push({
      ...base,
      version: versionOf({ name: p.name, description: p.description ?? '', instructions: p.instructions ?? '' }),
      kind: 'post',
      sender,
      sentAt: p.created_at,
      conversation,
      title: p.name,
      text: [p.description, p.instructions].filter(Boolean).join('\n\n'),
      original: { name: 'project.json', type: 'application/json', data: JSON.stringify(p) },
    });
    for (let page: string | undefined; ; ) {
      const r = await http.json<Pages<ProjectPart>>(`${path}/attachments`, { query: { limit: 100, page } });
      for (const a of r.data ?? []) {
        // In the newer kind of project every save gives the file a new id; its place in the project stays.
        const id = { account, sourceId: p.is_coordinated ? `${p.id} ${a.filename}` : a.id, version: a.id };
        if (again === undefined ? await ctx.known(id) : a.id !== again) continue;
        const doc = a.type === 'project_doc' ? await http.json<{ content?: string }>(`/apps/projects/documents/${encodeURIComponent(a.id)}`) : undefined;
        items.push({
          ...id,
          kind: 'file',
          sender,
          sentAt: a.created_at,
          conversation,
          title: a.filename,
          text: doc?.content,
          original: { name: 'file.json', type: 'application/json', data: JSON.stringify(a) },
          attachments: [doc ? { name: a.filename, type: 'text/plain', data: Buffer.from(doc.content ?? '', 'utf8') } : await projectFile(http, care, p.id, a)],
        });
      }
      if (!r.has_more || !r.next_page || r.next_page === page) break;
      page = r.next_page;
    }
  } catch (err) {
    if (!(err instanceof Problem) || err.kind !== 'gone') throw err;
  }
  return items;
}

async function projectFile(http: Http, care: Care, project: string, a: ProjectPart): Promise<Attachment> {
  const { name, type, trouble } = await realName(http, care, a);
  return care.file(`p|${project}|${a.id}`, name, type, () => (trouble ? Promise.reject(trouble) : http.stream(filePath(a.id))));
}

/** The service doesn't say when a file was added, so all projects are looked at once a day. */
function projects(ctx: Ctx, http: Http, people: People, care: Care): Stream {
  return {
    key: 'projects',
    name: 'Projects',
    async *walk(cursor: Json) {
      const saved = cursor as { at: string; old?: { page: string } } | null;
      if (saved && !saved.old && ctx.now().getTime() - Date.parse(saved.at) < DAY) return void (yield { cursor: saved as unknown as Json, done: true });
      const at = saved?.old ? saved.at : ctx.now().toISOString();
      let page = saved?.old?.page;
      let first = true;
      for (;;) {
        let r: Pages<Project>;
        try {
          r = await http.json<Pages<Project>>('/apps/projects', { query: { limit: 10, page } });
        } catch (err) {
          // The place of an earlier run has run out: from the start.
          if (!first || !page || !(err instanceof Problem) || err.more.status !== 400 || err.kind === 'setup') throw err;
          r = await http.json<Pages<Project>>('/apps/projects', { query: { limit: 10 } });
        }
        first = false;
        for (const p of r.data ?? []) yield* await projectItems(ctx, http, people, care, p);
        const next = r.has_more && r.next_page && r.next_page !== page ? r.next_page : undefined;
        if (!next) return void (yield { cursor: { at }, done: true });
        page = next;
        yield { cursor: { at, old: { page } } };
      }
    },
  };
}

export default defineConnector({
  id: 'claude-enterprise',
  name: 'Claude Enterprise',
  group: 'notes',
  everyMinutes: 30,
  fields: [
    { id: 'key', label: 'Compliance Access Key', kind: 'secret', help: 'It is shown only once, when it is made.', check: (v) => (/^sk-ant-(admin|api03)/.test(v.trim()) ? 'This is a key of the Claude Console. Take a key made in claude.ai under Organization settings, API.' : undefined) },
    {
      id: 'people',
      label: 'People',
      kind: 'list',
      optional: true,
      help: 'Whose chats to copy, one e-mail address a line. Leave it empty for everybody in the organization.',
      example: 'pat@example.com',
      check: (v) => {
        const wrong = v.split(/[\n,;]+/).map((m) => m.trim()).find((m) => m && !/^[^\s@]+@[^\s@]+$/.test(m));
        return wrong ? `"${wrong}" is not an e-mail address.` : undefined;
      },
    },
    { id: 'sessions', label: 'Copy sessions', kind: 'yes-no', start: 'yes', optional: true, help: 'Work with Cowork, Claude Code, Claude Tag and the Claude add-ins for Office, Google and Chrome.' },
    { id: 'projects', label: 'Copy projects', kind: 'yes-no', start: 'yes', optional: true, help: 'Instructions and files of projects, looked at once a day.' },
    { id: 'tools', label: 'Copy the work with tools', kind: 'yes-no', start: 'yes', optional: true, help: 'What Claude gave to tools and what came back, such as files it read. This is often much more than the words of people.' },
  ],
  setup: [
    { text: 'Sign in to claude.ai as the primary owner and open Organization settings, API. Switch on the Compliance API there. If your firm runs its organizations together (Centralized Management), an owner of the parent organization does this and the next step at admin.claude.com. Sessions on people\'s computers are kept by Claude only from that moment on.', link: { label: 'API settings of claude.ai', url: 'https://claude.ai/admin-settings/api-access' } },
    { text: 'In the part "Keys" press "Create key". Give it a name and choose only the right read:compliance_user_data. Don\'t choose a right that starts with "delete".' },
    { text: 'Copy the key into the box below. Claude shows it only once.' },
    { text: 'If your organization has several organizations under one roof: a key of one organization reads only that one. A key for all of them is made by an owner of the parent organization at admin.claude.com.', link: { label: 'Keys and their rights', url: 'https://platform.claude.com/docs/en/manage-claude/compliance-api-access' } },
    { text: 'Tell your people that their chats with Claude are copied. Then press Test.' },
  ],

  async test(ctx) {
    const http = api(ctx);
    const chats = await http.json<ChatPages<Chat>>('/apps/chats', { query: { limit: 20 } });
    const found = [...new Set((chats.data ?? []).map((c) => c.user?.email_address).filter((x): x is string => Boolean(x)))];
    let sessions = '';
    if (ctx.field('sessions') !== 'no') {
      try {
        await http.json('/apps/sessions/local', { query: { limit: 10 } });
        sessions = ' and sessions';
      } catch (err) {
        if (!(err instanceof Problem) || err.more.code !== 'no-local') throw err;
        sessions = ', but no sessions on people\'s computers';
      }
    }
    return { ok: true, message: `Works. This key can read chats${sessions}.${chats.data?.length ? '' : ' There are no chats yet.'}`, found };
  },

  async *pull(ctx, cursor) {
    const http = api(ctx);
    const people = await People.open(ctx);
    const part = parts();
    const list = async ({ from, to, next }: TimeRange) => {
      const r = await http.json<ChatPages<Chat>>('/apps/chats', { query: { order_by: 'updated_at', 'updated_at.gte': from, 'updated_at.lt': to, limit: 20, after_id: next } });
      return { items: (r.data ?? []).filter((c) => people.wants(c.user)), next: r.has_more ? (r.last_id ?? undefined) : undefined };
    };
    const streams = (care: Care): Stream[] => [
      timeStream<{ readonly x: Chat } & Part>(ctx, 'chats', 'Chats', { page: inside(list, (c, at) => part(chatPart(http, c.id), at)), each: ({ x, messages }) => chatItems(ctx, http, people, care, x, messages) }),
      ...(ctx.field('sessions') !== 'no' ? [...sessionStreams(ctx, http, people, 'local', 'Sessions on computers'), ...sessionStreams(ctx, http, people, 'remote', 'Sessions in the cloud'), sessionsAgain(ctx, http, people, 'Sessions in the cloud')] : []),
      ...(ctx.field('projects') !== 'no' ? [projects(ctx, http, people, care)] : []),
    ];
    yield* careful(ctx, cursor, {
      probe: () => http.json('/apps/chats', { query: { limit: 20 } }),
      walk: (care, at) => walkMany(ctx, at, streams(care), { onlyThisOne: (err) => err.kind === 'gone', nothing: (err) => err.more.code === 'no-local' }),
      // A file that couldn't be had: of a message in a chat, or of a project.
      again: async (key, care) => {
        const [kind, id, one] = key.split('|');
        if (kind === 'p') return (await projectItems(ctx, http, people, care, await http.json<Project>(`/apps/projects/${encodeURIComponent(id)}`), one)).filter((x) => x.kind === 'file');
        for (let at: string | undefined, first = true; first || at; first = false) {
          const r = await http.json<Chat & { chat_messages?: readonly Message[]; has_more?: boolean; last_id?: string | null }>(`/apps/chats/${encodeURIComponent(id)}/messages`, { query: { limit: MESSAGES, after_id: at, tool_result_max_chars: TOOL_TEXT, tool_use_input_max_chars: TOOL_TEXT } });
          const { chat_messages: found = [], has_more, last_id, ...chat } = r;
          if (found.some((m) => m.id === one)) return (await chatItems(ctx, http, people, care, chat, found, one)).filter((x) => x.kind === 'message');
          at = has_more && last_id && last_id !== at ? last_id : undefined;
        }
        throw new Problem('gone', 'Claude doesn\'t have this message any more.');
      },
    });
  },
});
