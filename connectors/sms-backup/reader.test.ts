import { describe, expect, it } from 'vitest';
import type { Captured } from '../../core/contract.js';
import { fileOf, readFiles } from '../../core/intake.js';
import type { InFile } from '../../core/readers/_reader.js';
import { makeZip } from '../../core/parts.test-help.js';
import { describeReader, fixture, madeUpFile, readAll } from '../../core/testkit.js';
import { arrive } from '../_shared/intake.test-help.js';
import { leadingOut, measured } from '../_shared/large.test-help.js';
import { readable } from './reader.js';
import reader from './reader.js';

const text = fixture(import.meta.dirname, 'sms.xml').toString();
const files = [madeUpFile('sms-20260302090000.xml', text), madeUpFile('calls-20260302090000.xml', fixture(import.meta.dirname, 'calls.xml'))];
const by = (items: readonly Captured[], t: string) => items.find((i) => i.text?.startsWith(t))!;

describeReader({
  reader,
  files,
  items: 5 + 3 + 4,
  foreign: madeUpFile('calls.xml', '<?xml version="1.0"?><calls><call><start>2026-03-02 10:00:00</start><caller>5555550100</caller></call></calls>'),
  attachment: { name: 'rose.png', data: 'made-up picture' },
  broken: [madeUpFile('sms-20260302090000.xml', text.slice(0, 1500))],
  look: (items) => {
    expect(by(items, 'Café')).toMatchObject({ text: 'Café at 10? \u{1F600}', direction: 'in', sender: { name: 'Kim Example', address: '+15555550101' }, recipients: [{ address: '+15555550100' }], sentAt: '2026-03-02T11:01:40.000Z', conversation: { id: '+15555550101', name: 'Kim Example' } });
    expect(by(items, 'First')).toMatchObject({ text: 'First line\nsecond "line"', direction: 'out', recipients: [{ address: '(555) 555-0102' }], conversation: { id: '5555550102', name: '(555) 555-0102' } });
    expect(items.filter((i) => i.text === 'ok')).toHaveLength(2);
    expect(items.some((i) => i.text === 'A draft')).toBe(false);
    expect(by(items, 'No signal').extra).toEqual({ state: 'not sent' });
    expect(by(items, 'A rose')).toMatchObject({ direction: 'in', sender: { name: 'Kim Example' }, title: 'Picture message', attachments: [{ name: 'rose.png', type: 'image/png' }] });
    expect(String(by(items, 'A rose').original.data)).not.toContain('bWFkZS11cCBwaWN0dXJl');
    expect(by(items, 'Who comes?')).toMatchObject({ title: 'Garden', sender: { address: '+15555550102' }, recipients: [{ address: '+15555550100' }, { address: '+15555550101' }], conversation: { id: '+15555550101 +15555550102', name: 'Kim Example, Lee Example' } });
    expect(items.find((i) => i.extra?.filesNotInExport)).toMatchObject({ direction: 'out', recipients: [{ address: '+15555550101' }, { address: '+15555550102' }], extra: { filesNotInExport: 'file 1.mp4' } });
    const calls = items.filter((i) => i.kind === 'call');
    expect(calls.map((c) => [c.direction, c.sender?.name ?? c.sender?.address, c.extra?.state])).toEqual([['in', 'Kim Example', undefined], ['out', '+15555550100', undefined], ['in', 'Number withheld', 'missed'], ['in', 'Unknown number', 'declined']]);
    expect(calls[0].extra?.seconds).toBe(62);
  },
});

