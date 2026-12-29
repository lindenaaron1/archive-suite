import { expect, it } from 'vitest';
import { Problem } from '../../core/contract.js';
import { describeReader, fixture, madeUpFile, readAll, readerCtx } from '../../core/testkit.js';
import { readExport } from '../_shared/export-package.js';
import { readTold } from '../_shared/reader.test-help.js';
import reader from './reader.js';

const top = 'facebook-pat-2026/your_facebook_activity';
const files = [
  madeUpFile(`${top}/messages/inbox/rene_1/message_1.json`, fixture(import.meta.dirname, 'chat.json').toString()),
  madeUpFile(`${top}/messages/inbox/rene_1/photos/10.jpg`, 'made-up picture'),
  madeUpFile('Kim_4.json', JSON.stringify({ participants: ['Kim Example', 'Pat Example'], threadName: 'Kim Example_4', messages: [{ isUnsent: false, media: [{ uri: './media/note.mp4' }], reactions: [], senderName: 'Kim Example', text: 'Listen', timestamp: 1772449500000, type: 'media' }] })),
  madeUpFile('media/note.mp4', 'made-up sound'),
  madeUpFile(`${top}/posts/your_posts__check_ins__photos_and_videos_1.json`, JSON.stringify([{ timestamp: 1772000000, title: 'Pat Example added a new photo.', attachments: [{ data: [{ media: { uri: 'your_facebook_activity/posts/media/a.jpg', creation_timestamp: 1772000000, description: 'My garden' } }, { external_context: { url: 'https://www.example.com/a' } }] }], data: [{ post: 'Spring is here' }, { update_timestamp: 1772000001 }] }])),
  madeUpFile(`${top}/posts/media/a.jpg`, 'garden'),
  madeUpFile(`${top}/comments_and_reactions/comments.json`, JSON.stringify({ comments_v2: [{ timestamp: 1772000100, data: [{ comment: { timestamp: 1772000100, comment: 'Well done', author: 'Pat Example' } }], title: 'Pat Example commented on a post.' }] })),
  madeUpFile('instagram-pat/your_instagram_activity/media/posts_1.json', JSON.stringify([{ media: [{ uri: 'media/posts/1.jpg', creation_timestamp: 1771000000, title: '' }, { uri: 'media/posts/2.jpg', creation_timestamp: 1771000000, title: '' }], title: 'Two roses', creation_timestamp: 1771000000 }])),
  madeUpFile('instagram-pat/media/posts/1.jpg', 'one'),
  madeUpFile('instagram-pat/your_instagram_activity/media/stories.json', JSON.stringify({ ig_stories: [{ uri: 'media/stories/9.jpg', creation_timestamp: 1771100000, title: 'Good morning' }] })),
  madeUpFile('instagram-pat/your_instagram_activity/comments/post_comments_1.json', JSON.stringify([{ string_map_data: { Comment: { value: 'Pretty' }, 'Media Owner': { value: 'kimexample' }, Time: { timestamp: 1771200000 } } }])),
  madeUpFile(`${top}/other/friends.json`, '{"friends_v2":[]}'),
];

const ctx = { own: ['Pat Example'], account: 'Pat Example' };
describeReader({
  reader,
  files,
  items: 4 + 1 + 1 + 1 + 1 + 1 + 1,
  foreign: madeUpFile('notes/list.json', '[{"a":1}]'),
  ctx,
  attachment: { name: '10.jpg', data: 'made-up picture' },
  broken: [madeUpFile(files[0].name, fixture(import.meta.dirname, 'chat.json').toString().slice(0, 300))],
  look: (items) => {
    const find = (text: string) => items.find((i) => i.text?.startsWith(text))!;
    expect(find('Café')).toMatchObject({ text: 'Café at 10? \u{1F600}', sender: { name: 'René Example' }, direction: 'in', recipients: [{ name: 'Pat Example' }], conversation: { id: 'inbox/rene_1', name: 'René Example' }, sentAt: '2026-03-02T11:01:40.000Z', extra: { reactions: 'Pat Example \u{1F44D}' } });
    expect(items.filter((i) => i.text === 'ok')).toHaveLength(2);
    expect(find('Listen')).toMatchObject({ title: 'Messenger message', conversation: { name: 'Kim Example' }, attachments: [{ name: 'note.mp4' }] });
    expect(find('Spring')).toMatchObject({ title: 'Post on Facebook', text: 'Spring is here\n\nMy garden\n\nhttps://www.example.com/a', attachments: [{ name: 'a.jpg' }] });
    expect(find('Well done')).toMatchObject({ title: 'Comment on Facebook' });
    expect(find('Two roses')).toMatchObject({ title: 'Post on Instagram', attachments: [{ name: '1.jpg' }], extra: { filesNotInExport: '2.jpg' } });
    expect(find('Good morning').title).toBe('Story on Instagram');
    expect(find('Pretty')).toMatchObject({ title: 'Comment on Instagram', extra: { 'post of': 'kimexample' } });
  },
});

const told = async (chat: object) => readTold(reader, [madeUpFile(`${top}/messages/inbox/kim_3/message_1.json`, JSON.stringify(chat))], ctx);
const line = { sender_name: 'Kim Example', timestamp_ms: 1772449300000, content: 'At 9' };

