/**
 * Calls and meetings of Microsoft Teams: who called whom and when (call records), and the recordings and transcripts of
 * meetings and calls: a meeting belongs to its organizer, a call to the person who started the recording or the transcript.
 */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Attachment, type Captured, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';
import { addressOf, appFields, appSteps, graph, graphLink, graphPages, people, peopleField, personOf, type GraphPage, type GraphUser, type IdentitySet } from '../_shared/microsoft.js';

interface CallRecord {
  readonly id: string;
  readonly version: number;
  readonly type?: string;
  readonly modalities?: readonly string[];
  readonly startDateTime: string;
  readonly endDateTime?: string;
  readonly joinWebUrl?: string | null;
  readonly organizer_v2?: { readonly id?: string; readonly identity?: IdentitySet | null } | null;
}
interface Artifact {
  readonly id: string;
  readonly meetingId?: string | null;
  readonly callId?: string | null;
  readonly createdDateTime: string;
  readonly endDateTime?: string | null;
  readonly transcriptContentUrl?: string;
  readonly recordingContentUrl?: string;
}
interface Meeting {
  readonly subject?: string | null;
  readonly participants?: { readonly organizer?: { readonly upn?: string | null }; readonly attendees?: ReadonlyArray<{ readonly upn?: string | null; readonly identity?: IdentitySet }> };
}

/** The four lists for each person. A transcript or a recording carries the start of its meeting as its time. */
const LISTS = [
  { key: 'mt', path: 'onlineMeetings/getAllTranscripts', person: 'meetingOrganizerUserId', what: 'transcript', of: 'meeting' },
  { key: 'mr', path: 'onlineMeetings/getAllRecordings', person: 'meetingOrganizerUserId', what: 'recording', of: 'meeting' },
  { key: 'ct', path: 'adhocCalls/getAllTranscripts', person: 'userId', what: 'transcript', of: 'call' },
  { key: 'cr', path: 'adhocCalls/getAllRecordings', person: 'userId', what: 'recording', of: 'call' },
] as const;
const PLAIN = 'application/vnd.microsoft.graph.transcript+text';
const POLICY = 'Microsoft doesn\'t let this app read the meetings of this person. Do step 5, the application access policy. It can take half an hour until it works. Whoever has another policy of this kind needs this one by name.';
/** The file that an item lacks as long as the organization doesn't give out who spoke. */
const NAMED = 'transcript with names.vtt';
/** A new transcript that isn't there yet is asked for again so long, by the overlap of the walk. */
const DAY = 86_400_000;

type List = (typeof LISTS)[number];
/** The first page of a list. Microsoft writes the person of a call without quotation marks and the one of a meeting with them. */
async function firstPage(http: Http, u: GraphUser, l: List, from: string, to: string): Promise<GraphPage<Artifact>> {
  const path = (person: string) => `/users/${u.id}/${l.path}(${l.person}=${person},startDateTime=${from},endDateTime=${to})`;
  if (l.of === 'meeting') return http.json(path(`'${u.id}'`));
  try {
    return await http.json(path(u.id));
  } catch (err) {
    if (!(err instanceof Problem) || err.more.status !== 400) throw err;
    return http.json(path(`'${u.id}'`));
  }
}
const artifactPath = (u: GraphUser, l: List, a: Pick<Artifact, 'id' | 'meetingId' | 'callId'>): string => `/users/${u.id}/${l.path.split('/')[0]}/${encodeURIComponent((l.of === 'meeting' ? a.meetingId : a.callId) ?? '')}/${l.what}s/${encodeURIComponent(a.id)}`;

/** Shared mailboxes and people without Teams have no meetings of their own. */
const noTeams = (err: Problem): boolean => err.kind === 'gone' || (err.kind === 'permission' && /licen[sc]e|not.?(enabled|provisioned)/i.test(err.more.code ?? ''));

/** Spoken words without the time marks; the name of the speaker stays. */
export const spoken = (vtt: string): string =>
  vtt.replace(/^WEBVTT.*$/m, '').split(/\r?\n/).filter((l) => l.trim() && !/-->/.test(l) && !/^[\w-]+\/\d+(-\d+)?$|^\d+$/.test(l.trim())).map((l) => l.replace(/<v\s+([^>]*)>/g, '$1: ').replace(/<\/?[^>]+>/g, '')).join('\n');

