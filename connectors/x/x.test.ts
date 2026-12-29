import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import connector from './index.js';

type Rec = Record<string, any>;

/** A made-up X with 2 things on a page. It counts what it would charge for. */
class X implements World {
  now = new Date(0);
  all = fixtureJson<{ users: Rec[]; tweets: Rec[]; mentions: Rec[]; media: Rec[]; dms: Rec[] }>(import.meta.dirname, 'account.json');
  names: 'guide' | 'reference' = 'guide';
  dmSize = 2;
  /** Pages as large as they are asked for. */
  real = false;
  charged: string[] = [];
  refused: string[] = [];
  private n = 0;

  tweet(over: Rec = {}): string {
    const id = String(700 + ++this.n);
    this.all.tweets.unshift({ id, text: 'New', author_id: '20', created_at: this.now.toISOString(), conversation_id: id, edit_history_tweet_ids: [id], ...over });
    return id;
  }
  dm(over: Rec = {}): string {
    const id = String(1000 + ++this.n);
    this.all.dms.unshift({ id, event_type: 'MessageCreate', text: 'Hi', sender_id: '31', dm_conversation_id: '20-31', created_at: this.now.toISOString(), ...over });
    return `dm ${id}`;
  }
  private page(kind: string, list: Rec[], r: FakeRequest, size: number, users: boolean): FakeAnswer {
    const start = Number(r.query.pagination_token?.slice(1) ?? 0);
    const data = list.slice(start, start + size);
    this.charged.push(...data.map((d) => `${kind} ${d.id}`));
    const keys = data.flatMap((d) => d.attachments?.media_keys ?? []);
    const media = this.all.media.filter((m) => keys.includes(m.media_key));
    const writers = users ? this.all.users.filter((u) => data.some((d) => d.author_id === u.id)) : [];
    this.charged.push(...writers.map((u) => `user ${u.id}`));
    const renamed = this.names === 'guide' ? data : data.map((d) => JSON.parse(JSON.stringify(d).replaceAll('_tweet', '_post')) as Rec);
    return answerJson({
      ...(data.length ? { data: renamed } : {}),
      ...(media.length || writers.length ? { includes: { ...(media.length ? { media } : {}), ...(writers.length ? { users: writers } : {}) } } : {}),
      meta: { result_count: data.length, ...(start + size < list.length ? { next_token: `t${start + size}` } : {}) },
    });
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.at === 'api.x.com/2/oauth2/token') {
      const good = r.headers.authorization === `Basic ${Buffer.from('made-up-app:made-up-secret-1').toString('base64')}` && r.form.refresh_token === 'made-up-refresh-1';
      return good ? answerJson({ access_token: 'x-token-1', refresh_token: 'made-up-refresh-1', expires_in: 7200, token_type: 'bearer' }) : answerJson({ error: 'invalid_request' }, 400);
    }
    if (r.url.host.endsWith('.twimg.com')) {
      expect(r.headers.authorization).toBeUndefined();
      return answerFile(`bytes of ${r.path.split('/').pop()}`, 'image/jpeg');
    }
    if (r.headers.authorization !== 'Bearer x-token-1') return answerJson({ title: 'Unauthorized', status: 401 }, 401);
    if (r.at === 'ton.x.com/dm/list.png') return answerFile('made-up picture', 'image/png');
    if (r.url.host !== 'api.x.com') return undefined;
    if (r.path === '/2/users/me') {
      this.charged.push('user 20');
      return answerJson({ data: this.all.users[0] });
    }
    if (r.path === '/2/users') {
      const found = this.all.users.filter((u) => r.query.ids.split(',').includes(u.id));
      this.charged.push(...found.map((u) => `user ${u.id}`));
      return answerJson({ data: found });
    }
    const list = /^\/2\/users\/20\/(tweets|mentions)$/.exec(r.path)?.[1] as 'tweets' | 'mentions' | undefined;
    if (list) {
      if (!r.query[this.names === 'guide' ? 'tweet.fields' : 'post.fields']) return answerJson({ title: 'Invalid Request', status: 400, type: 'https://api.x.com/2/problems/invalid-request' }, 400);
      expect(r.query.start_time).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      if (r.query.end_time) expect(Date.parse(r.query.end_time)).toBeLessThan(this.now.getTime() - 10_000);
      const inTime = this.all[list].filter((t) => Date.parse(t.created_at) >= Date.parse(r.query.start_time) && (!r.query.end_time || Date.parse(t.created_at) < Date.parse(r.query.end_time)));
      return this.page('post', inTime, r, this.real ? Number(r.query.max_results) : 2, r.query.expansions.includes('author_id'));
    }
    const one = /^\/2\/(tweets|dm_events)\/(\d+)$/.exec(r.path);
    if (one) {
      const d = [...(one[1] === 'tweets' ? [...this.all.tweets, ...this.all.mentions] : this.all.dms)].find((x) => x.id === one[2]);
      this.charged.push(`again ${one[2]}`);
      return answerJson(d ? { data: d, includes: { media: this.all.media.filter((m) => d.attachments?.media_keys?.includes(m.media_key)), users: this.all.users.filter((u) => u.id === d.author_id) } } : { errors: [{ type: 'https://api.x.com/2/problems/resource-not-found' }] });
    }
    if (r.path === '/2/dm_events') return this.page('dm', this.all.dms.filter((d) => this.now.getTime() - Date.parse(d.created_at) < 30 * 86_400_000), r, Math.min(this.dmSize, Number(r.query.max_results)), false);
    return undefined;
  }
}

