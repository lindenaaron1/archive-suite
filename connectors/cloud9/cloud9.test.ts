import { execFile } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Captured } from '../../core/contract.js';
import { zipFile } from '../../core/intake.js';
import { makeZip } from '../../core/parts.test-help.js';
import type { InFile } from '../../core/readers/_reader.js';
import { collect } from '../../core/store/memory.js';
import { describeReader, fixtureJson, madeUpFile, readAll } from '../../core/testkit.js';
import { openZip } from '../../core/zip.js';
import reader from './reader.js';

const { run, cloud9 } = (await import(new URL('./computer/cloud9.mjs', import.meta.url).href)) as any;
type Row = Record<string, any>;
const [KEY, SECRET] = ['made-up-c9-key', 'made-up-c9-secret-value'];
const [HOUR, DAY] = [3_600_000, 86_400_000];
const { callRecords: CALLS, transcriptions: WORDS } = fixtureJson(import.meta.dirname, 'cloud9.json') as { callRecords: Row[]; transcriptions: Row[] };
const bare = ({ updated: _, ...c }: Row) => c;
const SOUNDS: Record<string, string> = { 'Pat_Example_0900.opus': 'sounds of the desk', 'Kim_Example_1400.opus': 'sounds of the dial tone line' };

interface Answer {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly data?: Buffer;
}

/** Answers as Cloud9's pages describe them: each request has its own signature, and a page mark belongs to its question. */
class CloudNine {
  now = Date.parse('2026-03-02T12:00:00Z');
  calls: Row[] = structuredClone(CALLS);
  sounds = new Map(Object.entries(SOUNDS));
  size = 2;
  /** What was asked for: the path and the names. */
  asked: Array<{ path: string; names: string[] }> = [];
  oldMarks = false;
  disturb: ((path: string, q: Row, n: number) => Answer | undefined) | undefined;
  private used = new Set<string>();
  private n = 100;

  add(more: Row = {}): string {
    const id = `u-${++this.n}`;
    const t = new Date(this.now).toISOString().replace('Z', '+0000');
    this.calls.push({ ...CALLS[3], universalCallId: id, uniqueCallId: `call-${id}`, startTime: t, stopTime: t, updated: new Date(this.now).toISOString(), ...more });
    return id;
  }
  fetch = async (url: string, o: { method: string; body: string; headers: Record<string, string> }): Promise<Response> => {
    const at = new URL(url);
    expect([at.host, o.method]).toEqual(['calldataapi.xhoot.com', 'POST']);
    const a = await this.answer(at.pathname, o.body, o.headers);
    return new Response(a.data ? new Uint8Array(a.data) : null, { status: a.status ?? 200, headers: a.headers });
  };
  private async answer(where: string, body: string, headers: Record<string, string>): Promise<Answer> {
    const json = (v: object, status = 200): Answer => ({ status, data: Buffer.from(JSON.stringify(v)) });
    const m = /^HmacSHA512 ([^:]+):([0-9a-f-]{36}):(.+)$/.exec(headers.authorization ?? '');
    const signed = `POST\nhttps\ncalldataapi.xhoot.com:443\n${where}\napplication/json\n${m?.[1]}\n${m?.[2]}\n${headers.date}\n${body}\n`;
    if (!m || m[3] !== createHmac('sha512', SECRET).update(signed).digest('base64') || m[1] !== KEY) return json({ message: 'digest' }, 401);
    if (this.used.has(m[2]) || Math.abs(Date.parse(headers.date) - this.now) > 300_000) return json({ message: 'nonce or date' }, 403);
    this.used.add(m[2]);
    const q = JSON.parse(body) as Row;
    this.asked.push({ path: where, names: q.filename ?? [] });
    const other = this.disturb?.(where, q, this.asked.length);
    if (other) return other;
    if (q.region !== 'US' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(q.beginDate)) return json({ message: 'bad parameters' }, 417);
    if (where === '/v2/calls/metadata') {
      const { nextPageToken, ...rest } = q;
      const question = JSON.stringify(rest);
      const mark = nextPageToken ? (JSON.parse(Buffer.from(nextPageToken, 'base64').toString()) as { at: number; question: string }) : { at: 0, question };
      if (mark.question !== question || (nextPageToken && this.oldMarks)) return json({ message: 'nextPageToken' }, 417);
      const by = q.sortColumn === 'stop' ? 'stopTime' : 'updated';
      const rows = this.calls.filter((c) => c[by] && Date.parse(c[by]) >= Date.parse(`${q.beginDate}Z`) && Date.parse(c[by]) < Date.parse(`${q.endDate}Z`)).sort((a, b) => a[by].localeCompare(b[by]));
      const next = mark.at + this.size;
      return json({ region: q.region, callRecords: rows.slice(mark.at, next).map(bare), nextPageToken: next < rows.length ? Buffer.from(JSON.stringify({ at: next, question })).toString('base64') : null });
    }
    if (q.filename.length > 20) return json({}, 417);
    if (where === '/v2/calls/transcriptions') return json({ transcriptions: WORDS.filter((t) => q.filename.includes(t.transcriptionFileName)), nextPageToken: null });
    const there = (q.filename as string[]).filter((n) => this.sounds.has(n));
    return { data: await makeZip(Object.fromEntries(there.map((n) => [n, this.sounds.get(n)!]))) };
  }
}

