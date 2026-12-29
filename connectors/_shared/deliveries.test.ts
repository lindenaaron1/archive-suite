/**
 * Deliveries as they come in for real: in the middle of being copied, with a part that never comes, with thousands of
 * files, before anybody has said which column is what, and in other character sets. All through the doors.
 */
import { describe, expect, it, vi } from 'vitest';
import { changeConnection } from '../../core/connections.js';
import { noDay, sameDelivery } from '../../core/feeds.js';
import { fileOf } from '../../core/intake.js';
import type { Item } from '../../core/item.js';
import { makeZip } from '../../core/parts.test-help.js';
import { allServices } from '../../core/services.js';
import { fixture } from '../../core/testkit.js';
import { columnsAre, feed, fromServer, intoFolder, makeTarGz, pgpPair, single, type Feed } from './feeds.test-help.js';

const HOUR = 3_600_000;
const HEAD = 'callid,start,caller,called,duration,file';
const TWO = `${HEAD}\n1,2026-03-02 10:00:00,5555550100,5555550101,60,a.wav\n2,2026-03-02 10:05:00,5555550100,5555550102,30,b.wav\n`;
const short = (items: readonly Item[]) => items.map((i) => `${i.sourceId} ${i.kind}${i.extra?.withoutAudio ? ' without audio' : ''}${i.extra?.withoutCallDetails ? ' without details' : ''}`).sort();
const waiting = (f: Feed) => [...f.intake.all.keys()].filter((k) => k.startsWith('intake/')).map((k) => k.split('/').slice(2).join('/')).sort();
const run = (f: Feed) => f.runToEnd(f.id);
const problem = async (f: Feed) => (await f.connection(f.id)).partError?.message;
const at = (folder: string, name: string) => fixture(`connectors/${folder}`, name);

describe('a delivery that is still being copied', () => {
  it('stays together in the folder until all of it has come, and no call is called silent', async () => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'calls.csv': TWO, 'a.wav': 'RIFF a' }, 0.1);
    await run(f);
    expect(short(single(f))).toEqual(['1 recording']);
    expect(waiting(f), 'what belongs together stays together').toEqual(['a.wav', 'calls.csv']);
    f.pass(HOUR / 2);
    await intoFolder(f, { 'b.wav': 'RIFF b' }, 0.1);
    await run(f);
    expect(short(single(f))).toEqual(['1 recording', '2 recording']);
    expect(waiting(f)).toEqual([]);
    f.pass(26 * HOUR);
    await run(f);
    expect(short(single(f))).toEqual(['1 recording', '2 recording']);
  });

  it('is the same on an SFTP server, where the files carry the time of the call', async () => {
    const s = await fromServer('asc', { 'calls.csv': TWO, 'a.wav': 'RIFF a' });
    try {
      s.feed.pass(48 * HOUR); // the files are two days old when they are seen for the first time
      await run(s.feed);
      expect(short(single(s.feed))).toEqual(['1 recording']);
      s.put('b.wav', 'RIFF b');
      s.feed.pass(HOUR / 2);
      await run(s.feed);
      s.feed.pass(26 * HOUR);
      await run(s.feed);
      expect(short(single(s.feed))).toEqual(['1 recording', '2 recording']);
    } finally {
      await s.close();
    }
  });

  it('isn\'t read again and again while nothing changes', async () => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'calls.csv': TWO, 'a.wav': 'RIFF a' });
    await run(f);
    const read = vi.spyOn(f.intake, 'stream');
    f.pass(HOUR / 2);
    await run(f);
    expect(read).not.toHaveBeenCalled();
    f.pass(26 * HOUR);
    await run(f);
    expect(read).toHaveBeenCalled();
    expect(short(single(f))).toEqual(['1 recording', '2 call without audio']);
  });
});

describe('one recording of a list never comes', () => {
  it.each([
    ['with a number for each call', TWO, 2],
    ['without a number', TWO.split('\n').map((l) => l.slice(l.indexOf(',') + 1)).join('\n'), 2],
  ])('only that call is called silent, %s', async (_name, table, items) => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'calls.csv': table, 'a.wav': 'RIFF a' });
    await run(f);
    f.pass(26 * HOUR);
    await run(f);
    expect(single(f)).toHaveLength(items);
    expect(single(f).map((i) => [i.kind, i.extra?.withoutAudio ?? false])).toEqual([['recording', false], ['call', true]]);
    expect(waiting(f)).toEqual([]);
  });

  it('a later list that names the calls again adds nothing', async () => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'monday.csv': TWO, 'a.wav': 'RIFF a', 'b.wav': 'RIFF b' });
    await run(f);
    await intoFolder(f, { 'tuesday.csv': `${TWO}3,2026-03-03 10:00:00,5555550100,5555550101,60,c.wav\n`, 'c.wav': 'RIFF c' });
    f.pass(HOUR);
    await run(f);
    expect(short(single(f))).toEqual(['1 recording', '2 recording', '3 recording']);
    expect(waiting(f), 'nothing of it waits').toEqual([]);
  });

  it('a call that was not recorded at all, as its list says, doesn\'t hold up the others', async () => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'calls.csv': TWO.replace('b.wav', ''), 'a.wav': 'RIFF a' });
    await run(f);
    expect(short(single(f))).toEqual(['1 recording', '2 call without audio']);
    expect(waiting(f)).toEqual([]);
  });

  it('is the same for Calabrio ONE', async () => {
    const f = await feed('calabrio');
    const FOLDER = 'scheduled-Service calls-20260302-0615';
    await intoFolder(f, { [`${FOLDER}/contacts.csv`]: at('calabrio', 'contacts.csv'), [`${FOLDER}/2000101.wav`]: 'RIFF first call' });
    await run(f);
    f.pass(26 * HOUR);
    await run(f);
    const calls = f.items().filter((i) => /^200010[12]$/.test(i.sourceId));
    expect(calls.map((i) => [i.sourceId, i.kind, (i.missing ?? []).length]).sort()).toEqual([['2000101', 'recording', 0], ['2000102', 'call', 1]]);
  });
});

