/**
 * Exports of Verba (Verint Financial Compliance): recordings with their details as XML beside them, chats as .im files,
 * and transcripts as .vtr files. All times in these files are UTC.
 */
import { Problem, type Captured, type Person } from '../../core/contract.js';
import { nothingLost, textOf } from '../../core/encoding.js';
import { sha256, versionOf } from '../../core/ids.js';
import { defineReader, type InFile, type ReadCtx } from '../../core/readers/_reader.js';
import { htmlToText } from '../../core/text.js';
import { readTime } from '../../core/time.js';
import { child, childText, xmlElements, type XmlElement } from '../../core/xml.js';
import { Gathered, gunzip, openZip } from '../../core/zip.js';
import { cleanXml } from '../_shared/xml-text.js';
import { asAttachment, asOriginal, baseName, besideName, Damaged, loneRecording, MEDIA, notThere, titleOf, turns, unlessDamaged } from '../_shared/recorded.js';

const DETAILS = /\.xml$/i;
const CHAT = /\.im$/i;
const TRANSCRIPT = /\.vtr$/i;
const MB = 1024 * 1024;
/** Transcripts are read whole: so much of the file, and so much of what comes out of it. */
const TRANSCRIPT_PACKED = 30 * MB;
const TRANSCRIPT_OPENED = 60 * MB;
/** More files than this never belong to one recording. */
const MOST_OF_ONE = 200;

const WAYS: Readonly<Record<string, Captured['direction']>> = { 0: 'internal', 1: 'in', 2: 'out', 10: 'in', 11: 'out', 12: 'in', 13: 'out' };
const ENDS: Readonly<Record<string, string>> = {
  1: 'ended by the caller', 2: 'ended by the called person', 3: 'put on hold', 4: 'transferred', 5: 'caller gave up', 6: 'busy', 7: 'not reachable', 8: 'failed', 13: 'went on as a conference', 14: 'parked', 15: 'joined',
  28: 'transferred', 60: 'changed the line', 80: 'timed out', 81: 'ended by the system', 82: 'ended by hand', 83: 'ended by a program', 84: 'went on with video', 87: 'never recorded',
};
const NAMES: Readonly<Record<string, string>> = { voice: 'Call', video: 'Video call', screen: 'Screen', share: 'Shared screen', im: 'Chat', file_share: 'Shared file', poll: 'Poll', whiteboard: 'Whiteboard', sms: 'Text message' };

export default defineReader({
  id: 'verint-verba',
  name: 'Verba: recordings and chats with their details',
  endings: ['.xml', '.im', '.vtr', '.wav', '.mp3', '.mp4'],
  together: true,
  onlyWhenNamed: true,
  whole: (f) => MEDIA.test(f.name),
  look(file, start) {
    // Below the reader for recordings of any system: a sound file alone doesn't say that it comes from Verba.
    if (MEDIA.test(file.name)) return { sure: 52, what: 'A recording' };
    const s = textOf(start);
    if (DETAILS.test(file.name) && /<verbacdr[\s>]/.test(s)) return { sure: 96, what: 'Details of a recording by Verba' };
    if ((CHAT.test(file.name) || DETAILS.test(file.name)) && /<im[\s>]/.test(s) && /<messages[\s>/]/.test(s)) return { sure: 94, what: 'A chat of Verba' };
    if ((CHAT.test(file.name) || TRANSCRIPT.test(file.name)) && isPacked(start)) return { sure: 85, what: CHAT.test(file.name) ? 'A chat of Verba' : 'A transcript of Verba' };
    return { sure: 0 };
  },
  async *read(ctx, files) {
    const damaged = new Damaged(ctx);
    const beside = new Map<string, InFile[]>();
    for (const f of files) {
      const there = beside.get(besideName(f.name));
      if (there && there.length < MOST_OF_ONE) there.push(f);
      else if (there) continue;
      else beside.set(besideName(f.name), [f]);
    }
    const used = new Set<InFile>();
    const words = async (f: InFile | undefined): Promise<string | undefined> => {
      if (!f) return undefined;
      used.add(f);
      const text = await unlessDamaged(f, TRANSCRIPT_PACKED, async (data) => spokenIn(await unpacked(data)));
      if (text === undefined) damaged.note(f, `The transcript "${baseName(f.name)}" can't be read.`);
      return text;
    };

    /** Details whose recording or chat isn't here, with the files beside them: is it stored already? */
    const open: Array<{ readonly account: string; readonly sourceId: string; readonly f: InFile; readonly why: string; readonly others: readonly InFile[] }> = [];
    const waitFor = async (): Promise<void> => {
      const some = open.splice(0);
      const there = await Promise.all(some.map((x) => ctx.has?.({ account: x.account, sourceId: x.sourceId }) ?? false));
      for (const { f, why, others } of some.filter((_x, n) => !there[n])) {
        for (const x of others) used.add(x);
        ctx.wait(f, why, others);
      }
    };

    for (const f of files) {
      if (CHAT.test(f.name)) yield* damaged.skip(f, () => chat(ctx, f));
      else if (DETAILS.test(f.name)) {
        yield* damaged.skip(f, async function* () {
          // Some recorders write the chat itself with the ending .xml.
          if (!/<verbacdr[\s>]/.test(textOf(await f.random.read(0, Math.min(f.size, 65_536))))) return void (yield* chat(ctx, f));
          const data = await f.bytes(20 * MB);
          const e = await detailsOf(data, f);
          const others = beside.get(besideName(f.name))!.filter((x) => x !== f);
          const media = others.filter((x) => MEDIA.test(x.name));
          const talk = others.find((x) => CHAT.test(x.name));
          const how = childText(e, 'modality_id') || 'voice';
          for (const m of media) used.add(m);
          if (how === 'im' && talk) return; // its messages come out of the chat file
          const lacks = !media.length && how !== 'sms';
          const transcript = others.find((x) => TRANSCRIPT.test(x.name));
          if (lacks) {
            const { account, sourceId } = record(ctx, e, { data, name: baseName(f.name) }, media, how, undefined);
            if (!ctx.final) {
              open.push({ account, sourceId, f, why: how === 'im' ? 'The chat file hasn\'t come yet.' : 'The recording hasn\'t come yet.', others });
              if (open.length === 25) await waitFor();
              return;
            }
            // What is stored stays as it is, so words that come only now stand by themselves.
            if (transcript && (await ctx.has?.({ account, sourceId }))) return;
          }
          yield { ...record(ctx, e, { data, name: baseName(f.name) }, media, how, await words(transcript)), unlessStored: lacks };
        });
      }
    }
    await waitFor();
    for (const f of files) {
      if (used.has(f) || CHAT.test(f.name) || DETAILS.test(f.name)) continue;
      if (!ctx.final) ctx.wait(f, 'The details of this recording haven\'t come yet.');
      else if (MEDIA.test(f.name)) yield loneRecording(f, ctx.account);
      else {
        const text = await words(f);
        if (text !== undefined) yield { sourceId: `transcript ${sha256(await f.bytes(TRANSCRIPT_PACKED)).slice(0, 40)}`, version: 'transcript', kind: 'file', account: ctx.account, sentAt: f.modified, title: baseName(f.name), text, original: asOriginal(f), extra: { withoutCallDetails: true } };
      }
    }
    damaged.tell();
  },
});

