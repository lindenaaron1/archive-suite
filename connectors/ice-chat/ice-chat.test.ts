import { describe, expect, it } from 'vitest';
import { newKeyPair } from '../../core/fake-sftp.js';
import { describeReader, fixture, madeUpFile, readAll, readerCtx } from '../../core/testkit.js';
import { fromServer, pgpPair, single } from '../_shared/feeds.test-help.js';
import reader from './reader.js';

// Microsoft's page names the fields SenderEmail, RecipientEmail and ImId. ICE publishes no more, so all the rest is made up.
const DAY = fixture(import.meta.dirname, 'ice.xml').toString('utf8');
const file = (data: string, name = 'chats-20260301.xml') => madeUpFile(name, data);

describeReader({
  reader,
  files: [file(DAY)],
  items: 4,
  foreign: file('<?xml version="1.0"?><rates><rate currency="EUR">1.1</rate><rate currency="CHF">0.9</rate></rates>'),
  broken: [file(DAY.slice(0, 1500))],
  attachment: { none: 'Nobody says how ICE delivers files; they stay in the daily file.' },
  look: (items) => {
    expect(items[0]).toMatchObject({
      kind: 'message', sentAt: '2026-03-01T14:00:00.000Z', sender: { name: 'Pat Sample', address: 'pat@example.com' }, recipients: [{ address: 'kim@example.net' }],
      direction: 'out', conversation: { id: 'ICE-C-7001' }, text: 'Where is March <power>?',
    });
    // The same number stands for a whole chat here, and the same words were said twice in one second.
    expect(items.slice(1, 3).map((i) => i.text)).toEqual(['52 at 53', '52 at 53']);
    expect(items[3]).toMatchObject({ conversation: { id: 'ICE-C-7002' }, recipients: [{ address: 'pat@example.com' }, { address: 'kim@example.net' }], direction: 'in' });
    expect(String(items[0].original.data)).toContain('<SenderEmail>pat@example.com</SenderEmail>');
  },
});

describe('Chats in XML of any form', () => {
  it('finds the messages with values in attributes and other names', async () => {
    const xml = '<?xml version="1.0"?><c:Export xmlns:c="urn:example"><c:Info><c:Title>Day</c:Title></c:Info><c:Room RoomId="r1"><c:Msg timestamp="1772373600" from="pat@example.com" to="kim@example.net">\n<c:Body><![CDATA[a < b]]></c:Body></c:Msg></c:Room></c:Export>';
    expect(await readAll(reader, [file(xml)])).toMatchObject([{ text: 'a < b', sentAt: '2026-03-01T14:00:00.000Z', conversation: { id: 'r1' }, sender: { address: 'pat@example.com' } }]);
  });
  it('lets the person say which field is what', async () => {
    const xml = '<chat><line><a>01/03/2026 14:00</a><b>pat@example.com</b><c>Hello</c></line><line><a>13/03/2026 09:00</a><b>kim@example.net</b><c>Hi</c></line></chat>';
    await expect(readAll(reader, [file(xml)])).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('No messages were found') });
    const named = xml.replaceAll('<c>', '<text>').replaceAll('</c>', '</text>');
    await expect(readAll(reader, [file(named)])).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('Date and time') });
    expect(await reader.columns!(file(named))).toMatchObject({ columns: ['a', 'b', 'text'], guess: { columns: { text: 'text' } }, sample: [['01/03/2026 14:00', 'pat@example.com', 'Hello'], ['13/03/2026 09:00', 'kim@example.net', 'Hi']] });
    expect(await readAll(reader, [file(named)], { mapping: { columns: { sentAt: 'a', from: 'b', text: 'text' }, timeZone: 'UTC' } })).toMatchObject([{ sentAt: '2026-03-01T14:00:00.000Z', text: 'Hello' }, { sentAt: '2026-03-13T09:00:00.000Z' }]);
  });
  it('takes nothing of one chat over into the next, and knows a message again when the people of the chat have changed', async () => {
    const chat = (id: string, people: string, text: string) => `<Chat><ChatId>${id}</ChatId>${people}<Line><Time>2026-03-01T14:00:00Z</Time><User>pat@example.com</User><Text>${text}</Text></Line></Chat>`;
    const who = (n: string) => `<Person><Name>${n}</Name></Person>`;
    const a = await readAll(reader, [file(`<Day>${chat('c1', who('Kim'), 'one')}${chat('c2', who('Lee'), 'two')}</Day>`)]);
    expect(a).toMatchObject([{ conversation: { id: 'c1' }, text: 'one' }, { conversation: { id: 'c2' }, text: 'two' }]);
    const b = await readAll(reader, [file(`<Day>${chat('c1', who('Kim') + who('Lee'), 'one')}</Day>`)]);
    expect(b[0].sourceId).toBe(a[0].sourceId);
  });
  it('reads a very large file piece by piece', async () => {
    const one = (n: number) => `<Message><SentTime>${1772373600 + n}</SentTime><SenderEmail>u${n % 9}@example.com</SenderEmail><Text>${'long '.repeat(100)}${n}</Text></Message>`;
    const head = '<Day><Conversation id="c1">';
    const start = Buffer.from(head + Array.from({ length: 300 }, (_x, i) => one(i)).join(''));
    const large = {
      ...file(DAY), size: 60_000_000, random: { size: 60_000_000, read: async (a: number, b: number) => start.subarray(a, b) },
      bytes: async () => Promise.reject(new Error('the whole file was asked for')),
      stream: async () => (async function* () {
        yield Buffer.from(head);
        for (let n = 0; n < 50_000; n += 100) yield Buffer.from(Array.from({ length: 100 }, (_x, i) => one(n + i)).join(''));
        yield Buffer.from('</Conversation></Day>');
      })(),
    };
    let n = 0;
    for await (const c of reader.read(readerCtx(), [large])) n += c.conversation?.id === 'c1' ? 1 : 0;
    expect(n).toBe(50_000);
  });
});

describe('ICE Chat: through the door', () => {
  it('fetches the locked daily file with an SSH key, once', async () => {
    const ssh = newKeyPair();
    const pgp = await pgpPair();
    const s = await fromServer('ice-chat', { 'chats-20260301.xml.pgp': await pgp.lock(DAY) }, { sshKey: ssh.private, pgpKey: pgp.privateKey, pgpPassphrase: 'made-up-pass', own: 'pat@example.com' }, ssh.public);
    try {
      await s.feed.runToEnd(s.feed.id);
      expect(single(s.feed).map((i) => `${i.direction} ${i.text}`)).toEqual(['out Where is March <power>?', 'in 52 at 53', 'in 52 at 53', 'in Noon?']);
      expect(s.feed.items().filter((i) => i.kind === 'file')).toMatchObject([{ title: 'chats-20260301.xml.pgp' }]);
      s.put('chats-20260302.xml.pgp', await pgp.lock(DAY));
      s.feed.pass(3_600_000);
      await s.feed.runToEnd(s.feed.id);
      expect(single(s.feed)).toHaveLength(4);
    } finally {
      await s.close();
    }
  });
});
