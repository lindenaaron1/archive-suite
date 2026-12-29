/** Quo (formerly OpenPhone), a whole workspace: texts with pictures, calls with recordings, transcripts and summaries, voicemail. */
import { defineConnector, Problem, type Captured, type Ctx, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import type { TimeRange, TimeWalk } from '../../core/paging.js';
import { againStream, callTitle, endingOf, foundAt, OVERLAP, spoken, withCalls, withoutProof, type Calls, type Lacking, type Missing, type Part } from '../_shared/calls.js';
import { timeStream, walkMany } from '../../core/many.js';

interface Listed<T> {
  readonly data: readonly T[];
  readonly nextCursor: string | null;
}
interface Message {
  readonly id: string;
  readonly from: string;
  readonly to: readonly string[];
  readonly text: string | null;
  readonly phoneNumberId: string | null;
  readonly conversationId: string;
  readonly direction: 'incoming' | 'outgoing';
  readonly userId: string | null;
  readonly status: string;
  readonly createdAt: string;
  readonly media: ReadonlyArray<{ readonly url: string; readonly type: string | null }>;
}
interface Call {
  readonly id: string;
  readonly phoneNumberId: string | null;
  readonly actorId: string | null;
  readonly direction: 'incoming' | 'outgoing';
  readonly status: string;
  readonly participants: ReadonlyArray<{ readonly phoneNumber: string; readonly actorId: string | null }>;
  readonly answeredAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
  readonly duration: number;
  readonly aiHandled?: string | null;
  readonly summary?: { readonly status: string; readonly title?: string | null; readonly summary?: readonly string[] | null; readonly nextSteps?: readonly string[] | null; readonly jobs?: unknown };
  readonly voicemail?: { readonly id: string; readonly status: string; readonly duration: number | null; readonly recordingUrl: string | null; readonly transcript: string | null };
}
interface Recording {
  readonly id: string;
  readonly status: string;
  readonly startTime: string;
  readonly duration: number | null;
  readonly url: string | null;
  readonly type: string | null;
}
interface Transcript {
  readonly recordingId: string;
  readonly status: string;
  readonly dialogue: ReadonlyArray<{ readonly content: string; readonly identifier: string | null; readonly actorId: string | null }>;
}
interface Line {
  readonly id: string;
  readonly name: string;
  readonly phoneNumber: string;
}
/** The workspace's own numbers and people, to put names to the calls. */
interface Names {
  readonly lines: ReadonlyMap<string, { readonly name?: string; readonly number?: string }>;
  readonly users: ReadonlyMap<string, string>;
}

const PAGE = 50;
/** A call with its recording and its transcript costs three requests, and the place is saved after each page. */
const CALLS = 25;
const WORKING = ['in-progress', 'processing', 'paused', 'stopping', 'queued', 'initiated', 'ringing'];

const quo = (ctx: Ctx): Http =>
  ctx.http.with({
    base: 'https://api.quo.com',
    auth: ctx.field('key'),
    headers: { 'Quo-Api-Version': '2026-03-30' },
    explain: ({ status }) => {
      if (status === 401) return new Problem('key', 'Quo refused the API key. Make a new one in Quo under Workspace Settings, API, and paste it here.', { status });
      if (status === 403) return new Problem('permission', 'Quo doesn\'t allow this with the API key. The key has to be made by the owner or an administrator of the workspace.', { status });
      return undefined;
    },
  });

async function all<T>(http: Http, path: string, query: Record<string, string | number> = {}): Promise<T[]> {
  const out: T[] = [];
  for (let after: string | undefined; ; ) {
    const r: Listed<T> = await http.json(path, { query: { ...query, limit: PAGE, after } });
    out.push(...r.data);
    if (!r.nextCursor) return out;
    after = r.nextCursor;
  }
}

async function names(http: Http): Promise<Names> {
  const lines = await all<Line>(http, '/phone-numbers');
  const users = await all<{ id: string; firstName?: string | null; lastName?: string | null; email?: string | null }>(http, '/users');
  return {
    lines: new Map(lines.map((l) => [l.id, { name: l.name || undefined, number: l.phoneNumber }])),
    users: new Map(users.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(' ') || (u.email ?? u.id)])),
  };
}

const page = <T>(http: Http, path: string, query: (r: TimeRange) => Record<string, string>, limit = PAGE) => async (r: TimeRange) => {
  const l = await http.json<Listed<T>>(path, { query: { ...query(r), limit, after: r.next } });
  return { items: l.data, next: l.nextCursor ?? undefined };
};

