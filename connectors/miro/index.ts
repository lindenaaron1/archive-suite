/** Miro for companies: every change on every board and all comments out of the content logs, and whole boards as files. */
import { randomUUID } from 'node:crypto';
import { defineConnector, isCursor, Problem, type Captured, type Ctx, type Cursor, type Json } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { accessToken } from '../../core/oauth.js';
import { htmlToText } from '../../core/text.js';
import { careful, isGeneral, type Care } from '../../core/careful/care.js';
import { LATER, sturdy } from '../../core/careful/sturdy.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';
import { markRanOut, type TimeRange, type TimeWalk } from '../../core/paging.js';
import { oneFile } from '../_shared/calls.js';
import { partOf } from '../_shared/part.js';
import { inPieces } from '../../core/many.js';

interface Log {
  readonly id: string;
  /** The board. */
  readonly contentId: string;
  readonly actionType: 'create' | 'update' | 'delete';
  readonly actionTime: string;
  readonly actor?: { readonly id?: string; readonly email?: string; readonly name?: string };
  readonly itemType?: string;
  readonly itemId: string;
  readonly state?: unknown;
  readonly relationships?: ReadonlyArray<{ readonly type?: string; readonly itemType?: string; readonly itemId?: string }>;
  readonly ai?: { readonly assisted?: boolean };
}
interface Board {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly createdAt?: string;
  readonly modifiedAt?: string;
  readonly modifiedBy?: { readonly name?: string };
  readonly owner?: { readonly name?: string };
  readonly team?: { readonly name?: string };
  readonly viewLink?: string;
}
/** One step of a talk with Miro's AI. Several steps make a turn, and several turns a session. */
interface AiLog {
  readonly id: string;
  readonly createdAt: string;
  readonly session?: { readonly id?: string };
  readonly surface?: string;
  readonly actor?: { readonly id?: string; readonly type?: string; readonly name?: string; readonly email?: string };
  readonly object?: { readonly id?: string; readonly type?: string; readonly name?: string };
  readonly eventType?: string;
  readonly turnId?: string;
  readonly details?: { readonly truncated?: boolean } & Readonly<Record<string, unknown>>;
  readonly model?: { readonly name?: string };
  readonly tool?: { readonly name?: string };
}
type BoardShort = Pick<Board, 'id' | 'name' | 'modifiedAt'> & { by?: string; link?: string };
interface BoardState {
  /** When a round through all boards ended. */
  looked?: string;
  /** Boards up to here are done in this round. */
  offset?: number;
  /** Boards that Miro made no file of in this round. */
  bad?: string[];
  /** The first of them, and why. */
  first?: string;
  /** What the last round ended without. Told until the next one. */
  without?: { boards: number; first: string };
  /** The list is looked through a second time. */
  twice?: boolean;
  /** The list ended here, although there are more boards. */
  short?: { at: number; total?: number; said?: boolean };
  /** Miro is making files of these boards. `ask`: the same request asked twice makes one job. */
  job?: { ask: string; id?: string; since: string; next?: number; boards: BoardShort[] };
}

const API = 'https://api.miro.com';
const LOGS = 1000;
const BOARDS = 50;
const DAY = 86_400_000;
const SCOPES = ['contentlogs:export', 'boards:read', 'boards:export'];
/** Only for the talks with Miro's AI. */
const AI_SCOPE = 'aiinteractionlogs:read';
const signIn = { authorizeUrl: 'https://miro.com/oauth/authorize', tokenUrl: `${API}/v1/oauth/token`, scopes: [], clientId: 'clientId', clientSecret: 'clientSecret', proofKey: false } as const;

const connect = (ctx: Ctx): Http =>
  ctx.http.with({
    base: API,
    auth: accessToken(ctx, { signIn, name: 'Miro' }),
    explain: ({ status, headers }) => {
      if (status === 403) return new Problem('permission', 'Miro doesn\'t allow this. It needs the Enterprise plan (for the logs perhaps with the add-on Enterprise Guard), a Company Admin who signs in, eDiscovery switched on in the settings of the company, and the scopes of step 2.', { status });
      const reset = Number(headers.get('x-ratelimit-reset'));
      if (status !== 429 || !reset || headers.has('retry-after')) return undefined;
      // Seconds since 1970; a moment more, because clocks differ.
      const at = reset > 1e11 ? reset : reset * 1000;
      return new Problem('limit', 'Miro asks for a pause.', { status, retryAt: new Date(Math.min(Math.max(at, ctx.now().getTime()) + 2000, ctx.now().getTime() + 120_000)) });
    },
  });

