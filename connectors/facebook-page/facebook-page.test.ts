import { expect, it } from 'vitest';
import type { HookRequest } from '../../core/contract.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { graphError, metaPost, metaProof } from '../_shared/meta.test-help.js';
import connector from './index.js';

type Rec = Record<string, any>;
const SECRET = 'made-up-app-secret';

/** A made-up Graph API with one Page: 2 posts, 2 comments or 1 chat on a page. */
class Facebook implements World {
  now = new Date(0);
  start = fixtureJson<{ posts: Rec[]; comments: Record<string, Rec[]>; chats: Rec[] }>(import.meta.dirname, 'page.json');
  posts = this.start.posts;
  comments = this.start.comments;
  chats = this.start.chats;
  pageToken = 'made-up-page-token';
  /** What Meta sends by itself. */
  sends: string[] = [];
  /** Meta refuses to switch the webhook on. */
  refuses = false;
  /** Pages as large as they are asked for. */
  real = false;
  /** A chat that Meta refuses to give. */
  broken = '';
  /** The answer of Meta's file server, if it isn't the file. */
  fileFault: FakeAnswer | undefined;
  exchanges = 0;
  private n = 0;

  private time = () => this.now.toISOString().replace(/\.\d+Z/, '+0000');
  add(): string {
    const id = `2001_new${++this.n}`;
    this.posts.unshift({ id, message: 'New post', created_time: this.time(), from: { id: '2001', name: 'Garden Shop' } });
    return id;
  }
  say(chat: Rec, message: Rec): void {
    chat.messages.unshift({ created_time: this.time(), from: { name: 'Kim Example', id: '501' }, to: { data: [{ name: 'Garden Shop', id: '2001' }] }, ...message });
    chat.updated_time = this.time();
    this.chats.sort((a, b) => (a.updated_time < b.updated_time ? 1 : -1));
  }

  private page(list: Rec[], after: string | undefined, size: number, at: string): Rec {
    const start = after ? Number(after.slice(1)) : 0;
    const end = start + size;
    if (start && start >= list.length) return { data: [] };
    return { data: list.slice(start, end), ...(list.length ? { paging: { cursors: { before: `b${start}`, after: `a${end}` }, ...(end < list.length ? { next: `https://graph.facebook.com/v27.0/${at}?access_token=${this.pageToken}&after=a${end}` } : {}) } } : {}) };
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (/\.(fbcdn\.net|fbsbx\.com)$/.test(r.url.host)) {
      expect(r.headers.authorization).toBeUndefined();
      if (this.fileFault) return this.fileFault;
      return answerFile(`bytes of ${r.path.split('/').pop()}`, 'application/octet-stream');
    }
    if (r.url.host !== 'graph.facebook.com') return undefined;
    const path = r.path.replace('/v27.0/', '');
    if (path === 'oauth/access_token') {
      this.exchanges += 1;
      if (r.query.client_id !== '1234567' || r.query.client_secret !== SECRET || !r.query.fb_exchange_token.startsWith('made-up-token')) return graphError(190);
      return answerJson({ access_token: 'long-user-token', token_type: 'bearer', expires_in: 5183944 });
    }
    if (path === 'me/accounts') {
      if (r.headers.authorization !== 'Bearer long-user-token') return graphError(190, 401);
      return answerJson(this.page([{ id: '3003', name: 'Other', access_token: 'other-token' }, { id: '2001', name: 'Garden Shop', access_token: this.pageToken }], r.query.after, 1, path));
    }
    if (r.headers.authorization !== `Bearer ${this.pageToken}`) return graphError(190, 401);
    if (path === '2001') return answerJson({ id: '2001' });
    if (path === '2001/subscribed_apps') {
      expect(r.method).toBe('POST');
      if (this.refuses) return graphError(200, 403);
      this.sends = r.query.subscribed_fields.split(',');
      return answerJson({ success: true });
    }
    const size = (real: unknown, small: number) => (this.real ? Number(real ?? 25) : small);
    if (path === '2001/feed') {
      const list = this.posts.filter((p) => Date.parse(p.created_time) / 1000 >= Number(r.query.since ?? 0) && Date.parse(p.created_time) / 1000 <= Number(r.query.until ?? 1e12));
      const page = this.page(list, r.query.after, size(r.query.limit, 2), path);
      if (r.query.fields?.includes('comments')) page.data = page.data.map((p: Rec) => ({ ...p, ...(this.comments[p.id]?.length ? { comments: this.page(this.comments[p.id], undefined, size(/limit\((\d+)\)/.exec(r.query.fields)?.[1], 2), `${p.id}/comments`) } : {}) }));
      return answerJson(page);
    }
    const comments = /^(\w+)\/comments$/.exec(path);
    if (comments) {
      expect(r.query.filter).toBe('stream');
      return this.comments[comments[1]] ? answerJson(this.page(this.comments[comments[1]], r.query.after, size(r.query.limit, 2), path)) : graphError(100, 400, 33);
    }
    if (path === '2001/conversations') {
      expect(r.query.platform).toBe('messenger');
      return answerJson(this.page(this.chats.map(({ id, updated_time }) => ({ id, updated_time })), r.query.after, size(r.query.limit, 1), path));
    }
    const chat = this.chats.find((c) => c.id === path);
    if (chat) {
      if (chat.id === this.broken) return graphError(1, 500);
      const [, limit, after, fields] = /^messages\.limit\((\d+)\)(?:\.after\((\w+)\))?\{(.*)\}$/.exec(r.query.fields)!;
      // Of older messages Meta tells only the number and the time.
      if (fields !== 'id,created_time') expect([limit, after]).toEqual(['20', undefined]);
      const page = this.page(chat.messages, after, Number(limit), chat.id);
      return answerJson({ id: chat.id, messages: fields === 'id,created_time' ? { ...page, data: page.data.map((m: Rec) => ({ id: m.id, created_time: m.created_time })) } : page });
    }
    const one = [...this.posts, ...Object.values(this.comments).flat(), ...this.chats.flatMap((c) => c.messages.slice(0, 20))].find((x) => x.id === decodeURIComponent(path));
    // Of a message that isn't one of the newest 20 Meta gives the number and the time.
    const old = this.chats.flatMap((c) => c.messages.slice(20)).find((x) => x.id === decodeURIComponent(path));
    if (old) return answerJson({ id: old.id, created_time: old.created_time });
    return one ? answerJson(one) : graphError(100, 400, 33);
  }
}

