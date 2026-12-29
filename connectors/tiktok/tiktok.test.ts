import { expect, it } from 'vitest';
import { startSignIn } from '../../core/oauth.js';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector from './index.js';

type Row = Record<string, any>;

/** A made-up TikTok. Two videos a page. */
class TikTok implements World {
  now = new Date(0);
  data = fixtureJson<{ videos: Row[] }>(import.meta.dirname, 'world.json');
  pictures = 200;
  /** Pages as long as they are asked for, as at TikTok. */
  real = false;
  before?: (r: FakeRequest) => void;
  private n = 0;

  video(): string {
    const id = `77000000000000000${String(++this.n).padStart(2, '0')}`;
    this.data.videos.unshift({ ...this.data.videos[0], id, create_time: Math.floor(this.now.getTime() / 1000), title: `New ${this.n}` });
    return `video ${id}`;
  }
  drop(i: number): string {
    return `video ${this.data.videos.splice(i, 1)[0].id}`;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    this.before?.(r);
    const fault = (code: string, status: number) => answerJson({ data: {}, error: { code, message: 'No.', log_id: '1' } }, status);
    const good = (data: object) => answerJson({ data, error: { code: 'ok', message: '', log_id: '1' } });
    if (r.at === 'open.tiktokapis.com/v2/oauth/token/') {
      const fine = !r.url.search && r.form.client_key === 'made-up-key' && r.form.client_secret === 'made-up-secret-1' && r.form.grant_type === 'refresh_token' && r.form.refresh_token === 'refresh-1';
      return fine ? answerJson({ access_token: 'tiktok-token-1', expires_in: 86400, open_id: 'open-1', refresh_token: 'refresh-1', refresh_expires_in: 31536000, scope: 'user.info.basic,video.list', token_type: 'Bearer' }) : answerJson({ error: 'invalid_client', error_description: 'Client key or secret is incorrect.', log_id: '1' }, 401);
    }
    if (r.url.host === 'cdn.example.com') {
      if (r.headers.authorization) throw new Error('The key went to the wrong place.');
      return this.pictures === 200 ? answerFile(`made-up picture ${r.path}`, 'image/jpeg') : answerJson({}, this.pictures);
    }
    if (r.url.host !== 'open.tiktokapis.com') return answerJson({}, 500);
    if (r.headers.authorization !== 'Bearer tiktok-token-1') return fault('access_token_invalid', 401);
    if (r.path === '/v2/user/info/') return good({ user: { open_id: 'open-1', display_name: 'Pat Example' } });
    const body = r.json as { max_count: number; cursor?: number; filters?: { video_ids: string[] } };
    if (r.path === '/v2/video/query/') return good({ videos: this.data.videos.filter((v) => body.filters!.video_ids.includes(v.id)) });
    if (body.max_count > 20) return fault('invalid_params', 400);
    const all = this.data.videos.filter((v) => !body.cursor || v.create_time * 1000 < body.cursor);
    const size = this.real ? body.max_count : 2;
    return good({ videos: all.slice(0, size), cursor: (all[size - 1]?.create_time ?? 0) * 1000, has_more: all.length > size });
  }
}

/** 400 videos. */
function large(): TikTok {
  const w = new TikTok();
  w.real = true;
  const [video] = w.data.videos;
  w.data.videos = Array.from({ length: 400 }, (_x, i) => ({ ...video, id: String(7_600_000_000_000 + i), create_time: video.create_time - i * 3600 }));
  return w;
}