export default defineConnector({
  id: 'quo',
  name: 'Quo (formerly OpenPhone)',
  group: 'text',
  fields: [{ id: 'key', label: 'API key', kind: 'secret', help: 'Quo shows it under Workspace Settings, API.' }],
  setup: [
    { text: 'Open Quo in the browser as the owner or an administrator of the workspace.', link: { label: 'Open Quo', url: 'https://my.quo.com' } },
    { text: 'Open Workspace Settings, then API. Press "Generate API key" and name it archive. The name can\'t have spaces.', link: { label: 'Quo: authentication', url: 'https://www.quo.com/docs/2026-03-30/authentication' } },
    { text: 'Copy the key and paste it into the field. Quo has no keys with fewer rights: this one can do everything in the workspace, so don\'t use it anywhere else. The archive only reads.' },
    { text: 'Press Test.' },
  ],

  async test(ctx) {
    const http = quo(ctx);
    const lines = await all<Line>(http, '/phone-numbers');
    const texts = await http.json<Listed<Message>>('/messages', { query: { limit: PAGE } });
    const calls = await http.json<Listed<Call>>('/calls', { query: { limit: PAGE, include: 'summary,voicemail' } });
    const some = (l: Listed<unknown>) => `${l.data.length}${l.nextCursor ? ' or more' : ''}`;
    return {
      ok: true,
      message: `Works. Found ${lines.length} phone ${lines.length === 1 ? 'number' : 'numbers'}, ${some(texts)} texts and ${some(calls)} calls.`,
      found: lines.map((l) => [l.name, l.phoneNumber].filter(Boolean).join(', ')),
    };
  },

  async *pull(ctx, cursor) {
    const http = quo(ctx);
    const who = await names(http);
    // Quo leaves the bounds themselves out here.
    const texts = page<Message>(http, '/messages', (r) => ({ 'createdAt[gt]': new Date(Date.parse(r.from) - 1).toISOString(), 'createdAt[lt]': new Date(Date.parse(r.to) + 1).toISOString() }));
    const talks = page<Call>(http, '/calls', (r) => ({ 'createdAt[gte]': r.from, 'createdAt[lte]': r.to, include: 'summary,voicemail' }), CALLS);
    yield* withCalls(ctx, cursor, {
      probe: () => http.json('/phone-numbers', { query: { limit: 1 } }),
      walk: (calls, at) => {
        const callWalk: TimeWalk<Call> = { overlapMinutes: OVERLAP, page: talks, each: (c) => callItem(ctx, http, calls, who, c) };
        return walkMany(ctx, at, [
          timeStream<Message>(ctx, 'texts', 'Texts', { overlapMinutes: 60, page: texts, each: (m) => text(ctx, calls, who, m) }),
          timeStream(ctx, 'calls', 'Calls', callWalk),
          againStream(ctx, 'again', 'Calls', callWalk),
        ]);
      },
      async again(key, calls) {
        const [what, time, id] = key.split(' ');
        const mine = (x: { id: string }) => x.id === id;
        return what === 'text' ? text(ctx, calls, who, await foundAt(texts, time, mine)) : callItem(ctx, http, calls, who, await foundAt(talks, time, mine));
      },
    });
  },
});

const line = (who: Names, id: string | null): Person => {
  const l = who.lines.get(id ?? '');
  return { ...(l?.name ? { name: l.name } : {}), address: l?.number ?? id ?? 'unknown' };
};
const user = (who: Names, id: string | null | undefined): string | undefined => (id ? (who.users.get(id) ?? (id.startsWith('SYU') ? 'AI agent' : id)) : undefined);

/** Fields with addresses of files. */
const FILES = /^(url|recordingUrl)$/;

/** The version of a text with all its pictures. Texts can't be changed at Quo. */
const WHOLE = 'text';

async function text(ctx: Ctx, calls: Calls, who: Names, m: Message): Promise<Captured | undefined> {
  const account = m.phoneNumberId ?? 'workspace';
  if (await ctx.known({ account, sourceId: m.id, version: WHOLE })) return undefined;
  const out = m.direction === 'outgoing';
  const by = user(who, m.userId);
  const own = m.phoneNumberId ? line(who, m.phoneNumberId) : undefined;
  // The addresses of the files carry their own proof and need no key.
  const files = m.media.map((f, i): Part => ({ name: `attachment ${i + 1}.${endingOf(f.type)}`, type: f.type ?? undefined, key: String(i + 1), open: () => ctx.http.stream(f.url) }));
  /** What `calls.item` calls the version that lacks nothing. */
  const whole = versionOf({ state: {}, files: files.map((f) => f.key).sort(), without: [] });
  const item = await calls.item(
    {
      account,
      sourceId: m.id,
      kind: 'message',
      sender: out ? { address: m.from, ...(by ? { name: by } : own?.name ? { name: own.name } : {}) } : { address: m.from },
      recipients: m.to.map((address) => (own?.name && address === own.address ? own : { address })),
      sentAt: m.createdAt,
      direction: out ? 'out' : 'in',
      conversation: { id: m.conversationId, name: (out ? m.to : [m.from, ...m.to.filter((t) => t !== own?.address)]).join(', ') },
      text: m.text ?? '',
      original: { name: 'text.json', type: 'application/json', data: withoutProof(m, FILES) },
      extra: { status: m.status },
    },
    {},
    files,
    m.createdAt,
    `text ${m.createdAt} ${m.id}`,
  );
  // Read anew each time: it becomes another version when a picture breaks off while the text is stored.
  return item && {
    ...item,
    get version() {
      return item.version === whole ? WHOLE : item.version;
    },
  };
}

