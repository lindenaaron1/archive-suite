import { describe, expect, it } from 'vitest';
import type { Captured } from '../../core/contract.js';
import { fileOf, readFiles } from '../../core/intake.js';
import { makeZip } from '../../core/parts.test-help.js';
import { describeReader, madeUpFile, readAll } from '../../core/testkit.js';
import { arrive } from '../_shared/intake.test-help.js';
import { leadingOut, measured } from '../_shared/large.test-help.js';
import { chatNameOf } from './reader.js';
import reader from './reader.js';

const M = '\u200e';
const IPHONE = [
  `[13.02.26, 15:05:12] Kim Example: ${M}Nachrichten und Anrufe sind Ende-zu-Ende-verschlüsselt.`,
  '[13.02.26, 15:05:12] Kim Example: Kommst du um 10?',
  'Ich bringe Kuchen mit.',
  '',
  '[1:2] ist kein Anfang',
  '[13.02.26, 15:06:00] Pat: Ja! \u{1F600}',
  `${M}[13.02.26, 15:07:01] Kim Example: Die Rose ${M}<Anhang: 00000004-PHOTO-2026-02-13-15-07-01.jpg>`,
  `${M}[13.02.26, 15:08:01] Pat: ${M}<Anhang: 00000005-AUDIO-2026-02-13-15-08-01.opus>`,
  `${M}[13.02.26, 15:09:00] Kim Example: ${M}Sticker weggelassen`,
  `[13.02.26, 15:10:00] Pat: Um 11 ${M}<Diese Nachricht wurde bearbeitet.>`,
  '[13.02.26, 15:10:00] Pat: ok',
  '[13.02.26, 15:10:00] Pat: ok',
].join('\r\n');
const zip = async (name: string, files: Record<string, string>) => madeUpFile(name, await makeZip(files));
const whole = await zip('WhatsApp Chat - Kim Example (1).zip', { '_chat.txt': IPHONE, '00000004-PHOTO-2026-02-13-15-07-01.jpg': 'made-up picture' });
const by = (items: readonly Captured[], t: string) => items.find((i) => i.text?.startsWith(t))!;
const chat = (lines: readonly string[], name = 'WhatsApp Chat with Kim Example.txt') => madeUpFile(name, lines.join('\n'));
const times = async (...lines: string[]) => (await readAll(reader, [chat(lines)], { timeZone: 'UTC' })).map((i) => i.sentAt?.slice(0, 19));

describeReader({
  reader,
  files: [await zip('WhatsApp Chat - Kim Example (1).zip', { '_chat.txt': IPHONE, '00000004-PHOTO-2026-02-13-15-07-01.jpg': 'made-up picture' })],
  items: 9,
  foreign: madeUpFile('server.txt', '[2026-03-02 15:05:12] ERROR: the disk is full\n[2026-03-02 15:05:13] INFO: started\n'),
  attachment: { name: '00000004-PHOTO-2026-02-13-15-07-01.jpg', data: 'made-up picture' },
  broken: [madeUpFile('WhatsApp Chat - Kim Example.zip', (await whole.bytes()).subarray(0, 300))],
  look: (items) => {
    expect(items[0]).toMatchObject({ extra: { note: 'Written by WhatsApp itself' }, conversation: { id: 'Kim Example', name: 'Kim Example' } });
    expect(by(items, 'Kommst')).toMatchObject({ text: 'Kommst du um 10?\nIch bringe Kuchen mit.\n\n[1:2] ist kein Anfang', direction: 'in', sender: { name: 'Kim Example' }, recipients: [{ name: 'Pat' }], sentAt: '2026-02-13T20:05:12.001Z' });
    expect(by(items, 'Ja!')).toMatchObject({ direction: 'out', sender: { name: 'Pat' }, recipients: [{ name: 'Kim Example' }] });
    expect(by(items, 'Die Rose')).toMatchObject({ text: 'Die Rose', attachments: [{ name: '00000004-PHOTO-2026-02-13-15-07-01.jpg' }] });
    expect(by(items, '00000005').extra).toEqual({ filesNotInExport: '00000005-AUDIO-2026-02-13-15-08-01.opus' });
    expect(by(items, 'Sticker').extra).toEqual({ filesNotInExport: 'The chat was exported without its media.' });
    expect(by(items, 'Um 11')).toMatchObject({ text: 'Um 11', extra: { note: 'Edited in WhatsApp' } });
    expect(items.filter((i) => i.text === 'ok')).toHaveLength(2);
  },
});