const isPacked = (b: Uint8Array): boolean => (b[0] === 0x50 && b[1] === 0x4b) || (b[0] === 0x1f && b[1] === 0x8b);

/** The one file in a small ZIP, or the bytes as they are. */
async function unpacked(b: Uint8Array): Promise<Uint8Array> {
  if (b[0] === 0x50 && b[1] === 0x4b) {
    const [first] = await openZip(b);
    if (!first) throw new Problem('format', 'The file is empty.');
    return first.bytes(TRANSCRIPT_OPENED);
  }
  if (b[0] !== 0x1f || b[1] !== 0x8b) return b;
  const all = new Gathered(b.length * 4);
  let n = 0;
  for await (const p of gunzip((async function* () { yield b; })(), 'transcript')) {
    if ((n += p.length) > TRANSCRIPT_OPENED) throw new Problem('format', 'The transcript is too large.');
    all.add(p);
  }
  return all.all();
}

/** A chat file piece by piece, whether it is packed or not. */
async function opened(f: InFile): Promise<AsyncIterable<Uint8Array>> {
  const start = await f.random.read(0, Math.min(4, f.size));
  if (start[0] === 0x50 && start[1] === 0x4b) {
    const [first] = await openZip(f.random);
    if (!first) throw new Problem('format', `"${baseName(f.name)}" is empty.`);
    return first.stream();
  }
  return start[0] === 0x1f && start[1] === 0x8b ? gunzip(await f.stream(), baseName(f.name)) : f.stream();
}

async function detailsOf(data: Uint8Array, f: InFile): Promise<XmlElement> {
  try {
    for await (const e of xmlElements(data, ['verbacdr'])) return e;
  } catch {
    // said below
  }
  throw new Problem('format', `"${baseName(f.name)}" is damaged or not complete.`);
}

const time = (e: XmlElement, name: string): string | undefined => readTime(childText(e, name).replace(/(\.\d{3})\d+/, '$1'), 'UTC');
const person = (address: string, name: string): Person | undefined => (address || name ? { ...(name ? { name } : {}), ...(address ? { address } : {}) } : undefined);