it('names the people of a Google group chat, not the address of the chat', async () => {
  const addrs = (from: string, ...to: string[]) => `<addrs><addr address="${from}" type="137" charset="106" />${to.map((a) => `<addr address="${a}" type="151" charset="106" />`).join('')}</addrs>`;
  const one = (more: string, inner: string) => `<mms date="1772449300000" ${more}><parts><part seq="0" ct="text/plain" text="Hello" /></parts>${inner}</mms>`;
  const read = async (...mms: string[]) => readAll(reader, [madeUpFile('sms-1.xml', `<smses count="${mms.length}">${mms.join('')}</smses>`)]);
  const room = 'address="made-up-room@rcs.google.com"';
  const [got, unknown, sent, bot] = await read(
    one(`${room} msg_box="1" m_id="g1"`, addrs('+15555550101', 'insert-address-token', '+15555550102')),
    one(`${room} msg_box="1" m_id="g2"`, '<addrs><addr address="+15555550102" type="151" charset="106" /></addrs>'),
    one(`${room} msg_box="2" m_id="g3"`, addrs('insert-address-token', '+15555550101', '+15555550102')),
    one('address="made-up-shop@bot.rcs.google.com" msg_box="1" m_id="g4"', ''),
  );
  expect(got).toMatchObject({ sender: { address: '+15555550101' }, recipients: [{ address: '+15555550100' }, { address: '+15555550102' }], conversation: { id: 'made-up-room@rcs.google.com' } });
  expect(unknown.sender).toEqual({ name: 'Unknown' });
  expect(sent.recipients).toEqual([{ address: '+15555550101' }, { address: '+15555550102' }]);
  expect(bot.sender).toMatchObject({ address: 'made-up-shop@bot.rcs.google.com' });
});

it('takes the own number out when a message has no list of its people', async () => {
  const xml = '<smses count="1"><mms date="1772449300000" msg_box="1" m_id="n1"><parts><part seq="0" ct="text/plain" text="Hello" /></parts><addrs><addr address="+15555550101" type="137" /><addr address="5555550100" type="151" /></addrs></mms></smses>';
  const [m] = await readAll(reader, [madeUpFile('sms-1.xml', xml)]);
  expect(m).toMatchObject({ title: 'Picture message', sender: { address: '+15555550101' }, recipients: [{ address: '+15555550100' }], conversation: { id: '+15555550101' } });
  expect(m.recipients).toHaveLength(1);
});

it('makes nothing twice out of a later, larger backup, and keeps the numbers', async () => {
  const later = madeUpFile('sms-20260303090000.xml', text.replace('<sms protocol', '<sms protocol="0" address="+15555550103" date="1772449200000" type="1" body="Older" contact_name="(Unknown)" />\n  <sms protocol'));
  const first = await readAll(reader, [files[0]]);
  const second = await readAll(reader, [later]);
  expect(second).toHaveLength(first.length + 1);
  const known = new Set(first.map((i) => `${i.sourceId} ${i.version}`));
  expect(second.filter((i) => !known.has(`${i.sourceId} ${i.version}`)).map((i) => i.text)).toEqual(['Older']);
});

it('leaves a message as it is when a later backup has no pictures', async () => {
  const bare = madeUpFile('sms-1.xml', text.replace(' data="bWFkZS11cCBwaWN0dXJl"', ''));
  const [whole, without] = [await readAll(reader, [files[0]]), await readAll(reader, [bare])];
  expect(by(without, 'A rose')).toMatchObject({ sourceId: by(whole, 'A rose').sourceId, extra: { filesNotInExport: 'rose.png' } });
  const { items: got } = await arrive([bare], { has: async () => true });
  expect(by(got, 'A rose')).toBeUndefined();
  expect(by(got, 'Café')).toBeTruthy();
});

it('reads emojis that are cut in two at any place, and signs that XML doesn\'t allow', async () => {
  const xml = '<smses count="1"><sms address="1" date="1772449300000" type="1" body="a&#55357;&#56832;b&#0;c&#xD83D;d&amp;&#x26;" /></smses>';
  for (const size of [1, 2, 3, 7, 11, 500]) {
    const f: InFile = { ...madeUpFile('sms-1.xml', xml), stream: async () => (async function* () { for (let i = 0; i < xml.length; i += size) yield Buffer.from(xml.slice(i, i + size)); })() };
    expect((await readAll(reader, [f]))[0].text, `pieces of ${size}`).toBe('a\u{1F600}b c\ufffdd&&');
  }
});

