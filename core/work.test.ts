import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import example from '../connectors/_example/index.js';
import { archiveRoutes } from './api/archive.js';
import { connectionRoutes } from './api/connections.js';
import type { Call } from './api/router.js';
import { keep } from './archive.js';
import { MadeUpService } from '../connectors/_example/service.js';
import type { ReadChoice } from './client/types.js';
import { addDevice, askForFiles, AT_THE_DOOR, checkSilentDevices, deviceSettings, getDevice, leftOutOf, setLeftOut, signedDevice, takeItems, takeReport, takeWaitingItems, viewDevice } from './devices.js';
import { takeHook } from './hooks.js';
import { sha256 } from './ids.js';
import { clearJobs, getJob, howLong, keepUpload, runJob, startJob, startRebuild, viewJob, type JobTools } from './jobs.js';
import { runIndexer } from './search/indexer.js';
import { Searcher } from './search/search.js';
import { allReaders, allServices } from './services.js';
import { makeZip } from './parts.test-help.js';
import { Bench, fixture } from './testkit.js';
import { changeSettings } from './settings.js';
import { dropUpload, finishFile, getUpload, keepFile, lookAtUpload, partLinks, readChoices, startUpload } from './uploads.js';
import { signBody, signDevice } from './webhook.js';
import { dispatch, filesArrived, runWork } from './work.js';
import { openZip } from './zip.js';

const HOUR = 3_600_000;
const all = allServices({ demo: true });
const open: Searcher[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  vi.restoreAllMocks();
});

async function filled(count: number) {
  const b = new Bench({ connector: example, fields: { workspace: 'sample', key: 'made-up-key-1234' } }, new MadeUpService(undefined, count));
  const c = await b.connect();
  await b.runToEnd(c.id);
  while ((await runIndexer(b.deps, 5 * 60_000)).state === 'more');
  const searcher = new Searcher({ index: b.index, table: b.table });
  open.push(searcher);
  const tools: JobTools = { services: all, readers: allReaders, searcher };
  return { b, c, tools, searcher };
}
/** Runs a job in many short runs, as when the time of each function is over early. */
async function toEnd(b: { deps: Parameters<typeof runJob>[0]; pass(ms: number): void }, tools: JobTools, id: string, budgetMs: number): Promise<number> {
  for (let runs = 1; ; runs++) {
    if ((await runJob(b.deps, tools, id, budgetMs)) === 'done') return runs;
    if (runs > 500) throw new Error('The job never ends.');
    b.pass(60_000);
  }
}
/** The clock goes on while files are read, so that the time of a run is used up. */
function slowReads(b: Bench<MadeUpService>, ms: number): void {
  const read = b.archive.read.bind(b.archive);
  vi.spyOn(b.archive, 'read').mockImplementation(async (k) => {
    b.pass(ms);
    return read(k);
  });
}