describe('the beginning of a line', () => {
  it.each([
    ['iPhone, English (United States)', '[2/13/26, 3:05:12\u202fPM] Kim: Hi', '2026-02-13T15:05:12'],
    ['Android, English (United States)', '2/13/26, 12:05\u202fAM - Kim: Hi', '2026-02-13T00:05:00'],
    ['Android, English (United Kingdom)', '13/02/2026, 15:05 - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, English (India)', '13/02/26, 3:05 pm - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, German', '13.02.26, 15:05 - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, Spanish', '13/2/26, 3:05\u00a0p.\u00a0m. - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, French, older', '13/02/2026 à 15:05 - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, Portuguese', '13/02/2026 15:05 - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, Dutch', '13-02-2026 15:05 - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, Swedish', '2026-02-13 15:05 - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, Finnish', '13.2.2026 klo 15.05 - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, Bulgarian', '13.02.26 г., 15:05 ч. - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, Hungarian', '2026. 02. 13. 15:05 - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, Turkish, twelve hours', '13.02.2026 ÖS 3:05 - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, Greek', '13/2/26, 3:05 μ.μ. - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, Vietnamese', '15:05, 13/02/2026 - Kim: Hi', '2026-02-13T15:05:00'],
    ['iPhone, Chinese', `${M}[2026/2/13 下午3:05:12] Kim: Hi`, '2026-02-13T15:05:12'],
    ['Android, Japanese', '2026/02/13 15:05 - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, Korean', '2026년 2월 13일 오후 3:05, Kim : Hi', '2026-02-13T15:05:00'],
    ['Android, Arabic', '١٣\u200f/٢\u200f/٢٠٢٦، ٣:٠٥ م - Kim: Hi', '2026-02-13T15:05:00'],
    ['Android, Thai', '13/2/2569 15:05 - Kim: Hi', '2026-02-13T15:05:00'],
  ])('%s', async (_what, line, at) => {
    const [i, ...more] = await readAll(reader, [chat([line, 'goes on'])], { timeZone: 'UTC' });
    expect(more).toEqual([]);
    expect(i).toMatchObject({ text: 'Hi\ngoes on', sender: { name: 'Kim' } });
    expect(i.sentAt?.slice(0, 19)).toBe(at);
  });
  it('a pasted line of another form stays a part of the message', async () => {
    const items = await readAll(reader, [chat(['13/02/2026, 15:05 - Kim: Look:', '[15:05, 13/02/2026] Lee: Hello', '13.02.26, 15:05 - Lee: Hello'])]);
    expect(items).toHaveLength(1);
  });
});

describe('day or month', () => {
  it('is known from the whole file, wherever it says it', async () => {
    expect(await times('1/2/26, 15:05 - Kim: a', '1/2/26, 15:06 - Kim: b', '13/2/26, 15:05 - Kim: c')).toEqual(['2026-02-01T15:05:00', '2026-02-01T15:06:00', '2026-02-13T15:05:00']);
    expect(await times('1/2/26, 15:05 - Kim: a', '1/14/26, 15:05 - Kim: c')).toEqual(['2026-01-02T15:05:00', '2026-01-14T15:05:00']);
  });
  it('is known because a chat goes forward, and not into the future', async () => {
    // As month and day it would jump from September back to January.
    expect(await times('9/1/26, 15:05 - Kim: a', '1/2/26, 15:05 - Kim: b')).toEqual(['2026-01-09T15:05:00', '2026-02-01T15:05:00']);
    expect(await times('2/11/25, 15:05 - Kim: a', '3/1/26, 15:05 - Kim: b', '1/3/26, 15:05 - Kim: c')).toEqual(['2025-11-02T15:05:00', '2026-01-03T15:05:00', '2026-03-01T15:05:00']);
  });
  it('is known from the names of the files', async () => {
    expect(await times('1/2/26, 15:05 - Kim: IMG-20260201-WA0001.jpg (file attached)', '2/2/26, 15:05 - Kim: b')).toEqual(['2026-02-01T15:05:00', '2026-02-02T15:05:00']);
  });
  it('makes no difference where both are the same', async () => {
    expect(await times('1/1/26, 15:05 - Kim: a', '2/2/26, 15:05 - Kim: b')).toEqual(['2026-01-01T15:05:00', '2026-02-02T15:05:00']);
  });
  it('is never guessed: the person is told, and can say it', async () => {
    const f = chat(['1/2/26, 15:05 - Kim: a', '2/2/26, 15:06 - Kim: b']);
    await expect(readAll(reader, [f])).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('which number is the day and which is the month, for example 1/2/2026') });
    expect((await readAll(reader, [f], { timeZone: 'UTC', mapping: { columns: {}, options: { dateOrder: 'dmy' } } }))[0].sentAt).toBe('2026-02-01T15:05:00.000Z');
  });
  it('says it when the dates contradict each other, or a word beside the time is unknown', async () => {
    await expect(readAll(reader, [chat(['13/2/26, 15:05 - Kim: a', '2/14/26, 15:06 - Kim: b'])])).rejects.toThrow('contradict each other');
    await expect(readAll(reader, [chat(['13/2/26, 3:05 zz - Kim: a'])])).rejects.toThrow('"zz"');
    expect(await times('13/2/26, 15:05 zz - Kim: a')).toEqual(['2026-02-13T15:05:00']);
  });
});

