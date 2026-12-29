import { expect, it } from 'vitest';
import { describeReader, fixtureJson, madeUpFile, readAll } from '../../core/testkit.js';
import { readTold } from '../_shared/reader.test-help.js';
import reader from './reader.js';

const all = fixtureJson<Array<Record<string, any>>>(import.meta.dirname, 'messages.json').map(({ channel, ...m }) => ({ channel, m }));
const day = (channel: string, name: string, date: string, extra: object[] = []) => madeUpFile(`export/${name}/${date}.json`, JSON.stringify([...extra, ...all.filter((x) => x.channel === channel && new Date(Number(x.m.ts) * 1000).toISOString().startsWith(date)).map((x) => x.m)]));
const files = [
  madeUpFile('export/users.json', JSON.stringify([{ id: 'U1', name: 'pat', profile: { real_name: 'Pat Example', email: 'pat@example.com' } }, { id: 'U2', name: 'kim', profile: { real_name: 'Kim Example', email: 'kim@example.com' } }])),
  madeUpFile('export/channels.json', JSON.stringify([{ id: 'C1', name: 'garden', members: ['U1', 'U2'] }])),
  madeUpFile('export/groups.json', '[]'),
  madeUpFile('export/dms.json', JSON.stringify([{ id: 'D1', members: ['U1', 'U2'] }])),
  day('C1', 'garden', '2026-03-01'),
  day('C1', 'garden', '2026-01-01', [{ type: 'message', subtype: 'tombstone', user: 'USLACKBOT', ts: '1767225000.000001', text: 'This message was deleted.' }]),
  day('D1', 'D1', '2026-02-02'),
];

describeReader({
  reader,
  files,
  items: ['C1/1772359200.000100', 'C1/1772359260.000200', 'C1/1767225600.000300', 'D1/1770000000.000500'],
  foreign: madeUpFile('notes/list.json', '[{"a":1}]'),
  attachment: { none: 'An export of Slack holds only links to the files.' },
  broken: [files[0], files[1], madeUpFile('export/garden/2026-03-01.json', '[{"ts":"1772359200.0001')],
  look: (items) => {
    const by = new Map(items.map((i) => [i.sourceId, i]));
    expect(by.get('C1/1772359200.000100')).toMatchObject({ sender: { address: 'pat@example.com' }, conversation: { id: 'C1', name: '#garden' }, extra: { filesNotInExport: 'plan.txt, budget' } });
    expect(by.get('D1/1770000000.000500')).toMatchObject({ title: 'Direct message with Kim Example', recipients: [{ address: 'pat@example.com' }] });
  },
});

it('goes on with the other files when one is damaged, and says which one', async () => {
  const { items, told } = await readTold(reader, [...files, madeUpFile('export/garden/2025-12-31.json', '[{"ts":"1772359200.0001')]);
  expect(items.map((i) => i.sourceId).sort()).toEqual((await readAll(reader, files)).map((i) => i.sourceId).sort());
  expect(told).toHaveLength(1);
  expect(told[0]).toContain('damaged');
});