it('leaves out a file that is too large for one message, says so, and goes on behind it', async () => {
  const source = async function* () {
    yield Buffer.from('<a data="');
    for (let i = 0; i < 10; i++) yield Buffer.from('A'.repeat(1000));
    yield Buffer.from('" b="c"/>');
  };
  let out = '';
  for await (const s of readable(source(), { lost: 0 }, 2500)) out += s;
  expect(out).toMatch(/^<a data="A{3000}!" b="c"\/>$/);
});

it('is found in a ZIP by the intake, before the reader of call lists', async () => {
  const { readers } = await import('../generated.js');
  const zip = fileOf('backup.zip', leadingOut(await makeZip({ 'xx/xx/sms-1.xml': text, 'calls-1.xml': fixture(import.meta.dirname, 'calls.xml') })));
  const got: Captured[] = [];
  for await (const c of readFiles([zip], { account: 'a', own: [], timeZone: 'UTC', allReaders: readers, final: true, now: () => new Date(), log: () => undefined }, { waiting: new Map(), unread: [] })) got.push(c);
  expect(got.filter((c) => c.kind === 'message')).toHaveLength(8);
  expect(got.filter((c) => c.kind === 'call')).toHaveLength(4);
});

it('reads 100,000 texts and 300 MB of pictures without holding them', { timeout: 300_000 }, async () => {
  const picture = Buffer.alloc(3 * 1024 * 1024, 'QUJD');
  const source = function* (): Generator<Uint8Array> {
    yield Buffer.from('<?xml version="1.0" encoding="UTF-8"?><smses count="100075">');
    for (let i = 0; i < 100; i++) yield Buffer.from(Array.from({ length: 1000 }, (_x, n) => `<sms address="+15555550101" date="${1700000000000 + i * 1e6 + n}" type="${1 + (n % 2)}" body="Message ${i} ${n}" contact_name="Kim Example" />\n`).join(''));
    for (let i = 0; i < 75; i++) {
      yield Buffer.from(`<mms address="+15555550101" date="${1710000000000 + i}" msg_box="1" m_id="m${i}"><parts><part ct="image/jpeg" cl="a.jpg" data="`);
      yield picture;
      yield Buffer.from(`${'A'.repeat(1024 * 1024)}" /></parts></mms>`);
    }
    yield Buffer.from('</smses>');
  };
  const { count, seconds, megabytes } = await measured(reader, 'sms-1.xml', source);
  expect(count).toBe(100_075);
  expect(seconds).toBeLessThan(90);
  expect(megabytes).toBeLessThan(400);
});

describe('numbers, times and versions', () => {
  const read = async (body: string) => readAll(reader, [madeUpFile('sms-1.xml', `<?xml version="1.0"?><smses count="1">${body}</smses>`)]);
  const text = (o: string) => `<sms address="+15555550101" body="Hello" ${o} />`;
  const picture = (o: string) => `<mms msg_box="1" address="+15555550101" m_type="132" m_id="a" ${o}><parts><part seq="0" ct="text/plain" text="Hi" /></parts><addrs /></mms>`;
  it('knows seconds and milliseconds', async () => {
    const items = await read(text('type="1" date="1770995100000"') + picture('date="1770995100"') + picture('date="1770995100000"'));
    expect(items.map((i) => i.sentAt)).toEqual(Array(3).fill('2026-02-13T15:05:00.000Z'));
  });
  it('one that was waiting and is sent now is a new version of itself', async () => {
    const [[waiting], [sent]] = [await read(text('type="6" date="1770995100000"')), await read(text('type="2" date="1770995100000"'))];
    expect(sent.sourceId).toBe(waiting.sourceId);
    expect([waiting.version, sent.version]).toEqual(['waiting to be sent', 'message']);
  });
  it('two picture messages with the same number of the network at two times are two', async () => {
    const [one] = await read(picture('date="1770995100000"'));
    const [other] = await read(picture('date="1770995200000"'));
    expect(other.sourceId).not.toBe(one.sourceId);
  });
});