export default defineConnector({
  id: 'microsoft-teams-meetings',
  name: 'Microsoft Teams meetings and calls',
  group: 'voice',
  everyMinutes: 60,
  fields: [
    ...appFields,
    peopleField('Whose recordings and transcripts to copy. The list of calls is always that of the whole organization. A call belongs to the person who started its recording, so leave the box empty to miss none.'),
    { id: 'recordings', label: 'Copy the video of recordings too', kind: 'yes-no', start: 'yes', optional: true, help: 'A meeting of 30 to 60 minutes is about 350 MB.' },
    { id: 'names', label: 'Transcripts with the names of the speakers', kind: 'yes-no', start: 'yes', optional: true, help: 'With "Yes" you are told when Microsoft leaves the names out, and they are fetched once step 6 is done. Choose "No" only if your organization doesn\'t want apps to read the names.' },
  ],
  setup: [
    ...appSteps(['CallRecords.Read.All', 'OnlineMeetings.Read.All', 'OnlineMeetingTranscript.Read.All', 'OnlineMeetingRecording.Read.All', 'CallTranscripts.Read.All', 'CallRecordings.Read.All', 'User.Read.All']),
    { text: 'Meetings need one more permission, which is given with a few lines in Teams PowerShell. Open PowerShell on a Windows computer and enter these lines one after the other. First: Install-Module MicrosoftTeams -Scope CurrentUser (answer each question with Y). Then: Set-ExecutionPolicy -Scope Process RemoteSigned (answer with Y; it holds only for this window, and without it Windows refuses the module). Then: Connect-MicrosoftTeams (a window for the sign-in opens). Then: New-CsApplicationAccessPolicy -Identity Archive -AppIds "<your client ID>" At the end: Grant-CsApplicationAccessPolicy -PolicyName Archive -Global (this reaches everybody without a policy of their own. For each person who has one already: Grant-CsApplicationAccessPolicy -PolicyName Archive -Identity "<the person\'s sign-in address>")', link: { label: 'How to do it', url: 'https://learn.microsoft.com/en-us/graph/cloud-communication-online-meeting-application-access-policy' } },
    { text: 'Switch on that apps may read transcripts. Microsoft has this off at first. Open the Teams admin center, Meetings, Meeting settings. Under Transcript API access turn Microsoft Graph access On, press Configure, and turn Include speaker attribution On. Without the second switch the transcripts come without the names of the speakers.', link: { label: 'Microsoft: transcript API access', url: 'https://learn.microsoft.com/en-us/microsoftteams/meeting-transcript-api-access' } },
    { text: 'Fill in the boxes below and press Test. A recording or a transcript is only there if somebody switched it on in the meeting. Let people switch on both: Microsoft leaves out recordings of meetings without a transcript.' },
  ],

  async test(ctx) {
    const http = api(ctx);
    const now = ctx.now().getTime();
    const from = new Date(now - 7 * 86_400_000).toISOString();
    const calls = await http.json<GraphPage<CallRecord>>('/communications/callRecords', { query: { $filter: `startDateTime ge ${from}` } });
    const all = await people(ctx, http);
    if (!all.length) return { ok: false, message: 'The sign-in works, but no people were found.' };
    const named = ctx.list('people').length > 0;
    let works = false;
    for (const u of all.slice(0, 10)) {
      try {
        for (const l of LISTS) await firstPage(http, u, l, from, new Date(now).toISOString());
        works = true;
      } catch (err) {
        if (!(err instanceof Problem) || !noTeams(err)) throw err;
        if (named) return { ok: false, message: `${addressOf(u)} has no meetings in Teams. Check the licence of this person, or take the address out.` };
      }
      if (works && !named) break;
    }
    if (!works) return { ok: false, message: 'The sign-in works, but none of the first ten people uses Teams. Name the people in the box People.' };
    return { ok: true, message: `Works. ${calls.value?.length ? 'Calls of the last week were found.' : 'There was no call in the last week.'}`, found: all.slice(0, 20).map(addressOf) };
  },

  async *pull(ctx, cursor) {
    const http = api(ctx);
    const account = ctx.field('tenant').toLowerCase();
    const all = await people(ctx, http, true);
    const everybody = ctx.list('people').length === 0;
    const known = new Map(all.map((u) => [u.id, u]));
    const probe = () => http.json('/users', { query: { $select: 'id', $top: 1 } });
    const meetings = new Map<string, Promise<Meeting | undefined>>();

    async function call(c: CallRecord): Promise<Captured | undefined> {
      if (await ctx.known({ account, sourceId: c.id, version: String(c.version) })) return undefined;
      const others: Array<{ id: string; identity?: IdentitySet | null }> = [];
      for await (const page of graphPages<{ id: string; identity?: IdentitySet | null }>(http, `/communications/callRecords/${c.id}/participants_v2`)) others.push(...page);
      const sender = who(c.organizer_v2, known);
      const recipients = others.map((p) => who(p, known)).filter((p): p is Person => p !== undefined && p.address !== sender?.address);
      const seconds = c.endDateTime ? Math.round((Date.parse(c.endDateTime) - Date.parse(c.startDateTime)) / 1000) : undefined;
      return {
        sourceId: c.id,
        version: String(c.version),
        kind: 'call',
        account,
        sender,
        recipients,
        sentAt: c.startDateTime,
        title: c.type === 'groupCall' ? 'Meeting or group call' : 'Call',
        original: { name: 'call.json', type: 'application/json', data: JSON.stringify({ ...c, participants_v2: others }) },
        extra: { ...(seconds !== undefined ? { seconds } : {}), ...(c.modalities?.length ? { with: c.modalities.join(', ') } : {}), ...(c.joinWebUrl ? { address: c.joinWebUrl } : {}) },
      };
    }

    /** Trouble with one call or one transcript: it is told and tried again later, and the ones behind it are copied. */
    async function orLater(care: Care, id: string, name: string, get: () => Promise<Captured | undefined>): Promise<Captured | undefined> {
      try {
        return await get();
      } catch (err) {
        const p = await care.own(err);
        if (p.kind === 'permission') throw err;
        if (p.kind === 'gone') return undefined;
        await probe();
        await care.miss(id, name, err);
        return undefined;
      }
    }

    async function artifact(u: GraphUser, l: List, a: Artifact, care: Care, again = false): Promise<Captured | undefined> {
      const sourceId = `${l.what} ${a.id}`;
      if (!again && (await ctx.known({ account: u.id, sourceId, version: l.what }))) return undefined;
      const url = graphLink((l.what === 'transcript' ? a.transcriptContentUrl : a.recordingContentUrl)?.trim() || `https://graph.microsoft.com/v1.0${artifactPath(u, l, a)}/content`);
      let meeting: Meeting | undefined;
      if (l.of === 'meeting' && a.meetingId) {
        if (!meetings.has(a.meetingId)) meetings.set(a.meetingId, meetingOf(http, u, a.meetingId));
        meeting = await meetings.get(a.meetingId);
      }
      let words: string | undefined;
      const files: Attachment[] = [];
      if (l.what === 'transcript') {
        // A copy without the names is there. It is asked for again until they come, or nobody wants them any more.
        const there = again && (await ctx.known({ account: u.id, sourceId, version: l.what }));
        const wanted = ctx.field('names') !== 'no';
        if (there && !wanted) {
          care.done(idOf(u, l, a));
          return undefined;
        }
        try {
          const t = await transcript(http, url, !there);
          words = t.words;
          if (t.refused && wanted) files.push(care.file(idOf(u, l, a), NAMED, 'text/vtt', () => Promise.reject(t.refused)));
          else if (there) files.push({ name: NAMED, type: 'text/vtt', data: Buffer.from(t.words) });
        } catch (err) {
          if (there || !(err instanceof Problem) || err.kind !== 'gone') throw err;
          if (!again && ctx.now().getTime() - Date.parse(a.createdDateTime) < DAY) return undefined;
          files.push({ name: 'transcript.vtt', type: 'text/vtt', data: () => Promise.reject(new Problem('gone', 'Microsoft lists this transcript, but doesn\'t give it out: the meeting has expired, the transcript was deleted, or nobody spoke.', err.more)) });
        }
      }
      const details = JSON.stringify({ ...a, meeting });
      const video = l.what === 'recording' && ctx.field('recordings') !== 'no';
      return {
        sourceId,
        version: l.what,
        kind: 'recording',
        account: u.id,
        sender: { ...(u.displayName ? { name: u.displayName } : {}), address: addressOf(u) },
        recipients: (meeting?.participants?.attendees ?? []).map((p): Person => ({ ...(p.identity?.user?.displayName ? { name: p.identity.user.displayName } : {}), ...(p.upn ? { address: p.upn.toLowerCase() } : {}) })).filter((p) => p.name || p.address),
        sentAt: a.createdDateTime,
        conversation: { id: a.meetingId ?? a.callId ?? a.id, ...(meeting?.subject ? { name: meeting.subject } : {}) },
        title: `${meeting?.subject || (l.of === 'meeting' ? 'Meeting' : 'Call')} (${l.what})`,
        text: words ? spoken(words) : undefined,
        original: words !== undefined ? { name: 'transcript.vtt', type: 'text/vtt', data: words || 'WEBVTT\n' } : { name: `${l.what}.json`, type: 'application/json', data: details },
        attachments: words !== undefined ? [{ name: 'details.json', type: 'application/json', data: Buffer.from(details) }, ...files] : files.length ? files : video ? [care.file(idOf(u, l, a), 'recording.mp4', 'video/mp4', () => http.stream(url))] : [],
        extra: { organizer: addressOf(u), ...(l.what === 'transcript' || video ? {} : { withoutVideo: true }) },
      };
    }

    // The interface knows the last 30 days, and a record comes after the end of a call, so two days are asked again.
    const month = ctx.now().getTime() - 30 * 86_400_000 + 3_600_000;
    const streams = (care: Care): Stream[] => [
      timeStream<CallRecord>(ctx, 'calls', 'Calls', {
        overlapMinutes: 2 * 1440,
        earliest: new Date(Math.max(month, ctx.since ? Date.parse(ctx.since) : 0)).toISOString(),
        page: async ({ from, to, next }) => {
          const start = Date.parse(from) < month ? new Date(month).toISOString() : from; // after a long pause
          if (start >= to) return { items: [] };
          const r = await http.json<GraphPage<CallRecord>>(next ? graphLink(next) : '/communications/callRecords', next ? {} : { query: { $filter: `startDateTime ge ${start} and startDateTime lt ${to}` } });
          return { items: r.value ?? [], next: r['@odata.nextLink'] };
        },
        each: (c) => orLater(care, `calls ${c.id}`, 'A call', () => call(c)),
        atOnce: 4,
      }),
      ...all.flatMap((u) =>
        LISTS.map((l) =>
          timeStream<Artifact>(ctx, `${l.key} ${u.id}`, addressOf(u), {
            overlapMinutes: 2 * 1440,
            days: 180,
            earliest: ctx.since ?? '2019-01-01T00:00:00Z',
            page: async ({ from, to, next }) => {
              const r = next ? await http.json<GraphPage<Artifact>>(graphLink(next)) : await firstPage(http, u, l, from, to);
              return { items: r.value ?? [], next: r['@odata.nextLink'] };
            },
            each: (a) => orLater(care, idOf(u, l, a), `A ${l.what} of ${addressOf(u)}`, () => artifact(u, l, a, care)),
          }),
        ),
      ),
    ];
    yield* careful(ctx, cursor, {
      probe,
      walk: (care, at) => walkMany(ctx, at, streams(care), { nothing: (err) => everybody && noTeams(err) }),
      again: async (id, care) => {
        const [key, one, of, artifactId] = id.split(' ');
        if (key === 'calls') return call(await http.json<CallRecord>(`/communications/callRecords/${one}`));
        const u = all.find((x) => x.id === one);
        const l = LISTS.find((x) => x.key === key);
        if (!u || !l) throw new Problem('gone', 'The meetings of this person are no longer copied.');
        const a = await http.json<Artifact>(artifactPath(u, l, { id: artifactId, meetingId: of, callId: of }));
        return artifact(u, l, a, care, true);
      },
    });
  },
});

