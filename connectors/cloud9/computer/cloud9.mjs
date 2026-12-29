#!/usr/bin/env node
/**
 * Fetches the calls of Cloud9 with their recordings and transcripts, and writes them into ZIP files that the archive reads.
 *
 *   node cloud9.mjs [settings file]        Start it every hour.
 *
 * Leave it in the unpacked folder of Archive Suite: it needs the file wecom/computer/outbox.mjs beside it.
 * It runs on a computer of your own, because Cloud9 answers only to internet addresses that stand on the list of the API
 * key. It needs Node 22.20 or newer and nothing else. Copy cloud9.json.example to cloud9.json and fill it in:
 *
 *   region       US, DE, SG or AU: where Cloud9 keeps your users
 *   keyFile      a text file with the API key
 *   secretFile   a text file with the API secret
 *   out          the folder for the ZIP files
 *   since        the first day to copy, such as "2020-01-01". Leave it out to copy everything
 *
 * Nothing is changed or deleted at Cloud9. Ends with 0 if all is well, and with 1 if something needs you.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { append, jsonLines, makeFolder, Outbox, readState, readText, start, takeLock, write } from '../../wecom/computer/outbox.mjs';

const HOST = 'calldataapi.xhoot.com:443';
/** Cloud9 allows 20 questions a minute for all of its Call Data API. */
const PACE = 3100;
const PAGE = 1000;
/** So many names fit into one question. */
const NAMES = 20;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Records can come late. Cloud9 advises to look four hours back; once a day it is more, for recordings that come later. */
const [BACK, BACK_DAILY] = [5 * HOUR, 3 * DAY];
/** A recording that comes later still doesn't change when its record was updated. So every 7 days the last 30 are asked for again. */
const [EVERY, BACK_LONG] = [7 * DAY, 30 * DAY];
/** Older calls are read in steps of so many days, back to the year in which Cloud9 began. */
const [STEP, BEGIN] = [30 * DAY, '2010-01-01T00:00:00.000Z'];
/** So long a file that Cloud9 can't give out is asked for again. */
const PATIENCE = 14 * DAY;
/** So long the program remembers what it has written. */
const REMEMBER = 40 * DAY;
/** A ZIP file is closed when it is larger than this. */
const LARGE = 200 * 1024 * 1024;
const PATHS = { recording: '/v2/calls/recordings', transcript: '/v2/calls/transcriptions' };

export class C9Error extends Error {
  /** `one`: the fault can lie with what was asked for, and not with the key or the service. */
  constructor(message, status, one = false) {
    super(message);
    Object.assign(this, { status, one });
  }
}

/** Cloud9's Call Data API. Every request is signed with its own mark and time, so a second attempt has a new signature. */
export function cloud9({ key, secret, region, fetch = globalThis.fetch, now = () => Date.now(), wait = (ms) => new Promise((r) => setTimeout(r, ms)), alive = () => undefined }) {
  let last = 0;
  const once = async (at, body) => {
    if (now() - last < PACE) await wait(PACE - (now() - last));
    last = now();
    alive();
    const [mark, date] = [randomUUID(), new Date(now()).toUTCString()];
    const signed = `${['POST', 'https', HOST, at, 'application/json', key, mark, date, body].join('\n')}\n`;
    const authorization = `HmacSHA512 ${key}:${mark}:${createHmac('sha512', secret).update(signed).digest('base64')}`;
    const r = await fetch(`https://${HOST}${at}`, { method: 'POST', body, headers: { authorization, 'content-type': 'application/json', date }, redirect: 'error', signal: AbortSignal.timeout(180_000) });
    return { status: r.status, reset: Number(r.headers.get('x-c9-ratelimit-reset-millis')), data: Buffer.from(await r.arrayBuffer()) };
  };
  return async function ask(at, what) {
    const body = JSON.stringify({ ...what, region });
    for (let n = 0; ; n++) {
      let r;
      try {
        r = await once(at, body);
      } catch {
        r = { status: 0 };
      }
      const { status } = r;
      if (status >= 200 && status < 300) return r.data;
      if (status === 401) throw new C9Error('Cloud9 refused the API key. Keys run out after one year. Make a new one and put both parts into their files. If the key is still good, the clock of this computer may be more than five minutes wrong.', status);
      if (status === 403) throw new C9Error('Cloud9 refused the request. Either the API secret is wrong, or the internet address of this computer isn\'t on the list of the key ("Whitelisted IPs"), or the key may not read Call Data, or Cloud9 hasn\'t switched on version 2.0 of the Call Data API for your firm, or the clock of this computer is more than five minutes wrong.', status);
      if (status >= 300 && status < 500 && status !== 429) throw new C9Error(`Cloud9 didn't accept the question (${status}). Check that the key belongs to the region ${region}, and ask Cloud9 if version 2.0 of the Call Data API is switched on for your firm.`, status, true);
      if (n >= 5) throw new C9Error(status === 429 ? 'Cloud9 asks for a pause for too long.' : status ? `Cloud9 has a fault (${status}).` : 'Cloud9 can\'t be reached.', status, status >= 500 || status === 0);
      await wait(status === 429 ? (r.reset > 0 ? r.reset + 500 : 60_000) : 1000 * 2 ** n);
    }
  };
}

