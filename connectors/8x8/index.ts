/** Recordings, voicemail and their transcripts out of the Cloud Storage Service of 8x8. Every file there is one object. */
import { defineConnector, Problem, type Captured, type Ctx, type Person } from '../../core/contract.js';
import type { Http } from '../../core/http.js';
import { isoDate, versionOf } from '../../core/ids.js';
import { clientCredentials } from '../../core/oauth.js';
import { careful, isGeneral, type Care } from '../../core/careful/care.js';
import { timeStream, walkMany, type Stream } from '../../core/many.js';
import { oneFile } from '../_shared/calls.js';
import { partOf } from '../_shared/part.js';

interface Stored {
  readonly id: string;
  readonly type: string;
  readonly mimeType?: string;
  readonly objectName?: string;
  readonly checksum?: string;
  readonly customerId: string;
  readonly userId?: string;
  readonly storedBytes?: number;
  /** Without a time zone: it is UTC. */
  readonly createdTime: string;
  readonly updatedTime: string;
  readonly objectState?: string;
  readonly tags?: ReadonlyArray<{ readonly key: string; readonly value?: string }>;
}
interface Page {
  readonly content?: readonly Stored[];
  readonly lastPage?: boolean;
  readonly pageKey?: number | string;
}

const API = 'https://api.8x8.com';
const PAGE = 100;
const NAMES: Readonly<Record<string, string>> = {
  callrecording: 'Call recording',
  callcenterrecording: 'Call recording (contact center)',
  screenrecording: 'Screen recording',
  voicemail: 'Voicemail',
  callcentervoicemail: 'Voicemail (contact center)',
  meeting: 'Meeting recording',
  transcription: 'Transcript',
  agentnotes: 'Notes of the agent',
  postcallsurvey: 'Survey after a call',
  voicecommentrecording: 'Spoken answer of a survey',
  summary: 'Summary',
};

const eightByEight = (ctx: Ctx): Http =>
  ctx.http.with({
    base: `${API}/storage`,
    auth: clientCredentials(ctx, { tokenUrl: `${API}/oauth/v2/token`, id: ctx.field('key'), secret: ctx.field('secret'), clientAuth: 'basic' }),
    explain: ({ status }) => (status === 403 ? new Problem('permission', '8x8 doesn\'t allow this. Check that the app of step 2 has "Call Recording & Storage", and that step 1 is done.', { status }) : undefined),
  });

const utc = (t: string) => (/Z$|[+-]\d\d:?\d\d$/.test(t) ? t : `${t}Z`);

/**
 * One page of what changed in this time, the newest first. The next page starts at the time of the last one and not at a
 * number, so that nothing slips away when an object is deleted meanwhile.
 */
async function page(http: Http, region: string, range: { from: string; to: string; next?: string }): Promise<{ items: readonly Stored[]; next?: string }> {
  const [until, key] = range.next?.split(' ') ?? [];
  const newest = Date.parse(range.to) - 1;
  // 8x8 asks for a range of createdTime: without one, large lists end in a fault. Nothing is changed before it is made.
  const filter = [`updatedTime=ge=${Date.parse(range.from)}`, `updatedTime=le=${newest}`, `createdTime=le=${until ?? newest}`, 'objectState=in=(ARCHIVED,AVAILABLE)'].join(';');
  const r = await http.json<Page>(`/${region}/v3/objects`, { query: { filter, sortField: 'createdTime', sortDirection: 'DESC', limit: PAGE, pageKey: key ?? 0 } });
  const items = r.content ?? [];
  if (r.lastPage !== false || !items.length) return { items };
  // The answer names whole seconds.
  const last = Math.floor(Date.parse(utc(items.at(-1)!.createdTime)) / 1000) * 1000 + 999;
  return { items, next: until && last >= Number(until) ? `${until} ${r.pageKey}` : String(last) };
}

/** The words of a transcript, whatever its layout: 8x8 doesn't describe it. */
export function wordsIn(json: unknown): string {
  const out: string[] = [];
  const look = (v: unknown, key = ''): void => {
    if (typeof v === 'string') {
      if (/^(text|transcript|transcription|sentence|summary|notes?|comment|content)$/i.test(key) && v.trim()) out.push(v.trim());
    } else if (Array.isArray(v)) for (const x of v) look(x, key);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) look(x, k);
  };
  look(json);
  return [...new Set(out)].join('\n');
}