describe('files on Android', () => {
  const lines = ['13/2/26, 15:05 - Kim: IMG-20260213-WA0001.jpg (Datei angehängt)', 'With words', '13/2/26, 15:06 - Pat: Plan (new).pdf (xyz)', '13/2/26, 15:07 - Pat: Really (yes)', '13/2/26, 15:08 - Kim: <Multimedia omitido>', '13/2/26, 15:09 - Kim added Lee', '13/2/26, 15:10 - Kim changed the subject to "Garden: spring"'];
  it('are found by a known word, or because they are there', async () => {
    const f = await zip('WhatsApp Chat with Garden.zip', { 'WhatsApp Chat with Garden.txt': lines.join('\n'), 'IMG-20260213-WA0001.jpg': 'one', 'Plan (new).pdf': 'two' });
    const items = await readAll(reader, [f], { own: ['Pat'] });
    expect(items.map((i) => [i.text, i.sender?.name, i.attachments?.map((a) => a.name).join()])).toEqual([
      ['With words', 'Kim', 'IMG-20260213-WA0001.jpg'], ['', 'Pat', 'Plan (new).pdf'], ['Really (yes)', 'Pat', ''], ['<Multimedia omitido>', 'Kim', ''], ['Kim added Lee', 'WhatsApp', ''], ['Kim changed the subject to "Garden: spring"', 'WhatsApp', ''],
    ]);
    expect(items[1]).toMatchObject({ direction: 'out', recipients: [{ name: 'Garden' }] });
    expect(items[3].extra?.filesNotInExport).toBeTruthy();
  });
  it('are named as missing when only the text came, and don\'t replace what is there', async () => {
    const f = chat(lines);
    expect((await readAll(reader, [f]))[0]).toMatchObject({ text: 'With words\nIMG-20260213-WA0001.jpg', extra: { filesNotInExport: 'IMG-20260213-WA0001.jpg' } });
    expect((await arrive([f], { has: async () => true })).items.filter((i) => i.kind === 'message')).toHaveLength(5);
  });
});

it('keeps the numbers in a later export, with another time zone and another name of the file', async () => {
  const first = await readAll(reader, [whole]);
  const later = await zip('WhatsApp Chat - Kim Example.zip', { '_chat.txt': `${IPHONE}\r\n[14.02.26, 08:00:00] Pat: New`, '00000004-PHOTO-2026-02-13-15-07-01.jpg': 'made-up picture' });
  const second = await readAll(reader, [later], { timeZone: 'Europe/Berlin' });
  expect(second.slice(0, -1).map((i) => `${i.sourceId} ${i.version}`)).toEqual(first.map((i) => `${i.sourceId} ${i.version}`));
});

it('knows the name of the chat in the main languages', () => {
  for (const n of ['WhatsApp Chat with Kim Example.txt', 'WhatsApp Chat mit Kim Example.txt', 'Chat de WhatsApp con Kim Example.zip', 'Conversa do WhatsApp com Kim Example.txt', 'Discussion WhatsApp avec Kim Example.txt', 'Chat WhatsApp con Kim Example.txt', 'WhatsApp-chat met Kim Example.txt', 'WhatsApp Chat - Kim Example (2).zip']) expect(chatNameOf(n), n).toBe('Kim Example');
  expect(chatNameOf('_chat.txt')).toBeUndefined();
});