const folders: string[] = [];
let folder = '';
beforeEach(() => void folders.push((folder = mkdtempSync(path.join(os.tmpdir(), 'archive-cloud9-')))));
afterAll(() => folders.forEach((f) => rmSync(f, { recursive: true, force: true })));

const asker = (w: CloudNine) => cloud9({ key: KEY, secret: SECRET, region: 'US', fetch: w.fetch, now: () => w.now, wait: async (ms: number) => void (w.now += ms) });
const start = (w: CloudNine, more: object = {}) => run({ ask: asker(w), folder: path.join(folder, 'work'), out: path.join(folder, 'out'), now: () => w.now, ...more });
const zips = () => readdirSync(path.join(folder, 'out')).sort();
async function inside(names = zips()): Promise<InFile[]> {
  const out: InFile[] = [];
  for (const n of names) out.push(...(await openZip(readFileSync(path.join(folder, 'out', n)))).map(zipFile));
  return out;
}
/** What the ZIP files of one run give. */
const got = async (names?: string[]) => readAll(reader, await inside(names));
const ids = (items: readonly Captured[]) => items.map((i) => i.sourceId).sort();
const by = (items: readonly Captured[], id: string) => items.filter((i) => i.sourceId === id);
const open = async (i: Captured): Promise<string> => {
  const { data } = i.attachments![0];
  return Buffer.from(await collect(typeof data === 'function' ? await data() : data)).toString('utf8');
};
const withFile = (name: string, there = true): Row => ({ recordingFile: { recordingFileName: name, recordingFileOffset: 0, recordingFileCreateTime: there ? '2026-03-02T12:30:00.000+0000' : null, recordingEnabled: true } });

