/**
 * The files that the rows promise, through the real intake: opened, looked at and handed over as in a run. A reader that
 * is only called by itself with all files can pass its own tests while nothing arrives for real.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { About, Captured } from '../../core/contract.js';
import { makeTar, makeZip } from '../../core/parts.test-help.js';
import { fixture } from '../../core/testkit.js';
import { readers, rows } from '../generated.js';
import { collect } from '../../core/store/memory.js';
import { feed, intoFolder, makeTarGz, single } from './feeds.test-help.js';
import { arrive, filesOf } from './intake.test-help.js';

type Files = Readonly<Record<string, Uint8Array | string>>;
const at = (folder: string, name: string) => fixture(`connectors/${folder}`, name).toString('utf8');
const MAIL = ['From: Pat <pat@example.com>', 'To: kim@example.com', 'Subject: The plan', 'Date: Mon, 23 Feb 2026 10:00:00 +0000', 'Message-ID: <m1@example.com>', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=xx', '', '--xx', 'Content-Type: text/plain', '', 'See the file.', '--xx', 'Content-Type: text/plain; name=plan.txt', 'Content-Disposition: attachment; filename=plan.txt', '', 'the plan', '--xx--', ''].join('\r\n');
const MBOX = `From 123 Mon Feb 23 10:00:00 +0000 2026\r\n${MAIL}\r\n`;

const FACEBOOK = 'your_facebook_activity';
const facebook: Files = {
  [`${FACEBOOK}/messages/inbox/kim_1/message_1.json`]: JSON.stringify({ participants: [{ name: 'Kim Example' }, { name: 'Pat Example' }], messages: [{ sender_name: 'Kim Example', timestamp_ms: 1772449300000, content: 'Look', photos: [{ uri: `${FACEBOOK}/messages/inbox/kim_1/photos/10000000_1.jpg` }], files: [{ uri: `${FACEBOOK}/messages/inbox/kim_1/files/old mails_20000000.zip` }] }], thread_path: 'inbox/kim_1' }),
  [`${FACEBOOK}/messages/inbox/kim_1/photos/10000000_1.jpg`]: 'made-up picture',
  [`${FACEBOOK}/messages/inbox/kim_1/files/old mails_20000000.zip`]: await makeZip({ 'a.txt': 'inside' }),
  [`${FACEBOOK}/posts/your_posts__check_ins__photos_and_videos_1.json`]: JSON.stringify([{ timestamp: 1772000000, attachments: [{ data: [{ media: { uri: `${FACEBOOK}/posts/media/30000000_2.mp4` } }] }], data: [{ post: 'Spring' }] }]),
  [`${FACEBOOK}/posts/media/30000000_2.mp4`]: 'made-up film',
  'connections/friends/friends.json': '{"friends_v2":[]}',
};
const instagram: Files = {
  'your_instagram_activity/media/posts_1.json': JSON.stringify([{ media: [{ uri: 'media/posts/202602/40000000_1.jpg', creation_timestamp: 1771000000, title: 'Two roses' }] }]),
  'media/posts/202602/40000000_1.jpg': 'roses',
};
const js = (name: string, list: unknown) => `window.YTD.${name.replaceAll('-', '_')}.part0 = ${JSON.stringify(list)}`;
const x: Files = {
  'data/account.js': js('account', [{ account: { username: 'gardenshop', accountId: '20' } }]),
  'data/tweets.js': js('tweets', [{ tweet: { id_str: '50300000001', full_text: 'A rose', created_at: 'Fri Feb 27 09:00:00 +0000 2026', extended_entities: { media: [{ id_str: '1' }, { id_str: '2' }] } } }]),
  'data/direct-messages.js': js('direct-messages', [{ dmConversation: { conversationId: '20-31', messages: [{ messageCreate: { id: '90200000001', senderId: '20', recipientId: '31', text: 'The list', createdAt: '2026-02-28T12:01:00.000Z', mediaUrls: ['https://ton.example.com/list.png'] } }] } }]),
  'data/tweets_media/50300000001-rose.jpg': 'rose',
  'data/tweets_media/50300000001-film.mp4': 'film',
  'data/direct_messages_media/90200000001-list.png': 'made-up list',
  'Your archive.html': '<html></html>',
};
const telegram: Files = { 'DataExport_2026-03-01/result.json': at('telegram-export', 'result.json'), 'DataExport_2026-03-01/chats/chat_01/photos/photo_1@13-02-2026_10-08-00.jpg': 'made-up picture', 'DataExport_2026-03-01/chats/chat_02/files/Plan.pdf': 'made-up plan' };
const skype: Files = { 'messages.json': at('skype-export', 'messages.json'), 'media/0-weu-d1-0a1b2c.1.jpg': 'made-up picture', 'media/0-weu-d1-0a1b2c.json': '{}' };
const whatsapp: Files = { '_chat.txt': '[13.02.26, 10:05:00] Kim: \u200e<attached: 00000004-PHOTO-2026-02-13-10-05-00.jpg>\n[13.02.26, 10:06:00] Kim: Hello\n', '00000004-PHOTO-2026-02-13-10-05-00.jpg': 'made-up picture' };
/** The program that fetches from WeCom names each file after the key it has in the message. */
const wecomMedia = `media/${createHash('sha256').update('made-up').digest('hex').slice(0, 32)}`;
/** The calls of Cloud9 with the answers for their sound, as its program puts them into a ZIP. */
const cloud9 = JSON.parse(at('cloud9', 'cloud9.json')) as { callRecords: Array<Record<string, unknown>>; transcriptions: ReadonlyArray<{ transcriptionFileName: string }> };
const cloud9Calls = cloud9.callRecords.map(({ updated: _, ...c }) => c);
const cloud9Sounds = { 'Pat_Example_0900.opus': 'sounds of the desk', 'Kim_Example_1400.opus': 'sounds of the dial tone line' };
const keyOf = (name: string): string => createHash('sha256').update(name).digest('hex').slice(0, 32);
const FOLDER = 'scheduled-Service calls-20260302-0615';