describe('more files than one page of the list', () => {
  it('finds the call details behind 1,200 recordings', { timeout: 120_000 }, async () => {
    const f = await feed('avaya', { door: 's3' });
    const names = Array.from({ length: 1200 }, (_x, i) => String(i).padStart(4, '0'));
    await intoFolder(f, { ...Object.fromEntries(names.map((n) => [`audio/${n}.wav`, `RIFF${n}`])), 'calls.csv': `${HEAD}\n${names.map((n) => `${n},2026-03-02 10:00:00,5555550100,5555550101,60,${n}.wav`).join('\n')}\n` });
    await run(f);
    const got = single(f);
    expect(got).toHaveLength(1200);
    expect(got.every((i) => i.kind === 'recording' && !i.extra?.withoutCallDetails)).toBe(true);
    expect(waiting(f)).toEqual([]);
  });

  it('keeps every contact of a large export of Calabrio ONE with its recording', { timeout: 120_000 }, async () => {
    const [head, line] = at('calabrio', 'contacts.csv').toString('utf8').split('\n');
    const FOLDER = 'scheduled-Service calls-20260302-0615';
    const ids = Array.from({ length: 600 }, (_x, i) => String(3_000_000 + i));
    const f = await feed('calabrio');
    await intoFolder(f, {
      ...Object.fromEntries(ids.flatMap((id) => [[`${FOLDER}/${id}.wav`, `RIFF ${id}`], [`${FOLDER}/${id}.json`, JSON.stringify({ phrases: [{ speaker: 'Agent', text: `Hello ${id}` }] })]])),
      [`${FOLDER}/contacts.csv`]: `${[head, ...ids.map((id) => line.replace('2000101', id))].join('\n')}\n`,
    });
    await run(f);
    expect(single(f)).toHaveLength(600);
    expect(single(f).every((i) => i.kind === 'recording' && !i.missing && i.text === `Agent: Hello ${i.sourceId}`)).toBe(true);
  });

  it('says so instead of reading a part, when there are more than it can take', { timeout: 60_000 }, async () => {
    const f = await feed('avaya', { door: 's3' });
    vi.spyOn(f.intake, 'list').mockImplementation(async (prefix, o) => {
      const from = Number(o?.after ?? 0);
      return { files: Array.from({ length: 1000 }, (_x, i) => ({ key: `${prefix}${from + i}.wav`, size: 4, modified: '2026-03-02T11:00:00Z' })), next: String(from + 1000) };
    });
    expect((await f.run(f.id)).state).toBe('failed');
    expect((await f.connection(f.id)).lastError).toMatchObject({ kind: 'setup', message: expect.stringContaining('More than 20,000 files wait here.') });
    expect(f.items()).toEqual([]);
  });
});

