import { describe, expect, it } from 'vitest';
import type { Captured } from '../../core/contract.js';
import { makeZip } from '../../core/parts.test-help.js';
import { describeReader, fixture, madeUpFile, readAll, readerCtx } from '../../core/testkit.js';
import { feed, intoFolder, single } from '../_shared/feeds.test-help.js';
import reader from './reader.js';

const text = (name: string) => fixture(import.meta.dirname, name).toString('utf8');
const FOLDER = 'scheduled-Service calls-20260302-0615';
const delivery = {
  [`${FOLDER}/contacts.csv`]: text('contacts.csv'),
  [`${FOLDER}/2000101.wav`]: 'RIFF first call',
  [`${FOLDER}/contact_2000102_audio.wav`]: 'RIFF second call',
  [`${FOLDER}/contact_2000102_screen.mp4`]: 'made-up screen',
  [`${FOLDER}/2000101.json`]: text('transcript.json'),
  [`${FOLDER}/2000104.xml`]: '<?xml version="1.0"?><transcript><turn speaker="Sam">Is the shop open?</turn>\n<turn speaker="Kim">Yes, until six.</turn></transcript>',
};
const asFiles = (o: Record<string, Buffer | string>) => Object.entries(o).map(([n, d]) => madeUpFile(n, d));

describeReader({
  reader,
  files: asFiles(delivery),
  items: ['2000101', '2000102', '2000103', '2000104', '2000105'],
  foreign: madeUpFile('people.csv', 'Contact ID,Last Name,First Name\n1,Example,Pat\n'),
  broken: [madeUpFile('contacts.csv', text('contacts.csv').replace(/^2000/gm, 'x'))],
  attachment: { name: 'contact_2000102_screen.mp4', data: 'made-up screen' },
  look: (items) => {
    expect(items[0]).toMatchObject({
      // 3 February, not 2 March, and 9:15 in Denver.
      sentAt: '2026-02-03T16:15:00.000Z', kind: 'recording', title: 'Call, 3:05', sender: { address: '5555550101' }, recipients: [{ address: '5555550100' }, { name: 'Pat Example', address: 'pat.example' }],
      text: 'Agent: Example Company, good morning.\nCaller: Hello, this is Lee.', original: { name: '2000101.wav', type: 'audio/wav' }, extra: { seconds: 185, team: 'Team "One"', agent: 'Pat Example' },
    });
    expect(items[0].attachments!.map((a) => a.name)).toEqual(['contact.json', '2000101.json']);
    expect(items[1]).toMatchObject({ sentAt: '2026-02-03T05:05:00.000Z', title: 'Call, 1:00:07', extra: { associatedCall: '2000101' } });
    expect(items[2]).toMatchObject({ kind: 'message', title: 'Your question', sender: { address: 'lee@example.org' }, sentAt: '2026-02-04T14:30:00.000Z' });
    expect(items[2].recipients).toEqual([{ address: 'kim@example.net' }, { address: 'sales@example.net' }, { name: 'Kim Muster', address: 'kim.muster' }]);
    expect(items[3]).toMatchObject({ kind: 'message', title: 'Chat', sender: { address: 'sam@example.org' }, text: 'Is the shop open?\nYes, until six.' });
    expect(items[4]).toMatchObject({ title: 'Contact 2000105, recycled in Calabrio ONE', extra: { recycled: true } });
    expect(items[4].sentAt).toBeUndefined();
    expect(JSON.stringify([items[4].sender, items[4].recipients, items[4].extra])).not.toContain('#');
  },
});

describe('Calabrio ONE: files that are missing or damaged', () => {
  it('waits a day for recordings and lists, then keeps what is there', async () => {
    const some = asFiles({ 'contacts.csv': text('contacts.csv'), '2000101.wav': 'RIFF', 'other-3000999.wav': 'RIFF other' });
    const ctx = readerCtx({ final: false });
    const early: string[] = [];
    for await (const c of reader.read(ctx, some)) early.push(c.sourceId);
    expect(early).toEqual(['2000101', '2000103', '2000104', '2000105']);
    expect(ctx.waiting).toEqual(['contacts.csv', 'other-3000999.wav']);
    const all = await readAll(reader, some, { final: true });
    const second = all.find((c) => c.sourceId === '2000102')!;
    expect(second).toMatchObject({ kind: 'call' });
    await expect((second.attachments!.at(-1)!.data as () => Promise<unknown>)()).rejects.toMatchObject({ kind: 'gone', message: expect.stringContaining('no recording') });
    expect(all.at(-1)).toMatchObject({ kind: 'recording', title: 'other-3000999.wav', extra: { withoutCallDetails: true } });
  });
  it('keeps the contact when its transcript is damaged, and names the file', async () => {
    const got: string[] = [];
    const run = async () => {
      for await (const c of reader.read(readerCtx(), asFiles({ ...delivery, [`${FOLDER}/2000101.json`]: '{ "phrases": [' }))) got.push(`${c.sourceId} ${c.text ?? '-'}`);
    };
    await expect(run()).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('"2000101.json" can\'t be read') });
    expect(got).toHaveLength(5);
    expect(got[0]).toBe('2000101 -');
  });
  it('reads a very long list piece by piece', async () => {
    const [head, line] = text('contacts.csv').split('\n');
    const long = {
      ...madeUpFile('contacts.csv', text('contacts.csv')),
      bytes: async () => Promise.reject(new Error('the whole file was asked for')),
      stream: async () => (async function* () {
        yield Buffer.from(`${head}\n`);
        for (let n = 0; n < 40_000; n += 1000) yield Buffer.from(Array.from({ length: 1000 }, (_x, i) => line.replace('2000101', String(5_000_000 + n + i))).join('\n') + '\n');
      })(),
    };
    let n = 0;
    for await (const _c of reader.read(readerCtx(), [long])) n += 1;
    expect(n).toBe(40_000);
  });
});