interface Case {
  /** The row that names the reader. */
  readonly row: string;
  readonly files: Files;
  /** The files that must be there, with what is in them. */
  readonly want: readonly string[];
  /** The packages the service makes itself. All files in one ZIP unless given. */
  readonly packed?: () => Promise<Files>;
}
const inZip = async (name: string, files: Files): Promise<Files> => ({ [name]: await makeZip(files as Record<string, string>) });

const CASES: Readonly<Record<string, readonly Case[]>> = {
  bloomberg: [{ row: 'bloomberg', files: { 'f123.ib19.260302.xml': at('bloomberg', 'f123.ib19.260302.xml'), 'f123.ib19.att.260302.tar.gz': await makeTarGz({ '5E3F00A1B2C3.pdf': 'made-up runs table' }), 'f123.msg.260302.xml': at('bloomberg', 'f123.msg.260302.xml'), 'f123.msg.att.260302.0.tar.gz': await makeTarGz({ 'att/65A0F1C2.pdf': 'made-up offer!', 'att/65A0F1C3.txt': 'made-up text' }) }, want: ['runs.pdf: made-up runs table', 'offer.pdf: made-up offer!', 'terms.txt: made-up text'] }],
  calabrio: [{ row: 'calabrio', files: { [`${FOLDER}/contacts.csv`]: at('calabrio', 'contacts.csv'), [`${FOLDER}/2000101.wav`]: 'RIFF first call', [`${FOLDER}/contact_2000102_audio.wav`]: 'RIFF second call', [`${FOLDER}/contact_2000102_screen.mp4`]: 'made-up screen' }, want: ['2000101.wav: RIFF first call', 'contact_2000102_audio.wav: RIFF second call', 'contact_2000102_screen.mp4: made-up screen'] }],
  cloud9: [{ row: 'cloud9', files: { 'calls.jsonl': cloud9Calls.map((c) => `${JSON.stringify(c)}\n`).join(''), 'recordings.jsonl': [0, 2].map((i) => `${JSON.stringify(cloud9Calls[i])}\n`).join(''), [`recordings/${keyOf(Object.keys(cloud9Sounds).join('\n'))}`]: await makeZip(cloud9Sounds), [`transcripts/${keyOf('a')}`]: JSON.stringify({ transcriptions: cloud9.transcriptions }) }, want: ['Pat_Example_0900.opus: sounds of the desk', 'Kim_Example_1400.opus: sounds of the dial tone line'] }],
  'google-chat': ['google-chat-vault', 'gmail-vault'].map((row) => ({ row, files: { 'case-1-pat@example.com-PrDhfQ.mbox': MBOX, 'case-1-metadata.csv': 'Rfc822MessageId,Account,Labels\n<m1@example.com>,pat@example.com,"^INBOX"\n' }, want: ['plan.txt: the plan'] })),
  mail: [
    { row: 'gmail-vault', files: { 'letters.mbox': MBOX }, want: ['plan.txt: the plan'] },
    { row: 'journal-mail', files: { 'one.eml': MAIL }, want: ['plan.txt: the plan'] },
  ],
  json: [{ row: 'signed-webhook', files: { 'one.json': JSON.stringify([{ id: '1', sentAt: '2026-03-02T10:00:00Z', from: 'pat@example.com', text: 'Hello', files: [{ name: 'a.txt', type: 'text/plain', data: 'aGVsbG8=' }] }]) }, want: ['a.txt: hello'] }],
  'meta-export': [
    { row: 'facebook-export', files: facebook, want: ['10000000_1.jpg: made-up picture', '30000000_2.mp4: made-up film'] },
    { row: 'instagram-export', files: instagram, want: ['40000000_1.jpg: roses'] },
    { row: 'facebook-export', files: { 'Kim_4.json': JSON.stringify({ participants: ['Kim Example', 'Pat Example'], threadName: 'Kim Example_4', messages: [{ media: [{ uri: './media/50000000.mp4' }], senderName: 'Kim Example', text: 'Listen', timestamp: 1772449500000, type: 'media' }] }), 'media/50000000.mp4': 'made-up sound' }, want: ['50000000.mp4: made-up sound'] },
  ],
  recordings: [{ row: 'other-recordings', files: { 'calls.csv': 'callid,start,caller,called,duration,file\n1,2026-03-02 10:00:00,5555550100,5555550101,60,a.wav\n', 'a.wav': 'RIFF a' }, want: ['a.wav: RIFF a'] }],
  'skype-export': [{ row: 'skype-export', files: skype, want: ['rose.jpg: made-up picture'] }, { row: 'skype-export', files: skype, want: ['rose.jpg: made-up picture'], packed: async () => ({ '8_live_pat_export.tar': await makeTar(skype as Record<string, string>) }) }],
  'sms-backup': [{ row: 'sms-backup-restore', files: { 'sms-20260302.xml': '<?xml version="1.0"?><smses count="1"><mms date="1770995100000" msg_box="1" address="+15555550101" m_type="132" m_id="a"><parts><part seq="0" ct="image/png" name="rose.png" cl="rose.png" text="null" data="cm9zZQ==" /></parts><addrs><addr address="+15555550101" type="137" /></addrs></mms></smses>' }, want: ['rose.png: rose'] }],
  'telegram-export': [{ row: 'telegram-export', files: telegram, want: ['photo_1@13-02-2026_10-08-00.jpg: made-up picture', 'Plan.pdf: made-up plan'] }],
  'verint-verba': [{ row: 'verint-verba', files: { 'day/c1.xml': at('verint-verba', 'call.xml'), 'day/c1.wav': 'RIFF c1' }, want: ['c1.wav: RIFF c1'] }],
  wecom: [{ row: 'wecom', files: { 'messages.jsonl': `${JSON.stringify({ msgid: '1', action: 'send', from: 'pat', tolist: ['kim'], msgtime: 1772442060000, msgtype: 'file', file: { filename: 'map.pdf', fileext: 'pdf', sdkfileid: 'made-up' } })}\n`, [wecomMedia]: 'made-up map' }, want: ['map.pdf: made-up map'] }],
  'whatsapp-export': [{ row: 'whatsapp-export', files: whatsapp, want: ['00000004-PHOTO-2026-02-13-10-05-00.jpg: made-up picture'], packed: () => inZip('WhatsApp Chat - Kim.zip', whatsapp) }],
  x: [{ row: 'x-archive', files: x, want: ['rose.jpg: rose', 'film.mp4: film', 'list.png: made-up list'] }],
};

