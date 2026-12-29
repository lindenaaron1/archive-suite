import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import connector from './index.js';

type Row = { id: string; snippet: Record<string, any> & { publishedAt: string }; [k: string]: any };

/** A made-up channel, two entries a page. */
class YouTube implements World {
  now = new Date(0);
  videos = fixtureJson(import.meta.dirname, 'channel.json').videos as Row[];
  comments = fixtureJson(import.meta.dirname, 'channel.json').comments as Row[];
  title = 'Garden';
  /** Pages as large as they are asked for. */
  real = false;
  pictures = true;
  /** A comment that is deleted while its answers are asked for. */
  vanished = '';
  private n = 0;

  comment(parentId?: string): string {
    const id = `${parentId ? `${parentId}.` : ''}new${++this.n}`;
    this.comments.push({ id, snippet: { videoId: 'vid-1', ...(parentId ? { parentId } : {}), textDisplay: `new ${this.n}`, authorDisplayName: '@sam-example', authorChannelId: { value: 'UC-sam' }, publishedAt: this.now.toISOString() } });
    return `comment ${id}`;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    if (r.at === 'oauth2.googleapis.com/token') return r.form.client_secret === 'made-up-secret-1' && r.form.refresh_token === 'made-up-refresh-1' ? answerJson({ access_token: 'youtube-token-1', expires_in: 3599, token_type: 'Bearer' }) : answerJson({ error: 'invalid_client' }, 401);
    // The picture of a comment: its signed address is good for six hours.
    if (r.url.host === 'pictures.example.com') return r.headers.authorization || r.headers['x-goog-api-key'] ? undefined : this.pictures && this.now.getTime() - Number(r.query.made) < 6 * 3_600_000 ? answerFile('a sprout', 'image/jpeg') : answerJson({}, 403);
    if (r.url.host === 'i.ytimg.com') return r.headers.authorization ? undefined : this.pictures ? answerFile('a picture', 'image/jpeg') : answerJson({}, 403);
    if (r.url.host !== 'youtube.googleapis.com' || r.method !== 'GET') return undefined;
    const signed = r.headers.authorization === 'Bearer youtube-token-1';
    const keyed = r.headers['x-goog-api-key'] === 'made-up-key-0001';
    if (r.headers['x-goog-api-key'] && !keyed) return answerJson({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', errors: [{ reason: 'badRequest' }], details: [{ reason: 'API_KEY_INVALID' }] } }, 400);
    if (!signed && !keyed) return answerJson({ error: { code: 401 } }, 401);
    const from = Number(r.query.pageToken ?? 0);
    const size = this.real ? Math.min(Number(r.query.maxResults), 100) : 2;
    const page = (all: readonly object[]) => answerJson({ items: all.slice(from, from + size), ...(from + size < all.length ? { nextPageToken: String(from + size) } : {}) });
    const path = r.path.replace('/youtube/v3/', '');
    if (path === 'channels' && signed) return answerJson({ items: [{ id: 'UC-garden', snippet: { title: this.title }, contentDetails: { relatedPlaylists: { uploads: 'UU-garden' } } }] });
    if (path === 'playlistItems' && signed) return page(this.videos.map((v) => ({ contentDetails: { videoId: v.id } })));
    if (path === 'videos' && signed) return answerJson({ items: this.videos.filter((v) => r.query.id.split(',').includes(v.id)) });
    const shown = (c: Row): Row => (c.picture ? { ...c, snippet: { ...c.snippet, imageUrl: `https://pictures.example.com/${c.id}?made=${this.now.getTime()}` } } : c);
    const answers = (id: string) => this.comments.filter((c) => c.snippet.parentId === id).map(shown);
    if (path === 'comments' && keyed && r.query.id) return page(this.comments.filter((c) => c.id === r.query.id).map(shown));
    if (path === 'comments' && keyed) return r.query.parentId === this.vanished ? answerJson({ error: { code: 404, errors: [{ reason: 'commentNotFound' }] } }, 404) : page(answers(r.query.parentId));
    if (path !== 'commentThreads' || !keyed) return answerJson({ error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } }, 403);
    // An API key gets none on unlisted videos.
    const threads = this.comments.filter((c) => !c.snippet.parentId && this.videos.find((v) => v.id === c.snippet.videoId)?.status.privacyStatus === 'public').map(shown).sort((a, b) => (a.snippet.publishedAt < b.snippet.publishedAt ? 1 : -1));
    return page(threads.map((c) => ({ id: c.id, snippet: { videoId: c.snippet.videoId, topLevelComment: c, totalReplyCount: answers(c.id).length }, ...(answers(c.id).length ? { replies: { comments: answers(c.id).slice(0, 1) } } : {}) })));
  }
}

const first = ['vid-1', 'vid-2', 'vid-3', 'comment c1', 'comment c1.r1', 'comment c1.r2', 'comment c2', 'comment c3'];
const spec: ConnectorSpec<YouTube> = {
  connector,
  fields: { clientId: 'made-up-client', clientSecret: 'made-up-secret-1', apiKey: 'made-up-key-0001' },
  keep: { 'sign-in': JSON.stringify({ refresh: 'made-up-refresh-1' }) },
  world: () => new YouTube(),
  items: first,
  real: () => {
    const world = new YouTube();
    world.real = true;
    world.now = new Date('2026-02-01T08:00:00Z');
    for (let i = 0; i < 240; i++) world.videos.push({ ...world.videos[1], id: `real-${i}` });
    for (let i = 0; i < 260; i++) {
      const parent = world.comment().replace('comment ', '');
      if (i % 2) for (let n = 0; n < 2; n++) world.comment(parent);
    }
    return { world, items: 8 + 240 + 260 + 260 };
  },
  addNew: (w) => w.comment(),
  edit: (w) => {
    w.videos[1].snippet.title = 'Trial, second try';
    return 'vid-2';
  },
  remove: { none: 'YouTube doesn\'t report deletions.' },
  attachment: { item: 'vid-1', name: 'preview.jpg', data: 'a picture' },
  look: (items) => {
    expect(items.get('vid-1')).toMatchObject({ kind: 'post', account: 'UC-garden', title: 'Seeds in March', text: 'What to plant.', extra: { shown: 'public' } });
    expect(items.get('comment c1.r1')).toMatchObject({ direction: 'out', text: 'Early ones.', conversation: { id: 'vid-1' } });
    expect(items.get('comment c1')).toMatchObject({ direction: 'in', sender: { name: '@sam-example' } });
  },
};
describeConnector(import.meta.dirname, spec);

it('finds an answer to an old comment within a week', async () => {
  const w = new YouTube();
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  b.pass(3_600_000);
  const id = w.comment('c3');
  await b.runToEnd(k.id);
  b.pass(8 * 86_400_000);
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).toContain(id);
});