const idOf = (u: GraphUser, l: List, a: Artifact): string => `${l.key} ${u.id} ${(l.of === 'meeting' ? a.meetingId : a.callId) ?? ''} ${a.id}`;

const api = (ctx: Parameters<typeof graph>[0]): Http =>
  graph(ctx, {
    explain: (code, status) => {
      if (code === 'GraphAccessToTranscriptsDisabled') return new Problem('permission', 'Microsoft doesn\'t let apps read transcripts until it is switched on: Teams admin center, Meetings, Meeting settings, Transcript API access, Microsoft Graph access (step 6).', { status, code });
      if (code === 'SpeakerAttributionNotAllowed') return new Problem('permission', 'Microsoft gives out transcripts only without the names of the speakers. Switch on Include speaker attribution in the Teams admin center, Meetings, Meeting settings, Transcript API access (step 6). If your organization doesn\'t want that, choose "No" for the names in this connection.', { status, code });
      if (/application ?access ?policy/i.test(code) || code === 'NoApplicationAccessPolicy') return new Problem('permission', POLICY, { status, code });
      if (status === 403) return new Problem('permission', `Microsoft doesn't allow this. Check the permissions of step 2 and the consent of step 4. For meetings, step 5 is needed too: the application access policy.`, { status, code });
      return undefined;
    },
  });

function who(p: { readonly id?: string; readonly identity?: IdentitySet | null } | null | undefined, known: ReadonlyMap<string, GraphUser>): Person | undefined {
  return personOf(p?.identity, known) ?? (p?.id ? { address: p.id } : undefined);
}

/** The words, with the names of the speakers unless the organization refuses them. `plain`: then the words without them. */
async function transcript(http: Http, url: string, plain: boolean): Promise<{ readonly words: string; readonly refused?: Problem }> {
  try {
    return { words: await http.text(url, { headers: { accept: 'text/vtt' } }) };
  } catch (err) {
    if (!plain || !(err instanceof Problem) || err.more.code !== 'SpeakerAttributionNotAllowed') throw err;
    return { words: await http.text(url, { headers: { accept: PLAIN } }), refused: err };
  }
}

/** Subject and people of a meeting; a meeting that has run out can't be read any more. */
async function meetingOf(http: Http, u: GraphUser, id: string): Promise<Meeting | undefined> {
  try {
    return await http.json<Meeting>(`/users/${u.id}/onlineMeetings/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err instanceof Problem && ['gone', 'permission'].includes(err.kind)) return undefined;
    throw err;
  }
}
