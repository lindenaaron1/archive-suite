import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { describeBadFile, older } from '../_shared/bad-file.test-help.js';
import connector from './index.js';

type Row = Record<string, any>;
const TOKEN = 'made-up-vimeo-token-1';

/** A made-up Vimeo. Two entries a page. */
class Vimeo implements World {
  now = new Date(0);
  data = fixtureJson<{ me: Row; videos: Row[]; comments: Row[]; tracks: Row[] }>(import.meta.dirname, 'world.json');
  /** Path or file: the status it answers with. */
  status = new Map<string, number>();
  before?: (r: FakeRequest) => void;
  /** Pages as long as they are asked for, as at Vimeo. */
  real = false;
  private n = 9100;

  video(set: Row = {}): string {
    const id = ++this.n;
    const at = this.now.toISOString();
    this.data.videos.push({ ...structuredClone(this.data.videos[1]), uri: `/videos/${id}`, name: `New ${id}`, created_time: at, modified_time: at, release_time: at, download: [], ...set });
    return `video ${id}`;
  }
  change(id: number, set: Row): string {
    Object.assign(this.data.videos.find((v) => v.uri === `/videos/${id}`)!, { modified_time: this.now.toISOString(), ...set });
    return `video ${id}`;
  }
  drop(id: number): string {
    this.data.videos = this.data.videos.filter((v) => v.uri !== `/videos/${id}`);
    return `video ${id}`;
  }

  private page(r: FakeRequest, all: readonly Row[]): FakeAnswer {
    const page = Number(r.query.page ?? 1);
    const size = this.real ? Math.min(Number(r.query.per_page ?? 25), 100) : 2;
    if (page > 1 && (page - 1) * size >= all.length) return answerJson({ error: 'The page doesn\'t exist' }, 400);
    return answerJson({ total: all.length, page, per_page: size, paging: { next: page * size < all.length ? `${r.path}?page=${page + 1}` : null }, data: all.slice(page * size - size, page * size) });
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    this.before?.(r);
    if (r.url.host === 'files.example.com') {
      if (r.headers.authorization) throw new Error('The key went to the wrong place.');
      if (this.status.has(r.path)) return answerJson({}, this.status.get(r.path));
      return r.path.endsWith('/vtt') ? answerFile('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nWelcome to the garden.\n', 'text/vtt') : answerFile(`made-up film ${r.path}`, 'video/mp4');
    }
    if (r.url.host !== 'api.vimeo.com' || r.method !== 'GET') return answerJson({}, 500);
    if (r.headers.authorization !== `Bearer ${TOKEN}`) return answerJson({ error: 'You must provide a valid authenticated access token.' }, 401);
    if (!r.headers.accept?.includes('version=3.4')) return answerJson({}, 500);
    if (this.status.has(r.path)) return answerJson({ error: 'No.' }, this.status.get(r.path));
    if (r.path === '/me') return answerJson(this.data.me);
    const show = (v: Row) => {
      const id = Number(v.uri.slice(8));
      const { password, ...rest } = v;
      const x = { ...rest, metadata: { connections: { comments: { total: this.data.comments.filter((c) => c.video === id && !c.parent).length }, texttracks: { total: this.data.tracks.filter((t) => t.video === id).length }, versions: { current_uri: `${v.uri}/versions/1` } } } };
      return r.query.fields ? x : { ...x, password };
    };
    if (r.path === '/me/videos') return this.page(r, [...this.data.videos].sort((a, b) => Date.parse(b.modified_time) - Date.parse(a.modified_time)).map(show));
    const [, video, what, comment] = /^\/videos\/(\d+)(?:\/(comments|texttracks)(?:\/(\d+)\/replies)?)?$/.exec(r.path) ?? [];
    const v = this.data.videos.find((x) => x.uri === `/videos/${video}`);
    if (!v) return answerJson({ error: 'The requested video couldn\'t be found.' }, 404);
    if (!what) return answerJson(show(v));
    if (what === 'texttracks') return this.page(r, this.data.tracks.filter((t) => t.video === Number(video)));
    const list = this.data.comments.filter((c) => c.video === Number(video) && c.parent === (comment ? Number(comment) : undefined));
    return this.page(r, list.map(({ by, guest, parent: _p, video: _v, ...c }) => ({ ...c, metadata: { connections: { [guest ? 'guest_user' : 'user']: by, replies: { total: this.data.comments.filter((x) => x.parent === Number(c.uri.split('/').at(-1))).length } } } })));
  }
}