/** Readers whose rows promise no files, and why. A new reader stands here or above. */
const NO_FILES: Readonly<Record<string, string>> = {
  'cisco-cucm': 'Lists of calls without sound.',
  csv: 'A table has only words.',
  'ice-chat': 'Nobody says how ICE delivers files; they stay in the daily file.',
  'lseg-messenger': 'The feed only names the files, as its row says.',
  slack: 'The export holds only links to the files, as its row says.',
  'tiktok-export': 'The export has only links, as its row says.',
};

/** Sound is the original of a recording and no file beside it. */
async function all(items: readonly Captured[]): Promise<string[]> {
  const sound = await Promise.all(
    items.filter((i) => i.kind === 'recording').map(async ({ original: o }) => {
      const data = typeof o.data === 'function' ? await o.data() : o.data;
      return `${o.name}: ${Buffer.from(data instanceof Uint8Array || typeof data === 'string' ? (data as Uint8Array) : await collect(data)).toString('utf8')}`;
    }),
  );
  return [...(await filesOf(items)), ...sound];
}
const rowOf = (id: string): About => rows.find((r) => r.id === id)!;

it('every reader stands here', () => {
  expect([...Object.keys(CASES), ...Object.keys(NO_FILES)].sort()).toEqual(readers.map((r) => r.id).sort());
});

