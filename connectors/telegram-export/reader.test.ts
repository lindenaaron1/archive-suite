import { expect, it } from 'vitest';
import type { Captured } from '../../core/contract.js';
import { fileOf, readFiles } from '../../core/intake.js';
import type { InFile } from '../../core/readers/_reader.js';
import { makeZip } from '../../core/parts.test-help.js';
import { describeReader, fixture, madeUpFile, readAll } from '../../core/testkit.js';
import { arrive } from '../_shared/intake.test-help.js';
import { leadingOut, measured } from '../_shared/large.test-help.js';
import reader from './reader.js';

const text = fixture(import.meta.dirname, 'result.json').toString();
const top = 'DataExport_2026-03-01';
const FILES: Record<string, string> = { [`${top}/result.json`]: text, [`${top}/chats/chat_01/photos/photo_1@13-02-2026_10-08-00.jpg`]: 'made-up picture', [`${top}/chats/chat_01/photos/photo_1@13-02-2026_10-08-00_thumb.jpg`]: 'small', [`${top}/chats/chat_02/files/Plan.pdf`]: 'made-up plan' };
const zip = madeUpFile('Telegram.zip', await makeZip(FILES));
const loose = Object.entries(FILES).map(([name, data]) => madeUpFile(name, data));
const one = (messages: unknown[], more: object = {}) => madeUpFile('result.json', JSON.stringify({ name: 'Kim Example', type: 'personal_chat', id: 1000002, ...more, messages }));
const IDS = ['user1000002/11', 'user1000002/12', 'user1000002/13', 'user1000002/14', 'user1000002/15', 'channel1000002/11', 'channel1000002/12', 'channel1000002/13', 'group77/1'];
const at = (items: readonly Captured[], id: string) => items.find((i) => i.sourceId === id)!;

describeReader({
  reader,
  files: [zip],
  items: IDS,
  foreign: madeUpFile('result.json', '{"messages":[{"text":"a"}],"type":"list"}'),
  attachment: { name: 'Plan.pdf', data: 'made-up plan' },
  broken: [madeUpFile('result.json', text.slice(0, 2500))],
  look: (items) => {
    expect(new Set(items.map((i) => i.account))).toEqual(new Set(['user1000001']));
    expect(at(items, 'user1000002/11')).toMatchObject({ text: 'Café at 10? \u{1F600}', direction: 'in', sender: { name: 'Kim Example', address: 'user1000002' }, recipients: [{ address: 'user1000001' }], sentAt: '2026-02-13T15:05:00.000Z', version: 'first' });
    expect(at(items, 'user1000002/12')).toMatchObject({ text: 'At 11, see the plan (https://www.example.com/plan)', direction: 'out', version: '2026-02-13T15:07:00.000Z', versionAt: '2026-02-13T15:07:00.000Z', extra: { 'answer to': 'user1000002/11' } });
    expect(at(items, 'user1000002/13').attachments).toMatchObject([{ name: 'photo_1@13-02-2026_10-08-00.jpg', type: 'image/jpeg' }]);
    expect(at(items, 'user1000002/14').extra).toEqual({ filesNotInExport: 'film.mp4: File not included' });
    expect(at(items, 'user1000002/15')).toMatchObject({ kind: 'call', direction: 'out', extra: { seconds: 62 } });
    expect(at(items, 'channel1000002/11')).toMatchObject({ text: 'invite members: Pat Example', conversation: { id: 'channel1000002', name: 'Garden' } });
    expect(at(items, 'channel1000002/12')).toMatchObject({ sender: { name: 'Deleted account', address: 'user1000009' }, direction: 'in', extra: { 'forwarded from': 'Lee Example' } });
    expect(at(items, 'channel1000002/13')).toMatchObject({ text: 'When?\n- Today: 1\n- Tomorrow: 2', attachments: [], extra: { filesNotInExport: 'secret.txt' } });
    // An old export has only the time of the computer.
    expect(at(items, 'group77/1').sentAt).toBe('2020-02-13T16:01:00.000Z');
  },
});

it('takes no file from a place outside of the export', async () => {
  const data = leadingOut(await makeZip({ ...FILES, 'xx/xx/secret.txt': 'outside' }));
  const items = await readAll(reader, [madeUpFile('Telegram.zip', data)]);
  expect(at(items, 'channel1000002/13').attachments).toEqual([]);
});

it('knows an edit in a later export for the same message', async () => {
  const m = { id: 12, type: 'message', date_unixtime: '1770995160', from: 'Kim Example', from_id: 'user1000002', text: 'At 10' };
  const [a, b] = [await readAll(reader, [one([m])]), await readAll(reader, [one([{ ...m, text: 'At 11', edited_unixtime: '1770995220' }])])];
  expect(b[0].sourceId).toBe(a[0].sourceId);
  expect(b[0].version).not.toBe(a[0].version);
});

it('tells sent from received in the export of a single chat, and leaves it open in a group', async () => {
  const from = (n: number, name: string) => ({ id: n, type: 'message', date_unixtime: '1770995160', from: name, from_id: `user${n}`, text: name });
  const two = await readAll(reader, [one([from(1000002, 'Kim Example'), from(1000001, 'Pat')])]);
  expect(two.map((i) => [i.direction, i.account])).toEqual([['in', 'pat@example.com'], ['out', 'pat@example.com']]);
  const group = await readAll(reader, [one([from(1000002, 'Kim Example'), from(1000001, 'Pat')], { type: 'private_group' })], { own: ['Pat'] });
  expect(group.map((i) => i.direction)).toEqual([undefined, 'out']);
});

