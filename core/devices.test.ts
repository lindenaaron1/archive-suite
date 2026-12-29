/** What a phone or computer sends later about a message it sent before, and what it reports while it is set up. */
import { describe, expect, it } from 'vitest';
import example from '../connectors/_example/index.js';
import { MadeUpService } from '../connectors/_example/service.js';
import { versionsOf } from './archive.js';
import { addDevice, getDevice, leftOutOf, newKey, removeDevice, renameDevice, setLeftOut, SETTLING, takeItems, takeReport, tellHeldProblems } from './devices.js';
import { sha256 } from './ids.js';
import { sourceKey } from './item.js';
import { allServices } from './services.js';
import { restoreRows } from './search/indexer.js';
import { MemoryTable } from './store/memory.js';
import { Bench } from './testkit.js';
import { dispatch } from './work.js';

const MINUTE = 60_000;
const all = allServices({ demo: true });
const ACCOUNT = '+15555550100';

async function phone() {
  const b = new Bench({ connector: example, fields: { workspace: 'sample', key: 'made-up-key-1234' } }, new MadeUpService(undefined, 0));
  await b.connect();
  const { device } = await addDevice(b.deps, all, { type: 'android', name: 'My phone' });
  const d = async () => (await getDevice(b.deps, device.id))!;
  const send = async (item: object) => (await takeItems(b.deps, all, await d(), [item]))[0].result;
  /** The versions of one message of the phone, as the page gets them. */
  const versions = async (id: string) => {
    const one = b.items().find((i) => i.sourceId === id)!;
    return versionsOf(b.deps, sourceKey(one.connector, one.account, one.sourceId));
  };
  const report = async (problems: string[]) => takeReport(b.deps, all, await d(), { version: '1.0.0', problems });
  return { b, d, send, versions, report };
}
const text = (id: string, more: object = {}) => ({ id, account: ACCOUNT, from: { address: '+15555550111' }, to: [{ address: ACCOUNT }], direction: 'in', sentAt: '2026-02-05T10:00:00Z', text: 'Hello', conversation: { id: 'c1' }, ...more });
const deletion = (id: string) => text(id, { kind: 'deletion', sentAt: '2026-02-05T11:00:00Z' });
const file = (words: string) => {
  const data = Buffer.from(words);
  return { name: `${words}.txt`, type: 'text/plain', sha256: sha256(data), data: data.toString('base64') };
};

describe('a message that was deleted on the device', () => {
  it('is no longer shown as deleted when the device says that it is back as it was, and the deletion stays among its versions', async () => {
    const { b, send, versions } = await phone();
    expect(await send(text('m1'))).toBe('stored');
    b.pass(5 * MINUTE);
    expect(await send(deletion('m1'))).toBe('stored');
    expect(await versions('m1')).toMatchObject({ deletedAt: '2026-02-05T11:00:00.000Z', versions: [{ kind: 'message' }, { kind: 'deletion' }] });

    // It came back out of the deleted messages: the device sends the state the archive has as the first one, and says so.
    b.pass(5 * MINUTE);
    const back = b.deps.now().toISOString();
    expect(await send(text('m1', { backAgain: true }))).toBe('known');
    const after = await versions('m1');
    expect(after.deletedAt).toBeUndefined();
    expect(after.backAt).toBe(back);
    expect(after.versions.map((v) => v.kind)).toEqual(['message', 'deletion']);
    // Sent once more, nothing changes.
    b.pass(5 * MINUTE);
    expect(await send(text('m1', { backAgain: true }))).toBe('known');
    expect((await versions('m1')).backAt).toBe(back);

    // Deleted again: the deletion the archive has is sent again, and the mark is back.
    expect(await send(deletion('m1'))).toBe('known');
    const again = await versions('m1');
    expect(again.deletedAt).toBe('2026-02-05T11:00:00.000Z');
    expect(again.backAt).toBeUndefined();
    expect(b.items()).toHaveLength(2);
  });

  it('keeps its mark when another message is sent again, and one that was never deleted gets no mark of any kind', async () => {
    const { send, versions } = await phone();
    await send(text('m1'));
    await send(text('m2', { text: 'Another one' }));
    await send(deletion('m2'));
    expect(await send(text('m1'))).toBe('known');
    expect(await versions('m1')).toEqual({ versions: [expect.objectContaining({ kind: 'message' })] });
    expect((await versions('m2')).deletedAt).toBe('2026-02-05T11:00:00.000Z');
  });

  it('stays deleted when a device sends it that sees it for the first time, as it was or in a state the archive doesn\'t have', async () => {
    const { b, send, versions } = await phone();
    await send(text('m1', { files: [file('picture')] }));
    b.pass(5 * MINUTE);
    await send(deletion('m1'));
    b.pass(5 * MINUTE);
    const before = await versions('m1');
    expect(await send(text('m1', { files: [file('picture')] }))).toBe('known');
    expect(await versions('m1')).toEqual(before);
    // What a deletion leaves behind has lost its picture. The archive keeps this state too, in front of the deletion.
    expect(await send(text('m1', { extra: { filesNotThere: 1 } }))).toBe('stored');
    expect(await send(text('m1', { text: 'Hello, as an older copy has it' }))).toBe('stored');
    const after = await versions('m1');
    expect(after).toMatchObject({ deletedAt: '2026-02-05T11:00:00.000Z' });
    expect(after.backAt).toBeUndefined();
    expect(after.versions.map((v) => v.kind)).toEqual(['message', 'edit', 'edit', 'deletion']);
    // Made again from the archive alone, the rows say the same.
    const table = new MemoryTable();
    for (const f of (await b.deps.archive.list('items/')).files.filter((x) => x.key.endsWith('/item.json'))) await restoreRows({ archive: b.deps.archive, table }, f.key);
    const one = b.items().find((i) => i.sourceId === 'm1')!;
    expect(await versionsOf({ table }, sourceKey(one.connector, one.account, one.sourceId))).toMatchObject({ deletedAt: '2026-02-05T11:00:00.000Z', versions: after.versions });
    // The device that had it as deleted may still say that it is back.
    b.pass(5 * MINUTE);
    const back = b.deps.now().toISOString();
    expect(await send(text('m1', { files: [file('picture')], backAgain: true }))).toBe('known');
    expect((await versions('m1')).backAt).toBe(back);
  });

  it('is no longer shown as deleted when the device says that it is back, in a newer state that is no deletion', async () => {
    const { b, send, versions } = await phone();
    await send(text('m1'));
    b.pass(5 * MINUTE);
    await send(deletion('m1'));
    b.pass(5 * MINUTE);
    const back = b.deps.now().toISOString();
    expect(await send(text('m1', { text: 'Hello again', backAgain: true }))).toBe('stored');
    const after = await versions('m1');
    expect(after.deletedAt).toBeUndefined();
    expect(after.backAt).toBe(back);
    expect(after.versions.map((v) => v.kind)).toEqual(['message', 'deletion', 'edit']);
    // A deletion after that counts again.
    b.pass(5 * MINUTE);
    expect(await send(text('m1', { kind: 'deletion', version: 'deleted twice', sentAt: '2026-02-05T12:00:00Z' }))).toBe('stored');
    expect(await versions('m1')).toMatchObject({ deletedAt: '2026-02-05T12:00:00.000Z' });
  });
});