export default defineConnector({
  id: '8x8',
  name: '8x8',
  group: 'voice',
  fields: [
    { id: 'key', label: 'Key', kind: 'secret', help: 'Of the app from step 2.' },
    { id: 'secret', label: 'Secret', kind: 'secret', help: 'Of the same app.' },
  ],
  setup: [
    { text: 'Open the 8x8 Admin Console as a super administrator. Under Roles, give your own role the assignment "Cloud Storage API", with the right to see and to download all recordings.', link: { label: '8x8 Admin Console', url: 'https://admin.8x8.com/' } },
    { text: 'On the home page of the Admin Console open API Keys and press Create App. Give it a name without spaces, such as Archive, and tick the API product "Call Recording & Storage". Save.', link: { label: 'How to get API keys', url: 'https://developer.8x8.com/analytics/docs/how-to-get-api-keys' } },
    { text: 'Press the eye beside the new app. Copy the key and the secret into the boxes below, and press Test.' },
  ],

  async test(ctx) {
    const http = eightByEight(ctx);
    const regions = await http.json<string[]>('/us-east/v3/regions');
    const now = ctx.now();
    const found: string[] = [];
    let opened = false;
    for (const region of regions) {
      const r = await page(http, region, { from: new Date(now.getTime() - 30 * 86_400_000).toISOString(), to: now.toISOString() });
      found.push(`${region}: ${r.next ? `more than ${r.items.length}` : r.items.length} files in the last 30 days`);
      // The list and the files are two rights. The first piece of one file is enough to know.
      const one = r.items.find((o) => o.objectState !== 'ARCHIVED');
      if (one && !opened) {
        opened = true;
        for await (const _piece of await http.stream(`/${region}/v3/objects/${encodeURIComponent(one.id)}/content`)) break;
      }
    }
    return { ok: regions.length > 0, message: regions.length ? (opened ? 'Works. The recordings can be read.' : 'The key works. There is no file of the last 30 days to try.') : 'The key works, but 8x8 names no storage for this account.', found };
  },

  async *pull(ctx, cursor) {
    const http = eightByEight(ctx);
    const probe = () => http.json<string[]>('/us-east/v3/regions');
    const alone = oneFile(ctx, probe);
    const regions = await probe();

    /** `again`: also when it is known, because its file was missing. */
    async function toItem(region: string, o: Stored, care: Care, again = false): Promise<Captured | undefined> {
      const base = { sourceId: o.id, account: o.customerId };
      const archived = o.objectState === 'ARCHIVED';
      // What was copied once stays as it is, also when 8x8 moves its file to cold storage.
      if (archived && !again && (await ctx.known(base))) return undefined;
      const version = `${versionOf({ checksum: o.checksum, name: o.objectName, size: o.storedBytes })}${archived ? ' cold' : ''}`;
      if (!again && (await ctx.known({ ...base, version }))) return undefined;
      const tag = Object.fromEntries((o.tags ?? []).map((t) => [t.key, t.value || undefined]));
      const path = `/${region}/v3/objects/${encodeURIComponent(o.id)}/content`;
      const out = tag.direction?.toUpperCase() === 'OUTBOUND';
      const user: Person = { name: tag.userName ?? tag.agentName, address: tag.userEmail ?? tag.agentEmail ?? tag.extensionNumber ?? o.userId };
      const other: Person | undefined = tag.address || tag.callerId || tag.calleeId ? { name: out ? tag.calleeName : tag.callerName, address: (out ? tag.calleeId : tag.callerId) ?? tag.address } : undefined;
      let words = '';
      let have: Uint8Array | undefined;
      if (!archived && o.mimeType?.includes('json') && (o.storedBytes ?? 0) < 20_000_000) {
        try {
          have = await alone(() => http.bytes(path));
          words = wordsIn(JSON.parse(Buffer.from(have).toString('utf8')));
        } catch (err) {
          // A file that can't be fetched is judged below, when it is stored.
          if (err instanceof Problem && isGeneral(err)) throw err;
        }
      }
      const open = async () => {
        if (archived) throw new Problem('gone', '8x8 moved this file to its cold storage. Restore it in 8x8; then it is copied by itself.');
        return have ?? (await alone(() => http.stream(path)));
      };
      return {
        ...base,
        version,
        kind: /recording|voicemail|meeting/.test(o.type) ? 'recording' : 'file',
        sender: out || !other ? user : other,
        recipients: other ? [out ? other : user] : [],
        sentAt: isoDate(tag.startTime) ?? utc(o.createdTime),
        ...(tag.callId ? { conversation: { id: tag.callId } } : {}),
        direction: tag.direction ? (out ? 'out' : 'in') : undefined,
        title: [NAMES[o.type] ?? o.type, tag.speaker === 'owner' ? (user.name ?? 'own side') : tag.speaker === 'external' ? 'other side' : undefined, tag.queueName].filter(Boolean).join(', '),
        text: words,
        original: { name: 'details.json', type: 'application/json', data: JSON.stringify(o) },
        attachments: [care.file(`${region} ${o.id}`, (o.objectName ?? o.id).split(/[:/]/).at(-1) || o.id, o.mimeType, open, o.storedBytes)],
        extra: { type: o.type, region, ...(Number(tag.duration) > 0 && o.type !== 'transcription' ? { seconds: Math.round(Number(tag.duration) / 1000) } : {}), ...(archived ? { coldStorage: true } : {}) },
      };
    }

    /** One region of several. A fault is its own only while `probe` still works. */
    const part = (care: Care, s: Stream): Stream => partOf(care, s, probe);

    yield* careful(ctx, cursor, {
      probe,
      walk: (care, at) =>
        walkMany(
          ctx,
          at,
          regions.map((region) => part(care, timeStream<Stored>(ctx, region, `Region ${region}`, { page: (range) => page(http, region, range), each: (o) => toItem(region, o, care), atOnce: 4 }))),
        ),
      async again(id, care) {
        const [region, object] = id.split(' ');
        return toItem(region, await http.json<Stored>(`/${region}/v3/objects/${encodeURIComponent(object)}`), care, true);
      },
    });
  },
});
