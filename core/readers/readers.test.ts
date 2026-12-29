import { describe, expect, it } from 'vitest';
import type { Captured, Problem } from '../contract.js';
import { csvRecords } from '../csv.js';
import { describeReader, madeUpFile, readAll, readerCtx } from '../testkit.js';
import csv from './csv.js';
import json from './json.js';
import { jsonObjects } from './_json-objects.js';
import { DEEPEST } from './_json-text.js';
import { sameAddress } from './_mapping.js';
import mail, { addresses, mailHeaders, mboxMails } from './mail.js';
import recordings from './recordings.js';

const note = madeUpFile('notes.txt', 'Just a note.');
const table = 'Date;From;To;Message;Direction\r\n"3/2/26, 9:15 AM";+1 555 555 0100;Kim Muster;"Hello; Kim";Sent\r\n"3/2/26, 9:16 AM";Kim Muster;+1 555 555 0100;"Two\r\nlines";Received\r\n"3/2/26, 9:16 AM";Kim Muster;+1 555 555 0100;"Two\r\nlines";Received\r\n';
describeReader({
  reader: csv, files: [madeUpFile('chat.csv', table)], items: 3, foreign: note, broken: [madeUpFile('chat.csv', 'no columns here\r\n')], attachment: { none: 'A table holds text only.' },
  look: (l) => {
    expect(l[0]).toMatchObject({ text: 'Hello; Kim', direction: 'out', sentAt: '2026-03-02T14:15:00.000Z', recipients: [{ name: 'Kim Muster' }] });
    expect(l[1]).toMatchObject({ text: 'Two\r\nlines', direction: 'in' });
    expect(l[1].original.data).toContain('Date;From');
  },
});

const records = JSON.stringify({ export: { made: '2026-03-02', messages: [
  { id: 'a', sentAt: '2026-03-01T10:00:00Z', from: { name: 'Pat', address: 'pat@example.com' }, to: [{ address: 'kim@example.net' }], text: 'Hi', files: [{ name: 'x.txt', data: Buffer.from('file').toString('base64') }] },
  { id: 'b', sentAt: 1772445600, from: { address: 'kim@example.net' }, to: [{ address: 'pat@example.com' }], text: 'Hello' },
] } });
describeReader({
  reader: json, files: [madeUpFile('m.json', records)], items: ['a', 'b'], foreign: note, broken: [madeUpFile('m.json', records.slice(0, -20))], attachment: { name: 'x.txt', data: 'file' },
  look: (l) => expect(l.map((x) => [x.direction, x.sentAt])).toEqual([['out', '2026-03-01T10:00:00.000Z'], ['in', '2026-03-02T10:00:00.000Z']]),
});

const eml = (id: string, more = '', body = 'Hello Kim\r\n') => `From: Pat <pat@example.com>\r\nTo: Kim <kim@example.net>\r\nSubject: Lunch ${id}\r\nDate: Mon, 02 Mar 2026 09:00:00 -0500\r\nMessage-ID: <${id}@example.com>\r\n${more}MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`;
const withFile = `From: Kim <kim@example.net>\r\nTo: pat@example.com\r\nSubject: Picture\r\nDate: Mon, 02 Mar 2026 10:00:00 -0500\r\nMessage-ID: <p@example.net>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\nContent-Type: text/plain\r\n\r\nSee this.\r\n--x\r\nContent-Type: image/png; name=a.png\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename=a.png\r\n\r\n${Buffer.from('not really a picture').toString('base64')}\r\n--x--\r\n`;
const box = `From pat@example.com Mon Mar  2 09:00:00 2026\n${eml('1').replace(/\r\n/g, '\n')}\n>From here on it is quoted.\n\nFrom kim@example.net Mon Mar  2 10:00:00 2026\n${withFile.replace(/\r\n/g, '\n')}\n`;
describeReader({
  reader: mail, files: [madeUpFile('all.mbox', box)], items: 2, foreign: note, broken: [madeUpFile('all.mbox', 'This is not a mailbox.\n')], attachment: { name: 'a.png', data: 'not really a picture' },
  look: (l) => {
    expect(l[0]).toMatchObject({ direction: 'out', title: 'Lunch 1', sentAt: '2026-03-02T14:00:00.000Z' });
    expect(l[0].text).toContain('\nFrom here on');
    expect(l[1]).toMatchObject({ direction: 'in' });
  },
});