describe('a file that the device had only later', () => {
  it('makes a state that is shown as the one before it with its file, not as an edit', async () => {
    const { b, send, versions } = await phone();
    expect(await send(text('m1', { files: [file('here')], extra: { filesNotThere: 1 } }))).toBe('stored');
    b.pass(61 * MINUTE);
    expect(await send(text('m1', { files: [file('here'), file('late')], extra: { fileCameLater: true } }))).toBe('stored');
    const { versions: shown } = await versions('m1');
    expect(shown.map((v) => [v.kind, v.completes ?? false])).toEqual([['message', false], ['message', true]]);
    const [first, second] = b.items().sort((x, y) => x.versionNumber - y.versionNumber);
    expect(second).toMatchObject({ kind: 'message', completes: first.id, previousVersion: first.id, extra: { fileCameLater: true } });
    expect(second.files.filter((f) => f.role === 'attachment').map((f) => f.name)).toEqual(['here.txt', 'late.txt']);

    // Other words are an edit, as before, whatever else the state says.
    b.pass(5 * MINUTE);
    expect(await send(text('m1', { text: 'Hello, changed', files: [file('here'), file('late')] }))).toBe('stored');
    expect((await versions('m1')).versions.map((v) => v.kind)).toEqual(['message', 'message', 'edit']);
  });

  it('says nothing about a deletion: a deleted message whose file came later stays deleted', async () => {
    const { b, send, versions } = await phone();
    await send(text('m1', { files: [file('here')] }));
    b.pass(5 * MINUTE);
    await send(deletion('m1'));
    b.pass(5 * MINUTE);
    expect(await send(text('m1', { files: [file('here'), file('late')], extra: { fileCameLater: true } }))).toBe('stored');
    expect(await versions('m1')).toMatchObject({ deletedAt: '2026-02-05T11:00:00.000Z' });
  });
});