const list = Object.entries(CASES).flatMap(([id, cases]) => cases.map((c, n) => ({ title: `${id}: ${c.row}${cases.length > 1 ? ` ${n + 1}` : ''}`, id, c })));
describe.each(list)('$title', ({ id, c }) => {
  it('brings the files it promises, one by one', async () => {
    const { items, told } = await arrive(c.files, { readers: rowOf(c.row).readers });
    expect(told).toEqual([]);
    expect(await all(items)).toEqual(expect.arrayContaining([...c.want]));
  });
  it('brings them out of a package', async () => {
    const { items, told } = await arrive(await (c.packed?.() ?? inZip('export.zip', c.files)), { readers: rowOf(c.row).readers });
    expect(told).toEqual([]);
    expect(await all(items)).toEqual(expect.arrayContaining([...c.want]));
  });
  it('brings them by Upload, where the person chose this reader', async () => {
    const { items, told } = await arrive(await (c.packed?.() ?? inZip('export.zip', c.files)), { readers: [id], keepFiles: false });
    expect(told).toEqual([]);
    expect(await all(items)).toEqual(expect.arrayContaining([...c.want]));
  });
});

const half = (files: Files, first: (name: string) => boolean): [Files, Files] => [Object.fromEntries(Object.entries(files).filter(([n]) => first(n))), Object.fromEntries(Object.entries(files).filter(([n]) => !first(n)))];
const isMedia = (n: string) => !/\.(json|js|html)$/.test(n);
const parts = { 'facebook-export': facebook, 'instagram-export': instagram, 'x-archive': x } as const;

