/** What all readers of a person's own exports have in common, through the real intake and the store: a later export, one without files, one that is damaged. */
import { describe, expect, it } from 'vitest';
import { makeTar, makeZip } from '../../core/parts.test-help.js';
import { sha256 } from '../../core/ids.js';
import { fileOf } from '../../core/intake.js';
import { fixture } from '../../core/testkit.js';
import { feed, intoFolder, single, type Feed } from './feeds.test-help.js';
import { arrive, filesOf } from './intake.test-help.js';

type Files = Readonly<Record<string, string | Uint8Array>>;
/** Files that wait for others wait for a day. */
async function day(f: Feed, files: Files): Promise<void> {
  await intoFolder(f, files);
  await f.runToEnd(f.id);
  f.pass(26 * 3_600_000);
  await f.runToEnd(f.id);
}
/** The versions of all messages, in the order they came: "words: names of the files". */
const versions = (f: Feed) => f.items().filter((i) => i.kind !== 'file').map((i) => `${i.text}: ${i.files.filter((x) => x.role === 'attachment').map((x) => x.name).join(', ') || '-'}`);
const zip = async (name: string, files: Files): Promise<Files> => ({ [name]: await makeZip(files as Record<string, string>) });

const LATER = 3_600_000;
const T = 1_770_995_100;
const PHOTO = 'photo_1@13-02-2026_10-08-00.jpg';
const telegram = (o: object = {}) => JSON.stringify({ name: 'Kim', type: 'personal_chat', id: 5, messages: [{ id: 1, type: 'message', date_unixtime: String(T), from: 'Kim', from_id: 'user5', text: 'Look', photo: `photos/${PHOTO}`, ...o }] });
const skype = (o: object = {}, words = '') => JSON.stringify({ userId: '8:live:pat', exportDate: '2026-03-01T12:00', conversations: [{ id: '8:kim', displayName: 'Kim', MessageList: [{ id: '1770995100000', from: '8:kim', messagetype: 'RichText/UriObject', originalarrivaltime: '2026-02-13T15:05:00Z', content: `<URIObject uri="https://api.example.com/v1/objects/0-weu-d1-0a1b2c"><OriginalName v="rose${words}.jpg"/></URIObject>`, ...o }] }] });
const P = 'your_facebook_activity/messages/inbox/kim_1';
const meta = (o: object = {}, photos = ['10000000_1.jpg']) => JSON.stringify({ participants: [{ name: 'Kim' }, { name: 'Pat' }], thread_path: 'inbox/kim_1', messages: [{ sender_name: 'Kim', timestamp_ms: T * 1000, content: 'Look', photos: photos.map((p) => ({ uri: `${P}/photos/${p}` })), ...o }] });
const sms = (box: string, data: string) => `<?xml version="1.0"?><smses count="1"><mms date="${T}000" msg_box="${box}" address="+15555550101" m_type="128" m_id="a"><parts><part seq="0" ct="text/plain" text="Look" /><part seq="1" ct="image/png" name="rose.png" cl="rose.png" text="null" data="${data}" /></parts><addrs><addr address="+15555550101" type="151" /></addrs></mms></smses>`;