describe('Calabrio ONE: what a list says', () => {
  const [head, line] = text('contacts.csv').split('\n');
  it('names a time zone it doesn\'t know, on the contact and to the person', async () => {
    const got: Captured[] = [];
    const run = async () => {
      for await (const c of reader.read(readerCtx(), asFiles({ 'contacts.csv': `${head}\n${line.replace('America/Denver', 'Mountain')}\n` }))) got.push(c);
    };
    await expect(run()).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('names a time zone that isn\'t known here (Mountain)') });
    expect(got).toMatchObject([{ sourceId: '2000101', extra: { timeZoneNotRead: 'Mountain' } }]);
    // All of its contacts were read, so the list isn't shown as one that couldn't be.
    const f = await feed('calabrio');
    await intoFolder(f, { [`${FOLDER}/contacts.csv`]: `${head}\n${line.replace('America/Denver', 'Mountain')}\n` }, 30);
    await f.runToEnd(f.id);
    expect((await f.connection(f.id)).partError?.message).toContain('(Mountain)');
    const list = f.items().filter((i) => i.title === 'contacts.csv');
    expect(list).toHaveLength(1);
    expect(list[0].extra?.unread).toBeUndefined();
  });
  it('takes the date in the name of a file for no contact', async () => {
    const list = `${head}\n${line.replace('2000101', '20260302')}\n${line}\n`;
    const items = await readAll(reader, asFiles({ 'contacts.csv': list, 'call_20260302_2000101.wav': 'RIFF' }));
    expect(items.map((i) => [i.sourceId, i.kind])).toEqual([['20260302', 'call'], ['2000101', 'recording']]);
  });
});

describe('Calabrio ONE: through the folder in S3', () => {
  // The files stand at the top of the ZIP, and their names don't say from which ZIP they came.
  const flat = (more: Record<string, Buffer | string> = {}) => makeZip({ ...Object.fromEntries(Object.entries(delivery).map(([n, d]) => [n.slice(FOLDER.length + 1), d])), ...more });
  it('finds the transcripts in a ZIP file that has no folder inside', async () => {
    const f = await feed('calabrio');
    await intoFolder(f, { [`Exports/${FOLDER}.zip`]: await flat() });
    await f.runToEnd(f.id);
    const said = Object.fromEntries(single(f).map((i) => [i.sourceId, i.text]));
    expect(Object.keys(said).sort()).toEqual(['2000101', '2000102', '2000103', '2000104', '2000105']);
    expect(said['2000101']).toContain('Hello, this is Lee.');
    expect(said['2000104']).toContain('Yes, until six.');
  });
  it('keeps a file that no contact names as it is, and makes no transcript of it', async () => {
    const other = '{"text":"nothing of Calabrio"}';
    const f = await feed('calabrio');
    await intoFolder(f, { [`Exports/${FOLDER}.zip`]: await flat({ 'order_7770001.json': other, 'notes.json': other }), '8880001.json': other });
    await f.runToEnd(f.id);
    f.pass(26 * 3_600_000);
    await f.runToEnd(f.id);
    expect(single(f).filter((i) => /^2000/.test(i.sourceId))).toHaveLength(5);
    expect(f.items().filter((i) => i.sourceId.startsWith('transcript '))).toEqual([]);
    // Both are there as files: the ZIP file whole, the other one by itself.
    expect(f.items().map((i) => i.title)).toEqual(expect.arrayContaining([expect.stringContaining(`${FOLDER}.zip`), expect.stringContaining('8880001.json')]));
  });
  it('leaves a single file with a number as its name to others', async () => {
    expect((await reader.look(madeUpFile('2000101.json', delivery[`${FOLDER}/2000101.json`]), new Uint8Array())).sure).toBe(0);
  });
  it('keeps the list until its last recording has come', async () => {
    const f = await feed('calabrio');
    const { [`${FOLDER}/contact_2000102_audio.wav`]: late, ...first } = delivery;
    await intoFolder(f, first, 0.1);
    await f.runToEnd(f.id);
    expect(single(f).map((i) => i.sourceId)).not.toContain('2000102');
    f.pass(3_600_000);
    await intoFolder(f, { [`${FOLDER}/contact_2000102_audio.wav`]: late });
    await f.runToEnd(f.id);
    f.pass(26 * 3_600_000);
    await f.runToEnd(f.id);
    expect(single(f).filter((i) => /^200010[12]$/.test(i.sourceId)).map((i) => [i.sourceId, i.kind, i.missing]).sort()).toEqual([['2000101', 'recording', undefined], ['2000102', 'recording', undefined]]);
  });
  it('takes the files as Calabrio writes them, and the same as a ZIP file, once', async () => {
    const f = await feed('calabrio');
    const seen = () => single(f).map((i) => `${i.sourceId} ${i.kind}`).sort();
    const expected = ['2000101 recording', '2000102 recording', '2000103 message', '2000104 message', '2000105 call'];
    await intoFolder(f, delivery);
    await f.runToEnd(f.id);
    expect(seen()).toEqual(expected);
    await intoFolder(f, { 'export.zip': await makeZip(delivery) });
    f.pass(3_600_000);
    await f.runToEnd(f.id);
    expect(seen()).toEqual(expected);
  });
});