describe('files that come before the columns are chosen', () => {
  const odd = 'wann,anrufer,ziel,sek,wav\n2026-03-02 10:00:00,5555550100,5555550101,60,a.wav\n2026-03-02 11:00:00,5555550100,5555550102,60,b.wav\n';
  it('wait with their recordings, however long it takes, and are read then', async () => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'calls.csv': odd, 'a.wav': 'RIFF a', 'b.wav': 'RIFF b' });
    await run(f);
    expect(f.items()).toEqual([]);
    expect(waiting(f)).toEqual(['a.wav', 'b.wav', 'calls.csv']);
    expect((await f.connection(f.id)).partError).toMatchObject({ kind: 'format', part: 'calls.csv', message: expect.stringMatching(/not clear which column holds: Start of the call.*The file waits and is read then\./) });
    f.pass(20 * 24 * HOUR);
    await run(f);
    expect(waiting(f)).toHaveLength(3);
    await columnsAre(f, { columns: { start: 'wann', caller: 'anrufer', called: 'ziel', length: 'sek', file: 'wav' } });
    await run(f);
    expect(single(f)).toMatchObject([{ kind: 'recording', recipients: [{ address: '5555550101' }] }, { kind: 'recording', recipients: [{ address: '5555550102' }] }]);
    expect(waiting(f)).toEqual([]);
    expect((await f.connection(f.id)).partError).toBeUndefined();
  });

  it('wait too when only the name of the recording is unclear', async () => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'calls.csv': TWO.replace('duration,file', 'duration,sound'), 'a.wav': 'RIFF a', 'b.wav': 'RIFF b' });
    await run(f);
    f.pass(26 * HOUR);
    await run(f);
    expect(f.items()).toEqual([]);
    await columnsAre(f, { columns: { id: 'callid', start: 'start', caller: 'caller', called: 'called', length: 'duration', file: 'sound' } });
    await run(f);
    expect(short(single(f))).toEqual(['1 recording', '2 recording']);
  });

  it('wait on an SFTP server as well, and in a feed of messages', async () => {
    const s = await fromServer('hearsay', { 'texts.csv': 'wann;wer;was\n2026-03-02 10:00;Kim;Hello\n' });
    try {
      await run(s.feed);
      expect(s.feed.items()).toEqual([]);
      await columnsAre(s.feed, { columns: { sentAt: 'wann', from: 'wer', text: 'was' } });
      s.feed.pass(HOUR);
      await run(s.feed);
      expect(single(s.feed)).toMatchObject([{ kind: 'message', text: 'Hello', sender: { name: 'Kim' } }]);
    } finally {
      await s.close();
    }
  });

  const right = { columns: { start: 'wann', caller: 'anrufer', called: 'ziel', length: 'sek', file: 'wav' } };
  /** What the table says stands on both recordings. */
  const whole = [
    { kind: 'recording', sentAt: '2026-03-02T10:00:00.000Z', sender: { address: '5555550100' }, recipients: [{ address: '5555550101' }] },
    { kind: 'recording', sentAt: '2026-03-02T11:00:00.000Z', sender: { address: '5555550100' }, recipients: [{ address: '5555550102' }] },
  ];
  it('wait on when a wrong column is chosen once, and are whole after the right choice', async () => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'calls.csv': odd, 'a.wav': 'RIFF a', 'b.wav': 'RIFF b' });
    await run(f);
    await columnsAre(f, { columns: { ...right.columns, start: 'Start' } });
    for (const hours of [1, 30, 40 * 24]) {
      f.pass(hours * HOUR);
      await run(f);
      expect(f.items()).toEqual([]);
      expect(waiting(f)).toEqual(['a.wav', 'b.wav', 'calls.csv']);
    }
    expect(await problem(f)).toMatch(/"calls\.csv" doesn't have the columns that were chosen on the page\. Choose the columns again\..*The file waits and is read then\./);
    await columnsAre(f, right);
    await run(f);
    expect(single(f)).toMatchObject(whole);
    expect(single(f).every((i) => !i.extra?.withoutCallDetails)).toBe(true);
    expect(waiting(f)).toEqual([]);
  });

  it('a second table of another kind waits, while the one that fits is read', async () => {
    const f = await feed('avaya', { door: 's3' });
    await columnsAre(f, right);
    await intoFolder(f, { 'calls.csv': odd, 'a.wav': 'RIFF a', 'b.wav': 'RIFF b' });
    await run(f);
    await intoFolder(f, { 'more.csv': 'when,who,whom,secs,sound\n2026-03-03 09:00:00,5555550100,5555550103,20,c.wav\n', 'c.wav': 'RIFF c' });
    f.pass(HOUR);
    await run(f);
    f.pass(26 * HOUR);
    await run(f);
    expect(single(f)).toMatchObject(whole);
    expect(waiting(f)).toEqual(['c.wav', 'more.csv']);
    expect(await problem(f)).toContain('make a second connection for the other kind');
  });

  it('a table that has other columns than the chosen ones is read by its usual names, and a list of something else waits', async () => {
    const f = await feed('avaya', { door: 's3' });
    await columnsAre(f, right);
    await intoFolder(f, { 'calls.csv': TWO, 'a.wav': 'RIFF a', 'b.wav': 'RIFF b' });
    await run(f);
    expect(short(single(f))).toEqual(['1 recording', '2 recording']);
    await intoFolder(f, { 'stock.csv': 'part,shelf,pieces\nscrew,4,200\n' });
    f.pass(HOUR);
    await run(f);
    expect(f.items().filter((i) => i.title === 'stock.csv')).toEqual([]);
    expect(waiting(f)).toEqual(['stock.csv']);
    expect(await problem(f)).toContain('"stock.csv" doesn\'t have the columns that were chosen');
  });

  it('headings that nobody knows wait without an end beside recordings, and the connection says how to get rid of them', async () => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'calls.csv': 'aa,bb,cc,dd,ee\n2026-03-02 10:00:00,5555550100,5555550101,60,a.wav\n2026-03-02 11:00:00,5555550100,5555550102,60,b.wav\n', 'a.wav': 'RIFF a', 'b.wav': 'RIFF b' });
    await run(f);
    f.pass(31 * 24 * HOUR);
    await run(f);
    expect(f.items()).toEqual([]);
    expect(await problem(f)).toMatch(/The file waits and is read then\. If it is no list of calls, take it out of the folder\./);
    await columnsAre(f, { columns: { start: 'aa', caller: 'bb', called: 'cc', length: 'dd', file: 'ee' } });
    await run(f);
    expect(single(f)).toMatchObject(whole);
  });

  it('in a feed of messages such a list waits 30 days, and the connection says so', async () => {
    const f = await feed('hearsay', { door: 's3' });
    await intoFolder(f, { 'list.csv': 'aa,bb\n1,2\n' });
    await run(f);
    expect(await problem(f)).toContain('The file waits, 30 days at most, and is read then.');
    expect(waiting(f)).toEqual(['list.csv']);
    f.pass(31 * 24 * HOUR);
    await run(f);
    expect(waiting(f)).toEqual([]);
    expect(f.items()).toMatchObject([{ kind: 'file', title: 'list.csv', extra: { unread: true } }]);
  });
});

