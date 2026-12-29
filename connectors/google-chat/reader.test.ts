import { expect, it } from 'vitest';
import { describeReader, madeUpFile } from '../../core/testkit.js';
import reader, { accountOf } from './reader.js';

const mail = (id: string, from: string, subject: string, text: string, boundary = '') => ['From 123 Mon Feb 23 10:00:00 +0000 2026', `From: ${from}`, `To: ${boundary ? 'kim@example.com' : ''}`, `Subject: ${subject}`, 'Date: Mon, 23 Feb 2026 10:00:00 +0000', `Message-ID: <${id}>`, ...(boundary ? ['MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary=${boundary}`, '', `--${boundary}`, 'Content-Type: text/plain', '', text, `--${boundary}`, 'Content-Type: text/plain', 'Content-Disposition: attachment; filename="plan.txt"', '', 'the plan', `--${boundary}--`] : ['', text]), '', ''].join('\n');
const files = [
  madeUpFile('case 1/case-1-pat@example.com-PrDhfQ.mbox', mail('m1@example.com', 'pat@example.com', 'The plan', 'See the file.', 'xx') + mail('m1@example.com', 'pat@example.com', 'The plan', 'See the file.', 'xx')),
  madeUpFile('case 1/case-1-kim@example.com-qN96Ew.mbox', mail('chat-7@example.com', 'pat@example.com', '', 'Lunch?')),
  madeUpFile('case 1/case-1-metadata.csv', 'Rfc822MessageId,Account,Labels,RoomID,RoomName,ConversationType,Participants\n<m1@example.com>,pat@example.com,"^INBOX,Plans",,,,\nchat-7@example.com,kim@example.com,,room-1,Garden,Room,"pat@example.com,kim@example.com"\n'),
];

describeReader({
  reader,
  files,
  items: ['<m1@example.com> pat@example.com', '<chat-7@example.com> pat@example.com'],
  foreign: madeUpFile('letters.mbox', mail('x@example.com', 'pat@example.com', 'x', 'x')),
  attachment: { name: 'plan.txt', data: 'the plan' },
  broken: [madeUpFile('case-1-pat@example.com-PrDhfQ.mbox', 'nothing of the kind\nat all\n')],
  look: (items) => {
    expect(items[0]).toMatchObject({ account: 'pat@example.com', direction: 'out', extra: { labels: '^INBOX,Plans' } });
    expect(items[1]).toMatchObject({ account: 'kim@example.com', direction: 'in', text: 'Lunch?', title: 'Garden', conversation: { id: 'room-1', name: 'Garden' }, recipients: [{ address: 'kim@example.com' }] });
  },
});

it('finds the account in the name of a file', () => {
  expect(accountOf('my-export-user1@example.com-f_5gjg.mbox')).toBe('user1@example.com');
  expect(accountOf('a/pat.example@mail.example.org.mbox')).toBe('pat.example@mail.example.org');
  expect(accountOf('letters.mbox')).toBeUndefined();
});