describe('jobs', () => {
  it('check goes on where the time was up, and names exactly the damaged items', async () => {
    const { b, tools } = await filled(65);
    const bad = b.items().slice(10, 12);
    b.archive.all.get([...b.archive.all.keys()].find((k) => k.includes(`/${bad[0].id}/original/`))!)!.data = Buffer.from('changed');
    b.archive.all.delete([...b.archive.all.keys()].find((k) => k.includes(`/${bad[1].id}/original/`))!);
    slowReads(b, 1000);
    const j = await startJob(b.deps, 'check', { filters: {} });
    expect(await toEnd(b, tools, j.id, 70_000)).toBeGreaterThan(1);
    const done = (await getJob(b.deps, j.id))!;
    expect(done).toMatchObject({ state: 'done', done: 65, total: 65, message: '2 of 65 items are not as they were stored.' });
    expect([...done.wrong!].sort()).toEqual(bad.map((i) => i.id).sort());
    // The page names them by what a person knows.
    const { wrongItems } = await viewJob(b.deps, done);
    expect(wrongItems!.map((w) => w.id)).toEqual(done.wrong);
    for (const i of bad) expect(wrongItems!.find((w) => w.id === i.id)).toMatchObject({ kind: i.kind, title: i.title, service: i.service, sentAt: i.sentAt, capturedAt: i.capturedAt });
  });

  it('ZIP: several files when the time is short, together with every item exactly once', async () => {
    const { b, tools } = await filled(30);
    slowReads(b, 20_000);
    const j = await startJob(b.deps, 'zip', { filters: {} });
    expect(await toEnd(b, tools, j.id, 6 * 60_000)).toBeGreaterThan(1);
    const done = (await getJob(b.deps, j.id))!;
    expect(done.parts!.length).toBeGreaterThan(1);
    const ids: string[] = [];
    for (const p of done.parts!) {
      const entries = await openZip(b.index.all.get(p.key)!.data);
      for (const e of entries.filter((x) => x.name.endsWith('/item.json'))) ids.push((JSON.parse(Buffer.from(await e.bytes()).toString('utf8')) as { id: string }).id);
    }
    expect(ids.sort()).toEqual(b.items().map((i) => i.id).sort());
  });

  it('says how long a large ZIP takes, and nothing where it is soon done', () => {
    const minute = 60_000;
    expect([howLong(100, 900, minute), howLong(100, 3000, minute), howLong(780, 999_220, minute)]).toEqual(['', ' At this pace it takes about 30 minutes more.', ' At this pace it takes about 21 hours more.']);
  });

  it('a table never holds a formula', async () => {
    const { b, c, tools } = await filled(1);
    b.pass(HOUR);
    b.world.add(undefined, 'hello').topic = '=HYPERLINK("https://example.com")';
    b.pass(HOUR);
    await b.runToEnd(c.id);
    const j = await startJob(b.deps, 'zip', { ids: b.items().map((i) => i.id) });
    await toEnd(b, tools, j.id, 14 * 60_000);
    const zip = await openZip(b.index.all.get((await getJob(b.deps, j.id))!.parts![0].key)!.data);
    const list = Buffer.from(await zip.find((e) => e.name === 'list.csv')!.bytes()).toString('utf8');
    expect(list).toContain(`"'=HYPERLINK(""https://example.com"")"`);
  });

  it('the table says of each item why its sender is in doubt', async () => {
    const { b, c, tools } = await filled(1);
    const doubt = 'This e-mail may not come from your mail service: it has more than one line "From", so somebody may have changed it on the way.';
    const { id } = await keep(b.deps, { connector: 'example', service: 'Example', connection: { id: c.id, name: 'x' }, way: 'mail' }, { sourceId: 'doubted', version: '1', kind: 'message', account: 'pat@example.com', sentAt: '2026-01-05T00:00:00Z', title: 'Shares', text: 'x', original: { name: 'm.eml', type: 'message/rfc822', data: 'x' }, extra: { senderDoubt: doubt } });
    const j = await startJob(b.deps, 'zip', { ids: b.items().map((i) => i.id) });
    await toEnd(b, tools, j.id, 14 * 60_000);
    const zip = await openZip(b.index.all.get((await getJob(b.deps, j.id))!.parts![0].key)!.data);
    const lines = Buffer.from(await zip.find((e) => e.name === 'list.csv')!.bytes()).toString('utf8').trim().split('\r\n');
    expect(lines[0]).toMatch(/,version,id,doubt about the sender$/);
    expect(lines.filter((l) => l.includes(id))).toEqual([expect.stringMatching(/,"This e-mail may not come from your mail service: it has more than one line ""From"", so somebody may have changed it on the way\."$/)]);
    expect(lines.slice(1).filter((l) => !l.includes(id)).every((l) => l.endsWith(','))).toBe(true);
  });

  it('a sign that turns the writing around stands neither in the table nor in the name of a downloaded file', async () => {
    const { b, c, tools, searcher } = await filled(1);
    b.pass(HOUR);
    b.world.add(undefined, 'hello').topic = 'Invoice \u202Efdp.exe';
    b.pass(HOUR);
    await b.runToEnd(c.id);
    const j = await startJob(b.deps, 'zip', { ids: b.items().map((i) => i.id) });
    await toEnd(b, tools, j.id, 14 * 60_000);
    const zip = await openZip(b.index.all.get((await getJob(b.deps, j.id))!.parts![0].key)!.data);
    const list = Buffer.from(await zip.find((e) => e.name === 'list.csv')!.bytes()).toString('utf8');
    expect(b.items().some((i) => i.title === 'Invoice \u202Efdp.exe'), 'the item itself stays as it came').toBe(true);
    expect(list).toContain('Invoice fdp.exe');
    expect(list).not.toContain('\u202e');
    const { id } = await keep(b.deps, { connector: 'example', service: 'Example', connection: { id: c.id, name: 'x' }, way: 'connection' }, { sourceId: 'turned', version: '1', kind: 'message', account: 'pat@example.com', sentAt: '2026-01-05T00:00:00Z', text: 'x', original: { name: 'm.json', type: 'application/json', data: '{}' }, attachments: [{ name: 'photo\u202Egpj.exe', type: 'application/octet-stream', data: Buffer.from('x') }] });
    const path = b.items().find((i) => i.id === id)!.files.find((f) => f.name.startsWith('photo'))!.path;
    const link = vi.spyOn(b.archive, 'link');
    await archiveRoutes(b.deps, all, searcher)['GET /api/items/:id/file']({ params: { id }, query: new URLSearchParams({ path }), input: {} } as unknown as Call);
    expect(link.mock.calls[0]![1]).toMatchObject({ fileName: 'photogpj.exe', download: true });
  });

  it('a table never holds a formula where ";" parts the cells either', async () => {
    const { b, c, tools } = await filled(1);
    b.pass(HOUR);
    b.world.add(undefined, 'hello').topic = ' =5+5;Invoice;=1+1; =2+2;"=3+3;\t@SUM(1)\n-4+4;+15555550100; a=b';
    b.pass(HOUR);
    await b.runToEnd(c.id);
    const j = await startJob(b.deps, 'zip', { ids: b.items().map((i) => i.id) });
    await toEnd(b, tools, j.id, 14 * 60_000);
    const zip = await openZip(b.index.all.get((await getJob(b.deps, j.id))!.parts![0].key)!.data);
    const list = Buffer.from(await zip.find((e) => e.name === 'list.csv')!.bytes()).toString('utf8');
    expect(list).toContain('+3');
    // A blank before the sign helps nobody.
    expect(list).toContain(`"' =5+5;`);
    // Taken apart the way such a program does it: quotes in the middle of a line mean nothing, those before a cell are left out.
    const cells = list.split(/[;\t\r\n]/).map((x) => x.replace(/^[\s"]+/, ''));
    expect(cells.filter((x) => /^[=@+-]/.test(x))).toEqual(['+15555550100']);
    expect(cells.some((x) => x.startsWith('a=b'))).toBe(true);
  });

  it('says when new items were not in the search yet, and never that nothing is as it should be', async () => {
    const { b, c, tools } = await filled(3);
    const later = 'New items were still being added to the search and are not among them. Do it once more when the page Archive no longer says so.';
    b.pass(HOUR);
    b.world.add(undefined, 'too new');
    b.pass(HOUR);
    await b.runToEnd(c.id);
    const work = async (kind: 'zip' | 'check', input: Parameters<typeof startJob>[2]) => {
      const j = await startJob(b.deps, kind, input);
      await toEnd(b, tools, j.id, 14 * 60_000);
      return getJob(b.deps, j.id);
    };
    expect(await work('zip', { filters: {} })).toMatchObject({ state: 'done', message: `The ZIP is ready, but not complete. ${later}`, parts: [{ items: 3 }] });
    expect(await work('check', { filters: {} })).toMatchObject({ state: 'done', message: `These 3 items are exactly as stored. But not everything was looked at. ${later}` });
    expect(await work('check', { filters: { q: 'nowhere' } })).toMatchObject({ message: `There is nothing to check. ${later}` });
    expect(await work('zip', { filters: { q: 'nowhere' } })).toMatchObject({ state: 'failed', message: `There is nothing to put into a ZIP. ${later}` });
    // Chosen items are named by the person, so nothing is left out.
    expect((await work('check', { ids: b.items().map((i) => i.id) }))!.message).toBe('All 4 items are exactly as stored.');
  });

  it('a ZIP and a check of a search that holds only a part never look whole, also when their first run is cut off', async () => {
    const { b, tools } = await filled(3);
    await b.table.change('INDEX', 'MANIFEST', { set: { making: 'gone', part: true } });
    const j = await startJob(b.deps, 'zip', { filters: {} });
    // The run ends right behind the list of its items.
    const cut = new Proxy(b.deps.table, { get: (x, name) => (name === 'change' ? async (...a: Parameters<typeof x.change>) => { if (a[2].set?.total !== undefined) throw new Error('cut off'); return x.change(...a); } : typeof x[name as keyof typeof x] === 'function' ? (x[name as keyof typeof x] as Function).bind(x) : x[name as keyof typeof x]) });
    expect(await runJob({ ...b.deps, table: cut }, tools, j.id, 14 * 60_000)).toBe('more');
    await toEnd(b, tools, j.id, 14 * 60_000);
    const done = (await getJob(b.deps, j.id))!;
    expect(done.message).toMatch(/^The ZIP is ready, but not complete\. The search held only a part of the archive/);
    expect((await viewJob(b.deps, done)).notAll).toBe(true);
    const zip = await openZip(b.index.all.get(done.parts![0].key)!.data);
    expect(Buffer.from(await zip.find((e) => e.name === 'NOT-COMPLETE.txt')!.bytes()).toString('utf8')).toContain('only a part of the archive');
    const c = await startJob(b.deps, 'check', { filters: {} });
    await toEnd(b, tools, c.id, 14 * 60_000);
    expect((await getJob(b.deps, c.id))!.message).toMatch(/^These 3 items are exactly as stored\. But not everything was looked at\. The search held only a part/);
  });

  it('makes a ZIP of all that is there, and names what is gone', async () => {
    const { b, tools } = await filled(5);
    const [noItem, noFile, broken] = b.items();
    const key = (id: string, part: string) => [...b.archive.all.keys()].find((k) => k.includes(`/${id}/${part}`))!;
    b.archive.all.delete(key(noItem.id, 'item.json'));
    b.archive.all.delete(key(noFile.id, 'original/'));
    b.archive.all.get(key(broken.id, 'item.json'))!.data = Buffer.from('{"id":');
    const j = await startJob(b.deps, 'zip', { filters: {} });
    await toEnd(b, tools, j.id, 14 * 60_000);
    const done = (await getJob(b.deps, j.id))!;
    expect(done).toMatchObject({ state: 'done', wrongCount: 3, message: 'The ZIP is ready. But 3 of 5 items can\'t be read whole in the archive. MISSING.txt in the ZIP names them.', parts: [{ items: 3 }] });
    expect([...done.wrong!].sort()).toEqual([noItem.id, noFile.id, broken.id].sort());
    const zip = await openZip(b.index.all.get(done.parts![0].key)!.data);
    const lacks = Buffer.from(await zip.find((e) => e.name === 'MISSING.txt')!.bytes()).toString('utf8');
    for (const i of [noItem, noFile, broken]) expect(lacks).toContain(i.id);
    expect(zip.filter((e) => e.name.endsWith('/item.json'))).toHaveLength(3);
  });

  it('counts every damaged item, also beyond the thousand it names', async () => {
    const { b, tools } = await filled(1);
    const j = await startJob(b.deps, 'check', { ids: Array.from({ length: 1300 }, (_x, i) => i.toString(16).padStart(64, '0')) });
    await toEnd(b, tools, j.id, 14 * 60_000);
    const done = (await getJob(b.deps, j.id))!;
    expect(done.message).toBe('1,300 of 1,300 items are not as they were stored.');
    expect(done.wrong).toHaveLength(1000);
  });

  it('a run that broke off is taken up again, a job that never gets anywhere ends', async () => {
    const { b, tools } = await filled(3);
    const j = await startJob(b.deps, 'check', { filters: {} });
    await b.table.change('JOBS', j.id, { set: { state: 'working', runningUntil: new Date(b.deps.now().getTime() + 60_000).toISOString() } });
    b.started.length = 0;
    await dispatch(b.deps, b.services);
    expect(b.started.filter((w) => w.do === 'job')).toEqual([]);
    b.pass(61_000);
    await dispatch(b.deps, b.services);
    expect(b.started.filter((w) => w.do === 'job')).toEqual([{ do: 'job', job: j.id }]);
    vi.spyOn(b.index, 'read').mockRejectedValue(new Error('out of order'));
    for (let i = 0; i < 3; i++) await runJob(b.deps, tools, j.id, 60_000);
    expect(await getJob(b.deps, j.id)).toMatchObject({ state: 'failed', message: 'Something went wrong inside the program. Start it again.' });
    expect(b.logs.join()).not.toContain('out of order');
  });

  it('old jobs go away with their files', async () => {
    const { b, tools } = await filled(2);
    const j = await startJob(b.deps, 'zip', { filters: {} });
    await toEnd(b, tools, j.id, 14 * 60_000);
    const items = b.archive.all.size;
    b.pass(6.9 * 24 * HOUR);
    await clearJobs(b.deps);
    expect(await getJob(b.deps, j.id)).toBeDefined();
    b.pass(0.2 * 24 * HOUR);
    await clearJobs(b.deps);
    expect(await getJob(b.deps, j.id)).toBeUndefined();
    expect([...b.index.all.keys()].filter((k) => k.startsWith('exports/'))).toEqual([]);
    expect(b.archive.all.size).toBe(items);
  });
});

describe('uploads', () => {
  const form = { what: 'other' as const };
  it('a long file is read in several runs and nothing is kept twice', async () => {
    const { b, tools } = await filled(0);
    const csv = `date,from,message\n${Array.from({ length: 50 }, (_x, i) => `2026-01-02 10:${String(i).padStart(2, '0')},Kim,Message ${i}`).join('\n')}\n`;
    const plan = await startUpload(b.deps, { form, files: [{ name: 'long.csv', size: csv.length, type: 'text/csv' }] });
    const key = `uploads/${plan.id}/0/long.csv`;
    await b.intake.put(key, Buffer.from(csv), { type: 'text/csv' });
    await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file: 0 });
    const put = b.archive.put.bind(b.archive);
    vi.spyOn(b.archive, 'put').mockImplementation(async (...a) => {
      b.pass(2000);
      return put(...a);
    });
    const u = (await getUpload(b.deps, plan.id))!;
    const j = await startJob(b.deps, 'upload', { upload: u.id, read: readChoices(u, [{ n: 0, reader: 'csv' }], allReaders) });
    expect(await toEnd(b, tools, j.id, 100_000)).toBeGreaterThan(2);
    expect(await getJob(b.deps, j.id)).toMatchObject({ state: 'done', message: 'One file is in the archive, with 50 single messages.' });
    expect(b.items().filter((i) => i.kind === 'message')).toHaveLength(50);
    expect(b.items().every((i) => i.byHand)).toBe(true);
    expect(b.intake.all.size).toBe(0);
  });

  const LIST = 'callid,start,caller,called,duration,file\n1,2026-03-02 10:00:00,5555550100,5555550101,60,a.wav\n2,2026-03-02 10:05:00,5555550100,5555550102,30,b.wav\n';
  /** Uploads these files, reads into single messages whatever the page offers for it, and gives the offers. */
  const keepAll = async (b: Bench<MadeUpService>, tools: JobTools, files: Record<string, string | Uint8Array>, more: { readonly who?: string; readonly date?: string } = {}, said: Partial<ReadChoice> | ((name: string) => Partial<ReadChoice>) = {}) => {
    const plan = await startUpload(b.deps, { form: { ...form, ...more }, files: Object.entries(files).map(([name, data]) => ({ name, size: Buffer.from(data as never).length, type: '' })) });
    for (const [n, [name, data]] of Object.entries(files).entries()) {
      await b.intake.put(`uploads/${plan.id}/${n}/${name}`, Buffer.from(data as never), { type: 'x' });
      await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file: n });
    }
    const u = (await getUpload(b.deps, plan.id))!;
    const looks = await lookAtUpload(b.deps, u, allReaders);
    const job = await keepUpload(b.deps, u, readChoices(u, looks.filter((l) => l.reader).map((l) => ({ n: l.n, reader: l.reader!.id, ...(typeof said === 'function' ? said(l.name) : said) })), allReaders));
    await toEnd(b, tools, job.id, 100_000);
    return { looks: looks.map((l) => `${l.name}: ${l.reader ? `${l.reader.id}${l.reader.needsColumns ? ', columns' : ''}${l.reader.unsure ? ', unsure' : ''}${l.reader.beside ? ', beside' : ''}${l.reader.unclearDate ? `, is ${l.reader.unclearDate} a day first?` : ''}` : '-'}`), job: await getJob(b.deps, job.id) };
  };
  const calls = (b: Bench<MadeUpService>) => b.items().filter((i) => i.kind !== 'file').map((i) => `${i.sourceId} ${i.kind}${i.extra?.withoutAudio ? ' without audio' : ''}${i.extra?.withoutCallDetails ? ' without details' : ''}`).sort();

  it.each([['the list first', ['calls.csv', 'a.wav', 'b.wav']], ['the list last', ['a.wav', 'b.wav', 'calls.csv']]])('a list of calls and its recordings, uploaded in one go, become recordings with their details: %s', async (_name, order) => {
    const { b, tools } = await filled(0);
    const data: Record<string, string> = { 'calls.csv': LIST, 'a.wav': 'RIFF a', 'b.wav': 'RIFF b' };
    const { looks, job } = await keepAll(b, tools, Object.fromEntries(order.map((n) => [n, data[n]])));
    expect([...looks].sort()).toEqual(['a.wav: recordings, beside', 'b.wav: recordings, beside', 'calls.csv: recordings, columns']);
    expect(calls(b)).toEqual(['1 recording', '2 recording']);
    expect(job).toMatchObject({ state: 'done' });
    // Each file is kept as it came, and the calls name the list they stand in.
    const list = b.items().find((i) => i.title === 'calls.csv')!;
    expect(b.items().filter((i) => i.kind === 'file')).toHaveLength(3);
    expect(b.items().filter((i) => i.kind === 'recording').map((i) => i.extra?.fromUpload)).toEqual([list.id, list.id]);
  });

  it('offers to read a ZIP with a list of calls and its recordings', async () => {
    const { b, tools } = await filled(0);
    const { looks } = await keepAll(b, tools, { 'day.zip': await makeZip({ 'a.wav': 'RIFF a', 'calls.csv': LIST, 'b.wav': 'RIFF b' }) });
    expect(looks).toEqual(['day.zip: recordings, columns']);
    expect(calls(b)).toEqual(['1 recording', '2 recording']);
  });

  it('asks which number is the day where a chat doesn\'t show it, and reads it as the person says', async () => {
    const { b, tools } = await filled(0);
    const unclear = { 'WhatsApp Chat - Kim.zip': await makeZip({ '_chat.txt': '[3/4/26, 10:05:00] Kim: Hello\n[4/4/26, 10:06:00] Pat: Hi\n' }) };
    const said = () => b.items().filter((i) => i.kind === 'message').map((i) => i.sentAt).sort();
    const first = await keepAll(b, tools, unclear);
    expect(first.looks).toEqual(['WhatsApp Chat - Kim.zip: whatsapp-export, is 3/4/2026 a day first?']);
    // Without an answer nothing is guessed: the file is kept as it is, and the person is told.
    expect(first.job!.results).toMatchObject([{ problem: expect.stringContaining('it can\'t be told which number is the day and which is the month, for example 3/4/2026') }]);
    expect(said()).toEqual([]);
    const second = await keepAll(b, tools, unclear, {}, { mapping: { columns: {}, options: { dateOrder: 'dmy' } }, timeZone: 'UTC' });
    expect(second.job!.results).toMatchObject([{ messages: 2 }]);
    expect(second.job!.results![0].problem).toBeUndefined();
    expect(said()).toEqual(['2026-04-03T10:05:00.000Z', '2026-04-04T10:06:00.000Z']);
    const clear = await keepAll(b, tools, { 'WhatsApp Chat with Lee.txt': '3/4/26, 10:05 - Lee: Hello\n13/4/26, 10:06 - Lee: Hi\n' });
    expect(clear.looks).toEqual(['WhatsApp Chat with Lee.txt: whatsapp-export']);
  });

  const INBOX = 'your_facebook_activity/messages/inbox/kim_1';
  const messages = (who: string, photos = ['10000000_1.jpg']) => JSON.stringify({ participants: [{ name: 'Kim' }, { name: who }], thread_path: 'inbox/kim_1', messages: [{ sender_name: 'Kim', timestamp_ms: 1772449300000, content: `For ${who}`, photos: photos.map((p) => ({ uri: `${INBOX}/photos/${p}` })) }] });
  const read = (b: Bench<MadeUpService>) => b.items().filter((i) => i.kind !== 'file').map((i) => `${i.account}: ${i.text}, ${i.files.filter((f) => f.role === 'attachment').map((f) => f.sha256.slice(0, 6)).join(' ') || '-'}`).sort();
  const print = (s: string) => sha256(s).slice(0, 6);
  const person = (name: string) => ({ account: name.slice(0, 3) });

  it('joins the parts of each person\'s export, when two people\'s came together', async () => {
    const { b, tools } = await filled(0);
    const part = async (name: string, data: string) => makeZip({ [`${INBOX}/${name}`]: data });
    const files = { 'pat-1.zip': await part('message_1.json', messages('Pat')), 'pat-2.zip': await part('photos/10000000_1.jpg', 'of Pat'), 'lee-1.zip': await part('message_1.json', messages('Lee')), 'lee-2.zip': await part('photos/10000000_1.jpg', 'of Lee') };
    const { job } = await keepAll(b, tools, files, {}, person);
    expect(job!.results!.filter((r) => r.problem)).toEqual([]);
    expect(read(b)).toEqual([`lee: For Lee, ${print('of Lee')}`, `pat: For Pat, ${print('of Pat')}`]);
  });
  it('never puts a chat under the account that was entered for the one beside it', async () => {
    const { b, tools } = await filled(0);
    await keepAll(b, tools, { 'WhatsApp Chat with Kim.txt': '13/2/26, 15:05 - Kim: Hello\n', 'WhatsApp Chat with Lee.txt': '14/2/26, 15:05 - Lee: Hi\n' }, {}, (n) => (n.includes('Kim') ? { account: 'pat', own: ['Pat'] } : {}));
    expect(b.items().filter((i) => i.kind === 'message').map((i) => [i.account, i.text, i.recipients!.map((r) => r.name)]).sort()).toEqual([['Upload', 'Hi', ['Upload']], ['pat', 'Hello', ['Pat']]]);
  });
  it('gives a single picture to the chat that names it, whichever account that has', async () => {
    const { b, tools } = await filled(0);
    const { job } = await keepAll(b, tools, { 'pat.json': messages('Pat', ['10000000_1.jpg']), 'lee.json': messages('Lee', ['20000000_2.jpg']), '10000000_1.jpg': 'of Pat', '20000000_2.jpg': 'of Lee' }, {}, (n) => (/json$/.test(n) ? person(n) : {}));
    expect(read(b)).toEqual([`lee: For Lee, ${print('of Lee')}`, `pat: For Pat, ${print('of Pat')}`]);
    // What was read stands beside the list, not beside a picture that happened to be the last.
    expect(job!.results!.map((r) => [r.name, r.messages])).toEqual([['pat.json', 1], ['lee.json', 1], ['10000000_1.jpg', undefined], ['20000000_2.jpg', undefined]]);
  });
  it('gives a picture that was put in under another account to nobody else, and keeps it', async () => {
    const { b, tools } = await filled(0);
    await keepAll(b, tools, { 'pat.json': messages('Pat', ['10000000_1.jpg']), 'lee.json': messages('Lee', []), '10000000_1.jpg': 'of Lee' }, {}, (n) => (/json$/.test(n) ? person(n) : { account: 'lee' }));
    expect(read(b)).toEqual(['lee: For Lee, -', 'pat: For Pat, -']);
    expect(b.items().flatMap((i) => i.files).map((f) => f.sha256)).toContain(sha256('of Lee'));
  });
  it('reads each chat with the answer that was given for its own dates', async () => {
    const { b, tools } = await filled(0);
    const order = (dateOrder: string) => ({ timeZone: 'UTC', mapping: { columns: {}, options: { dateOrder } } });
    await keepAll(b, tools, { 'WhatsApp Chat with Kim.txt': '3/4/26, 15:05 - Kim: Hello\n', 'WhatsApp Chat with Lee.txt': '3/4/26, 15:05 - Lee: Hi\n' }, {}, (n) => order(n.includes('Kim') ? 'dmy' : 'mdy'));
    expect(b.items().filter((i) => i.kind === 'message').map((i) => `${i.text} ${i.sentAt!.slice(0, 10)}`).sort()).toEqual(['Hello 2026-04-03', 'Hi 2026-03-04']);
    // Two chats with the same answer, and a document one of them names, are read in one go: the answer counts for both.
    const c = await filled(0);
    await keepAll(c.b, c.tools, { 'WhatsApp Chat with Kim.txt': '3/4/26, 15:05 - Kim: Plan.pdf (file attached)\n', 'WhatsApp Chat with Lee.txt': '3/4/26, 15:05 - Lee: Hi\n', 'Plan.pdf': 'made-up plan' }, {}, (n) => (/txt$/.test(n) ? order('dmy') : {}));
    expect(c.b.items().filter((i) => i.kind === 'message').map((i) => i.sentAt!.slice(0, 10))).toEqual(['2026-04-03', '2026-04-03']);
    expect(c.b.items().flatMap((i) => i.files).filter((f) => f.role === 'attachment').map((f) => f.name)).toEqual(['Plan.pdf']);
  });
  it('a message with two pictures that are uploaded one after the other gets both, and each file is kept', async () => {
    const { b, tools } = await filled(0);
    const list = messages('Pat', ['10000000_1.jpg', '20000000_2.jpg']);
    const uploads: Array<Record<string, string>> = [{ '10000000_1.jpg': 'one' }, { '20000000_2.jpg': 'two' }, { '10000000_1.jpg': 'one', '20000000_2.jpg': 'two' }, { '20000000_2.jpg': 'two, larger' }];
    for (const more of uploads) await keepAll(b, tools, { 'message_1.json': list, ...more });
    expect(b.items().filter((i) => i.kind !== 'file').map((i) => i.files.filter((f) => f.role === 'attachment').map((f) => f.sha256.slice(0, 6)).join(' '))).toEqual([print('one'), print('two'), `${print('one')} ${print('two')}`]);
    const kept = b.items().flatMap((i) => i.files).map((f) => f.sha256);
    expect(['one', 'two', 'two, larger'].filter((x) => !kept.includes(sha256(x)))).toEqual([]);
  });

  const chat = JSON.stringify({ participants: [{ name: 'Kim Example' }, { name: 'Pat Example' }], thread_path: 'inbox/kim_1', messages: [{ sender_name: 'Kim Example', timestamp_ms: 1772449300000, content: 'Look', photos: [{ uri: 'your_facebook_activity/messages/inbox/kim_1/photos/10000000_1.jpg' }] }] });
  it.each([
    ['an export in two packages', async () => ({ 'part 1.zip': await makeZip({ 'your_facebook_activity/messages/inbox/kim_1/photos/10000000_1.jpg': 'made-up picture' }), 'part 2.zip': await makeZip({ 'your_facebook_activity/messages/inbox/kim_1/message_1.json': chat }) })],
    ['an export as single files without their folders', async () => ({ '10000000_1.jpg': 'made-up picture', 'message_1.json': chat, 'holiday.jpg': 'another picture' })],
  ])('puts the pictures to their messages: %s', async (_name, files) => {
    const { b, tools } = await filled(0);
    const { looks, job } = await keepAll(b, tools, await files());
    expect(looks.every((l) => /: meta-export(, beside)?$/.test(l))).toBe(true);
    expect(job!.results!.some((r) => r.problem)).toBe(false);
    const [message, ...more] = b.items().filter((i) => i.kind === 'message');
    expect(more).toEqual([]);
    expect(message.files.filter((f) => f.role === 'attachment').map((f) => f.name)).toEqual(['10000000_1.jpg']);
    // Each file is kept as it came too, once.
    expect(b.items().filter((i) => i.kind === 'file').map((i) => i.title).sort()).toEqual(looks.map((l) => l.replace(/: meta-export(, beside)?$/, '')).sort());
  });

  it('a ZIP with more files than one run can look at is read in several, each message once', async () => {
    const { b, tools } = await filled(0);
    const read = b.intake.stream.bind(b.intake);
    vi.spyOn(b.intake, 'stream').mockImplementation((...a: Parameters<typeof read>) => {
      b.pass(1500);
      return read(...a);
    });
    let handedOn = 0;
    const put = b.table.put.bind(b.table);
    vi.spyOn(b.table, 'put').mockImplementation((...a: Parameters<typeof put>) => {
      if (a[0].sk.startsWith('LOOKS#')) handedOn += 1;
      return put(...a);
    });
    const { job } = await keepAll(b, tools, { 'many.zip': await makeZip(Object.fromEntries(Array.from({ length: 80 }, (_x, i) => [`${i}.csv`, `date,from,message\n2026-01-02 10:00,Kim,Message ${i}\n`]))) });
    expect(job).toMatchObject({ state: 'done', message: 'One file is in the archive, with 80 single messages.' });
    expect(handedOn).toBeGreaterThan(1);
    expect(new Set(b.items().filter((i) => i.kind === 'message').map((i) => i.text)).size).toBe(80);
    expect(b.items().filter((i) => i.kind === 'message')).toHaveLength(80);
    expect([...b.table.rows.values()].filter((r) => r.sk.startsWith('LOOKS#'))).toEqual([]);
  });

  const mbox = (n: number) => Array.from({ length: n }, (_x, i) => `From pat@example.com Mon Mar  2 10:00:00 2026\r\nFrom: Pat <pat@example.com>\r\nTo: kim@example.net\r\nSubject: S${i}\r\nDate: Mon, 2 Mar 2026 10:00:00 -0500\r\nMessage-ID: <${i}@example.com>\r\n\r\nHello ${i}\r\n\r\n`).join('');
  /** Each answer of the table, and each read of an uploaded file from its start, takes so long. */
  const slow = (b: Bench<MadeUpService>, ms: { readonly get?: number; readonly read?: number }) => {
    const [get, read] = [b.table.get.bind(b.table), b.intake.stream.bind(b.intake)];
    vi.spyOn(b.table, 'get').mockImplementation(((...a: Parameters<typeof get>) => (b.pass(ms.get ?? 0), get(...a))) as typeof get);
    vi.spyOn(b.intake, 'stream').mockImplementation((...a: Parameters<typeof read>) => (b.pass(ms.read ?? 0), read(...a)));
  };

  it('a mailbox that takes many runs goes on behind what is stored', { timeout: 60_000 }, async () => {
    const { b, tools } = await filled(0);
    // A run has 40 seconds for it. To look up all 600 again would take 63.
    slow(b, { get: 105 });
    const { job } = await keepAll(b, tools, { 'all.mbox': mbox(600) });
    expect(job).toMatchObject({ state: 'done', message: 'One file is in the archive, with 600 single messages.' });
    expect(new Set(b.items().filter((i) => i.kind === 'message').map((i) => i.sourceId)).size).toBe(600);
  });

  it('a file that five runs in a row don\'t get on with is kept whole, and the one behind it is read', { timeout: 60_000 }, async () => {
    const { b, tools } = await filled(0);
    const table = `date,from,message\n2026-01-02 10:00,Kim,The file behind it\n`;
    const many = await makeZip(Object.fromEntries(Array.from({ length: 100 }, (_x, i) => [`${i}.csv.gz`, gzipSync(table.replace('The file behind it', `Message ${i}`))])));
    const plan = await startUpload(b.deps, { form, files: [{ name: 'many.zip', size: many.length, type: '' }, { name: 'later.csv', size: table.length, type: '' }] });
    await b.intake.put(`uploads/${plan.id}/0/many.zip`, many, { type: 'x' });
    await b.intake.put(`uploads/${plan.id}/1/later.csv`, Buffer.from(table), { type: 'x' });
    for (const file of [0, 1]) await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file });
    const u = (await getUpload(b.deps, plan.id))!;
    slow(b, { read: 2000 });
    const j = await keepUpload(b.deps, u, readChoices(u, [{ n: 0, reader: 'csv' }, { n: 1, reader: 'csv' }], allReaders));
    expect(await toEnd(b, tools, j.id, 100_000)).toBe(6);
    const done = (await getJob(b.deps, j.id))!;
    expect(done.state).toBe('done');
    expect(done.results).toMatchObject([{ name: 'many.zip', problem: expect.stringContaining('"many.zip" is too much to be read here: 5 tries didn\'t get on with it.') }, { name: 'later.csv', messages: 1 }]);
    expect(done.results![1].problem).toBeUndefined();
    expect(b.items().map((i) => [i.kind, i.title ?? i.text]).sort()).toEqual([['file', 'later.csv'], ['file', 'many.zip'], ['message', 'The file behind it']]);
  });

  it('a fault of the store after runs that got no further is a fault like any other, and says nothing about the file', { timeout: 60_000 }, async () => {
    const { b, tools } = await filled(0);
    const many = await makeZip(Object.fromEntries(Array.from({ length: 100 }, (_x, i) => [`${i}.csv.gz`, gzipSync(`date,from,message\n2026-01-02 10:00,Kim,Message ${i}\n`)])));
    const plan = await startUpload(b.deps, { form, files: [{ name: 'many.zip', size: many.length, type: '' }] });
    await b.intake.put(`uploads/${plan.id}/0/many.zip`, many, { type: 'x' });
    await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file: 0 });
    const u = (await getUpload(b.deps, plan.id))!;
    const read = b.intake.stream.bind(b.intake);
    const at = { ms: 2000, down: false };
    vi.spyOn(b.intake, 'stream').mockImplementation(async (...a: Parameters<typeof read>) => {
      b.pass(at.ms);
      if (at.down) throw Object.assign(new Error('made-up outage'), { $metadata: { httpStatusCode: 503 } });
      return read(...a);
    });
    const j = await keepUpload(b.deps, u, readChoices(u, [{ n: 0, reader: 'csv' }], allReaders));
    const run = async () => {
      const state = await runJob(b.deps, tools, j.id, 100_000);
      b.pass(180_000);
      return state;
    };
    expect([await run(), await run()]).toEqual(['more', 'more']);
    at.down = true;
    expect([await run(), await run()]).toEqual(['more', 'more']);
    expect(await getJob(b.deps, j.id)).toMatchObject({ state: 'working', tries: 2, faults: 2 });
    Object.assign(at, { ms: 1, down: false });
    expect(await run()).toBe('done');
    expect((await getJob(b.deps, j.id))!.results).toMatchObject([{ name: 'many.zip', messages: 100 }]);
  });

  it('faults count only as long as no run gets on', { timeout: 60_000 }, async () => {
    const { b, tools } = await filled(0);
    const table = `date,from,message\n${Array.from({ length: 200 }, (_x, i) => `2026-01-02 10:00,Kim,Message ${i}\n`).join('')}`;
    const plan = await startUpload(b.deps, { form, files: [{ name: 'long.csv', size: table.length, type: '' }] });
    await b.intake.put(`uploads/${plan.id}/0/long.csv`, Buffer.from(table), { type: 'x' });
    await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file: 0 });
    const j = await keepUpload(b.deps, (await getUpload(b.deps, plan.id))!, readChoices((await getUpload(b.deps, plan.id))!, [{ n: 0, reader: 'csv' }], allReaders));
    const [put, read] = [b.archive.put.bind(b.archive), b.intake.stream.bind(b.intake)];
    vi.spyOn(b.archive, 'put').mockImplementation((...a) => (b.pass(500), put(...a)));
    const at = { down: false };
    vi.spyOn(b.intake, 'stream').mockImplementation(async (...a: Parameters<typeof read>) => {
      if (at.down) throw Object.assign(new Error('made-up outage'), { $metadata: { httpStatusCode: 503 } });
      return read(...a);
    });
    // Two faults, then a run that gets on, again and again: never three without one.
    const states: string[] = [];
    for (let i = 0; i < 9; i++) {
      at.down = i % 3 !== 2;
      states.push(await runJob(b.deps, tools, j.id, 70_000));
      b.pass(180_000);
    }
    expect(new Set(states)).toEqual(new Set(['more']));
    expect((await getJob(b.deps, j.id))!.faults ?? 0).toBe(0);
    at.down = false;
    expect(await toEnd(b, tools, j.id, 100_000_000)).toBe(1);
    expect((await getJob(b.deps, j.id))!.results).toMatchObject([{ messages: 200 }]);
  });

  it('a fault at each of many files is no reason to end, when the one before it was stored in the same run', async () => {
    const { b, tools } = await filled(0);
    const names = Array.from({ length: 6 }, (_x, i) => `${i}.csv`);
    const plan = await startUpload(b.deps, { form, files: names.map((name) => ({ name, size: 60, type: '' })) });
    for (const [file, name] of names.entries()) {
      await b.intake.put(`uploads/${plan.id}/${file}/${name}`, Buffer.from(`date,from,message\n2026-01-02 10:00,Kim,Message number ${file}\n`.padEnd(60)), { type: 'x' });
      await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file });
    }
    const u = (await getUpload(b.deps, plan.id))!;
    const j = await keepUpload(b.deps, u, readChoices(u, names.map((_x, n) => ({ n, reader: 'csv' })), allReaders));
    const read = b.intake.stream.bind(b.intake);
    const had = new Set<string>();
    vi.spyOn(b.intake, 'stream').mockImplementation(async (...a: Parameters<typeof read>) => {
      if (had.has(a[0])) return read(...a);
      had.add(a[0]);
      throw Object.assign(new Error('made-up outage'), { $metadata: { httpStatusCode: 503 } });
    });
    expect(await toEnd(b, tools, j.id, 100_000)).toBe(7);
    expect(await getJob(b.deps, j.id)).toMatchObject({ state: 'done' });
    expect((await getJob(b.deps, j.id))!.results!.map((r) => r.messages)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  const callList = (n: number) => `callid,start,caller,called,duration,file\n${Array.from({ length: n }, (_x, i) => `q${i},2026-03-02 10:00:00,5555550100,5555550101,60,q-${i}.wav\n`).join('')}`;
  const contacts = (n: number) => `Contact ID,Contact Type,Calling Number,Called Number,Date,Time,Time Zone,Call Duration\n${Array.from({ length: n }, (_x, i) => `${700000 + i},CALL,5555550100,5555550101,04/03/2026,10:00:00,America/New_York,60\n`).join('')}`;
  const details = (id: string) => `<?xml version="1.0"?><verbacdr><id>${id}</id><start_time>2026-03-04 10:00:00</start_time><end_time>2026-03-04 10:01:00</end_time><modality_id>voice</modality_id></verbacdr>`;
  it.each([
    ['recordings', { 'a.csv': callList(100) }, 100],
    ['calabrio', { 'a.csv': contacts(100) }, 100],
    ['verint-verba', Object.fromEntries(Array.from({ length: 40 }, (_x, i) => [`${i}.xml`, details(`v${i}`)])), 40],
  ] as const)('a list whose recordings lack says how many calls it holds, in however many runs it is read, and also the second time (%s)', { timeout: 60_000 }, async (reader, files, n) => {
    const { b, tools } = await filled(0);
    const names = Object.keys(files);
    const data = files as Readonly<Record<string, string>>;
    const put = b.archive.put.bind(b.archive);
    let ms = 300;
    vi.spyOn(b.archive, 'put').mockImplementation((...a) => (b.pass(ms), put(...a)));
    const once = async () => {
      const plan = await startUpload(b.deps, { form, files: names.map((name) => ({ name, size: data[name].length, type: '' })) });
      for (const [file, name] of names.entries()) {
        await b.intake.put(`uploads/${plan.id}/${file}/${name}`, Buffer.from(data[name]), { type: 'x' });
        await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file });
      }
      const u = (await getUpload(b.deps, plan.id))!;
      const j = await keepUpload(b.deps, u, readChoices(u, names.map((_x, i) => ({ n: i, reader })), allReaders));
      const runs = await toEnd(b, tools, j.id, 80_000);
      return { runs, last: (await getJob(b.deps, j.id))!.results!.at(-1)! };
    };
    const first = await once();
    expect(first.runs).toBeGreaterThan(1);
    expect(b.items().filter((i) => i.kind === 'call')).toHaveLength(n);
    expect(first.last).toMatchObject({ messages: n });
    expect(first.last.problem).toBeUndefined();
    ms = 0;
    // How often the work has to wait for the table: questions that are on their way together count once.
    let [rounds, open] = [0, 0];
    const get = b.table.get.bind(b.table);
    vi.spyOn(b.table, 'get').mockImplementation((async (pk: string, sk: string) => {
      if (!pk.startsWith('SRC#') || sk !== 'HEAD') return get(pk, sk);
      if (open++ === 0) rounds += 1;
      await new Promise((r) => setTimeout(r, 1));
      open -= 1;
      return get(pk, sk);
    }) as typeof get);
    const again = await once();
    expect(rounds).toBeLessThan(n / 5);
    expect(again.last).toMatchObject({ messages: n });
    expect(again.last.problem).toBeUndefined();
    expect(b.items().filter((i) => i.kind === 'call')).toHaveLength(n);
  });

  it('words of a call of Verba that come after it are kept beside it', async () => {
    const { b, tools } = await filled(0);
    const words = JSON.stringify({ provider: 'example', language: 'en-US', words: [{ word: 'Good', speaker: 'Pat', time: 0.1 }, { word: 'morning.', speaker: 'Pat', time: 0.4 }] });
    for (const files of [{ 'c1.xml': details('v1'), 'c1.wav': 'RIFF 1' }, { 'c1.xml': details('v1'), 'c1.vtr': gzipSync(words) }]) {
      const all = Object.entries(files);
      const plan = await startUpload(b.deps, { form, files: all.map(([name, data]) => ({ name, size: data.length, type: '' })) });
      for (const [file, [name, data]] of all.entries()) {
        await b.intake.put(`uploads/${plan.id}/${file}/${name}`, Buffer.from(data as never), { type: 'x' });
        await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file });
      }
      const u = (await getUpload(b.deps, plan.id))!;
      await toEnd(b, tools, (await keepUpload(b.deps, u, readChoices(u, all.map((_x, n) => ({ n, reader: 'verint-verba' })), allReaders))).id, 100_000);
    }
    const got = b.items().filter((i) => i.sourceId === 'v1' || i.extra?.withoutCallDetails).map((i) => [i.kind, i.versionNumber, i.text]);
    expect(got).toEqual([['recording', 1, undefined], ['file', 1, 'Pat: Good morning.']]);
  });

  it('a file on which five runs in a row broke off is kept whole, and the one behind it is read', async () => {
    const { b, tools } = await filled(0);
    const table = `date,from,message\n2026-01-02 10:00,Kim,The file behind it\n`;
    const plan = await startUpload(b.deps, { form, files: ['heavy.csv', 'later.csv'].map((name) => ({ name, size: table.length, type: '' })) });
    for (const [file, name] of ['heavy.csv', 'later.csv'].entries()) {
      await b.intake.put(`uploads/${plan.id}/${file}/${name}`, Buffer.from(table), { type: 'x' });
      await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file });
    }
    const u = (await getUpload(b.deps, plan.id))!;
    const j = await keepUpload(b.deps, u, readChoices(u, [{ n: 0, reader: 'csv' }, { n: 1, reader: 'csv' }], allReaders));
    // A run that is cut off writes nothing down but that it began.
    await b.table.change('JOBS', j.id, { set: { state: 'working', tries: 5 } });
    expect(await toEnd(b, tools, j.id, 100_000)).toBe(1);
    expect((await getJob(b.deps, j.id))!.results).toMatchObject([{ name: 'heavy.csv', problem: expect.stringContaining('5 tries didn\'t get on with it') }, { name: 'later.csv', messages: 1 }]);
  });

  it('that is started again for somebody else reads every file for them, also those that were stored before', { timeout: 60_000 }, async () => {
    const { b } = await filled(0);
    const data = await makeZip(Object.fromEntries(Array.from({ length: 40 }, (_x, i) => [`${i}.csv`, `date,from,message\n2026-01-02 10:00,Kim,Message ${i}\n`])));
    const plan = await startUpload(b.deps, { form, files: [{ name: 'many.zip', size: data.length, type: '' }] });
    await b.intake.put(`uploads/${plan.id}/0/many.zip`, data, { type: 'x' });
    await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file: 0 });
    const u = (await getUpload(b.deps, plan.id))!;
    const of = (account: string) => b.items().filter((i) => i.kind === 'message' && i.account === account).length;
    const read = (account: string, inTime: () => boolean) => keepFile(b.deps, all, allReaders, u, 0, { n: 0, reader: 'csv', account }, inTime);
    expect(await read('pat', () => of('pat') < 25)).toMatchObject({ unfinished: 'moved', messages: 25 });
    expect(await read('kim', () => true)).toMatchObject({ messages: 40 });
    expect([of('pat'), of('kim')]).toEqual([25, 40]);
  });

  it('gives the sound beside the details of Verba to the reader of Verba', async () => {
    const { b, tools } = await filled(0);
    const { looks } = await keepAll(b, tools, { 'c1.wav': 'RIFF c1', 'c1.xml': fixture('connectors/verint-verba', 'call.xml') });
    expect(looks).toEqual(['c1.wav: verint-verba, beside', 'c1.xml: verint-verba']);
    expect(b.items().filter((i) => i.kind !== 'file')).toMatchObject([{ kind: 'recording', title: 'Outgoing call, 1:11, ended by the called person' }]);
  });

  it('only the day a person entered is shown, in every time zone, and a file without a day has no date', async () => {
    const { b, tools, searcher } = await filled(0);
    await changeSettings(b.deps, { timeZone: 'Pacific/Auckland' });
    await keepAll(b, tools, { 'letter.txt': 'hello' }, { date: '2026-03-02' });
    await keepAll(b, tools, { 'other.txt': 'good day' });
    const [letter, other] = ['letter.txt', 'other.txt'].map((t) => b.items().find((i) => i.title === t)!);
    expect(letter).toMatchObject({ onDay: '2026-03-02', sentAtKnown: true, sentAt: '2026-03-01T23:00:00.000Z' });
    expect(other).toMatchObject({ sentAtKnown: false });
    expect(other.onDay).toBeUndefined();
    while ((await runIndexer(b.deps, 5 * 60_000)).state === 'more');
    expect((await searcher.search({ q: 'hello' })).items[0]).toMatchObject({ onDay: '2026-03-02' });
    expect((await searcher.search({ q: 'good' })).items[0]).toMatchObject({ onDay: undefined, sentAtKnown: false });
  });

  it('"With whom" is told and found, and is neither the account nor a recipient', async () => {
    const { b, tools, searcher } = await filled(0);
    await keepAll(b, tools, { 'chat.csv': 'date,from,message\n2026-01-02 10:00,Lee,See you at the harbour\n' }, { who: 'Kim Example' });
    expect(b.items().map((i) => [i.kind, i.account, i.recipients?.length ?? 0, i.extra?.who]).sort()).toEqual([['file', 'Upload', 0, 'Kim Example'], ['message', 'Upload', 0, 'Kim Example']]);
    while ((await runIndexer(b.deps, 5 * 60_000)).state === 'more');
    expect((await searcher.search({ person: 'Kim Example' })).total).toBe(2);
  });

  it('a recording without call details is not offered, and has a date only when the person entered one', async () => {
    const { b, tools } = await filled(0);
    expect((await keepAll(b, tools, { 'call.wav': 'RIFF alone', 'calls.zip': await makeZip({ 'a.wav': 'RIFF a', 'b.wav': 'RIFF b' }) })).looks).toEqual(['call.wav: -', 'calls.zip: -']);
    expect(calls(b)).toEqual([]);
    // One of the two stands in no line of the list.
    const list = LIST.split('\n').slice(0, 2).join('\n');
    await keepAll(b, tools, { 'calls.csv': list, 'a.wav': 'RIFF a', 'left.wav': 'RIFF left' }, { date: '2026-03-04' });
    await keepAll(b, tools, { 'calls.csv': list, 'a.wav': 'RIFF a', 'more.wav': 'RIFF more' });
    const alone = b.items().filter((i) => i.extra?.withoutCallDetails);
    expect(alone.find((i) => i.title === 'left.wav')).toMatchObject({ onDay: '2026-03-04', sentAtKnown: true });
    expect(alone.find((i) => i.title === 'more.wav')).toMatchObject({ sentAtKnown: false });
    expect(b.items().find((i) => i.sourceId === '1' && i.kind === 'recording')!.onDay).toBeUndefined();
  });

  it('asks about a table with headings nobody knows, and leaves one it knows and one that is no table alone', async () => {
    const { b, tools } = await filled(0);
    const odd = 'Zeitpunkt,Wer,Was\n2026-01-02 10:00,Lee,Hallo\n';
    expect((await keepAll(b, tools, { 'odd.csv': odd, 'chat.csv': 'date,from,message\n2026-01-02 10:00,Lee,Hi\n', 'letter.txt': 'Dear Lee,\nhow are you?' })).looks).toEqual(['odd.csv: csv, columns, unsure', 'chat.csv: csv, columns', 'letter.txt: -']);
    // Beside sound it is a list of calls.
    expect((await keepAll(b, tools, { 'odd.csv': odd, 'a.wav': 'RIFF a' })).looks).toEqual(['odd.csv: recordings, columns, unsure', 'a.wav: recordings, beside']);
  });

  it('gives a new address for a file that goes in one piece', async () => {
    const { b } = await filled(0);
    const plan = await startUpload(b.deps, { form, files: [{ name: 'a.txt', size: 5, type: 'text/plain' }] });
    const u = (await getUpload(b.deps, plan.id))!;
    expect(await partLinks(b.deps, u, { file: 0, parts: [1] })).toEqual([{ part: 1, ...plan.files[0].put }]);
    await expect(partLinks(b.deps, u, { file: 0, parts: [2] })).rejects.toThrow('parts of a large file');
  });

  it('counts in words a person would use', async () => {
    const { b, tools } = await filled(0);
    const table = (n: number) => `date,from,message\n${Array.from({ length: n }, (_x, i) => `2026-01-02 10:00:00,Kim,Message ${n} ${i}`).join('\n')}\n`;
    expect((await keepAll(b, tools, { 'one.csv': table(1) })).job!.message).toBe('One file is in the archive, with 1 single message.');
    expect((await keepAll(b, tools, { 'many.csv': table(1200) })).job!.message).toBe('One file is in the archive, with 1,200 single messages.');
  });

  it('takes 500 files with long names: no row of the table gets larger than the table allows', async () => {
    const { b } = await filled(0);
    const long = (n: number) => `${String(n).padStart(3, '0')} ${'Aufnahme der Besprechung über Zürich ✓ '.repeat(8)}`.slice(0, 296) + '.wav';
    const plan = await startUpload(b.deps, { form, files: Array.from({ length: 500 }, (_x, n) => ({ name: long(n), size: 40 * 1024 * 1024, type: 'audio/wav' })) });
    const rows = [...b.table.rows.values()].filter((r) => r.pk === `UP#${plan.id}`);
    // DynamoDB takes 400 KB a row.
    expect(Math.max(...rows.map((r) => Buffer.byteLength(JSON.stringify(r))))).toBeLessThan(300_000);
    const u = (await getUpload(b.deps, plan.id))!;
    expect(u.files.map((x) => x.n)).toEqual(Array.from({ length: 500 }, (_x, n) => n));
    expect(u.files[499]).toMatchObject({ name: long(499), size: 40 * 1024 * 1024, partSize: 16 * 1024 * 1024 });
    expect(plan.files).toHaveLength(500);
    await dropUpload(b.deps, u);
    expect([...b.table.rows.values()].filter((r) => r.pk === `UP#${plan.id}`)).toEqual([]);
  });

  it('can be kept again after the work on it failed, and not while it runs', async () => {
    const { b, tools } = await filled(0);
    const plan = await startUpload(b.deps, { form, files: [{ name: 'a.txt', size: 5, type: 'text/plain' }] });
    await b.intake.put(`uploads/${plan.id}/0/a.txt`, Buffer.from('hello'), { type: 'text/plain' });
    await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file: 0 });
    const first = await keepUpload(b.deps, (await getUpload(b.deps, plan.id))!, []);
    // While the work waits or runs: no second start, and nothing is thrown away.
    await expect(keepUpload(b.deps, (await getUpload(b.deps, plan.id))!, [])).rejects.toThrow('being kept already');
    await expect(dropUpload(b.deps, (await getUpload(b.deps, plan.id))!)).rejects.toThrow('being kept already');
    const busy = (await getUpload(b.deps, plan.id))!;
    expect(() => readChoices(busy, [], allReaders)).toThrow('being kept already');
    // The store is down for as long as the work tries.
    const put = vi.spyOn(b.archive, 'put').mockRejectedValue(Object.assign(new Error('down'), { name: 'ServiceUnavailable', $metadata: {} }));
    await toEnd(b, tools, first.id, 100_000);
    expect((await getJob(b.deps, first.id))!.state).toBe('failed');
    put.mockRestore();
    // Now the person may try again, with the same upload.
    const u = (await getUpload(b.deps, plan.id))!;
    expect(u).toMatchObject({ failedJob: first.id });
    expect(u.job).toBeUndefined();
    const second = await keepUpload(b.deps, u, readChoices(u, [], allReaders));
    expect(second.id).not.toBe(first.id);
    await toEnd(b, tools, second.id, 100_000);
    expect(await getJob(b.deps, second.id)).toMatchObject({ state: 'done' });
    expect(b.items().map((i) => i.title)).toEqual(['a.txt']);
    expect(await getUpload(b.deps, plan.id)).toBeUndefined();
  });

  it('the same file again is known, with another note it is a new version', async () => {
    const { b } = await filled(0);
    const send = async (note?: string) => {
      const plan = await startUpload(b.deps, { form: { ...form, note }, files: [{ name: 'a.txt', size: 5, type: 'text/plain' }] });
      await b.intake.put(`uploads/${plan.id}/0/a.txt`, Buffer.from('hello'), { type: 'text/plain' });
      await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file: 0 });
      return keepFile(b.deps, all, allReaders, (await getUpload(b.deps, plan.id))!, 0, undefined, () => true);
    };
    const first = await send();
    expect(first.known).toBe(false);
    expect(await send()).toMatchObject({ item: first.item, known: true });
    const other = await send('with a note');
    expect(other.known).toBe(false);
    expect(b.items().map((i) => i.versionNumber).sort()).toEqual([1, 2]);
  });

  it('refuses what is empty, too large, not whole or not in the list', async () => {
    const { b } = await filled(0);
    const start = (size: number) => startUpload(b.deps, { form, files: [{ name: 'a.txt', size, type: '' }] });
    await expect(start(0)).rejects.toThrow('empty');
    await expect(start(5 * 1024 ** 3 + 1)).rejects.toThrow('5 GB');
    expect((await start(5 * 1024 ** 3)).files[0].parts).toBeDefined();
    const plan = await start(5);
    const u = (await getUpload(b.deps, plan.id))!;
    await expect(finishFile(b.deps, u, { file: 0 })).rejects.toThrow('arrive whole');
    await expect(finishFile(b.deps, u, { file: 7 })).rejects.toThrow('no such file');
    expect(() => readChoices(u, [], allReaders)).toThrow('Not everything');
  });
});