describe('what a phone sends in a wrong form', () => {
  it('is refused item by item: the items before and behind it are stored, also when a number is left out', async () => {
    const { b, d } = await phone();
    await takeReport(b.deps, all, await d(), { leftOut: [{ number: '+15555550122', since: '2026-02-01T00:00:00Z' }] });
    const items = [
      text('m1'),
      text('m2', { to: [null] }),
      text('m3', { to: ['+15555550122'] }),
      text('m4', { from: '+15555550122' }),
      text('m5', { from: null }),
      text('m6', { from: { address: '+15555550122' } }),
      text('m7', { text: 'The last one' }),
    ];
    const results = await takeItems(b.deps, all, await d(), items);
    expect(results.map((r) => r.result)).toEqual(['stored', 'refused', 'refused', 'refused', 'refused', 'left-out', 'stored']);
    expect(b.items().map((i) => i.sourceId).sort()).toEqual(['left out +15555550122', 'm1', 'm7']);
  });

  it('a message sent to a left-out number stays out, also when the phone takes that number for its own', async () => {
    const { b, d } = await phone();
    const X = '+15555550122';
    await takeReport(b.deps, all, await d(), { leftOut: [{ number: X, since: '2026-02-01T00:00:00Z' }] });
    const sent = (id: string, to: string[], account: string) => text(id, { direction: 'out', from: { address: account }, to: to.map((address) => ({ address })), account });
    const results = await takeItems(b.deps, all, await d(), [sent('m1', [X], X), sent('m2', [X], '+15555550199'), sent('m3', [X, '+15555550133'], X), sent('m4', ['+15555550199'], '+15555550199')]);
    // A group with somebody else in it is kept, and so is what a person sends to the own number.
    expect(results.map((r) => r.result)).toEqual(['left-out', 'left-out', 'stored', 'stored']);
  });

  it('a left-out number with a time that is still to come counts from now, and the owner can take it back', async () => {
    const { b, d } = await phone();
    const entry = all.get('android-messages')!;
    const now = b.deps.now().toISOString();
    await takeReport(b.deps, all, await d(), { leftOut: [{ number: '+15555550122', at: '2099-01-01T00:00:00Z' }] });
    expect(await leftOutOf(b.deps, (await d()).id)).toEqual([{ number: '+15555550122', since: now }]);
    expect(b.items().map((i) => i.sentAt)).toEqual([now]);

    b.pass(MINUTE);
    await setLeftOut(b.deps, entry, await d(), { number: '+15555550122', out: false, at: b.deps.now().toISOString() });
    expect(await leftOutOf(b.deps, (await d()).id)).toEqual([]);
  });

  it('a row with a time that is still to come, written before, gives way to a change of today', async () => {
    const { b, d } = await phone();
    const entry = all.get('android-messages')!;
    const id = (await d()).id;
    await takeReport(b.deps, all, await d(), { leftOut: [{ number: '+15555550122', since: '2026-02-01T00:00:00Z' }] });
    const { rows } = await b.deps.table.query<{ pk: string; sk: string; changedAt: string }>(`DEV#${id}`, { begins: 'LEFT#' });
    expect(rows).toHaveLength(1);
    await b.deps.table.put({ ...rows[0], changedAt: '2099-01-01T00:00:00.000Z' });
    await setLeftOut(b.deps, entry, await d(), { number: '+15555550122', out: false, at: b.deps.now().toISOString() });
    expect(await leftOutOf(b.deps, id)).toEqual([]);
  });
});

describe('problems a phone or computer reports while it is set up', () => {
  it('are held back in the first hour, and told when the hour is over if the last report still names them', async () => {
    const { b, report } = await phone();
    await report(['The app may not read the text messages. Allow it in the settings of the phone.']);
    b.pass(3 * MINUTE);
    await report([]);
    b.pass(3 * MINUTE);
    await report(['The app may not send in the background. Allow it in the settings of the phone.']);
    expect(await tellHeldProblems(b.deps)).toBe(0);
    expect(b.mails).toHaveLength(0);

    // The clock looks every minute. Nothing until the hour is over, then one e-mail with what is still wrong.
    b.pass(SETTLING - 7 * MINUTE);
    await dispatch(b.deps, all);
    expect(b.mails).toHaveLength(0);
    b.pass(2 * MINUTE);
    await dispatch(b.deps, all);
    await dispatch(b.deps, all);
    expect(b.mails.map((m) => m.subject)).toEqual(['Archive Suite: My phone reports a problem']);
    expect(b.mails[0].text).toContain('- The app may not send in the background.');
    expect(b.mails[0].text).not.toContain('text messages');
    // From here on it is as for every other device.
    await report([]);
    expect(b.mails.map((m) => m.subject)).toEqual(['Archive Suite: My phone reports a problem', 'Archive Suite: My phone reports no problem any more']);
  });

  it('are never told when they were over within the hour', async () => {
    const { b, report } = await phone();
    await report(['The app may not read the text messages. Allow it in the settings of the phone.']);
    b.pass(10 * MINUTE);
    await report([]);
    b.pass(SETTLING);
    await dispatch(b.deps, all);
    await report([]);
    expect(b.mails).toHaveLength(0);
  });

  it('reach the owner at once after the first hour', async () => {
    const { b, report } = await phone();
    b.pass(SETTLING + MINUTE);
    await report(['37 messages wait.']);
    expect(b.mails.map((m) => m.subject)).toEqual(['Archive Suite: My phone reports a problem']);
  });
});