describe('journal copies', () => {
  const lines = 'Sender: pat@example.com\r\nSubject: Lunch 1\r\nMessage-Id: <1@example.com>\r\nTo: kim@example.net\r\nBcc: robin@example.org\r\n';
  const reportOf = (text = lines, from = 'journal@example.com', more = '') => `From: ${from}\r\nTo: archive@example.org\r\nSubject: Report\r\nMessage-ID: <1@example.com>\r\nX-MS-Journal-Report:\r\n${more}MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=j\r\n\r\n--j\r\nContent-Type: text/plain\r\n\r\n${text}\r\n--j\r\nContent-Type: message/rfc822\r\n\r\n${eml('1')}\r\n--j--\r\n`;
  it('opens a report and finds hidden recipients', async () => {
    const [i] = await readAll(mail, [madeUpFile('r.eml', reportOf())], { openReports: 'journal@example.com' });
    expect(i).toMatchObject({ title: 'Lunch 1', extra: { blindCopyTo: 'robin@example.org' }, original: { name: 'journal report.eml' } });
    expect(i.recipients?.map((r) => r.address)).toEqual(['kim@example.net', 'robin@example.org']);
    expect(i.extra?.reportedBy).toBe('journal@example.com');
    expect(i.extra?.senderDoubt).toBeUndefined();
  });
  it('keeps a report that nothing proves as the mail it is, under a number of its own', async () => {
    const [real] = await readAll(mail, [madeUpFile('1.eml', eml('1'))]);
    const [i] = await readAll(mail, [madeUpFile('r.eml', reportOf(lines, 'm@forger.example.net'))]);
    expect(i).toMatchObject({ title: 'Report', direction: 'in', sender: { address: 'm@forger.example.net' }, original: { name: 'message.eml' }, attachments: [{ name: 'attached e-mail 1.eml', type: 'message/rfc822' }] });
    expect(i.extra?.senderDoubt).toContain('Nothing proves that it comes from your mail service.');
    expect(i.extra?.reportedBy).toBeUndefined();
    expect(i.sourceId).not.toBe(real.sourceId);
    // In the person's own name it doesn't count as sent by them.
    const [own] = await readAll(mail, [madeUpFile('r.eml', reportOf(lines, 'pat@example.com'))]);
    expect(own.direction).toBeUndefined();
    expect(own.sourceId).not.toBe(real.sourceId);
    expect(own.extra?.senderDoubt).toBeTruthy();
    // An ordinary mail with nothing in it to be opened stays an ordinary mail.
    const [plain] = await readAll(mail, [madeUpFile('p.eml', eml('1', 'X-MS-Journal-Report:\r\n'))]);
    expect(plain).toMatchObject({ sourceId: real.sourceId, direction: 'out' });
    expect(plain.extra?.senderDoubt).toBeUndefined();
  });
  it('opens only what has the form of a report, for a returned mail carries the mail of somebody else too', async () => {
    for (const text of ['Your message couldn\'t be delivered.\r\n', `Your message couldn't be delivered.\r\n${lines}`, lines.replace('<1@', '<2@'), 'Sender: pat@example.com\r\nSubject: Lunch 1\r\n\r\nMessage-Id: <1@example.com>\r\n', '']) {
      const [i] = await readAll(mail, [madeUpFile('r.eml', reportOf(text))], { openReports: 'journal@example.com' });
      expect(i.title, text).toBe('Report');
      expect(i.extra?.senderDoubt, text).toBeTruthy();
      expect(i.extra?.journalReport, text).toBeUndefined();
    }
    // A subject of the mail itself can't keep it from being opened.
    const [i] = await readAll(mail, [madeUpFile('r.eml', reportOf(lines.replace('Subject: Lunch 1', 'Subject: Message-ID: <x@forger.example.net>')))], { openReports: 'journal@example.com' });
    expect(i.title).toBe('Lunch 1');
  });
  it('opens a report also where the mail in it has an odd number or none, or is to be shown among the words', async () => {
    const other = (from: string, to: string) => (text: string) => text.replaceAll(from, to);
    for (const [what, change] of [
      ['no number', (t) => t.replace('Message-Id: <1@example.com>\r\n', '').replace(/(rfc822[^]*?)Message-ID: <1@example\.com>\r\n/, '$1')],
      ['a blank in it', other('<1@example.com>', '<1 one@example.com>')],
      ['inline', other('Content-Type: message/rfc822\r\n', 'Content-Type: message/rfc822\r\nContent-Disposition: inline\r\n')],
    ] as ReadonlyArray<readonly [string, (t: string) => string]>) {
      const text = change(reportOf());
      expect(text, what).not.toBe(reportOf());
      expect((await readAll(mail, [madeUpFile('r.eml', text)], { openReports: 'journal@example.com' }))[0], what).toMatchObject({ title: 'Lunch 1', extra: { reportedBy: 'journal@example.com' } });
      // Unopened it says that it has the form of one.
      expect((await readAll(mail, [madeUpFile('r.eml', text)]))[0].extra, what).toMatchObject({ journalReport: 'not opened', senderDoubt: expect.stringContaining('Nothing proves') });
    }
  });
  it('gives two reports that nothing proves a number each, though they name the same one', async () => {
    const [a] = await readAll(mail, [madeUpFile('a.eml', reportOf())]);
    const [b] = await readAll(mail, [madeUpFile('b.eml', reportOf(`${lines}Cc: kim@example.org\r\n`))]);
    expect(a.sourceId).not.toBe(b.sourceId);
  });
  it('shows the mail that came and not the one in it, in a copy of Google too', async () => {
    const [i] = await readAll(mail, [madeUpFile('g.eml', reportOf('Pay to this new account: 12345\r\n', 'm@forger.example.net', 'X-Gm-Original-To: pat@example.com\r\n'))], { googleCopies: true });
    expect(i).toMatchObject({ title: 'Report', text: expect.stringContaining('Pay to this new account'), extra: { blindCopyTo: 'pat@example.com' } });
  });
  it('takes no hidden recipient from a line that the sender wrote', async () => {
    const toPat = withFile.replace('MIME-Version', 'X-Gm-Original-To: robin@example.com\r\nX-Gm-Original-To: press@paper.example.org\r\nMIME-Version');
    const only = withFile.replace('MIME-Version', 'X-Gm-Original-To: press@paper.example.org\r\nMIME-Version');
    const hidden = async (text: string, o?: Parameters<typeof readAll>[2]) => (await readAll(mail, [madeUpFile('g.eml', text)], o))[0].extra?.blindCopyTo;
    // Google's own line stands above the one that came with the mail.
    for (const o of [undefined, { googleCopies: true }]) expect(await hidden(toPat, o)).toBe('robin@example.com');
    // A stranger can send straight to the archive too, and then names only people of the person's own domain.
    for (const o of [undefined, { googleCopies: true }]) expect(await hidden(only, o)).toBeUndefined();
    expect(await hidden(only, { googleCopies: true, account: 'archive', own: [] })).toBe('press@paper.example.org');
    expect(await hidden(only, { account: 'archive', own: [] })).toBeUndefined();
    expect(await hidden(toPat, { googleCopies: false })).toBeUndefined();
    // A private address at a provider is no domain of the person's own, and takes nothing away from the others.
    const provider = 'gmail.com';
    const at = { account: 'pat@example.com', own: [`pat.private@${provider}`, 'pat@second.example.org'] };
    const to = (address: string) => withFile.replace('MIME-Version', `X-Gm-Original-To: ${address}\r\nMIME-Version`);
    expect(await hidden(to('robin@example.com'), at)).toBe('robin@example.com');
    expect(await hidden(to('robin@second.example.org'), at)).toBe('robin@second.example.org');
    expect(await hidden(to(`robin.private@${provider}`), at)).toBeUndefined();
  });
  it('never makes one of two copies for hidden recipients, also where nothing proves the names', async () => {
    const copy = async (to: string) => (await readAll(mail, [madeUpFile('g.eml', withFile.replace('MIME-Version', `X-Gm-Original-To: ${to}\r\nMIME-Version`))]))[0];
    const copies = [await copy('robin@third.example.org'), await copy('press@third.example.org'), await copy('robin@example.com')];
    expect(new Set(copies.map((c) => c.sourceId)).size).toBe(3);
    expect(copies.map((c) => c.extra?.blindCopyUnproven)).toEqual(['robin@third.example.org', 'press@third.example.org', undefined]);
    expect(copies[0].recipients?.some((r) => r.address === 'robin@third.example.org')).toBe(false);
  });
  it('keeps the copy for a hidden recipient beside the usual one', async () => {
    const [a] = await readAll(mail, [madeUpFile('a.eml', eml('1', 'X-Gm-Original-To: kim@example.net\r\n'))]);
    const [b] = await readAll(mail, [madeUpFile('b.eml', eml('1', 'X-Gm-Original-To: robin@example.org\r\n'))]);
    expect(a.sourceId).not.toBe(b.sourceId);
    expect(b.extra?.blindCopyTo).toBe('robin@example.org');
  });
  it('splits a mailbox the same way whatever the pieces', async () => {
    const all = async (size: number) => {
      const out: string[] = [];
      const b = Buffer.from(box);
      for await (const m of mboxMails((async function* () { for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size); })())) out.push(m.toString());
      return out;
    };
    const whole = await all(1e6);
    expect(whole).toHaveLength(2);
    for (const size of [1, 7, 100]) expect(await all(size)).toEqual(whole);
  });
});