describe('phones and computers', () => {
  const phone = async () => {
    const { b, tools } = await filled(0);
    const { device } = await addDevice(b.deps, all, { type: 'android', name: 'My phone' });
    return { b, tools, device, d: async () => (await getDevice(b.deps, device.id))! };
  };
  const text = (id: string, from: string, more: object = {}) => ({ id, account: '+15555550100', from: { address: from }, to: [{ address: '+15555550100' }], direction: 'in', sentAt: '2026-02-05T10:00:00Z', text: 'Hello', conversation: { id: 'c1' }, ...more });

  it('signs a request the way the steps of the connection say, with their check value', () => {
    expect(signBody('made-up-key', 1767225600, '{"id":"1"}')).toBe('sha256=9b786f7cbc6efa9a0bcecc2d12b0b6daf8dc1c2be93f5364ac4bfd3c1f28877d');
    expect(signDevice('made-up-key', 1767225600, 'post', '/device/v1/items', '{"items":[]}')).toBe('sha256=74d4502dd59eed1873d484ceaeaaa745a7046d7221676de8a5963aa2a4519016');
  });

  it('an address that nobody has is refused before any key is read', async () => {
    const { b } = await phone();
    const read: string[] = [];
    const deps = { ...b.deps, secrets: { get: async (n: string) => (read.push(n), b.secrets.get(n)), set: (n: string, v: Record<string, string>) => b.secrets.set(n, v), remove: (n: string) => b.secrets.remove(n) } };
    const headers = { 'x-archive-device': 'aaaaaaaaaaaa', 'x-archive-time': String(Math.floor(b.deps.now().getTime() / 1000)), 'x-archive-signature': `sha256=${'0'.repeat(64)}` };
    await expect(signedDevice(deps, { method: 'POST', headers, body: Buffer.from('{}') }, '/device/v1/items')).rejects.toMatchObject({ kind: 'signature' });
    await expect(signedDevice(deps, { method: 'POST', headers: { ...headers, 'x-archive-device': '../../connection/x' }, body: Buffer.from('{}') }, '/device/v1/items')).rejects.toMatchObject({ kind: 'signature' });
    expect((await takeHook(deps, b.services, 'aaaaaaaaaa', { method: 'POST', path: '', query: {}, headers, body: Buffer.from('{}') })).status).toBe(404);
    expect(read).toEqual([]);
  });

  it('a signature counts for one address, one body and a short time', async () => {
    const { b, device } = await phone();
    const key = b.secrets.all.get(`device/${device.id}`)!.key;
    const request = (time: number, path: string, body: string, signed = path) => ({ method: 'POST', path, query: {}, headers: { 'x-archive-device': device.id, 'x-archive-time': String(time), 'x-archive-signature': signDevice(key, time, 'POST', signed, '{}') }, body: Buffer.from(body) });
    const now = Math.floor(b.deps.now().getTime() / 1000);
    const ask = (r: ReturnType<typeof request>) => signedDevice(b.deps, r, r.path);
    expect((await ask(request(now, '/device/v1/items', '{}'))).id).toBe(device.id);
    expect((await ask(request(now - 590, '/device/v1/items', '{}'))).id).toBe(device.id);
    await expect(ask(request(now - 700, '/device/v1/items', '{}'))).rejects.toThrow();
    await expect(ask(request(now + 700, '/device/v1/items', '{}'))).rejects.toThrow();
    await expect(ask(request(now, '/device/v1/items', '{ }'))).rejects.toThrow();
    await expect(ask(request(now, '/device/v1/report', '{}', '/device/v1/items'))).rejects.toThrow();
  });

  it('leaves out a person, but keeps a group with others', async () => {
    const { b, d } = await phone();
    await takeReport(b.deps, all, await d(), { leftOut: [{ number: '+15555550122', since: '2026-02-01T00:00:00Z' }] });
    const r = await takeItems(b.deps, all, await d(), [text('a', '(555) 555-0122'), text('b', '+15555550122', { to: [{ address: '+15555550100' }, { address: '+15555550133' }] }), text('c', '+15555550133')]);
    expect(r.map((x) => x.result)).toEqual(['left-out', 'stored', 'stored']);
    expect(b.everythingWritten()).not.toContain('"a"');
  });

  it('the newest word about a number counts, and each change is an item of the archive', async () => {
    const { b, d } = await phone();
    const entry = all.get('android-messages')!;
    const set = async (out: boolean, at: string) => setLeftOut(b.deps, entry, await d(), { number: '+15555550122', out, at });
    await set(true, '2026-02-01T00:00:00.000Z');
    await set(false, '2026-02-03T00:00:00.000Z');
    await set(true, '2026-02-02T00:00:00.000Z'); // an old report that comes late
    expect(await leftOutOf(b.deps, (await d()).id)).toEqual([]);
    expect(b.items().map((i) => i.title).sort()).toEqual(['Messages with +15555550122 are archived again from now on', 'Messages with +15555550122 are left out from now on']);
  });

  it('Test names the day of the last sign of life where the owner is, not in UTC', async () => {
    const { b, device, d } = await phone();
    const test = () => connectionRoutes(b.deps, all)['POST /api/connections/:id/test']({ params: { id: device.connection }, query: new URLSearchParams(), input: {} } as unknown as Call) as Promise<{ ok: boolean; message: string }>;
    expect(await test()).toEqual({ ok: false, message: 'It hasn\'t reported yet. Scan the code, or paste the line.' });
    await takeReport(b.deps, all, await d(), { version: '1.0.0' });
    expect(await test()).toMatchObject({ ok: true });
    const seen = new Date((await d()).seenAt!);
    b.pass(48 * HOUR);
    const said: string[] = [];
    for (const timeZone of ['Pacific/Kiritimati', 'Etc/GMT+12']) {
      await changeSettings(b.deps, { timeZone });
      const { ok, message } = await test();
      expect(ok).toBe(false);
      expect(message).toContain(`on ${new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone }).format(seen)}. Is it switched on`);
      said.push(message);
    }
    // 26 hours lie between the two, so it is never the same day.
    expect(said[0]).not.toBe(said[1]);
  });

  it('one that is silent for a day is told once, and when it is back', async () => {
    const { b, d } = await phone();
    expect(await checkSilentDevices(b.deps), 'one that was never connected isn\'t silent').toBe(0);
    await takeReport(b.deps, all, await d(), { version: '1.0.0' });
    b.pass(23.9 * HOUR);
    expect(await checkSilentDevices(b.deps)).toBe(0);
    b.pass(0.2 * HOUR);
    expect(await checkSilentDevices(b.deps)).toBe(1);
    b.pass(48 * HOUR);
    expect(await checkSilentDevices(b.deps)).toBe(0);
    expect(b.mails.map((m) => m.subject)).toEqual(['Archive Suite: nothing from My phone for a day']);
    await takeReport(b.deps, all, await d(), { version: '1.0.0' });
    expect(b.mails[1].subject).toBe('Archive Suite: My phone is back');
  });

  it('a file whose bytes are other than its name says is not kept', async () => {
    const { b, d } = await phone();
    const hash = sha256(Buffer.from('the right picture'));
    await b.intake.put(`device/${(await d()).id}/${hash}`, Buffer.from('another picture'), { type: 'image/png' });
    const r = await takeItems(b.deps, all, await d(), [text('a', '+15555550111', { files: [{ name: 'p.png', type: 'image/png', sha256: hash }] })]);
    expect(r[0]).toMatchObject({ result: 'files-missing', missing: [hash] });
    expect(b.items()).toHaveLength(0);
    // The damaged upload is gone, so the phone is given a new address for it and isn't told "have" for ever.
    const asked = await askForFiles(b.deps, await d(), [{ sha256: hash, size: Buffer.byteLength('another picture') }]);
    expect(asked[0]).toMatchObject({ have: false, url: expect.any(String) });
  });

  it('takes a number written in another way for the same one, and keeps one row for it', async () => {
    const { b, d } = await phone();
    const entry = all.get('android-messages')!;
    const set = async (number: string, out: boolean, at: string) => setLeftOut(b.deps, entry, await d(), { number, out, at });
    await set('(555) 555-0122', true, '2026-02-01T00:00:00.000Z');
    await set('+1 555 555 0122', false, '2026-02-03T00:00:00.000Z');
    expect((await deviceSettings(b.deps, await d())).leftOut).toEqual([]);
    await set('5555550122', true, '2026-02-04T00:00:00.000Z');
    expect((await leftOutOf(b.deps, (await d()).id)).map((l) => l.number)).toEqual(['(555) 555-0122']);
    expect([...b.table.rows.values()].filter((r) => r.sk.startsWith('LEFT#'))).toHaveLength(1);
  });

  it('a file that several messages of one request share is there for each of them', async () => {
    const { b, d } = await phone();
    const picture = Buffer.from('one picture for six people');
    const hash = sha256(picture);
    const key = `device/${(await d()).id}/${hash}`;
    await b.intake.put(key, picture, { type: 'image/png' });
    const file = { files: [{ name: 'p.png', type: 'image/png', sha256: hash }] };
    const r = await takeItems(b.deps, all, await d(), [text('a', '+15555550111', file), text('b', '+15555550112', file), text('c', '+15555550113', file)]);
    expect(r.map((x) => x.result)).toEqual(['stored', 'stored', 'stored']);
    expect(b.items().map((i) => i.files.map((f) => f.name))).toEqual([['message.json', 'p.png'], ['message.json', 'p.png'], ['message.json', 'p.png']]);
    expect(await b.intake.head(key), 'the upload is taken away when the whole request is through').toBeUndefined();
  });

  it('says that a message is known before any file of it is uploaded', async () => {
    const { b, d } = await phone();
    const picture = Buffer.from('a large film');
    const hash = sha256(picture);
    const item = text('a', '+15555550111', { files: [{ name: 'film.mp4', type: 'video/mp4', sha256: hash }] });
    expect((await takeItems(b.deps, all, await d(), [item]))[0]).toMatchObject({ result: 'files-missing', missing: [hash] });
    await b.intake.put(`device/${(await d()).id}/${hash}`, picture, { type: 'video/mp4' });
    expect((await takeItems(b.deps, all, await d(), [item]))[0].result).toBe('stored');
    // A new scan on the device: nothing is uploaded, and the answer is "known" all the same.
    expect((await takeItems(b.deps, all, await d(), [item]))[0]).toEqual({ id: 'a', result: 'known' });
  });

  it('leaves a message with large files to the worker and answers "later", then "known"', async () => {
    const { b, d } = await phone();
    const film = Buffer.alloc(AT_THE_DOOR + 1, 7);
    const hash = sha256(film);
    const key = `device/${(await d()).id}/${hash}`;
    await b.intake.put(key, film, { type: 'video/mp4' });
    const item = text('a', '+15555550111', { files: [{ name: 'film.mp4', type: 'video/mp4', sha256: hash }] });
    b.started.length = 0;
    const read = vi.spyOn(b.intake, 'stream');
    expect(await takeItems(b.deps, all, await d(), [item, text('b', '+15555550112')])).toEqual([{ id: 'a', result: 'later' }, { id: 'b', result: 'stored' }]);
    expect(read, 'the door reads no byte of the large file').not.toHaveBeenCalled();
    expect(b.started).toContainEqual({ do: 'device', device: (await d()).id });
    expect(b.items().map((i) => i.sourceId)).toEqual(['b']);
    expect(await takeWaitingItems(b.deps, all, (await d()).id, 10 * 60_000)).toEqual({ stored: 1, more: false });
    expect(b.items().find((i) => i.sourceId === 'a')!.files.map((f) => [f.name, f.size])).toEqual([['message.json', expect.any(Number)], ['film.mp4', film.length]]);
    expect(await b.intake.head(key)).toBeUndefined();
    expect([...b.intake.all.keys()].filter((k) => k.includes('/items/'))).toEqual([]);
    expect((await takeItems(b.deps, all, await d(), [item]))[0]).toEqual({ id: 'a', result: 'known' });
    read.mockRestore();
  });

  it('the worker removes a large file that arrived damaged, and the device is asked for it again', async () => {
    const { b, d } = await phone();
    const hash = sha256(Buffer.alloc(AT_THE_DOOR + 1, 7));
    const key = `device/${(await d()).id}/${hash}`;
    await b.intake.put(key, Buffer.alloc(AT_THE_DOOR + 1, 8), { type: 'video/mp4' });
    const item = text('a', '+15555550111', { files: [{ name: 'film.mp4', type: 'video/mp4', sha256: hash }] });
    expect((await takeItems(b.deps, all, await d(), [item]))[0].result).toBe('later');
    expect(await takeWaitingItems(b.deps, all, (await d()).id, 10 * 60_000)).toEqual({ stored: 0, more: false });
    expect(await b.intake.head(key)).toBeUndefined();
    expect((await takeItems(b.deps, all, await d(), [item]))[0]).toMatchObject({ result: 'files-missing', missing: [hash] });
    expect(b.items()).toHaveLength(0);
  });

  it('begins nothing more of a request when the time of the door is nearly over', async () => {
    const { b, d } = await phone();
    // Every file written costs five seconds here: two for each message.
    const write = b.archive.put.bind(b.archive);
    vi.spyOn(b.archive, 'put').mockImplementation((...a: Parameters<typeof write>) => (b.pass(5000), write(...a)));
    const r = await takeItems(b.deps, all, await d(), ['a', 'b', 'c', 'd'].map((id, n) => text(id, `+1555555011${n}`)));
    expect(r.map((x) => x.result)).toEqual(['stored', 'stored', 'later', 'later']);
    vi.restoreAllMocks();
    expect((await takeItems(b.deps, all, await d(), ['c', 'd'].map((id, n) => text(id, `+1555555011${n + 2}`)))).map((x) => x.result)).toEqual(['stored', 'stored']);
  });

  it('one message the archive stumbles over doesn\'t hold up the others', async () => {
    const { b, d } = await phone();
    const write = b.archive.put.bind(b.archive);
    vi.spyOn(b.archive, 'put').mockImplementation(async (...a: Parameters<typeof write>) => {
      if (a[1] instanceof Uint8Array && Buffer.from(a[1]).includes('stumble')) throw new Error('made-up fault');
      return write(...a);
    });
    const r = await takeItems(b.deps, all, await d(), [text('a', '+15555550111'), text('b', '+15555550112', { text: 'stumble' }), text('c', '+15555550113')]);
    expect(r.map((x) => x.result)).toEqual(['stored', 'failed', 'stored']);
    expect(r[1].message).toContain('Send it again later');
    expect(b.logs.join()).toContain('device-item-error');
    expect(b.logs.join()).not.toContain('made-up fault');
    vi.restoreAllMocks();
    expect((await takeItems(b.deps, all, await d(), [text('b', '+15555550112', { text: 'stumble' })]))[0].result).toBe('stored');
  });

  it('a new phone or computer starts with the numbers left out on the others, a browser doesn\'t', async () => {
    const { b, d } = await phone();
    await takeReport(b.deps, all, await d(), { leftOut: [{ number: '+15555550122', name: 'Robin', since: '2026-02-01T00:00:00Z' }] });
    const { device: computer } = await addDevice(b.deps, all, { type: 'iphone', name: 'My computer' });
    expect(await leftOutOf(b.deps, computer.id)).toEqual([{ number: '+15555550122', name: 'Robin', since: '2026-02-01T00:00:00.000Z' }]);
    // The first thing it sends is a message of that person.
    const first = await takeItems(b.deps, all, (await getDevice(b.deps, computer.id))!, [text('a', '(555) 555-0122')]);
    expect(first[0].result).toBe('left-out');
    expect(b.items().filter((i) => i.account === 'My computer').map((i) => i.title)).toEqual(['Messages with +15555550122 are left out from now on']);
    const { device: browser } = await addDevice(b.deps, all, { type: 'browser', name: 'My browser' });
    expect(await leftOutOf(b.deps, browser.id)).toEqual([]);
  });

  it('one that was added and never reported is told after a day too', async () => {
    const { b, d } = await phone();
    expect((await viewDevice(b.deps, await d())).state).toBe('new');
    b.pass(25 * HOUR);
    expect((await viewDevice(b.deps, await d())).state).toBe('silent');
    expect(await checkSilentDevices(b.deps)).toBe(1);
    expect(await checkSilentDevices(b.deps)).toBe(0);
    expect(b.mails.map((m) => m.subject)).toEqual(['Archive Suite: My phone has never reported']);
    expect(b.mails[0].text).toContain('has never reported');
  });

  it('what a phone or computer says is wrong with it reaches the owner by e-mail', async () => {
    const { b, d } = await phone();
    const report = async (problems: string[]) => takeReport(b.deps, all, await d(), { version: '1.0.0', problems });
    // The first hour after it was added has rules of its own (core/devices.test.ts).
    b.pass(61 * 60_000);
    await report([]);
    expect(b.mails).toHaveLength(0);
    await report(['The app may not read the text messages. Allow it in the settings of the phone.']);
    await report(['The app may not read the text messages. Allow it in the settings of the phone.']);
    expect(b.mails.map((m) => m.subject)).toEqual(['Archive Suite: My phone reports a problem']);
    expect(b.mails[0].text).toContain('- The app may not read the text messages.');
    // Other words within a day are no new e-mail; after a day they are.
    b.pass(2 * HOUR);
    await report(['37 messages wait.']);
    expect(b.mails).toHaveLength(1);
    b.pass(23 * HOUR);
    await report(['41 messages wait.']);
    expect(b.mails.map((m) => m.subject)).toEqual(['Archive Suite: My phone reports a problem', 'Archive Suite: My phone reports a problem']);
    await report([]);
    await report([]);
    expect(b.mails.at(-1)!.subject).toBe('Archive Suite: My phone reports no problem any more');
    expect(b.mails).toHaveLength(3);
  });

  it('what the helper on a computer takes from the core needs no package of AWS', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const seen = new Set<string>();
    const packages = new Set<string>();
    const walk = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const m of readFileSync(file, 'utf8').matchAll(/^\s*(?:import|export)\s+(type\s+)?[^'";]*?from\s+'([^']+)'|^\s*import\s+'([^']+)'/gm)) {
        const from = m[2] ?? m[3];
        if (m[1]) continue; // only a type: nothing of it is in the built program
        if (from.startsWith('.')) walk(path.join(path.dirname(file), from.replace(/\.js$/, '.ts')));
        else packages.add(from);
      }
    };
    for (const f of ['devices.ts', 'webhook.ts', 'readers/_mapping.ts']) walk(path.join(here, f));
    expect(seen.size).toBeGreaterThan(10);
    expect([...packages].filter((p) => !p.startsWith('node:')).sort()).toEqual(['htmlparser2']);
  });
});

