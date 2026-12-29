/**
 * Calls of Cloud9, as the program in connectors/cloud9/computer writes them: calls.jsonl and recordings.jsonl with the
 * records of Cloud9, and its answers with the files as they came, in recordings/ and transcripts/.
 */
import { createHash } from 'node:crypto';
import { Problem, type Attachment, type Captured, type Person } from '../../core/contract.js';
import { isoDate, versionOf } from '../../core/ids.js';
import { parseJson } from '../../core/readers/_json-text.js';
import { defineReader, type InFile } from '../../core/readers/_reader.js';
import { openZip, type ZipEntry } from '../../core/zip.js';
import { callTitle, clock, phone, spoken } from '../_shared/calls.js';
import { jsonLines } from '../_shared/lines.js';

interface Named {
  readonly nearEndUserName?: string | null;
}
interface Far {
  readonly farEndName?: string | null;
  readonly connectedNumbers?: string | number | null;
}
interface Call {
  readonly callType?: string;
  readonly startTime?: string;
  readonly startAction?: string;
  readonly stopTime?: string;
  readonly stopReason?: string;
  readonly duration?: number;
  /** Each record has its own. A call that is handed on has several records with the same `uniqueCallId`. */
  readonly universalCallId: string;
  readonly uniqueCallId?: string;
  readonly buttonName?: string | null;
  readonly recordingFile?: { readonly recordingFileName?: string | null; readonly recordingFileOffset?: number | null; readonly recordingEnabled?: boolean } | null;
  readonly transcriptionFile?: { readonly transcriptionFileName?: string | null } | null;
  readonly nearEnd?: { readonly nearEndUserName?: string | null; readonly nearEndUserEmail?: string | null; readonly myNumber?: string | number | null; readonly nearEndActiveUsers?: readonly Named[] | null } | null;
  readonly farEnd?: { readonly farEndFirmName?: string | null; readonly farEndActiveUsers?: readonly Far[] | null; readonly connectedNumbers?: string | number | null; readonly storedContact?: string | null } | null;
}
interface Transcription {
  readonly transcriptionFileName?: string;
  readonly transcriptionText?: ReadonlyArray<{ readonly speaker?: string; readonly text?: string }>;
}

const CALLS = /(^|\/)calls\.jsonl$/;
const RECORDINGS = /(^|\/)recordings\.jsonl$/;
const MISSING = /(^|\/)missing\.jsonl$/;
const ANSWER = /(?:^|\/)(recordings|transcripts)\/([0-9a-f]{32})$/;
/** Cloud9 begins a new recording file after 15 minutes of a call, so none is large. */
const LARGEST = 200 * 1024 * 1024;

