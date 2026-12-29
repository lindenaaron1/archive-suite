/** Recordings of meetings and calls of a whole Webex organization with their transcripts, and the record of every call. */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Attachment, type Captured, type Ctx } from '../../core/contract.js';
import { versionOf } from '../../core/ids.js';
import { typeOfName } from '../../core/text.js';
import { inPieces, timeStream, walkMany, type Stream } from '../../core/many.js';
import { spokenWords } from '../_shared/vtt.js';
import { givenUp } from '../_shared/one-file.js';
import { ACCOUNT, olderMayBeClosed, webex, webexFields, webexSignIn, webexSteps, type Webex } from '../_shared/webex.js';

const SCOPES = ['spark-compliance:events_read', 'spark-compliance:meetings_read', 'spark-compliance:recordings_read'];
const DENIED = 'Webex doesn\'t allow this. The person who signed in has to be a compliance officer (step 1), and the integration needs all the scopes of step 3.';
/** Webex gives a recording's list for 30 days at most. */
const PIECE = 29;
/** A compliance officer sees recordings that were thrown away, too, until Webex deletes them for good. */
const STATES = ['available', 'deleted', 'purged'] as const;
/** Each recording brings up to six requests of its own before the place is saved. */
const PAGE = 20;
/** So long after a recording its transcript may still come. */
const LATE_DAYS = 2;
/** No cloud recording is older. */
const EARLIEST = '2010-01-01T00:00:00.000Z';

interface Recording {
  readonly id: string;
  readonly topic?: string;
  readonly createTime?: string;
  readonly timeRecorded?: string;
  readonly hostEmail?: string;
  readonly hostDisplayName?: string;
  readonly ownerEmail?: string;
  readonly meetingId?: string;
  readonly format?: string;
  readonly durationSeconds?: number;
  readonly sizeBytes?: number;
  readonly status?: string;
  readonly serviceData?: { readonly callSessionId?: string };
  readonly temporaryDirectDownloadLinks?: Readonly<Record<string, string | undefined>>;
}
interface CallEvent {
  readonly id: string;
  readonly created: string;
  readonly data: {
    readonly id?: string;
    readonly corelationId?: string;
    readonly callType?: string;
    readonly callDirection?: string;
    readonly isCallAnswered?: string | boolean;
    readonly callDurationSeconds?: string | number;
    readonly callStartTime?: string;
    readonly callingNumber?: string;
    readonly callingLineId?: string;
    readonly calledNumber?: string;
    readonly calledLineId?: string;
  };
}

/** Lists what is there, then what was thrown away. The state stands in front of the address of the next page. */
const inStates = (now: Date, list: (state: string, range: { from: string; to: string }, next?: string) => Promise<{ items: Recording[]; next?: string }>) =>
  inPieces<Recording>(PIECE, async ({ from, to, next }) => {
    const [state, address] = next === undefined ? [STATES[0] as string] : next.split(' ');
    const r = await list(state, { from, to }, address || undefined);
    // What was thrown away longer than a year ago is gone.
    const after = Date.parse(to) < now.getTime() - 366 * 86_400_000 ? undefined : STATES[STATES.indexOf(state as (typeof STATES)[number]) + 1];
    return { items: r.items, next: r.next ? `${state} ${r.next}` : after && `${after} ` };
  });

async function detailsOf(w: Webex, path: string, r: Recording): Promise<Recording | undefined> {
  const ask = (query: Record<string, string>) => w.http.json<Recording>(`${path}/${encodeURIComponent(r.id)}`, { query });
  try {
    try {
      return await ask({});
    } catch (err) {
      // Some organizations only give it together with the host.
      if (!(err instanceof Problem) || (err.kind !== 'gone' && err.kind !== 'permission') || !r.hostEmail) throw err;
      return await ask({ hostEmail: r.hostEmail });
    }
  } catch (err) {
    if (err instanceof Problem && err.kind === 'gone') return undefined;
    throw err;
  }
}

const NOT_YET = 'Webex had none of this recording yet. It is looked for again for 2 days; many recordings never get one.';

/** The links are new at every look, and throwing it away doesn't change the recording. What comes later completes it. */
const versionFor = (r: Recording, what: 'meeting' | 'call'): string => versionOf({ topic: topicOf(r, what), size: r.sizeBytes });
const topicOf = (r: Recording, what: 'meeting' | 'call'): string => r.topic?.trim() || (what === 'meeting' ? 'Meeting' : 'Call');

/**
 * `had`: this is a later look, for what was missing, and the film was there at the first one or not. Gives undefined as
 * long as nothing new can be had and something may still come.
 */