describe('a chat in which somebody speaks of calls', () => {
  it('stays a chat', async () => {
    const f = await feed('hearsay', { door: 's3' });
    await intoFolder(f, { 'texts.csv': 'Date,From,To,Message\n2026-03-02 10:00,Pat,Kim,"I called you, Kim"\n2026-03-02 10:01,Kim,Pat,What was the duration of the call?\n' });
    await run(f);
    expect(single(f).map((i) => [i.kind, i.text])).toEqual([['message', 'I called you, Kim'], ['message', 'What was the duration of the call?']]);
    const ice = await feed('ice-chat', { door: 's3' });
    await intoFolder(ice, { 'ice.20260301.xml': at('ice-chat', 'ice.xml').toString('utf8').replace('52 at 53', 'I called you, the caller hung up. Duration was short.') });
    await run(ice);
    expect(single(ice).map((i) => i.text)).toContain('I called you, the caller hung up. Duration was short.');
    expect(single(ice).every((i) => i.kind === 'message')).toBe(true);
    expect((await ice.connection(ice.id)).lastError).toBeUndefined();
  });
  it('a folder for files of any kind keeps sound as files and makes no calls of it', async () => {
    const f = await feed('file-folder', { door: 's3' });
    await intoFolder(f, { 'song.mp3': 'ID3 made-up', 'list.csv': 'start,caller,called,duration\n2026-03-02 10:00,1,2,3\n' });
    await run(f);
    expect(f.items().map((i) => [i.kind, i.title]).sort()).toEqual([['file', 'list.csv'], ['file', 'song.mp3']]);
  });
  it('a folder for files of any kind reads a table by the columns that were chosen, and keeps every other table as a file', async () => {
    const f = await feed('file-folder', { door: 's3' });
    const notes = 'Wann,Wer,Was\n2026-03-02 10:00,Ada,Made-up words\n';
    await intoFolder(f, { 'before.csv': notes });
    await run(f);
    expect(f.items().map((i) => [i.kind, i.title])).toEqual([['file', 'before.csv']]);
    await columnsAre(f, { columns: { sentAt: 'Wann', from: 'Wer', text: 'Was' } });
    await intoFolder(f, { 'notes.csv': notes.replace('10:00', '11:00'), 'prices.csv': 'Thing,Price\nPen,2\n' });
    await run(f);
    expect(f.items().filter((i) => i.kind === 'message').map((i) => i.text)).toEqual(['Made-up words']);
    expect(f.items().filter((i) => i.kind === 'file').map((i) => i.title).sort()).toEqual(['before.csv', 'notes.csv', 'prices.csv']);
    expect((await f.connection(f.id)).partError).toBeUndefined();
    expect(waiting(f)).toEqual([]);
  });
});