export default defineReader({
  id: 'cloud9',
  name: 'Calls of Cloud9 (ZIP)',
  endings: ['.zip', '.jsonl'],
  together: true,
  look(file, start) {
    const s = Buffer.from(start).toString('utf8');
    if (ANSWER.test(file.name)) return { sure: 90, what: 'Files of Cloud9' };
    if ((CALLS.test(file.name) || RECORDINGS.test(file.name)) && /"universalCallId"\s*:/.test(s)) return { sure: 96, what: 'Calls of Cloud9' };
    if (MISSING.test(file.name) && /^\{"file":/.test(s) && /Cloud9/.test(s)) return { sure: 90, what: 'Calls of Cloud9' };
    return { sure: 0 };
  },
  async *read(_ctx, files) {
    const missing = new Map<string, string>();
    const words = new Map<string, Transcription>();
    const sounds = new Map<string, ZipEntry>();
    const damaged = new Set<string>();
    for (const f of files) {
      const [, kind, key] = ANSWER.exec(f.name) ?? [];
      if (kind) {
        try {
          if (kind === 'recordings') for (const [name, e] of await soundsOf(f, key)) sounds.set(name, e);
          else for (const [name, t] of await wordsOf(f, key)) words.set(name, t);
        } catch {
          damaged.add(f.name);
        }
      } else if (MISSING.test(f.name)) {
        for await (const { value } of jsonLines(f)) {
          const m = value as { file?: string; reason?: string } | undefined;
          if (m?.file) missing.set(m.file, m.reason ?? '');
        }
      }
    }
    const lost = (name: string, what: string): string => missing.get(name) || (damaged.size ? 'A file with answers of Cloud9 is damaged.' : `Cloud9 no longer has this ${what}.`);

    let broken = 0;
    const had = new Set<string>();
    for (const f of files) {
      const sound = RECORDINGS.test(f.name);
      if (!sound && !CALLS.test(f.name)) continue;
      for await (const { line, value } of jsonLines(f)) {
        const c = value as Call | undefined;
        if (!c?.universalCallId) {
          broken += 1;
          continue;
        }
        const item = sound ? recordingItem(c, sounds, lost) : callItem(c, line, words, lost);
        const id = `${item?.account} ${item?.sourceId} ${item?.version}`;
        if (item && !had.has(id)) yield item;
        had.add(id);
      }
    }
    if (broken) throw new Problem('format', `${broken} lines with calls can't be read. Everything else is stored.`);
    if (damaged.size) throw new Problem('format', `${damaged.size} files with recordings or transcripts are damaged. Everything else is stored.`);
    if (!had.size) throw new Problem('format', 'The file calls.jsonl is missing. Give the whole ZIP file.');
  },
});

/** The key of what was asked for alone: then the answer is this file, whatever its name in there. */
const alone = (name: string): string => `alone ${createHash('sha256').update(name).digest('hex').slice(0, 32)}`;
const found = <T>(all: ReadonlyMap<string, T>, name: string): T | undefined => all.get(name) ?? all.get(alone(name));
const isZip = async (f: InFile): Promise<boolean> => Buffer.from(await f.random.read(0, Math.min(2, f.size))).toString('latin1') === 'PK';

async function soundsOf(f: InFile, key: string): Promise<Array<[string, ZipEntry]>> {
  const entries = (await openZip(f.random)).filter((e) => e.size > 0);
  return entries.flatMap((e, i): Array<[string, ZipEntry]> => [[e.name.split('/').pop()!, e], ...(i === 0 ? [[`alone ${key}`, e] as [string, ZipEntry]] : [])]);
}

async function wordsOf(f: InFile, key: string): Promise<Array<[string, Transcription]>> {
  const parts = (await isZip(f)) ? await Promise.all((await openZip(f.random)).map(async (e) => ({ name: e.name.split('/').pop()!, data: await e.bytes(LARGEST) }))) : [{ name: '', data: await f.bytes() }];
  const all = parts.flatMap(({ name, data }) => {
    const a = parseJson(Buffer.from(data).toString('utf8')) as { transcriptions?: readonly Transcription[] } & Transcription;
    return (a.transcriptions ?? [a]).map((t): [string, Transcription] => [t.transcriptionFileName || name, t]);
  });
  return [...all, ...(all[0] ? [[`alone ${key}`, all[0][1]] as [string, Transcription]] : [])];
}

const TYPES: Readonly<Record<string, string>> = { SHOUTDOWN: 'Shoutdown', RINGDOWN: 'Ringdown', DIALTONE: 'Call', INTERCOM: 'Intercom', LARGEHOOT: 'Hoot' };
const unknown = (t: string | null | undefined): boolean => !t || /^unknown (caller|number)$/i.test(t);

function sides(c: Call): Pick<Captured, 'sender' | 'recipients' | 'direction'> {
  const direction = c.startAction === 'Initiated' ? 'out' : /answer/i.test(c.startAction ?? '') ? 'in' : undefined;
  const me = c.nearEnd?.nearEndUserName ?? undefined;
  const mine = c.nearEnd?.nearEndUserEmail?.toLowerCase() ?? phone(c.nearEnd?.myNumber);
  const near: Person[] = [
    { ...(me ? { name: me } : {}), ...(mine ? { address: mine } : {}) },
    ...(c.nearEnd?.nearEndActiveUsers ?? []).map((u) => u.nearEndUserName).filter((n): n is string => Boolean(n) && n !== me).map((name) => ({ name })),
  ];
  const far: Person[] = (c.farEnd?.farEndActiveUsers ?? []).map((u) => ({ name: unknown(u.farEndName) ? undefined : u.farEndName!, address: unknown(String(u.connectedNumbers ?? '')) ? undefined : phone(u.connectedNumbers) })).filter((p) => p.name || p.address);
  if (!far.length) {
    const name = [c.farEnd?.storedContact, c.farEnd?.farEndFirmName].find((n) => !unknown(n)) ?? undefined;
    const address = unknown(String(c.farEnd?.connectedNumbers ?? '')) ? undefined : phone(c.farEnd?.connectedNumbers);
    if (name || address) far.push({ name, address });
  }
  const all = [...near, ...far].map((p): Person => ({ ...(p.name ? { name: p.name } : {}), ...(p.address ? { address: p.address } : {}) }));
  const [us, them] = [all.slice(0, near.length), all.slice(near.length)];
  return direction === 'in' && them.length ? { sender: them[0], recipients: [...us, ...them.slice(1)], direction } : { sender: us[0], recipients: [...them, ...us.slice(1)], direction };
}

const nameOf = (c: Call): string => {
  const s = c.duration ?? 0;
  if (c.callType === 'DIALTONE' || !c.callType) return callTitle(sides(c).direction, s);
  return `${TYPES[c.callType] ?? c.callType}${c.buttonName ? ` "${c.buttonName}"` : ''}${s ? `, ${clock(s)}` : ''}`;
};
const accountOf = (c: Call): string => c.nearEnd?.nearEndUserName || 'unknown';
const gone = (name: string, reason: string): Attachment => ({ name, data: () => Promise.reject(new Problem('gone', reason)) });

function callItem(c: Call, line: string, words: ReadonlyMap<string, Transcription>, lost: (name: string, what: string) => string): Captured {
  const file = c.recordingFile?.recordingFileName;
  const name = c.transcriptionFile?.transcriptionFileName;
  const t = name ? found(words, name) : undefined;
  const text = spoken((t?.transcriptionText ?? []).map((l) => ({ who: l.speaker, text: l.text })));
  return {
    account: accountOf(c),
    sourceId: c.universalCallId,
    version: versionOf({ stop: c.stopTime, reason: c.stopReason, seconds: c.duration, file, transcript: name }),
    // The program sends a call again when its transcript came late.
    completes: true,
    kind: 'call',
    ...sides(c),
    sentAt: isoDate(c.startTime),
    conversation: { id: c.uniqueCallId ?? c.universalCallId },
    title: nameOf(c),
    ...(text ? { text } : {}),
    attachments: name ? [t ? { name: 'transcript.json', type: 'application/json', data: async () => Buffer.from(JSON.stringify(t)) } : gone('transcript.json', lost(name, 'transcript'))] : [],
    original: { name: 'call.json', type: 'application/json', data: line },
    extra: { seconds: c.duration ?? 0, type: TYPES[c.callType ?? ''] ?? c.callType ?? '', ...(c.stopReason ? { ended: c.stopReason } : {}), ...(file ? { recording: file, 'starts in the recording at second': c.recordingFile?.recordingFileOffset ?? 0 } : {}) },
  };
}

/** One recording can hold several calls of an open line, so it is an item of its own. */
function recordingItem(c: Call, sounds: ReadonlyMap<string, ZipEntry>, lost: (name: string, what: string) => string): Captured | undefined {
  const file = c.recordingFile?.recordingFileName;
  if (!file) return undefined;
  const e = found(sounds, file);
  const ending = /\.([a-z0-9]{2,4})$/i.exec(file)?.[1].toLowerCase();
  return {
    account: accountOf(c),
    sourceId: `recording ${file}`,
    version: '1',
    completes: true,
    kind: 'recording',
    ...sides(c),
    sentAt: isoDate(c.startTime),
    conversation: { id: c.uniqueCallId ?? c.universalCallId },
    title: `Recording: ${nameOf(c)}`,
    attachments: [e ? { name: file, data: () => e.bytes(LARGEST) } : gone(file, lost(file, 'recording'))],
    original: { name: 'recording.json', type: 'application/json', data: JSON.stringify({ ...c.recordingFile, uniqueCallId: c.uniqueCallId, nearEnd: c.nearEnd }) },
    extra: { ...(ending ? { format: ending } : {}) },
  };
}