it('reads several chats out of one ZIP through the intake; a damaged one doesn\'t hold up the others', async () => {
  const { readers } = await import('../generated.js');
  const file = fileOf('my chats.zip', await makeZip({ 'WhatsApp Chat - Kim/_chat.txt': IPHONE, 'WhatsApp Chat - Kim/00000004-PHOTO-2026-02-13-15-07-01.jpg': 'one', 'WhatsApp Chat - Lee/_chat.txt': '[1/2/26, 15:05:00] Lee: a' }));
  const got: Captured[] = [];
  let told = '';
  try {
    for await (const c of readFiles([file], { account: 'a', own: [], timeZone: 'UTC', allReaders: readers, final: true, now: () => new Date('2026-03-02T00:00:00Z'), log: () => undefined }, { waiting: new Map(), unread: [] })) got.push(c);
  } catch (err) {
    told = (err as Error).message;
  }
  expect(got.filter((c) => c.kind === 'message')).toHaveLength(9);
  expect(got.flatMap((c) => c.attachments ?? [])).toHaveLength(1);
  expect(told).toContain('which number is the day');
});

it('takes no file from a place outside of the package', async () => {
  const data = await makeZip({ '_chat.txt': IPHONE, 'xx/xx/00000005-AUDIO-2026-02-13-15-08-01.opus': 'outside' });
  const items = await readAll(reader, [madeUpFile('WhatsApp Chat - Kim Example.zip', leadingOut(data))]);
  expect(items).toHaveLength(9);
  expect(items.flatMap((i) => i.attachments ?? [])).toEqual([]);
});

it('leaves a ZIP alone that holds other things beside a chat', async () => {
  const f = await zip('all.zip', { 'WhatsApp Chat with Kim.txt': '13/2/26, 15:05 - Kim: a', 'mail/one.eml': 'From: a@example.com' });
  expect((await reader.look(f, new Uint8Array())).sure).toBe(0);
});

it('reads 100,000 messages in little time and memory', { timeout: 120_000 }, async () => {
  const source = function* (): Generator<Uint8Array> {
    for (let i = 0; i < 100; i++) yield Buffer.from(Array.from({ length: 1000 }, (_x, n) => `${1 + (i % 28)}/${1 + Math.floor(i / 28)}/25, ${String(n % 24).padStart(2, '0')}:05 - ${n % 2 ? 'Kim' : 'Pat'}: Message ${i} ${n}\nwith a second line\n`).join(''));
  };
  const { count, seconds, megabytes } = await measured(reader, 'WhatsApp Chat with Kim.txt', source);
  expect(count).toBe(100_000);
  expect(seconds).toBeLessThan(60);
  expect(megabytes).toBeLessThan(200);
});

describe('who wrote a message', () => {
  const PHOTO = '00000004-PHOTO-2026-02-13-15-07-01.jpg';
  const from = async (...lines: string[]) => (await readAll(reader, [await zip('WhatsApp Chat - Kim Example.zip', { '_chat.txt': [`[13.02.26, 15:05:12] Kim Example: ${M}Messages are encrypted.`, ...lines].join('\r\n'), [PHOTO]: 'x' })], { timeZone: 'UTC' })).slice(1).map((i) => [i.sender?.name, i.direction, i.recipients?.[0].name]);
  const photo = (who: string) => `${M}[13.02.26, 15:07:01] ${who}: ${M}<attached: ${PHOTO}>`;
  it('is known also of somebody who only sent files', async () => {
    expect(await from('[13.02.26, 15:06:00] Kim Example: Send me the picture', photo('Pat'))).toEqual([['Kim Example', 'in', 'Pat'], ['Pat', 'out', 'Kim Example']]);
    expect(await from('[13.02.26, 15:06:00] Pat: Send me the picture', photo('Kim Example'))).toEqual([['Pat', 'out', 'Kim Example'], ['Kim Example', 'in', 'Pat']]);
    expect(await from('[13.02.26, 15:06:00] Kim Example: Send me the picture', `${M}[13.02.26, 15:07:01] Pat: ${M}image omitted`)).toEqual([['Kim Example', 'in', 'Pat'], ['Pat', 'out', 'Kim Example']]);
  });
});