async function organization(http: Http): Promise<string> {
  const t = await http.json<{ organization?: { id?: string }; scopes?: readonly string[] }>('/v1/oauth-token');
  if (!t.organization?.id) throw new Problem('setup', 'The person who signed in belongs to no company with the Enterprise plan of Miro.');
  return t.organization.id;
}

const TEXTS = /^(text|plainText|content|title|description|caption|message|body|name|label|url)$/i;

/** The words in the state of a board item. Miro doesn't describe this part, so everything that is called like words is taken. */
export function wordsOf(state: unknown): string {
  const out: string[] = [];
  const look = (x: unknown, key = '', depth = 0): void => {
    if (depth > 12) return;
    if (typeof x === 'string') {
      const words = TEXTS.test(key) ? (x.includes('<') ? htmlToText(x) : x).trim() : '';
      if (words && !out.includes(words)) out.push(words);
    } else if (Array.isArray(x)) x.forEach((y) => look(y, key, depth + 1));
    else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) look(v, k, depth + 1);
  };
  look(state);
  return out.join('\n');
}

const STEPS: Readonly<Record<string, string>> = {
  input: 'Question to Miro\'s AI',
  output: 'Answer of Miro\'s AI',
  model_invocation_request: 'What Miro\'s AI sent to the model',
  model_invocation_response: 'What the model answered',
  tool_invocation_request: 'What Miro\'s AI asked a tool',
  tool_invocation_response: 'What the tool answered',
};
/** What the details say. Miro doesn't describe them for each step, so all words are taken, but no numbers and signs of the program. */
function aiWords(details: unknown): string {
  const out: string[] = [];
  const look = (x: unknown, key = '', depth = 0): void => {
    if (depth > 12) return;
    if (typeof x === 'string') {
      if (x.trim() && !/^(id|type|status|role|mimeType)$|I[dD]s?$/.test(key) && !out.includes(x.trim())) out.push(x.trim());
    } else if (Array.isArray(x)) x.forEach((y) => look(y, key, depth + 1));
    else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) look(v, k, depth + 1);
  };
  look(details);
  return out.join('\n');
}

const aiPage = (http: Http, org: string, o: { from: string; to: string; next?: string }) =>
  http.json<{ data?: readonly AiLog[]; cursor?: string }>(`/v2/orgs/${encodeURIComponent(org)}/ai-interaction-logs`, { query: { from: o.from, to: o.to, cursor: o.next, limit: 100, sorting: 'asc' } });

/** So many days a company can keep its logs. Miro refuses a question that begins before that. */
const KEPT = [365, 180, 90, 30];

const logPage = (http: Http, org: string, o: { from: string; to: string; next?: string }) =>
  http.json<{ data?: readonly Log[]; cursor?: string }>(`/v2/orgs/${encodeURIComponent(org)}/content-logs/items`, { query: { from: o.from, to: o.to, cursor: o.next, limit: LOGS, sorting: 'asc' } });

/** Pages of a log from as far back as Miro keeps it. `pieces`: a step is asked for in pieces, the oldest first, so one that lies before the logs isn't the end. */
function asFarAsKept<T>(ctx: Ctx, get: (o: TimeRange) => Promise<{ data?: readonly T[]; cursor?: string }>, pieces = false): TimeWalk<T>['page'] {
  /** The logs go back no further than here. */
  let end = false;
  return async ({ from, to, next }) => {
    if (end && next === undefined) return { items: [] };
    // The next page has to be asked for with the same beginning as the first one.
    const ask = async (start: string, mark?: string) => {
      const r = await get({ from: start, to, next: mark });
      return { items: r.data ?? [], next: r.cursor ? `${start} ${r.cursor}` : undefined };
    };
    const refused = (err: unknown) => err instanceof Problem && err.more.status === 400;
    if (next !== undefined) return ask(next.slice(0, next.indexOf(' ')), next.slice(next.indexOf(' ') + 1));
    let first: unknown;
    try {
      return await ask(from);
    } catch (err) {
      if (!refused(err)) throw err;
      first = err;
    }
    // The step begins before the logs do. An hour is left free, because the clocks go on meanwhile.
    const now = ctx.now().getTime();
    for (const days of KEPT) {
      const start = new Date(now - days * DAY + 3_600_000).toISOString();
      if (start <= from || start >= to) continue;
      try {
        return await ask(start);
      } catch (err) {
        if (!refused(err)) throw err;
      }
    }
    // The whole step lies before the logs: this is the end. A refusal of the newest step has another reason.
    if (now - Date.parse(to) < (KEPT.at(-1)! - 1) * DAY) throw first;
    end = !pieces;
    return { items: [] };
  };
}