describe('a folder for files of any kind after columns were chosen', () => {
  const chosen = { columns: { sentAt: 'Wann', from: 'Wer', text: 'Was' } };
  const after = async (files: Record<string, string>) => {
    const f = await feed('file-folder', { door: 's3' });
    await columnsAre(f, chosen);
    await intoFolder(f, files);
    await run(f);
    expect(waiting(f), 'nothing waits').toEqual([]);
    expect((await f.connection(f.id)).partError).toBeUndefined();
    return f.items().map((i) => [i.kind, i.kind === 'message' ? i.text : i.title, i.extra?.unread ?? false]);
  };
  it('keeps a table that lacks one of them as a file', async () => {
    expect(await after({ 'a.csv': 'Wann,Wer,Etwas\n2026-03-02 10:00,Ada,Words\n' })).toEqual([['file', 'a.csv', false]]);
  });
  it('keeps one that lacks a chosen column as a file also when a reader knows its headings, and says why', async () => {
    const f = await feed('file-folder', { door: 's3' });
    await columnsAre(f, { columns: { ...chosen.columns, title: 'Betreff' } });
    await intoFolder(f, { 'c.csv': 'Date,From,Message\n2026-03-02 10:00,Ada,Words\n' });
    await run(f);
    expect(waiting(f)).toEqual([]);
    expect(f.items().map((i) => [i.kind, i.title, i.extra?.unread])).toEqual([['file', 'c.csv', true]]);
    expect(await problem(f)).toMatch(/"c\.csv" doesn't have the columns that were chosen on the page\..* The file is kept as it is\.$/);
  });
  it('keeps broken records, and XML that isn\'t messages, as files without a word', async () => {
    expect((await after({ 'broken.json': '[{"a":1,"b":', 'x.xml': '<a><b c="1">x</b></a>' })).sort()).toEqual([['file', 'broken.json', false], ['file', 'x.xml', false]]);
  });
  it('reads records that leave out what is empty', async () => {
    expect(await after({ 'm.json': '[{"Wann":"2026-03-02T10:00:00Z","Was":"Out of JSON"}]' })).toContainEqual(['message', 'Out of JSON', false]);
  });
});

describe('other character sets than UTF-8', () => {
  const utf16 = (s: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
  it('a chat of ICE in ISO-8859-1 and in UTF-16', async () => {
    const xml = at('ice-chat', 'ice.xml').toString('utf8').replace('52 at 53', 'Grüße, 5 £ für Zoë');
    for (const data of [Buffer.from(xml.replace('encoding="UTF-8"', 'encoding="ISO-8859-1"'), 'latin1'), utf16(xml.replace('encoding="UTF-8"', 'encoding="UTF-16"'))]) {
      const f = await feed('ice-chat', { door: 's3' });
      await intoFolder(f, { 'ice.20260301.xml': data });
      await run(f);
      expect(single(f).map((i) => i.text)).toContain('Grüße, 5 £ für Zoë');
    }
  });
  it('the details of Verba in UTF-16, and the list of Calabrio ONE in the set of Windows', async () => {
    const v = await feed('verint-verba', { door: 's3' });
    await intoFolder(v, { 'day/c1.xml': utf16(at('verint-verba', 'call.xml').toString('utf8').replace(/encoding="[^"]*"/, 'encoding="UTF-16"')), 'day/c1.wav': 'RIFF' });
    await run(v);
    expect(single(v)).toHaveLength(1);
    expect(single(v)[0]).toMatchObject({ kind: 'recording' });
    expect(single(v)[0].extra?.withoutCallDetails).toBeUndefined();
    const c = await feed('calabrio');
    await intoFolder(c, { 'scheduled-x-1/contacts.csv': Buffer.from(at('calabrio', 'contacts.csv').toString('utf8').replace('Muster,Kim', 'Müller,Zoë'), 'latin1') }, 30);
    await run(c);
    expect(JSON.stringify(single(c).map((i) => i.recipients))).toContain('Zoë Müller');
  });
  it('call details and tables of messages in UTF-16', async () => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'calls.csv': utf16(TWO), 'a.wav': 'RIFF a', 'b.wav': 'RIFF b' });
    await run(f);
    expect(short(single(f))).toEqual(['1 recording', '2 recording']);
  });
  it('the set that an XML file names itself, also when it isn\'t the one of Windows for the west', async () => {
    const xml = at('ice-chat', 'ice.xml').toString('utf8');
    for (const [set, bytes, text] of [['ISO-8859-2', [0xbb, 0xf3, 0xb3, 0xe6], 'ťółć'], ['windows-1251', [0xcf, 0xf0, 0xe8], 'При']] as const) {
      const [before, after] = xml.replace('encoding="UTF-8"', `encoding="${set}"`).split('52 at 53');
      const f = await feed('ice-chat', { door: 's3' });
      await intoFolder(f, { 'ice.20260301.xml': Buffer.concat([Buffer.from(before, 'latin1'), Buffer.from(bytes), Buffer.from(after, 'latin1')]) });
      await run(f);
      expect(single(f).map((i) => i.text), set).toContain(text);
    }
  });
  it('tells the person when signs of a file are lost', async () => {
    const f = await feed('hearsay', { door: 's3' });
    await intoFolder(f, { 'texts.csv': Buffer.concat([Buffer.from('Date,From,To,Message\n2026-03-02 10:00,Pat,Kim,Grüße aus Köln über den Süden '), Buffer.from([0xff]), Buffer.from('\n')]) });
    await run(f);
    expect(single(f)).toHaveLength(1);
    expect((await f.connection(f.id)).partError?.message).toContain('One sign in "texts.csv" can\'t be read');
  });
});

describe('a later list that names calls again', () => {
  it.each([
    ['avaya', (n: number) => ({ 'long.csv': `${HEAD}\n${Array.from({ length: n }, (_x, i) => `${i},2026-03-02 10:00:00,5555550100,5555550101,60,${i}.wav\n`).join('')}` })],
    ['calabrio', (n: number) => ({ 'long.csv': `Contact ID,Contact Type,Calling Number,Called Number,Date,Time,Time Zone,Call Duration\n${Array.from({ length: n }, (_x, i) => `${700000 + i},CALL,5555550100,5555550101,02/03/2026,10:00:00,America/New_York,60\n`).join('')}` })],
    ['verint-verba', (n: number) => Object.fromEntries(Array.from({ length: n }, (_x, i) => [`${i}.xml`, `<?xml version="1.0"?><verbacdr><id>v${i}</id><start_time>2026-03-02 10:00:00</start_time><modality_id>voice</modality_id></verbacdr>`]))],
  ] as const)('asks for many of them at a time whether they are stored (%s)', async (service, files) => {
    const f = await feed(service, { door: 's3' });
    await intoFolder(f, files(100));
    // How often somebody has to wait for the table: questions that are on their way together count once.
    let [rounds, open] = [0, 0];
    const get = f.table.get.bind(f.table);
    vi.spyOn(f.table, 'get').mockImplementation((async (pk: string, sk: string) => {
      if (!pk.startsWith('SRC#')) return get(pk, sk);
      if (open++ === 0) rounds += 1;
      await new Promise((r) => setTimeout(r, 1));
      open -= 1;
      return get(pk, sk);
    }) as typeof get);
    await run(f);
    expect(rounds).toBe(4);
    // A day later they are stored without their recordings, and the same files bring nothing new.
    f.pass(26 * HOUR);
    await run(f);
    const before = short(single(f));
    expect(before).toHaveLength(100);
    await intoFolder(f, files(100), 48);
    f.pass(HOUR);
    await run(f);
    expect(short(single(f))).toEqual(before);
    expect(waiting(f)).toEqual([]);
  });
  it('makes no second version of a contact of Calabrio ONE without its recording', async () => {
    const f = await feed('calabrio');
    const list = at('calabrio', 'contacts.csv');
    await intoFolder(f, { 'scheduled-x-1/contacts.csv': list, 'scheduled-x-1/2000101.wav': 'RIFF 1', 'scheduled-x-1/2000102.wav': 'RIFF 2' });
    await run(f);
    const now = () => f.items().filter((i) => /^200010[12]$/.test(i.sourceId)).map((i) => [i.sourceId, i.kind, i.versionNumber, i.missing?.length ?? 0]).sort();
    expect(now()).toEqual([['2000101', 'recording', 1, 0], ['2000102', 'recording', 1, 0]]);
    await intoFolder(f, { 'scheduled-x-2/contacts.csv': list });
    f.pass(HOUR);
    await run(f);
    f.pass(26 * HOUR);
    await run(f);
    expect(now()).toEqual([['2000101', 'recording', 1, 0], ['2000102', 'recording', 1, 0]]);
  });
  it('keeps the words of a call of Verba that come alone, long after the call', async () => {
    const f = await feed('verint-verba', { door: 's3' });
    await intoFolder(f, { 'day/c1.xml': at('verint-verba', 'call.xml'), 'day/c1.wav': 'RIFF' });
    await run(f);
    await intoFolder(f, { 'day2/c1.xml': at('verint-verba', 'call.xml'), 'day2/c1.vtr': await makeZip({ 'c1.json': JSON.stringify({ provider: 'example', language: 'en-US', words: [{ word: 'Good', speaker: 'Pat', time: 0.1 }, { word: 'morning.', speaker: 'Pat', time: 0.4 }] }) }) }, 48);
    f.pass(HOUR);
    await run(f);
    expect(f.items().filter((i) => i.extra?.withoutCallDetails).map((i) => [i.title, Boolean(i.text)])).toEqual([['c1.vtr', true]]);
    expect(single(f)).toHaveLength(1);
  });
  it('makes no second version of a call of Verba without its sound', async () => {
    const f = await feed('verint-verba', { door: 's3' });
    await intoFolder(f, { 'day/c1.xml': at('verint-verba', 'call.xml'), 'day/c1.wav': 'RIFF' });
    await run(f);
    const now = () => single(f).map((i) => [i.sourceId, i.kind, i.versionNumber, i.missing?.length ?? 0, i.extra?.withoutAudio]);
    const before = now();
    expect(before).toHaveLength(1);
    await intoFolder(f, { 'day2/c1.xml': at('verint-verba', 'call.xml') });
    f.pass(HOUR);
    await run(f);
    f.pass(26 * HOUR);
    await run(f);
    expect(now()).toEqual(before);
  });
});

it('a day of Bloomberg waits as a whole while its package is locked for another key', async () => {
  const mine = await pgpPair();
  const other = await pgpPair();
  const f = await feed('bloomberg', { door: 's3', pgpKey: mine.privateKey, pgpPassphrase: 'made-up-pass' });
  await intoFolder(f, { 'f123.ib19.260302.xml.gpg': await mine.lock(at('bloomberg', 'f123.ib19.260302.xml')), 'f123.ib19.att.260302.tar.gz.gpg': await other.lock(await makeTarGz({ '5E3F00A1B2C3.pdf': '%PDF made-up runs' })) });
  await run(f);
  f.pass(26 * HOUR);
  await run(f);
  expect(waiting(f)).toHaveLength(2);
  expect(f.items().filter((i) => i.missing?.length)).toEqual([]);
  expect(await problem(f)).toContain('30 days at most');
});

describe('a file that is locked for another key', () => {
  const start = async () => {
    const [mine, other] = [await pgpPair(), await pgpPair()];
    const f = await feed('bloomberg', { door: 's3', pgpKey: mine.privateKey, pgpPassphrase: 'made-up-pass' });
    await intoFolder(f, { 'f123.ib19.260302.xml.gpg': await mine.lock(at('bloomberg', 'f123.ib19.260302.xml')) });
    const alien = await other.lock('something made up');
    let now = 0;
    /** The days on which such a file comes too, and a look at the folder on each. */
    const days = async (on: readonly number[], name: (day: number) => string) => {
      for (const day of on) {
        f.pass((day - now) * 24 * HOUR);
        now = day;
        await intoFolder(f, { [name(day)]: alien });
        await f.run(f.id);
      }
    };
    return { f, days, lacking: () => single(f).filter((i) => i.missing?.length).length };
  };
  it('holds back nothing of another day, however many of them come', async () => {
    const { f, days, lacking } = await start();
    await days([0, 1, 2], (day) => `f999.msg.26040${day + 1}.xml.gpg`);
    expect(lacking()).toBe(1);
    expect(waiting(f).filter((n) => n.startsWith('f123'))).toEqual([]);
    expect(waiting(f)).toHaveLength(3);
  });
  it('holds back its own day for 30 days at most, and says that messages wait with it', async () => {
    const { f, days, lacking } = await start();
    await days([0, 15, 29], (day) => `f999.msg.260302.${day}.xml.gpg`);
    expect(lacking()).toBe(0);
    expect(await problem(f)).toMatch(/The file waits, 30 days at most, and is read when the right key is entered\. 1 file with messages waits with it\./);
    await days([31], (day) => `f999.msg.260302.${day}.xml.gpg`);
    expect(lacking()).toBe(1);
    expect(waiting(f).filter((n) => n.startsWith('f123'))).toEqual([]);
  });
  it('is said to be one that couldn\'t be opened', async () => {
    const [mine, other] = [await pgpPair(), await pgpPair()];
    const f = await feed('bloomberg', { door: 's3', pgpKey: mine.privateKey, pgpPassphrase: 'made-up-pass' });
    await intoFolder(f, { 'f123.ib19.260302.xml.gpg': await other.lock('something made up') });
    expect((await f.run(f.id)).state).toBe('failed');
    expect((await f.connection(f.id)).lastError?.message).toMatch(/^The PGP file couldn't be opened: it was made for another key/);
  });
  it('is one part with a problem as long as the key opens the others, and good files are read at every look', { timeout: 60_000 }, async () => {
    const [mine, other] = [await pgpPair(), await pgpPair()];
    const f = await feed('file-folder', { door: 's3', pgpKey: mine.privateKey, pgpPassphrase: 'made-up-pass' });
    const table = (n: number) => `Date,From,To,Message\n2026-03-02 09:00:00,pat@example.com,kim@example.net,Day ${n}\n`;
    await intoFolder(f, { 'alien.csv.gpg': await other.lock('something made up'), 'good-0.csv.gpg': await mine.lock(table(0)) });
    for (let day = 1; day <= 34; day++) {
      for (let look = 0; look < 4; look++) {
        expect((await f.run(f.id)).state).toBe('done');
        f.pass(6 * HOUR);
      }
      expect(single(f)).toHaveLength(day);
      await intoFolder(f, { [`good-${day}.csv.gpg`]: await mine.lock(table(day)) });
    }
    expect(f.mails.map((m) => m.subject)).toEqual([expect.stringContaining('has a problem with one part'), expect.stringContaining('works again')]);
    expect(f.mails[0].text).toContain('alien.csv.gpg');
    // Another key is entered. It has opened nothing yet, so it may be the wrong one.
    await changeConnection(f.deps, f.entry, await f.connection(f.id), { fields: { pgpKey: other.privateKey } });
    f.pass(HOUR);
    expect((await f.run(f.id)).state).toBe('failed');
  });
  it('belongs to the day in its name, not to a number of the firm that looks like one', async () => {
    const names = ['f260315.msg.260302.xml.gpg', 'f260315.ib19.260302.xml.gpg', 'f260315.msg.260405.xml.gpg'];
    expect(noDay(names)).toBe('260315');
    expect(noDay(['f123.msg.260302.xml', 'f123.ib19.260302.xml'])).toBeUndefined();
    expect(noDay(['260302/260302-1.wav', 'calls-260302.csv'])).toBeUndefined();
    const files = names.map((n) => fileOf(n, new Uint8Array()));
    const same = (a: number, b: number) => sameDelivery(files[a], files[b], () => 0, noDay(names));
    expect([same(0, 1), same(0, 2)]).toEqual([true, false]);
    // On the day itself it stands there twice.
    expect(sameDelivery(fileOf('f260315.msg.260315.xml', new Uint8Array()), fileOf('f260315.ib19.260315.xml', new Uint8Array()), () => 0, '260315')).toBe(true);
    const [mine, other] = [await pgpPair(), await pgpPair()];
    const f = await feed('bloomberg', { door: 's3', pgpKey: mine.privateKey, pgpPassphrase: 'made-up-pass' });
    await intoFolder(f, { 'f260315.ib19.260302.xml.gpg': await mine.lock(at('bloomberg', 'f123.ib19.260302.xml')), 'f260315.msg.260405.xml.gpg': await other.lock('something made up') });
    await run(f);
    f.pass(26 * HOUR);
    await run(f);
    expect(waiting(f)).toEqual(['f260315.msg.260405.xml.gpg']);
  });
  it('belongs to what names the same day, or came within a day of it', () => {
    const file = (name: string, hours: number) => ({ ...fileOf(name, new Uint8Array()), hours });
    const same = (a: ReturnType<typeof file>, b: ReturnType<typeof file>) => sameDelivery(a, b, (f) => (f as typeof a).hours * HOUR);
    expect(same(file('f123.ib19.260302.xml', 1), file('f123.ib19.att.20260302.tar.gz.gpg', 400))).toBe(true);
    expect(same(file('2026-03-02/a.csv', 1), file('b_202603021412.gpg', 400))).toBe(true);
    expect(same(file('f123.ib19.260302.xml', 1), file('f123.ib19.260303.xml.gpg', 1))).toBe(false);
    expect(same(file('calls.csv', 1), file('sound.zip.gpg', 20))).toBe(true);
    expect(same(file('calls.csv', 1), file('sound.zip.gpg', 30))).toBe(false);
    expect(same(file('5555550100.csv', 1), file('2000101.gpg', 30))).toBe(false);
  });
});

it('a list of something else beside recordings says how many of them wait with it', async () => {
  const f = await feed('avaya', { door: 's3' });
  await intoFolder(f, { 'stock.csv': 'part,shelf,pieces\nscrew,4,200\n', ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`${n}.wav`, `RIFF ${n}`])) });
  await run(f);
  expect(waiting(f)).toHaveLength(6);
  expect(await problem(f)).toMatch(/take it out of the folder\. 5 recordings wait with it\.$/);
  for (const n of [2, 3, 4, 5]) f.intake.all.delete(`intake/${f.id}/${n}.wav`);
  f.pass(HOUR);
  await run(f);
  expect(await problem(f)).toMatch(/ 1 recording waits with it\.$/);
  await f.intake.remove(`intake/${f.id}/1.wav`);
  f.pass(HOUR);
  await run(f);
  expect(await problem(f)).toMatch(/take it out of the folder\.$/);
});

