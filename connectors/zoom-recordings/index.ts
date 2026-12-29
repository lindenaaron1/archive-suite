/** Cloud recordings of all people of a Zoom account: video, sound, transcript and chat, asked person by person. */
import { careful, type Care } from '../../core/careful/care.js';
import { defineConnector, Problem, type Captured, type Ctx } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { inPieces, timeStream, walkMany } from '../../core/many.js';
import { LATE_DAYS, meetingFile, zoom, zoomFields, zoomMarkRanOut, zoomPage, zoomSteps } from '../_shared/zoom.js';

interface User {
  readonly id: string;
  readonly email: string;
  readonly display_name?: string;
  readonly first_name?: string;
  readonly last_name?: string;
}
interface RecordingFile {
  readonly id?: string;
  readonly download_url?: string;
  readonly file_type: string;
  readonly file_extension?: string;
  readonly recording_type?: string;
  readonly recording_start?: string;
  readonly recording_end?: string;
  readonly status?: string;
  readonly file_name?: string;
}
interface Meeting {
  readonly uuid: string;
  readonly id: number;
  readonly topic?: string;
  readonly start_time: string;
  readonly duration?: number;
  readonly recording_files?: readonly RecordingFile[];
  readonly participant_audio_files?: readonly RecordingFile[];
}

const nameOf = (u: User): string => u.display_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email;

/** Everybody, or the people who were named. People who left keep their recordings, so they are asked too. */
async function users(ctx: Ctx, http: Http, unknown?: (address: string, err: Problem) => void): Promise<User[]> {
  const only = new Set(ctx.list('people').map((p) => p.toLowerCase()));
  const out = new Map<string, User>();
  for (const status of ['active', 'inactive']) {
    for (let next: string | undefined, first = true; first || next; first = false) {
      const r = await zoomPage<User>(http, '/users', 'users', { status, page_size: 300 }, next);
      for (const u of r.items) if (u.id && (!only.size || only.has(u.email.toLowerCase()))) out.set(u.id, u);
      next = r.next;
    }
  }
  const missing = [...only].filter((p) => ![...out.values()].some((u) => u.email.toLowerCase() === p));
  if (missing.length && (!unknown || !out.size)) throw new Problem('setup', `Zoom doesn't know ${missing.slice(0, 5).join(', ')}. Use the sign-in addresses.`);
  for (const p of missing) unknown!(p, new Problem('setup', 'Zoom doesn\'t know this person. Use the sign-in address.'));
  return [...out.values()];
}

export default defineConnector({
  id: 'zoom-recordings',
  name: 'Zoom cloud recordings',
  group: 'voice',
  everyMinutes: 60,
  quietDays: 14,
  fields: [
    ...zoomFields,
    { id: 'people', label: 'People', kind: 'list', optional: true, help: 'Whose recordings to copy. One sign-in address a line. Leave it empty for everybody in the account.', example: 'pat@example.com' },
  ],
  setup: zoomSteps(['user:read:list_users:admin', 'cloud_recording:read:list_user_recordings:admin']),

  async test(ctx) {
    const http = zoom(ctx);
    const all = await users(ctx, http);
    if (!all.length) return { ok: false, message: 'The sign-in works, but no people were found.' };
    const now = ctx.now().getTime();
    await zoomPage(http, `/users/${encodeURIComponent(all[0].id)}/recordings`, 'meetings', { from: new Date(now - 7 * 86_400_000).toISOString().slice(0, 10), to: new Date(now).toISOString().slice(0, 10) });
    return { ok: true, message: `Works. Recordings of ${all.length === 1 ? '1 person' : `${all.length} people`} can be read.`, found: all.slice(0, 20).map((u) => u.email) };
  },

  async *pull(ctx, cursor) {
    const http = zoom(ctx);
    const all = await users(ctx, http, (address, err) => ctx.problemWith(address, err));
    const now = ctx.now().getTime();
    const page = (u: User, r: { from: string; to: string; next?: string }) => zoomPage<Meeting>(http, `/users/${encodeURIComponent(u.id)}/recordings`, 'meetings', { from: r.from.slice(0, 10), to: r.to.slice(0, 10) }, r.next);
    const idOf = (m: Meeting, f: RecordingFile) => f.id ?? `${m.uuid} ${f.file_type} ${f.recording_start ?? ''}`;
    const filesOf = (m: Meeting) => [...(m.recording_files ?? []), ...(m.participant_audio_files ?? [])].filter((f) => f.download_url && (!f.status || f.status === 'completed'));

    /** The number of the person is the account: names and addresses can change. */
    const toItem = (care: Care, u: User, m: Meeting, f: RecordingFile, again?: boolean) => {
      const { recording_files: _files, participant_audio_files: _single, recording_play_passcode: _p, ...meeting } = m as Meeting & { recording_play_passcode?: string };
      return meetingFile(http, care, {
        wait: `${u.id} ${m.start_time} ${idOf(m, f)}`,
        young: now - Date.parse(m.start_time) < LATE_DAYS * 86_400_000,
        again,
        account: u.id,
        id: idOf(m, f),
        url: f.download_url!,
        type: f.file_type,
        ending: f.file_extension,
        what: f.recording_type || f.file_name,
        meeting: { uuid: m.uuid, topic: m.topic, start: m.start_time, host: { name: nameOf(u), address: u.email.toLowerCase() } },
        at: f.recording_start,
        record: { ...f, meeting },
        extra: { person: u.email.toLowerCase(), meetingNumber: String(m.id), ...(m.duration !== undefined ? { minutes: m.duration } : {}) },
      });
    };
    const stream = (care: Care, u: User) =>
      timeStream<Meeting>(ctx, u.id, u.email, {
        earliest: ctx.since ?? '2016-01-01T00:00:00Z',
        // Zoom needs up to a day or two for a recording, and longer for its transcript. The list goes by the start of the meeting.
        overlapMinutes: LATE_DAYS * 1440,
        markRanOut: zoomMarkRanOut,
        page: inPieces(29, (r) => page(u, r)),
        each: async (m) => {
          const out: Captured[] = [];
          for (const f of filesOf(m)) {
            if (await ctx.known({ account: u.id, sourceId: idOf(m, f), version: 'file' })) continue;
            const item = await toItem(care, u, m, f);
            if (item) out.push(item);
          }
          return out;
        },
      });
    yield* careful(ctx, cursor, {
      probe: () => http.json('/users', { query: { page_size: 1 } }),
      walk: (care, at) => walkMany(ctx, at, all.map((u) => stream(care, u))),
      // The addresses of the files hold for a while only, so the list of that day is asked for.
      again: async (id, care) => {
        const [person, time] = id.split(' ');
        const u = all.find((x) => x.id === person);
        if (!u) throw new Problem('gone', 'This person is no longer copied.');
        for (let next: string | undefined, first = true; first || next; first = false) {
          const r = await page(u, { from: time, to: time, next });
          for (const m of r.items) for (const f of filesOf(m)) if (id === `${u.id} ${m.start_time} ${idOf(m, f)}`) return toItem(care, u, m, f, true);
          next = r.next;
        }
        return undefined;
      },
    });
  },
});