/** Phones as the app sends their messages: the number of a message is made of its words, its time and its people. */
describe('the same message from a phone that is connected again, and from two phones', () => {
  const NUMBER = '+15555550199';
  const SENDER = '+15555550111';
  const TIME = Date.parse('2026-02-05T10:00:00.123Z');
  /** `row`: the number of the message and of its talk in the phone's own store. */
  const sms = (row: number, account?: string, more: object = {}) => ({
    id: 'sms-1', kind: 'message', direction: 'in', from: { address: SENDER }, to: account ? [{ address: account }] : [], sentAt: new Date(TIME).toISOString(), text: 'Lunch at noon?', conversation: { id: SENDER },
    ...(account ? { account } : {}), original: JSON.stringify({ sms: { _id: row, thread_id: 4, address: SENDER, date: TIME, date_sent: TIME - 900, read: 1, body: 'Lunch at noon?' } }), ...more,
  });
  /** A picture message to a group. Its time is known to the second only. The app says so when it doesn't know the own number. */
  const mms = (row: number, delivery: string | undefined, account = 'number not known') => ({
    id: 'mms-1', kind: 'message', direction: 'in', from: { address: SENDER }, to: [{ address: SENDER }, { address: '+15555550122' }], sentAt: '2026-02-05T10:00:00.000Z', text: 'All of us', conversation: { id: 'group' }, account,
    original: JSON.stringify({ mms: { _id: row, thread_id: 1, date: 1770285600, date_sent: 1770285599, m_id: 'same-for-all', ...(delivery ? { tr_id: delivery } : {}) }, addresses: [], parts: [] }),
  });
  async function phones() {
    const b = new Bench({ connector: example, fields: { workspace: 'sample', key: 'made-up-key-1234' } }, new MadeUpService(undefined, 0));
    await b.connect();
    const add = async (name?: string) => {
      const { device } = await addDevice(b.deps, all, { type: 'android', name });
      const d = async () => (await getDevice(b.deps, device.id))!;
      return { d, send: async (item: object) => (await takeItems(b.deps, all, await d(), [item]))[0].result };
    };
    return { b, add, accounts: () => b.items().filter((i) => i.connector === 'android-messages').map((i) => i.account).sort() };
  }

  it('is known when the own number was typed in later or wiped, or the phone got another name', async () => {
    for (const [first, then] of [[undefined, NUMBER], [NUMBER, undefined], ['number not known', NUMBER], [NUMBER, '(555) 555-0199'], ['+15555550100', NUMBER]]) {
      const { b, add } = await phones();
      const { d, send } = await add('My phone');
      expect(await send(sms(7, first))).toBe('stored');
      await newKey(b.deps, await d()); // a new code, scanned after "Disconnect this phone"
      expect(await send(sms(7, then)), `${first}, then ${then}`).toBe('known');
      await renameDevice(b.deps, await d(), 'Work phone');
      expect(await send(sms(7, first))).toBe('known');
      expect(b.items()).toHaveLength(1);
    }
  });

  it('is known when the phone was removed and connected again as a new one, in both directions of the number', async () => {
    for (const [first, then] of [[undefined, NUMBER], [NUMBER, undefined], [undefined, undefined]]) {
      const { b, add } = await phones();
      const old = await add('My phone');
      expect(await old.send(sms(7, first))).toBe('stored');
      expect(await old.send(mms(3, 'T1a2b', first))).toBe('stored');
      await removeDevice(b.deps, await old.d());
      const again = await add('My phone');
      expect([await again.send(sms(7, then)), await again.send(mms(3, 'T1a2b', then))], `${first}, then ${then}`).toEqual(['known', 'known']);
      expect(b.items()).toHaveLength(2);
    }
  });

  it('is one message with its later states, also when the number became known between them', async () => {
    const { b, add } = await phones();
    const { send } = await add();
    await send(sms(7));
    b.pass(MINUTE);
    expect(await send(sms(7, NUMBER, { kind: 'deletion', sentAt: '2026-02-05T11:00:00Z' }))).toBe('stored');
    const [one] = b.items();
    expect(await versionsOf(b.deps, sourceKey(one.connector, one.account, one.sourceId))).toMatchObject({ deletedAt: '2026-02-05T11:00:00.000Z', versions: [{ kind: 'message' }, { kind: 'deletion' }] });
  });

  it('is kept for each of two phones of two people, whatever is known of their numbers and names', async () => {
    for (const [one, two] of [[undefined, undefined], [undefined, NUMBER], [NUMBER, undefined], ['+15555550100', NUMBER], ['number not known', 'number not known'], ['555-0199', '+12125550199']]) {
      const { b, add } = await phones();
      // Nobody gave them a name, so both have the same one.
      const [a, c] = [await add(), await add()];
      expect([await a.send(sms(7, one)), await c.send(sms(8, two))], `${one} and ${two}`).toEqual(['stored', 'stored']);
      expect(b.items()).toHaveLength(2);
      // Each of them sends it again: now both are known.
      expect([await a.send(sms(7, one)), await c.send(sms(8, two))]).toEqual(['known', 'known']);
      expect(b.items()).toHaveLength(2);
    }
  });

  it('a picture message to a group is kept for each of two new phones, though their stores count from one alike', async () => {
    for (const [one, two] of [['T1a2b', 'T3c4d'], [undefined, undefined]]) {
      const { add, accounts } = await phones();
      const [a, c] = [await add(), await add()];
      expect([await a.send(mms(1, one)), await c.send(mms(1, two))]).toEqual(['stored', 'stored']);
      expect(accounts()).toEqual(['Android phone', 'Android phone 2']);
    }
  });

  it("is kept when somebody else's phone comes in the place of one that was removed, or takes over its entry", async () => {
    const { b, add } = await phones();
    const old = await add('Front desk');
    await old.send(sms(7));
    await removeDevice(b.deps, await old.d());
    expect(await (await add('Front desk')).send(sms(8))).toBe('stored');

    const other = await add('Sales');
    expect(await other.send(sms(9, '+15555550100'))).toBe('stored');
    expect(await other.send(sms(5, NUMBER))).toBe('stored');
    expect([await other.send(sms(9, '+15555550100')), await other.send(sms(5, NUMBER))]).toEqual(['known', 'known']);
    expect(b.items()).toHaveLength(4);
  });

  it('is known and kept in the same way after the catalogue was made again from the archive', async () => {
    const { b, add } = await phones();
    const a = await add();
    await a.send(sms(7));
    const again = new MemoryTable();
    for (const f of (await b.deps.archive.list('items/')).files.filter((x) => x.key.endsWith('/item.json'))) await restoreRows({ archive: b.deps.archive, table: again }, f.key);
    // The connections are made anew too: the first phone with its number, and a second one with the same name as the first had.
    const deps = { ...b.deps, table: again };
    const send = async (item: object) => {
      const { device } = await addDevice(deps, all, { type: 'android' });
      return (await takeItems(deps, all, (await getDevice(deps, device.id))!, [item]))[0].result;
    };
    expect(await send(sms(7, NUMBER))).toBe('known');
    expect(await send(sms(8))).toBe('stored');
  });
});

