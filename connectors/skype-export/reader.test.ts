import { describe, expect, it } from 'vitest';
import type { Captured } from '../../core/contract.js';
import { fileOf, readFiles } from '../../core/intake.js';
import { makeTar, makeZip } from '../../core/parts.test-help.js';
import { describeReader, fixture, madeUpFile, readAll } from '../../core/testkit.js';
import { arrive } from '../_shared/intake.test-help.js';
import { leadingOut, measured } from '../_shared/large.test-help.js';
import reader from './reader.js';

const text = fixture(import.meta.dirname, 'messages.json').toString();
const FILES: Record<string, string> = { 'messages.json': text, 'endpoints.json': '{}', 'media/0-weu-d1-0a1b2c.1.jpg': 'made-up picture', 'media/0-weu-d1-0a1b2c.json': '{"filename":"rose.jpg","much":"longer than the picture"}' };
const NAME = '8_live_pat_export.tar';
const tar = madeUpFile(NAME, await makeTar(FILES));
const KIM = '8:live:.cid.kim';
const GARDEN = '19:garden@thread.skype';
const IDS = [`${KIM}/1770995100000`, `${KIM}/1770995160000`, `${KIM}/1770995280000`, `${KIM}/1770995340000`, `${KIM}/1770995400000`, `${KIM}/1770995460000`, `${GARDEN}/1770998400000`, `${GARDEN}/1770998460000`];

describeReader({
  reader,
  files: [tar],
  items: IDS,
  foreign: madeUpFile('messages.json', '{"conversations":[],"participants":[]}'),
  attachment: { name: 'rose.jpg', data: 'made-up picture' },
  broken: [madeUpFile(NAME, await makeTar({ ...FILES, 'messages.json': text.slice(0, 3000) }))],
  look: (items) => {
    const [first, edit, photo, plan, call, gone, added, answer] = items;
    expect(new Set(items.map((i) => i.account))).toEqual(new Set(['8:live:pat']));
    expect(first).toMatchObject({ text: 'Café at 10 & then <home>? :)', direction: 'in', sender: { name: 'Kim Example', address: 'live:.cid.kim' }, recipients: [{ address: 'live:pat' }], sentAt: '2026-02-13T15:05:00.123Z', version: 'first' });
    expect(edit).toMatchObject({ text: 'Edited previous message: At 11', direction: 'out', version: '2026-02-13T15:07:00.000Z', recipients: [{ name: 'Kim Example' }] });
    expect(photo).toMatchObject({ text: 'rose.jpg', attachments: [{ name: 'rose.jpg', type: 'image/jpeg' }] });
    expect(plan).toMatchObject({ text: 'plan.pdf', attachments: [], extra: { filesNotInExport: 'plan.pdf' } });
    expect(call).toMatchObject({ kind: 'call', direction: 'out', extra: { seconds: 62 } });
    expect(gone).toMatchObject({ extra: { note: 'Deleted in Skype by its writer', deleted: '2026-02-13T15:11:40.000Z' } });
    expect(added).toMatchObject({ text: 'Added to the group: Kim Example', conversation: { id: GARDEN, name: 'Garden' } });
    expect(added.direction).toBeUndefined();
    expect(answer.text).toMatch(/^Seeds\?\s+Yes$/);
    expect(answer.recipients).toEqual([{ name: 'Garden', address: GARDEN }]);
  },
});

it('reads a ZIP and the bare messages.json too, and knows the same messages again', async () => {
  const zip = await readAll(reader, [madeUpFile('skype.zip', await makeZip(FILES))]);
  expect(zip.map((i) => i.sourceId)).toEqual(IDS);
  expect(zip[2].attachments).toHaveLength(1);
  const bare = await readAll(reader, [madeUpFile('messages.json', text)]);
  expect(bare.map((i) => i.sourceId)).toEqual(IDS);
  expect(bare[2].extra).toEqual({ filesNotInExport: 'rose.jpg' });
});

it('leaves a message as it is when a later export has no files', async () => {
  const { items } = await arrive({ 'messages.json': text }, { has: async () => true });
  expect(items.filter((i) => i.kind !== 'file').map((i) => i.sourceId)).toEqual(IDS.filter((_x, n) => n !== 2 && n !== 3));
});

it('takes no file from a place outside of the export', async () => {
  const { 'media/0-weu-d1-0a1b2c.1.jpg': picture, ...rest } = FILES;
  const items = await readAll(reader, [madeUpFile('skype.zip', leadingOut(await makeZip({ ...rest, 'xx/xx/0-weu-d1-0a1b2c.1.jpg': picture })))]);
  expect(items).toHaveLength(IDS.length);
  expect(items[2].attachments).toEqual([]);
});