const spec: ConnectorSpec<TikTok> = {
  connector,
  fields: { clientKey: 'made-up-key', clientSecret: 'made-up-secret-1' },
  keep: { 'sign-in': JSON.stringify({ refresh: 'refresh-1' }) },
  world: () => new TikTok(),
  items: ['video 7600000000000000003', 'video 7600000000000000002', 'video 7600000000000000001'],
  addNew: (w) => w.video(),
  edit: (w) => {
    w.data.videos[0].video_description = 'Pruning old roses';
    return 'video 7600000000000000003';
  },
  remove: (w) => w.drop(1),
  attachment: { item: 'video 7600000000000000003', name: 'preview.jpg', data: 'made-up picture /7600000000000000003.jpg' },
  real: () => ({ world: large(), items: 400 }),
  refused: answerJson({ data: {}, error: { code: 'access_token_invalid', message: 'The access token is invalid.', log_id: '1' } }, 401),
  limit: () => answerJson({ data: {}, error: { code: 'rate_limit_exceeded', message: 'Too many.', log_id: '1' } }, 429, { 'retry-after': '3600' }),
  look: (items) => {
    expect(items.get('video 7600000000000000003')).toMatchObject({ kind: 'post', account: 'open-1', title: 'Pruning roses', text: 'Pruning roses #garden', sender: { name: 'Pat Example' }, sentAt: '2026-02-27T09:00:00.000Z', extra: { address: 'https://www.tiktok.com/@pat.example/video/7600000000000000003', seconds: 21 } });
    expect(items.get('video 7600000000000000002')!.extra).toMatchObject({ madeWithAi: true });
  },
};
describeConnector(import.meta.dirname, spec);
describeBadFile('a preview picture', spec, { is: (r) => r.at === 'cdn.example.com/7600000000000000003.jpg' });

async function begin(set?: (w: TikTok) => void) {
  const world = new TikTok();
  set?.(world);
  const b = new Bench(spec, world);
  const { id } = await b.connect();
  const of = (sourceId: string) => b.items().filter((i) => i.sourceId === sourceId).sort((x, y) => x.versionNumber - y.versionNumber);
  return { b, id, world, of };
}

it('gets a preview picture later when it is refused at first', async () => {
  const { b, id, world, of } = await begin((w) => void (w.pictures = 403));
  await b.run(id);
  expect(b.items()).toHaveLength(3);
  expect(of('video 7600000000000000001').map((i) => i.files.length)).toEqual([1]);
  world.pictures = 200;
  b.pass(2 * 3_600_000);
  await b.runToEnd(id);
  expect(of('video 7600000000000000001').map((i) => i.files.length)).toEqual([1, 2]);
});

it('misses nothing when a video is deleted between two pages', async () => {
  const { b, id, world } = await begin();
  let once = true;
  world.before = (r) => {
    if (once && r.path === '/v2/video/list/' && (r.json as { cursor?: number }).cursor) {
      once = false;
      world.drop(0);
    }
  };
  await b.runToEnd(id);
  expect(new Set(b.items().map((i) => i.sourceId))).toEqual(new Set(spec.items));
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(b.items().filter((i) => i.kind === 'deletion')).toHaveLength(1);
});

it('notes that a video is gone again after it came back', async () => {
  const { b, id, world, of } = await begin();
  await b.runToEnd(id);
  const video = world.data.videos[1];
  for (let i = 0; i < 2; i++) {
    world.drop(1);
    b.pass(25 * 3_600_000);
    await b.runToEnd(id);
    world.data.videos.splice(1, 0, video);
    b.pass(25 * 3_600_000);
    await b.runToEnd(id);
  }
  expect(of(`video ${video.id}`).filter((i) => i.kind === 'deletion')).toHaveLength(2);
});

it('names the app at the sign-in page as TikTok wants it', () => {
  const s = connector.signIn as Parameters<typeof startSignIn>[0];
  const url = new URL(startSignIn(s, { field: (id) => spec.fields[id], state: 'state-1', returnAddress: 'https://archive.example.com/back' }).url);
  expect(url.searchParams.get('client_key')).toBe('made-up-key');
  expect(url.searchParams.has('client_id')).toBe(false);
  expect(url.searchParams.get('scope')).toBe('user.info.basic,video.list');
});
