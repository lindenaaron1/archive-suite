import { expect, it } from 'vitest';
import { describeReader, madeUpFile, readAll } from '../../core/testkit.js';
import { readTold } from '../_shared/reader.test-help.js';
import reader from './reader.js';

const js = (name: string, list: unknown) => madeUpFile(`twitter-2026-03-02/data/${name}.js`, `window.YTD.${name.replaceAll('-', '_')}.part0 = ${JSON.stringify(list, null, 2)}`);
const files = [
  js('account', [{ account: { email: 'pat@example.com', username: 'gardenshop', accountId: '20', accountDisplayName: 'Garden Shop' } }]),
  js('tweets', [
    { tweet: { id_str: '503', id: '503', full_text: 'See https://t.co/abc', created_at: 'Fri Feb 27 09:00:00 +0000 2026', entities: { urls: [{ url: 'https://t.co/abc', expanded_url: 'https://www.example.com/roses' }] }, edit_info: { initial: { editTweetIds: ['503'], editableUntil: '2026-02-27T10:00:00.000Z' } } } },
    { tweet: { id_str: '504', full_text: 'Second try', created_at: 'Fri Feb 27 09:30:00 +0000 2026', edit_info: { edit: { initialTweetId: '503' } } } },
    { tweet: { id_str: '502', full_text: '@kimexample yes', created_at: 'Fri Feb 20 09:00:00 +0000 2026', in_reply_to_status_id_str: '601', in_reply_to_screen_name: 'kimexample' } },
  ]),
  js('direct-messages', [{ dmConversation: { conversationId: '20-31', messages: [
    { messageCreate: { id: '902', senderId: '20', recipientId: '31', text: 'Here is the list', createdAt: '2026-02-28T12:01:00.000Z', mediaUrls: ['https://ton.twitter.com/dm/902/list.png'] } },
    { messageCreate: { id: '901', senderId: '31', recipientId: '20', text: 'Do you have a list?', createdAt: '2026-02-28T12:00:00.000Z', mediaUrls: [] } },
  ] } }]),
  js('direct-messages-group', [{ dmConversation: { conversationId: '7788', messages: [{ joinConversation: { initiatingUserId: '20' } }, { messageCreate: { id: '904', senderId: '32', text: 'Hello all', createdAt: '2026-03-01T12:00:00.000Z', mediaUrls: ['https://ton.twitter.com/dm/904/x.png'] } }] } }]),
  js('follower', [{ follower: { accountId: '5' } }]),
  madeUpFile('twitter-2026-03-02/data/tweets_media/503-rose.jpg', 'rose'),
  madeUpFile('twitter-2026-03-02/data/direct_messages_media/902-list.png', 'made-up list'),
];

describeReader({
  reader,
  files,
  items: ['503', '503', '502', 'dm 901', 'dm 902', 'dm 904'],
  foreign: madeUpFile('site/app.js', 'window.start = 1;'),
  attachment: { name: 'list.png', data: 'made-up list' },
  broken: [files[0], madeUpFile('twitter/data/tweets.js', 'window.YTD.tweets.part0 = [ { "tweet": { "id_str": "50')],
  look: (items) => {
    const by = new Map(items.map((i) => [`${i.sourceId} ${i.version}`, i]));
    expect(by.get('503 503')).toMatchObject({ account: '20', sender: { name: '@gardenshop' }, kind: 'post', text: 'See https://www.example.com/roses', sentAt: '2026-02-27T09:00:00.000Z', attachments: [{ name: 'rose.jpg' }] });
    expect(by.get('503 504')).toMatchObject({ kind: 'edit', text: 'Second try' });
    expect(by.get('502 502')).toMatchObject({ title: 'Reply on X', conversation: { id: '601' }, extra: { 'answer to': '@kimexample' } });
    expect(by.get('dm 901 first')).toMatchObject({ direction: 'in', sender: { address: '31' }, recipients: [{ name: '@gardenshop' }] });
    expect(by.get('dm 904 first without files')).toMatchObject({ conversation: { id: '7788', name: 'Group chat' }, extra: { filesNotInExport: 'one file' } });
  },
});

it('goes on with the other files when one is damaged, and says which one', async () => {
  const { items, told } = await readTold(reader, [...files, madeUpFile('twitter-2026-03-02/data/community-tweet.js', 'window.YTD.community_tweet.part0 = [ { "tw')]);
  expect(items.map((i) => i.sourceId).sort()).toEqual((await readAll(reader, files)).map((i) => i.sourceId).sort());
  expect(told).toHaveLength(1);
  expect(told[0]).toContain('damaged');
});

it('gives a chat without a number of its own not the number of the chat before it', async () => {
  const chat = (id: string, conversationId?: string) => ({ dmConversation: { ...(conversationId ? { conversationId } : {}), messages: [{ messageCreate: { id, senderId: '31', text: id, createdAt: '2026-02-28T12:00:00.000Z' } }] } });
  const items = await readAll(reader, [files[0], js('direct-messages', [chat('901', '20-31'), chat('902')])]);
  expect(items.map((i) => [i.sourceId, i.conversation?.id])).toEqual([['dm 901', '20-31'], ['dm 902', 'unknown']]);
});

it('puts in the real address of each link, also where one begins like another', async () => {
  const urls = [{ url: 'https://t.co/ab', expanded_url: 'https://www.example.com/one' }, { url: 'https://t.co/abc', expanded_url: 'https://www.example.com/two' }];
  const [post] = await readAll(reader, [js('tweets', [{ tweet: { id_str: '1', full_text: 'https://t.co/abc, https://t.co/ab.', entities: { urls } } }])]);
  expect(post.text).toBe('https://www.example.com/two, https://www.example.com/one.');
});

it('says which list is damaged when it is no list, and reads the others', async () => {
  const { items, told } = await readTold(reader, [...files, madeUpFile('twitter-2026-03-02/data/deleted-tweets.js', 'window.YTD.deleted_tweets.part0 = 1')]);
  expect(items).toHaveLength(6);
  expect(told).toEqual([expect.stringContaining('deleted-tweets.js of X\'s data archive is damaged')]);
});
