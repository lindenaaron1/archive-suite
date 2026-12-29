/**
 * Services that send an e-mail for each message, or lay out e-mails and tables as files. Their readers are the ones of
 * the core. Here a made-up delivery of each goes through its own doors, in the form the service's page describes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { makeZip } from '../../core/parts.test-help.js';
import { receiveMail } from '../../core/mail-door.js';
import { allServices } from '../../core/services.js';
import { byHook, byMail, feed, fromServer, intoFolder, single } from './feeds.test-help.js';

const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const head = (o: { from: string; to: string; subject: string; id: string; date?: string; more?: string }) =>
  `From: ${o.from}\nTo: ${o.to}\nSubject: ${o.subject}\nDate: ${o.date ?? 'Mon, 02 Mar 2026 09:05:00 -0500'}\nMessage-ID: <${o.id}@example.com>\nMIME-Version: 1.0\n${o.more ?? ''}`;
const plain = (o: Parameters<typeof head>[0], text: string) => `${head(o)}Content-Type: text/plain; charset=utf-8\n\n${text}\n`;
const mixed = (o: Parameters<typeof head>[0], html: string, file: { name: string; type: string; data: Buffer; id?: string }, how = 'mixed') =>
  `${head(o)}Content-Type: multipart/${how}; boundary="made-up"\n\n--made-up\nContent-Type: text/html; charset=utf-8\n\n${html}\n--made-up\nContent-Type: ${file.type}; name="${file.name}"\nContent-Transfer-Encoding: base64\n${file.id ? `Content-ID: <${file.id}>\nContent-Disposition: inline` : 'Content-Disposition: attachment'}; filename="${file.name}"\n\n${file.data.toString('base64')}\n--made-up--\n`;

describe('MyRepChat', () => {
  it('keeps the e-mail for a contact with all texts of the hour and their pictures', async () => {
    const f = await feed('myrepchat', { own: '+15555550100' });
    const table = '<table><tr><td>03/02/2026 09:01 AM</td><td>Pat Sample (555) 555-0100</td><td>Your form is ready.</td></tr><tr><td>03/02/2026 09:04 AM</td><td>Kim Muster (555) 555-0101</td><td>Great, see picture <img src="cid:mms1"></td></tr></table>';
    const mail = mixed({ from: 'MyRepChat <archive@example.net>', to: 'journal@example.com', subject: 'Messages between Pat Sample and Kim Muster', id: 'mrc-1' }, table, { name: 'mms1.png', type: 'image/png', data: PICTURE, id: 'mms1' }, 'related');
    await byMail(f, mail);
    await byMail(f, mail); // sent again after a failure
    const [item, ...more] = single(f);
    expect(more).toEqual([]);
    expect(item).toMatchObject({ way: 'mail', kind: 'message', title: 'Messages between Pat Sample and Kim Muster', sentAt: '2026-03-02T14:05:00.000Z' });
    for (const words of ['Your form is ready.', 'Great, see picture', '(555) 555-0101']) expect(item.text).toContain(words);
    expect(Buffer.from(f.file(item, 'mms1.png')!)).toEqual(PICTURE);
  });
});

describe('CurrentClient', () => {
  it('keeps one e-mail for each text and each call', async () => {
    const f = await feed('currentclient', { own: 'pat@example.com' });
    await byMail(f, plain({ from: 'pat@example.com', to: 'kim@example.net', subject: 'Text message to (555) 555-0101', id: 'cc-1' }, 'Message ID: made-up-1\nStatus: delivered\n\nAre we on for noon?'));
    await byMail(f, mixed({ from: 'kim@example.net', to: 'pat@example.com', subject: 'Text message from (555) 555-0101', id: 'cc-2', date: 'Mon, 02 Mar 2026 09:06:00 -0500' }, '<p>Yes. Here is the place.</p>', { name: 'place.png', type: 'image/png', data: PICTURE }));
    await byMail(f, plain({ from: 'kim@example.net', to: 'pat@example.com', subject: 'Call from (555) 555-0101', id: 'cc-3', date: 'Mon, 02 Mar 2026 09:20:00 -0500' }, 'Incoming call, 3 minutes 5 seconds'));
    expect(single(f).map((i) => `${i.direction} ${i.title}`)).toEqual(['out Text message to (555) 555-0101', 'in Text message from (555) 555-0101', 'in Call from (555) 555-0101']);
    expect(single(f)[0].text).toContain('Are we on for noon?');
    expect(Buffer.from(f.file(single(f)[1], 'place.png')!)).toEqual(PICTURE);
  });
});

describe('O2', () => {
  it('keeps one e-mail for each text, in its direction, also when nothing proves who sent it', async () => {
    const f = await feed('o2', { own: 'pat@example.com' });
    const words = (text: string) => `${head({ ...text === 'On my way.' ? { from: 'pat@example.com', to: '15555550101@sms.domain.invalid', id: 'o2-1' } : { from: '15555550101@sms.domain.invalid', to: 'pat@example.com', id: 'o2-2', date: 'Mon, 02 Mar 2026 09:06:00 -0500' }, subject: 'O2 MR SMS from 15555550100 to 15555550101 2026-03-02 14:05:00', more: 'X-O2MR-Interaction-ID: made-up-1\nX-O2MR-SMS-SUBSCRIBER: 15555550100\n' })}Content-Type: text/plain; charset=utf-8\nContent-Transfer-Encoding: base64\n\n${Buffer.from(`2026-03-02 14:05:00\n15555550100 (Pat Sample)\n${text}`).toString('base64')}\n`;
    const refused = { spf: 'fail', dkim: 'fail', dmarc: 'fail', spam: 'fail' } as const;
    const { mailbox } = await f.connection(f.id);
    for (const text of ['On my way.', 'See you.', 'See you.']) await receiveMail(f.deps, f.services, Buffer.from(words(text).replace(/\n/g, '\r\n')), [`${mailbox}@archive.example.com`], refused);
    expect(single(f)).toMatchObject([
      { way: 'mail', direction: 'out', recipients: [{ address: '15555550101@sms.domain.invalid' }], text: expect.stringContaining('On my way.'), extra: { senderDoubt: expect.stringContaining('may not come from') } },
      { way: 'mail', direction: 'in', text: expect.stringContaining('See you.') },
    ]);
    expect(f.everythingWritten()).toContain('X-O2MR-Interaction-ID: made-up-1');
  });
});

describe('Redtail', () => {
  const mail = plain({ from: 'Pat Sample <pat@example.com>', to: 'kim@example.net', subject: 'Yearly review', id: 'rt-1' }, 'The papers are ready.');
  it('keeps the journal copy of an e-mail', async () => {
    const f = await feed('redtail-email', { own: 'pat@example.com' });
    await byMail(f, mail);
    expect(single(f)).toMatchObject([{ direction: 'out', sender: { name: 'Pat Sample', address: 'pat@example.com' }, recipients: [{ address: 'kim@example.net' }], title: 'Yearly review', text: expect.stringContaining('The papers are ready.') }]);
  });
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });
  it('takes the .eml files of Redtail Speak from a server and out of the folder', async () => {
    const text = plain({ from: '5555550100@speak.example.com', to: '5555550101@speak.example.com', subject: 'Redtail Speak', id: 'speak-1' }, 'See you at three.');
    const s = await fromServer('redtail-speak', { '2026-03-02/speak-1.eml': text });
    close = s.close;
    await s.feed.runToEnd(s.feed.id);
    expect(s.feed.items()).toMatchObject([{ way: 'sftp', text: expect.stringContaining('See you at three.'), sentAt: '2026-03-02T14:05:00.000Z' }]);
    const f = await feed('redtail-speak', { door: 's3' });
    await intoFolder(f, { 'speak-1.eml': text, 'damaged.eml': 'nothing of an e-mail' });
    await f.runToEnd(f.id);
    expect(f.items().map((i) => i.kind).sort()).toEqual(['file', 'message']);
  });
});

describe('CellTrust SL2', () => {
  it('takes the copy by e-mail', async () => {
    const f = await feed('celltrust-sl2', { door: 'email' });
    await byMail(f, plain({ from: '15555550100@sl2.example.com', to: '15555550101@sl2.example.com', subject: 'SL2 SMS', id: 'ct-1' }, 'Please call me back.'));
    expect(single(f)).toMatchObject([{ way: 'mail', title: 'SL2 SMS', text: expect.stringContaining('Please call me back.') }]);
  });
  it('takes a message from a program in between that signs it, and refuses CellTrust\'s own key and secret', async () => {
    const f = await feed('celltrust-sl2', { door: 'webhook', own: '+15555550100' });
    const message = JSON.stringify({ messageId: 'ct-2', sentAt: '2026-03-02T14:05:00Z', from: '+15555550100', to: '+15555550101', text: 'On my way.' });
    expect(await byHook(f, message)).toBeLessThan(300);
    expect(await byHook(f, message, { 'x-archive-signature': '', authorization: 'Bearer made-up' })).toBe(401);
    expect(single(f)).toMatchObject([{ way: 'webhook', sourceId: 'ct-2', direction: 'out', text: 'On my way.', recipients: [{ address: '+15555550101' }] }]);
  });
  it('takes the recorded calls as files with their call details', async () => {
    const f = await feed('celltrust-sl2-voice', { door: 's3' });
    await intoFolder(f, { 'calls.csv': 'Start Time,Caller,Called,Duration,Recording File\n2026-03-02 09:00:00,+15555550100,+15555550101,65,one.wav\n', 'one.wav': 'RIFF made-up sound' });
    await f.runToEnd(f.id);
    expect(single(f)).toMatchObject([{ kind: 'recording', sender: { address: '+15555550100' }, recipients: [{ address: '+15555550101' }] }]);
  });
});

describe('HCL Notes and Domino', () => {
  it('keeps the journal copy, with the hidden recipients in the original', async () => {
    const f = await feed('hcl-domino', { own: 'pat@example.com' });
    const notes = 'X-Notes-Item: CN=Lee Example/O=Example; type=501; name=$JournalRecipients\nX-Mailer: HCL Domino\n';
    await byMail(f, plain({ from: 'pat@example.com', to: 'kim@example.net', subject: 'Inside the firm', id: 'OF1234.ON85258A00', more: notes }, 'Lunch at noon?'));
    const [item] = single(f);
    expect(item).toMatchObject({ way: 'mail', direction: 'out', title: 'Inside the firm', recipients: [{ address: 'kim@example.net' }] });
    expect(f.everythingWritten()).toContain('name=$JournalRecipients');
  });
});

describe('GroupWise', () => {
  it('keeps the copy of a gateway, and an e-mail that a rule forwards as an attachment', async () => {
    const f = await feed('groupwise', { door: 'email', own: 'pat@example.com' });
    const inner = plain({ from: 'lee@example.com', to: 'pat@example.com', subject: 'Inside', id: 'gw-1' }, 'Only for you.');
    await byMail(f, plain({ from: 'kim@example.net', to: 'pat@example.com', subject: 'From outside', id: 'gw-2' }, 'Hello.'));
    await byMail(f, `${head({ from: 'pat@example.com', to: 'journal@example.com', subject: 'Fwd: Inside', id: 'gw-3', date: 'Mon, 02 Mar 2026 09:07:00 -0500' })}Content-Type: multipart/mixed; boundary="made-up"\n\n--made-up\nContent-Type: text/plain\n\n\n--made-up\nContent-Type: message/rfc822; name="Mail.eml"\nContent-Disposition: attachment; filename="Mail.eml"\n\n${inner}\n--made-up--\n`);
    const [outside, forwarded] = single(f);
    expect(outside).toMatchObject({ direction: 'in', title: 'From outside' });
    expect(forwarded.title).toBe('Fwd: Inside');
    expect(Buffer.from(f.file(forwarded, 'Mail.eml')!).toString()).toContain('Only for you.');
  });
});

describe('Skype for Business Server', () => {
  it('takes the exported folder apart, once, also when the next export overlaps', async () => {
    const f = await feed('skype-for-business-server', { door: 's3', own: 'pat@example.com' });
    const talk = (n: number, text: string) => plain({ from: 'pat@example.com', to: 'kim@example.net', subject: 'Conversation with Kim Muster', id: `sfb-${n}`, date: `Mon, 02 Mar 2026 09:0${n}:00 -0500` }, text);
    await intoFolder(f, { 'export 1.zip': await makeZip({ 'ArchivingExports/IM/1.eml': talk(1, 'Pat: Hello\nKim: Hi'), 'ArchivingExports/IM/2.eml': talk(2, 'Pat: Is it done?') }) });
    await f.runToEnd(f.id);
    await intoFolder(f, { 'export 2.zip': await makeZip({ 'ArchivingExports/IM/2.eml': talk(2, 'Pat: Is it done?'), 'ArchivingExports/IM/3.eml': talk(3, 'Kim: Yes') }) });
    f.pass(3_600_000);
    await f.runToEnd(f.id);
    expect(single(f).map((i) => i.text?.trim())).toEqual(['Pat: Hello\nKim: Hi', 'Pat: Is it done?', 'Kim: Yes']);
  });
});

describe('Hearsay and HCL Sametime: files whose form nobody has published', () => {
  it('takes a table and an e-mail file of Hearsay apart, and keeps what it doesn\'t know', async () => {
    const f = await feed('hearsay', { door: 's3', own: '+15555550100' });
    await intoFolder(f, {
      'relate.csv': 'Message ID,Timestamp,Sender,Recipient,Message\nh1,2026-03-02T14:00:00Z,+15555550100,+15555550101,"Hello, Kim"\n',
      'post.eml': plain({ from: 'pat@example.com', to: 'journal@example.com', subject: 'Post', id: 'h2' }, 'Our office is open.'),
      'day.dat': 'unknown',
    });
    await f.runToEnd(f.id);
    expect(single(f).map((i) => i.text?.trim())).toEqual(['Hello, Kim', 'Our office is open.']);
    expect(f.items().filter((i) => i.kind === 'file').map((i) => i.title).sort()).toEqual(['day.dat', 'relate.csv']);
  });
  it('takes the records apart that mongoexport writes out of a chat log', async () => {
    const f = await feed('hcl-sametime', { door: 's3' });
    const line = (n: number, text: string) => JSON.stringify({ _id: { $oid: `65e3000000000000000000a${n}` }, timestamp: `2026-03-02T14:0${n}:00Z`, sender: 'pat@example.com', recipients: 'kim@example.net', chatId: 'c-1', message: text });
    await intoFolder(f, { 'chatlog.jsonl': [line(1, 'Hello'), line(2, 'Are you there?')].join('\n'), 'old/pat.txt': '14:00 Pat: Hello' });
    await f.runToEnd(f.id);
    expect(single(f)).toMatchObject([{ text: 'Hello', sender: { address: 'pat@example.com' }, sentAt: '2026-03-02T14:01:00.000Z' }, { text: 'Are you there?' }]);
    expect(f.items().filter((i) => i.kind === 'file').map((i) => i.title).sort()).toEqual(['chatlog.jsonl', 'pat.txt']);
  });
});

it('shows the mail address of the connection to everybody who has to enter it somewhere', () => {
  const all = allServices({ demo: true });
  for (const id of ['o2', 'myrepchat', 'currentclient', 'redtail-email', 'redtail-speak', 'celltrust-sl2', 'hcl-domino', 'groupwise']) expect(all.get(id)!.connector!.setup.some((s) => s.copy === 'mail-address'), id).toBe(true);
});