interface Case {
  readonly row: string;
  /** Without its picture, with it, and with new words but without the picture. */
  readonly poor: Files;
  readonly full: Files;
  readonly changed: Files;
  readonly name: string;
  readonly newWords: string;
}
const CASES: Readonly<Record<string, Case>> = {
  Telegram: {
    row: 'telegram-export',
    poor: { 'result.json': telegram() },
    full: await zip('all.zip', { 'ChatExport_2026-03-01/result.json': telegram(), [`ChatExport_2026-03-01/photos/${PHOTO}`]: 'made-up picture' }),
    changed: { 'result.json': telegram({ text: 'Look here', edited_unixtime: String(T + 60) }) },
    name: PHOTO,
    newWords: 'Look here',
  },
  Skype: {
    row: 'skype-export',
    poor: { 'messages.json': skype() },
    full: { '8_live_pat_export.tar': await makeTar({ 'messages.json': skype(), 'media/0-weu-d1-0a1b2c.1.jpg': 'made-up picture' }) },
    changed: { 'messages.json': skype({ properties: { edittime: `${T + 60}000` } }, ' two') },
    name: 'rose.jpg',
    newWords: 'rose two.jpg',
  },
  Facebook: {
    row: 'facebook-export',
    poor: { 'message_1.json': meta() },
    full: await zip('all.zip', { [`${P}/message_1.json`]: meta(), [`${P}/photos/10000000_1.jpg`]: 'made-up picture' }),
    changed: { 'message_1.json': meta({ content: 'Look here' }) },
    name: '10000000_1.jpg',
    newWords: 'Look here',
  },
  'SMS Backup & Restore': {
    row: 'sms-backup-restore',
    poor: { 'sms-1.xml': sms('4', 'null') },
    full: { 'sms-2.xml': sms('4', 'cm9zZQ==') },
    changed: { 'sms-3.xml': sms('2', 'null') },
    name: 'rose.png',
    newWords: 'Look',
  },
};

describe.each(Object.entries(CASES))('%s', (_name, c) => {
  it('puts the files to their messages when a later export has them, and an export without them changes nothing then', async () => {
    const f = await feed(c.row, { door: 's3' });
    await day(f, c.poor);
    const [words] = versions(f)[0].split(':');
    expect(versions(f)).toEqual([`${words}: -`]);
    await day(f, c.full);
    expect(versions(f)).toEqual([`${words}: -`, `${words}: ${c.name}`]);
    await day(f, Object.fromEntries(Object.entries(c.poor).map(([n, d]) => [`later ${n}`.replace('later result', 'result (1)'), d])));
    expect(versions(f)).toHaveLength(2);
    expect(new Set(single(f).map((i) => i.sourceId)).size).toBe(1);
  });
  it('keeps a change also when the export has no files', async () => {
    const f = await feed(c.row, { door: 's3' });
    await day(f, c.full);
    f.pass(LATER);
    await day(f, c.changed);
    expect(versions(f)).toHaveLength(2);
    expect(versions(f)[1]).toBe(`${c.newWords}: -`);
    expect(new Set(f.items().filter((i) => i.kind !== 'file').map((i) => i.sourceId)).size).toBe(1);
  });
});

describe('a message with two pictures that come one after the other', () => {
  const both = ['10000000_1.jpg', '20000000_1.jpg'];
  /** Every file that is in the archive, whether it belongs to a message or stands for itself. */
  const stored = (f: Feed): string[] => {
    const out: string[] = [];
    for (const i of f.items()) for (const x of i.files) out.push(x.sha256);
    return out;
  };
  it('gets both, and no file is lost', async () => {
    const f = await feed('facebook-export', { door: 's3' });
    await day(f, { [`${P}/message_1.json`]: meta({}, both), [`${P}/photos/${both[0]}`]: 'picture one' });
    await day(f, { [`${P}/message_1.json`]: meta({}, both), [`${P}/photos/${both[1]}`]: 'picture two' });
    expect(versions(f)).toEqual([`Look: ${both[0]}`, `Look: ${both[1]}`]);
    expect([...f.intake.all.keys()]).toEqual([]);
    expect(stored(f)).toEqual(expect.arrayContaining([sha256('picture one'), sha256('picture two')]));
  });
  it('keeps the one it has when a later export has none, and still takes new words', async () => {
    const f = await feed('facebook-export', { door: 's3' });
    await day(f, { [`${P}/message_1.json`]: meta({}, both), [`${P}/photos/${both[0]}`]: 'picture one' });
    await intoFolder(f, { [`${P}/message_1.json`]: meta({}, both) });
    await f.runToEnd(f.id);
    expect(versions(f)).toEqual([`Look: ${both[0]}`]);
    // It names nothing new, so it isn't held up for a day either.
    expect([...f.intake.all.keys()]).toEqual([]);
    await day(f, { [`${P}/message_1.json`]: meta({ content: 'Look here' }, both) });
    expect(versions(f)).toEqual([`Look: ${both[0]}`, 'Look here: -']);
  });
  it('a file is kept by itself when its message is there with all of its files already', async () => {
    const f = await feed('facebook-export', { door: 's3' });
    await day(f, await zip('all.zip', { [`${P}/message_1.json`]: meta({}, both), [`${P}/photos/${both[0]}`]: 'picture one', [`${P}/photos/${both[1]}`]: 'picture two' }));
    await day(f, { [`${P}/message_1.json`]: meta({}, both), [`${P}/photos/${both[1]}`]: 'picture two, larger' });
    expect(versions(f)).toEqual([`Look: ${both.join(', ')}`]);
    expect([...f.intake.all.keys()]).toEqual([]);
    expect(stored(f)).toContain(sha256('picture two, larger'));
  });
});