it('says what to do with an export in the format HTML', async () => {
  const f = madeUpFile('ChatExport.zip', await makeZip({ 'c/messages.html': '<html></html>', 'c/css/style.css': 'a', 'c/js/script.js': 'b' }));
  expect((await reader.look(f, new Uint8Array())).sure).toBeGreaterThan(50);
  await expect(readAll(reader, [f])).rejects.toThrow('Machine-readable JSON');
  await expect(readAll(reader, [madeUpFile('Telegram.zip', (await zip.bytes()).subarray(0, 200))])).rejects.toMatchObject({ kind: 'format' });
});

it('leaves a message as it is when a later export has no files', async () => {
  const { items } = await arrive({ 'result.json': text }, { has: async () => true });
  expect(items.filter((i) => i.kind !== 'file').map((i) => i.sourceId)).toEqual(IDS.filter((x) => !['user1000002/13', 'user1000002/14', 'channel1000002/12', 'channel1000002/13'].includes(x)));
});

it('reads a folder whose files come one by one: the messages wait for them, and nothing is lost', async () => {
  const { readers } = await import('../generated.js');
  const run = async (files: readonly InFile[], final: boolean) => {
    const waiting = new Map<string, string>();
    const together: Array<readonly string[]> = [];
    const items: Captured[] = [];
    for await (const c of readFiles(files, { account: 'a', own: [], timeZone: 'UTC', allReaders: readers, final, now: () => new Date(), log: () => undefined }, { waiting, unread: [], together })) items.push(c);
    return { items, waiting: [...waiting.keys()], together };
  };
  const some = loose.slice(0, 2);
  expect(await run(some, false)).toMatchObject({ items: [], waiting: some.map((f) => f.name), together: [some.map((f) => f.name)] });
  const { items } = await run(loose, true);
  expect(items.filter((i) => i.kind !== 'file')).toHaveLength(9);
  expect(items.flatMap((i) => i.attachments ?? []).map((a) => a.name)).toEqual(['photo_1@13-02-2026_10-08-00.jpg', 'Plan.pdf']);
  // The list itself, and the small picture that no message names.
  expect(items.filter((i) => i.kind === 'file').map((i) => i.title).sort()).toEqual(['photo_1@13-02-2026_10-08-00_thumb.jpg', 'result.json']);
});

it('comes through the intake as a ZIP, with its files', async () => {
  const { readers } = await import('../generated.js');
  const items: Captured[] = [];
  for await (const c of readFiles([fileOf('Telegram.zip', await makeZip(FILES))], { account: 'a', own: [], timeZone: 'UTC', allReaders: readers, final: true, now: () => new Date(), log: () => undefined }, { waiting: new Map(), unread: [] })) items.push(c);
  expect(items.flatMap((i) => i.attachments ?? [])).toHaveLength(2);
  expect(items.filter((i) => i.kind === 'file').map((i) => i.title)).toEqual(['Telegram.zip']);
});

it('reads 100,000 messages in little time and memory', { timeout: 120_000 }, async () => {
  const source = function* (): Generator<Uint8Array> {
    yield Buffer.from('{"name":"Kim","type":"personal_chat","id":5,"messages":[');
    for (let i = 0; i < 100; i++) yield Buffer.from(Array.from({ length: 1000 }, (_x, n) => `${i + n ? ',' : ''}${JSON.stringify({ id: i * 1000 + n, type: 'message', date: '2026-02-13T10:06:00', date_unixtime: String(1700000000 + i * 1000 + n), from: 'Kim', from_id: 'user5', text: ['Message ', { type: 'bold', text: String(n) }], text_entities: [{ type: 'plain', text: 'Message ' }, { type: 'bold', text: String(n) }] }, null, 1)}`).join(''));
    yield Buffer.from(']}');
  };
  const { count, seconds, megabytes } = await measured(reader, 'result.json', source);
  expect(count).toBe(100_000);
  expect(seconds).toBeLessThan(60);
  expect(megabytes).toBeLessThan(200);
});

const account = (chats: readonly object[], left: readonly object[] = []) => madeUpFile('result.json', JSON.stringify({ about: 'x', personal_information: { user_id: 1 }, chats: { list: chats }, left_chats: { list: left } }));
const message = (id: number, o: object = {}) => ({ id, type: 'message', date_unixtime: '1770995100', from: 'Kim', from_id: 'user5', text: `m${id}`, ...o });

it('a chat without a name doesn\'t get that of the one before it', async () => {
  const items = await readAll(reader, [account([{ name: 'Kim', type: 'personal_chat', id: 5, messages: [message(1)] }, { type: 'private_group', id: 6, messages: [message(2)] }])]);
  expect(items.map((i) => [i.conversation?.id, i.conversation?.name])).toEqual([['user5', 'Kim'], ['group6', 'Deleted account']]);
});

it('reads the chats that the person has left', async () => {
  const items = await readAll(reader, [account([{ name: 'Kim', type: 'personal_chat', id: 5, messages: [message(1)] }], [{ name: 'Garden', type: 'private_group', id: 6, messages: [message(2)] }, { type: 'private_group', id: 7, messages: [message(3)] }])]);
  expect(items.map((i) => [i.conversation?.name, i.text])).toEqual([['Kim', 'm1'], ['Garden', 'm2'], ['Deleted account', 'm3']]);
});

it('waits for a file that may still come, and not for one that the export left out', async () => {
  const one = (photo: string) => ({ 'result.json': JSON.stringify({ name: 'Kim', type: 'personal_chat', id: 5, messages: [message(1, { photo })] }) });
  expect((await arrive(one('photos/photo_1@13-02-2026_10-08-00.jpg'), { final: false })).waiting).toEqual(['result.json']);
  const left = await arrive(one('(File not included. Change data exporting settings to download.)'), { final: false });
  expect(left.waiting).toEqual([]);
  expect(left.items.find((i) => i.kind === 'message')!.extra?.filesNotInExport).toBe('File not included');
});