it('takes nobody for the person whose archive it is because WhatsApp writes under the name of the group', async () => {
  const items = await readAll(reader, [chat([`[13.02.26, 15:05:12] Garden: ${M}Messages are encrypted.`, '[13.02.26, 15:06:00] Kim Example: Hello', `[13.02.26, 15:07:00] Garden: ${M}Kim Example changed the picture.`], '_chat.txt')], { timeZone: 'UTC' });
  expect(items[1]).toMatchObject({ text: 'Hello', sender: { name: 'Kim Example' }, recipients: [{ name: 'Garden' }], conversation: { id: 'Garden' } });
  expect(items[1].direction).toBeUndefined();
});

it('keeps the numbers when somebody new writes in a chat, whatever the language of the file\'s name', async () => {
  const a = ['13/2/26, 15:05 - Kim: a', '13/2/26, 15:06 - Pat: b'];
  for (const name of ['WhatsApp Chat with Garden.txt', '与Garden的 WhatsApp 聊天.txt', 'Garden ile WhatsApp Sohbeti.txt', 'WhatsApp-beszélgetés vele: Garden.txt', 'Garden とのWhatsAppチャット.txt', 'محادثة WhatsApp مع Garden.txt', 'دردشة واتساب مع Garden.txt', 'گپ واتساپ با Garden.txt']) {
    const one = await readAll(reader, [chat(a, name)]);
    const two = await readAll(reader, [chat([...a, '14/2/26, 15:06 - Lee: c'], name.replace('.txt', ' (1).txt'))]);
    expect(two.slice(0, 2).map((i) => i.sourceId), name).toEqual(one.map((i) => i.sourceId));
    expect(two[0].conversation?.id, name).toBe(one[0].conversation?.id);
  }
  const arabic = await arrive([await zip('export.zip', { 'دردشة واتساب مع Garden.txt': a.join('\n') })]);
  expect(arabic.items.filter((i) => i.kind === 'message').map((i) => i.text)).toEqual(['a', 'b']);
  // The name of the ZIP says it where the text inside has none.
  const packed = async (lines: string[]) => readAll(reader, [await zip('Garden ile WhatsApp Sohbeti.zip', { '_chat.txt': lines.join('\n') })]);
  expect((await packed([...a, '14/2/26, 15:06 - Lee: c']))[0].sourceId).toBe((await packed(a))[0].sourceId);
  // A name that says nothing makes no two chats one.
  const [x, y] = await Promise.all([['13/2/26, 15:05 - Kim: a'], ['13/2/26, 15:05 - Lee: a']].map((l) => readAll(reader, [chat(l, '_chat.txt')])));
  expect(x[0].conversation?.id).not.toBe(y[0].conversation?.id);
});

describe('times that need care', () => {
  const at = async (zone: string, ...lines: string[]) => (await readAll(reader, [chat([...lines, '13/12/26, 12:00 - Kim: end'])], { timeZone: zone })).slice(0, -1).map((i) => i.sentAt!.slice(5, 16));
  it('the hour that comes twice in autumn goes by the order of the file', async () => {
    const ny = ['1/11/26, 00:55 - Kim: a', '1/11/26, 01:50 - Kim: b', '1/11/26, 01:49 - Kim: a little late', '1/11/26, 01:10 - Kim: c', '1/11/26, 01:20 - Kim: d', '1/11/26, 02:10 - Kim: e'];
    expect(await at('America/New_York', ...ny)).toEqual(['11-01T04:55', '11-01T05:50', '11-01T05:49', '11-01T06:10', '11-01T06:20', '11-01T07:10']);
    expect(await at('Europe/Berlin', '25/10/26, 02:50 - Kim: a', '25/10/26, 02:05 - Kim: b', '25/10/26, 03:05 - Kim: c')).toEqual(['10-25T00:50', '10-25T01:05', '10-25T02:05']);
    // On another day a step back is no reason for anything.
    expect(await at('America/New_York', '2/11/26, 01:50 - Kim: b', '2/11/26, 01:10 - Kim: c')).toEqual(['11-02T06:50', '11-02T06:10']);
  });
  it('24:05 is five past midnight of the day before it', async () => {
    expect(await at('UTC', '13/11/26, 23:59 - Kim: a', '14/11/26, 24:05 - Kim: b')).toEqual(['11-13T23:59', '11-14T00:05']);
  });
  it('a day that doesn\'t exist costs only its message, and is told', async () => {
    const f = fileOf('WhatsApp Chat with Kim.txt', Buffer.from(['13/2/26, 15:05 - Kim: a', '31/2/26, 15:06 - Kim: b', '14/2/26, 15:07 - Kim: c'].join('\n')));
    const got = await arrive([f]);
    expect(got.items.filter((i) => i.kind === 'message').map((i) => i.text)).toEqual(['a', 'c']);
    expect(got.told).toEqual(['WhatsApp Chat with Kim.txt: One entry in "WhatsApp Chat with Kim.txt" can\'t be read and was left out.']);
    await expect(readAll(reader, [chat(['31/2/26, 15:06 - Kim: b'])])).rejects.toThrow('has dates that don\'t exist');
  });
  it('a date in the future shows which number is the day', async () => {
    // The clock of the tests stands at March 2, 2026: the seventh of a later month can't have been yet.
    expect(await times('7/1/26, 15:05 - Kim: a')).toEqual(['2026-01-07T15:05:00']);
    expect(await times('1/7/26, 15:05 - Kim: a')).toEqual(['2026-01-07T15:05:00']);
  });
});