const spec: ConnectorSpec<Facebook> = {
  connector,
  fields: { appId: '1234567', appSecret: SECRET, token: 'made-up-token-1', pages: '2001', posts: 'yes', chats: 'yes' },
  world: () => new Facebook(),
  items: ['2001_31', '2001_30', '2001_12', '31_1', '31_2', '31_3', '30_1', 'm_0', 'm_1', 'm_2'],
  real: () => {
    const world = new Facebook();
    world.real = true;
    const at = (hour: number) => new Date(Date.parse('2026-02-20T00:00:00Z') - hour * 3_600_000).toISOString().replace(/\.\d+Z/, '+0000');
    const picture = { data: [{ media_type: 'photo', type: 'photo', target: { id: '9' }, media: { image: { src: 'https://scontent.xx.fbcdn.net/v/r.jpg' } } }] };
    const kim = { name: 'Kim Example', id: '501' };
    for (let i = 0; i < 300; i++) world.posts.push({ id: `2001_r${i}`, message: 'Hi', created_time: at(i * 20), from: { id: '2001', name: 'Garden Shop' }, attachments: picture });
    world.comments['2001_r3'] = Array.from({ length: 130 }, (_, i) => ({ id: `r3_${i}`, message: 'Nice', created_time: at(i / 10), from: kim }));
    for (let i = 0; i < 120; i++) world.chats.push({ id: `t_r${i}`, updated_time: at(i), messages: Array.from({ length: 3 }, (_, n) => ({ id: `m_r${i}_${n}`, message: 'Hi', created_time: at(i + n), from: kim, to: { data: [{ name: 'Garden Shop', id: '2001' }] } })) });
    world.chats.sort((a, b) => (Date.parse(b.updated_time) - Date.parse(a.updated_time)));
    return { world, items: 10 + 300 + 130 + 360 };
  },
  addNew: (w) => w.add(),
  edit: (w) => {
    w.posts[0].message = 'We are open again on Tuesday.';
    return '2001_31';
  },
  remove: { none: 'Meta tells of a deletion only by webhook; see the tests below.' },
  attachment: { item: 'm_2', name: 'prices.pdf', data: 'bytes of prices.pdf' },
  refused: graphError(190, 401),

  webhook: () => ({ request: post({ messaging: [{ sender: { id: '501' }, recipient: { id: '2001' }, timestamp: 1772449300000, message: { mid: 'm_9', text: 'Thank you' } }] }), items: ['m_9'] }),
  look: (items) => {
    expect(items.get('2001_31')).toMatchObject({ account: '2001', kind: 'post', direction: 'out', title: 'Facebook post', text: 'We are open again on Monday.', sentAt: '2026-02-27T09:00:00.000Z', sender: { name: 'Garden Shop', address: '2001' } });
    expect(items.get('2001_31')!.files.map((f) => f.name)).toEqual(expect.arrayContaining(['picture 1.jpg', 'video 2.mp4']));
    expect(items.get('2001_12')!.text).toBe('Garden Shop shared a link.\n\nHow to plant\nTen steps\nhttps://www.example.com/plant');
    expect(items.get('31_2')).toMatchObject({ title: 'Comment on Facebook', conversation: { id: '2001_31' }, direction: 'out', extra: { 'answer to': '31_1' } });
    expect(items.get('31_3')!.files.map((f) => f.name)).toContain('picture 1.jpg');
    expect(items.get('m_1')).toMatchObject({ direction: 'in', kind: 'message', title: 'Messenger message', conversation: { id: '501', name: 'Kim Example' }, recipients: [{ name: 'Garden Shop', address: '2001' }] });
    expect(items.get('m_2')).toMatchObject({ direction: 'out', conversation: { id: '501', name: 'Kim Example' } });
  },
};
function post(entry: object, id = '2001'): HookRequest {
  return metaPost(SECRET, { object: 'page', entry: [{ id, time: 1772449300, ...entry }] });
}
describeConnector(import.meta.dirname, spec);