const goodTime = (t) => typeof t === 'string' && !Number.isNaN(Date.parse(t));
const iso = (ms) => new Date(ms).toISOString();
/** "2026-01-27 09:00:00". The end isn't part of the time, so it is rounded up. */
const stamp = (ms, up = false) => iso((Math.floor(ms / 1000) + (up ? 1 : 0)) * 1000).slice(0, 19).replace('T', ' ');
const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 32);
/** An answer that broke off has no end of a ZIP file. */
const whole = (data) => data.subarray(0, 2).toString() !== 'PK' || data.subarray(-65_557).includes('PK\x05\x06');

/**
 * One run: everything that is new since the last one, and as long as there are any, older calls. `folder` holds the place
 * (state.json) and what was written already (seen.jsonl). Gives what was done, and in `trouble` what a person should know.
 */
export async function run({ ask, folder, out, since, now = () => Date.now(), large = LARGE }) {
  makeFolder(folder);
  const box = new Outbox(out);
  const [stateFile, seenFile] = ['state.json', 'seen.jsonl'].map((n) => path.join(folder, n));
  const began = iso(now());
  const done = { calls: 0, recordings: 0, zips: [], trouble: [] };
  const state = readState(stateFile, { at: began, older: began, again: [] }, `Delete it and ${seenFile}, and start the program again. It then copies all calls anew, and the archive keeps nothing twice.`, (s) => Array.isArray(s.again) && s.again.every((a) => a && typeof a === 'object') && goodTime(s.at) && (!s.older || goodTime(s.older)));
  const seen = new Map(jsonLines(seenFile, (what) => done.trouble.push(what)).map((l) => JSON.parse(l)).filter(([, , t]) => now() - t < REMEMBER).map(([k, v, t]) => [k, [v, t]]));
  write(seenFile, [...seen].map(([k, [v, t]]) => `${JSON.stringify([k, v, t])}\n`).join(''));
  const first = since ? Date.parse(since) : 0;

  let zip;
  const open = () => (zip ??= { zip: box.open(), calls: new Set(), recordings: new Set(), missing: [], fresh: new Map() });
  const mark = (z, k, v = 1) => z.fresh.set(k, v);
  const had = (k, v = 1) => (zip?.fresh.has(k) ? zip.fresh.get(k) === v : seen.get(k)?.[0] === v);
  /**
   * The ZIP file is finished before anything is remembered: a run that breaks off is only done again. The place comes
   * before the list of what was written: it says which files are to be asked for again.
   */
  const flush = async () => {
    if (!zip) return;
    const { calls, recordings, missing, fresh } = zip;
    if (calls.size || recordings.size) {
      for (const [name, list] of [['calls.jsonl', [...calls]], ['recordings.jsonl', [...recordings]], ['missing.jsonl', missing]]) if (list.length) await zip.zip.add(name, [Buffer.from(`${list.join('\n')}\n`)]);
      const name = `cloud9-${iso(now()).replace(/\D/g, '')}-${done.zips.length + 1}.zip`;
      box.finish(name);
      done.zips.push(name);
      done.calls += calls.size;
    } else box.drop();
    zip = undefined;
    write(stateFile, JSON.stringify(state));
    const t = now();
    for (const [k, v] of fresh) seen.set(k, [v, t]);
    if (fresh.size) append(seenFile, [...fresh].map(([k, v]) => `${JSON.stringify([k, v, t])}\n`).join(''));
  };
  const save = async () => {
    await flush();
    write(stateFile, JSON.stringify(state));
  };

  const small = () => ask('/v2/calls/metadata', { beginDate: stamp(now() - 60_000), endDate: stamp(now()), pageSize: 1, sortColumn: 'update' });

  /** Fetches the files of these records, 20 with each question. A file that makes trouble doesn't hold up the others. */
  const fetchFiles = async (kind, entries, again = false) => {
    if (!entries.length) return;
    if (entries.length > NAMES) {
      for (let i = 0; i < entries.length; i += NAMES) await fetchFiles(kind, entries.slice(i, i + NAMES), again);
      return;
    }
    let reason;
    let later = false;
    const alone = [];
    try {
      const data = await ask(PATHS[kind], { beginDate: stamp(Date.parse(entries[0].records[0].startTime) || now()), filename: entries.map((e) => e.name) });
      if (!whole(data)) throw new C9Error('The answer of Cloud9 arrived damaged.', 200, true);
      // What isn't in an answer for many is asked for alone. If it isn't there either, the reader says so.
      const lost = entries.length > 1 ? entries.filter((e) => !data.includes(e.name)) : [];
      if (data.length && lost.length < entries.length) await open().zip.add(`${kind}s/${hash(entries.map((e) => e.name).join('\n'))}`, [data]);
      for (const e of lost) alone.push(e);
      entries = entries.filter((e) => !lost.includes(e));
    } catch (err) {
      if (!(err instanceof C9Error) || !err.one) throw err;
      if (entries.length > 1) {
        const half = Math.ceil(entries.length / 2);
        await fetchFiles(kind, entries.slice(0, half), again);
        return fetchFiles(kind, entries.slice(half), again);
      }
      // If lists still come, the fault is with this one file.
      await small();
      later = err.status < 300 || err.status >= 500;
      reason = later ? err.message : `Cloud9 doesn't give out this file (${err.status}).`;
    }
    const z = open();
    for (const e of entries) {
      const waits = state.again.find((a) => a.kind === kind && a.name === e.name);
      if (reason && later && now() < (waits?.until ?? Infinity)) {
        if (!waits) state.again.push({ kind, name: e.name, records: e.records, until: now() + PATIENCE });
        if (again) continue;
        z.missing.push(JSON.stringify({ file: e.name, reason: `${reason} It is tried again for 14 days.` }));
      } else {
        state.again = state.again.filter((a) => a !== waits);
        if (waits && reason) {
          const list = later ? 'lost' : 'refused';
          state[list] = [...(state[list] ?? []), e.name];
        }
        // The archive has the note of the first try already.
        if (again && reason) continue;
        if (reason) z.missing.push(JSON.stringify({ file: e.name, reason }));
      }
      for (const record of e.records) {
        const text = JSON.stringify(record);
        z[kind === 'recording' ? 'recordings' : 'calls'].add(text);
        // A call is known only when it stands in the same ZIP file as its transcript.
        if (kind === 'transcript') mark(z, `call ${record.universalCallId}`, hash(text));
      }
      if (kind === 'recording') mark(z, `recording ${e.name}`);
      if (kind === 'recording' && !reason) done.recordings += 1;
    }
    if (box.full(large)) await flush();
    for (const e of alone) await fetchFiles(kind, [e], again);
  };

  /** What of one page of records isn't in the archive yet. */
  const take = async (records) => {
    const [recordings, transcripts] = [new Map(), new Map()];
    for (const record of records) {
      const stopped = Date.parse(record.stopTime ?? '');
      if (Date.parse(record.startTime ?? '') < first) continue;
      // The call is still going on. It is listed again when it ends.
      if (Number.isNaN(stopped) && now() - Date.parse(record.startTime ?? '') < DAY) continue;
      const text = JSON.stringify(record);
      const id = `call ${record.universalCallId}`;
      if (!had(id, hash(text))) {
        const name = record.transcriptionFile?.transcriptionFileName;
        if (name) transcripts.set(name, { name, records: [...(transcripts.get(name)?.records ?? []), record] });
        else {
          open().calls.add(text);
          mark(zip, id, hash(text));
        }
      }
      const { recordingFileName: name, recordingEnabled, recordingFileCreateTime: there } = record.recordingFile ?? {};
      if (!name || !recordingEnabled || had(`recording ${name}`) || recordings.has(name)) continue;
      if (there) recordings.set(name, { name, records: [record] });
      else if (!(now() - stopped < DAY) && !had(`without ${name}`)) {
        open().recordings.add(text);
        zip.missing.push(JSON.stringify({ file: name, reason: 'Cloud9 doesn\'t have this recording. It is on its way, or it is kept on a recording system in your own house.' }));
        mark(zip, `without ${name}`);
      }
    }
    await fetchFiles('transcript', [...transcripts.values()]);
    await fetchFiles('recording', [...recordings.values()]);
  };

  /** All records whose last change (or whose end) lies in this time. */
  const walk = async (sortColumn, from, to) => {
    for (let token, restarts = 0; ; ) {
      let a;
      try {
        a = JSON.parse((await ask('/v2/calls/metadata', { beginDate: stamp(from), endDate: stamp(to, true), pageSize: PAGE, sortColumn, ...(token ? { nextPageToken: token } : {}) })).toString('utf8'));
      } catch (err) {
        // The mark of a page has run out while files were fetched. What was written already is known.
        if (!token || !err.one || err.status >= 500 || ++restarts > 3) throw err;
        token = undefined;
        continue;
      }
      await take(a.callRecords ?? []);
      token = a.nextPageToken;
      if (!token) return;
    }
  };

  const news = async () => {
    const end = now();
    const day = iso(end).slice(0, 10);
    const looked = Date.parse(state.looked ?? began);
    const long = end - looked >= EVERY;
    const from = Date.parse(state.at) - (long || state.day !== day ? BACK_DAILY : BACK);
    await walk('update', long ? Math.min(from, end - BACK_LONG) : from, end);
    Object.assign(state, { at: iso(end), day, looked: iso(long ? end : looked) });
    await save();
  };

  /** After a long stretch of other work, new calls go first again. */
  const newsInTime = async () => {
    if (now() - Date.parse(state.at) > HOUR) await news();
  };

  /** Asks again for what couldn't be fetched in earlier runs. Many files in trouble take hours. */
  const retry = async (before) => {
    for (const kind of ['transcript', 'recording']) {
      const list = before.filter((a) => a.kind === kind);
      for (let i = 0; i < list.length; i += NAMES) {
        // In the meantime a new state of its call may have brought one.
        await fetchFiles(kind, list.slice(i, i + NAMES).filter((a) => state.again.includes(a)), true);
        await newsInTime();
      }
    }
    await save();
  };

  try {
    const before = [...state.again];
    await news();
    await retry(before);
    const end = Math.max(first, Date.parse(BEGIN));
    while (state.older && Date.parse(state.older) > end) {
      const to = Date.parse(state.older);
      const from = Math.max(end, to - STEP);
      // Records from before 2020 can only be found by the end of the call.
      await walk('stop', from, to);
      state.older = iso(from);
      await save();
      await newsInTime();
    }
    state.older = null;
    const { lost, refused } = state;
    delete state.lost;
    delete state.refused;
    await save();
    const files = (list) => `${list.length} ${list.length === 1 ? 'file' : 'files'} of Cloud9`;
    const names = (list) => `${list.slice(0, 5).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}. Look for ${list.length === 1 ? 'it' : 'them'} in Cloud9, or ask its support.`;
    if (lost) done.trouble.push(`${files(lost)} couldn't be fetched for 14 days, so the program has given up: ${names(lost)}`);
    if (refused) done.trouble.push(`Cloud9 refused to give out ${files(refused).replace(' of Cloud9', '')}, so the program doesn't ask for ${refused.length === 1 ? 'it' : 'them'} any more: ${names(refused)}`);
  } finally {
    box.drop();
  }
  if (state.again.length) done.trouble.push(`${state.again.length} ${state.again.length === 1 ? 'file' : 'files'} of Cloud9 couldn't be fetched yet. The next runs try again.`);
  return done;
}

