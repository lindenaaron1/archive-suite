/** Chats of a ChatGPT workspace, from the log files of OpenAI's Compliance Logs Platform. They are kept there for 30 days. */
import { defineConnector, Problem, type Captured, type Ctx, type Cursor, type Json, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';

interface LogList {
  readonly data?: ReadonlyArray<{ readonly id: string; readonly end_time?: string }>;
  readonly has_more?: boolean;
  readonly last_end_time?: string | null;
}
interface Record_ {
  readonly event_id?: string;
  readonly type?: string;
  readonly timestamp?: string;
  readonly actor?: { readonly type?: string; readonly user_id?: string; readonly user_email?: string } | null;
  readonly message?: {
    readonly id?: string;
    readonly created_at?: string | null;
    readonly author?: { readonly type?: string; readonly model?: string; readonly client_type?: string; readonly tools_used?: readonly string[] } | null;
    readonly content?: { readonly type?: string; readonly value?: unknown; readonly annotations?: ReadonlyArray<{ readonly urls?: readonly string[] }> } | null;
  } | null;
  readonly conversation?: { readonly id?: string; readonly title?: string | null; readonly is_temporary_chat?: boolean } | null;
}
interface Place {
  /** All files that ended before this are copied. */
  after: string;
  /** The last files that were copied, because the list names some of them again. */
  seen: string[];
  /** The last run ended on its way. */
  open?: true;
  /** A file of which so many lines are copied. `half`: so often it ended in the middle of a line. */
  at?: { file: string; line: number; half?: number };
}

const EVENT = 'CONVERSATION_MESSAGE';
const DAY = 86_400_000;
const KEPT_DAYS = 30;
/** Looked at again on every run, in case a file shows up late. */
const OVERLAP = 15 * 60_000;
const REMEMBER = 1000;
/** After so many lines of a file the place is saved. */
const LINES = 500;
/** So often a file that ends in the middle of a line is read again, before that line is taken as it is. */
const TRIES = 4;

const api = (ctx: Ctx): Http => {
  const id = ctx.field('workspace').trim();
  return ctx.http.with({
    base: `https://api.chatgpt.com/v1/compliance/${id.startsWith('org-') ? 'organizations' : 'workspaces'}/${encodeURIComponent(id)}`,
    auth: { bearer: ctx.field('key').trim() },
    explain: ({ status }) => {
      if (status === 403) return new Problem('permission', 'This key may not read conversation messages. An owner of the workspace has to give it the permission "Conversation messages", Read.', { status });
      if (status === 404) return new Problem('setup', 'OpenAI doesn\'t know this workspace. Check the workspace ID, and that the key was made in the same workspace.', { status });
      return undefined;
    },
  });
};
const list = (http: Http, after: string, limit = 100): Promise<LogList> => http.json<LogList>('/logs', { query: { event_type: EVENT, after, limit } });

/** The file, line by line. It comes from another address, to which the key isn't sent. */
async function* linesOf(http: Http, id: string): AsyncGenerator<{ line: string; last: boolean }> {
  const text = new TextDecoder();
  let rest = '';
  try {
    for await (const part of await http.stream(`/logs/${encodeURIComponent(id)}`)) {
      const lines = (rest + text.decode(part, { stream: true })).split('\n');
      rest = lines.pop()!;
      for (const line of lines) yield { line, last: false };
    }
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw new Problem('network', 'The connection broke off in the middle of a log file.');
  }
  yield { line: rest + text.decode(), last: true };
}

/** `undefined`: something other than a message. `null`: a message whose layout isn't known. */
function toItem(r: Record_): Captured | undefined | null {
  const m = r.message;
  if (r.type !== EVENT) return undefined;
  if (!m?.id) return null;
  const me: Person = { address: whoOf(r) };
  const gpt: Person = { name: 'ChatGPT' };
  const asked = m.author?.type === 'user';
  const value = m.content?.value;
  const links = [...new Set((m.content?.annotations ?? []).flatMap((a) => a.urls ?? []))];
  return {
    sourceId: m.id,
    version: versionOf({ content: m.content ?? null }),
    kind: 'message',
    account: r.actor?.user_id || whoOf(r),
    sender: asked ? me : gpt,
    recipients: [asked ? gpt : me],
    sentAt: m.created_at ?? r.timestamp,
    direction: asked ? 'out' : 'in',
    conversation: r.conversation?.id ? { id: r.conversation.id, ...(r.conversation.title ? { name: r.conversation.title } : {}) } : undefined,
    title: r.conversation?.title || 'Chat with ChatGPT',
    text: typeof value === 'string' ? value : value === null || value === undefined ? `(${m.content?.type && m.content.type !== 'text' ? m.content.type : 'No words'})` : JSON.stringify(value),
    original: { name: 'message.json', type: 'application/json', data: JSON.stringify(r) },
    extra: {
      ...(m.author?.model ? { model: m.author.model } : {}),
      ...(m.author?.client_type ? { app: m.author.client_type } : {}),
      ...(m.author?.tools_used?.length ? { tools: m.author.tools_used.join(', ') } : {}),
      ...(links.length ? { sources: links.join(' ').slice(0, 1000) } : {}),
      ...(r.conversation?.is_temporary_chat ? { temporary: 'yes' } : {}),
    },
  };
}

/** The address of the person, or the number if there is none. */
const whoOf = (r: Record_): string => (r.actor?.user_email || r.actor?.user_id || 'unknown').toLowerCase();

/** A line that can't be read is kept as it is, so that nothing is left out without a word. `raw` is left out if it may belong to somebody who wasn't chosen. */
function unreadable(workspace: string, file: { id: string; end_time?: string }, n: number, raw?: string): Captured {
  return {
    account: workspace,
    sourceId: `${file.id} line ${n}`,
    version: 'first',
    kind: 'message',
    ...(file.end_time && !Number.isNaN(Date.parse(file.end_time)) ? { sentAt: new Date(file.end_time).toISOString() } : {}),
    title: 'A line of the log that can\'t be read',
    text: `Line ${n} of the log file ${file.id} of OpenAI can't be read.${raw === undefined ? ' It isn\'t kept, because only chosen people are copied and it doesn\'t say whose it is.' : ' It is kept as OpenAI gave it.'}`,
    original: raw === undefined ? { name: 'line.json', type: 'application/json', data: JSON.stringify({ file: file.id, line: n }) } : { name: 'line.txt', type: 'text/plain', data: raw },
    extra: { incomplete: true },
  };
}

export default defineConnector({
  id: 'chatgpt-enterprise',
  name: 'ChatGPT Enterprise and Edu',
  group: 'notes',
  everyMinutes: 60,
  fields: [
    {
      id: 'workspace',
      label: 'Workspace ID',
      kind: 'text',
      example: '9f1c2e3a-0b1d-4c2e-8a3f-1122334455aa',
      help: 'Letters and digits with dashes. It stands in the Admin Console with the settings of the workspace.',
      check: (v) => (/^(org-[\w-]+|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(v.trim()) ? undefined : 'This is not a workspace ID. It looks like 9f1c2e3a-0b1d-4c2e-8a3f-1122334455aa.'),
    },
    { id: 'key', label: 'Admin key', kind: 'secret', help: 'It is shown only once, when it is made.' },
    {
      id: 'people',
      label: 'People',
      kind: 'list',
      optional: true,
      help: 'Whose chats to copy, one e-mail address a line. Leave it empty for everybody in the workspace.',
      example: 'pat@example.com',
      check: (v) => {
        const wrong = v.split(/[\n,;]+/).map((m) => m.trim()).find((m) => m && !/^[^\s@]+@[^\s@]+$/.test(m));
        return wrong ? `"${wrong}" is not an e-mail address.` : undefined;
      },
    },
  ],
  setup: [
    { text: 'Sign in to the Admin Console as an owner of the workspace. Only an owner can let a key read messages. Select the workspace, and copy its ID into the box below.', link: { label: 'Admin Console', url: 'https://admin.openai.com' } },
    { text: 'Open Credentials, then Admin keys, and press "Create new admin key". As permission choose Custom, and only Read for "Conversation messages".', link: { label: 'Managing Admin keys', url: 'https://help.openai.com/en/articles/20001407-managing-admin-keys-in-admin-console' } },
    { text: 'As expiration choose Never, or note the day: the copy stops when the key runs out, and OpenAI keeps the messages for only 30 days. The key also stops when the person who made it leaves the workspace or is no longer an owner.' },
    { text: 'Press Submit and copy the key into the box below. Tell your people that their chats with ChatGPT are copied. Then press Test.' },
  ],

  async test(ctx) {
    const http = api(ctx);
    const week = new Date(ctx.now().getTime() - 7 * DAY).toISOString();
    if ((await list(http, week)).data?.length) return { ok: true, message: 'Works. The messages of this workspace can be read.' };
    // Logs of another kind and none of messages: the right is missing, or OpenAI gave its logs other names.
    let other = false;
    try {
      other = Boolean((await http.json<LogList>('/logs', { query: { after: week, limit: 1 } })).data?.length);
    } catch (err) {
      // A key that may read messages only gets no answer to a question for all kinds.
      if (!(err instanceof Problem) || ['key', 'limit', 'network'].includes(err.kind)) throw err;
    }
    if (other) return { ok: true, message: 'The key works and there are logs of the last 7 days, but none of messages. If people used ChatGPT in these days, look at the permission of the key: it has to be Read for "Conversation messages". If that is right, please report it as a fault of this program.' };
    return { ok: true, message: 'The key works, but there are no messages of the last 7 days.' };
  },

  async *pull(ctx, cursor) {
    const http = api(ctx);
    const wanted = new Set(ctx.list('people').map((p) => p.toLowerCase()));
    const saved = cursor as unknown as Place | null;
    const earliest = Math.max(ctx.now().getTime() - KEPT_DAYS * DAY, ctx.since ? Date.parse(ctx.since) : 0);
    const from = saved ? Math.max(Date.parse(saved.after) - (saved.open ? 0 : OVERLAP), ctx.now().getTime() - KEPT_DAYS * DAY) : earliest;
    // A place in the middle goes back exactly as the service gave it.
    const place: Place = { after: saved?.open && from === Date.parse(saved.after) ? saved.after : new Date(from).toISOString(), seen: [...(saved?.seen ?? [])], ...(saved?.at ? { at: saved.at } : {}) };
    const here = (open: boolean): Cursor => ({ cursor: { after: place.after, seen: [...place.seen], ...(place.at ? { at: { ...place.at } } : {}), ...(open ? { open: true } : {}) } as Json, ...(open ? {} : { done: true }) });
    for (;;) {
      const r = await list(http, place.after);
      const files = (r.data ?? []).filter((f) => !place.seen.includes(f.id));
      for (const f of files) {
        const done = place.at?.file === f.id ? place.at.line : 0;
        let half = place.at?.file === f.id ? (place.at.half ?? 0) : 0;
        let n = 0;
        let bad = 0;
        for await (const { line, last } of linesOf(http, f.id)) {
          n += 1;
          if (n <= done || !line.trim()) continue;
          let record: Record_ | undefined;
          try {
            record = JSON.parse(line) as Record_;
          } catch {
            // Half a line at the end means that the file didn't come whole.
            if (last && ++half < TRIES) {
              place.at = { file: f.id, line: n - 1, half };
              yield here(true);
              throw new Problem('network', 'A log file ended in the middle.');
            }
          }
          const item = record && typeof record === 'object' ? toItem(record) : null;
          if (item === null) {
            bad += 1;
            yield unreadable(ctx.field('workspace').trim(), f, n, wanted.size ? undefined : line);
          } else if (item && (!wanted.size || wanted.has(whoOf(record!)))) yield item;
          if ((n - done) % LINES === 0) {
            place.at = { file: f.id, line: n };
            yield here(true);
          }
        }
        if (bad) ctx.log('chatgpt: lines that can\'t be read', { lines: bad });
        delete place.at;
        place.seen = [...place.seen, f.id].slice(-REMEMBER);
        yield here(true);
      }
      const next = r.last_end_time ?? undefined;
      if (r.has_more && (!next || (next === place.after && !files.length))) throw new Problem('service', 'OpenAI says there are more log files, but doesn\'t name them. It is tried again by itself.');
      if (next) place.after = next;
      yield here(Boolean(r.has_more));
      if (!r.has_more) return;
    }
  },
});