async function callItem(ctx: Ctx, http: Http, calls: Calls, who: Names, c: Call): Promise<Captured | undefined> {
  const parts: Array<Part | Missing> = [];
  const words: string[] = [];
  const talked = Boolean(c.answeredAt) || c.duration > 0;
  const records: { recordings?: readonly Recording[]; transcripts?: readonly Transcript[] } = {};
  if (WORKING.includes(c.status)) parts.push({ name: 'end of the call', reason: 'The call was still going on.', soon: true });

  const s = c.summary;
  if (s?.status === 'completed') {
    words.push([s.title, ...(s.summary ?? [])].filter(Boolean).join('\n'));
    if (s.nextSteps?.length) words.push(`Next steps:\n${s.nextSteps.join('\n')}`);
  }
  if (s?.status === 'in-progress') parts.push({ name: 'summary', reason: 'Quo was still writing the summary.', soon: true });

  const v = c.voicemail;
  if (v) {
    if (v.transcript) words.push(`Voicemail: ${v.transcript}`);
    if (v.recordingUrl) parts.push({ name: 'voicemail.mp3', key: `${v.id} ${v.transcript ? 'words' : ''}`, open: () => ctx.http.stream(v.recordingUrl!) });
    else parts.push({ name: 'voicemail.mp3', reason: 'Quo was still working on the voicemail.', soon: v.status === 'in-progress' });
  }

  if (talked) {
    const path = `/calls/${encodeURIComponent(c.id)}`;
    const r = await calls.attempt(() => all<Recording>(http, `${path}/recordings`));
    if ('reason' in r) parts.push({ name: 'recordings', ...r });
    else {
      records.recordings = r.value;
      let n = 0;
      for (const x of r.value) {
        if (x.status === 'absent') continue;
        const name = `recording${++n > 1 ? ` ${n}` : ''}.${endingOf(x.type, 'mp3')}`;
        if (x.url) parts.push({ name, type: x.type ?? undefined, key: x.id, open: () => ctx.http.stream(x.url!) });
        else parts.push({ name, reason: x.status === 'deleted' ? 'The recording was deleted at Quo.' : `Quo has no file for this recording (${x.status}).`, soon: WORKING.includes(x.status) });
      }
      if (n) {
        const t = await transcripts(http, calls, path);
        if ('reason' in t) parts.push({ name: 'transcript', ...t });
        else {
          records.transcripts = t.value;
          if (t.value.some((x) => x.status === 'in-progress')) parts.push({ name: 'transcript', reason: 'Quo was still writing the transcript.', soon: true });
          words.push(spoken(t.value.flatMap((x) => x.dialogue).map((d) => ({ who: user(who, d.actorId) ?? d.identifier ?? undefined, text: d.content }))));
        }
      }
    }
  }

  const out = c.direction === 'outgoing';
  const own = line(who, c.phoneNumberId);
  const others = c.participants.filter((p) => p.phoneNumber !== own.address).map((p): Person => ({ address: p.phoneNumber, ...(p.actorId ? { name: user(who, p.actorId) } : {}) }));
  const us: Person = { address: own.address, name: user(who, c.actorId) ?? own.name };
  return calls.item(
    {
      account: c.phoneNumberId ?? 'workspace',
      sourceId: c.id,
      kind: 'call',
      sender: out ? us : others[0],
      recipients: out ? others : [us, ...others.slice(1)],
      sentAt: c.createdAt,
      direction: out ? 'out' : 'in',
      title: callTitle(out ? 'out' : 'in', c.duration, c.status),
      text: words.filter(Boolean).join('\n\n') || undefined,
      original: { name: 'call.json', type: 'application/json', data: withoutProof({ ...c, ...records }, FILES) },
      extra: { status: c.status, seconds: c.duration, ...(c.aiHandled ? { answeredBy: c.aiHandled } : {}) },
    },
    { status: c.status, seconds: c.duration, words },
    parts,
    c.createdAt,
    `call ${c.createdAt} ${c.id}`,
  );
}

/** Not every plan has transcripts; that is no fault. */
async function transcripts(http: Http, calls: Calls, path: string): Promise<{ value: readonly Transcript[] } | Lacking> {
  return calls.attempt(async () => {
    try {
      return await all<Transcript>(http, `${path}/transcripts`);
    } catch (err) {
      if (err instanceof Problem && (err.kind === 'permission' || err.kind === 'gone')) return [];
      throw err;
    }
  });
}
