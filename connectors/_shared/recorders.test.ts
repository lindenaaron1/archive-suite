/**
 * Phone systems and recorders for which no reader of their own exists. Their audio and call details go through the reader
 * for recordings of any system. Each of them gets a made-up delivery here, through its own doors.
 */
import { describe, expect, it } from 'vitest';
import { makeZip } from '../../core/parts.test-help.js';
import { rows } from '../generated.js';
import { columnsAre, feed, fromServer, intoFolder, single } from './feeds.test-help.js';

const all = rows.filter((a) => a.type === 'recordings' && a.readers?.join() === 'recordings');
const OURS = [
  'avaya', 'mitel', 'broadsoft', 'redbox', 'asc', 'ipc', 'ip-trade', 'speakerbus', 'unify', 'alcatel', 'airbus', 'avtec-scout', 'nextiva', 'ooma', 'grasshopper', 'auronix', 'dictaphone', 'eurocae', 'eurofunk',
  'sparkassen', 'tango-networks', 'verint-impact-360', 'nice-ntr',
];
const SOUND = Buffer.from('RIFF made-up sound of a call');
const TABLE = 'Start Time,Caller,Called,Duration,Direction,Recording File\n2026-03-02 09:00:00,+15555550100,+15555550101,65,out,one.wav\n2026-03-02 09:10:00,+15555550102,+15555550100,1:01:05,in,two.wav\n';

it('has an entry for each of them', () => {
  expect(OURS.filter((id) => !all.some((a) => a.id === id))).toEqual([]);
});

describe.each(all.map((a) => [a.id, a] as const))('%s', (id, about) => {
  const doors = about.doors!.filter((d) => d !== 'upload');
  it('stores the recordings with their call details out of the folder, once', async () => {
    const f = await feed(id, { ...(doors.length > 1 ? { door: 's3' } : {}), own: '+15555550100', timeZone: 'America/New_York' });
    const day = { 'day.csv': TABLE, 'audio/one.wav': SOUND, 'audio/two.wav': 'RIFF another sound' };
    await intoFolder(f, day);
    await f.runToEnd(f.id);
    expect(single(f)).toMatchObject([
      { kind: 'recording', way: 'folder', sentAt: '2026-03-02T14:00:00.000Z', direction: 'out', sender: { address: '+15555550100' }, recipients: [{ address: '+15555550101' }], extra: { seconds: 65 } },
      { kind: 'recording', sentAt: '2026-03-02T14:10:00.000Z', direction: 'in', sender: { address: '+15555550102' }, extra: { seconds: 3665 } },
    ]);
    expect(Buffer.from(f.file(single(f)[0], 'one.wav')!)).toEqual(SOUND);
    const before = f.items().length;
    await intoFolder(f, day);
    f.pass(3_600_000);
    await f.runToEnd(f.id);
    expect(f.items()).toHaveLength(before);
  });
  it('says honestly that nobody has made a reader for it, and how a person goes on', () => {
    if (id === 'cisco-cucm-recordings') expect(about.misses).toContain('What your recording system doesn\'t record or doesn\'t write into its files.');
    else if (id === 'other-recordings') expect(about.misses).toContain('What the phone system doesn\'t write into its files.');
    else expect(about.misses).toMatch(/No reader made for (the )?[\w' ,()./-]+ exists\./);
    const steps = about.steps!.map((s) => s.text);
    // The columns come before the files, for files that come first can only wait.
    expect(steps.filter((s) => s.startsWith('Before the first files come, upload one table with call details under Columns on this page, and say which column holds the caller, the called number, the start'))).toHaveLength(1);
    expect(steps.join(' ')).not.toContain('After the first file');
  });
});

describe('Recorders whose own pages say more', () => {
  it('reads a day packed as ZIP, and keeps a recording that has no call details', async () => {
    const f = await feed('nextiva', { door: 's3' });
    await intoFolder(f, { 'week.zip': await makeZip({ 'one.wav': SOUND, 'day.csv': TABLE.split('\n').slice(0, 2).join('\n'), 'alone.mp3': 'ID3 made-up' }) }, 30);
    await f.runToEnd(f.id);
    expect(single(f).map((i) => [i.title, i.extra?.withoutCallDetails ?? false]).sort()).toEqual([['alone.mp3', true], ['one.wav', false]]);
  });
  it('fetches what Nextiva or ASC lays on an SFTP server', async () => {
    for (const id of ['nextiva', 'asc']) {
      const s = await fromServer(id, { 'day.csv': TABLE, 'one.wav': SOUND, 'two.wav': 'RIFF another sound' });
      try {
        await s.feed.runToEnd(s.feed.id);
        expect(single(s.feed)).toHaveLength(2);
      } finally {
        await s.close();
      }
    }
  });
  it('reads the call details of Avaya Session Manager ("Enhanced XML"), once a person has said which field is what', async () => {
    const call = (time: string, from: string, to: string, id: string) =>
      `<call><call_time>${time}</call_time><duration>PT3M1.246S</duration><condition_code>9</condition_code><parties><dialed_number>${to}</dialed_number><calling_number>${from}</calling_number></parties><sip_entities><terminating>cm4</terminating><originating>cm7</originating></sip_entities><av_gsid>${id}</av_gsid><usage><voice>Y</voice><video>N</video></usage></call>`;
    const f = await feed('avaya', { door: 's3', own: '5555550100' });
    await columnsAre(f, { columns: { start: 'call_time', caller: 'parties.calling_number', called: 'parties.dialed_number', length: 'duration', id: 'av_gsid' } });
    await intoFolder(f, { 'S008e09-933b-260302-09_24_1.xml': `<?xml version="1.0" encoding="UTF-8"?><calls>${call('2026-03-02T09:30:10Z', '5555550100', '5555550101', 'made-up-1')}${call('2026-03-02T09:31:00Z', '5555550102', '5555550100', 'made-up-2')}</calls>` }, 30);
    await f.runToEnd(f.id);
    expect(single(f)).toMatchObject([
      { kind: 'call', sourceId: 'made-up-1', sentAt: '2026-03-02T09:30:10.000Z', direction: 'out', recipients: [{ address: '5555550101' }], extra: { withoutAudio: true, seconds: 181 } },
      { kind: 'call', sourceId: 'made-up-2', direction: 'in' },
    ]);
  });
});
