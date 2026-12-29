import { afterEach, describe, expect, it } from 'vitest';
import { describeReader, fixture, madeUpFile, readAll, readerCtx } from '../../core/testkit.js';
import { feed, fromServer, intoFolder, single } from '../_shared/feeds.test-help.js';
import reader from './reader.js';

const CDR = 'cdr_StandAloneCluster_01_202603021412_1';
const CMR = 'cmr_StandAloneCluster_01_202603021412_1';
const text = (name: string) => fixture(import.meta.dirname, name).toString('utf8');
const id = (n: number) => `11111111-aaaa-4bbb-8ccc-00000000000${n}`;

describeReader({
  reader,
  files: [madeUpFile(CDR, text(CDR)), madeUpFile(CMR, text(CMR))],
  items: [id(1), id(2), id(3)],
  foreign: madeUpFile('calls.csv', 'date,caller,called\n2026-03-02,5550100,5550101\n'),
  broken: [madeUpFile(CDR, text(CDR).slice(0, -120))],
  attachment: { none: 'Cisco\'s files hold only the details of calls.' },
  ctx: { own: ['2100', '2101', '2102'] },
  look: (items) => {
    expect(items[0]).toMatchObject({
      kind: 'call', account: 'StandAloneCluster', sentAt: '2026-03-02T14:04:00.000Z', direction: 'out', title: 'Outgoing call, 3:05',
      sender: { address: '2100', name: 'pat' }, recipients: [{ address: '15555550101' }, { address: '95555550101' }], conversation: { id: 'StandAloneCluster-1-104001-2026-03-02' }, extra: { seconds: 185, answered: true },
    });
    // Forwarded from 2100 to 2101, then handed on to 2102, who didn't answer: two entries of one call.
    expect(items[1]).toMatchObject({ direction: 'in', title: 'Incoming call, 0:30', recipients: [{ address: '2101', name: 'kim' }, { address: '2100' }], extra: { redirectedBy: '2100' } });
    expect(items[2]).toMatchObject({ title: 'Incoming call, no answer', extra: { seconds: 0, answered: false }, conversation: items[1].conversation });
    // Each call keeps its own line, with the names of the fields above it.
    expect(String(items[2].original.data).split('\n')).toHaveLength(3);
    expect(String(items[2].original.data)).toContain('"cdrRecordType"');
  },
});