const [R1, R3] = ['recording Pat_Example_0900.opus', 'recording Kim_Example_1400.opus'];
const EVERY = ['u-1', 'u-2', 'u-3', 'u-4', R1, R3];
const key = (...names: string[]) => createHash('sha256').update(names.join('\n')).digest('hex').slice(0, 32);
const jsonl = (rows: readonly Row[]) => rows.map((r) => `${JSON.stringify(bare(r))}\n`).join('');
const files = [
  madeUpFile('calls.jsonl', jsonl(CALLS)),
  madeUpFile('recordings.jsonl', jsonl([CALLS[0], CALLS[2]])),
  madeUpFile(`recordings/${key(...Object.keys(SOUNDS))}`, await makeZip(SOUNDS)),
  madeUpFile(`transcripts/${key('Pat_Example_0900.json', 'Pat_Example_0910.json')}`, JSON.stringify({ transcriptions: WORDS })),
];
describeReader({
  reader,
  files,
  items: EVERY,
  foreign: madeUpFile('calls.jsonl', '{"id":"1","from":"Pat"}\n'),
  broken: [madeUpFile('calls.jsonl', `${jsonl([CALLS[3]])}{"universalCallId":"u-`)],
  attachment: { name: 'Pat_Example_0900.opus', data: Buffer.from('sounds of the desk') },
  look: (items) => {
    const one = (id: string) => by(items, id)[0];
    expect(one('u-1')).toMatchObject({ account: 'Pat Example', kind: 'call', title: 'Shoutdown "Desk B", 3:05', direction: 'out', sender: { name: 'Pat Example', address: 'pat@example.com' }, recipients: [{ name: 'Sam Sample' }, { name: 'Kim Example' }], conversation: { id: 'call-1' }, text: 'near: Good morning.\nfar: Morning. The map is on its way.' });
    expect(one('u-2')).toMatchObject({ direction: 'in', sender: { name: 'Sam Sample' }, text: 'far: It is here.', extra: { recording: 'Pat_Example_0900.opus', 'starts in the recording at second': 600 } });
    expect(one('u-3')).toMatchObject({ account: 'Kim Example', title: 'Incoming call, 2:00', sender: { name: 'Lee Sample', address: '+15555550123' }, recipients: [{ name: 'Kim Example', address: '+15555550100' }] });
    expect(one('u-4')).toMatchObject({ title: 'Intercom, 0:09', sentAt: '2019-05-06T07:00:00.000Z', attachments: [] });
    expect(one(R1)).toMatchObject({ kind: 'recording', conversation: { id: 'call-1' }, extra: { format: 'opus' }, completes: true });
  },
});

describe('the reader', () => {
  it('takes the answer for one file whatever the name in it', async () => {
    const items = await readAll(reader, [files[1], madeUpFile(`recordings/${key('Pat_Example_0900.opus')}`, await makeZip({ 'export/1.opus': 'under another name' }))]);
    expect(await open(by(items, R1)[0])).toBe('under another name');
    await expect(open(by(items, R3)[0])).rejects.toMatchObject({ kind: 'gone', message: 'Cloud9 no longer has this recording.' });
  });
  it('reads everything around a damaged answer, and says so', async () => {
    const items: Captured[] = [];
    await expect((async () => {
      for await (const c of reader.read({ account: 'Cloud9', own: [], timeZone: 'UTC', final: true, now: () => new Date(), wait: () => undefined, log: () => undefined }, [files[0], files[1], files[3], madeUpFile(`recordings/${key('x')}`, 'PK this is no archive')])) items.push(c);
    })()).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('1 files') });
    expect(ids(items)).toEqual([...EVERY].sort());
    await expect(open(by(items, R1)[0])).rejects.toMatchObject({ kind: 'gone' });
  });
});