const audio = Buffer.from('RIFF made-up audio');
const calls = 'Start Time,Caller,Called Number,Duration,Recording File,Call ID\n2026-03-02 09:00:00,+15555550100,+15555550123,1:02,calls/one.wav,77\n2026-03-02 10:00:00,+15555550123,+15555550100,0:05,two.wav,78\n';
describeReader({
  reader: recordings, files: [madeUpFile('2026/calls.csv', calls), madeUpFile('2026/ONE.wav', audio), madeUpFile('2026/two.wav', 'RIFF two')], items: ['77', '78'], foreign: note,
  broken: [madeUpFile('calls.xml', '<calls><call>')], attachment: { name: 'call details.json', data: JSON.stringify({ 'Start Time': '2026-03-02 09:00:00', Caller: '+15555550100', 'Called Number': '+15555550123', Duration: '1:02', 'Recording File': 'calls/one.wav', 'Call ID': '77' }, null, 1) },
  look: (l) => expect(l[0]).toMatchObject({ kind: 'recording', sentAt: '2026-03-02T14:00:00.000Z', direction: 'out', extra: { seconds: 62 } }),
});
describe('recordings', () => {
  it('goes on after a damaged details file, which is kept as it is', async () => {
    const good = 'call_time,calling_number,dialed_number,duration,file_name\n2026-03-02 09:00:00,5550100,5550101,PT1M5S,b.wav\n';
    const faults: string[] = [];
    const ctx = { account: 'a', own: [], timeZone: 'UTC', final: true, now: () => new Date('2026-03-03T00:00:00Z'), wait: () => undefined, log: () => undefined, fault: (f: { name: string }, err: unknown) => void faults.push(`${f.name}: ${(err as Problem).kind}`) };
    const got: Captured[] = [];
    for await (const c of recordings.read(ctx, [madeUpFile('a.json', '{"calls": [ this is not JSON'), madeUpFile('b.csv', good), madeUpFile('b.wav', 'RIFF b')])) got.push(c);
    expect(faults).toEqual(['a.json: format']);
    // The usual names of the columns are known, and so is a length written the ISO way.
    expect(got).toMatchObject([{ kind: 'recording', title: 'b.wav', sentAt: '2026-03-02T09:00:00.000Z', sender: { address: '5550100' }, recipients: [{ address: '5550101' }], extra: { seconds: 65, detailsFrom: 'b.csv' } }]);
    // A reader context without the new help behaves as before: the fault is thrown.
    const { fault: _fault, ...old } = ctx;
    await expect((async () => { for await (const _c of recordings.read(old, [madeUpFile('a.json', '{"calls": [ this is not JSON'), madeUpFile('b.csv', good)])) void _c; })()).rejects.toMatchObject({ kind: 'format' });
  });
  it('guesses the columns of the usual names', async () => {
    const table = 'call_time,calling_number,dialed_number,duration,file_name\n2026-03-02 09:00:00,5550100,5550101,PT1M5S,b.wav\n';
    expect((await recordings.columns!(madeUpFile('calls.csv', table))).guess.columns).toEqual({ start: 'call_time', caller: 'calling_number', called: 'dialed_number', length: 'duration', file: 'file_name' });
  });
  const xml = madeUpFile('c1.xml', '<?xml version="1.0"?><recording><call><startTime>2026-03-02T09:00:00-05:00</startTime><caller><number>5550100</number></caller><called>5550123</called><duration>10</duration></call></recording>');
  it('reads one XML file for each call, found by the same name', async () => {
    const [i, ...more] = await readAll(recordings, [xml, madeUpFile('c1.mp3', audio)], { mapping: { columns: { start: 'startTime', caller: 'caller.number', called: 'called', length: 'duration' } } });
    expect(more).toHaveLength(0);
    expect(i).toMatchObject({ kind: 'recording', sender: { address: '5550100' }, sentAt: '2026-03-02T14:00:00.000Z', extra: { seconds: 10 } });
  });
  it('waits for the missing half, then takes what is there', async () => {
    const ctx = readerCtx({ final: false });
    const got = [];
    for await (const x of recordings.read(ctx, [madeUpFile('late.wav', audio), madeUpFile('calls.csv', calls)])) got.push(x);
    expect(got).toHaveLength(0);
    expect(ctx.waiting).toEqual(['calls.csv', 'late.wav']);
    const all = await readAll(recordings, [madeUpFile('late.wav', audio, '2026-03-01T00:00:00Z'), madeUpFile('calls.csv', calls)]);
    expect(all.map((x) => [x.kind, x.extra?.withoutAudio ?? x.extra?.withoutCallDetails])).toEqual([['call', true], ['call', true], ['recording', true]]);
  });
  it('shows the columns with a first guess', async () => {
    expect(await recordings.columns!(madeUpFile('calls.csv', calls))).toMatchObject({ guess: { columns: { start: 'Start Time', caller: 'Caller', called: 'Called Number', length: 'Duration', file: 'Recording File', id: 'Call ID' } }, sample: [['2026-03-02 09:00:00', '+15555550100', '+15555550123', '1:02', 'calls/one.wav', '77'], expect.anything()] });
  });
});

