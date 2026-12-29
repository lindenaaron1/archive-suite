/** Kept chats of WeCom, as the program in connectors/wecom/computer writes them: messages.jsonl, and the files beside it in media/. */
import { createHash } from 'node:crypto';
import { Problem, type Attachment, type Captured, type Person } from '../../core/contract.js';
import { defineReader, type InFile, type ReadCtx } from '../../core/readers/_reader.js';
import { typeOfName } from '../../core/text.js';
import { callTitle, clock } from '../_shared/calls.js';
import { jsonLines, orNothing } from '../_shared/lines.js';

type Json = any;
interface Message {
  readonly msgid?: string;
  readonly action?: string;
  readonly from?: string;
  readonly tolist?: readonly string[];
  readonly roomid?: string;
  readonly msgtime?: number;
  readonly msgtype?: string;
  /** Someone went over to another company in the app: no message, and other fields. */
  readonly time?: number | string;
  readonly user?: string;
  readonly [part: string]: Json;
}

const MESSAGES = /(^|\/)messages\.jsonl$/;
/** Messages that came before without one of their files, now with it. */
const AGAIN = /(^|\/)again\.jsonl$/;
const MISSING = /(^|\/)missing\.jsonl$/;
const NAMES = /(^|\/)names\.json$/;
const MEDIA = /(?:^|\/)(media\/[0-9a-f]{32})$/;
/** People of other companies, and robots, have long IDs that begin so. */
const OUTSIDE = /^w[omb][\w-]{25,}$/;

