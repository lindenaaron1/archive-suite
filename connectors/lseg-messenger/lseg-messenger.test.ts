import { describe, expect, it } from 'vitest';
import { describeReader, fixture, madeUpFile, readAll, readerCtx } from '../../core/testkit.js';
import { feed, fromServer, intoFolder, single } from '../_shared/feeds.test-help.js';
import reader from './reader.js';

const LINES = fixture(import.meta.dirname, 'feed.jsonl').toString('utf8');
const file = (data: string, name = 'feed.jsonl') => madeUpFile(name, data);

describeReader({
  reader,
  files: [file(LINES)],
  items: ['m-0001', 'm-0002', 'm-0003'],
  foreign: file('{"id":1,"text":"hello","date":"2026-03-02"}\n'),
  broken: [file(LINES.slice(0, -60))],
  attachment: { none: 'The feed names the files, and doesn\'t bring them.' },
  look: ([one, two, three]) => {
    expect(one).toMatchObject({ kind: 'message', sentAt: '2026-03-01T14:00:01.039Z', sender: { address: 'pat@example.com' }, direction: 'out', conversation: { id: 'blc:made-up-room-1', name: 'Rates desk' }, text: 'Good morning. Any {news} on the 5s?' });
    expect(two).toMatchObject({ text: 'Yes, "a lot".\nLook at the file.', extra: { replyTo: 'm-0001' }, attachments: [{ name: 'news.pdf' }] });
    expect(three).toMatchObject({ text: 'Levels at three', extra: { bot: true, sentToMany: true } });
  },
});

describe('LSEG Messenger: the feed as a file', () => {
  const ids = async (data: string) => (await readAll(reader, [file(data)])).map((i) => i.sourceId);
  it('takes lines, a list, or objects without anything between them', async () => {
    const all = LINES.trim().split('\n');
    for (const form of [LINES, `[${all.join(',')}]`, all.join(''), `\ufeff${all.map((l) => JSON.stringify(JSON.parse(l), null, 2)).join('\r\n')}`]) expect(await ids(form)).toEqual(['m-0001', 'm-0002', 'm-0003']);
  });
  it('says that a file named by a message isn\'t there', async () => {
    const [, two] = await readAll(reader, [file(LINES)]);
    await expect((two.attachments![0].data as () => Promise<unknown>)()).rejects.toMatchObject({ kind: 'gone', message: 'LSEG\'s feed names the file but doesn\'t bring it.' });
  });
  it('refuses what is no JSON, and keeps what came before', async () => {
    const got: string[] = [];
    const run = async () => {
      for await (const c of reader.read(readerCtx(), [file(`${LINES}ERROR Session already exists!\n`)])) got.push(c.sourceId);
    };
    await expect(run()).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('"feed.jsonl" is not JSON') });
    expect(got).toHaveLength(3);
  });
  it('reads a very large file piece by piece, whatever place a piece ends at', async () => {
    const line = Buffer.from(LINES.trim().split('\n')[1].replace('a lot', 'ä lot').repeat(1));
    let n = 0;
    const large = {
      ...file(LINES), size: 200_000_000,
      bytes: async () => Promise.reject(new Error('the whole file was asked for')),
      stream: async () => (async function* () {
        let rest = Buffer.alloc(0);
        for (let i = 0; i < 20_000; i++) {
          rest = Buffer.concat([rest, line, Buffer.from('\n')]);
          while (rest.length > 1237) {
            yield rest.subarray(0, 1237);
            rest = rest.subarray(1237);
          }
        }
        yield rest;
      })(),
    };
    for await (const c of reader.read(readerCtx(), [large])) n += c.text!.startsWith('Yes, "ä lot"') ? 1 : 0;
    expect(n).toBe(20_000);
  });
});

describe('LSEG Messenger: through the doors', () => {
  it('comes out of the folder in S3, and a message seen for two people is kept once', async () => {
    const f = await feed('lseg-messenger-feed', { door: 's3', own: 'pat@example.com' });
    await intoFolder(f, { 'pat.jsonl': LINES, 'kim.jsonl': LINES.replaceAll('made-up-m-', 'another-') });
    await f.runToEnd(f.id);
    expect(single(f).map((i) => `${i.kind} ${i.text}`)).toEqual(['message Good morning. Any {news} on the 5s?', 'message Yes, "a lot".\nLook at the file.', 'message Levels at three']);
    expect(f.items().filter((i) => i.kind === 'file')).toHaveLength(2);
  });
  it('comes from an SFTP server as compliance files, in records that nobody described', async () => {
    const records = [{ messageId: 'x1', timestamp: '2026-03-01T10:00:00Z', sender: 'pat@example.com', recipients: 'kim@example.net', body: 'From the compliance file' }];
    const s = await fromServer('lseg-messenger', { 'day.json': JSON.stringify(records), 'day.bin': 'unknown' });
    try {
      await s.feed.runToEnd(s.feed.id);
      expect(single(s.feed)).toMatchObject([{ text: 'From the compliance file', sender: { address: 'pat@example.com' }, sentAt: '2026-03-01T10:00:00.000Z' }]);
      expect(s.feed.items().filter((i) => i.kind === 'file').map((i) => i.title).sort()).toEqual(['day.bin', 'day.json']);
    } finally {
      await s.close();
    }
  });
});