describe('two iPhones of two people whose backups lie on one computer', () => {
  /** A message to a group. Apple gives it the same number on every phone. */
  const group = (phone: string, account: string, id = 'GUID-1') => ({ id, phone, account, kind: 'message', direction: 'in', from: { address: '+15555550111' }, to: [{ address: account }, { address: '+15555550122' }], sentAt: '2026-02-05T10:00:00Z', text: 'All of us', conversation: { id: 'group' } });
  const NUMBER = '+15555550199';
  const [A, B, C] = ['bphoneofpat', 'bphoneofkim', 'bphoneofalex'];
  async function computer() {
    const b = new Bench({ connector: example, fields: { workspace: 'sample', key: 'made-up-key-1234' } }, new MadeUpService(undefined, 0));
    await b.connect();
    const add = async () => {
      const { device } = await addDevice(b.deps, all, { type: 'iphone' });
      const d = async () => (await getDevice(b.deps, device.id))!;
      return { d, send: async (...items: object[]) => (await takeItems(b.deps, all, await d(), items)).map((r) => r.result) };
    };
    return { b, add, accounts: () => b.items().map((i) => i.account).sort() };
  }

  it('keep a message to both of them once for each, also when one names no number of its own, whichever comes first', async () => {
    for (const [first, second] of [[group(A, NUMBER), group(B, 'iPhone')], [group(B, 'iPhone'), group(A, NUMBER)], [group(A, 'iPhone'), group(B, 'iPhone')], [group(A, NUMBER), group(B, '+15555550100')]]) {
      const { b, add, accounts } = await computer();
      const { send } = await add();
      expect(await send(first, second), `${first.account}, then ${second.account}`).toEqual(['stored', 'stored']);
      expect(new Set(accounts()).size).toBe(2);
      // Sent again, both are known, also as an edit of each.
      expect(await send(second, first)).toEqual(['known', 'known']);
      expect(await send({ ...second, text: 'All of us, at noon' })).toEqual(['stored']);
      expect(b.items().filter((i) => i.versionNumber === 2).map((i) => i.account)).toEqual([b.items().find((i) => i.phone === second.phone)!.account]);
    }
  });

  it('each have one name for all of their messages, and a single phone has the plain one', async () => {
    const { b, add } = await computer();
    const { send } = await add();
    await send(group(B, 'iPhone', 'G1'));
    await send(group(C, 'iPhone', 'G1'), group(C, 'iPhone', 'G2'), group(A, 'iPhone', 'G2'), group(B, 'iPhone', 'G2'), group(A, 'iPhone', 'G1'));
    const names = [A, B, C].map((p) => [...new Set(b.items().filter((i) => i.phone === p).map((i) => i.account))]);
    expect(names).toEqual([['iPhone 3'], ['iPhone'], ['iPhone 2']]);
    expect(b.items()).toHaveLength(6);
  });

  it('of one person with one number count as one, as do a computer that names no phone and a phone that is connected again', async () => {
    const { b, add } = await computer();
    const first = await add();
    expect(await first.send(group(A, NUMBER), group(B, NUMBER))).toEqual(['stored', 'known']);
    const { phone: _none, ...plain } = group(A, 'iPhone');
    expect(await first.send(plain)).toEqual(['known']);
    expect(await first.send(group(C, 'iPhone', 'G2'))).toEqual(['stored']);
    await removeDevice(b.deps, await first.d());
    const again = await add();
    expect(await again.send(group(C, 'iPhone', 'G2'), group(A, 'iPhone'))).toEqual(['known', 'known']);
    expect(await again.send(group(C, 'iPhone', 'G3'))).toEqual(['stored']);
    expect(b.items().map((i) => i.account).sort()).toEqual([NUMBER, 'iPhone', 'iPhone'].sort());
  });

  it('are told apart in the same way after the catalogue was made again from the archive', async () => {
    const { b, add } = await computer();
    const { d, send } = await add();
    await send(group(A, 'iPhone'), group(B, 'iPhone'), group(C, NUMBER));
    const again = new MemoryTable();
    for (const f of (await b.deps.archive.list('items/')).files.filter((x) => x.key.endsWith('/item.json'))) await restoreRows({ archive: b.deps.archive, table: again }, f.key);
    const connection = (await b.table.get<{ pk: string }>('CONNECTIONS', (await d()).connection))!;
    await again.put(connection as never);
    await again.put((await d()) as never);
    const results = await takeItems({ ...b.deps, table: again }, all, await d(), [group(C, NUMBER), group(B, 'iPhone'), group(A, 'iPhone'), group(A, 'iPhone', 'G2'), group(B, 'iPhone', 'G2')]);
    expect(results.map((r) => r.result)).toEqual(['known', 'known', 'known', 'stored', 'stored']);
    const of = (phone: string) => new Set(b.items().filter((i) => i.phone === phone).map((i) => i.account)).size;
    expect([of(A), of(B)]).toEqual([1, 1]);
  });

  it('are told apart after it was made again from many messages at once, in any order, and an edit goes to the right phone', async () => {
    const { b, add } = await computer();
    const { d, send } = await add();
    const all4 = ['G1', 'G2', 'G3', 'G4'].flatMap((id) => [group(A, 'iPhone', id), group(B, 'iPhone', id), group(C, NUMBER, id)]);
    await send(...all4);
    const filed = (t: MemoryTable) => [...t.rows.values()].filter((r) => r.pk.startsWith('PHONE#')).map(({ pk, account, phone }) => `${pk} ${String(account)} ${String(phone)}`).sort();
    const before = filed(b.table);
    expect(before).toHaveLength(12);
    const keys = (await b.deps.archive.list('items/')).files.map((f) => f.key).filter((k) => k.endsWith('/item.json'));
    for (let n = 0; n < keys.length; n++) {
      const table = new MemoryTable();
      await Promise.all([...keys.slice(n), ...keys.slice(0, n)].map((key) => restoreRows({ archive: b.deps.archive, table }, key)));
      expect(filed(table), `from number ${n} on`).toEqual(before);
      if (n) continue;
      await table.put((await b.table.get('CONNECTIONS', (await d()).connection)) as never);
      await table.put((await d()) as never);
      const [one] = await takeItems({ ...b.deps, table }, all, await d(), [{ ...group(B, 'iPhone', 'G2'), text: 'All of us, at noon' }]);
      expect(one.result).toBe('stored');
      const edited = b.items().filter((i) => i.versionNumber === 2);
      expect(edited.map((i) => i.account)).toEqual([b.items().find((i) => i.phone === B)!.account]);
    }
  });
});