it('says of a message that was deleted that it was', async () => {
  const items = await readAll(reader, [chat(['13/2/26, 15:05 - Kim: This message was deleted', '13/2/26, 15:06 - Pat: You deleted this message', '13/2/26, 15:07 - Kim: Diese Nachricht wurde gelöscht.', '13/2/26, 15:08 - Kim: This message was deleted by whom?'])]);
  expect(items.map((i) => i.extra?.note)).toEqual(['Deleted in WhatsApp by its writer', 'Deleted in WhatsApp by its writer', 'Deleted in WhatsApp by its writer', undefined]);
});

it('takes no file that lies in the package of another chat', async () => {
  const name = 'IMG-20260213-WA0001.jpg';
  const text = (who: string) => `13/2/26, 15:05 - ${who}: ${name} (file attached)\n`;
  const got = await arrive({ 'WhatsApp Chat with Kim.zip': await makeZip({ 'WhatsApp Chat with Kim.txt': text('Kim'), [name]: 'of Kim' }), 'WhatsApp Chat with Lee.zip': await makeZip({ 'WhatsApp Chat with Lee.txt': text('Lee') }) });
  expect(got.items.filter((i) => i.kind === 'message').map((i) => [i.sender?.name, i.attachments?.length])).toEqual([['Kim', 1], ['Lee', 0]]);
});

it('a file that its own ZIP doesn\'t have holds up nobody', async () => {
  const files = { 'WhatsApp Chat with Kim.zip': await makeZip({ 'WhatsApp Chat with Kim.txt': '13/2/26, 15:05 - Kim: IMG-20260213-WA0001.jpg (file attached)\n' }), 'WhatsApp Chat with Lee.txt': '13/2/26, 15:05 - Lee: Hello\n' };
  const got = await arrive(files, { final: false });
  expect(got.waiting).toEqual([]);
  expect(got.items.filter((i) => i.kind === 'message')).toHaveLength(2);
  // Beside a text that came alone the file may still come.
  expect((await arrive({ 'WhatsApp Chat with Kim.txt': '13/2/26, 15:05 - Kim: IMG-20260213-WA0001.jpg (file attached)\n' }, { final: false })).waiting).toHaveLength(1);
});

describe('what is too large', () => {
  it('a message of more than 5 MB is none', async () => {
    const lines = ['13/2/26, 15:05 - Kim: a', ...Array.from({ length: 6 }, () => 'x'.repeat(1024 * 1024))];
    await expect(readAll(reader, [chat(lines)])).rejects.toThrow('a message of more than 5 MB');
    expect(await readAll(reader, [chat(lines.slice(0, 4))])).toHaveLength(1);
  });
  it('a small ZIP with millions of messages is refused in little time', { timeout: 300_000 }, async () => {
    const big = Buffer.alloc(60 * 1024 * 1024, '13/2/26, 10:05 - Kim: Hello\n');
    const from = performance.now();
    const got = await arrive({ 'WhatsApp Chat with Kim.zip': await makeZip({ 'WhatsApp Chat with Kim.txt': big.toString('latin1') }) }, { readers: ['whatsapp-export'] });
    expect(got.told).toEqual(['WhatsApp Chat with Kim.zip: "WhatsApp Chat with Kim.txt" holds more than 1,000,000 messages. That is too much to be read at once, and far more than WhatsApp exports of one chat.']);
    expect(got.items.map((i) => i.kind)).toEqual(['file']);
    expect(performance.now() - from).toBeLessThan(200_000);
  });
});