const begin = async (fields?: Record<string, string>) => {
  const w = new Facebook();
  const b = new Bench(spec, w);
  const k = await b.connect(fields);
  const send = (r: HookRequest) => b.hookAndWork(k.id, r);
  const change = (value: object) => send(post({ changes: [{ field: 'feed', value }] }));
  const of = (id: string) => b.items().filter((i) => i.sourceId === id).sort((x, y) => x.versionNumber - y.versionNumber);
  return { w, b, k, send, change, of };
};

it('makes a lasting token once, and again after another one was pasted', async () => {
  const { w, b, k } = await begin();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(w.exchanges).toBe(1);
  expect((await begin({ ...spec.fields, pages: '999' }).then(async (x) => x.b.test(x.k.id))).message).toMatch(/doesn't reach this Page/);
});

it('copies only what was chosen', async () => {
  const chats = await begin({ ...spec.fields, posts: 'no' });
  await chats.b.runToEnd(chats.k.id);
  expect(chats.b.items().map((i) => i.sourceId).sort()).toEqual(['m_0', 'm_1', 'm_2']);
});

it('asks Meta to send news by itself: at the test, and again when Meta has stopped', async () => {
  const { b, k, w } = await begin();
  expect(await b.test(k.id)).toMatchObject({ ok: true, found: ['Garden Shop'], message: 'Works. 1 Page found.' });
  expect(w.sends).toEqual(['feed', 'messages', 'message_echoes', 'message_edits', 'messaging_postbacks', 'standby']);
  await b.runToEnd(k.id);
  w.sends = [];
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(w.sends).toContain('messages');
});

it('says so when Meta refuses to send news by itself, and copies everything else', async () => {
  const { b, k, w } = await begin();
  w.refuses = true;
  expect(await b.test(k.id)).toMatchObject({ ok: true, message: expect.stringContaining('steps 4 and 5') });
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
  expect((await b.connection(k.id)).partError).toMatchObject({ kind: 'setup', message: expect.stringContaining('steps 4 and 5'), part: 'News of Garden Shop' });
});

it('leaves a note for each message whose words Meta no longer gives, and only for those since the last look', async () => {
  const { b, k, w, of } = await begin();
  const long = w.chats[1];
  for (let i = 0; i < 30; i++) w.say(long, { id: `old${i}`, message: 'before', created_time: '2026-01-01T10:00:00+0000' });
  await b.runToEnd(k.id);
  const before = b.items().length;
  expect(b.items().some((i) => i.title?.includes('without its words'))).toBe(false);
  b.pass(3_600_000);
  const chat = w.chats[1];
  for (let i = 0; i < 150; i++) w.say(chat, { id: `n${i}`, message: `new ${i}` });
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(before + 150);
  expect(of('n149')[0]).toMatchObject({ text: 'new 149' });
  expect(of('n129')[0]).toMatchObject({ title: 'Messenger message without its words', kind: 'message', text: expect.stringContaining('newest 20'), conversation: { id: '501' }, extra: { incomplete: true } });
  b.pass(3_600_000);
  expect((await b.runToEnd(k.id)).stored).toBe(0);
});

it('stores no empty copy of a message whose words Meta doesn\'t give any more when its file is asked for again', async () => {
  const { b, k, w } = await begin();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  const chat = w.chats.find((c) => c.messages.some((m: Rec) => m.id === 'm_1'))!;
  w.say(chat, { id: 'late', message: 'See this', attachments: { data: [{ mime_type: 'image/jpeg', image_data: { url: 'https://scontent.xx.fbcdn.net/v/late.jpg' } }] } });
  w.fileFault = answerJson({}, 403);
  b.pass(1000);
  await b.runToEnd(k.id);
  w.fileFault = undefined;
  for (let i = 0; i < 30; i++) w.say(chat, { id: `more${i}`, message: 'And more' });
  for (let i = 0; i < 5; i++) {
    b.pass(6 * 3_600_000);
    await b.runToEnd(k.id);
  }
  expect(b.items().filter((i) => i.sourceId === 'late').map((i) => i.text)).toEqual(['See this']);
});

it('goes on when one chat is refused, says it, and reads it later', async () => {
  const { b, k, w } = await begin();
  w.broken = w.chats[0].id;
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toEqual(expect.arrayContaining(['2001_31', '31_3']));
  expect(b.items().length).toBeLessThan(spec.items.length);
  expect((await b.connection(k.id)).partError?.part).toContain('A chat');
  w.broken = '';
  b.pass(3 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
});

it('goes on when a post is deleted while its comments are read', async () => {
  const { b, k, w } = await begin();
  let asked = false;
  b.disturb = (r) => {
    if (r.path.endsWith('/feed') && !asked) asked = true;
    else if (asked && r.path.endsWith('/comments')) delete w.comments['2001_31'];
    return undefined;
  };
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toEqual(expect.arrayContaining(['2001_31', '31_1', '2001_30', '2001_12', 'm_2']));
  expect((await b.connection(k.id)).partError).toBeUndefined();
});

it('stores a chat message and a comment of the webhook without a file that is refused, and fetches it at a later look', async () => {
  const { b, k, w, send, change, of } = await begin();
  await b.runToEnd(k.id);
  await b.notDue(k.id);
  w.fileFault = answerJson({}, 403);
  w.say(w.chats[1], { id: 'm_8', message: 'Look', attachments: { data: [{ name: 'rose.jpg', mime_type: 'image/jpeg', image_data: { url: 'https://scontent.xx.fbcdn.net/v/rose.jpg' } }] } });
  expect((await send(post({ messaging: [{ sender: { id: '501' }, recipient: { id: '2001' }, timestamp: 1772449300000, message: { mid: 'm_8', text: 'Look' } }] }))).run.state).toBe('done');
  w.comments['2001_12'] = [{ id: '12_4', message: 'Mine', created_time: '2026-03-02T11:00:00+0000', from: { id: '78', name: 'Lee Guest' }, attachment: { type: 'photo', media: { image: { src: 'https://scontent.xx.fbcdn.net/v/mine.jpg' } } } }];
  await change({ item: 'comment', verb: 'add', comment_id: '12_4', post_id: '2001_12', message: 'Mine' });
  expect([...of('m_8'), ...of('12_4')].map((i) => i.text)).toEqual(['Look', 'Mine']);
  w.fileFault = undefined;
  for (let i = 0; i < 3; i++) {
    b.pass(86_400_000);
    await b.runToEnd(k.id);
  }
  expect(Buffer.from(b.file(of('m_8').at(-1)!, 'rose.jpg')!).toString()).toBe('bytes of rose.jpg');
  expect(Buffer.from(b.file(of('12_4').at(-1)!, 'picture 1.jpg')!).toString()).toBe('bytes of mine.jpg');
});

it('stores nothing twice when an old request is sent once more', async () => {
  const { b, k, send } = await begin();
  await b.runToEnd(k.id);
  const old = post({ messaging: [{ sender: { id: '501' }, recipient: { id: '2001' }, timestamp: 1772449300000, message: { mid: 'm_9', text: 'Thank you' } }] });
  await send(old);
  const before = b.items().length;
  b.pass(86_400_000);
  expect((await send(old)).status).toBe(200);
  expect(b.items()).toHaveLength(before);
});

it('proves its address, and refuses a wrong signature', async () => {
  const { b, k, send } = await begin();
  expect(await send(metaProof(b.secrets.all.get(`connection/${k.id}`)!.webhookKey as string))).toMatchObject({ status: 200, body: '1158201444' });
  expect((await send(metaPost('another-secret', { object: 'page', entry: [] }))).status).toBe(401);
});

it('takes a new comment, its change and its deletion from the webhook, once each', async () => {
  const { b, k, w, change, of } = await begin();
  await b.runToEnd(k.id);
  const comment: Rec = { id: '12_1', message: 'Nice', created_time: '2026-03-02T11:00:00+0000', from: { id: '78', name: 'Lee Guest' } };
  w.comments['2001_12'] = [comment];
  const said = { item: 'comment', comment_id: '12_1', post_id: '2001_12', parent_id: '2001_12', from: { id: '78', name: 'Lee Guest' }, created_time: 1772449200 };
  await change({ ...said, verb: 'add', message: 'Nice' });
  await change({ ...said, verb: 'add', message: 'Nice' });
  comment.message = 'Very nice';
  await change({ ...said, verb: 'edited', message: 'Very nice' });
  await change({ ...said, verb: 'hide' });
  w.comments['2001_12'] = [];
  await change({ ...said, verb: 'remove' });
  expect(of('12_1').map((i) => [i.kind, i.text])).toEqual([['post', 'Nice'], ['edit', 'Very nice'], ['deletion', undefined]]);
});

it('keeps what the webhook said when the comment is gone already, and leaves likes out', async () => {
  const { b, k, change, of } = await begin();
  await b.notDue(k.id);
  await change({ item: 'comment', verb: 'add', comment_id: '31_7', post_id: '2001_31', message: 'Oops', from: { id: '78', name: 'Lee Guest' }, created_time: 1772449200 });
  await change({ item: 'reaction', verb: 'add', reaction_type: 'like', post_id: '2001_31', from: { id: '78' } });
  expect(of('31_7')[0]).toMatchObject({ text: 'Oops', sender: { name: 'Lee Guest' }, conversation: { id: '2001_31' } });
  expect(b.items()).toHaveLength(1);
});

it('copies a chat message once, whether the webhook or the look is first', async () => {
  const { b, k, w, send, of } = await begin();
  await b.runToEnd(k.id);
  b.pass(60_000);
  w.say(w.chats[1], { id: 'm_5', message: 'Are you open?' });
  await send(post({ messaging: [{ sender: { id: '501' }, recipient: { id: '2001' }, timestamp: 1772449300000, message: { mid: 'm_5', text: 'Are you open?' } }] }));
  expect(of('m_5')[0]).toMatchObject({ sender: { name: 'Kim Example', address: '501' } });
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(of('m_5')).toHaveLength(1);
  w.say(w.chats[1], { id: 'm_6', message: 'Hello?' });
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  await send(post({ standby: [{ sender: { id: '501' }, recipient: { id: '2001' }, timestamp: 1772449300000, message: { mid: 'm_6', text: 'Hello?' } }] }));
  expect(of('m_6')).toHaveLength(1);
});

it('keeps files, answers of the Page and changes that only the webhook tells', async () => {
  const { b, send, of } = await begin();
  await send(post({ messaging: [{ sender: { id: '2001' }, recipient: { id: '501' }, timestamp: 1772449300000, message: { mid: 'm_7', is_echo: true, attachments: [{ type: 'image', payload: { url: 'https://scontent.xx.fbcdn.net/v/rose.jpg' } }, { type: 'image', payload: { url: 'https://files.example.com/x.jpg' } }], reply_to: { mid: 'm_1' } } }] }));
  expect(of('m_7')[0]).toMatchObject({ direction: 'out', conversation: { id: '501' }, extra: { 'answer to': 'm_1' } });
  expect(Buffer.from(b.file(of('m_7')[0], 'picture.jpg')!).toString()).toBe('bytes of rose.jpg');
  await send(post({ messaging: [{ sender: { id: '501' }, recipient: { id: '2001' }, timestamp: 1772449400000, message_edit: { mid: 'm_7', text: 'better', num_edit: 1 } }] }));
  expect(of('m_7').map((i) => i.kind)).toEqual(['message', 'edit']);
});

it('waits when Meta says that there were too many calls', async () => {
  const { b, k } = await begin();
  b.disturb = (r) => (r.url.host === 'graph.facebook.com' ? { ...graphError(80001), headers: { 'content-type': 'application/json', 'x-business-use-case-usage': JSON.stringify({ 2001: [{ type: 'pages', estimated_time_to_regain_access: 20 }] }) } } : undefined);
  expect((await b.run(k.id)).state).toBe('pause');
  b.disturb = undefined;
  b.pass(21 * 60_000);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
});

it('leaves other Pages of the same app alone', async () => {
  const { b, k, send } = await begin();
  await b.notDue(k.id);
  expect((await send(post({ messaging: [{ sender: { id: '501' }, recipient: { id: '3003' }, timestamp: 1, message: { mid: 'm_x', text: 'no' } }] }, '3003'))).status).toBe(200);
  expect(b.items()).toHaveLength(0);
});