const spec: ConnectorSpec<X> = {
  connector,
  fields: { clientId: 'made-up-app', clientSecret: 'made-up-secret-1', mentions: 'yes', messages: 'yes' },
  keep: { 'sign-in': JSON.stringify({ refresh: 'made-up-refresh-1' }) },
  world: () => new X(),
  items: ['501', '502', '503', '601', '602', '603', 'dm 901', 'dm 902', 'dm 903', 'dm 904'],
  real: () => {
    const world = new X();
    world.real = true;
    world.dmSize = 100;
    const at = (hour: number) => new Date(Date.parse('2026-02-27T00:00:00Z') - hour * 3_600_000).toISOString();
    const key = world.all.media[0].media_key;
    for (let i = 0; i < 400; i++) world.all.tweets.push({ id: String(400_000 - i), text: 'Hi', author_id: '20', created_at: at(i * 5), edit_history_tweet_ids: [String(400_000 - i)], attachments: { media_keys: [key] } });
    for (let i = 0; i < 260; i++) world.all.dms.push({ id: String(800 - i), event_type: 'MessageCreate', text: 'Hi', sender_id: '31', dm_conversation_id: '20-31', created_at: at(i) });
    return { world, items: 10 + 400 + 260 };
  },
  addNew: (w) => w.tweet(),
  edit: (w) => {
    w.all.tweets.shift();
    w.tweet({ edit_history_tweet_ids: ['503', '701'], text: 'Come and see our tulips' });
    return '503';
  },
  remove: { none: 'X doesn\'t tell of a deleted post; the copy stays.' },
  attachment: { item: '503', name: 'video 2.mp4', data: 'bytes of large.mp4' },
  look: (items) => {
    expect(items.get('503')).toMatchObject({ account: '20', kind: 'post', title: 'Post on X', text: 'Come and see our roses. This is the whole long text.', direction: 'out', sender: { name: '@gardenshop', address: '20' }, extra: { address: 'https://x.com/gardenshop/status/503' } });
    expect(items.get('503')!.files.map((f) => f.name)).toContain('picture 1.jpg');
    expect(items.get('502')).toMatchObject({ title: 'Reply on X', conversation: { id: '601' }, extra: { 'refers to': 'https://x.com/i/status/601' } });
    expect(items.get('601')).toMatchObject({ title: 'Mention on X', direction: 'in', sender: { name: 'Kim Example (@kimexample)', address: '31' } });
    expect(items.get('dm 901')).toMatchObject({ kind: 'message', direction: 'in', conversation: { id: '20-31', name: 'Kim Example (@kimexample)' }, recipients: [{ address: '20' }] });
    expect(items.get('dm 902')).toMatchObject({ direction: 'out', recipients: [{ name: 'Kim Example (@kimexample)', address: '31' }] });
    expect(items.get('dm 902')!.files.map((f) => f.name)).toContain('picture 1.png');
    expect(items.get('dm 903')).toMatchObject({ title: 'Joined a chat on X', recipients: [{ name: 'Lee Guest (@leeguest)' }] });
    expect(items.get('dm 904')).toMatchObject({ conversation: { id: '7788', name: 'Group chat' } });
  },
};
describeConnector(import.meta.dirname, spec);

const begin = async (fields?: Record<string, string>, w = new X()) => {
  const b = new Bench(spec, w);
  return { b, w, k: await b.connect(fields) };
};

it('pays for each thing once: a quiet hour costs next to nothing', async () => {
  const { b, w, k } = await begin();
  w.dmSize = 100;
  await b.runToEnd(k.id);
  expect([...new Set(w.charged)]).toHaveLength(6 + 4 + 3);
  w.charged = [];
  for (let i = 0; i < 5; i++) {
    b.pass(3_600_000);
    await b.runToEnd(k.id);
  }
  // Only the newest messages are seen again, and X charges for the same one once a day.
  expect([...new Set(w.charged)].sort()).toEqual(['dm 901', 'dm 902', 'dm 903', 'dm 904']);
});

it('asks for more messages step by step until it meets a known one', async () => {
  const { b, w, k } = await begin();
  w.dmSize = 100;
  await b.runToEnd(k.id);
  const ids = Array.from({ length: 40 }, () => w.dm());
  b.pass(3_600_000);
  b.requests.length = 0;
  await b.runToEnd(k.id);
  expect(b.requests.filter((r) => r.includes('/dm_events')).map((r) => new URL(r.slice(4)).searchParams.get('max_results'))).toEqual(['5', '20', '50']);
  const have = new Set(b.items().map((i) => i.sourceId));
  expect(ids.every((id) => have.has(id))).toBe(true);
});