async function toItem(ctx: Ctx, w: Webex, care: Care, r: Recording, what: 'meeting' | 'call', had?: 'film' | 'nothing'): Promise<Captured | undefined> {
  const again = had !== undefined;
  // The list says enough to see that nothing is new; what may come later waits on a list of its own.
  if (!again && (await ctx.known({ account: ACCOUNT, sourceId: `${what} ${r.id}`, version: versionFor(r, what) }))) return undefined;
  const d = await detailsOf(w, what === 'meeting' ? '/recordings' : '/convergedRecordings', r);
  const links = d?.temporaryDirectDownloadLinks ?? {};
  const main = links.recordingDownloadLink ?? links.audioDownloadLink;
  // Without its file it is only worth keeping while it can still come; thrown away ones were kept before.
  if (!d || (!main && (d.status ?? r.status) !== 'available')) return undefined;
  const all = { ...r, ...d };
  const topic = topicOf(all, what);
  const wait = `${what} ${r.id} ${r.hostEmail ?? ''} ${had ?? (main ? 'film' : 'nothing')}`;
  const made = all.createTime ?? all.timeRecorded;
  const young = made !== undefined && ctx.now().getTime() - Date.parse(made) < LATE_DAYS * 86_400_000;
  if (young && (!main || !links.transcriptDownloadLink)) {
    // A film that couldn't be had before is tried at every look; it doesn't wait for the transcript.
    if (again && !(main && (had === 'nothing' || care.lacksFile(wait)))) return undefined;
    if (!again) care.later(wait, LATE_DAYS);
  }
  const files: Attachment[] = [];
  // At a later look "service" says that something is still to come: the film is kept, and the recording stays open.
  const late = (name: string) => young && files.push(care.file(wait, name, undefined, () => Promise.reject(new Problem(again ? 'service' : 'gone', NOT_YET, { status: 404 }))));
  // The links to recordings and transcripts hold their own mark; the notes need the sign-in, and only Webex gets it.
  if (main) {
    const ending = links.recordingDownloadLink ? (all.format === 'ARF' ? '.arf' : '.mp4') : '.mp3';
    const film = care.file(wait, `${topic}${ending}`, typeOfName(ending), () => ctx.http.stream(main));
    files.push(again && links.transcriptDownloadLink && care.lastTry(wait) ? givenUp(film) : film);
  } else late('recording');
  let text: string | undefined;
  if (links.transcriptDownloadLink) {
    try {
      const words = await ctx.http.text(links.transcriptDownloadLink);
      const vtt = /^\uFEFF?WEBVTT/.test(words);
      text = vtt ? spokenWords(words) : words;
      files.push({ name: `transcript.${vtt ? 'vtt' : 'txt'}`, type: vtt ? 'text/vtt' : 'text/plain', data: Buffer.from(words) });
    } catch (err) {
      const trouble = await care.own(err);
      files.push(care.file(wait, 'transcript', undefined, () => Promise.reject(trouble)));
    }
  } else late('transcript');
  for (const [link, name] of [['suggestedNotesDownloadLink', 'notes'], ['shortNotesDownloadLink', 'short notes'], ['actionItemsDownloadLink', 'action items']] as const) {
    const address = links[link];
    if (address) files.push(care.file(wait, `${name}.txt`, 'text/plain', () => w.file(address)));
  }
  const { temporaryDirectDownloadLinks: _links, ...record } = all;
  const host = all.hostEmail ?? all.ownerEmail;
  const group = all.meetingId ?? all.serviceData?.callSessionId;
  return {
    sourceId: `${what} ${r.id}`,
    version: versionFor(all, what),
    // When the transcript never came, a last look brings nothing new, except a file that was refused at first; the core knows that.
    ...(again && (links.transcriptDownloadLink || (main && had === 'nothing')) ? { completes: true } : {}),
    kind: 'recording',
    account: ACCOUNT,
    ...(host ? { sender: { ...(all.hostDisplayName ? { name: all.hostDisplayName } : {}), address: host } } : {}),
    ...(all.timeRecorded ?? all.createTime ? { sentAt: all.timeRecorded ?? all.createTime } : {}),
    ...(group ? { conversation: { id: group, name: topic } } : {}),
    title: `${what === 'meeting' ? 'Meeting' : 'Call'} recording: ${topic}`,
    ...(text ? { text } : {}),
    original: { name: 'recording.json', type: 'application/json', data: JSON.stringify(record) },
    attachments: files,
    extra: { ...(all.durationSeconds ? { seconds: all.durationSeconds } : {}), ...(main ? {} : { note: 'Webex gave no file for this recording.' }) },
  };
}