async function main() {
  const file = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'cloud9.json'));
  const folder = path.dirname(file);
  if (!existsSync(file)) throw new Error(`There is no settings file ${file}. Copy cloud9.json.example to cloud9.json and fill it in.`);
  const s = JSON.parse(readFileSync(file, 'utf8'));
  for (const k of ['region', 'keyFile', 'secretFile', 'out']) if (!s[k]) throw new Error(`"${k}" is missing in ${file}.`);
  if (!['US', 'DE', 'SG', 'AU'].includes(s.region)) throw new Error('"region" is US, DE, SG or AU.');
  if (s.since && Number.isNaN(Date.parse(s.since))) throw new Error('"since" is a day such as "2020-01-01".');
  const [key, secret] = [[s.keyFile, 'the API key'], [s.secretFile, 'the API secret']].map(([name, what]) => readText(path.resolve(folder, name), `${what} of Cloud9`, file));
  const place = path.join(folder, 'work');
  const lock = takeLock(place);
  if (!lock) return console.log('The last run is still going on.');
  try {
    const ask = cloud9({ key, secret, region: s.region, alive: lock.alive });
    const r = await run({ ask, folder: place, out: path.resolve(folder, s.out), since: s.since });
    console.log(`${new Date().toISOString()} ${r.calls} calls, ${r.recordings} recordings${r.zips.length ? `: ${r.zips.join(', ')}` : ''}`);
    for (const t of r.trouble) console.error(t);
    if (r.trouble.length) process.exitCode = 1;
  } finally {
    lock.free();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) start(main);
