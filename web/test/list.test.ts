// What a person put into the form of an upload has to stand in the list of a ZIP too.
import { describe, expect, it } from 'vitest';
import { getJob, keepUpload, runJob, startJob, type JobTools } from '../../core/jobs.js';
import { allReaders, allServices } from '../../core/services.js';
import { changeSettings } from '../../core/settings.js';
import { Bench } from '../../core/testkit.js';
import { finishFile, getUpload, readChoices, startUpload } from '../../core/uploads.js';
import { openZip } from '../../core/zip.js';
import example from '../../connectors/_example/index.js';
import { MadeUpService } from '../../connectors/_example/service.js';
import { plainName } from '../src/lib/names';
import { addFiles, newUpload } from '../src/lib/upload';

async function listOf(form: { readonly who?: string; readonly date?: string }, name: string): Promise<{ readonly row: Record<string, string>; readonly paths: readonly string[] }> {
  const b = new Bench({ connector: example, fields: { workspace: 'sample', key: 'made-up-key-1234' } }, new MadeUpService(undefined, 0));
  await changeSettings(b.deps, { timeZone: 'America/Winnipeg' });
  const tools: JobTools = { services: allServices({ demo: true }), readers: allReaders, searcher: { ids: async function* () { /* the items are named */ } } };
  const work = async (id: string): Promise<void> => { for (let n = 0; (await runJob(b.deps, tools, id, 14 * 60_000)) !== 'done'; n++) if (n > 20) throw new Error('The work never ends.'); };
  const words = new File(['Made-up words.'], name, { type: 'text/plain' });
  const plan = await startUpload(b.deps, newUpload({ what: 'letter', ...form }, addFiles([], [words]).files));
  const files = (await getUpload(b.deps, plan.id))!.files;
  await b.intake.put(files[0]!.key, Buffer.from(await words.arrayBuffer()), { type: 'text/plain' });
  await finishFile(b.deps, (await getUpload(b.deps, plan.id))!, { file: 0 });
  const u = (await getUpload(b.deps, plan.id))!;
  const kept = await keepUpload(b.deps, u, readChoices(u, [], allReaders));
  await work(kept.id);
  const done = (await getJob(b.deps, kept.id))!;
  const zip = await startJob(b.deps, 'zip', { ids: [done.results![0]!.item] });
  await work(zip.id);
  const entries = await openZip(b.index.all.get((await getJob(b.deps, zip.id))!.parts![0]!.key)!.data);
  const lines = Buffer.from(await entries.find((e) => e.name === 'list.csv')!.bytes()).toString('utf8').replace(/^\ufeff/, '').split('\r\n');
  const [head, row] = [lines[0]!.split(','), lines[1]!.split(',')];
  return { row: Object.fromEntries(head.map((h, i) => [h, row[i] ?? ''])), paths: entries.map((e) => e.name) };
}

describe('list.csv of a ZIP', () => {
  it('names the person who was entered under "With whom", and only the day that was entered', async () => {
    const { row } = await listOf({ who: 'Lee Sample', date: '2026-01-02' }, 'letter.txt');
    expect(row).toMatchObject({ with: 'Lee Sample', 'sent (UTC)': '2026-01-02', title: 'letter.txt', 'uploaded by hand': 'yes' });
  });
  it('leaves both empty when nobody said them', async () => {
    expect((await listOf({}, 'letter.txt')).row).toMatchObject({ with: '', 'sent (UTC)': '' });
  });
  it('holds an uploaded file under its plain name, like the folders of the ZIP', async () => {
    const { row, paths } = await listOf({}, 'invoice\u202efdp.exe');
    expect(row.title).toBe('invoicefdp.exe');
    expect(paths.some((p) => p.endsWith('/original/invoicefdp.exe'))).toBe(true);
    expect(paths.map(plainName)).toEqual(paths);
  });
});
