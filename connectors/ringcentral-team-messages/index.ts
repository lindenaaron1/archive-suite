/** Team messages of a whole RingCentral account, from the compliance export that RingCentral makes on request. */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Attachment, type Captured, type Ctx, type Cursor, type Json, type Person } from '../../core/contract.js';
import { TOO_LARGE, type Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import { typeOfName } from '../../core/text.js';
import { tempZip } from '../_shared/temp-zip.js';
import { credentialEnd, ownAddress, ringCentral, ringCentralFields, ringCentralOwn, ringCentralSteps } from '../_shared/ringcentral.js';

const EXPORT = '/team-messaging/v1/data-export';
const MINUTE = 60_000;
const DAY = 86_400_000;
/** So far each look goes back over what was copied before, for what came late and for changes. */
const OVERLAP = 3 * DAY;
/** Once a day this many days are read again, for changed and deleted messages. */
const AGAIN = 30 * DAY;
/** Longest time of one export of older messages. RingCentral allows six months. */
const PIECE = 180 * DAY;
/** RingCentral had no team messages before. */
const BEGIN = '2013-01-01T00:00:00.000Z';
const AT_ONCE = 100;
/** So much text of one export is read at a time. A larger one is asked for again in two halves. A test makes it smaller. */
export const most = { text: 120 * 1024 * 1024 };
const HOUR = 60 * MINUTE;
/** Older exports that fail in one look, before the rest waits for the next look. */
const FAILS = 2;
/** So many stretches are kept apart at most. With more, they aren't cut any smaller. */
const GAPS = 60;
/** So many looks in a row without a single export: then it isn't this or that stretch, RingCentral makes none at all. */
const NONE = 2;

interface Ref {
  id?: string | number;
  type?: string;
  /** Of a file of a message, where RingCentral gives them. */
  name?: string;
  contentUri?: string;
}
interface Rec {
  id: string | number;
  creationTime?: string;
  creator?: Ref;
  chatId?: string | number;
  chatIds?: ReadonlyArray<string | number>;
  chainId?: string | number;
  text?: string;
  attachments?: readonly Ref[];
  deleted?: boolean;
  /** Names of a file, a chat, and of the title of a note, task or event. */
  name?: string;
  subject?: string;
  title?: string;
  body?: string;
  description?: string;
  contentUri?: string;
  size?: number;
  firstName?: string;
  lastName?: string;
  email?: string;
  memberIds?: ReadonlyArray<string | number>;
  guestIds?: ReadonlyArray<string | number>;
  type?: string;
  Type?: string;
  startTime?: string;
  endTime?: string;
  dueDate?: string;
  /** A file of a message that isn't in the same export. */
  elsewhere?: boolean;
  status?: string;
  location?: string;
  assignees?: readonly Ref[];
}
type Kind = 'posts' | 'notes' | 'tasks' | 'events' | 'files';
const KINDS: readonly Kind[] = ['posts', 'notes', 'tasks', 'events', 'files'];

interface Task {
  id: string;
  status: string;
  specific?: { timeFrom?: string; timeTo?: string };
  datasets?: ReadonlyArray<{ id: string; uri: string; size?: number }>;
}
/** A stretch for which RingCentral couldn't make the export, and when it is tried next. */
interface Gap {
  from: string;
  to: string;
  next: string;
  /** Not bad: it lies before a bad one, and is read once more for changes. */
  around?: true;
}
interface Job {
  from: string;
  to: string;
  what: 'new' | 'old' | 'gap';
  /** The other half of a stretch that was too large. */
  rest?: string;
  id?: string;
  /** Items of this export already copied. */
  at?: number;
  tries?: number;
  /** Finished exports of this stretch whose files can't be read. */
  bad?: string[];
  /** The files of the present export couldn't be read once. */
  broke?: true;
}
interface State {
  /** Copied up to here. */
  seen?: string;
  /** When the last 30 days were read again. */
  again?: string;
  /** Older ones: copied back to `to`. Missing: finished. */
  old?: { to: string };
  /** Shorter pieces, because one was too large. */
  piece?: number;
  /** Everything around them is copied. Each is cut in halves until only the bad hour itself is left. */
  gaps?: Gap[];
  /** Older exports that failed in this look. */
  fails?: number;
  /** In this look an export could be had; false: so far they only failed. */
  had?: boolean;
  /** Looks in a row that had none. */
  none?: number;
  /** Why the files of a finished export couldn't be read. */
  why?: string;
  job?: Job;
}

const DENIED = 'RingCentral doesn\'t allow this. The app needs the permission Team Messaging (step 2), the JWT credential has to belong to an administrator (step 3), and Compliance Exports has to be switched on in the RingCentral app (step 4).';

const TABLE = /(?:^|\/)(chats|members|guests|posts|notes|tasks|events|files)\/[^/]+\.json$/;

/** One export, opened: who and which chat, and its records. */
interface Export {
  people: Map<string, Person>;
  chats: Map<string, Rec>;
  files: Map<string, Rec>;
  records: Array<{ kind: Kind; r: Rec }>;
}

async function readExport(http: Http, task: Task, limit: number): Promise<Export> {
  let size = 0;
  const out: Export = { people: new Map(), chats: new Map(), files: new Map(), records: [] };
  const byKind = new Map<Kind, Rec[]>(KINDS.map((k) => [k, []]));
  for (const d of task.datasets ?? []) {
    const zip = await tempZip(await http.stream(ownAddress(d.uri)));
    try {
      const tables = zip.entries.filter((f) => TABLE.test(f.name)).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
      size += tables.reduce((n, f) => n + f.size, 0);
      if (size > limit) throw new Problem('format', 'The export of RingCentral is too large to be read at once.', { code: TOO_LARGE });
      for (const f of tables) {
        const folder = TABLE.exec(f.name)![1];
        let records: Rec[];
        try {
          records = (JSON.parse(Buffer.from(await f.bytes()).toString('utf8')) as { records?: Rec[] }).records ?? [];
        } catch (err) {
          if (err instanceof Problem) throw err;
          throw new Problem('format', 'The export of RingCentral can\'t be read.');
        }
        for (const r of records) {
          if (r?.id === undefined) continue;
          const id = String(r.id);
          if (folder === 'chats') out.chats.set(id, r);
          else if (folder === 'members' || folder === 'guests') out.people.set(id, personOf(r));
          else byKind.get(folder as Kind)!.push(r);
        }
      }
    } finally {
      await zip.close();
    }
  }
  for (const r of byKind.get('files')!) out.files.set(String(r.id), r);
  for (const kind of KINDS) for (const r of byKind.get(kind)!) out.records.push({ kind, r });
  return out;
}

const personOf = (r: Rec): Person => {
  const name = [r.firstName, r.lastName].filter(Boolean).join(' ');
  return { ...(name ? { name } : {}), ...(r.email ? { address: r.email } : {}) };
};

const TITLES: Record<Kind, string> = { posts: 'Team message', notes: 'Note', tasks: 'Task', events: 'Event', files: 'File' };

function* toItems(ctx: Ctx, http: Http, x: Export, care: Care): Generator<Captured[]> {
  const inPost = new Set<string>();
  for (const { kind, r } of x.records) if (kind === 'posts') for (const a of r.attachments ?? []) if (a.type === 'File') inPost.add(String(a.id));

  /** A file that can't be had now is fetched when the same message comes with a later export; the last 30 days come every day. */
  const filesOf = (item: string, files: readonly Rec[]): Attachment[] => {
    // A file may be opened more than once, and counts once.
    const there = new Set<Rec>();
    return files.map((f) =>
      care.file(item, f.name ?? `file ${f.id}`, typeOfName(f.name ?? ''), async () => {
        if (f.elsewhere) throw new Problem('service', 'The file is older than the stretch of time that RingCentral put together with this message.', { status: 409 });
        if (!f.contentUri) throw new Problem('gone', 'RingCentral gave no address for this file.');
        // Only RingCentral itself ever gets the token.
        const data = await (ringCentralOwn(f.contentUri) ? http : ctx.http).stream(f.contentUri);
        if (there.add(f).size === files.length) care.allThere(item);
        return data;
      }, f.size),
    );
  };
  for (const { kind, r } of x.records) {
    const id = String(r.id);
    if (kind === 'files' && inPost.has(id)) {
      yield [];
      continue;
    }
    const chatId = String(r.chatId ?? r.chatIds?.[0] ?? '');
    const chat = x.chats.get(chatId);
    const type = chat?.type ?? chat?.Type;
    const from = r.creator?.id === undefined ? undefined : (x.people.get(String(r.creator.id)) ?? { address: `person ${r.creator.id}` });
    const members = [...(chat?.memberIds ?? []), ...(chat?.guestIds ?? [])].map(String).filter((m) => m !== String(r.creator?.id));
    const known = members.map((m) => x.people.get(m)).filter((p): p is Person => p !== undefined);
    const small = type === 'Direct' || type === 'Group' || type === 'Personal';
    const chatName = chat?.name || (known.length && small ? known.map((p) => p.name ?? p.address).join(', ') : undefined);
    const name = r.subject ?? r.title ?? r.name;
    const base = {
      sourceId: `${kind} ${id}`,
      account: 'Team messages',
      original: { name: `${kind.slice(0, -1)}.json`, type: 'application/json', data: JSON.stringify(r) },
      ...(from ? { sender: from } : {}),
      ...(r.creationTime ? { sentAt: r.creationTime } : {}),
      ...(chatId ? { conversation: { id: chatId, ...(chatName ? { name: chatName } : {}) } } : {}),
      direction: 'internal' as const,
      title: kind === 'posts' ? `${TITLES.posts}${chat?.name ? ` in ${chat.name}` : ''}` : `${TITLES[kind]}${name ? `: ${name}` : ''}`,
    };
    const words = [r.text ?? r.body, ...(kind === 'tasks' || kind === 'events' ? [r.description, r.location, r.startTime && `Start: ${r.startTime}`, r.endTime && `End: ${r.endTime}`, r.dueDate && `Due: ${r.dueDate}`] : [])].filter(Boolean).join('\n');
    const files = (kind === 'files' ? [r] : (r.attachments ?? []).filter((a) => a.type === 'File').map((a): Rec => x.files.get(String(a.id)) ?? { ...a, id: a.id!, elsewhere: !a.contentUri })).filter((f) => !f.deleted);
    const out: Captured[] = [];
    if (!r.deleted || words || files.length) {
      out.push({
        ...base,
        // The time of the last change also moves with reactions; what was said, and the files, make a version.
        version: versionOf({ words, name, status: r.status, files: (r.attachments ?? []).map((a) => `${a.type} ${a.id}`), size: r.size, assignees: r.assignees?.map((a) => String(a.id)) }),
        kind: kind === 'files' ? 'file' : kind === 'posts' ? 'message' : 'post',
        ...(small ? { recipients: known } : {}),
        ...(words ? { text: words } : {}),
        ...(care.waits(base.sourceId) ? { completes: true } : {}),
        attachments: filesOf(base.sourceId, files),
        extra: { ...(type ? { chat: type } : {}), ...(r.status ? { status: r.status } : {}) },
      });
    }
    if (r.deleted) out.push({ ...base, kind: 'deletion', version: 'deleted', title: `${TITLES[kind]} deleted at RingCentral` });
    yield out;
  }
}

/** The finished export. Waits a little while it is being made; undefined if it has to be asked for again. */
async function finished(ctx: Ctx, http: Http, id: string): Promise<Task | undefined> {
  for (let looks = 1; ; looks++) {
    let t: Task;
    try {
      t = await http.json<Task>(`${EXPORT}/${encodeURIComponent(id)}`);
    } catch (err) {
      if (err instanceof Problem && err.kind === 'gone') return undefined;
      throw err;
    }
    if (t.status === 'Completed') return t;
    if (['Failed', 'AttemptFailed', 'Cancelled', 'Expired'].includes(t.status)) return undefined;
    if (looks >= 4) throw new Problem('limit', 'RingCentral is still putting the team messages together. It goes on by itself.', { code: 'export', retryAt: new Date(ctx.now().getTime() + 2 * MINUTE) });
    await ctx.wait(15_000);
  }
}

export default defineConnector({
  id: 'ringcentral-team-messages',
  name: 'RingCentral team messages',
  group: 'chat',
  everyMinutes: 60,
  fields: ringCentralFields,
  setup: [
    ...ringCentralSteps('Team Messaging'),
    { text: 'Open the RingCentral app as an administrator, then Settings, Administration. Switch on Compliance Exports. Look at "Manage data retention policy" there too: what is older than that is deleted at RingCentral, so start this copy before.' },
    { text: 'Press Test.' },
  ],

  async test(ctx) {
    await ringCentral(ctx, DENIED).json(EXPORT, { query: { perPage: 1 } });
    return { ok: true, message: `Works. RingCentral allows exports of the team messages.${credentialEnd(ctx)}` };
  },

  async *pull(ctx, cursor) {
    const http = ringCentral(ctx, DENIED);
    yield* careful(ctx, cursor, {
      probe: () => http.json(EXPORT, { query: { perPage: 1 } }),
      walk: (care, at) => exports(ctx, http, at, care),
      // One message alone can't be asked for. It comes again with the next export.
      again: async () => undefined,
    });
  },
});

/** An export of this stretch that is there or being made already, because the answer to the last request got lost. */
async function running(http: Http, job: Job): Promise<Task | undefined> {
  const r = await http.json<{ records?: Task[]; tasks?: Task[] }>(EXPORT, { query: { perPage: 100 } });
  const same = (a: string | undefined, b: string) => Date.parse(a ?? '') === Date.parse(b);
  return (r.records ?? r.tasks ?? []).find((t) => !job.bad?.includes(t.id) && ['Accepted', 'Pending', 'InProgress', 'Completed'].includes(t.status) && same(t.specific?.timeFrom, job.from) && same(t.specific?.timeTo, job.to));
}

async function* exports(ctx: Ctx, http: Http, cursor: Json, care: Care): AsyncGenerator<Captured | Cursor> {
  const now = ctx.now().toISOString();
  const back = (iso: string, ms: number) => new Date(Date.parse(iso) - ms).toISOString();
  const s: State = cursor ? (structuredClone(cursor) as unknown as State) : {};
  const place = (done = false): Cursor => ({ cursor: structuredClone(s) as unknown as Json, ...(done ? { done } : {}) });
  const earliest = new Date(ctx.since ?? BEGIN).toISOString();
  const later = (a: string, b: string) => (a > b ? a : b);
  let fresh = false;
  const middleOf = (j: { from: string; to: string }) => new Date(Date.parse(j.from) + Math.floor((Date.parse(j.to) - Date.parse(j.from)) / 2)).toISOString();
  const span = (j: { from: string; to: string }) => Date.parse(j.to) - Date.parse(j.from);
  const long = (j: { from: string; to: string }) => span(j) > HOUR;
  const keepGap = (from: string, to: string) => {
    const gaps = (s.gaps ??= []);
    // While RingCentral makes no export at all, each look adds a stretch. They are kept as one then.
    const before = gaps.length >= GAPS ? gaps.find((g) => g.to === from) : undefined;
    if (before) return void (before.to = to);
    if (!long({ from, to }) || gaps.length >= GAPS) return void gaps.push({ from, to, next: back(now, -DAY) });
    const middle = middleOf({ from, to });
    gaps.push({ from, to: middle, next: now }, { from: middle, to, next: now });
  };
  /** After the first part of a stretch that was too large comes the rest. After the last one the new messages are done. */
  const newDone = (job: Job) => {
    if (job.rest && job.rest > job.to) s.job = { from: job.to, to: job.rest, what: 'new', rest: job.rest };
    else {
      s.seen = job.to;
      fresh = true;
    }
  };
  const olderDone = (to: string) => (to <= earliest ? delete s.old : (s.old = { to }));

  for (;;) {
    if (!s.job) {
      if (!fresh && (!s.seen || Date.parse(now) - Date.parse(s.seen) >= 10 * MINUTE)) {
        const wide = !s.seen || !s.again || Date.parse(now) - Date.parse(s.again) >= DAY;
        const from = back(s.seen ?? now, wide ? AGAIN : OVERLAP);
        // A bad stretch would spoil every look that goes over it. So the look begins behind it, as long as it is bad.
        const good = (s.gaps ?? []).reduce((most, g) => later(most, g.to), from);
        s.job = { from: s.seen ? good : later(from, earliest), to: now, what: 'new' };
        s.fails = 0;
        delete s.had;
        if (s.job.from >= s.job.to) s.job.from = back(now, MINUTE);
        if (!s.seen && s.job.from > earliest) s.old = { to: s.job.from };
        if (wide) {
          s.again = now;
          // It reads nothing before and between the bad stretches. There may be changes and deletions too, so that is read by itself.
          let at = later(from, earliest);
          const around: Gap[] = [];
          for (const g of [...(s.gaps ?? [])].sort((x, y) => (x.from < y.from ? -1 : 1))) {
            if (g.from > at) around.push({ from: at, to: g.from, next: now, around: true });
            at = later(at, g.to);
          }
          if (around.length) s.gaps!.push(...around);
        }
      } else {
        if ((s.fails ?? 0) >= FAILS) break;
        // First everything that was never tried, then what lies around a bad hour: the longest stretch first, for it holds the
        // most, and of two the older one, for RingCentral deletes from there.
        const gap = s.old ? undefined : (s.gaps ?? []).filter((g) => g.next <= now).sort((a, b) => span(b) - span(a) || (a.from < b.from ? -1 : 1))[0];
        if (s.old) s.job = { from: later(back(s.old.to, s.piece ?? PIECE), earliest), to: s.old.to, what: 'old' };
        else if (gap) {
          s.gaps = s.gaps!.filter((g) => g !== gap);
          s.job = { from: gap.from, to: gap.to, what: 'gap' };
        } else break;
      }
    }
    const job = s.job;
    if (!job.id) {
      // Never sent twice by itself: RingCentral makes only two exports of a company at a time.
      let made = await running(http, job);
      if (!made) {
        // The stretch is saved first: if the answer gets lost, the next run looks for this same export.
        yield place();
        made = await http.json<Task>(EXPORT, { json: { timeFrom: job.from, timeTo: job.to }, once: true });
      }
      job.id = made.id;
      job.at = 0;
      yield place();
    }
    let task = await finished(ctx, http, job.id);
    const length = span(job);
    let x: Export | undefined;
    if (task) {
      try {
        x = await readExport(http, task, length > HOUR ? most.text : Infinity);
      } catch (err) {
        if (!(err instanceof Problem) || err.kind === 'limit' || err.kind === 'signature') throw err;
        if (err.more.code !== TOO_LARGE || length <= HOUR) {
          // Is it RingCentral, or only the files of this export?
          await http.json(EXPORT, { query: { perPage: 1 } });
          // The first time the same ones are read once more by the next run. In a stretch that was bad before, that only costs time.
          if (!job.broke && !job.tries && job.what !== 'gap') {
            job.broke = true;
            yield place();
            throw err;
          }
          // It is made anew, like one that failed.
          s.why = err.message;
          (job.bad ??= []).push(job.id);
          task = undefined;
        }
      }
    }
    if (!task) {
      delete job.id;
      delete job.broke;
      job.tries = (job.tries ?? 0) + 1;
      if (job.tries < 3) {
        yield place();
        continue;
      }
      delete s.job;
      s.had ??= false;
      // The bad stretch stands apart from now on and is cut down there. What lies around it is copied at once.
      keepGap(job.from, job.to);
      if (job.what === 'new') newDone(job);
      else {
        s.fails = (s.fails ?? 0) + 1;
        if (job.what === 'old') olderDone(job.from);
      }
      yield place();
      continue;
    }
    s.had = true;
    delete s.why;
    if (!x) {
      const middle = middleOf(job);
      if (job.what === 'gap') {
        (s.gaps ??= []).push({ from: job.from, to: middle, next: now });
        s.job = { from: middle, to: job.to, what: 'gap' };
      } else if (job.what === 'old') {
        s.piece = Math.max(HOUR, Math.floor(length / 2));
        s.job = { from: middle, to: job.to, what: 'old' };
      } else s.job = { from: job.from, to: middle, what: 'new', rest: job.rest ?? job.to };
      yield place();
      continue;
    }
    const from = job.at ?? 0;
    let n = 0;
    for (const items of toItems(ctx, http, x, care)) {
      if (n++ < from) continue;
      yield* items;
      if (n % AT_ONCE === 0 && n < x.records.length) {
        job.at = n;
        yield place();
      }
    }
    delete s.job;
    if (job.what === 'new') newDone(job);
    else if (job.what === 'old') olderDone(job.from);
    yield place();
  }
  const nothing = s.had === false;
  if (nothing) s.none = (s.none ?? 0) + 1;
  else if (s.had) delete s.none;
  delete s.had;
  const gaps = [...(s.gaps ?? [])].sort((a, b) => (a.from < b.from ? -1 : 1));
  const bad = gaps.filter((g) => !g.around);
  if (bad.length) {
    const day = (t: string) => t.slice(0, 16).replace('T', ' ');
    const which = bad.slice(0, 3).map((g) => `${day(g.from)} to ${day(g.to)}`).join(', ');
    // Everything else is copied at the usual pace: this is a problem of one part only.
    ctx.problemWith('Messages of some hours', new Problem('service', `RingCentral couldn't put the messages of ${bad.length === 1 ? 'one stretch' : `${bad.length} stretches`} of time together, three times in a row: ${which}${bad.length > 3 ? ' and others' : ''} (UTC). Everything around is copied. It is tried again by itself.`));
  }
  if (nothing && s.none! >= NONE) {
    yield place();
    throw new Problem('service', `RingCentral couldn't put the team messages together, three times in a row. It is tried again by itself.${s.why ? ` ${s.why}` : ''}`);
  }
  // Not at the end yet: older ones were never tried, or a bad stretch is still being cut down.
  if (s.old || (gaps.length < GAPS && gaps.some((g) => long(g) && g.next <= now))) {
    yield place();
    throw new Problem('limit', 'RingCentral can\'t put all older messages together at the moment. It goes on by itself.', { code: 'export', retryAt: new Date(ctx.now().getTime() + HOUR) });
  }
  yield place(true);
}