/** 160 videos, each with a file, a comment and captions. */
function large(): Vimeo {
  const w = new Vimeo();
  w.real = true;
  const [video] = w.data.videos;
  const [comment] = w.data.comments;
  const [track] = w.data.tracks;
  const ids = Array.from({ length: 160 }, (_x, i) => 20_000 + i);
  w.data.videos = ids.map((id) => ({ ...video, uri: `/videos/${id}`, modified_time: new Date(Date.parse('2026-02-01T00:00:00Z') + id * 1000).toISOString() }));
  w.data.comments = ids.map((id) => ({ ...comment, uri: `/videos/${id}/comments/${id}`, video: id }));
  w.data.tracks = ids.map((id) => ({ ...track, uri: `/videos/${id}/texttracks/${id}`, video: id }));
  return w;
}

const spec: ConnectorSpec<Vimeo> = {
  connector,
  fields: { token: TOKEN },
  world: () => new Vimeo(),
  items: ['video 9001', 'video file 9001', 'track 9001 71', 'comment 501', 'comment 502', 'comment 503', 'video 9002', 'video file 9002', 'video 9003', 'video file 9003'],
  addNew: (w) => w.video(),
  edit: (w) => w.change(9001, { name: 'The garden in April' }),
  remove: (w) => w.drop(9002),
  attachment: { item: 'video file 9001', name: 'video.mov', data: 'made-up film /9001/source' },
  real: () => ({ world: large(), items: 640 }),
  look: (items) => {
    expect(items.get('video 9001')).toMatchObject({ kind: 'post', account: '1001', title: 'The garden in spring', text: 'A walk past the beds.', sender: { name: 'Pat Example', address: 'https://vimeo.com/user1001' } });
    expect(items.get('track 9001 71')).toMatchObject({ text: 'Welcome to the garden.', conversation: { id: '9001' } });
    expect(items.get('comment 501')).toMatchObject({ kind: 'message', direction: 'in', text: 'Which rose is this?', sender: { name: 'Kim Example' } });
    expect(items.get('comment 502')).toMatchObject({ direction: 'out', extra: { answerTo: 'comment 501' } });
    expect(items.get('comment 503')!.sender!.name).toBe('Lee Example');
    expect(items.get('video file 9003')!.extra).toMatchObject({ withoutFile: 'Vimeo has put this video into cold storage, and gives no file.' });
  },
};
describeConnector(import.meta.dirname, spec);
describeBadFile('a video file', spec, { is: (r) => r.at === 'files.example.com/9001/source' });
describeBadFile('captions', spec, { is: (r) => r.url.host === 'files.example.com' && r.path.endsWith('/vtt'), item: 'track 9001 71', name: 'captions.vtt', data: 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nWelcome to the garden.\n' });

async function begin(set?: (w: Vimeo) => void, fields: Record<string, string> = {}) {
  const world = new Vimeo();
  set?.(world);
  const b = new Bench({ ...spec, fields: { ...spec.fields, ...fields } }, world);
  const { id } = await b.connect();
  const of = (sourceId: string) => b.items().filter((i) => i.sourceId === sourceId).sort((x, y) => x.versionNumber - y.versionNumber);
  return { b, id, world, of };
}

it('keeps neither the password of a video nor the links to files', async () => {
  const { b, id } = await begin();
  await b.runToEnd(id);
  const text = b.items().map((i) => b.file(i, i.files[0].name)!.toString()).join('');
  expect(text).not.toContain('made-up-video-password');
  expect(text).not.toContain('files.example.com');
});

it('finds edits, answers and deletions of comments the next day', async () => {
  const { b, id, world, of } = await begin();
  await b.runToEnd(id);
  const [first, , third] = world.data.comments;
  Object.assign(first, { text: 'Which red rose is this?', last_edited_on: '2026-03-02T13:00:00+00:00' });
  third.deleted_on = '2026-03-02T13:00:00+00:00';
  world.data.comments.push({ ...first, uri: '/videos/9001/comments/601', text: 'Thank you!', created_on: '2026-03-02T13:00:00+00:00', parent: 501 });
  b.pass(25 * 3_600_000);
  await b.runToEnd(id);
  expect(of('comment 501').map((i) => i.kind)).toEqual(['message', 'edit']);
  expect(of('comment 503').map((i) => i.kind)).toEqual(['message', 'deletion']);
  expect(of('comment 601')).toHaveLength(1);
  expect(of('comment 504')).toHaveLength(0);
});

it('looks at the comments of an old video each week', async () => {
  const { b, id, world, of } = await begin((w) => void (w.data = older(w.data, 90)));
  await b.runToEnd(id);
  // Neither the time of the video nor the number of its comments tells of this.
  Object.assign(world.data.comments[0], { text: 'Which red rose is this?', last_edited_on: b.world.now.toISOString() });
  b.pass(8 * 24 * 3_600_000);
  await b.runToEnd(id);
  expect(of('comment 501').map((i) => i.kind)).toEqual(['message', 'edit']);
});

it('gets the file of a video that was still being worked on', async () => {
  const { b, id, world, of } = await begin();
  await b.runToEnd(id);
  b.pass(3_600_000);
  world.video({ status: 'transcoding' });
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(of('video 9101')).toHaveLength(1);
  // The time of change stays the same.
  Object.assign(world.data.videos.at(-1)!, { status: 'available', download: [{ quality: 'source', type: 'video/mp4', size: 0, link: 'https://files.example.com/9101/source' }] });
  b.pass(3_600_000 + 60_000);
  await b.runToEnd(id);
  expect(of('video file 9101').map((i) => i.files.length)).toEqual([2]);
});

it('goes on when a file, a list of comments or captions are refused, and gets them later', async () => {
  const { b, id, world, of } = await begin((w) => {
    w.status.set('/9001/source', 403);
    w.status.set('/71/vtt', 500);
    w.status.set('/videos/9001/comments', 403);
  });
  expect(await b.run(id)).toMatchObject({ state: 'done', parts: 2 });
  expect((await b.connection(id)).partError).toMatchObject({ part: 'Comments of a video', message: expect.stringContaining('Vimeo doesn\'t allow this') });
  expect(of('video file 9002')[0].files).toHaveLength(2);
  expect(of('video file 9001')[0].files).toHaveLength(1);
  world.status.clear();
  b.pass(2 * 3_600_000);
  expect((await b.run(id)).state).toBe('done');
  expect((await b.connection(id)).partError).toBeUndefined();
  expect(of('video file 9001').map((i) => i.files.length)).toEqual([1, 2]);
  expect(of('track 9001 71').at(-1)!.text).toBe('Welcome to the garden.');
  expect(of('comment 501')).toHaveLength(1);
});

it('misses nothing when a video is deleted between two pages', async () => {
  const { b, id, world } = await begin();
  let once = true;
  world.before = (r) => {
    if (once && r.path === '/me/videos' && r.query.page === '2') {
      once = false;
      world.drop(9001);
    }
  };
  await b.runToEnd(id);
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(new Set(b.items().map((i) => i.sourceId))).toEqual(new Set(spec.items));
});

it('leaves out files when told so, and notes a large one', async () => {
  const no = await begin(undefined, { files: 'no' });
  await no.b.runToEnd(no.id);
  expect(no.b.items().some((i) => i.sourceId.startsWith('video file'))).toBe(false);
  const small = await begin((w) => void (w.data.videos[1].download = [{ quality: 'source', type: 'video/mp4', size: 3 * 1024 * 1024, link: 'https://files.example.com/9002/source' }]), { largest: '2' });
  await small.b.runToEnd(small.id);
  expect(small.of('video file 9002')[0]).toMatchObject({ missing: [{ name: 'video.mp4', reason: 'This file is larger than the limit of 2 MB of this connection.' }] });
});

it('names the plans with video files, and the switch that keeps the uploaded ones', () => {
  expect(JSON.parse(readFileSync(new URL('./about.json', import.meta.url), 'utf8')).needs).toContain('Professional, Studio or Enterprise');
  expect(connector.fields.find((f) => f.id === 'files')!.help).toContain('Keep source video files');
});