it('copies nothing again when the channel gets another title', async () => {
  const w = new YouTube();
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  w.title = 'Garden and house';
  b.pass(8 * 86_400_000);
  expect((await b.runToEnd(k.id)).stored).toBe(0);
});

it('fetches a preview picture later that is refused now, and goes on when a comment vanishes', async () => {
  const w = new YouTube();
  w.pictures = false;
  w.vanished = 'c1';
  const b = new Bench(spec, w);
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual(first.filter((i) => i !== 'comment c1.r2').sort());
  w.pictures = true;
  b.pass(2 * 3_600_000);
  await b.runToEnd(k.id);
  expect(b.items().filter((i) => i.sourceId === 'vid-1').some((i) => i.files.some((f) => f.name === 'preview.jpg'))).toBe(true);
});

it('copies videos without an API key, and says that comments are missing', async () => {
  const b = new Bench(spec, new YouTube());
  const { apiKey: _k, ...fields } = spec.fields;
  const k = await b.connect(fields);
  await b.runToEnd(k.id);
  expect(b.items()).toHaveLength(3);
  expect((await b.test(k.id)).message).toMatch(/Comments aren't copied/);
});

it('copies the picture of a comment once, and later if it is refused now', async () => {
  const w = new YouTube();
  const id = w.comment().replace('comment ', '');
  Object.assign(w.comments.at(-1)!, { picture: true });
  w.comments.at(-1)!.snippet.textDisplay = '';
  w.pictures = false;
  const b = new Bench(spec, w);
  w.comments.at(-1)!.snippet.publishedAt = '2026-02-22T10:00:00Z';
  const k = await b.connect();
  await b.runToEnd(k.id);
  const files = () => b.items().filter((i) => i.sourceId === `comment ${id}`).flatMap((i) => i.files.filter((f) => f.role === 'attachment'));
  expect(files()).toHaveLength(0);
  w.pictures = true;
  b.pass(2 * 3_600_000);
  await b.runToEnd(k.id);
  expect(files()).toMatchObject([{ name: 'picture.jpg', type: 'image/jpeg', size: 8 }]);
  // A new address of the same picture is no new version.
  b.pass(8 * 86_400_000);
  expect((await b.runToEnd(k.id)).stored).toBe(0);
});

it('says that comments on unlisted videos can\'t be had, because Google gives them to no API key', async () => {
  const w = new YouTube();
  const b = new Bench(spec, w);
  const id = w.comment();
  w.comments.at(-1)!.snippet.videoId = 'vid-2';
  const k = await b.connect();
  await b.runToEnd(k.id);
  expect(b.items().map((i) => i.sourceId)).not.toContain(id);
  expect((await b.test(k.id)).message).toMatch(/from public videos only/);
  expect(JSON.parse(readFileSync(new URL('./about.json', import.meta.url), 'utf8')).misses).toMatch(/Comments on unlisted, private/);
});