it('a delivery that names a file which never comes is not held up by it a second time', async () => {
  const f = await feed('facebook-export', { door: 's3' });
  await day(f, { 'message_1.json': meta() });
  await intoFolder(f, { 'message_1 (1).json': meta() });
  await f.runToEnd(f.id);
  expect([...f.intake.all.keys()]).toEqual([]);
});

describe('an export with very many messages whose files aren\'t there', () => {
  const COUNT = 2000;
  const chat = JSON.stringify({ participants: [{ name: 'Kim' }], thread_path: 'inbox/kim_1', messages: Array.from({ length: COUNT }, (_x, i) => ({ sender_name: 'Kim', timestamp_ms: T * 1000 + i, content: `${i}`, photos: [{ uri: `${P}/photos/${i}.jpg` }] })) });
  /** `there`: so many of them are stored already. */
  const ask = async (there: (id: string, version?: string) => boolean) => {
    let [now, most, asked] = [0, 0, 0];
    const known = async (c: { sourceId: string; version?: string }) => {
      asked += 1;
      now += 1;
      // The first time it only looks whether something is new. When it gives them out, it asks again.
      if (asked <= COUNT) most = Math.max(most, now);
      await new Promise((r) => setImmediate(r));
      now -= 1;
      return there(c.sourceId, c.version);
    };
    const got = await arrive({ 'message_1.json': chat }, { readers: ['meta-export'], final: false, known });
    return { got, most, asked };
  };
  it('waits as soon as some of them are new, without asking for all', async () => {
    const { got, asked } = await ask(() => false);
    expect(got.waiting).toEqual(['message_1.json']);
    expect(asked).toBeLessThan(100);
  });
  it('asks for sixteen at the same time', async () => {
    const { got, most } = await ask((_id, version) => version !== undefined);
    expect(got.waiting).toEqual([]);
    expect(most).toBeGreaterThanOrEqual(16);
    expect(got.items.filter((i) => i.kind === 'message')).toEqual([]);
  });
});

it('of a chat that came twice in one go, the one without its files is left out', async () => {
  const PICTURE = 'IMG-20260213-WA0001.jpg';
  const text = `13/2/26, 15:05 - Kim: ${PICTURE} (file attached)\n13/2/26, 15:06 - Pat: Nice\n`;
  const got = await arrive({ ...(await zip('WhatsApp Chat with Kim.zip', { 'WhatsApp Chat with Kim.txt': text, [PICTURE]: 'made-up picture' })), 'WhatsApp Chat with Kim.txt': text }, { readers: ['whatsapp-export'] });
  expect(got.items.filter((i) => i.extra?.filesNotInExport)).toEqual([]);
  expect(got.items.filter((i) => i.attachments?.length).map((i) => i.attachments!.map((a) => a.name))).toEqual([[PICTURE]]);
});

const js = (name: string, list: unknown) => `window.YTD.${name}.part0 = ${JSON.stringify(list)}`;
const tweet = (id: string, o: object = {}) => ({ tweet: { id_str: id, full_text: `Post ${id}`, created_at: 'Fri Feb 27 09:00:00 +0000 2026', ...o } });