it('goes on with older messages when X has forgotten the page of the last run', async () => {
  const w = new X();
  w.now = new Date('2026-02-20T00:00:00Z');
  for (let i = 0; i < 20; i++) w.dm();
  const { b, k } = await begin({ ...spec.fields, mentions: 'no' }, w);
  // Runs with so little time that each ends between two pages.
  b.requestMs = 8000;
  // Further back than the page that each look at new ones gives the mark of.
  const mark = () => /"old":\{"after":"t(?!2")/.test([...b.table.rows.values()].filter((r) => r.sk === 'CURSOR').map((r) => String(r.json)).join());
  for (let i = 0; i < 40 && !mark(); i++) await b.run(k.id, 60_000);
  expect(mark()).toBe(true);
  // From now on only marks given after the first page was asked for again hold.
  let refused = 0;
  let begun = 0;
  b.disturb = (r) => {
    if (r.path !== '/2/dm_events') return undefined;
    if (r.query.max_results === '50' && !r.query.pagination_token) begun += 1;
    if (!r.query.pagination_token || begun) return undefined;
    refused += 1;
    return answerJson({ title: 'Invalid Request', status: 400, type: 'https://api.x.com/2/problems/invalid-request' }, 400);
  };
  b.pass(3_600_000);
  b.requestMs = 40;
  await b.runToEnd(k.id);
  expect(refused).toBe(1);
  expect(b.items().filter((i) => i.sourceId.startsWith('dm '))).toHaveLength(24);
});

it('understands both kinds of names that X uses', async () => {
  const w = new X();
  w.names = 'reference';
  const { b, k } = await begin(undefined, w);
  await b.runToEnd(k.id);
  expect(b.items().find((i) => i.sourceId === '503')!.text).toMatch(/whole long text/);
  expect(b.items().find((i) => i.sourceId === '502')!.title).toBe('Reply on X');
});

it('copies only what was chosen, and says the price at the test', async () => {
  const { b, k } = await begin({ ...spec.fields, mentions: 'no', messages: 'no' });
  expect((await b.test(k.id)).message).toBe('Works. This is @gardenshop. The first copy of your 1,234 newest posts costs about $1.23 at X, and half a cent more for each picture or video in them.');
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(['501', '502', '503']);
  expect(b.requests.some((r) => r.includes('dm_events') || r.includes('mentions'))).toBe(false);
});

it('says when the credit is used up, and goes on after that', async () => {
  const { b, k } = await begin();
  b.disturb = (r) => (r.url.host === 'api.x.com' && !r.path.includes('oauth') ? answerJson({ title: 'CreditsDepleted', type: 'https://api.x.com/2/problems/credits-depleted' }, 402) : undefined);
  await b.run(k.id);
  expect((await b.connection(k.id)).lastError).toMatchObject({ kind: 'permission', message: expect.stringContaining('credit') });
  b.disturb = undefined;
  b.pass(3_600_000);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(spec.items.length);
});

it('keeps a message and a post when X doesn\'t give a file, and tries it again for a few days only', async () => {
  const { b, w, k } = await begin();
  b.disturb = (r) => (r.url.host === 'ton.x.com' || r.path.endsWith('large.mp4') ? answerJson({}, 403) : undefined);
  await b.runToEnd(k.id);
  expect(b.items().find((i) => i.sourceId === 'dm 902')).toMatchObject({ text: 'Here is the list' });
  expect(b.items()).toHaveLength(spec.items.length);
  b.pass(86_400_000);
  const broken = b.disturb;
  b.disturb = undefined;
  await b.runToEnd(k.id);
  const last = (id: string) => b.items().filter((i) => i.sourceId === id).at(-1)!;
  expect(Buffer.from(b.file(last('dm 902'), 'picture 1.png')!).toString()).toBe('made-up picture');
  expect(Buffer.from(b.file(last('503'), 'video 2.mp4')!).toString()).toBe('bytes of large.mp4');
  expect(last('dm 902').recipients).toEqual([{ name: 'Kim Example (@kimexample)', address: '31' }]);

  b.disturb = broken;
  const id = w.tweet({ attachments: w.all.tweets.find((t) => t.id === '503')!.attachments });
  for (let i = 0; i < 10; i++) {
    b.pass(43_200_000);
    await b.runToEnd(k.id);
  }
  const tries = w.charged.filter((c) => c === `again ${id}`).length;
  expect(tries).toBeGreaterThan(1);
  expect(tries).toBeLessThan(8);
  w.charged = [];
  b.pass(43_200_000);
  await b.runToEnd(k.id);
  expect(w.charged).not.toContain(`again ${id}`);
});

it('names the price of pictures wherever it names prices, because X charges for each one it is asked for', async () => {
  const b = new Bench(spec, spec.world());
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.requests.some((r) => decodeURIComponent(r).includes('attachments.media_keys'))).toBe(true);
  const about = JSON.parse(readFileSync(new URL('./about.json', import.meta.url), 'utf8'));
  const help = connector.fields.filter((f) => f.id === 'mentions' || f.id === 'messages').map((f) => f.help);
  for (const text of [about.cost, connector.setup[0].text, ...help]) expect(text).toContain('$0.005 for each picture or video');
});