describe.each(Object.entries(parts))('%s in several parts', (row, files) => {
  const readersOf = rowOf(row).readers;
  const want = CASES[row === 'x-archive' ? 'x' : 'meta-export'].find((c) => c.row === row)!.want;
  it('two ZIP files that came together are one export', async () => {
    const [media, lists] = half(files, isMedia);
    const { items, told } = await arrive({ ...(await inZip('part 1.zip', media)), ...(await inZip('part 2.zip', lists)) }, { readers: readersOf });
    expect(told).toEqual([]);
    expect(await all(items)).toEqual(expect.arrayContaining([...want]));
    expect(items.some((i) => i.extra?.filesNotInExport)).toBe(false);
    expect(items.filter((i) => i.kind === 'file').map((i) => i.title).sort()).toEqual(['part 1.zip', 'part 2.zip']);
  });
  it('the second one may come later: the messages wait for it, a day at most', async () => {
    const [lists, media] = half(files, (n) => !isMedia(n));
    const f = await feed(row, { door: 's3' });
    await intoFolder(f, await inZip('part 1.zip', lists), 0.5);
    await f.runToEnd(f.id);
    expect(single(f)).toEqual([]);
    f.pass(3_600_000);
    await intoFolder(f, await inZip('part 2.zip', media), 0.5);
    await f.runToEnd(f.id);
    expect(single(f).length).toBeGreaterThan(0);
    expect(single(f).some((i) => i.extra?.filesNotInExport)).toBe(false);
    expect(single(f).flatMap((i) => i.files.filter((x) => x.role === 'attachment'))).toHaveLength(want.length + (row === 'facebook-export' ? 1 : 0));
    expect([...f.intake.all.keys()]).toEqual([]);
  });
  it('one that never comes is named, and a later export with it completes the message', async () => {
    const [lists] = half(files, (n) => !isMedia(n));
    const f = await feed(row, { door: 's3' });
    await intoFolder(f, await inZip('part 1.zip', lists));
    await f.runToEnd(f.id);
    f.pass(26 * 3_600_000);
    await f.runToEnd(f.id);
    const first = single(f).length;
    expect(single(f).some((i) => i.extra?.filesNotInExport)).toBe(true);
    expect(f.items().filter((i) => i.kind === 'file').map((i) => i.title)).toEqual(['part 1.zip']);
    await intoFolder(f, await inZip('all.zip', files));
    await f.runToEnd(f.id);
    const attached = () => single(f).flatMap((i) => i.files.filter((x) => x.role === 'attachment')).length;
    const n = attached();
    expect(n).toBeGreaterThanOrEqual(want.length);
    const now = single(f).length;
    expect(now).toBeGreaterThan(first);
    // The poorer export again changes nothing.
    f.pass(3_600_000);
    await intoFolder(f, await inZip('part 1 again.zip', { ...lists, 'note.txt': 'another package' }));
    await f.runToEnd(f.id);
    f.pass(26 * 3_600_000);
    await f.runToEnd(f.id);
    expect(single(f)).toHaveLength(now);
    expect(attached()).toBe(n);
  });
  it('only pictures: says that the messages are in another file', async () => {
    const [media] = half(files, isMedia);
    const { items, told } = await arrive(await inZip('part 1.zip', media), { readers: readersOf });
    expect(told.join()).toMatch(/part 1\.zip.*(together)/);
    expect(items.map((i) => i.title)).toEqual(['part 1.zip']);
  });
});

it('files that came alone, without their folders, are found by names that don\'t repeat', async () => {
  const bare = (files: Files) => Object.fromEntries(Object.entries(files).map(([n, d]) => [n.split('/').pop()!, d]));
  for (const [row, files] of [['instagram-export', instagram], ['x-archive', x], ['skype-export', skype], ['whatsapp-export', whatsapp]] as const) {
    const { items } = await arrive({ ...bare(files), 'holiday.png': 'another picture' }, { readers: rowOf(row).readers });
    expect((await filesOf(items)).length, row).toBeGreaterThan(0);
    expect(items.some((i) => i.extra?.filesNotInExport && !/plan\.pdf/.test(String(i.extra.filesNotInExport))), row).toBe(false);
    // What no message names is kept as it is.
    expect(items.filter((i) => i.kind === 'file').map((i) => i.title), row).toContain('holiday.png');
  }
});

it('two exports that came together don\'t store a post twice, nor its picture', async () => {
  for (const [row, files] of Object.entries(parts)) {
    const { items } = await arrive({ ...(await inZip('january.zip', files)), ...(await inZip('march.zip', { ...files, 'later.txt': 'a' })) }, { readers: rowOf(row).readers });
    const messages = items.filter((i) => i.kind !== 'file');
    expect(new Set(messages.map((i) => `${i.sourceId} ${i.version}`)).size, row).toBe(messages.length / 2);
    expect(messages.every((i) => i.attachments!.length <= 2), row).toBe(true);
  }
});

it('two archives of X that came together keep their own accounts', async () => {
  const other = { ...x, 'data/account.js': js('account', [{ account: { username: 'kimexample', accountId: '31' } }]), 'data/tweets.js': js('tweets', [{ tweet: { id_str: '60000000001', full_text: 'Mine', created_at: 'Fri Feb 27 09:00:00 +0000 2026' } }]) };
  const { items } = await arrive({ ...(await inZip('a.zip', x)), ...(await inZip('b.zip', other)) }, { readers: ['x'] });
  expect(items.filter((i) => i.kind === 'post').map((i) => [i.text, i.account, i.sender?.name])).toEqual([['A rose', '20', '@gardenshop'], ['Mine', '31', '@kimexample']]);
});
