/** What people ask Microsoft 365 Copilot and what it answers. There is no list of changes, so each person is asked by time. */
import { defineConnector, Problem, type Captured, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { versionOf } from '../../core/ids.js';
import { timeStream, walkMany } from '../../core/many.js';
import { addressOf, appFields, appSteps, graph, graphLink, people, peopleField, personOf, wordsOf, type GraphPage, type GraphUser, type IdentitySet } from '../_shared/microsoft.js';

interface Interaction {
  readonly id: string;
  readonly sessionId?: string;
  readonly requestId?: string;
  readonly appClass?: string;
  readonly interactionType?: 'userPrompt' | 'aiResponse';
  readonly createdDateTime: string;
  readonly contexts?: ReadonlyArray<{ readonly displayName?: string }>;
  readonly from?: IdentitySet | null;
  readonly body?: { readonly contentType?: string; readonly content?: string } | null;
  readonly attachments?: ReadonlyArray<{ readonly name?: string | null; readonly contentType?: string; readonly contentUrl?: string | null; readonly content?: string | null }>;
  readonly links?: ReadonlyArray<{ readonly linkUrl?: string; readonly displayName?: string }>;
}

const path = (u: GraphUser): string => `/copilot/users/${u.id}/interactionHistory/getAllEnterpriseInteractions`;

/** The words of an answer often stand in a card and not in the body. */
export function answerWords(i: Interaction): string {
  const out = [wordsOf(i.body)];
  for (const a of i.attachments ?? []) {
    if (!a.content || !/adaptive/i.test(a.contentType ?? '')) continue;
    try {
      const look = (v: unknown): void => {
        if (Array.isArray(v)) v.forEach(look);
        else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) k === 'text' && typeof x === 'string' ? out.push(x) : look(x);
      };
      look(JSON.parse(a.content));
    } catch {
      // the card stays in the original
    }
  }
  return out.filter(Boolean).join('\n');
}

function toItem(u: GraphUser, i: Interaction): Captured {
  const me: Person = { ...(u.displayName ? { name: u.displayName } : {}), address: addressOf(u) };
  const copilot: Person = { name: i.from?.application?.displayName ?? 'Copilot' };
  const asked = i.interactionType === 'userPrompt';
  return {
    sourceId: `${i.sessionId ?? ''} ${i.id}`.trim(),
    version: versionOf({ body: i.body?.content ?? '', cards: (i.attachments ?? []).map((a) => a.content ?? a.contentUrl ?? '') }),
    kind: 'message',
    account: u.id,
    sender: asked ? me : (personOf(i.from) && copilot) || copilot,
    recipients: [asked ? { name: 'Copilot' } : me],
    sentAt: i.createdDateTime,
    direction: asked ? 'out' : 'in',
    conversation: i.sessionId ? { id: i.sessionId } : undefined,
    title: asked ? 'Question to Copilot' : 'Answer of Copilot',
    text: answerWords(i),
    original: { name: 'interaction.json', type: 'application/json', data: JSON.stringify(i) },
    extra: { person: addressOf(u), ...(i.appClass ? { app: i.appClass.split('.').pop()! } : {}), ...(i.contexts?.[0]?.displayName ? { context: i.contexts[0].displayName } : {}), ...(i.links?.length ? { sources: i.links.map((l) => l.displayName ?? l.linkUrl).join(', ').slice(0, 500) } : {}) },
  };
}

const limits = (from: string, to: string) => ({ $top: 100, $filter: `createdDateTime gt ${new Date(Date.parse(from) - 1).toISOString()} and createdDateTime lt ${to}` });

const noLicence = (err: Problem): boolean => err.kind === 'permission' && /licen[sc]e/i.test(err.more.code ?? '');
const api = (ctx: Parameters<typeof graph>[0]): Http =>
  graph(ctx, {
    explain: (code, status) => (/licen[sc]e/i.test(code) ? new Problem('permission', 'This person has no Microsoft 365 Copilot licence.', { status, code }) : undefined),
  });

export default defineConnector({
  id: 'microsoft365-copilot',
  name: 'Microsoft 365 Copilot',
  group: 'notes',
  everyMinutes: 60,
  fields: [...appFields, peopleField('Whose questions and answers to copy. They need a Copilot licence.')],
  setup: [...appSteps(['AiEnterpriseInteraction.Read.All', 'User.Read.All']), { text: 'Fill in the boxes below and press Test.' }],

  async test(ctx) {
    const http = api(ctx);
    const all = await people(ctx, http);
    const found: string[] = [];
    for (const u of all.slice(0, 10)) {
      try {
        const now = ctx.now().getTime();
        await http.json(path(u), { query: limits(new Date(now - 3_600_000).toISOString(), new Date(now).toISOString()) });
        found.push(addressOf(u));
      } catch (err) {
        if (!(err instanceof Problem) || !(noLicence(err) || err.kind === 'gone')) throw err;
      }
    }
    if (!found.length) return { ok: false, message: 'The sign-in works, but none of these people has a Microsoft 365 Copilot licence.' };
    return { ok: true, message: `Works. Questions and answers of ${found.length === 1 ? '1 person' : `${found.length} people`} can be read.`, found };
  },

  async *pull(ctx, cursor) {
    const http = api(ctx);
    const everybody = ctx.list('people').length === 0;
    const streams = (await people(ctx, http, true)).map((u) =>
      timeStream<Interaction>(ctx, u.id, addressOf(u), {
        earliest: ctx.since ?? '2023-01-01T00:00:00Z',
        // Microsoft doesn't say how late an answer may appear in this list. What is known isn't stored twice.
        overlapMinutes: 1440,
        page: async ({ from, to, next }) => {
          const r = await http.json<GraphPage<Interaction>>(next ? graphLink(next) : path(u), next ? {} : { query: limits(from, to) });
          return { items: r.value ?? [], next: r['@odata.nextLink'] };
        },
        each: (i) => toItem(u, i),
      }),
    );
    yield* walkMany(ctx, cursor, streams, { nothing: (err) => everybody && (noLicence(err) || err.kind === 'gone') });
  },
});