export default defineReader({
  id: 'wecom',
  name: 'Kept chats of WeCom (ZIP)',
  endings: ['.zip', '.jsonl'],
  together: true,
  look(file, start) {
    const s = Buffer.from(start).toString('utf8');
    if (MEDIA.test(file.name)) return { sure: 90, what: 'A file of WeCom' };
    if ((MESSAGES.test(file.name) || AGAIN.test(file.name)) && /"msgid"\s*:/.test(s) && /"(action|msgtype)"\s*:/.test(s)) return { sure: 96, what: 'Chats of WeCom' };
    if (MISSING.test(file.name) && /"file"\s*:\s*"media\//.test(s)) return { sure: 90, what: 'Chats of WeCom' };
    if (NAMES.test(file.name) && /^\s*\{/.test(s)) return { sure: 55, what: 'Names of people' };
    return { sure: 0 };
  },
  async *read(ctx, files) {
    const media = new Map<string, InFile>();
    const missing = new Map<string, string>();
    const names = new Map<string, string>();
    for (const f of files) {
      const m = MEDIA.exec(f.name)?.[1];
      if (m) media.set(m, f);
      else if (MISSING.test(f.name)) for await (const { value } of jsonLines(f)) missing.set(...reasonOf(value));
      else if (NAMES.test(f.name)) for (const [id, name] of namesOf(Buffer.from(await f.bytes()).toString('utf8'))) names.set(id, name);
    }
    let broken = 0;
    let of = '';
    const lists = [...files.filter((f) => MESSAGES.test(f.name)), ...files.filter((f) => AGAIN.test(f.name))];
    for (const f of lists) {
      for await (const { line, value } of jsonLines(f)) {
        const m = value as Message | undefined;
        if (!m?.msgid) {
          broken += 1;
          of = f.name;
        } else {
          const item = await itemOf(ctx, m, line, { names, has: (part) => media.has(keyOf(part)), attach: (type, part) => attachment(type, part, media, missing) });
          yield AGAIN.test(f.name) ? { ...item, completes: true } : item;
        }
      }
    }
    if (broken) throw new Problem('format', `${broken} lines of "${of}" can't be read. Everything else is stored.`);
    if (!lists.length) throw new Problem('format', 'The file messages.jsonl is missing. Give the whole ZIP file.');
  },
});

const parsed = (text: unknown): Json => (typeof text === 'string' ? orNothing(text) : text);
const reasonOf = (value: unknown): [string, string] => {
  const r = value as { file?: string; reason?: string } | undefined;
  return [r?.file ?? '', r?.reason ?? ''];
};
const namesOf = (text: string): Array<[string, string]> => Object.entries((parsed(text) as Record<string, unknown> | undefined) ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string');

/** What stands where: the words, and the files. */
interface Found {
  readonly words: string;
  readonly files: Array<{ readonly type: string; readonly part: Json }>;
}

const all = (...lines: unknown[]): string => lines.filter((l) => l !== undefined && l !== null && l !== '').map(String).join('\n');
const time = (seconds: unknown): string => (Number(seconds) ? `${new Date(Number(seconds) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '');

/** The words of one message or of one part of it. */
function read(type: string, body: Json, depth = 0): Found {
  const b = body ?? {};
  const files: Found['files'] = typeof b.sdkfileid === 'string' && b.sdkfileid ? [{ type, part: b }] : [];
  const parts = (list: Json, words: (p: Json, f: Found) => string = (_p, f) => f.words): Found => {
    const found = (Array.isArray(list) && depth < 8 ? list : []).map((p: Json) => ({ p, f: read(String(p?.type ?? p?.msg_type ?? '').replace(/^ChatRecord/, '').toLowerCase(), parsed(p?.content), depth + 1) }));
    return { words: all(...found.map(({ p, f }) => words(p, f) || (f.files.length ? `[${NAMES_OF[f.files[0].type] ?? 'File'}]` : ''))), files: [...files, ...found.flatMap(({ f }) => f.files)] };
  };
  const only = (...lines: unknown[]): Found => ({ words: all(...lines), files });
  switch (type) {
    case 'text':
    case 'markdown':
    case 'meeting_notification':
      return only(b.content);
    case 'mixed':
      return parts(b.item);
    case 'note':
      return parts(b.items ?? b.item);
    case 'chatrecord': {
      const f = parts(b.item, (p, x) => (x.words ? `${time(p?.msgtime)}: ${x.words}` : ''));
      return { ...f, words: all(b.title, f.words) };
    }
    case 'news':
      return only(...(Array.isArray(b.item) ? b.item : []).flatMap((n: Json) => [n?.title, n?.description, n?.url]));
    case 'link':
      return only(b.title, b.description, b.link_url);
    case 'docmsg':
      return only(b.title, b.link_url);
    case 'weapp':
      return only(b.displayname, b.title, b.description);
    case 'card':
      return only([b.corpname, b.userid].filter(Boolean).join(': '));
    case 'location':
      return only(b.title, b.address, `${b.latitude}, ${b.longitude}`);
    case 'agree':
      return only('Agreed to the keeping of chats.');
    case 'disagree':
      return only('Didn\'t agree to the keeping of chats.');
    case 'todo':
      return only(b.title, b.content);
    case 'vote':
      return only(b.votetitle, ...(Array.isArray(b.voteitem) ? b.voteitem.map((v: unknown) => `- ${String(v)}`) : []));
    case 'collect':
      return only(b.title, ...(Array.isArray(b.details) ? b.details.map((d: Json) => `- ${d?.ques}`) : []));
    case 'redpacket':
    case 'external_redpacket':
      return only(b.wish, `${b.totalcnt} × red packet, ${(Number(b.totalamount) / 100).toFixed(2)} in all`);
    case 'meeting':
    case 'calendar':
      return only(b.topic ?? b.title, [time(b.starttime), time(b.endtime)].filter(Boolean).join(' – '), b.address ?? b.place, Array.isArray(b.attendeename) ? b.attendeename.join(', ') : '', b.remarks);
    case 'file':
    case 'qydiskfile':
    case 'voip_doc_share':
      return only(b.filename, b.url);
    case 'sphfeed':
      return only(b.sph_name, b.feed_desc);
    case 'solitaire':
      return only(b.solitaire_content);
    case 'image':
    case 'voice':
    case 'video':
    case 'emotion':
    case 'voiptext':
    case 'meeting_voice_call':
      return only();
    default:
      // A kind that is newer than this reader: every word in it, except for the marks of files.
      return only(...Object.entries(b).filter(([k, v]) => typeof v === 'string' && !/^(sdkfileid|md5sum)$/.test(k)).map(([, v]) => v));
  }
}

const NAMES_OF: Readonly<Record<string, string>> = { image: 'Picture', voice: 'Voice message', video: 'Video', emotion: 'Sticker', file: 'File', voip_doc_share: 'Shared document', meeting_voice_call: 'Recording' };

/** Pictures and sounds have no name in WeCom, so the ending comes from their first bytes. */
function endingOf(b: Uint8Array): string {
  const s = Buffer.from(b).toString('latin1');
  return s.startsWith('\x89PNG') ? 'png' : s.startsWith('\xff\xd8') ? 'jpg' : s.startsWith('GIF8') ? 'gif' : s.startsWith('RIFF') ? (s.slice(8, 12) === 'WEBP' ? 'webp' : 'wav') : s.startsWith('#!AMR') ? 'amr' : s.startsWith('#!SILK') || s.startsWith('\x02#!SILK') ? 'silk' : s.slice(4, 8) === 'ftyp' ? 'mp4' : s.startsWith('ID3') || /^\xff[\xe2\xe3\xf2\xf3\xfa\xfb]/.test(s) ? 'mp3' : s.startsWith('OggS') ? 'ogg' : 'bin';
}

const keyOf = (part: Json): string => `media/${createHash('sha256').update(String(part.sdkfileid)).digest('hex').slice(0, 32)}`;

async function attachment(type: string, part: Json, media: ReadonlyMap<string, InFile>, missing: ReadonlyMap<string, string>): Promise<Attachment> {
  const key = keyOf(part);
  const f = media.get(key);
  const named = typeof part.filename === 'string' && part.filename ? part.filename : undefined;
  const base = (NAMES_OF[type] ?? 'File').toLowerCase();
  if (!f) return { name: named ?? base, data: () => Promise.reject(new Problem('gone', missing.get(key) || 'The file isn\'t in the ZIP file.')) };
  const name = named ?? `${base}.${endingOf(await f.random.read(0, Math.min(16, f.size)))}`;
  return { name, type: typeOfName(name), data: () => f.stream() };
}

async function itemOf(ctx: ReadCtx, m: Message, line: string, o: { readonly names: ReadonlyMap<string, string>; readonly has: (part: Json) => boolean; readonly attach: (type: string, part: Json) => Promise<Attachment> }): Promise<Captured> {
  const person = (id: string): Person => ({ ...(o.names.has(id) ? { name: o.names.get(id) } : {}), address: id });
  const from = m.from ?? m.user;
  const to = m.tolist ?? [];
  const at = Number(m.msgtime ?? m.time);
  const base = {
    account: ctx.account,
    ...(from ? { sender: person(from) } : {}),
    recipients: to.map(person),
    ...(at ? { sentAt: new Date(at).toISOString() } : {}),
    // Without a group it is between two people, whoever writes.
    ...(from && m.msgtype ? { conversation: { id: m.roomid || [from, ...to].sort().join(' ') } } : {}),
    ...(from && m.msgtype ? { direction: OUTSIDE.test(from) ? ('in' as const) : to.some((t) => OUTSIDE.test(t)) ? ('out' as const) : ('internal' as const) } : {}),
    original: { name: 'message.json', type: 'application/json', data: line },
  };
  const withdrawn = m.revoke?.pre_msgid as string | undefined;
  if (m.msgtype === 'revoke' && withdrawn) return { ...base, sourceId: withdrawn, version: 'deleted', kind: 'deletion', title: 'Withdrawn in WeCom' };
  if (m.action === 'switch') return { ...base, sourceId: m.msgid!, kind: 'message', title: 'Went over to another company in WeCom' };

  const type = m.msgtype ?? '';
  const body = m[type] ?? m.info ?? (type === 'docmsg' ? m.doc : type === 'external_redpacket' ? m.redpacket : undefined);
  const { words, files } = read(type, body);
  const seconds = Number(body?.play_length ?? body?.callduration) || (type === 'meeting_voice_call' ? Math.max(0, Number(body?.endtime) - at / 1000) || 0 : 0);
  const call = type === 'voiptext' || type === 'meeting_voice_call';
  const title = type === 'meeting_voice_call' ? `Recording: ${callTitle(undefined, seconds)}` : type === 'voiptext' ? `${[1, 3].includes(body?.invitetype) ? 'Video call' : 'Call'}${seconds ? `, ${clock(seconds)}` : ''}` : NAMES_OF[type] && !words ? `${NAMES_OF[type]}${seconds ? `, ${clock(seconds)}` : ''}` : undefined;
  return {
    ...base,
    sourceId: m.msgid!,
    kind: type === 'voiptext' ? 'call' : type === 'meeting_voice_call' ? 'recording' : 'message',
    ...(title ? { title } : {}),
    ...(words ? { text: words } : {}),
    attachments: await Promise.all(files.map(({ type: t, part }) => o.attach(t, part))),
    // The file may have been missing or damaged in an earlier ZIP file.
    ...(files.some(({ part }) => o.has(part)) ? { completes: true } : {}),
    extra: { type, ...(call || seconds ? { seconds: Math.round(seconds) } : {}) },
  };
}
