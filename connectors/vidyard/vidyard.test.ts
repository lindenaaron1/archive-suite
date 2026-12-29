import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { answerFile, answerJson, Bench, describeConnector, fixtureJson, type ConnectorSpec, type FakeAnswer, type FakeRequest, type World } from '../../core/testkit.js';
import { addConnection } from '../../core/connections.js';
import { describeBadFile } from '../_shared/bad-file.test-help.js';
import connector from './index.js';

type Row = Record<string, any>;
const TOKEN = 'made-up-vidyard-token-1';

/** A made-up Vidyard. Two videos a page. */
class Vidyard implements World {
  now = new Date(0);
  data = fixtureJson<{ videos: Row[]; captions: Row[] }>(import.meta.dirname, 'world.json');
  /** Path: the status it answers with. */
  status = new Map<string, number>();
  before?: (r: FakeRequest) => void;
  /** Pages as long as they are asked for, as at Vidyard. */
  real = false;
  accountId = 1;
  /** The token is one of a folder below the top one. */
  lower = false;
  private n = 3000;

  private get seconds(): number {
    return Math.floor(this.now.getTime() / 1000);
  }
  /** A new one that is still being worked on. */
  video(): string {
    this.data.videos.push({ ...this.data.videos[1], id: ++this.n, uuid: `uuid-${this.n}`, name: `New ${this.n}`, status: 'processing', created_at: this.seconds, updated_at: this.seconds });
    this.data.captions.push({ ...this.data.captions[0], id: this.n, video: this.n, status: 'transcribing' });
    return `video ${this.n}`;
  }
  change(id: number, set: Row): string {
    Object.assign(this.data.videos.find((v) => v.id === id)!, { updated_at: this.seconds, ...set });
    return `video ${id}`;
  }
  drop(id: number): string {
    this.data.videos = this.data.videos.filter((v) => v.id !== id);
    return `video ${id}`;
  }

  answer(r: FakeRequest): FakeAnswer | undefined {
    this.before?.(r);
    if (r.url.host === 'cdn.example.com') {
      if (r.query.auth_token) throw new Error('The key went to the wrong place.');
      return this.status.has(r.path) ? answerJson({}, this.status.get(r.path)) : answerFile(`made-up film ${r.path}`, 'video/mp4');
    }
    if (r.url.host !== 'api.vidyard.com' || r.method !== 'GET') return answerJson({}, 500);
    if (r.query.auth_token !== TOKEN) return answerJson({ error: '401: Unauthorized' }, 401);
    if (this.status.has(r.path)) return answerJson({ error: 'No.' }, this.status.get(r.path));
    const p = r.path.split('/').slice(3);
    if (p[0] === 'organizations') return answerJson({ organizations: [{ id: 28, name: 'Garden', parent_id: 1, account_id: this.accountId }, ...(this.lower ? [] : [{ id: 1, name: 'Garden Example', parent_id: null, account_id: this.accountId }])], summary: { page: 1, per_page: 200, count: 2 } });
    if (p[0] === 'captions') {
      const c = this.data.captions.find((x) => x.id === Number(p[1]))!;
      return c.status === 'complete' ? answerJson({ content: `WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n${c.words}\n` }) : answerJson({ error: 'The requested VTT file is still processing' }, 404);
    }
    if (!p[1]) {
      const page = Number(r.query.page);
      const all = [...this.data.videos].sort((a, b) => b.updated_at - a.updated_at);
      const size = this.real ? Math.min(Number(r.query.per_page ?? 25), 100) : 2;
      return answerJson({ videos: all.slice(page * size - size, page * size), summary: { page, per_page: size, count: all.length } });
    }
    const v = this.data.videos.find((x) => x.id === Number(p[1]));
    if (!v) return answerJson({ error: '404: No video exists with that id' }, 404);
    if (p[2] === 'files') return answerJson({ id: v.id, urls: v.status === 'uploaded' ? { sd: `//cdn.example.com/videos/${v.id}/small?123`, hd: `https://cdn.example.com/videos/${v.id}/large?${this.now.getTime()}` } : {} });
    if (p[2] === 'captions') return answerJson(this.data.captions.filter((c) => c.video === v.id).map(({ words: _w, video: _v, ...c }) => c));
    return answerJson(v);
  }
}