it('reads a chat that names nobody who takes part in it', async () => {
  const { items, told: said } = await told({ messages: [line], title: 'Kim Example', thread_path: 'inbox/kim_3' });
  expect(said).toEqual([]);
  expect(items).toMatchObject([{ text: 'At 9', sender: { name: 'Kim Example' }, recipients: [], conversation: { id: 'inbox/kim_3', name: 'Kim Example' } }]);
});

it('says so when a chat holds no list of messages, whatever stands deeper in it', async () => {
  for (const messages of [undefined, { photos: [line] }]) {
    const { items, told: said } = await told({ participants: [{ name: 'Kim Example' }], ...(messages ? { messages } : {}), title: 'Kim Example' });
    expect(items).toEqual([]);
    expect(said).toEqual([expect.stringContaining('kim_3/message_1.json of the Meta export holds no messages.')]);
  }
});

it('knows the time of an encrypted chat, which stands under another name', async () => {
  expect((await readAll(reader, files, ctx)).find((i) => i.text === 'Listen')?.sentAt).toBe('2026-03-02T11:05:00.000Z');
});

it('takes the first list of a file with comments, and nothing from a list behind it', async () => {
  const comment = (text: string, timestamp: number) => ({ timestamp, data: [{ comment: { comment: text } }] });
  const items = await readAll(reader, [madeUpFile(`${top}/comments_and_reactions/comments.json`, JSON.stringify({ comments_v2: [comment('Well done', 1772000100)], suggestions: [comment('No comment', 1772000200)] }))], ctx);
  expect(items.map((i) => i.text)).toEqual(['Well done']);
});

it('gives out what it read before a file broke off, also where nobody takes the fault', async () => {
  const got: string[] = [];
  await expect((async () => {
    for await (const i of readExport(readerCtx(ctx), [madeUpFile('a.json', '[]')], { isList: () => true, nothing: () => new Problem('format', 'Nothing.'), async *items() { yield* ['one', 'two'].map((t) => ({ sourceId: t, account: 'pat', version: '1', kind: 'message' as const, text: t, original: { name: 'a.json', type: 'application/json', data: t } })); throw new Problem('network', 'The connection broke off.'); } })) got.push(i.text!);
  })()).rejects.toThrow('broke off');
  expect(got).toEqual(['one', 'two']);
});

it('says what to do with an export in the format HTML', async () => {
  await expect(readAll(reader, [madeUpFile('facebook-pat/index.html', '<html></html>')])).rejects.toThrow(/choose the format JSON/);
});

it('goes on with the other files when one is damaged, and says which one', async () => {
  const { items, told } = await readTold(reader, [...files, madeUpFile(`${top}/messages/inbox/lee_2/message_1.json`, '{"participants": [{"na')], ctx);
  expect(items.map((i) => i.sourceId).sort()).toEqual((await readAll(reader, files, ctx)).map((i) => i.sourceId).sort());
  expect(told).toHaveLength(1);
  expect(told[0]).toContain('damaged');
});

it('takes a text that was changed between two exports for a new version, not for another thing', async () => {
  const chat = (over: object) => madeUpFile(`${top}/messages/inbox/kim_3/message_1.json`, JSON.stringify({ participants: [{ name: 'Kim Example' }], messages: [{ sender_name: 'Kim Example', timestamp_ms: 1772449300000, content: 'At 9', ...over }], thread_path: 'inbox/kim_3' }));
  const post = (words: string) => madeUpFile(`${top}/posts/your_posts_1.json`, JSON.stringify([{ timestamp: 1772000000, data: [{ post: words }] }]));
  const first = await readAll(reader, [chat({}), post('Spring')], ctx);
  const second = await readAll(reader, [chat({ content: 'At 10' }), post('Spring is here')], ctx);
  expect(second.map((i) => i.sourceId)).toEqual(first.map((i) => i.sourceId));
  first.forEach((i, n) => expect(second[n].version).not.toBe(i.version));
  const taken = await readAll(reader, [chat({ content: undefined, is_unsent: true })], ctx);
  expect(taken[0].sourceId).toBe(first[0].sourceId);
});

it('looks only at the beginning of a file that isn\'t a chat', async () => {
  const other = { ...madeUpFile(`${top}/other/ads.json`, `{"ads": "${'a'.repeat(5000)}"}`), bytes: () => Promise.reject(new Error('all of it was asked for')) };
  expect(await readAll(reader, [...files, other], ctx)).toHaveLength(10);
});

it('keeps a message whose time can\'t be true, without a time', async () => {
  const chat = madeUpFile('messages/inbox/kim_1/message_1.json', JSON.stringify({ participants: [{ name: 'Kim Example' }], messages: [null, { sender_name: 'Kim Example', timestamp_ms: 1.7e30, content: 'Hello' }] }));
  const items = await readAll(reader, [chat]);
  expect(items.map((i) => [i.text, i.sentAt])).toEqual([['Hello', undefined]]);
});

it('a message that its writer took back is a new version of itself', async () => {
  const one = async (o: object) => (await readAll(reader, [madeUpFile(`${top}/messages/inbox/kim_3/message_1.json`, JSON.stringify({ participants: [{ name: 'Kim Example' }], messages: [{ sender_name: 'Kim Example', timestamp_ms: 1772449300000, ...o }], thread_path: 'inbox/kim_3' }))], ctx))[0];
  const [said, back] = [await one({ is_unsent: false }), await one({ is_unsent: true })];
  expect(back.sourceId).toBe(said.sourceId);
  expect(back.version).not.toBe(said.version);
  expect(back.extra?.note).toBe('Taken back by its writer');
});