describe('Cisco: unusual files', () => {
  it('gives calls without a number of their own the same number each time', async () => {
    const without = text(CDR).replace(/11111111-aaaa-4bbb-8ccc-00000000000\d/g, '');
    const ids = async () => (await readAll(reader, [madeUpFile(CDR, without)])).map((c) => c.sourceId);
    expect(new Set(await ids()).size).toBe(3);
    expect(await ids()).toEqual(await ids());
  });
  it('keeps the good lines of a damaged file, and says how many are bad', async () => {
    const lines = text(CDR).split('\n');
    const got: string[] = [];
    const run = async () => {
      for await (const c of reader.read(readerCtx(), [madeUpFile(CDR, [lines[0], lines[1], lines[2], lines[3].slice(0, 60), lines[4]].join('\n'))])) got.push(c.sourceId);
    };
    await expect(run()).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('1 lines') });
    expect(got).toEqual([id(1), id(3)]);
    await expect(readAll(reader, [madeUpFile(CDR, '')])).rejects.toMatchObject({ kind: 'format' });
    await expect(readAll(reader, [madeUpFile(CDR, lines[0].replace('"callingPartyNumber"', '"x"'))])).rejects.toMatchObject({ message: expect.stringContaining('callingPartyNumber') });
  });
  it('a line that is cut in the middle of a word doesn\'t take the next one with it', async () => {
    const lines = text(CDR).split('\n');
    for (const cut of [30, 40, 60]) {
      const f = await feed('cisco-cucm', { door: 's3' });
      await intoFolder(f, { [CDR]: [...lines.slice(0, 3), lines[3].slice(0, cut), ...lines.slice(4)].join('\n') });
      await f.runToEnd(f.id);
      expect(single(f).map((i) => i.sourceId), `cut at ${cut}`).toEqual([id(1), id(3)]);
      expect(Buffer.from(f.file(single(f)[1], 'call.csv')!).toString()).toContain(lines[4]);
      expect(f.items().filter((i) => i.kind === 'file').map((i) => i.title), 'the file is kept whole').toEqual([CDR]);
      expect((await f.connection(f.id)).partError?.message).toContain('1 lines');
    }
  });
  it('a line that is cut in its last value isn\'t taken for a whole one', async () => {
    const lines = text(CDR).split('\n').filter(Boolean);
    const last = lines.at(-1)!.split(',');
    const whole = [...last.slice(0, -1), '"made-up device"'].join(',');
    const read = (line: string) => readAll(reader, [madeUpFile(CDR, [...lines.slice(0, -1), line].join('\n'))]);
    expect(await read(whole)).toHaveLength(3);
    await expect(read(whole.slice(0, -8))).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('1 lines') });
  });
  it('keeps two different lines apart that carry the same number', async () => {
    const f = await feed('cisco-cucm', { door: 's3' });
    await intoFolder(f, { [CDR]: text(CDR).replaceAll(id(2), id(1)) });
    await f.runToEnd(f.id);
    expect(f.items()).toHaveLength(3);
  });
  it('reads a very large file piece by piece', async () => {
    const [head, types, line] = text(CDR).split('\n');
    const large = {
      ...madeUpFile(CDR, ''),
      bytes: async () => Promise.reject(new Error('the whole file was asked for')),
      stream: async () => (async function* () {
        yield Buffer.from(`${head}\n${types}\n`);
        for (let n = 0; n < 50_000; n += 1000) yield Buffer.from(Array.from({ length: 1000 }, (_x, i) => line.replace(id(1), `11111111-aaaa-4bbb-8ccc-${String(n + i).padStart(12, '0')}`)).join('\n') + '\n');
      })(),
    };
    let n = 0;
    for await (const _c of reader.read(readerCtx(), [large])) n += 1;
    expect(n).toBe(50_000);
  });
});

describe('Cisco: through the doors', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  it('fetches the files from the firm\'s SFTP server, once each', async () => {
    const s = await fromServer('cisco-cucm', { [CDR]: text(CDR), [CMR]: text(CMR) }, { own: '2100\n2101\n2102' });
    close = s.close;
    await s.feed.runToEnd(s.feed.id);
    expect(single(s.feed).map((i) => i.title)).toEqual(['Outgoing call, 3:05', 'Incoming call, 0:30', 'Incoming call, no answer']);
    // The file about the sound quality is kept whole; of the other one, every line is.
    expect(s.feed.items().filter((i) => i.kind === 'file').map((i) => i.title)).toEqual([CMR]);
    s.feed.pass(3_600_000);
    expect((await s.feed.runToEnd(s.feed.id)).stored).toBe(0);
  });
  it('takes recordings with their details from the recording system', async () => {
    const f = await feed('cisco-cucm-recordings', { door: 's3', timeZone: 'America/New_York' });
    await intoFolder(f, { 'calls.csv': 'Start Time,Calling Number,Called Number,Duration,Recording File\n2026-03-02 09:04:00,2100,5555550101,185,one.wav\n', 'one.wav': 'RIFF one' });
    await f.runToEnd(f.id);
    expect(single(f)).toMatchObject([{ kind: 'recording', recipients: [{ address: '5555550101' }], sentAt: '2026-03-02T14:04:00.000Z' }]);
  });
  it('takes Jabber chats out of an export of the firm\'s database', async () => {
    const f = await feed('cisco-jabber', { door: 's3', timeZone: 'UTC', own: 'pat@example.com' });
    await intoFolder(f, { 'jabber.csv': 'date,from,to,text,conversation\n2026-03-02 14:00:01.123,pat@example.com,kim@example.com,"Hello, Kim",t1\n2026-03-02 14:00:09,kim@example.com,pat@example.com,Hi!,t1\n' });
    await f.runToEnd(f.id);
    expect(single(f)).toMatchObject([
      { text: 'Hello, Kim', direction: 'out', sentAt: '2026-03-02T14:00:01.123Z', conversation: { id: 't1' }, sender: { address: 'pat@example.com' } },
      { text: 'Hi!', direction: 'in' },
    ]);
  });
});