function toCall(e: CallEvent): Captured {
  const c = e.data;
  const seconds = Number(c.callDurationSeconds ?? 0);
  const answered = String(c.isCallAnswered) === 'true';
  const out = /^orig/i.test(c.callDirection ?? '');
  const from = c.callingNumber ?? c.callingLineId;
  const to = c.calledNumber ?? c.calledLineId;
  return {
    sourceId: `event ${e.id}`,
    kind: 'call',
    account: ACCOUNT,
    ...(from ? { sender: { address: from } } : {}),
    ...(to ? { recipients: [{ address: to }] } : {}),
    sentAt: c.callStartTime ?? e.created,
    ...(c.corelationId ? { conversation: { id: c.corelationId } } : {}),
    ...(c.callDirection ? { direction: out ? 'out' : 'in' } : {}),
    title: `${out ? 'Outgoing' : 'Incoming'} call, ${answered ? `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}` : 'not answered'}`,
    original: { name: 'event.json', type: 'application/json', data: JSON.stringify(e) },
    version: 'event',
    extra: { seconds, ...(c.callType ? { type: c.callType } : {}) },
  };
}

const connector = defineConnector({
  id: 'webex-recordings',
  name: 'Webex recordings and calls',
  group: 'voice',
  everyMinutes: 60,
  fields: [
    ...webexFields,
    { id: 'sites', label: 'Webex sites', kind: 'list', optional: true, help: 'Only if your organization has more than one site: every one of them, such as example.webex.com. Empty: the main site.', example: 'example.webex.com' },
  ],
  signIn: webexSignIn(SCOPES),
  setup: webexSteps(SCOPES),

  async test(ctx) {
    const w = webex(ctx, connector, DENIED);
    const from = new Date(ctx.now().getTime() - PIECE * 86_400_000).toISOString();
    const to = ctx.now().toISOString();
    let n = 0;
    for (const siteUrl of sitesOf(ctx)) n += (await w.list<Recording>('/admin/recordings', { from, to, max: PAGE, ...(siteUrl ? { siteUrl } : {}) })).items.length;
    const calls = await w.list<Recording>('/admin/convergedRecordings', { from, to, max: PAGE });
    return { ok: true, message: `Works. In the last ${PIECE} days: ${n >= PAGE ? `${PAGE} or more` : n} recorded meetings, ${calls.items.length}${calls.next ? ' or more' : ''} recorded calls.` };
  },

  async *pull(ctx, cursor) {
    const w = webex(ctx, connector, DENIED);
    const events = ({ from, to, next }: { from: string; to: string; next?: string }) =>
      olderMayBeClosed(ctx, { from, to, next }, (r) => w.list<CallEvent>('/events', { resource: 'call_records', type: 'created', from: r.from, to: r.to, max: 1000 }, r.next));
    const recordings = (care: Care, key: string, name: string, path: string, what: 'meeting' | 'call', more: Record<string, string>): Stream =>
      timeStream<Recording>(ctx, key, name, {
        days: PIECE,
        // A transcript is ready some time after its recording, which then makes a new version.
        overlapMinutes: 1440,
        ...(ctx.since ? {} : { earliest: EARLIEST }),
        page: inStates(ctx.now(), (status, range, next) => w.list<Recording>(path, { ...range, status, max: PAGE, ...more }, next)),
        each: async (r) => {
          try {
            return await toItem(ctx, w, care, r, what);
          } catch (err) {
            // Trouble with this one recording, or with all of Webex?
            await care.own(err);
            await probe();
            await care.miss(`${what} ${r.id} ${r.hostEmail ?? ''}`, r.topic?.trim() || 'A recording', err);
            return undefined;
          }
        },
        atOnce: 2,
      });
    const probe = () => events({ from: new Date(ctx.now().getTime() - 3_600_000).toISOString(), to: ctx.now().toISOString() });
    yield* careful(ctx, cursor, {
      probe,
      walk: (care, at) =>
        walkMany(ctx, at, [
          ...sitesOf(ctx).map((s) => recordings(care, `meetings ${s}`.trim(), s ? `recordings of ${s}` : 'recordings of meetings', '/admin/recordings', 'meeting', s ? { siteUrl: s } : {})),
          recordings(care, 'calls', 'recordings of calls', '/admin/convergedRecordings', 'call', {}),
          timeStream<CallEvent>(ctx, 'records', 'calls', { overlapMinutes: 60, page: events, each: toCall }),
        ]),
      again: async (id, care) => {
        const [what, number, hostEmail, had] = id.split(' ');
        return toItem(ctx, w, care, { id: number, ...(hostEmail ? { hostEmail } : {}) }, what as 'meeting' | 'call', had as 'film' | 'nothing' | undefined);
      },
    });
  },
});

const sitesOf = (ctx: Ctx): string[] => {
  const sites = ctx.list('sites').map((s) => s.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase());
  return sites.length ? [...new Set(sites)] : [''];
};

export default connector;