it('recordings that lie in the same package as such a list are counted too, and the package is named', async () => {
  const f = await feed('avaya', { door: 's3' });
  await intoFolder(f, { 'day.zip': await makeZip({ 'stock.csv': 'part,shelf,pieces\nscrew,4,200\n', '1.wav': 'RIFF 1', '2.wav': 'RIFF 2' }), '3.wav': 'RIFF 3' });
  await run(f);
  expect(waiting(f)).toHaveLength(2);
  expect(await problem(f)).toMatch(/If it is no list of calls, take "day\.zip" out of the folder\. 3 recordings wait with it\.$/);
});

describe('packages', () => {
  it('a list in one ZIP finds its recordings in another one', async () => {
    const f = await feed('avaya', { door: 's3' });
    await intoFolder(f, { 'details.zip': await makeZip({ 'calls.csv': TWO }), 'sound.zip': await makeZip({ 'a.wav': 'RIFF a' }) });
    await run(f);
    expect(short(single(f))).toEqual(['1 recording']);
    expect(waiting(f)).toEqual(['details.zip', 'sound.zip']);
    await intoFolder(f, { 'more.zip': await makeZip({ 'b.wav': 'RIFF b' }) });
    f.pass(HOUR);
    await run(f);
    expect(short(single(f))).toEqual(['1 recording', '2 recording']);
    expect(waiting(f)).toEqual([]);
  });
});

it('only the rows of recordings let the reader for sound and lists of calls take part', () => {
  const rows = allServices({ demo: true }).all.map((e) => e.about);
  expect(rows.filter((r) => r.type !== 'recordings' && r.readers?.includes('recordings')).map((r) => r.id)).toEqual([]);
  // A row that names no reader lets all of them try. That is right only where files of any kind come.
  expect(rows.filter((r) => r.type === 'feed' && !r.readers?.length && r.doors?.some((d) => ['s3', 'sftp', 'email', 'webhook'].includes(d))).map((r) => r.id)).toEqual(['file-folder']);
});

it('tells the person after how many days without a file something is wrong, as the row says it', () => {
  const days = (id: string) => allServices({ demo: true }).get(id)!.connector!.quietDays;
  // A weekend and a holiday; a service that keeps its chats for five days only; files that a person lays down; and a row that leaves it to the settings.
  expect([days('bloomberg'), days('ice-chat'), days('wecom'), days('ooma'), days('slack-export'), days('other-recordings')]).toEqual([5, 5, 3, 0, 0, undefined]);
});
