import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { HookRequest } from '../../core/contract.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { graphError, metaPost, metaProof } from '../_shared/meta.test-help.js';
import connector from './index.js';

type Rec = Record<string, any>;
const SECRET = 'made-up-app-secret';
const OTHER = 'made-up-insta-secret';

/** A made-up Instagram: 2 posts, comments or answers and 1 chat on a page. */
class Instagram implements World {
  now = new Date(0);
  all = fixtureJson<{ media: Rec[]; stories: Rec[]; comments: Record<string, Rec[]>; replies: Record<string, Rec[]>; chats: Rec[] }>(import.meta.dirname, 'account.json');
  token = 'made-up-token-1';
  username = 'gardenshop';
  renewed = 0;
  /** What Meta sends by itself. */
  sends: string[] = [];
  refuses = false;
  /** Pages as large as they are asked for. */
  real = false;
  /** The answer of Meta's file server, if it isn't the file. */
  fileFault: FakeAnswer | undefined;
  private n = 0;

  time = () => this.now.toISOString().replace(/\.\d+Z/, '+0000');
  add(): string {
    const id = `19${++this.n}`;
    this.all.media.unshift({ id, media_type: 'IMAGE', media_product_type: 'FEED', caption: 'New', media_url: 'https://scontent.cdninstagram.com/v/new.jpg', timestamp: this.time(), username: 'gardenshop' });
    return id;
  }
  private page(list: Rec[], after: string | undefined, size: number, at: string): Rec {
    const start = after ? Number(after.slice(1)) : 0;
    const end = start + size;
    if (start && start >= list.length) return { data: [] };
    return { data: list.slice(start, end), ...(list.length ? { paging: { cursors: { before: `b${start}`, after: `a${end}` }, ...(end < list.length ? { next: `https://graph.instagram.com/v27.0/${at}?access_token=${this.token}&after=a${end}` } : {}) } } : {}) };
  }
  private withReplies = (c: Rec): Rec => (this.all.replies[c.id] ? { ...c, replies: this.page(this.all.replies[c.id], undefined, 2, `${c.id}/replies`) } : c);

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (/\.(cdninstagram\.com|fbsbx\.com)$/.test(r.url.host)) {
      expect(r.headers.authorization).toBeUndefined();
      if (this.fileFault) return this.fileFault;
      return answerFile(`bytes of ${r.path.split('/').pop() || 'chat'}`, 'image/jpeg');
    }
    if (r.at === 'graph.instagram.com/refresh_access_token') {
      if (r.query.access_token !== this.token) return graphError(190);
      this.renewed += 1;
      this.token = `made-up-renewed-${this.renewed}`;
      return answerJson({ access_token: this.token, token_type: 'bearer', expires_in: 5183944 });
    }
    if (r.url.host !== 'graph.instagram.com') return undefined;
    if (r.headers.authorization !== `Bearer ${this.token}`) return graphError(190, 401);
    const path = r.path.replace('/v27.0/', '');
    if (path === 'me') return answerJson({ id: '5005', user_id: '17841', username: this.username });
    if (path === '17841/subscribed_apps') {
      expect(r.method).toBe('POST');
      if (this.refuses) return graphError(200, 403);
      this.sends = r.query.subscribed_fields.split(',');
      return answerJson({ success: true });
    }
    const size = (asked: unknown, small: number) => (this.real ? Number(asked ?? 25) : small);
    if (path === '17841/media') {
      const inTime = (m: Rec) => Date.parse(m.timestamp) / 1000 >= Number(r.query.since ?? 0) && Date.parse(m.timestamp) / 1000 <= Number(r.query.until ?? 1e12);
      const page = this.page(this.all.media.filter(inTime), r.query.after, size(r.query.limit, 2), path);
      if (r.query.fields.includes('comments')) page.data = page.data.map((m: Rec) => (this.all.comments[m.id] ? { ...m, comments: this.page(this.all.comments[m.id].map(this.withReplies), undefined, size(/comments\.limit\((\d+)\)/.exec(r.query.fields)?.[1], 2), `${m.id}/comments`) } : m));
      return answerJson(page);
    }
    if (path === '17841/stories') return answerJson(this.page(this.all.stories, r.query.after, size(r.query.limit, 2), path));
    const list = /^(\w+)\/(comments|replies)$/.exec(path);
    if (list) return answerJson(this.page((this.all[list[2] as 'comments' | 'replies'][list[1]] ?? []).map(this.withReplies), r.query.after, size(r.query.limit, 2), path));
    if (path === '17841/conversations') {
      expect(r.query.platform).toBe('instagram');
      return answerJson(this.page(this.all.chats.map(({ id, updated_time }) => ({ id, updated_time })), r.query.after, size(r.query.limit, 1), path));
    }
    const chat = this.all.chats.find((c) => c.id === path);
    if (chat) {
      const [, limit, after, fields] = /^messages\.limit\((\d+)\)(?:\.after\((\w+)\))?\{(.*)\}$/.exec(r.query.fields)!;
      if (fields !== 'id,created_time') expect([limit, after]).toEqual(['20', undefined]);
      return answerJson({ id: chat.id, messages: this.page(chat.messages, after, Number(limit), chat.id) });
    }
    const one = [...this.all.media, ...this.all.stories].find((x) => x.id === path) ?? this.all.chats.flatMap((c) => c.messages.slice(0, 20)).find((x) => x.id === path);
    return one ? answerJson(one) : graphError(100, 400, 33);
  }
}

