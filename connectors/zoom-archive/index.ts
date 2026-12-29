/** Zoom's own archiving of meetings and webinars: video, sound, chat with its files, captions, transcript, polls and questions of each one. */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Captured } from '../../core/contract.js';
import { walkTime } from '../../core/paging.js';
import { inPieces } from '../../core/many.js';
import { LATE_DAYS, meetingFile, zoom, zoomFields, zoomMarkRanOut, zoomPage, zoomSteps } from '../_shared/zoom.js';

interface ArchiveFile {
  readonly id: string;
  readonly download_url: string;
  readonly file_type: string;
  readonly file_extension?: string;
  readonly recording_type?: string;
  readonly status?: string;
  readonly individual?: boolean;
  readonly participant_email?: string;
  readonly participant_join_time?: string;
  readonly encryption_fingerprint?: string;
}
/** A file that somebody sent in the chat of the meeting. */
interface SentFile {
  readonly file_id: string;
  readonly file_name?: string;
  readonly file_size?: number;
  readonly download_url: string;
}
interface Meeting {
  readonly uuid: string;
  /** Zoom leaves out the number, the host and the topic of a meeting of another company. */
  readonly id?: number;
  readonly host_id?: string;
  readonly topic?: string;
  readonly start_time: string;
  readonly complete_time: string;
  readonly duration_in_second?: number;
  readonly is_breakout_room?: boolean;
  readonly parent_meeting_id?: string;
  readonly status?: string;
  readonly archive_files?: readonly ArchiveFile[];
  readonly physical_files?: readonly SentFile[];
}

const SENT = 'CHAT_FILE';
/** What the archiving made, and the files that people sent in the chat. */
const filesOf = (m: Meeting): ArchiveFile[] => [...(m.archive_files ?? []), ...(m.physical_files ?? []).map((f) => ({ ...f, id: f.file_id, file_type: SENT }))];

const seconds = (t: string): string => t.replace(/\.\d+Z$/, 'Z');
const OFF = 'Zoom doesn\'t give out archive files. Zoom Support has to switch "Meeting and Webinar Archiving" on for your account, and the app needs the scopes of the setup step that begins with "Open Scopes".';

export default defineConnector({
  id: 'zoom-archive',
  name: 'Zoom meetings and webinars (archiving)',
  group: 'voice',
  everyMinutes: 30,
  fields: zoomFields,
  setup: [
    { text: 'Ask Zoom Support to switch on "Meeting and Webinar Archiving" for your account. Ask for breakout rooms, meetings of other companies, and edited and deleted chat messages too, if you need them. Then open the Admin Center from your profile picture: Settings, Meeting, In Meeting (Advanced). Switch on "Archive meetings and webinars", choose what is archived and for whom, and set the longest time for keeping the files. Without this, use the connection for cloud recordings. Tell people that the meetings are archived.', link: { label: 'Zoom Support', url: 'https://support.zoom.com' } },
    ...zoomSteps(['archiving:read:list_archived_files:admin', 'archiving:read:archived_files:admin']),
  ],

  async test(ctx) {
    const now = ctx.now().getTime();
    try {
      const r = await zoomPage<Meeting>(zoom(ctx), '/archive_files', 'meetings', { from: seconds(new Date(now - 7 * 86_400_000).toISOString()), to: seconds(new Date(now).toISOString()), query_date_type: 'archive_complete_time' });
      return { ok: true, message: `Works. ${r.items.length ? `Found ${r.items.length}${r.next ? ' or more' : ''} archived meetings in the last 7 days.` : 'There is no archived meeting in the last 7 days.'}`, found: r.items.slice(0, 20).map((m) => m.topic || (m.id ? String(m.id) : 'A meeting of another company')) };
    } catch (err) {
      if (err instanceof Problem && err.kind === 'permission') return { ok: false, message: OFF };
      throw err;
    }
  },

  pull(ctx, cursor) {
    const http = zoom(ctx);
    const account = ctx.field('accountId');
    const page = (r: { from: string; to: string; next?: string }) => zoomPage<Meeting>(http, '/archive_files', 'meetings', { from: seconds(r.from), to: seconds(r.to), query_date_type: 'archive_complete_time' }, r.next);
    const now = ctx.now().getTime();
    const toItem = (care: Care, m: Meeting, f: ArchiveFile, again?: boolean) => {
      const { archive_files: _files, physical_files: _sent, ...meeting } = m;
      const sent = f.file_type === SENT ? (f as ArchiveFile & SentFile).file_name || 'file sent in the chat' : undefined;
      return meetingFile(http, care, {
        wait: `${m.complete_time} ${f.id}`,
        young: now - Date.parse(m.complete_time) < LATE_DAYS * 86_400_000,
        again,
        account,
        id: f.id,
        url: f.download_url,
        type: f.file_type,
        ending: f.file_extension,
        fileName: sent,
        failed: f.status === 'failed',
        what: f.recording_type,
        meeting: { uuid: m.uuid, topic: m.topic, start: m.start_time },
        at: f.participant_join_time,
        people: f.individual && f.participant_email ? [{ address: f.participant_email.toLowerCase() }] : [],
        record: { ...f, meeting },
        extra: { ...(m.id ? { meetingNumber: String(m.id) } : {}), ...(m.host_id ? { host: m.host_id } : {}), ...(m.duration_in_second !== undefined ? { seconds: m.duration_in_second } : {}), ...(f.individual ? { onePerson: true } : {}), ...(m.is_breakout_room ? { breakoutRoomOf: m.parent_meeting_id ?? '' } : {}), ...(f.encryption_fingerprint ? { fingerprint: f.encryption_fingerprint } : {}) },
      });
    };
    return careful(ctx, cursor, {
      probe: () => page({ from: new Date(now - 86_400_000).toISOString(), to: new Date(now).toISOString() }),
      walk: (care, at) =>
        walkTime<Meeting>(ctx, at, {
          earliest: ctx.since ?? '2020-01-01T00:00:00Z',
          overlapMinutes: 1440,
          markRanOut: zoomMarkRanOut,
          page: inPieces(7, page),
          each: async (m) => {
            const out: Captured[] = [];
            for (const f of filesOf(m)) {
              const failed = f.status === 'failed';
              if (f.status && f.status !== 'completed' && !failed) continue; // comes again until it is ready, for a day
              if (await ctx.known({ account, sourceId: f.id, version: failed ? 'failed' : 'file' })) continue;
              const item = await toItem(care, m, f);
              if (item) out.push(item);
            }
            return out;
          },
        }),
      // Zoom gives a file only within the list, so the list of that moment is asked for.
      again: async (id, care) => {
        const [time, file] = id.split(' ');
        const second = Date.parse(time);
        const { items } = await page({ from: new Date(second - 1000).toISOString(), to: new Date(second + 1000).toISOString() });
        for (const m of items) for (const f of filesOf(m)) if (f.id === file) return toItem(care, m, f, true);
        return undefined;
      },
    });
  },
});