describe('one strange entry costs only itself, and the person is told how many', () => {
  const words = (items: Awaited<ReturnType<typeof arrive>>['items']) => items.filter((i) => i.kind !== 'file').map((i) => i.text);
  it.each<[string, string, Files, string[], RegExp]>([
    ['X, posts', 'x', { 'data/tweets.js': js('tweets', [tweet('1'), null, 5, tweet('2', { full_text: 7 }), tweet('3', { entities: { urls: 4 } }), tweet('4')]) }, ['Post 1', 'Post 4'], /^3 entries in "all\.zip" can't be read and were left out/],
    ['X, messages', 'x', { 'data/direct-messages.js': js('direct_messages', [{ dmConversation: { conversationId: '1-2', messages: [null, 'x', { messageCreate: { id: '9', senderId: '2', text: 'after', createdAt: '2026-02-28T12:01:00.000Z' } }] } }]) }, ['after'], /^One entry in "all\.zip" can't be read and was left out/],
    ['Facebook', 'meta-export', { [`${P}/message_1.json`]: JSON.stringify({ participants: [{ name: 'Kim' }], thread_path: 'inbox/kim_1', messages: [{ sender_name: 'Kim', timestamp_ms: 3e11, content: 'last' }, null, 5, { sender_name: 7, timestamp_ms: 2e11, content: 'b' }, { sender_name: 'Kim', timestamp_ms: 1e11, content: 'first', photos: [null] }] }) }, ['last'], /^3 entries/],
    ['Facebook, posts', 'meta-export', { 'your_facebook_activity/posts/your_posts_1.json': JSON.stringify([{ timestamp: 1772000000, data: 5 }, { timestamp: 1772000001, data: [{ post: 'Spring' }] }]) }, ['Spring'], /^One entry/],
    ['Telegram', 'telegram-export', { 'DataExport_2026-03-01/result.json': JSON.stringify({ about: 'x', personal_information: { user_id: 1 }, chats: { list: [{ name: 'Kim', type: 'personal_chat', id: 5, messages: [{ id: 1, from: 7, from_id: 'user5', text: 'a' }, { id: 2, from: 'Kim', from_id: 'user5', text: 'b' }] }, { name: 'Lee', type: 'personal_chat', messages: [{ id: 3, from: 'Lee', text: 'c' }] }] } }), 'DataExport_2026-03-01/files/a.pdf': 'a' }, ['b'], /^2 entries/],
    ['Skype', 'skype-export', { 'messages.json': JSON.stringify({ userId: '8:live:pat', exportDate: 'x', conversations: [{ id: '8:kim', MessageList: [{ id: '1', from: 7, content: 'a' }, { id: '2', from: '8:kim', messagetype: 'Text', content: 'b' }] }] }), 'media/0-weu-d1-0a1b2c.1.jpg': 'a' }, ['b'], /^One entry/],
  ])('%s', async (_name, reader, files, want, told) => {
    const got = await arrive(await zip('all.zip', files), { readers: [reader] });
    expect(words(got.items)).toEqual(want);
    expect(got.told).toEqual([expect.stringMatching(new RegExp(told.source.replace('^', '^all\\.zip: ')))]);
    // The file is kept, and it isn't marked as one that nobody could read.
    expect(got.items.filter((i) => i.kind === 'file')).toMatchObject([{ title: 'all.zip' }]);
    expect(got.items.find((i) => i.kind === 'file')!.extra?.unread).toBeUndefined();
    // While files may still come the export is gone through twice. Nothing counts twice for that.
    expect((await arrive(await zip('all.zip', files), { readers: [reader], final: false })).told).toEqual(got.told);
  });
});

it('a chat of Messenger is read one message at a time, whatever stands behind the messages', async () => {
  const long = 'Garden words are here. '.repeat(3000);
  const chat = { participants: [{ name: 'Kim' }, { name: 'Ren\u00c3\u00a9' }], messages: Array.from({ length: 200 }, (_x, i) => ({ sender_name: 'Kim', timestamp_ms: 3e11 - i, content: `${i} ${long}` })), title: 'Ren\u00c3\u00a9', thread_path: 'inbox/kim_1' };
  const file = { ...fileOf('messages/inbox/kim_1/message_1.json', Buffer.from(JSON.stringify(chat))), bytes: () => Promise.reject(new Error('all of it was asked for')) };
  const got = await arrive([file], { readers: ['meta-export'] });
  expect(got.told).toEqual([]);
  const said = got.items.filter((i) => i.kind === 'message');
  expect(said).toHaveLength(200);
  expect(said[0]).toMatchObject({ conversation: { id: 'inbox/kim_1', name: 'René' }, recipients: [{ name: 'René' }] });
});

/** The same ZIP with one bit changed in this file. */
function spoiled(zip: Buffer, name: string): Buffer {
  const out = Buffer.from(zip);
  let at = -1;
  do at = zip.indexOf('PK\x03\x04', at + 1); while (zip.toString('utf8', at + 30, at + 30 + zip.readUInt16LE(at + 26)) !== name);
  out[at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28) + 12] ^= 4;
  return out;
}

describe('a package with a damaged file in it', () => {
  const picture = 'made-up picture, large enough to be hit. '.repeat(20);
  const line = (i: number) => `[13.02.26, 10:06:${String(i % 60).padStart(2, '0')}] Kim: Hello ${i} ${Math.sin(i)}`;
  const PACKS: Readonly<Record<string, () => Promise<Buffer>>> = {
    'WhatsApp Chat - Kim.zip': () => makeZip({ '_chat.txt': `[13.02.26, 10:05:00] Kim: \u200e<attached: 00000004-PHOTO-2026-02-13-10-05-00.jpg>\n${Array.from({ length: 40 }, (_x, i) => line(i)).join('\n')}`, '00000004-PHOTO-2026-02-13-10-05-00.jpg': picture }),
    'telegram.zip': () => makeZip({ 'ChatExport_2026-03-01/result.json': telegram(), [`ChatExport_2026-03-01/photos/${PHOTO}`]: picture }),
    'facebook.zip': () => makeZip({ [`${P}/message_1.json`]: meta(), [`${P}/photos/10000000_1.jpg`]: picture }),
    'x.zip': () => makeZip({ 'data/tweets.js': js('tweets', [tweet('50300000001', { extended_entities: { media: [{}] } })]), 'data/tweets_media/50300000001-rose.jpg': picture }),
    'skype.zip': () => makeZip({ 'messages.json': skype(), 'media/0-weu-d1-0a1b2c.1.jpg': picture }),
    'sms.zip': () => makeZip({ 'sms-1.xml': fixture('connectors/sms-backup', 'sms.xml').toString() }),
    'calls.zip': () => makeZip({ 'calls.csv': 'callid,start,caller,called,duration,file\n1,2026-03-02 10:00:00,5555550100,5555550101,60,a.wav\n', 'a.wav': `RIFF ${picture}` }),
  };
  it.each(Object.keys(PACKS))('is told, kept as it came, and never taken for whole: %s', { timeout: 120_000 }, async (name) => {
    const good = await PACKS[name]();
    const show = async (data: Buffer) => {
      const got = await arrive({ [name]: data });
      const recordings = got.items.filter((i) => i.kind === 'recording');
      const files = await filesOf(got.items).catch((err: unknown) => [`refused: ${(err as Error).message}`]);
      const sound = await filesOf(recordings.map((i) => ({ ...i, attachments: [i.original as never] }))).catch((err: unknown) => [`refused: ${(err as Error).message}`]);
      return { ...got, said: JSON.stringify([got.items.filter((i) => i.kind !== 'file').map((i) => [i.text, i.sentAt, i.extra?.filesNotInExport]), files, sound]), refused: [...files, ...sound].some((x) => x.startsWith('refused: ')), files };
    };
    const right = await show(good);
    expect(right.told).toEqual([]);
    const quiet: number[] = [];
    let noticed = 0;
    // The list of the names stands behind the files.
    const end = good.readUInt32LE(good.length - 6);
    for (let at = 40; at < end; at += Math.ceil(end / 60)) {
      const bad = Buffer.from(good);
      bad[at] ^= 4;
      const got = await show(bad);
      expect(got.items.some((i) => i.kind === 'file' && i.title === name), `kept, byte ${at}`).toBe(true);
      expect(got.files.every((x) => x.startsWith('refused: ') || right.files.includes(x)), `byte ${at}`).toBe(true);
      if (got.told.length || got.refused) noticed += 1;
      else if (got.said !== right.said) quiet.push(at);
    }
    expect(quiet).toEqual([]);
    expect(noticed).toBeGreaterThan(20);
  });
  it('a message whose picture is damaged says so, and a later whole export completes it', async () => {
    const good = await makeZip({ [`${P}/message_1.json`]: meta(), [`${P}/photos/10000000_1.jpg`]: picture });
    const bad = spoiled(good, `${P}/photos/10000000_1.jpg`);
    const f = await feed('facebook-export', { door: 's3' });
    await intoFolder(f, { 'all.zip': bad });
    await f.run(f.id);
    expect(versions(f)).toEqual(['Look: -']);
    expect(single(f)[0].extra?.filesNotInExport).toBe('10000000_1.jpg (damaged)');
    expect((await f.connection(f.id)).partError?.message).toContain('10000000_1.jpg" in the ZIP file is damaged');
    await day(f, { 'again.zip': good });
    expect(versions(f)).toEqual(['Look: -', 'Look: 10000000_1.jpg']);
  });
});

it('a damaged sound in a package is no recording: the call says so, the person is told, and the package is kept', async () => {
  const files = { 'calls.csv': 'callid,start,caller,called,duration,file\n1,2026-03-02 10:00:00,5555550100,5555550101,60,a.wav\n2,2026-03-02 11:00:00,5555550100,5555550101,60,b.wav\n', 'a.wav': `RIFF one ${'la '.repeat(3000)}`, 'b.wav': `RIFF two ${'la '.repeat(3000)}` };
  const bad = spoiled(await makeZip(files), 'b.wav');
  const f = await feed('other-recordings', { door: 's3' });
  await intoFolder(f, { 'calls.zip': bad });
  await f.run(f.id);
  expect((await f.connection(f.id)).partError?.message).toContain('b.wav" in the ZIP file is damaged');
  expect(f.items().filter((i) => i.kind === 'recording').map((i) => i.sourceId)).toEqual(['1']);
  expect(f.items().filter((i) => i.kind === 'file').map((i) => i.title)).toEqual(['calls.zip']);
});

it('two posts of the same second in two lists are two posts', async () => {
  const post = (t: string) => JSON.stringify([{ timestamp: 1771000000, data: [{ post: t }] }]);
  const f = await feed('facebook-export', { door: 's3' });
  await day(f, { ...(await zip('p1.zip', { 'your_facebook_activity/posts/your_posts_1.json': post('First') })), ...(await zip('p2.zip', { 'your_facebook_activity/posts/your_uncategorized_photos.json': post('Second') })) });
  expect(single(f).map((i) => i.text).sort()).toEqual(['First', 'Second']);
  expect(new Set(single(f).map((i) => i.sourceId)).size).toBe(2);
  // One that went into the archive is still the same.
  const g = await feed('facebook-export', { door: 's3' });
  await day(g, await zip('p1.zip', { 'your_facebook_activity/posts/your_posts_1.json': post('First') }));
  await day(g, await zip('p2.zip', { 'your_facebook_activity/posts/archived_posts.json': post('First') }));
  expect(versions(g)).toEqual(['First: -']);
});