describe('the program', () => {
  it('copies all calls with their files, back to the oldest, and nothing twice', async () => {
    const w = new CloudNine();
    const r = await start(w);
    expect(r).toMatchObject({ calls: 4, recordings: 2, trouble: [] });
    const items = await got();
    expect(ids(items)).toEqual([...EVERY].sort());
    expect(await open(by(items, R1)[0])).toBe('sounds of the desk');
    expect(by(items, 'u-2')[0].text).toBe('far: It is here.');
    const before = zips();
    w.asked = [];
    w.now += HOUR;
    expect(await start(w)).toMatchObject({ calls: 0, recordings: 0, zips: [] });
    expect(zips()).toEqual(before);
    expect(w.asked.flatMap((a) => a.names)).toEqual([]);
    // Only the news is asked for once all older ones are there.
    expect(w.asked.length).toBeLessThan(3);
  });

  it('asks for files together, for no recording twice, and keeps to 20 questions a minute', async () => {
    const w = new CloudNine();
    w.size = 1000;
    for (let i = 10; i < 45; i++) {
      w.sounds.set(`Many_${i}.opus`, `sound ${i}`);
      w.add(withFile(`Many_${i}.opus`));
    }
    const at: number[] = [];
    w.disturb = () => void at.push(w.now);
    await start(w);
    const asked = w.asked.filter((a) => a.path.endsWith('/recordings'));
    expect(asked.map((a) => a.names.length).sort((a, b) => a - b)).toEqual([1, 16, 20]);
    expect(new Set(asked.flatMap((a) => a.names)).size).toBe(37);
    expect(w.asked.filter((a) => a.path.endsWith('/transcriptions'))).toHaveLength(1);
    expect(at.every((t, i) => i < 20 || t - at[i - 20] >= 60_000)).toBe(true);
    const items = await got();
    expect(await open(by(items, 'recording Many_33.opus')[0])).toBe('sound 33');
  });

  it('finds a call that Cloud9 lists hours later, and a call that changed', async () => {
    const w = new CloudNine();
    await start(w);
    w.now += 3 * HOUR;
    await start(w);
    const before = zips();
    const late = w.add({ updated: new Date(w.now - 2 * HOUR).toISOString() });
    Object.assign(w.calls[0], { stopReason: 'Transferred', updated: new Date(w.now).toISOString() });
    w.now += HOUR;
    await start(w);
    const items = await got(zips().filter((n) => !before.includes(n)));
    expect(ids(items)).toEqual([late, 'u-1'].sort());
    // A new version comes with its transcript.
    expect(await open(by(items, 'u-1')[0])).toContain('Good morning.');
    expect(by(items, 'u-1')[0].version).not.toBe(by(await got(before), 'u-1')[0].version);
  });

  it('waits for a new recording, says what is missing, and adds it when it comes', async () => {
    const w = new CloudNine();
    await start(w);
    const call = w.add(withFile('Late.opus', false));
    w.now += HOUR;
    let before = zips();
    const news = async () => {
      const items = await got(zips().filter((n) => !before.includes(n)));
      before = zips();
      return items;
    };
    await start(w);
    expect(ids(await news())).toEqual([call]);
    w.now += 25 * HOUR;
    await start(w);
    const [first, ...none] = await news();
    expect([first.sourceId, none]).toEqual(['recording Late.opus', []]);
    await expect(open(first)).rejects.toThrow('your own house');
    w.sounds.set('Late.opus', 'late sounds');
    Object.assign(w.calls.find((c) => c.universalCallId === call)!, withFile('Late.opus'));
    w.now += DAY;
    await start(w);
    const second = by(await news(), 'recording Late.opus')[0];
    expect(await open(second)).toBe('late sounds');
    expect([second.version, second.completes]).toEqual([first.version, true]);
  });

  it('fetches a recording that comes days after its call, though its record looks unchanged', async () => {
    const w = new CloudNine();
    await start(w);
    const call = w.add(withFile('Slow.opus', false));
    const added = zips();
    const found: number[] = [];
    for (let day = 1; day <= 20; day++) {
      w.now += DAY;
      if (day === 5) {
        w.sounds.set('Slow.opus', 'slow sounds');
        Object.assign(w.calls.find((c) => c.universalCallId === call)!, withFile('Slow.opus'));
      }
      if ((await start(w)).recordings) found.push(day);
    }
    // Once, and within a week.
    expect(found).toHaveLength(1);
    expect(found[0]).toBeLessThanOrEqual(12);
    const items = by(await got(zips().filter((n) => !added.includes(n))), 'recording Slow.opus');
    expect(await open(items.at(-1)!)).toBe('slow sounds');
  });

  it('keeps a call whose recording is gone, asks for it alone first, and goes on', async () => {
    const w = new CloudNine();
    w.size = 1000;
    w.add(withFile('Gone.opus'));
    expect(await start(w)).toMatchObject({ calls: 5, trouble: [] });
    const items = await got();
    await expect(open(by(items, 'recording Gone.opus')[0])).rejects.toThrow('Cloud9 no longer has this recording.');
    expect(await open(by(items, R1)[0])).toBe('sounds of the desk');
    expect(w.asked.filter((a) => a.names.includes('Gone.opus')).map((a) => a.names.length).at(-1)).toBe(1);
  });

  it('tries a file again that Cloud9 gives out damaged or with a fault, and gives up after 14 days', async () => {
    const w = new CloudNine();
    w.size = 1000;
    for (const n of ['Broken.opus', 'Faulty.opus']) {
      w.sounds.set(n, `now ${n}`);
      w.add(withFile(n));
    }
    w.disturb = (_p, q) => (q.filename?.includes('Faulty.opus') ? { status: 500 } : q.filename?.includes('Broken.opus') ? { data: Buffer.from('PK\x03\x04 broken off') } : undefined);
    const r = await start(w);
    expect(r.trouble).toEqual(["2 files of Cloud9 couldn't be fetched yet. The next runs try again."]);
    const first = await got();
    await expect(open(by(first, 'recording Broken.opus')[0])).rejects.toThrow('It is tried again for 14 days.');
    expect(await open(by(first, R1)[0])).toBe('sounds of the desk');
    let before = zips();
    w.now += HOUR;
    await start(w);
    expect(zips()).toEqual(before);
    w.disturb = (_p, q) => (q.filename?.includes('Faulty.opus') ? { status: 500 } : undefined);
    w.now += HOUR;
    expect((await start(w)).trouble).toHaveLength(1);
    const again = await got(zips().filter((n) => !before.includes(n)));
    expect(ids(again)).toEqual(['recording Broken.opus']);
    expect(await open(again[0])).toBe('now Broken.opus');
    before = zips();
    w.now += 15 * DAY;
    expect((await start(w)).trouble).toEqual([expect.stringMatching(/^1 file of Cloud9 couldn't be fetched for 14 days, so the program has given up: Faulty\.opus\. /)]);
    expect((await start(w)).trouble).toEqual([]);
    expect(zips()).toEqual(before);
  });

  it('still tries a file again when the run is cut off after its ZIP file was written', async () => {
    const w = new CloudNine();
    for (const n of ['Faulty.opus', ...Array.from({ length: 6 }, (_x, i) => `Next_${i}.opus`)]) {
      w.sounds.set(n, `now ${n}`);
      w.add(withFile(n));
    }
    let [faulty, before] = [0, 0];
    w.disturb = (_p, q) => {
      if (q.filename?.includes('Faulty.opus')) {
        [faulty, before] = [faulty + 1, zips().filter((n) => n.endsWith('.zip')).length];
        return { status: 500 };
      }
      // The next question after the ZIP file that has the note about this recording.
      return faulty && zips().filter((n) => n.endsWith('.zip')).length > before ? { status: 403 } : undefined;
    };
    await expect(start(w, { large: 1 })).rejects.toThrow(/Whitelisted IPs/);
    await expect(open(by(await got(), 'recording Faulty.opus')[0])).rejects.toThrow('It is tried again for 14 days.');
    w.disturb = undefined;
    w.now += HOUR;
    await start(w);
    expect(await open(by(await got(), 'recording Faulty.opus').at(-1)!)).toBe('now Faulty.opus');
  });

  it('copies a call only when it has ended', async () => {
    const w = new CloudNine();
    await start(w);
    const before = zips();
    const id = w.add({ stopTime: null });
    w.now += HOUR;
    expect(await start(w)).toMatchObject({ calls: 0, zips: [] });
    Object.assign(w.calls.at(-1)!, { stopTime: new Date(w.now).toISOString(), updated: new Date(w.now).toISOString() });
    w.now += HOUR;
    await start(w);
    expect(ids(await got(zips().filter((n) => !before.includes(n))))).toEqual([id]);
  });

  it('goes on after a line that was only half written, and keeps a copy of the file', async () => {
    const w = new CloudNine();
    await start(w);
    const seen = path.join(folder, 'work/seen.jsonl');
    appendFileSync(seen, '["recording Half.op');
    const damaged = readFileSync(seen, 'utf8');
    const id = w.add();
    w.now += HOUR;
    const r = await start(w);
    expect(r).toMatchObject({ calls: 1, trouble: [expect.stringMatching(/^1 of \d+ lines in .*seen\.jsonl can't be read.*A copy of the file is in .*seen\.jsonl\.damaged-1\.$/)] });
    expect(readFileSync(`${seen}.damaged-1`, 'utf8')).toBe(damaged);
    expect(ids(await got(r.zips))).toEqual([id]);
    expect((await start(w)).trouble).toEqual([]);
  });

  it('names the file and says what to do when its place can\'t be read', async () => {
    const w = new CloudNine();
    await start(w);
    const [state, seen] = ['state.json', 'seen.jsonl'].map((n) => path.join(folder, 'work', n));
    writeFileSync(state, readFileSync(state, 'utf8').slice(0, 20));
    await expect(start(w)).rejects.toThrow(`The file ${state} can't be read, probably after a power cut or a full disk. Delete it and ${seen}, and start the program again.`);
    for (const f of [state, seen]) rmSync(f);
    expect(await start(w)).toMatchObject({ calls: 4, recordings: 2, trouble: [] });
  });

  it.each(['{}', '[]', '{"at":"2026-03-02T00:00:00.000Z"}', '{"at":"2026-03-02T00:00:00.000Z","again":5}', '{"at":"2026-03-02T00:00:00.000Z","again":[null]}', '{"at":"soon","again":[]}', '{"at":"2026-03-02T00:00:00.000Z","older":"soon","again":[]}'])('says the same of a place that holds something else: %s', async (text) => {
    const w = new CloudNine();
    await start(w);
    const state = path.join(folder, 'work/state.json');
    writeFileSync(state, text);
    await expect(start(w)).rejects.toThrow(`The file ${state} can't be read, probably after a power cut or a full disk. Delete it and `);
  });

  it('reads a list again from its start when the mark of a page has run out', async () => {
    const w = new CloudNine();
    for (let i = 10; i < 20; i++) w.add({ stopTime: `2026-02-01T${i}:00:00.000+0000`, updated: null });
    let cut = 0;
    w.disturb = (_p, q) => {
      w.oldMarks = Boolean(q.nextPageToken) && ++cut === 3;
      return undefined;
    };
    await start(w);
    expect(cut).toBeGreaterThan(3);
    const items = await got();
    expect(items).toHaveLength(16);
    expect(new Set(ids(items)).size).toBe(16);
  });

  it('goes on after a run that broke off, and loses nothing', async () => {
    const w = new CloudNine();
    let n = 0;
    w.disturb = () => (++n > 6 ? { status: 403 } : undefined);
    for (let i = 0; i < 60 && n !== -1; i++) {
      const ok = await start(w, { large: 1 }).then(() => true, (err: Error) => (expect(err.message).toContain('Whitelisted IPs'), false));
      expect(existsSync(path.join(folder, 'out', 'next.zip.part'))).toBe(false);
      n = ok ? -1 : 0;
    }
    expect(n).toBe(-1);
    const items = await got();
    expect([...new Set(ids(items))]).toEqual([...EVERY].sort());
    for (const i of items) for (const a of i.attachments ?? []) await (a.data as () => Promise<unknown>)();
  });

  it('copies only what is newer than the first day', async () => {
    const w = new CloudNine();
    await start(w, { since: '2026-03-01' });
    expect(ids(await got())).toEqual(['u-1', 'u-2', R1].sort());
  });

  it('signs each attempt anew when Cloud9 asks for a pause', async () => {
    const w = new CloudNine();
    w.disturb = (_p, _q, n) => (n % 3 === 0 ? { status: 429, headers: { 'x-c9-ratelimit-reset-millis': '4000' } } : n % 5 === 0 ? { status: 503 } : undefined);
    await start(w);
    expect(ids(await got())).toEqual([...EVERY].sort());
  });

  it('names a wrong clock, and a version of the API that isn\'t switched on, among the causes', async () => {
    const w = new CloudNine();
    for (const [status, causes] of [[401, [/clock of this computer/]], [403, [/clock of this computer/, /version 2\.0/]], [404, [/version 2\.0/, /region US/]]] as const) {
      w.disturb = () => ({ status });
      for (const cause of causes) await expect(start(w)).rejects.toThrow(cause);
    }
  });

  it('says what to do when the address isn\'t on the list or the key has run out', async () => {
    const w = new CloudNine();
    w.disturb = () => ({ status: 403 });
    await expect(start(w)).rejects.toThrow(/Whitelisted IPs/);
    w.disturb = () => ({ status: 401 });
    await expect(start(w)).rejects.toThrow(/run out after one year/);
    expect(zips()).toEqual([]);
  });

  /** Many recordings that Cloud9 has a fault with, all on the list of the first run. */
  const inTrouble = async (w: CloudNine, many: number) => {
    w.size = 1000;
    for (let i = 0; i < many; i++) w.add(withFile(`Bad_${i}.opus`));
    w.disturb = (_p, q) => (q.filename?.some((n: string) => n.startsWith('Bad_')) ? { status: 500 } : undefined);
    expect((await start(w)).trouble).toEqual([`${many} ${many === 1 ? 'file' : 'files'} of Cloud9 couldn't be fetched yet. The next runs try again.`]);
    w.asked = [];
  };

  it('copies new calls before it tries many files in trouble again', async () => {
    const w = new CloudNine();
    await inTrouble(w, 30);
    w.sounds.set('New.opus', 'new sounds');
    w.now += HOUR;
    w.add(withFile('New.opus'));
    await start(w);
    const first = (name: RegExp) => w.asked.findIndex((a) => a.names.some((n) => name.test(n)));
    expect(first(/^New/)).toBeGreaterThan(0);
    expect(first(/^Bad/)).toBeGreaterThan(first(/^New/));
  });

  it('looks for new calls every hour while it tries many files in trouble again', async () => {
    const w = new CloudNine();
    await inTrouble(w, 50);
    w.now += HOUR;
    const bad = w.disturb!;
    let id = '';
    w.disturb = (p, q, n) => {
      const a = bad(p, q, n);
      if (!a) return undefined;
      // A call that comes while the program is still busy with the first ones.
      id ||= w.add();
      w.now += 60_000;
      return a;
    };
    const r = await start(w);
    expect(ids(await got(r.zips))).toEqual([id]);
    const at = w.asked.findIndex((a) => a.names.some((n) => n.startsWith('Bad_')));
    expect(w.asked.slice(at).filter((a) => a.path.endsWith('/metadata')).length).toBeGreaterThan(0);
  });

  it('says of a file that Cloud9 refuses after a fault that it was refused, not that it was tried for 14 days', async () => {
    const w = new CloudNine();
    await inTrouble(w, 1);
    w.disturb = (_p, q) => (q.filename?.includes('Bad_0.opus') ? { status: 417 } : undefined);
    w.now += HOUR;
    expect((await start(w)).trouble).toEqual(["Cloud9 refused to give out 1 file, so the program doesn't ask for it any more: Bad_0.opus. Look for it in Cloud9, or ask its support."]);
    w.asked = [];
    w.now += HOUR;
    expect((await start(w)).trouble).toEqual([]);
    expect(w.asked.flatMap((a) => a.names)).toEqual([]);
  });

  it('says in plain words which file with a key is missing or empty', async () => {
    const program = path.join(import.meta.dirname, 'computer/cloud9.mjs');
    const settings = path.join(folder, 'cloud9.json');
    writeFileSync(settings, readFileSync(path.join(import.meta.dirname, 'computer/cloud9.json.example')));
    const said = () => promisify(execFile)(process.execPath, [program, settings]).then(() => '', (err: { stderr: string }) => err.stderr.trim());
    expect(await said()).toContain(`The file ${path.join(folder, 'key.txt')} is missing or empty. Save the API key of Cloud9 in it, or name another file in ${settings}.`);
    writeFileSync(path.join(folder, 'key.txt'), KEY);
    writeFileSync(path.join(folder, 'secret.txt'), '\n');
    const second = await said();
    expect(second).toContain(`The file ${path.join(folder, 'secret.txt')} is missing or empty. Save the API secret of Cloud9 in it`);
    expect(second).not.toMatch(/ENOENT|at main/);
    expect(existsSync(path.join(folder, 'work'))).toBe(false);
  });

  it('is described with the files and the places that it uses', () => {
    const row = JSON.parse(readFileSync(path.join(import.meta.dirname, '../_rows/cloud9.json'), 'utf8')) as { steps: Array<{ text: string }> };
    const steps = row.steps.map((x) => x.text).join('\n');
    const example = JSON.parse(readFileSync(path.join(import.meta.dirname, 'computer/cloud9.json.example'), 'utf8')) as Row;
    for (const name of [example.keyFile, example.secretFile, 'cloud9.json.example']) expect(steps).toContain(name);
  });
});