describe('the clock', () => {
  it('starts what is due, at most five at a time, and browsers where a browser is needed', async () => {
    const { b } = await filled(0);
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push((await b.connect()).id);
    b.started.length = 0;
    expect((await dispatch(b.deps, b.services)).started).toBe(5);
    expect(new Set(b.started.map((w) => (w as { connection?: string }).connection)).size).toBe(5);
    for (const id of ids.slice(0, 4)) await b.table.change('CONNECTIONS', id, { set: { runningUntil: new Date(b.deps.now().getTime() + 60_000).toISOString() } });
    expect((await dispatch(b.deps, b.services)).started).toBe(1);
  });

  it('starts the indexer also when nothing waits but old files of the search are to go', async () => {
    const { b } = await filled(0);
    const starts = async () => { b.started.length = 0; await dispatch(b.deps, b.services); return b.started.filter((w) => w.do === 'index').length; };
    await b.table.put({ pk: 'INDEX', sk: 'MANIFEST', segments: [], old: [{ key: 'search/a.db', at: b.deps.now().toISOString() }] });
    expect(await starts()).toBe(0);
    b.pass(3_601_000);
    expect(await starts()).toBe(1);
  });

  it('one part that fails doesn\'t stop the others', async () => {
    const { b } = await filled(0);
    await b.connect();
    await startJob(b.deps, 'check', { filters: {} });
    b.pass(2 * 60_000);
    b.started.length = 0;
    const query = b.table.query.bind(b.table);
    vi.spyOn(b.table, 'query').mockImplementation(((pk: string, o: object) => (pk === 'DEVICES' ? Promise.reject(new Error('no')) : query(pk, o))) as never);
    // The part is named, so that the function in AWS can end with an error and the alarm on the clock sees it.
    expect((await dispatch(b.deps, b.services)).failed).toEqual(['devices']);
    expect(b.started.map((w) => w.do)).toContain('job');
    expect(b.logs.join()).toContain('"part":"devices"');
    vi.restoreAllMocks();
    expect((await dispatch(b.deps, b.services)).failed).toEqual([]);
  });

  it('files that arrive start their connection at once, or later when it is at work', async () => {
    const { b, c } = await filled(0);
    b.started.length = 0;
    expect(await filesArrived(b.deps, b.services, [`intake/${c.id}/a.csv`, `intake/${c.id}/b.csv`, 'intake/unknown/x', 'uploads/x/0/y'])).toEqual({ started: 1, busy: 0 });
    expect(b.started).toEqual([{ do: 'capture', connection: c.id }]);
    await b.table.change('CONNECTIONS', c.id, { set: { runningUntil: new Date(b.deps.now().getTime() + 60_000).toISOString() } });
    expect(await filesArrived(b.deps, b.services, [`intake/${c.id}/a.csv`])).toEqual({ started: 0, busy: 1 });
  });

  it('the search is made new from the archive alone', async () => {
    const { b, tools } = await filled(12);
    b.index.all.clear();
    for (const k of [...b.table.rows.keys()]) if (k.startsWith('INDEX')) b.table.rows.delete(k);
    const j = await startJob(b.deps, 'rebuild', {});
    await toEnd(b, tools, j.id, 90_000);
    expect(await getJob(b.deps, j.id)).toMatchObject({ state: 'done', done: 12 });
    while ((await runWork(b.deps, tools, { do: 'index' }, 5 * 60_000)) === 'more');
    const s = new Searcher({ index: b.index, table: b.table });
    open.push(s);
    const found: string[] = [];
    for await (const id of s.ids({})) found.push(id);
    expect(found.sort()).toEqual(b.items().map((i) => i.id).sort());
  });

  it('a search that is being made new is begun again only when the person wants that', async () => {
    const { b, tools } = await filled(3);
    const routes = archiveRoutes(b.deps, all, tools.searcher as Searcher);
    const press = (input = {}) => routes['POST /api/index/rebuild']({ input } as Call);
    const { sk: first } = (await startRebuild(b.deps, false))!;
    const underWay = async () => {
      const { size } = b.table.rows;
      expect(await press()).toEqual({ underWay: true });
      expect(b.table.rows.size).toBe(size);
    };
    // Pressed a moment ago; then with the walk over, and the new index not in place yet.
    await underWay();
    await toEnd(b, tools, first, 90_000);
    expect((await getJob(b.deps, first))!.state).toBe('done');
    await underWay();
    const again = await press({ again: true });
    expect(again).toMatchObject({ status: 202, body: { kind: 'rebuild', state: 'waiting' } });
    await toEnd(b, tools, (again as { body: { id: string } }).body.id, 90_000);
    while ((await runWork(b.deps, tools, { do: 'index' }, 5 * 60_000)) === 'more');
    // In place, or broken off: nothing is lost by beginning.
    expect(await press()).toMatchObject({ status: 202 });
    for (const j of [...b.table.rows.values()].filter((r) => r.pk === 'JOBS')) await b.table.change('JOBS', j.sk, { set: { state: 'failed' } });
    await b.table.change('INDEX', 'MANIFEST', { set: { making: first } });
    expect(await press()).toMatchObject({ status: 202 });
  });

  it('a search that is made new says how it goes on when that breaks off', async () => {
    const { b, tools } = await filled(3);
    const first = await startJob(b.deps, 'rebuild', {});
    const later = await startJob(b.deps, 'rebuild', {});
    const broken = new Proxy(b.deps.archive, { get: (x, name) => (name === 'list' ? async () => { throw new Error('the store has a fault'); } : typeof x[name as keyof typeof x] === 'function' ? (x[name as keyof typeof x] as Function).bind(x) : x[name as keyof typeof x]) });
    for (let n = 0; n < 3; n++) await runJob({ ...b.deps, archive: broken }, tools, first.id, 90_000);
    expect(await getJob(b.deps, first.id)).toMatchObject({ state: 'failed', message: expect.stringContaining('stands on the page Archive') });
    const s = new Searcher({ index: b.index, table: b.table });
    open.push(s);
    const answer = await s.search({});
    expect(answer).toMatchObject({ total: 3, notes: [expect.stringMatching(/^Making the search new broke off\. The search goes on with the one before\..*Choose Settings/)] });
    expect(answer.part ?? answer.atLeast).toBeUndefined();
    // Begun once more: the new one takes over, and the notice goes.
    await toEnd(b, tools, later.id, 90_000);
    expect((await s.search({})).notes).toEqual([expect.stringContaining('the one before answers')]);
    while ((await runWork(b.deps, tools, { do: 'index' }, 5 * 60_000)) === 'more');
    expect(await s.search({})).toMatchObject({ total: 3, notes: [], waiting: false });
  });
});