function record(ctx: ReadCtx, e: XmlElement, details: { readonly data: Uint8Array; readonly name: string }, media: readonly InFile[], how: string, transcript: string | undefined): Captured {
  const t = (n: string) => childText(e, n);
  const start = time(e, 'start_time');
  const end = time(e, 'end_time');
  const seconds = start && end ? Math.max(0, (Date.parse(end) - Date.parse(start)) / 1000) : undefined;
  const direction = WAYS[t('direction_id')];
  const sender = person(t('source_caller_id'), t('source_name'));
  const list = (child(e, 'participants')?.children ?? []).flatMap((p) => person(childText(p, 'callerid'), childText(p, 'name')) ?? []);
  const others = list.filter((p) => p.address !== sender?.address);
  const called = person(t('destination_caller_id'), t('destination_name'));
  const sms = how === 'sms';
  const [main, ...more] = media;
  const id = t('id') || t('native_id') || besideName(details.name);
  const xml = { name: 'details.xml', type: 'application/xml', data: details.data };
  const said = [sms ? t('sms') : '', transcript ?? ''].filter(Boolean).join('\n\n');
  return {
    sourceId: id,
    version: versionOf({ details: sha256(details.data), files: media.map((f) => `${baseName(f.name)} ${f.size}`), transcript: transcript ? sha256(transcript) : '' }),
    kind: sms || how === 'im' ? 'message' : main ? (how === 'file_share' ? 'file' : 'recording') : 'call',
    account: t('recorded_cid') || ctx.account,
    sender,
    recipients: others.length ? others : called ? [called] : [],
    sentAt: start,
    ...(t('meeting_id') || t('platform_call_id') ? { conversation: { id: t('meeting_id') || t('platform_call_id') } } : {}),
    direction,
    title: titleOf(NAMES[how] ?? 'Recording', direction, sms ? undefined : seconds, ENDS[t('cause_id')]),
    ...(said ? { text: said } : {}),
    original: main ? asOriginal(main) : xml,
    attachments: [...(main ? [xml] : []), ...more.map(asAttachment), ...(main || sms ? [] : [notThere(how === 'im' ? 'chat' : 'recording', 'Verba\'s export held only the details, not the file itself.')])],
    extra: {
      ...(seconds !== undefined && !sms ? { seconds: Math.round(seconds) } : {}),
      ...(t('conference') === 'true' ? { conference: true } : {}),
      ...(t('voice_mail') === 'true' ? { voicemail: true } : {}),
      ...(t('agent_id') ? { agent: t('agent_id') } : {}),
      ...(t('secondary') === '1' ? { secondRecorder: true } : {}),
    },
  };
}

/** Each message of a chat as an item. Edits and deletions are messages of their own there, with a mark. */
async function* chat(ctx: ReadCtx, f: InFile): AsyncGenerator<Captured> {
  let room = besideName(baseName(f.name));
  let n = 0;
  const signs = { lost: 0 };
  const source = cleanXml(await opened(f), signs);
  try {
    for await (const e of xmlElements(source, ['cdr_id', 'cdr', 'message'])) {
      if (e.name !== 'message') {
        room = e.text.trim() || room;
        continue;
      }
      n += 1;
      yield message(ctx, e, room, n);
    }
  } catch (err) {
    if (err instanceof Problem && err.kind === 'format') throw new Problem('format', `"${baseName(f.name)}" is damaged or not complete. ${n} messages of it are stored.`);
    throw err;
  }
  nothingLost(baseName(f.name), signs);
}

function message(ctx: ReadCtx, e: XmlElement, room: string, n: number): Captured {
  const t = (name: string) => childText(e, name);
  const fields = { ...e.attributes, ...Object.fromEntries(e.children.map((c) => [c.name, c.text])) };
  const raw = t('raw_message');
  const plain = t('plain_message') || (/^\s*\{\\rtf/.test(raw) ? '' : htmlToText(raw));
  const change = t('update_delete');
  const thread = t('thread_id') || room;
  const mine = (a: string) => ctx.own.some((o) => o.toLowerCase() === a.toLowerCase());
  const from = t('source');
  const to = t('destination');
  return {
    sourceId: `${room} ${e.attributes.id ?? n}`,
    version: versionOf(fields),
    kind: change === '2' ? 'deletion' : change === '1' ? 'edit' : 'message',
    account: ctx.account,
    sender: person(from, t('source_name')),
    recipients: to ? [{ address: to, ...(t('destination_name') ? { name: t('destination_name') } : {}) }] : [],
    sentAt: time(e, 'timestamp'),
    conversation: { id: thread },
    direction: mine(from) ? 'out' : to && mine(to) ? 'in' : undefined,
    ...(t('subject') ? { title: t('subject') } : {}),
    text: plain,
    original: { name: 'message.json', type: 'application/json', data: JSON.stringify(fields, null, 1) },
    extra: { ...(t('is_reply') === '1' ? { reply: true } : {}), ...(t('ts_original') && change !== '0' ? { firstSent: time(e, 'ts_original') ?? t('ts_original') } : {}) },
  };
}

interface Spoken {
  readonly tcus?: ReadonlyArray<{ readonly text?: string; readonly speaker?: string }>;
  readonly words?: ReadonlyArray<{ readonly word?: string; readonly speaker?: string; readonly speakerName?: string }>;
}
function spokenIn(data: Uint8Array): string {
  const v = JSON.parse(textOf(data)) as Spoken;
  if (v.tcus?.length) return turns(v.tcus.map((x) => ({ who: x.speaker, words: x.text })));
  return turns((v.words ?? []).map((w) => ({ who: w.speaker ?? w.speakerName, words: w.word })));
}