describe('phone numbers and addresses', () => {
  // The table the phone and computer parts check too: a number that is left out has to be left out on both sides.
  const pairs: ReadonlyArray<readonly [string, string, boolean]> = [
    ['+1 (555) 555-0100', '5555550100', true],
    ['+15555550100', '1-555-555-0100', true],
    ['5550100', '555-0100', true],
    ['5550100', '+15555550100', true],
    ['555-0100', '555-0101', false],
    ['+15555550100', '+15555550101', false],
    ['550100', '+15555550100', false],
    ['22395', '22395', true],
    ['22395', '22396', false],
    ['22395', '122395', false],
    ['22395', '+15555522395', false],
    ['Bank', 'bank', true],
    ['Bank 5555550100', '5555550100', false],
    ['Банк 5555550100', '5555550100', false],
    ['a@example.com', 'A@Example.com ', true],
    ['a@example.com', 'b@example.com', false],
    ['', '', false],
    ['+44 5555 550100', '+1 555 555 0100', false],
    ['05555 550100', '+44 5555 550100', true],
    ['0044 5555 550100', '+44 5555 550100', true],
    ['+45 55 55 01 00', '55 55 01 00', true],
    ['+33 5 55 55 01 00', '05 55 55 01 00', true],
    ['+39 06 5555 0100', '06 5555 0100', true],
    ['8 555 555 01 00', '+7 555 555 01 00', true],
    ['8 555 555 01 00', '+1 555 555 0100', false],
    ['+52 1 55 5555 0100', '+52 55 5555 0100', true],
    ['+52 55 5555 0100', '+1 55 5555 0100', false],
  ];
  it('are compared by one rule, the same both ways round, with no country assumed', () => {
    for (const [a, b, same] of pairs) {
      expect(sameAddress(a, b), `"${a}" and "${b}"`).toBe(same);
      expect(sameAddress(b, a), `"${b}" and "${a}"`).toBe(same);
    }
  });
});