export default defineConnector({
  id: 'miro',
  name: 'Miro',
  group: 'notes',
  quietDays: 30,
  signIn,
  fields: [
    { id: 'clientId', label: 'Client ID', kind: 'text', help: 'From step 3.' },
    { id: 'clientSecret', label: 'Client secret', kind: 'secret', help: 'From step 3.' },
    {
      id: 'boards',
      label: 'Whole boards as files',
      kind: 'choice',
      start: 'PDF',
      optional: true,
      help: 'Once a day Miro makes a file of each board that has changed. Boards also hold pictures that the log of changes doesn\'t have.',
      choices: [
        { value: 'PDF', label: 'Yes, as PDF' },
        { value: 'SVG', label: 'Yes, as SVG' },
        { value: 'HTML', label: 'Yes, as web pages' },
        { value: 'no', label: 'No, only the changes and comments' },
      ],
    },
    { id: 'ai', label: 'Talks with Miro\'s AI', kind: 'yes-no', start: 'no', optional: true, help: 'What people ask Miro\'s own AI and what it answers. Only with the add-on Enterprise Guard, and only from the day on which a Company Admin switches these logs on. Miro calls this way in a beta.' },
  ],
  setup: [
    { text: 'In Miro, a Company Admin opens the company settings, then Security, Audit logs, Settings, Content logs, and sets how long the logs are kept. The start is 30 days; choose the longest time. Switch on eDiscovery in the same settings if boards are to be copied as files. For private boards of other people the same person also needs the permissions of a Content Admin.' },
    { text: 'Open your apps in Miro and press Create new app. Name: Archive. Leave "Expire user authorization token" switched on. Enter the address below as the redirect URI. Choose these scopes and nothing else: ' + SCOPES.join(', ') + '.', link: { label: 'Your apps', url: 'https://miro.com/app/settings/user-profile/apps' }, copy: 'return-address' },
    { text: 'Copy the client ID and the client secret of the app into the boxes below.' },
    { text: `You can leave this step out. To copy the talks with Miro's own AI too, a Company Admin switches on the AI interaction logs in the company settings (add-on Enterprise Guard). Add the scope ${AI_SCOPE} to the app, and choose Yes below. If you do it later, sign in once more afterwards.`, link: { label: 'Miro: AI interaction logs', url: 'https://help.miro.com/hc/en-us/articles/34049604547858' } },
    { text: 'Press "Sign in with Miro", and sign in as a Company Admin. Then press Test.' },
  ],

  async test(ctx) {
    const http = connect(ctx);
    const org = await organization(http);
    const now = ctx.now().getTime();
    const logs = await logPage(http, org, { from: new Date(now - DAY).toISOString(), to: new Date(now).toISOString() });
    const boards = await http.json<{ total?: number }>('/v2/boards', { query: { limit: BOARDS, offset: 0 } });
    const talks = ctx.field('ai') === 'yes' ? await aiPage(http, org, { from: new Date(now - DAY).toISOString(), to: new Date(now).toISOString() }) : undefined;
    return { ok: true, message: 'Works. The content logs can be read.', found: [...(talks ? [`${talks.cursor ? 'More than ' : ''}${talks.data?.length ?? 0} steps of talks with Miro's AI in the last day`] : []), `${logs.cursor ? 'More than ' : ''}${logs.data?.length ?? 0} changes in the last day`, `${boards.total ?? 0} boards`] };
  },

  async *pull(ctx, cursor) {
    const http = connect(ctx);
    const probe = () => organization(http);
    const alone = oneFile(ctx, probe);
    const account = await probe();
    const as = ctx.field('boards') || 'PDF';

    const names = new Map<string, Promise<string | undefined>>();
    const boardName = (id: string): Promise<string | undefined> => {
      let name = names.get(id);
      if (!name && names.size < 200) {
        name = http.json<Board>(`/v2/boards/${encodeURIComponent(id)}`).then(
          (b) => b.name,
          (err) => {
            // A board that is private or gone has no name here. Its changes are copied all the same.
            if (isGeneral(err)) throw err;
            return undefined;
          },
        );
        name.catch(() => undefined);
        names.set(id, name);
      }
      return name ?? Promise.resolve(undefined);
    };

    async function toItem(x: Log): Promise<Captured | undefined> {
      const base = { account, sourceId: `${x.itemType ?? 'item'} ${x.itemId}`, version: x.id };
      if (await ctx.known(base)) return undefined;
      const board = await boardName(x.contentId);
      const comment = /comment/.test(x.itemType ?? '');
      const parent = x.relationships?.find((r) => r.type === 'parent')?.itemId;
      return {
        ...base,
        kind: x.actionType === 'delete' ? 'deletion' : x.actionType === 'update' ? 'edit' : comment ? 'message' : 'post',
        sender: { ...(x.actor?.name ? { name: x.actor.name } : {}), address: x.actor?.email ?? x.actor?.id },
        sentAt: x.actionTime,
        versionAt: x.actionTime,
        conversation: { id: x.contentId, ...(board ? { name: board } : {}) },
        direction: 'internal',
        title: `${comment ? 'Comment' : 'Item'} on ${board ? `the board ${board}` : 'a board'}`,
        text: wordsOf(x.state),
        original: { name: 'log entry.json', type: 'application/json', data: JSON.stringify(x) },
        extra: { ...(parent ? { belongsTo: parent } : {}), ...(x.ai?.assisted ? { withAi: true } : {}) },
      };
    }

    /** One that breaks off in the middle each time is this one board's trouble, as long as Miro works. */
    async function* toItsEnd(file: AsyncIterable<Uint8Array>, later: (err: unknown) => Promise<void>): AsyncGenerator<Uint8Array> {
      try {
        yield* file;
      } catch (err) {
        if (!(err instanceof Problem) || (err.kind !== 'network' && isGeneral(err))) throw err;
        if (err.kind === 'network') await probe();
        const why = new Problem('service', 'The connection broke off each time while its file was being fetched. It is tried again tomorrow.', { code: LATER });
        await later(why);
        throw why;
      }
    }

    /** The logs go back no further than here. */
    const logs = timeStream<Log>(ctx, 'logs', 'Changes on boards', {
      earliest: new Date(Math.max(ctx.now().getTime() - 366 * DAY, Date.parse(ctx.since ?? '2000-01-01T00:00:00Z'))).toISOString(),
      overlapMinutes: 60,
      atOnce: 4,
      page: asFarAsKept(ctx, (o) => logPage(http, account, o)),
      each: toItem,
    });

    /** The time of these logs is the one at which they were stored, so nothing comes late. */
    const talks = timeStream<AiLog>(ctx, 'ai', 'Talks with Miro\'s AI', {
      earliest: new Date(Math.max(ctx.now().getTime() - 366 * DAY, Date.parse(ctx.since ?? '2000-01-01T00:00:00Z'))).toISOString(),
      overlapMinutes: 60,
      // Miro takes a month at most, and February has 28 days.
      page: inPieces(28, asFarAsKept(ctx, (o) => aiPage(http, account, o), true)),
      each: (x) => {
        const person = { ...(x.actor?.name ? { name: x.actor.name } : {}), address: x.actor?.email ?? x.actor?.id };
        const ai = { name: 'Miro AI' };
        const asked = x.eventType === 'input';
        return {
          account,
          sourceId: `ai ${x.id}`,
          version: 'first',
          kind: 'message',
          sender: asked ? person : ai,
          recipients: [asked ? ai : person],
          sentAt: x.createdAt,
          direction: 'internal',
          ...(x.session?.id ? { conversation: { id: x.session.id, name: `Miro AI${x.object?.name ? ` on ${x.object.name}` : ''}` } } : {}),
          title: STEPS[x.eventType ?? ''] ?? 'A step of Miro\'s AI',
          text: aiWords(x.details),
          original: { name: 'log entry.json', type: 'application/json', data: JSON.stringify(x) },
          extra: { ...(x.surface ? { surface: x.surface } : {}), ...(x.model?.name ? { model: x.model.name } : {}), ...(x.tool?.name ? { tool: x.tool.name } : {}), ...(x.details?.truncated ? { incomplete: true } : {}) },
        };
      },
    });

    /** Page by page through all boards: one job for the changed ones of a page, and on when its files are there. */
    const boards = (care: Care): Stream => ({
      key: 'boards',
      name: 'Whole boards',
      async *walk(before) {
        const s = (before ? structuredClone(before) : {}) as BoardState;
        const place = (done = false): Cursor => ({ cursor: structuredClone({ ...s, old: done ? undefined : { open: true } }) as unknown as Json, ...(done ? { done } : {}) });
        const jobs = `/v2/orgs/${encodeURIComponent(account)}/boards/export/jobs`;
        // Boards without a file are told in each run as long as it is so, also in those that don't look at the list.
        const tell = (between = false) => {
          if (between && s.without) ctx.problemWith('Whole boards', new Problem('service', `${s.without.boards === 1 ? 'One board isn\'t copied as a file yet and is' : `${s.without.boards} boards aren't copied as files yet and are`} asked for again once a day. ${s.without.first}`));
          // A limit of Miro that stays: no fault, so once is enough.
          if (!s.short || s.short.said) return;
          s.short.said = true;
          ctx.remark('Whole boards', `Miro's list of boards ended after ${s.short.at}${s.short.total ? `, although there are ${s.short.total}` : ''}. Miro gives out no more than 10,000 boards there. The boards behind them aren't copied as files. All changes and comments are copied, on all boards.`);
        };
        if (!s.job && s.offset === undefined && s.looked && ctx.now().getTime() - Date.parse(s.looked) < DAY) {
          tell(true);
          return void (yield place(true));
        }
        for (;;) {
          if (!s.job) {
            const offset = s.offset ?? 0;
            const r = await http.json<{ data?: readonly Board[]; total?: number }>('/v2/boards', { query: { limit: BOARDS, offset } }).catch((err: unknown) => {
              // A place behind the end of the list. The next round begins at its beginning.
              if (!offset || !markRanOut(err)) throw err;
              return { data: [], total: undefined };
            });
            if (offset && !r.data?.length && (r.total === undefined || offset < r.total)) s.short = { at: offset, ...(r.total ? { total: r.total } : {}), ...(s.short?.said ? { said: true } : {}) };
            else if (offset + (r.data?.length ?? 0) >= (r.total ?? 0)) delete s.short;
            const changed: BoardShort[] = [];
            for (const b of r.data ?? []) {
              const time = b.modifiedAt ?? b.createdAt;
              if (ctx.since && time && Date.parse(time) < Date.parse(ctx.since)) continue;
              if (s.bad?.includes(b.id) || (await ctx.known({ account, sourceId: `board ${b.id}`, version: `${time ?? 'one'} ${as}` }))) continue;
              changed.push({ id: b.id, name: b.name, modifiedAt: time, by: b.modifiedBy?.name ?? b.owner?.name, link: b.viewLink });
            }
            const next = offset + (r.data?.length ?? 0);
            const more = r.data?.length && next < (r.total ?? 0) ? next : undefined;
            if (!changed.length) {
              if (more === undefined && (s.twice || !s.bad)) break;
              // The board that was opened last comes first, so one that was opened while Miro made the files has moved to a place already passed.
              if (more === undefined) s.twice = true;
              s.offset = more ?? 0;
              yield place();
              continue;
            }
            s.job = { ask: randomUUID(), since: ctx.now().toISOString(), next: more, boards: changed };
            yield place();
          }
          const job = s.job;
          const bad = (s.bad ??= []);
          const aside = (id: string, name: string, err: Problem): void => {
            if (!bad.includes(id) && bad.length < 1000) bad.push(id);
            s.first ??= `${name}: ${err.message}`.slice(0, 400);
          };
          job.id ??= (await http.json<{ jobId: string }>(jobs, { query: { request_id: job.ask }, json: { boardIds: job.boards.map((b) => b.id), boardFormat: as } })).jobId;
          const { jobStatus } = await http.json<{ jobStatus?: string }>(`${jobs}/${encodeURIComponent(job.id)}`);
          const late = ctx.now().getTime() - Date.parse(job.since) > 2 * DAY;
          if (jobStatus !== 'FINISHED' && jobStatus !== 'CANCELLED' && !late) {
            tell(true);
            return void (yield place(true));
          }
          if (jobStatus === 'FINISHED') {
            const { results } = await http.json<{ results?: ReadonlyArray<{ boardId: string; status?: string; exportLink?: string; errorMessage?: string }> }>(`${jobs}/${encodeURIComponent(job.id)}/results`);
            for (const b of job.boards) {
              const base = { account, sourceId: `board ${b.id}`, version: `${b.modifiedAt ?? 'one'} ${as}` };
              if (bad.includes(b.id) || (await ctx.known(base))) continue;
              const done = results?.find((x) => x.boardId === b.id);
              const name = `The board ${b.name ?? b.id}`;
              // The board is asked for again with tomorrow's look at them, so that the ones behind it don't wait for it.
              const later = async (err: unknown): Promise<void> => {
                await care.only(`board ${b.id}`, name, err);
                aside(b.id, name, err as Problem);
              };
              try {
                if (!done?.exportLink) throw new Problem('service', `Miro made no file of it${done?.errorMessage ? `: ${done.errorMessage.slice(0, 200)}` : ''}. It is tried again tomorrow.`);
                const link = done.exportLink;
                // The link itself is the key; the sign-in stays here.
                const file = await sturdy(() => alone(() => ctx.http.stream(link)), undefined, ctx);
                const ending = /\.([a-z0-9]{2,5})$/i.exec(new URL(link).pathname)?.[1] ?? 'zip';
                yield {
                  ...base,
                  kind: 'file',
                  sender: b.by ? { name: b.by } : undefined,
                  sentAt: b.modifiedAt,
                  conversation: { id: b.id, ...(b.name ? { name: b.name } : {}) },
                  direction: 'internal',
                  title: name,
                  text: '',
                  original: { name: 'board.json', type: 'application/json', data: JSON.stringify(b) },
                  attachments: [{ name: `board.${ending}`, data: async () => (file instanceof Uint8Array ? file : toItsEnd(file, later)) }],
                  extra: { ...(b.link ? { address: b.link } : {}), format: as },
                };
                care.works(`board ${b.id}`);
              } catch (err) {
                await later(err);
              }
            }
          } else {
            const err = new Problem('service', 'Miro didn\'t finish the files. They are asked for again tomorrow.');
            await care.only('job', 'Whole boards', err);
            for (const b of job.boards) aside(b.id, 'Whole boards', err);
          }
          // Only when the files are stored it is known which of them broke off.
          yield place();
          s.offset = job.next;
          delete s.job;
          if (s.offset === undefined) {
            if (s.twice || jobStatus !== 'FINISHED') break;
            s.twice = true;
            s.offset = 0;
          }
          yield place();
        }
        delete s.offset;
        if (s.bad?.length) s.without = { boards: s.bad.length, first: s.first ?? '' };
        else delete s.without;
        delete s.bad;
        delete s.first;
        delete s.twice;
        s.looked = ctx.now().toISOString();
        tell();
        yield place(true);
      },
    });

    yield* careful(ctx, cursor, {
      probe,
      async *walk(care, at) {

        const read: Stream = {
          ...logs,
          async *walk(at, older) {
            for await (const x of logs.walk(at, older)) {
              // Read as far as here. Without news there is no item, and boards that fail are still trouble of one part.
              if (isCursor(x)) care.works(logs.key);
              yield x;
            }
          },
        };
        const streams = [read, ...(ctx.field('ai') === 'yes' ? [partOf(care, talks, probe)] : []), ...(as === 'no' ? [] : [partOf(care, boards(care), probe)])];
        yield* walkMany(ctx, at, streams);
      },
    });
  },
});