const post = (entry: object, id = '17841', secret = SECRET): HookRequest => metaPost(secret, { object: 'instagram', entry: [{ id, time: 1772449300, ...entry }] });
const spec: ConnectorSpec<Instagram> = {
  connector,
  fields: { token: 'made-up-token-1', appSecret: SECRET, instagramSecret: OTHER },
  world: () => new Instagram(),
  items: ['1803', '1802', '1801', '1790', 'c1', 'c2', 'c3', 'r1', 'r2', 'r3', 'mid0', 'mid1', 'mid2'],
  real: () => {
    const world = new Instagram();
    world.real = true;
    const at = (hour: number) => new Date(Date.parse('2024-05-01T00:00:00Z') - hour * 3_600_000).toISOString().replace(/\.\d+Z/, '+0000');
    const kim = { id: '601', username: 'kim.example' };
    for (let i = 0; i < 250; i++) world.all.media.push({ id: `18r${i}`, media_type: 'IMAGE', media_product_type: 'FEED', caption: 'Hi', media_url: 'https://scontent.cdninstagram.com/v/r.jpg', timestamp: at(i * 30), username: 'gardenshop' });
    world.all.comments['18r4'] = Array.from({ length: 140 }, (_, i) => ({ id: `cr${i}`, text: 'Nice', timestamp: at(i / 10), from: kim }));
    for (let i = 0; i < 90; i++) world.all.chats.push({ id: `aWr${i}`, updated_time: at(i), messages: Array.from({ length: 3 }, (_, n) => ({ id: `midr${i}n${n}`, message: 'Hi', created_time: at(i + n), from: kim, to: { data: [{ username: 'gardenshop', id: '17841' }] } })) });
    return { world, items: 13 + 250 + 140 + 270 };
  },
  addNew: (w) => w.add(),
  edit: (w) => {
    w.all.media[0].caption = 'Three red roses';
    return '1803';
  },
  remove: { none: 'Meta tells of deleted messages only by webhook; see the tests below.' },
  attachment: { item: '1803', name: 'video 2.mp4', data: 'bytes of b.mp4' },
  refused: graphError(190, 401),
  webhook: () => ({ request: post({ messaging: [{ sender: { id: '701' }, recipient: { id: '17841' }, timestamp: 1772449300000, message: { mid: 'mid9', text: 'Thanks' } }] }), items: ['mid9'] }),
  look: (items) => {
    expect(items.get('1803')).toMatchObject({ account: '17841', kind: 'post', title: 'Post on Instagram', text: 'Three roses', sender: { name: '@gardenshop', address: '17841' }, extra: { address: 'https://www.instagram.com/p/three/' } });
    expect(items.get('1802')).toMatchObject({ title: 'Reel on Instagram', extra: { note: expect.stringContaining('music') } });
    expect(items.get('1802')!.files.map((f) => f.name)).toContain('preview 1.jpg');
    expect(items.get('1790')).toMatchObject({ title: 'Story on Instagram' });
    expect(items.get('c3')).toMatchObject({ direction: 'in', conversation: { id: '1803' }, sender: { name: '@kim.example', address: '601' } });
    expect(items.get('r3')).toMatchObject({ direction: 'out', extra: { 'answer to': 'c2' } });
    expect(items.get('mid1')).toMatchObject({ title: 'Instagram message', direction: 'in', conversation: { id: '701', name: '@kim.example' } });
    expect(items.get('mid2')).toMatchObject({ direction: 'out', conversation: { id: '701' } });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async () => {
  const w = new Instagram();
  const b = new Bench(spec, w);
  const k = await b.connect();
  const send = (r: HookRequest) => b.hookAndWork(k.id, r);
  const of = (id: string) => b.items().filter((i) => i.sourceId === id).sort((x, y) => x.versionNumber - y.versionNumber);
  return { w, b, k, send, of };
};

it('renews its token every week, and keeps the account when its name changes', async () => {
  const { w, b, k, of } = await begin();
  await b.runToEnd(k.id);
  for (let i = 0; i < 3; i++) {
    b.pass(8 * 86_400_000);
    await b.runToEnd(k.id);
  }
  expect(w.renewed).toBe(3);
  expect((await b.connection(k.id)).lastError).toBeUndefined();
  w.username = 'newname';
  const id = w.add();
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(of(id)[0].account).toBe('17841');
});

it('asks Meta to send news by itself: at the test and at every look, and says so when Meta refuses', async () => {
  const { w, b, k } = await begin();
  expect(await b.test(k.id)).toMatchObject({ ok: true, message: 'Works. This is @gardenshop.' });
  expect(w.sends).toEqual(['messages', 'message_echoes', 'messaging_postbacks', 'standby', 'comments', 'live_comments']);
  w.sends = [];
  await b.runToEnd(k.id);
  expect(w.sends).toContain('comments');
  w.refuses = true;
  expect(await b.test(k.id)).toMatchObject({ ok: true, message: expect.stringContaining('steps 4 and 5') });
  b.pass(3_600_000);
  w.add();
  expect((await b.runToEnd(k.id)).stored).toBe(1);
  expect((await b.connection(k.id)).partError).toMatchObject({ kind: 'setup', part: 'News by webhook' });
});

it('leaves a note for each message of the last hour whose words Meta no longer gives', async () => {
  const { w, b, k, of } = await begin();
  await b.runToEnd(k.id);
  const before = b.items().length;
  b.pass(3_600_000);
  const chat = w.all.chats[0];
  for (let i = 0; i < 25; i++) chat.messages.unshift({ id: `many${i}`, message: `new ${i}`, created_time: w.time(), from: { id: '701', username: 'kim.example' }, to: { data: [{ id: '17841', username: 'gardenshop' }] } });
  chat.updated_time = w.time();
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(before + 25);
  expect(of('many4')[0]).toMatchObject({ title: 'Instagram message without its words', extra: { incomplete: true } });
  expect(of('many5')[0]).toMatchObject({ text: 'new 5' });
});

it('stores a post without a picture that is refused, and fetches it at a later look', async () => {
  const { w, b, k, of } = await begin();
  w.fileFault = answerJson({}, 403);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
  w.fileFault = undefined;
  for (let i = 0; i < 2; i++) {
    b.pass(86_400_000);
    await b.runToEnd(k.id);
  }
  expect(Buffer.from(b.file(of('1803').at(-1)!, 'video 2.mp4')!).toString()).toBe('bytes of b.mp4');
  expect(Buffer.from(b.file(of('1790').at(-1)!, 'picture 1.jpg')!).toString()).toBe('bytes of story.jpg');
  expect(of('1790').at(-1)!.title).toBe('Story on Instagram');
});

it('stores nothing twice when an old request is sent once more', async () => {
  const { b, k, send } = await begin();
  await b.runToEnd(k.id);
  const old = post({ messaging: [{ sender: { id: '701' }, recipient: { id: '17841' }, timestamp: 1772449300000, message: { mid: 'mid9', text: 'Thanks' } }] });
  await send(old);
  const before = b.items().length;
  b.pass(86_400_000);
  expect((await send(old)).status).toBe(200);
  expect(b.items()).toHaveLength(before);
});

it('copies a story within the day it is there', async () => {
  const { w, b, k, of } = await begin();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  w.all.stories = [{ id: '1791', media_type: 'VIDEO', media_url: 'https://scontent.cdninstagram.com/v/s.mp4', timestamp: w.time() }];
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(Buffer.from(b.file(of('1791')[0], 'video 1.mp4')!).toString()).toBe('bytes of s.mp4');
});

it('takes both secrets of the app, and no other', async () => {
  const { b, k, send } = await begin();
  expect((await send(metaProof(b.secrets.all.get(`connection/${k.id}`)!.webhookKey as string))).body).toBe('1158201444');
  expect((await send(post({}, '17841', SECRET))).status).toBe(200);
  expect((await send(post({}, '17841', OTHER))).status).toBe(200);
  expect((await send(post({}, '17841', 'something-else'))).status).toBe(401);
});

it('takes comments from the webhook in both shapes, once each', async () => {
  const { b, k, w, send, of } = await begin();
  await b.runToEnd(k.id);
  const value = (id: string) => ({ id, from: { id: '601', username: 'kim.example' }, text: 'How much?', media: { id: '1801', media_product_type: 'FEED' } });
  await send(post({ field: 'comments', value: value('c8') }));
  await send(post({ changes: [{ field: 'comments', value: value('c9') }] }));
  await send(post({ changes: [{ field: 'comments', value: value('c9') }] }));
  expect(of('c8')[0]).toMatchObject({ text: 'How much?', conversation: { id: '1801' }, sentAt: '2026-03-02T11:01:40.000Z' });
  expect(of('c9')).toHaveLength(1);
  w.all.comments['1803'].unshift({ id: 'c10', text: 'Hey', timestamp: w.time(), from: { id: '601', username: 'kim.example' } });
  await send(post({ field: 'comments', value: { ...value('c10'), text: 'Hey', media: { id: '1803' } } }));
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(of('c10')).toHaveLength(1);
});

it('keeps a message that its writer took back, and notes that', async () => {
  const { b, k, send, of } = await begin();
  await b.runToEnd(k.id);
  const event = { sender: { id: '701' }, recipient: { id: '17841' }, timestamp: 1772449300000 };
  await send(post({ messaging: [{ ...event, message: { mid: 'mid1', is_deleted: true } }] }));
  expect(of('mid1').map((i) => [i.kind, i.text])).toEqual([['message', 'Can I see one?'], ['deletion', undefined]]);
  await send(post({ messaging: [{ ...event, message: { mid: 'mid11', is_unsupported: true } }, { ...event, message: { admin_text: 'handed over' } }, { ...event, reaction: { mid: 'mid1', action: 'react' } }] }));
  expect(of('mid11')[0].extra).toMatchObject({ note: expect.stringContaining('doesn\'t pass on') });
  expect(b.items()).toHaveLength(spec.items.length + 2);
});

it('names the checked business that the webhook needs, and what Meta never gives', () => {
  const about = JSON.parse(readFileSync(new URL('./about.json', import.meta.url), 'utf8'));
  expect(about.needs).toContain('Business Verification');
  expect(connector.setup.at(-1)!.text).toContain('Business Verification');
  expect(about.misses).toMatch(/group chats, message requests/);
});