it('a mail with the same header 100,000 times costs no more than its length', () => {
  const raw = Buffer.from(`${'a:1\n'.repeat(100_000)}Subject: Hello\n\nHi`);
  const from = performance.now();
  const cpu = process.cpuUsage();
  const headers = mailHeaders(raw);
  const { user, system } = process.cpuUsage(cpu);
  // The processor's time, and never more than the clock: other programs on the computer don't count.
  const seconds = Math.min((user + system) / 1000, performance.now() - from) / 1000;
  expect(headers.get('a')).toHaveLength(100_000);
  expect(headers.get('subject')).toEqual(['Hello']);
  expect(seconds).toBeLessThan(2);
});

describe('addresses in a line of a mail', () => {
  it('are found, whatever stands around them', () => {
    expect(addresses('Recipient: Kim <Kim@Example.net>, "Pat" pat.o\'neil+x@mail.example.com; nobody@localhost')).toEqual(['kim@example.net', "pat.o'neil+x@mail.example.com"]);
  });
  it('a long line without one costs no more than its length', () => {
    // 80,000 letters took 13 seconds, and the time grew with the square of the length.
    const began = Date.now();
    expect(addresses('a'.repeat(400_000))).toEqual([]);
    expect(addresses(`${'x.'.repeat(60_000)}@`)).toEqual([]);
    expect(Date.now() - began).toBeLessThan(3000);
  });
});

it('a line that says nothing is no call, and a column may have any name', async () => {
  const list = 'callid,start,caller,called,file\n1,2026-03-02 10:00:00,5555550100,5555550101,\n   \n>\nx,y\n2,2026-03-02 11:00:00\n';
  expect((await readAll(recordings, [madeUpFile('calls.csv', list)])).map((c) => c.sourceId)).toEqual(['1', '2']);
  const [row] = csvRecords('__proto__,constructor,text\na,b,c\n');
  expect(Object.entries(row.record)).toEqual([['__proto__', 'a'], ['constructor', 'b'], ['text', 'c']]);
});

it('an object of JSON may be as deep as the limit says, and no deeper', async () => {
  const deep = async (n: number) => {
    const out: unknown[] = [];
    for await (const o of jsonObjects((async function* () { yield Buffer.from(`${'{"a":'.repeat(n)}1${'}'.repeat(n)}`); })(), 'a.json')) out.push(o);
    return out.length;
  };
  expect(await deep(DEEPEST)).toBe(1);
  await expect(deep(DEEPEST + 1)).rejects.toMatchObject({ kind: 'format', message: '"a.json" is not JSON, or it is damaged or not complete.' });
});