/** 220 videos, each with a file and captions. */
function large(): Vidyard {
  const w = new Vidyard();
  w.real = true;
  const [video] = w.data.videos;
  const [caption] = w.data.captions;
  const ids = Array.from({ length: 220 }, (_x, i) => 50_000 + i);
  w.data.videos = ids.map((id) => ({ ...video, id, uuid: `uuid-${id}`, updated_at: video.updated_at - id }));
  w.data.captions = ids.map((id) => ({ ...caption, id, video: id }));
  return w;
}

const spec: ConnectorSpec<Vidyard> = {
  connector,
  fields: { token: TOKEN },
  world: () => new Vidyard(),
  items: ['video 2222', 'video file 2222', 'captions 1011 en', 'video 2245', 'video file 2245', 'video 2250', 'video file 2250'],
  addNew: (w) => w.video(),
  edit: (w) => w.change(2222, { name: 'Hello Kim and Lee' }),
  remove: (w) => w.drop(2245),
  attachment: { item: 'video file 2222', name: 'video.mp4', data: 'made-up film /videos/2222/large' },
  real: () => ({ world: large(), items: 660 }),
  look: (items) => {
    expect(items.get('video 2222')).toMatchObject({ kind: 'post', account: '1', title: 'Hello Kim', text: 'A greeting\n\nNotes: For the spring offer', sentAt: '2026-02-27T09:00:00.000Z' });
    expect(items.get('captions 1011 en')).toMatchObject({ text: 'Hello Kim, this is Pat.', conversation: { id: '2222', name: 'Hello Kim' } });
  },
};
describeConnector(import.meta.dirname, spec);
describeBadFile('a video file', spec, { is: (r) => r.at === 'cdn.example.com/videos/2222/large' });
describeBadFile('captions', spec, { is: (r) => r.path === '/dashboard/v1/captions/1011/content', items: spec.items.filter((i) => !i.startsWith('captions')), item: 'captions 1011 en', name: 'captions.vtt', data: 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello Kim, this is Pat.\n' });

async function begin(set?: (w: Vidyard) => void, fields: Record<string, string> = {}) {
  const world = new Vidyard();
  set?.(world);
  const b = new Bench({ ...spec, fields: { ...spec.fields, ...fields } }, world);
  const { id } = await b.connect();
  const of = (sourceId: string) => b.items().filter((i) => i.sourceId === sourceId).sort((x, y) => x.versionNumber - y.versionNumber);
  return { b, id, world, of };
}

it('gets the file and the captions of a new video when they come later', async () => {
  const { b, id, world, of } = await begin();
  await b.runToEnd(id);
  b.pass(3_600_000);
  world.video();
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(of('video 3001')).toHaveLength(1);
  expect(of('video file 3001')).toHaveLength(0);
  world.data.videos.at(-1)!.status = 'uploaded';
  world.data.captions.at(-1)!.status = 'complete';
  b.pass(2 * 3_600_000);
  await b.runToEnd(id);
  expect(of('video file 3001').map((i) => i.files.length)).toEqual([2]);
  expect(of('captions 3001 en')).toHaveLength(1);
});

it('asks again for captions that are ready after the video, which itself hasn\'t changed', async () => {
  const { b, id, world, of } = await begin((w) => void (w.data.captions[0].status = 'transcribing'));
  await b.runToEnd(id);
  expect(of('captions 1011 en')).toHaveLength(0);
  world.data.captions[0].status = 'complete';
  b.pass(2 * 3_600_000);
  await b.runToEnd(id);
  expect(of('captions 1011 en')).toHaveLength(1);
});

it('goes on when one file is refused, and keeps no link with a key', async () => {
  const { b, id, world, of } = await begin((w) => {
    w.status.set('/videos/2222/large', 403);
    w.status.set('/dashboard/v1/videos/2245/files', 403);
  });
  expect(await b.run(id)).toMatchObject({ state: 'done' });
  expect((await b.connection(id)).partError).toMatchObject({ part: expect.stringMatching(/^File of the video ./), message: expect.stringContaining('Vidyard doesn\'t allow this') });
  expect(of('video file 2222').map((i) => i.files.length)).toEqual([1]);
  world.status.clear();
  b.pass(2 * 3_600_000);
  expect((await b.run(id)).state).toBe('done');
  expect(of('video file 2222').map((i) => i.files.length)).toEqual([1, 2]);
  expect(of('video file 2245').map((i) => i.files.length)).toEqual([2]);
  expect(b.items().map((i) => b.file(i, i.files[0].name)!.toString()).join('')).not.toMatch(/made-up-upload-key|cdn\.example/);
});

it('copies neither files nor captions from before the chosen start', async () => {
  const world = new Vidyard();
  const b = new Bench(spec, world);
  const { id } = await addConnection(b.deps, b.entry, { fields: spec.fields, since: '2026-02-15' });
  await b.runToEnd(id);
  const times = new Map<string, number>([...world.data.videos.map((v) => [`video ${v.id}`, v.updated_at] as const), ...world.data.videos.map((v) => [`video file ${v.id}`, v.updated_at] as const), ...world.data.captions.map((c) => [`captions ${c.id} ${c.language}`, c.updated_at ?? c.created_at] as const)]);
  const wanted = spec.items.filter((x) => times.get(x)! * 1000 >= Date.parse('2026-02-15T00:00:00.000Z'));
  expect(wanted.length).toBeLessThan(spec.items.length);
  expect(b.items().map((i) => i.sourceId).sort()).toEqual([...wanted].sort());
});

it('notes that a video is gone again after it came back', async () => {
  const { b, id, world, of } = await begin();
  await b.runToEnd(id);
  const video = world.data.videos.find((v) => v.id === 2245)!;
  for (let i = 0; i < 2; i++) {
    world.drop(2245);
    b.pass(25 * 3_600_000);
    await b.runToEnd(id);
    world.data.videos.push(video);
    b.pass(25 * 3_600_000);
    await b.runToEnd(id);
  }
  expect(of('video 2245').filter((i) => i.kind === 'deletion')).toHaveLength(2);
});

it('misses nothing when a video is deleted between two pages, and doesn\'t fetch files again', async () => {
  const { b, id, world } = await begin();
  let once = true;
  world.before = (r) => {
    if (once && r.query.page === '2') {
      once = false;
      world.drop(2222);
    }
  };
  await b.runToEnd(id);
  b.pass(3_600_000);
  await b.runToEnd(id);
  expect(new Set(b.items().map((i) => i.sourceId))).toEqual(new Set(spec.items));
  b.requests.length = 0;
  b.pass(8 * 86_400_000);
  await b.runToEnd(id);
  expect(b.requests.some((r) => r.includes('/files'))).toBe(true);
  expect(b.requests.some((r) => r.includes('cdn.example.com'))).toBe(false);
});

const DAYS = 86_400_000;
const WORDS = '/dashboard/v1/captions/1011/content';
/** Captions in a second language. */
const second = (w: Vidyard, set: Row = {}) => void w.data.captions.push({ ...w.data.captions[0], id: 1013, language: 'de', words: 'Hallo Kim, hier ist Pat.', ...set });

it.each([500, 'cut'] as const)('gives up captions that never come (%s) after 14 days, says so by name, and asks no more', async (how) => {
  const { b, id, of } = await begin();
  let asked = 0;
  b.disturb = (r) => (r.path !== WORDS ? undefined : (asked++, how === 'cut' ? 'cut' : answerJson({ error: 'No.' }, how)));
  await b.runToEnd(id);
  expect((await b.connection(id)).partError?.message).toContain('Captions of the video Hello Kim');
  const told: string[] = [];
  for (let d = 0; d < 17; d++) {
    b.pass(DAYS);
    await b.runToEnd(id);
    const c = await b.connection(id);
    expect([c.lastError, c.failures ?? 0]).toEqual([undefined, 0]);
    told.push(c.partError?.message ?? '');
  }
  expect(told.join('\n')).toMatch(/given up: Captions of the video Hello Kim couldn't be fetched in 1[4-6] days/);
  asked = 0;
  for (let d = 0; d < 5; d++) {
    b.pass(DAYS);
    await b.runToEnd(id);
  }
  // The weekly look at every video may ask once, the list doesn't.
  expect(asked).toBeLessThanOrEqual(3);
  expect(of('captions 1011 en')).toHaveLength(0);
});

it('stores the captions of the other languages although one is in trouble', async () => {
  const { b, id, of } = await begin((w) => {
    second(w);
    w.status.set(WORDS, 500);
  });
  await b.runToEnd(id);
  expect(of('captions 1013 de')).toHaveLength(1);
  expect((await b.connection(id)).partError?.part).toBe('Captions of the video Hello Kim');
  for (let d = 0; d < 2; d++) {
    b.pass(DAYS);
    await b.runToEnd(id);
  }
  expect([of('captions 1011 en').length, of('captions 1013 de').length]).toEqual([0, 1]);
  b.world.status.clear();
  for (let d = 0; d < 3; d++) {
    b.pass(DAYS);
    await b.runToEnd(id);
  }
  expect([of('captions 1011 en').length, of('captions 1013 de').length]).toEqual([1, 1]);
});

it.each([['still being made', { status: 'transcribing' }], ['called complete, but not there yet', {}]])('waits for captions that are %s although those of another language came', async (_what, set) => {
  const { b, id, world, of } = await begin((w) => {
    second(w, set);
    if (!('status' in set)) w.status.set('/dashboard/v1/captions/1013/content', 404);
  });
  await b.runToEnd(id);
  // Those of the first language come at the second try, together with the note that the others are still missing.
  expect([of('captions 1011 en').length, of('captions 1013 de').length]).toEqual([1, 0]);
  b.pass(2 * 3_600_000);
  await b.runToEnd(id);
  world.status.clear();
  world.data.captions.at(-1)!.status = 'complete';
  // Before the weekly look at every video.
  for (let h = 0; h < 30; h += 6) {
    b.pass(6 * 3_600_000);
    await b.runToEnd(id);
  }
  expect([of('captions 1011 en').length, of('captions 1013 de').length]).toEqual([1, 1]);
});

it('waits for captions of a second language that aren\'t ready when those of the first come by the list', async () => {
  const { b, id, world, of } = await begin((w) => {
    w.data.captions[0].status = 'transcribing';
    second(w, { status: 'transcribing' });
  });
  await b.runToEnd(id);
  world.data.captions[0].status = 'complete';
  b.pass(2 * 3_600_000);
  await b.runToEnd(id);
  expect([of('captions 1011 en').length, of('captions 1013 de').length]).toEqual([1, 0]);
  world.data.captions.at(-1)!.status = 'complete';
  for (let h = 0; h < 36; h += 6) {
    b.pass(6 * 3_600_000);
    await b.runToEnd(id);
  }
  expect([of('captions 1011 en').length, of('captions 1013 de').length]).toEqual([1, 1]);
});

it('says at the test that a token of a lower folder misses the videos of the others', async () => {
  const { b, id, world } = await begin();
  expect((await b.test(id)).message).toBe('Works. The videos can be read.');
  // Vidyard may count accounts apart from folders. The top folder is the one without a folder above it.
  world.accountId = 900;
  expect((await b.test(id)).message).toBe('Works. The videos can be read.');
  world.lower = true;
  expect((await b.test(id)).message).toMatch(/may belong to a folder below the top one/);
});

it('names the plan and the folder of the token', () => {
  expect(JSON.parse(readFileSync(new URL('./about.json', import.meta.url), 'utf8')).needs).toContain('Enterprise');
  expect(connector.setup[1].text).toMatch(/Change Folder.*top folder/);
});