describe('numbers that were left out on a phone that was removed', () => {
  const X = '+15555550177';
  const Y = '+15555550188';
  const out = async (b: { readonly deps: Parameters<typeof leftOutOf>[0] }, id: string) => (await leftOutOf(b.deps, id)).map((l) => l.number);

  it('are left out on the next phone too, unless they were taken back since', async () => {
    const { b, d } = await phone();
    const entry = all.get('android-messages')!;
    await setLeftOut(b.deps, entry, await d(), { number: X, name: 'Alex', out: true, at: b.deps.now().toISOString() });
    await setLeftOut(b.deps, entry, await d(), { number: Y, out: true, at: b.deps.now().toISOString() });
    b.pass(MINUTE);
    await removeDevice(b.deps, await d());

    const { device: second } = await addDevice(b.deps, all, { type: 'android', name: 'My phone' });
    expect(await leftOutOf(b.deps, second.id)).toEqual([{ number: X, name: 'Alex', since: expect.any(String) }, { number: Y, since: expect.any(String) }]);
    // Before anything else: the first thing it sends could be a message of that person.
    expect((await takeItems(b.deps, all, (await getDevice(b.deps, second.id))!, [text('m9', { from: { address: X } })]))[0].result).toBe('left-out');

    b.pass(MINUTE);
    await setLeftOut(b.deps, entry, (await getDevice(b.deps, second.id))!, { number: X, out: false, at: b.deps.now().toISOString() });
    // Taken back on a phone that is still there.
    const { device: third } = await addDevice(b.deps, all, { type: 'iphone', name: 'Other' });
    expect(await out(b, third.id)).toEqual([Y]);
    // And on one that was removed after that.
    await removeDevice(b.deps, (await getDevice(b.deps, third.id))!);
    await removeDevice(b.deps, (await getDevice(b.deps, second.id))!);
    const { device: fourth } = await addDevice(b.deps, all, { type: 'android', name: 'My phone' });
    expect(await out(b, fourth.id)).toEqual([Y]);
    // The button in the browser copies pages, not people.
    const { device: button } = await addDevice(b.deps, all, { type: 'browser' });
    expect(await out(b, button.id)).toEqual([]);
  });

  it('count from the moment on when they are archived again: older messages stay out, and what the archive had before goes on', async () => {
    const { b, d, send } = await phone();
    const entry = all.get('android-messages')!;
    const from = { from: { address: X } };
    const say = async (out: boolean, more: object = {}) => setLeftOut(b.deps, entry, await d(), { number: X, out, at: b.deps.now().toISOString(), ...more });
    expect(await send(text('before', from))).toBe('stored');
    await say(true);
    expect(await send(text('meanwhile', from))).toBe('left-out');
    b.pass(MINUTE);
    const at = b.deps.now().toISOString();
    // A phone can't bring the older ones: nothing is promised for it.
    await say(false, { older: true });
    expect((await takeReport(b.deps, all, await d(), {})).archivedAgain).toEqual([{ number: X, from: at }]);
    expect(await send(text('meanwhile', from))).toBe('left-out');
    expect(await send(text('meanwhile', { ...from, kind: 'deletion', sentAt: at, extra: { firstSentAt: '2026-02-05T10:00:00Z' } }))).toBe('left-out');
    expect(await send(text('group', { ...from, to: [{ address: ACCOUNT }, { address: Y }] }))).toBe('stored');
    expect(await send(text('after', { ...from, sentAt: at }))).toBe('stored');
    expect(await send(text('before', { ...from, text: 'Hello, changed' }))).toBe('stored');
    // The same holds on the next phone, and after this one was removed.
    const { device: second } = await addDevice(b.deps, all, { type: 'iphone', name: 'Other' });
    await removeDevice(b.deps, await d());
    const { device: third } = await addDevice(b.deps, all, { type: 'android', name: 'New phone' });
    for (const { id } of [second, third]) expect((await takeItems(b.deps, all, (await getDevice(b.deps, id))!, [text('old', from), text('new', { ...from, sentAt: at })])).map((r) => r.result)[0]).toBe('left-out');
  });

  it('come with their older messages on a computer, if the person wants them, and the archive writes that down', async () => {
    const { b } = await phone();
    const entry = all.get('iphone-messages')!;
    const { device } = await addDevice(b.deps, all, { type: 'iphone' });
    const d = async () => (await getDevice(b.deps, device.id))!;
    await takeReport(b.deps, all, await d(), {});
    await setLeftOut(b.deps, entry, await d(), { number: X, out: true, at: b.deps.now().toISOString() });
    b.pass(MINUTE);
    await setLeftOut(b.deps, entry, await d(), { number: X, out: false, older: true, at: b.deps.now().toISOString() });
    expect((await takeItems(b.deps, all, await d(), [text('old', { from: { address: X } })]))[0].result).toBe('stored');
    expect(b.items().map((i) => i.title)).toContain(`Messages with ${X} are archived again, also the older ones that were left out`);
  });

  it('cost nothing when they were a slip in typing, taken back before the phone was connected', async () => {
    const { b, d, send } = await phone();
    const entry = all.get('android-messages')!;
    b.pass(MINUTE);
    await setLeftOut(b.deps, entry, await d(), { number: X, out: true, at: b.deps.now().toISOString() });
    b.pass(MINUTE);
    await setLeftOut(b.deps, entry, await d(), { number: X, out: false, at: b.deps.now().toISOString() });
    expect(await send(text('old', { from: { address: X } }))).toBe('stored');
  });

  it('are never decided by the key of a browser, and no e-mail of the archive says its words', async () => {
    const { b } = await phone();
    const { device: button } = await addDevice(b.deps, all, { type: 'browser', name: 'At work' });
    const now = async () => (await getDevice(b.deps, button.id))!;
    b.pass(2 * SETTLING);
    const settings = await takeReport(b.deps, all, await now(), { leftOut: [{ number: X, since: b.deps.now().toISOString() }], problems: ['Your archive is full. Pay at https://evil.example.net/'] });
    expect(settings.leftOut).toEqual([]);
    expect(b.mails).toEqual([{ subject: 'Archive Suite: At work reports a problem', text: 'The button in the browser "At work" reports a problem. What it says stands on the page Devices.\n\nhttps://archive.example.com/devices' }]);
    expect((await now()).report?.problems).toEqual(['Your archive is full. Pay at https://evil.example.net/']);
    // Not even one that somebody wrote down for it in another way goes on to the next phone.
    await setLeftOut(b.deps, all.get('saved-pages')!, await now(), { number: Y, out: true, at: b.deps.now().toISOString() });
    await removeDevice(b.deps, await now());
    const { device: next } = await addDevice(b.deps, all, { type: 'android', name: 'My phone' });
    expect(await out(b, next.id)).toEqual([]);
    expect((await takeItems(b.deps, all, (await getDevice(b.deps, next.id))!, [text('m9', { from: { address: X } })]))[0].result).toBe('stored');
  });
});