it('says what is wrong with a package that is damaged, or has only the files', async () => {
  const whole = await makeZip(FILES);
  await expect(readAll(reader, [madeUpFile('skype.zip', whole.subarray(0, whole.length - 60))])).rejects.toMatchObject({ kind: 'format' });
  await expect(readAll(reader, [madeUpFile(NAME, (await makeTar(FILES)).subarray(0, 1500))])).rejects.toMatchObject({ kind: 'format' });
  await expect(readAll(reader, [madeUpFile(NAME, await makeTar({ 'media/0-weu-d1-0a1b2c.1.jpg': 'a' }))])).rejects.toThrow('only the files');
});

it.each([NAME, 'skype.zip'])('comes through the intake as %s, with its files, and is kept whole', async (name) => {
  const { readers } = await import('../generated.js');
  const items: Captured[] = [];
  for await (const c of readFiles([fileOf(name, name === NAME ? await makeTar(FILES) : await makeZip(FILES))], { account: 'a', own: [], timeZone: 'UTC', allReaders: readers, final: true, now: () => new Date(), log: () => undefined }, { waiting: new Map(), unread: [] })) items.push(c);
  expect(items.flatMap((i) => i.attachments ?? []).map((a) => a.name)).toEqual(['rose.jpg']);
  expect(items.filter((i) => i.kind === 'file').map((i) => i.title)).toEqual([name]);
});

it('reads 100,000 messages in little time and memory', { timeout: 120_000 }, async () => {
  const source = function* (): Generator<Uint8Array> {
    yield Buffer.from('{"userId":"8:live:pat","exportDate":"2026-03-01T12:00","conversations":[');
    for (let c = 0; c < 100; c++) {
      yield Buffer.from(`${c ? ',' : ''}{"id":"8:p${c}","displayName":"P ${c}","MessageList":[`);
      yield Buffer.from(Array.from({ length: 1000 }, (_x, n) => JSON.stringify({ id: String(1700000000000 + n), displayName: null, originalarrivaltime: '2026-02-13T15:05:00Z', messagetype: 'RichText', version: 1, content: `Message <b>${n}</b> &amp; more`, conversationid: `8:p${c}`, from: n % 2 ? `8:p${c}` : '8:live:pat', properties: null, amsreferences: null })).join(','));
      yield Buffer.from(']}');
    }
    yield Buffer.from(']}');
  };
  const { count, seconds, megabytes } = await measured(reader, 'messages.json', source);
  expect(count).toBe(100_000);
  expect(seconds).toBeLessThan(60);
  expect(megabytes).toBeLessThan(200);
});

describe('single messages', () => {
  const of = (conversations: readonly object[]) => readAll(reader, [madeUpFile('messages.json', JSON.stringify({ userId: '8:live:pat', exportDate: '2026-03-01T12:00', conversations }))]);
  const kim = (o: object) => of([{ id: '8:kim', displayName: 'Kim', MessageList: [{ id: '1770995100123', from: '8:kim', messagetype: 'Text', content: 'a', originalarrivaltime: '2026-02-13T15:05:00Z', ...o }] }]);
  it('one that was deleted is a new version of itself, also after an edit', async () => {
    const [[first], [edited], [deleted]] = [await kim({}), await kim({ properties: { edittime: '1770995200000' } }), await kim({ content: '', properties: { edittime: '1770995200000', deletetime: '1770995300000' } })];
    expect(new Set([first, edited, deleted].map((i) => i.sourceId)).size).toBe(1);
    expect([first, edited, deleted].map((i) => i.version)).toEqual(['first', '2026-02-13T15:06:40.000Z', '2026-02-13T15:08:20.000Z']);
    expect(deleted.extra?.note).toBe('Deleted in Skype by its writer');
  });
  it('a chat without a name doesn\'t get that of the one before it', async () => {
    const m = (id: string) => [{ id, from: '8:kim', messagetype: 'Text', content: id }];
    const items = await of([{ id: '19:a@thread.skype', displayName: 'Garden', threadProperties: { topic: 'The garden' }, MessageList: m('1') }, { id: '19:b@thread.skype', MessageList: m('2') }]);
    expect(items.map((i) => i.conversation)).toEqual([{ id: '19:a@thread.skype', name: 'The garden' }, { id: '19:b@thread.skype', name: 'Group chat' }]);
  });
  it('a time without a zone is UTC, in every form', async () => {
    for (const t of ['2026-02-13T15:05:12', '2026-02-13T15:05:12Z', '2026-02-13 15:05:12', 'February 13, 2026 15:05:12', '1770995112000']) expect((await kim({ originalarrivaltime: t }))[0].sentAt, t).toBe('2026-02-13T15:05:12.000Z');
    expect((await kim({ originalarrivaltime: undefined }))[0].sentAt, 'the number of a message is its time').toBe('2026-02-13T15:05:00.123Z');
  });
});