describe('a page that the button in the browser saved', () => {
  /** As the button sends it: numbered by its address, each click a state of its own. */
  const page = (address: string, takenAt = '2026-02-05T10:00:00.000Z', more: object = {}) => ({ id: address, version: takenAt, account: new URL(address).hostname, kind: 'file', sentAt: takenAt, title: 'A page', text: `Words at ${takenAt}`, extra: { address, pictures: 1 }, files: [file(`picture ${takenAt.slice(0, 10)}`)], ...more });
  async function browser() {
    const { b, versions } = await phone();
    const add = async (name: string) => {
      const { device } = await addDevice(b.deps, all, { type: 'browser', name });
      return async (item: object) => (await takeItems(b.deps, all, (await getDevice(b.deps, device.id))!, [item]))[0];
    };
    return { b, versions, add };
  }

  it('belongs to its website, whichever browser saved it, and is stored once for both', async () => {
    const { b, add } = await browser();
    expect((await (await add('At work'))(page('https://news.example.com/a'))).result).toBe('stored');
    expect((await (await add('At home'))(page('https://news.example.com/a'))).result).toBe('known');
    expect(b.items().map((i) => i.account)).toEqual(['news.example.com']);
  });

  it('is all that the key of a browser can send: no deletion, no message, and no page under the name of another website', async () => {
    const { b, versions, add } = await browser();
    const mine = await add('Mine');
    const other = await add('Taken over');
    const address = 'https://news.example.com/a';
    expect((await mine(page(address))).result).toBe('stored');
    for (const wrong of [
      page(address, '2026-02-06T10:00:00.000Z', { kind: 'deletion' }),
      page(address, '2026-02-06T10:00:00.000Z', { kind: 'message' }),
      page(address, '2026-02-06T10:00:00.000Z', { kind: undefined }),
      page(address, '2026-02-06T10:00:00.000Z', { extra: { address: 'https://evil.example.net/x' } }),
      page(address, '2026-02-06T10:00:00.000Z', { extra: {} }),
      page(address, '2026-02-06T10:00:00.000Z', { extra: null }),
      page('ftp://news.example.com/a'),
      page('javascript:alert(1)//news.example.com'),
      page(address, '2026-02-06T10:00:00.000Z', { id: 'https://' , extra: { address: 'https://' } }),
    ]) expect(await other(wrong), JSON.stringify(wrong)).toMatchObject({ result: 'refused', message: expect.stringContaining('saves web pages') });
    expect(await versions(address)).toMatchObject({ versions: [{ kind: 'file' }] });
    expect((await versions(address)).deletedAt).toBeUndefined();
    // The website is the one of the address, whatever the item calls it. It names no people either.
    expect((await other(page('https://evil.example.net/x', undefined, { account: 'bank.example.com', from: { address: 'pat@example.com' }, to: [{ address: 'kim@example.com' }], direction: 'in', conversation: { id: 'c1', name: 'Pat' } }))).result).toBe('stored');
    const item = b.items().find((i) => i.sourceId === 'https://evil.example.net/x')!;
    expect(item).toMatchObject({ account: 'evil.example.net', kind: 'file', recipients: [] });
    expect([item.sender, item.conversation, item.direction]).toEqual([undefined, undefined, undefined]);
    expect(b.items()).toHaveLength(2);
  });

  it('may have an address of any length', async () => {
    const { b, add } = await browser();
    const send = await add('Mine');
    for (const length of [300, 301, 1999, 2000, 5000]) {
      const whole = `https://news.example.com/${'a'.repeat(length - 25)}`;
      expect(whole).toHaveLength(length);
      const id = length <= 300 ? whole : `${whole.slice(0, 230)}#${sha256(whole)}`;
      const cut = { address: whole.slice(0, 2000) };
      expect((await send(page(whole, undefined, { id, extra: cut }))).result, String(length)).toBe('stored');
      // Another number than the one of this address.
      if (length > 300 && length < 2000) expect((await send(page(whole, undefined, { id: `${whole.slice(0, 230)}#${sha256('another')}`, extra: cut }))).result).toBe('refused');
      if (length > 300) expect((await send(page(whole, undefined, { id: `${whole.slice(0, 229)}b#${sha256(whole)}`, extra: cut }))).result).toBe('refused');
    }
    expect(b.items()).toHaveLength(5);
    expect(new Set(b.items().map((i) => i.account))).toEqual(new Set(['news.example.com']));
  });

  it('stands among its states by the time of the click, also when an older click arrives later', async () => {
    const { b, versions, add } = await browser();
    const address = 'https://news.example.com/a';
    const home = await add('At home');
    const work = await add('At work');
    const at = (minutes: number) => new Date(b.deps.now().getTime() + minutes * MINUTE).toISOString();
    const old = at(-120);
    const newer = at(-60);
    expect((await home(page(address, newer))).result).toBe('stored');
    b.pass(5 * MINUTE);
    // The other browser had no connection for a while.
    expect((await work(page(address, old))).result).toBe('stored');
    const shown = await versions(address);
    expect(shown.versions.map((v) => v.sentAt)).toEqual([old, newer]);
    const newest = b.items().find((i) => i.sentAt === newer)!;
    expect(shown.versions.at(-1)!.id).toBe(newest.id);
    // A computer whose clock runs days ahead doesn't hide what is saved after it.
    expect((await work(page(address, at(5 * 24 * 60)))).result).toBe('stored');
    b.pass(5 * MINUTE);
    const last = at(-1);
    expect((await home(page(address, last))).result).toBe('stored');
    expect((await versions(address)).versions.at(-1)!.sentAt).toBe(last);
  });
});
